// Shared helpers for pool Pages Functions.
export function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Cache-Control': 'no-store'
    }
  });
}
export function b64url(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function b64urlDecodeStr(s) {
  return atob(s.replace(/-/g, '+').replace(/_/g, '/'));
}
export async function hmac(secret, msg) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}
export function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
// Signed token: payloadB64.sig ; payload {sub, role, exp}
export async function signToken(secret, payload) {
  const p = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  return p + '.' + (await hmac(secret, p));
}
export async function verifyToken(secret, token) {
  if (!secret || !token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  let payload;
  try { payload = JSON.parse(b64urlDecodeStr(parts[0])); } catch (e) { return null; }
  if (!payload.exp || Math.floor(Date.now() / 1000) > payload.exp) return null;
  const expected = await hmac(secret, parts[0]);
  return timingSafeEqual(parts[1], expected) ? payload : null;
}
export function bearer(request) {
  const h = request.headers.get('Authorization') || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
}
export async function requireAdmin(env, request) {
  const p = await verifyToken(env.ADMIN_SECRET, bearer(request));
  return p && (p.role === 'admin' || p.sub === 'admin') ? p : null;
}
export async function requireUser(env, request) {
  const p = await verifyToken(env.ADMIN_SECRET, bearer(request));
  return p && p.role === 'user' && p.sub ? p : null;
}
export function randomToken(bytes = 24) {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}
export const userKey = email => 'pool_user:' + email.toLowerCase();
export const tokenKey = token => 'pool_token:' + token;
export async function getUser(kv, email) {
  return kv.get(userKey(email), { type: 'json' });
}
export async function saveUser(kv, user) {
  await kv.put(userKey(user.account), JSON.stringify(user));
}
export async function issueSubToken(kv, user) {
  if (user.token) await kv.delete(tokenKey(user.token));
  user.token = randomToken(24);
  user.tokenUpdatedAt = new Date().toISOString();
  await kv.put(tokenKey(user.token), user.account.toLowerCase());
  await saveUser(kv, user);
  return user.token;
}
export function publicUser(user, origin) {
  const s = user.stats || {};
  return {
    account: user.account,
    disabled: !!user.disabled,
    subUrl: user.token ? origin + '/sub/' + user.token + '/clash.yaml' : null,
    stats: {
      pulls: s.pulls || 0,
      bytes: s.bytes || 0,
      lastPull: s.lastPull || null,
      lastUA: s.lastUA || null
    },
    createdAt: user.createdAt || null,
    tokenUpdatedAt: user.tokenUpdatedAt || null
  };
}
export function isExpired(dtStr) {
  if (!dtStr) return false;
  return new Date() > new Date(String(dtStr).replace(/-/g, '/'));
}
