const shell = 'todos-shell-v5';
const release = '__TODOS_RELEASE__';
self.addEventListener('message', event => {
  if (event.data === 'todos:check-release')
    event.source?.postMessage({type: 'todos:release', release});
});
const shareCache = 'todos-share-v1';
const assets = ['/todos/page-shell', '/todos/', '/todos/capture', '/todos/board.css', '/todos/app.js', '/todos/manifest.webmanifest', '/todos/icon.svg', '/todos/icon-maskable-192-v3.png', '/todos/icon-maskable-512-v3.png', '/todos/favicon.svg'];

async function refreshShell(cache) {
  await cache.addAll(assets.map(asset => new Request(asset, {cache: 'reload', redirect: 'error'})));
  for (const path of ['/todos/', '/todos/capture', '/todos/page-shell']) {
    const response = await cache.match(path, {ignoreVary: true});
    if (!(await response.text()).includes('data-todos-release="' + release + '"'))
      throw new Error('Incomplete Todos update');
  }
}

self.addEventListener('install', event => event.waitUntil((async () => {
  await refreshShell(await caches.open(shell));
  await self.skipWaiting();
})()));
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const key of await caches.keys()) {
    if (key.startsWith('todos-shell-') && key !== shell) await caches.delete(key);
  }
  await self.clients.claim();
})()));

self.addEventListener('fetch', event => {
  const {request} = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/todos/share' && request.method === 'POST') {
    event.respondWith((async () => {
      const form = await request.formData();
      const id = crypto.randomUUID();
      const draft = Object.fromEntries(['title', 'text', 'url'].map(key =>
        [key, String(form.get(key) || '').slice(0, 8000)]));
      const cache = await caches.open(shareCache);
      await cache.put('/todos/share-draft/' + id, Response.json(draft));
      return Response.redirect(new URL('/todos/capture?share=' + id, url), 303);
    })());
    return;
  }
  const deepPage = /^\/todos\/b\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\/?$/i.test(url.pathname);
  // A shared UUID opens the board's modal host. Its iframe uses the separately
  // cached editor shell; neither path places participant data in Cache Storage.
  const path = deepPage || url.pathname === '/todos' ? '/todos/' : url.pathname;
  if (request.method !== 'GET' || !assets.includes(path)) return;
  event.respondWith((async () => {
    const cache = await caches.open(shell);
    return await cache.match(path, {ignoreVary: true}) || fetch(request);
  })());
});
