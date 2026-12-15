// Bump this version whenever an app-shell file changes.
// CacheStorage is shared by every app on an origin, including separate Pages paths.
const CACHE_PREFIX = 'watermark-camera-shell-' + encodeURIComponent(self.registration.scope) + '-';
const CACHE_NAME = CACHE_PREFIX + 'v17';
const RELEASE = '2.1.0';
const APP_SHELL = ['index.html', 'camera.css', 'capture-engine.js', 'lens-controls.js', 'recording-recovery.js', 'review-frame.js', 'media-store.js', 'video-thumbnails.js', 'location-service.js', 'evidence.js', 'evidence-worker.js', 'verify.html', 'verify.js', 'vendor/noble-hashes/sha2.js', 'vendor/noble-hashes/_md.js', 'vendor/noble-hashes/_u64.js', 'vendor/noble-hashes/utils.js', 'manifest.json', 'icon.svg', 'icons/apple-touch-icon.png', 'icons/icon-192.png', 'icons/icon-512.png'];
const shellURL = name => new URL(name, self.registration.scope).href;
const TYPES = {
  html: ['text/html'], css: ['text/css'],
  js: ['application/javascript', 'text/javascript', 'application/ecmascript', 'text/ecmascript'],
  json: ['application/json', 'application/manifest+json'],
  svg: ['image/svg+xml'], png: ['image/png'],
};

// A CDN can serve an old index or a 200 error page while a release propagates.
// Reject that installation and let the previous worker keep serving its files.
async function validateAsset(cache, name) {
  const response = await cache.match(shellURL(name));
  const type = response?.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  const ext = name.split('.').pop();
  const invalid = () => { throw new Error('Incomplete app shell: ' + name); };
  if (response?.status !== 200 || response.redirected || !TYPES[ext]?.includes(type)) invalid();
  if (ext === 'png') {
    if (!(await response.arrayBuffer()).byteLength) invalid();
    return;
  }
  const body = (await response.text()).trim();
  if (!body || (ext !== 'html' && /^(?:<!doctype\s+html|<html)\b/i.test(body))) invalid();
  // A previous release can have exactly the same list of dependencies.
  // Do not pin an old camera or verification record format in the new cache.
  // A stale stylesheet shifts the text tile. The capture and location
  // modules must match the active camera page during a rolling update.
  if (['camera.css', 'capture-engine.js', 'location-service.js'].includes(name) &&
      !body.startsWith('/* Camera shell ' + RELEASE + ' */')) invalid();
  if (name === 'evidence.js' && !body.includes(`toolVersion: '${RELEASE}'`)) invalid();
  if (name === 'index.html') {
    if (!body.includes(`appVersion: '${RELEASE}'`)) invalid();
    for (const dependency of ['camera.css', 'capture-engine.js', 'lens-controls.js', 'recording-recovery.js', 'review-frame.js']) {
      if (!body.includes('./' + dependency)) invalid();
    }
  }
  if (name === 'verify.html' && !body.includes('./verify.js')) invalid();
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(CACHE_NAME);
      // addAll commits the complete shell together; a missing asset aborts installation.
      await cache.addAll(APP_SHELL.map(name => new Request(shellURL(name), { cache: 'reload', redirect: 'error' })));
      await Promise.all(APP_SHELL.map(name => validateAsset(cache, name)));
    } catch (error) {
      // Failed installations must leave the working version and its cache intact.
      try { await caches.delete(CACHE_NAME); } catch (_) { /* Storage may be unavailable. */ }
      throw error;
    }
    // Let existing windows keep their worker until they close. Forcing activation can
    // serve new JavaScript to an old page, or delete files that an old worker still needs.
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      // A nested path beginning with "-" also shares this prefix. Delete only
      // numbered versions of this exact deployment, never sibling applications.
      await Promise.all(keys.filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME &&
        /^v\d+$/.test(key.slice(CACHE_PREFIX.length))).map(key => caches.delete(key)));
    } catch (_) { /* Cleanup is best effort; cached launches must remain available. */ }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  const scope = new URL(self.registration.scope);
  if (event.request.method !== 'GET' || url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  // Only the app shell is cached. Location services remain network requests.
  const navigation = event.request.mode === 'navigate' &&
    (url.pathname === scope.pathname || url.pathname === new URL('index.html', scope).pathname);
  const asset = APP_SHELL.find(name => new URL(name, scope).pathname === url.pathname);
  if (!navigation && !asset) return;
  event.respondWith((async () => {
    try {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(shellURL(navigation ? 'index.html' : asset));
      if (cached) return cached;
    } catch (_) { /* A storage failure must not prevent an online launch. */ }
    return fetch(event.request);
  })());
});
