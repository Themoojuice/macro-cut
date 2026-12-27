// Network-first (new commits show up immediately), falling back to cache so the app also works offline in the field.
// Every file is checked with the server (cache: 'no-cache'), and handed to the page marked "check again next time":
// GitHub Pages lets browsers reuse files for 10 minutes without asking (the page itself keeps them in memory across a
// reload too), so straight after an update the page could run a new app.js with an old engine.js.
const CACHE = 'macrocut-v50';
const SHELL = ['./', './index.html', './css/app.css?v=44', './js/app.js?v=44', './js/core.js', './js/gpu.js', './js/media.js', './js/engine.js', './js/track-worker.js', './js/motion-worker.js', './js/store.js', './js/look.js', './js/focus.js', './js/sound.js', './js/sound-worker.js', './js/soundctl.js', './js/stopwatch.js', './js/stackscore.js', './js/band.js', './js/light.js', './js/expo.js', './js/clipcfg.js', './js/match.js', './js/mp4join.js', './js/subject.js', './js/subject-worker.js', './js/subject.wasm', './js/subject.bin',
  './js/app/base.js', './js/app/clip.js', './js/app/timeline.js', './js/app/controls.js', './js/app/freeze.js', './js/app/replay.js', './js/app/sound.js', './js/app/stills.js', './js/app/export.js', './js/app/batch.js', './js/app/clips.js', './js/app/guard.js', './js/app/history.js', './js/app/boot.js', './js/app/lookpanel.js', './js/app/stackgame.js', './js/app/bestbits.js', './js/app/lighttools.js', './js/app/spider.js',
  './vendor/mp4box.all.min.js', './vendor/mp4-muxer.js', './manifest.json'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
const checkAgain = res => {
  if (!res || res.type === 'opaque' || !res.body) return res;
  const h = new Headers(res.headers); h.set('Cache-Control', 'no-cache');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
};
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  // (a page load can't be copied with new options, so it is asked for again by its address)
  const fresh = req.mode === 'navigate' ? new Request(req.url, { cache: 'no-cache', credentials: 'same-origin' }) : new Request(req, { cache: 'no-cache' });
  e.respondWith(
    fetch(fresh).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return checkAgain(res);
    }).catch(() => caches.match(req, { ignoreSearch: false }).then(r => r || caches.match(req, { ignoreSearch: true })).then(checkAgain))
  );
});
// Tapping the "video ready" notification brings MacroCut back to the front.
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    for (const c of cs) if ('focus' in c) return c.focus();
    return self.clients.openWindow('./');
  }));
});
