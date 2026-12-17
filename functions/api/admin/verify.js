/**
 * Cloudflare Pages Function: /api/admin/verify
 * 站长 TOTP-only 登录（谷歌身份验证器）。
 * - 未绑定：当前站长密码登录 -> 返回绑定二维码信息（pending secret 存 KV，1 小时有效）
 * - 绑定确认：动态码验证通过后 secret 落 KV（admin_totp），密码登录永久禁用
 * - 已绑定：只接受 6 位动态码或一次性备用码
 * 绑定 KV: AUTH_KV (HERCINIA_POOL_KV)
 */

const TOTP_KEY = 'admin_totp';
const PENDING_KEY = 'admin_totp_pending';

function headers() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8'
  };
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: headers() });
}
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
function b64urlBytes(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function hmac(secret, msg, hash = 'SHA-256') {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', typeof secret === 'string' ? enc.encode(secret) : secret,
    { name: 'HMAC', hash }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, typeof msg === 'string' ? enc.encode(msg) : msg));
}
async function signToken(secret, payload) {
  const p = b64urlBytes(new TextEncoder().encode(JSON.stringify(payload)));
  return p + '.' + b64urlBytes(await hmac(secret, p));
}
async function verifyToken(secret, token) {
  if (!secret || !token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  let payload;
  try { payload = JSON.parse(atob(parts[0].replace(/-/g, '+').replace(/_/g, '/'))); } catch (e) { return null; }
  if (!payload.exp || Math.floor(Date.now() / 1000) > payload.exp) return null;
  const expected = b64urlBytes(await hmac(secret, parts[0]));
  return timingSafeEqual(parts[1], expected) ? payload : null;
}

// ---- TOTP (RFC 6238, SHA-1, 30s, 6 digits) ----
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Encode(bytes) {
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const c of clean) {
    value = (value << 5) | B32.indexOf(c); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out);
}
async function totpCode(secretB32, counter) {
  const msg = new Uint8Array(8);
  let c = counter;
  for (let i = 7; i >= 0; i--) { msg[i] = c & 255; c = Math.floor(c / 256); }
  const sig = await hmac(base32Decode(secretB32), msg, 'SHA-1');
  const offset = sig[sig.length - 1] & 15;
  const binary = ((sig[offset] & 127) << 24) | (sig[offset + 1] << 16) | (sig[offset + 2] << 8) | sig[offset + 3];
  return String(binary % 1000000).padStart(6, '0');
}
async function verifyTotp(secretB32, code, nowSec) {
  if (!/^\d{6}$/.test(code || '')) return false;
  const counter = Math.floor(nowSec / 30);
  let ok = false;
  for (const delta of [-1, 0, 1]) {
    if (timingSafeEqual(code, await totpCode(secretB32, counter + delta))) ok = true;
  }
  return ok;
}
async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function randomBackupCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const s = [...bytes].map(b => alphabet[b % alphabet.length]).join('');
  return s.slice(0, 4) + '-' + s.slice(4);
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: headers() });
  if (request.method !== 'POST') return json({ success: false, error: 'Method Not Allowed' }, 405);

  const kv = env.AUTH_KV;
  const adminSecret = (env.ADMIN_SECRET || '').trim();
  const now = Math.floor(Date.now() / 1000);
  const clientIp = request.headers.get('cf-connecting-ip') || 'unknown';
  const lockoutKey = `fail_ip:${clientIp}`;

  let body = {};
  try { body = await request.json(); } catch (e) { return json({ success: false, error: '无效请求格式' }, 400); }
  const action = body.action || (body.key || body.password ? 'login_password' : 'status');

  const bound = kv ? await kv.get(TOTP_KEY, { type: 'json' }).catch(() => null) : null;

  if (action === 'status') {
    return json({ success: true, bound: !!(bound && bound.secret) });
  }

  // 失败锁定（5 次 / 15 分钟），所有登录类动作共用
  async function checkLock() {
    if (!kv) return 0;
    try {
      const d = await kv.get(lockoutKey, { type: 'json' });
      if (d && d.lockUntil && now < d.lockUntil) return d.lockUntil - now;
    } catch (e) {}
    return 0;
  }
  async function recordFail() {
    if (!kv) return;
    try {
      const d = (await kv.get(lockoutKey, { type: 'json' })) || { count: 0 };
      const count = (d.count || 0) + 1;
      const rec = count >= 5 ? { count, lockUntil: now + 900 } : { count };
      await kv.put(lockoutKey, JSON.stringify(rec), { expirationTtl: 900 });
    } catch (e) {}
  }
  async function clearFail() { if (kv) { try { await kv.delete(lockoutKey); } catch (e) {} } }
  async function issueSession() {
    return signToken(adminSecret, { sub: 'admin', role: 'admin', exp: now + 7200, jti: crypto.randomUUID() });
  }

  const lockedFor = await checkLock();
  if (lockedFor > 0) {
    return json({ success: false, error: `尝试次数过多，已锁定，请在 ${lockedFor} 秒后再试` }, 429);
  }

  if (action === 'login_password') {
    if (bound && bound.secret) {
      return json({ success: false, bound: true, error: '已绑定谷歌验证器，请使用动态码登录，密码已停用' }, 403);
    }
    const key = String(body.key || body.password || '').trim();
    if (!timingSafeEqual(key, (env.ADMIN_KEY || '').trim())) {
      await recordFail();
      return json({ success: false, error: '管理口令错误，已记录安全事件' }, 401);
    }
    await clearFail();
    // 生成或复用 pending secret（1 小时内复用，避免重扫失效）
    let pending = kv ? await kv.get(PENDING_KEY, { type: 'json' }).catch(() => null) : null;
    if (!pending || !pending.secret || (pending.exp && now > pending.exp)) {
      pending = { secret: base32Encode(crypto.getRandomValues(new Uint8Array(20))), exp: now + 3600 };
      if (kv) await kv.put(PENDING_KEY, JSON.stringify(pending), { expirationTtl: 3600 });
    }
    const bindToken = await signToken(adminSecret, { sub: 'admin-bind', role: 'bind', exp: now + 600, jti: crypto.randomUUID() });
    const otpauth = 'otpauth://totp/' + encodeURIComponent('Hercinia Network:admin') +
      '?secret=' + pending.secret + '&issuer=' + encodeURIComponent('Hercinia Network') +
      '&algorithm=SHA1&digits=6&period=30';
    return json({ success: true, needBind: true, bindToken, otpauth, secret: pending.secret });
  }

  if (action === 'bind_confirm') {
    if (bound && bound.secret) return json({ success: false, bound: true, error: '已绑定，无需重复绑定' }, 409);
    const payload = await verifyToken(adminSecret, String(body.bindToken || ''));
    if (!payload || payload.role !== 'bind') return json({ success: false, error: '绑定会话已过期，请重新用密码登录' }, 401);
    const pending = kv ? await kv.get(PENDING_KEY, { type: 'json' }).catch(() => null) : null;
    if (!pending || !pending.secret) return json({ success: false, error: '绑定已过期，请重新用密码登录' }, 401);
    const code = String(body.code || '').trim();
    if (!(await verifyTotp(pending.secret, code, now))) {
      await recordFail();
      return json({ success: false, error: '动态码不正确，请确认验证器时间后重试' }, 401);
    }
    await clearFail();
    const backupCodes = Array.from({ length: 8 }, randomBackupCode);
    const backupHashes = [];
    for (const c of backupCodes) backupHashes.push(await sha256Hex(c));
    await kv.put(TOTP_KEY, JSON.stringify({
      secret: pending.secret, boundAt: new Date().toISOString(), backupHashes
    }));
    await kv.delete(PENDING_KEY).catch(() => {});
    return json({ success: true, token: await issueSession(), expiresIn: 7200, backupCodes });
  }

  if (action === 'login_totp') {
    if (!bound || !bound.secret) {
      return json({ success: false, bound: false, error: '尚未绑定验证器，请先用站长密码登录完成绑定' }, 409);
    }
    const code = String(body.code || '').trim().toUpperCase();
    let ok = await verifyTotp(bound.secret, code, now);
    if (!ok && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code) && Array.isArray(bound.backupHashes)) {
      const hash = await sha256Hex(code);
      const idx = bound.backupHashes.findIndex(h => timingSafeEqual(h, hash));
      if (idx >= 0) {
        bound.backupHashes.splice(idx, 1);
        await kv.put(TOTP_KEY, JSON.stringify(bound));
        ok = true;
      }
    }
    if (!ok) {
      await recordFail();
      return json({ success: false, error: '动态码不正确' }, 401);
    }
    await clearFail();
    return json({ success: true, token: await issueSession(), expiresIn: 7200 });
  }

  return json({ success: false, error: '未知操作' }, 400);
}
