/* 轻音 Service Worker — 静态资源缓存，弱网与离线秒开 */
var CACHE = 'qingyin-shell-v2';
var SHELL = [
  './', './index.html', './manifest.webmanifest', './icon.svg',
  './css/style.css', './js/source.js', './js/db.js', './js/app.js',
  './data/library.json'
];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) {
    return Promise.all(SHELL.map(function (u) {
      return c.add(u).catch(function () {});
    }));
  }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);

  // 音频由 IndexedDB 管理，SW 不介入
  if (url.pathname.indexOf('/meting/') > -1 || /audio|mp3|\.m4a/i.test(url.pathname)) return;

  if (url.origin === self.location.origin) {
    // 页面：网络优先，离线回退缓存
    if (req.mode === 'navigate') {
      e.respondWith(fetch(req).then(function (r) {
        var copy = r.clone();
        caches.open(CACHE).then(function (c) { c.put('./index.html', copy); });
        return r;
      }).catch(function () { return caches.match('./index.html'); }));
      return;
    }
    // 静态资源：缓存优先
    e.respondWith(caches.match(req).then(function (hit) {
      if (hit) return hit;
      return fetch(req).then(function (r) {
        if (r.ok) {
          var copy = r.clone();
          caches.open(CACHE).then(function (c) { c.put(req, copy); });
        }
        return r;
      });
    }));
    return;
  }

  // 跨域封面 / 歌词：stale-while-revalidate
  if (/\.(jpg|jpeg|png|webp|svg)(\?|$)/i.test(url.pathname) || /type=(pic|lrc)/i.test(url.search)) {
    e.respondWith(caches.match(req).then(function (hit) {
      var net = fetch(req).then(function (r) {
        if (r.ok) {
          var copy = r.clone();
          caches.open(CACHE).then(function (c) { c.put(req, copy); });
        }
        return r;
      }).catch(function () { return hit; });
      return hit || net;
    }));
  }
});
