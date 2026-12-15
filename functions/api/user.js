// /api/user — passwordless login: account in KV (activated, not expired, not disabled) is let in.
// Own sub link + pull stats, self reset.
import { json, verifyToken, bearer, getUser, saveUser, issueSubToken, publicUser, signToken, isExpired } from '../_lib.js';

async function accountAuth(kv, email) {
  const users = (await kv.get('hercinia_account_auth', { type: 'json' })) || [];
  return users.find(a => a.account && a.account.toLowerCase() === email.toLowerCase()) || null;
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
  const kv = env.AUTH_KV;
  if (!kv || !env.ADMIN_SECRET) return json({ success: false, error: 'server not configured' }, 500);
  const origin = new URL(request.url).origin;

  if (request.method === 'GET') {
    const p = await verifyToken(env.ADMIN_SECRET, bearer(request));
    if (!p || p.role !== 'user') return json({ success: false, error: 'unauthorized' }, 401);
    const user = await getUser(kv, p.sub);
    if (!user) return json({ success: false, error: 'user not found' }, 404);
    const auth = await accountAuth(kv, p.sub);
    return json({ success: true, user: publicUser(user, origin), authExpire: auth ? auth.auth_expire_time : null });
  }

  if (request.method !== 'POST') return json({ success: false, error: 'method not allowed' }, 405);
  let body;
  try { body = await request.json(); } catch (e) { return json({ success: false, error: 'invalid json' }, 400); }
  const action = body.action || '';

  if (action === 'check') {
    const email = (body.account || '').trim().toLowerCase();
    if (!email.includes('@')) return json({ success: true, status: 'invalid' });
    const auth = await accountAuth(kv, email);
    if (!auth) return json({ success: true, status: 'new' });
    if (isExpired(auth.auth_expire_time)) return json({ success: true, status: 'expired', authExpire: auth.auth_expire_time });
    const user = await getUser(kv, email);
    if (user && user.disabled) return json({ success: true, status: 'disabled', authExpire: auth.auth_expire_time });
    return json({ success: true, status: 'active', authExpire: auth.auth_expire_time });
  }

  if (action === 'login') {
    const email = (body.account || '').trim().toLowerCase();
    if (!email.includes('@')) return json({ success: false, error: '请输入邮箱账号' }, 400);
    const auth = await accountAuth(kv, email);
    if (!auth) return json({ success: false, error: '该账号未激活，请先用授权码激活' }, 403);
    if (isExpired(auth.auth_expire_time)) return json({ success: false, error: '授权已到期，请用新授权码续期' }, 403);
    let user = await getUser(kv, email);
    if (!user) {
      user = { account: email, stats: { pulls: 0, bytes: 0 }, createdAt: new Date().toISOString() };
      await saveUser(kv, user);
    }
    if (user.disabled) return json({ success: false, error: '账号已被站长停用' }, 403);
    if (!user.token) await issueSubToken(kv, user);
    const session = await signToken(env.ADMIN_SECRET, {
      sub: email, role: 'user', exp: Math.floor(Date.now() / 1000) + 30 * 86400
    });
    return json({ success: true, session, user: publicUser(user, origin), authExpire: auth.auth_expire_time });
  }

  // Authenticated actions
  const p = await verifyToken(env.ADMIN_SECRET, bearer(request));
  if (!p || p.role !== 'user') return json({ success: false, error: 'unauthorized' }, 401);
  const user = await getUser(kv, p.sub);
  if (!user) return json({ success: false, error: 'user not found' }, 404);
  if (user.disabled) return json({ success: false, error: '账号已被站长停用' }, 403);

  if (action === 'reset_token') {
    await issueSubToken(kv, user);
    return json({ success: true, user: publicUser(user, origin) });
  }
  return json({ success: false, error: 'unknown action' }, 400);
}
