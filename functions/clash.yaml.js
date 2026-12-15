// Old public subscription link is retired; per-user links only.
export async function onRequest() {
  return new Response('公开订阅链接已停用，请登录 https://pool.hercinia.kdns.fr/ 获取专属订阅链接。\n', {
    status: 404,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}
