// /sub/<token>/clash.yaml — per-user subscription, records pull stats.
import { tokenKey, getUser, saveUser, isExpired } from '../../_lib.js';

export async function onRequest(context) {
  const { request, env, params } = context;
  const kv = env.AUTH_KV;
  const token = params.token || '';
  if (!kv || !/^[A-Za-z0-9_-]{16,64}$/.test(token)) return new Response('not found', { status: 404 });
  const email = await kv.get(tokenKey(token));
  if (!email) return new Response('subscription link invalid or reset', { status: 404 });
  const user = await getUser(kv, email);
  if (!user || user.token !== token || user.disabled) return new Response('subscription unavailable', { status: 404 });
  const users = (await kv.get('hercinia_account_auth', { type: 'json' })) || [];
  const auth = users.find(a => a.account && a.account.toLowerCase() === email.toLowerCase());
  if (auth && isExpired(auth.auth_expire_time)) return new Response('authorization expired', { status: 403 });

  const url = new URL(request.url);
  const asset = await env.ASSETS.fetch(new URL('/clash.yaml', url.origin));
  if (!asset.ok) return new Response('node file unavailable', { status: 502 });
  const body = await asset.arrayBuffer();

  user.stats = user.stats || { pulls: 0, bytes: 0 };
  user.stats.pulls = (user.stats.pulls || 0) + 1;
  user.stats.bytes = (user.stats.bytes || 0) + body.byteLength;
  user.stats.lastPull = new Date().toISOString();
  user.stats.lastUA = (request.headers.get('user-agent') || '').slice(0, 120);
  context.waitUntil(saveUser(kv, user));

  return new Response(body, {
    headers: {
      'Content-Type': 'text/yaml; charset=utf-8',
      'Content-Disposition': 'attachment; filename="clash.yaml"',
      'Cache-Control': 'no-store',
      'subscription-userinfo': 'upload=0; download=' + user.stats.bytes + '; total=0; expire=0',
      'profile-update-interval': '2'
    }
  });
}
