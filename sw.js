/* 轻音 Service Worker — 静态资源缓存，弱网与离线秒开 */
var CACHE = 'qingyin-shell-27.10.1';
var IMG_CACHE = 'qingyin-covers-27.10.1';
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
    return Promise.all(keys.filter(function (k) {
      return k !== CACHE && k !== IMG_CACHE;
    }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);

  // 封面图片：独立缓存池，缓存优先+后台更新。弱网下不用每次穿透到网易云官方接口。
  // 必须在下面的 /api/ 排除规则之前处理（/api/pic 也走这里）。
  if (/^\/api\/pic(\?|$)/i.test(url.pathname + url.search) ||
      /\.(jpg|jpeg|png|webp|gif)(\?|$)/i.test(url.pathname)) {
    // 跨域图床（B站 i1.hdslb.com、网易云官方图床等）：SW 不代理、不缓存。
    // img 标签的 no-cors 请求本可直接加载，但 SW 里 fetch(req) 会触发 CORS 拒绝，
    // catch 回落到未命中的 hit=undefined → respondWith(undefined) 抛
    // "Failed to convert value to 'Response'" 疯狂刷屏，甚至拖垮页面资源加载。
    if (url.origin !== self.location.origin) return;
    e.respondWith(caches.open(IMG_CACHE).then(function (c) {
      return c.match(req).then(function (hit) {
        var net = fetch(req).then(function (r) {
          if (r && r.ok) { var copy = r.clone(); c.put(req, copy); }
          return r;
        }).catch(function () { return hit; });
        return hit || net;
      });
    }));
    return;
  }

  // 音频由 IndexedDB 管理，SW 不介入；动态 /api/ 接口不缓存住旧响应
  if (url.pathname.indexOf('/api/') === 0 || url.pathname.indexOf('/meting/') > -1 ||
      /audio|mp3|\.m4a/i.test(url.pathname)) return;

  if (url.origin === self.location.origin) {
    // 页面：网络优先，保证发版后用户一次刷新就拿到最新 index.html（含最新 JS 版本号）。
    // 只有断网/弱网失败时才回落缓存，避免长期卡在旧版（旧 JS 会引用失效的音源逻辑）。
    if (req.mode === 'navigate') {
      e.respondWith(fetch(req).then(function (r) {
        if (r && r.ok) {
          var copy = r.clone();
          caches.open(CACHE).then(function (c) { c.put('./index.html', copy); });
        }
        return r;
      }).catch(function () { return caches.match('./index.html'); }));
      return;
    }
    // 静态资源：缓存优先 + 后台更新，避免发版后用户长期卡在旧 JS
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
    return;
  }
});
