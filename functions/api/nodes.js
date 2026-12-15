// /api/nodes — sanitized node list for logged-in users (name/type/delay only).
import { json, verifyToken, bearer } from '../_lib.js';

export async function onRequest(context) {
  const { request, env } = context;
  if (!env.ADMIN_SECRET) return json({ success: false, error: 'server not configured' }, 500);
  const p = await verifyToken(env.ADMIN_SECRET, bearer(request));
  if (!p || (p.role !== 'user' && p.role !== 'admin' && p.sub !== 'admin')) return json({ success: false, error: 'unauthorized' }, 401);
  const url = new URL(request.url);
  const asset = await env.ASSETS.fetch(new URL('/clash.yaml', url.origin));
  if (!asset.ok) return json({ success: false, error: 'node file unavailable' }, 502);
  const text = await asset.text();
  const nodes = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('- name:')) continue;
    const raw = t.replace('- name:', '').trim().replace(/^['"]|['"]$/g, '');
    let type = 'VLESS', delay = 320;
    const m = raw.match(/\[(.*?)\|(\d+)ms\]/);
    if (m) { type = m[1]; delay = parseInt(m[2]); }
    nodes.push({ name: raw, type, delay });
  }
  return json({ success: true, nodes });
}
