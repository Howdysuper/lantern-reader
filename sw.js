// Keeps the app on the device so it opens without internet, and handles updates.
// publish.mjs fills in the version and the file list. Books are stored elsewhere
// and are never touched here.
const VERSION = '__VERSION__';
const FILES = ['__FILES__'];
const APP = 'lantern-app-' + VERSION, ENGINE = 'lantern-engine-1';

// Each file comes with its SHA-256 hash. For a moment after publishing, the web host can still hand out
// old files, and a mix of two versions must never be installed. If a file stays wrong, the browser
// keeps the version it has and tries again later.
async function save(cache, [path, hash]) {
  for (let tries = 1; ; tries++) {
    const res = await fetch(`${path}?v=${VERSION}${tries > 1 ? '.' + tries : ''}`, { cache: 'reload' }).catch(() => null);
    if (res?.ok) {
      const copy = res.clone(), sum = new Uint8Array(await crypto.subtle.digest('SHA-256', await res.arrayBuffer()));
      if ([...sum].map((b) => b.toString(16).padStart(2, '0')).join('') === hash) return cache.put(path, copy);
    }
    if (tries === 5) throw new Error(`${path} doesn’t match version ${VERSION}.`);
    await new Promise((r) => setTimeout(r, 2000 * tries));
  }
}
// The browser can activate a worker on its own when the last window closes.
// Keep the app release separate from that lifecycle: only a tap changes the choice.
const CHOICE = 'lantern-release', KEY = './selected-release';
async function selected() {
  const saved = await (await caches.open(CHOICE)).match(KEY);
  return saved ? saved.text() : APP;
}
async function choose(name) {
  await (await caches.open(CHOICE)).put(KEY, new Response(name));
}
addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(APP);
    await Promise.all(FILES.map((f) => save(cache, f)));
    // Record who can actually see the old Update now button. The legacy page
    // sends the very same message on a refresh, but from a new window client.
    const open = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    await (await caches.open(CHOICE)).put('./offered-' + VERSION, new Response(JSON.stringify(open.map(w => w.id))));
    // Migrate a previously installed reader without changing what it serves.
    if (!(await (await caches.open(CHOICE)).match(KEY))) {
      const keys = (await caches.keys()).filter(k => k.startsWith('lantern-app-') && k !== APP);
      let initial = APP;
      if (self.registration.active) for (const k of keys) {
        const prior = await caches.open(k);
        if (await prior.match('./') && await prior.match('app.js') && await prior.match('version.js')) { initial = k; break; }
      }
      await choose(initial);
    }
  })());
});
async function tidy() {
  const current = await selected();
  for (const k of await caches.keys()) if (k.startsWith('lantern-app-') && k !== APP && k !== current) await caches.delete(k);
}
addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    if (!(await caches.has(await selected()))) await choose(APP);
    await tidy();
    await (await caches.open(CHOICE)).delete('./offered-' + VERSION);
    await clients.claim();
  })());
});
addEventListener('message', (e) => {
  if (!['update', 'apply-release'].includes(e.data) || !e.source) return;
  e.waitUntil((async () => {
    // Older readers also request activation on opening a second tab. They reload
    // every tab on controllerchange, so never grant that request over another reader.
    const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (windows.some(w => w.id !== e.source.id)) {
      e.source.postMessage('close-other-readers'); return;
    }
    if (e.data === 'update') {
      const offered = await (await caches.open(CHOICE)).match('./offered-' + VERSION);
      if (!offered || !(await offered.json()).includes(e.source.id)) {
        // A refresh can activate the worker, but must keep the previous release.
        await self.skipWaiting(); return;
      }
    }
    await choose(APP);
    if (self.registration.waiting) await self.skipWaiting();
    else { await tidy(); e.source.postMessage('release-applied'); }
  })());
});

// A closed reader may reopen after automatic worker activation. Offer the same
// button on the previous release, even offline, without changing the cached files.
async function offerUpdate(page) {
  const headers = new Headers(page.headers);
  for (const key of ['content-length', 'content-encoding', 'etag']) headers.delete(key);
  const html = (await page.text()).replace('</body>', '<script src="./lib/choose-release.js"></script></body>');
  return new Response(html, { headers });
}

addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith((async () => {
    const current = await selected();
    if (url.pathname === '/lib/choose-release.js') return (await caches.open(APP)).match('lib/choose-release.js');
    const app = await caches.open(current);
    const hit = await app.match(e.request.mode === 'navigate' ? './' : e.request, { ignoreSearch: true });
    if (hit) return current !== APP && e.request.mode === 'navigate' ? offerUpdate(hit) : hit;
    if (!url.pathname.startsWith('/vendor/')) return fetch(e.request);
    // The voice engine is large, so it is saved the first time it is used.
    const engine = await caches.open(ENGINE);
    const saved = await engine.match(e.request);
    if (saved) return saved;
    const res = await fetch(e.request);
    if (res.ok) e.waitUntil(engine.put(e.request, res.clone()).catch(() => {}));
    return res;
  })());
});
