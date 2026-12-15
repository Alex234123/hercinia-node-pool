// /api/admin/users — admin list / reset token / disable / enable.
import { json, requireAdmin, getUser, saveUser, issueSubToken, publicUser, tokenKey } from '../../_lib.js';

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
  const kv = env.AUTH_KV;
  if (!kv || !env.ADMIN_SECRET) return json({ success: false, error: 'server not configured' }, 500);
  if (!(await requireAdmin(env, request))) return json({ success: false, error: 'unauthorized' }, 401);
  const origin = new URL(request.url).origin;

  if (request.method === 'GET') {
    const authUsers = (await kv.get('hercinia_account_auth', { type: 'json' })) || [];
    const list = [];
    let cursor;
    do {
      const page = await kv.list({ prefix: 'pool_user:', cursor, limit: 100 });
      for (const k of page.keys) {
        const u = await kv.get(k.name, { type: 'json' });
        if (!u) continue;
        const auth = authUsers.find(a => a.account && a.account.toLowerCase() === u.account.toLowerCase());
        list.push({ ...publicUser(u, origin), authExpire: auth ? auth.auth_expire_time : null });
      }
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
    // Authorized accounts that have not logged in yet
    for (const a of authUsers) {
      if (!list.some(u => u.account.toLowerCase() === (a.account || '').toLowerCase())) {
        list.push({ account: a.account, disabled: false, subUrl: null,
          stats: { pulls: 0, bytes: 0, lastPull: null }, authExpire: a.auth_expire_time });
      }
    }
    list.sort((x, y) => (y.stats.pulls || 0) - (x.stats.pulls || 0));
    return json({ success: true, users: list });
  }

  if (request.method !== 'POST') return json({ success: false, error: 'method not allowed' }, 405);
  let body;
  try { body = await request.json(); } catch (e) { return json({ success: false, error: 'invalid json' }, 400); }
  const email = (body.account || '').trim().toLowerCase();
  let user = await getUser(kv, email);
  if (!user) {
    user = { account: email, stats: { pulls: 0, bytes: 0 }, createdAt: new Date().toISOString() };
  }
  if (body.action === 'reset_token') {
    await issueSubToken(kv, user);
  } else if (body.action === 'disable') {
    user.disabled = true;
    if (user.token) await kv.delete(tokenKey(user.token));
    await saveUser(kv, user);
  } else if (body.action === 'enable') {
    user.disabled = false;
    await saveUser(kv, user);
    if (!user.token) await issueSubToken(kv, user);
    else await kv.put(tokenKey(user.token), email);
  } else {
    return json({ success: false, error: 'unknown action' }, 400);
  }
  return json({ success: true, user: publicUser(user, origin) });
}
