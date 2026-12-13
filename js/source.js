/* 音源层：QQ 音乐 JSONP 搜索 + 开源 Meting 解析直链/封面/歌词
   全站唯一的网络依赖；所有函数失败时均抛出可捕获错误，由 UI 层降级。 */
(function (global) {
  'use strict';

  var METING = [
    'https://api.injahow.cn/meting/'
  ];
  var QQ_SEARCH = 'https://c.y.qq.com/soso/fcgi-bin/client_search_cp';
  var KG_SEARCH = 'https://songsearch.kugou.com/song_search_v2';
  var TIMEOUT = 12000;
  // 弱网参数：请求超时放宽、失败重试+退避；避免极弱网下动辄 "Failed to fetch"
  var NET = { timeout: 18000, tries: 3, backoff: 700, partSize: 512 * 1024 };
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  /* Blob→ArrayBuffer，老安卓 WebView 无 Blob.arrayBuffer 时用 FileReader 兜底 */
  function blobBuffer(blob) {
    if (blob.arrayBuffer) return blob.arrayBuffer();
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () { resolve(fr.result); };
      fr.onerror = function () { reject(fr.error); };
      fr.readAsArrayBuffer(blob);
    });
  }
  // index.html 里设置 window.QINGYIN_CACHE_WORKER = 你的 Worker 域名。
  // 配置了就用 Worker 做音源网关（搜索 + 直链解析 + 缓存代理），未配置则回退 JSONP / Meting。

  function workerBase() {
    var w = global.QINGYIN_CACHE_WORKER;
    if (!w) return '';
    w = String(w).trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(w)) w = 'https://' + w;
    return w;
  }

  function unwrap(raw) {
    if (!raw) return null;
    if (raw.charAt(0) === '{' || raw.charAt(0) === '[') return JSON.parse(raw);
    var a = raw.indexOf('('), b = raw.lastIndexOf(')');
    if (a > -1 && b > a) return JSON.parse(raw.slice(a + 1, b));
    return JSON.parse(raw);
  }

  function jsonp(url, cbName, timeout) {
    return new Promise(function (resolve, reject) {
      var prev = global[cbName];
      var script = document.createElement('script');
      var done = false;
      var timer = setTimeout(function () { finish(); reject(new Error('网络超时')); }, timeout || TIMEOUT);
      function finish() {
        if (done) return;
        done = true;
        clearTimeout(timer);
        script.remove();
        try { global[cbName] = prev; } catch (e) { delete global[cbName]; }
      }
      global[cbName] = function (data) { finish(); resolve(data); };
      script.onerror = function () { finish(); reject(new Error('网络请求失败')); };
      script.src = url;
      script.async = true;
      document.head.appendChild(script);
    });
  }

  // QQ 音乐回调名固定为 callback，必须串行，避免并发覆盖
  var qqQueue = Promise.resolve();
  function qqJSONP(params) {
    var url = QQ_SEARCH + '?' + params;
    var task = qqQueue.then(function () { return jsonp(url, 'callback'); });
    qqQueue = task.catch(function () {});
    return task;
  }

  function strip(s) {
    return String(s == null ? '' : s).replace(/<[^>]*>/g, '').trim();
  }

  function normalizeQQ(d) {
    var mid = d.songmid || '';
    if (!mid) return null;
    var singers = d.singer;
    var artist = Array.isArray(singers)
      ? singers.map(function (x) { return strip(x.name); }).filter(Boolean).join(' / ')
      : strip(singers);
    return {
      id: mid,
      n: strip(d.songname || d.title),
      a: artist,
      al: strip(d.albumname),
      d: Math.round(Number(d.interval) || 0),
      s: 'tencent',
      albummid: strip(d.albummid),
      t: []
    };
  }

  function normalizeKG(d) {
    var hash = d.FileHash || d.Hash || '';
    if (!hash) return null;
    return {
      id: hash,
      n: strip(d.SongName || d.songname),
      a: strip(d.SingerName || d.singername),
      al: strip(d.AlbumName || d.albumname),
      d: Math.round((Number(d.Duration || d.duration) || 0) / 1000),
      s: 'kugou',
      t: []
    };
  }

  function fetchText(url, timeout) {
    var ms = timeout || TIMEOUT;
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () { if (!done) { done = true; reject(new Error('网络超时')); } }, ms);
      fetch(url, { mode: 'cors', cache: 'force-cache' }).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      }).then(function (t) {
        if (!done) { done = true; clearTimeout(timer); resolve(t); }
      }).catch(function (e) {
        if (!done) { done = true; clearTimeout(timer); reject(e); }
      });
    });
  }

  /* 给任意 Promise 加超时，避免请求挂起导致 UI 一直转圈 */
  function withTimeout(promise, ms, message) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () { if (!done) { done = true; reject(new Error(message || '请求超时')); } }, ms);
      promise.then(function (v) { if (!done) { done = true; clearTimeout(timer); resolve(v); } },
                  function (e) { if (!done) { done = true; clearTimeout(timer); reject(e); } });
    });
  }

  /* 带超时 + 指数退避重试的 fetch。弱网下单次 fetch 抛 "Failed to fetch"
     往往是抖动而非真断网，重试 2~3 次可救回大量误报。返回 Response。 */
  function fetchRetry(url, opts, tries, timeout, backoff) {
    opts = opts || {};
    tries = tries || NET.tries;
    timeout = timeout || NET.timeout;
    backoff = backoff || NET.backoff;
    function attempt(i) {
      return withTimeout(fetch(url, opts), timeout, '网络超时').then(function (r) {
        if (!r.ok && r.status !== 206) {
          var err = new Error('HTTP ' + r.status);
          err.status = r.status;
          throw err;
        }
        return r;
      }).catch(function (e) {
        if (i >= tries) throw e;
        // 408/429/5xx 与网络错误才重试；4xx（如 404 无音源）不浪费时间
        var status = e && e.status;
        if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) throw e;
        // 退避随次数递增并加抖动，极弱网下避免重试扎堆再次撞上拥塞
        var wait = Math.min(6000, backoff * Math.pow(1.8, i - 1)) + Math.random() * 250;
        return sleep(wait).then(function () { return attempt(i + 1); });
      });
    }
    return attempt(1);
  }

  /* 探测音频总长度与是否支持 Range。返回 {total, ranged}。
     支持 Range 才能分段续传；不支持则退回整首下载。 */
  function probeRange(url) {
    return fetchRetry(url, { headers: { Range: 'bytes=0-0' }, cache: 'no-store' }, 4, 12000, 900)
      .then(function (r) {
        var cr = r.headers.get('Content-Range') || '';
        var m = cr.match(/bytes\s+0-0\/(\d+)/i);
        if (r.status === 206 && m) return { total: Number(m[1]), ranged: true };
        var len = Number(r.headers.get('Content-Length')) || 0;
        return { total: len, ranged: false };
      }).catch(function () { return { total: 0, ranged: false }; });
  }

  /* 分段下载：逐段 Range 请求，每段落库回调 onPart(i, buf, total)，支持断点续传。
     have = 已缓存的段号数组，跳过不重复下；onProgress(pct, gotBytes)。
     任一段最多重试 NET.tries 次；段与段串行，避免弱网并发把带宽打满。 */
  function downloadSegmented(url, have, onPart, onProgress) {
    var done = Object.create(null);
    (have || []).forEach(function (i) { done[i] = true; });
    return probeRange(url).then(function (info) {
      if (!info.ranged || !info.total) {
        // 不支持 Range：退回整首流式下载，仍按固定段回调，便于统一落库
        return downloadOne(url, function (pct) { if (onProgress) onProgress(pct); }, 5, 120000, 1000).then(function (blob) {
          return blobBuffer(blob).then(function (buf) {
            var size = NET.partSize, n = Math.ceil(buf.byteLength / size);
            for (var i = 0; i < n; i++) {
              var part = buf.slice(i * size, Math.min((i + 1) * size, buf.byteLength));
              if (onPart) onPart(i, part, info.total || buf.byteLength);
            }
            return { total: buf.byteLength, parts: n };
          });
        });
      }
      var size = NET.partSize;
      var count = Math.ceil(info.total / size);
      var got = 0;
      Object.keys(done).forEach(function (i) {
        if (done[i]) got += Math.min(size, info.total - i * size);
      });
      if (onProgress) onProgress(Math.round(got / info.total * 100));
      var chain = Promise.resolve();
      var failed = [];
      for (var i = 0; i < count; i++) {
        (function (idx) {
          if (done[idx]) return;
          chain = chain.then(function () {
            var start = idx * size, end = Math.min(start + size, info.total) - 1;
            // 弱网下单段重试仍失败：吞掉错误、记下段号继续下一段；
            // 已成功的段已落库，UI 下次可只补失败段，不再整首重来、也不弹 Failed to fetch。
            return fetchRetry(url,
              { headers: { Range: 'bytes=' + start + '-' + end }, cache: 'no-store' },
              5, 30000, 900)
              .then(function (r) { return r.arrayBuffer(); })
              .then(function (buf) {
                if (!buf || buf.byteLength < 1) throw new Error('空段');
                if (onPart) onPart(idx, buf, info.total);
                got += buf.byteLength;
                if (onProgress) onProgress(Math.round(got / info.total * 100));
              }).catch(function () { failed.push(idx); });
          });
        })(i);
      }
      return chain.then(function () {
        return { total: info.total, parts: count, failed: failed };
      });
    });
  }

  /* QQ 音乐搜索：独立并行音源，失败返回空不影响其他平台 */
  function qqSearch(q, page, limit) {
    return withTimeout(qqJSONP('p=' + page + '&n=' + limit + '&w=' + q), TIMEOUT)
      .then(function (data) {
        var song = (((data || {}).data || {}).song) || {};
        var tracks = (song.list || []).map(normalizeQQ).filter(function (t) { return t && t.n; });
        tracks.total = Number(song.totalnum) || tracks.length;
        return tracks;
      }).catch(function () { return []; });
  }

  /* 酷狗搜索：独立并行音源，失败返回空不影响其他平台 */
  function kgSearch(q, page, limit) {
    var cb = 'kg_cb_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
    return withTimeout(jsonp(KG_SEARCH + '?keyword=' + q + '&page=' + page + '&pagesize=' + limit + '&callback=' + cb, cb), TIMEOUT)
      .then(function (data) {
        var list = (((data || {}).data || {}).lists) || [];
        return list.map(normalizeKG).filter(function (t) { return t && t.n; });
      }).catch(function () { return []; });
  }

  /* 兼容旧调用：网易云彻底失败时的兜底（现主搜索已并行各平台，此函数仅保留给外部引用） */
  function searchFallback(q, page, limit) {
    return qqSearch(q, page, limit).then(function (tracks) {
      return tracks.length ? tracks : kgSearch(q, page, limit);
    });
  }

  /* B站完整版搜索：并入主搜索结果，标记为 s='bilibili'。
     服务端按歌名/歌手/时长相关度排序并剔除伴奏，这里只做清洗与兜底。
     失败一律返回空数组，绝不影响网易云主结果。 */
  function biliSearch(keyword, limit) {
    var q = encodeURIComponent(keyword);
    var api = '/api/bili?a=search&q=' + q + '&title=' + q + '&p=1';
    return withTimeout(fetch(api, { cache: 'no-store' }).then(function (r) { return r.json(); }), TIMEOUT)
      .then(function (d) {
        var list = (d && d.tracks) || [];
        var inst = /(伴奏|纯音乐|纯音|无人声|karaoke|instrumental|消音|乐器版|架子鼓|鼓谱|打鼓|爵士鼓|钢琴版|吉他版|弹唱|乐器演奏|教学|教程|舞蹈|跳舞|跳操|dj版|dj混音|remix|降调|升调|加速|慢速|sped|slowed)/i;
        var seen = {};
        return list.filter(function (t) {
          if (!t || !t.id || !t.n || inst.test(t.n)) return false;
          if (seen[t.id]) return false;
          seen[t.id] = 1; return true;
        }).slice(0, limit || 8).map(function (t) {
          return {
            id: String(t.id), n: strip(t.n), a: strip(t.a || 'B站UP主'),
            al: 'B站 · 完整版', d: Number(t.d) || 0, s: 'bilibili',
            pic: urlAsHttps(t.pic || ''), bvid: String(t.id), t: []
          };
        });
      }).catch(function () { return []; });
  }

  /* 多平台交错合并：主源(网易云) + QQ + 酷狗 + B站 轮转插入，
     第一屏就能看到不同音源。跨平台同名同歌手去重，保留先出现的（主源优先）。
     B站服务端已按相关度排序并剔除伴奏/改编。 */
  function interleaveSources(main, extras) {
    var lists = [main || []].concat((extras || []).map(function (x) { return x || []; }));
    var idx = lists.map(function () { return 0; });
    var out = [], seen = {};
    function key(t) {
      return String(t.n || '').toLowerCase().replace(/\s|\(|\)|（|）|\[|\]/g, '').slice(0, 24) + '|' +
        String(t.a || '').toLowerCase().split(/[\/、,]/)[0].slice(0, 12);
    }
    function add(t) {
      var k = key(t);
      if (seen[k]) return;
      seen[k] = 1;
      out.push(t);
    }
    var total = lists.reduce(function (s, l) { return s + l.length; }, 0);
    for (var n = 0; n < total; n++) {
      var added = false;
      for (var s = 0; s < lists.length; s++) {
        if (idx[s] < lists[s].length) { add(lists[s][idx[s]++]); added = true; }
      }
      if (!added) break;
    }
    return out;
  }

  /* 兜底解析：直接请求 Meting 的 type=song */
  function metingMeta(track, server, pic) {
    var url = METING[0] + '?server=' + server + '&type=song&id=' + encodeURIComponent(track.id);
    return fetchText(url).then(function (text) {
      var data = unwrap(text);
      if (!data || data.error) throw new Error(data && data.error || '无可用音源');
      var item = Array.isArray(data) ? data[0] : data;
      if (!item || !item.url) throw new Error('该歌曲暂无可用音源');
      return {
        url: urlAsHttps(item.url),
        pic: item.pic ? urlAsHttps(item.pic) : pic,
        lrc: item.lrc ? urlAsHttps(item.lrc) : ''
      };
    });
  }

  function urlAsHttps(u) {
    return String(u || '').replace(/^http:\/\//, 'https://');
  }

  /* 单次下载：流式读 Blob，硬超时防挂死，进度按 3% 节流 */
  function downloadOne(url, onProgress, tries, timeout, backoff) {
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var t = timeout || 60000, n = tries || 3;
    var timer = setTimeout(function () { if (controller) controller.abort(); }, (t + 8000) * n);
    function done() { clearTimeout(timer); }
    var opts = { mode: 'cors', cache: 'no-store' };
    if (controller) opts.signal = controller.signal;
    // 整首下载也必须走重试；此前裸 fetch 一遇弱网抖动就抛 "Failed to fetch"
    return fetchRetry(url, opts, tries || 3, timeout || 60000, backoff).then(function (r) {
      if (!r.ok && r.status !== 206) throw new Error('下载失败 ' + r.status);
      var total = Number(r.headers.get('Content-Length')) || 0;
      if (!r.body || !onProgress) return r.blob().then(function (b) { done(); return b; }, function (e) { done(); throw e; });
      var reader = r.body.getReader();
      var chunks = [];
      var got = 0, last = -1;
      function pump() {
        return reader.read().then(function (res) {
          if (res.done) { done(); return new Blob(chunks, { type: r.headers.get('Content-Type') || 'audio/mpeg' }); }
          chunks.push(res.value);
          got += res.value.length;
          if (total) {
            var pct = Math.min(99, Math.round(got / total * 100));
            if (pct >= last + 3) { last = pct; onProgress(pct); }
          }
          return pump();
        });
      }
      return pump();
    }).catch(function (e) { done(); throw e; });
  }

  var Source = {
    /* 歌词地址：优先同源 EdgeOne Function（直连官方接口，无第三方限流），
       失败时再回退 Meting。只依赖 id/server，与音源直链解析解耦。 */
    lyricUrl: function (track) {
      if (!track || !track.id) return '';
      if (track.lrc) return String(track.lrc).replace(/^http:\/\//, 'https://');
      var server = track.s === 'kugou' ? 'kugou' : (track.s === 'netease' ? 'netease' : 'tencent');
      return '/api/lyric?server=' + encodeURIComponent(server) + '&id=' + encodeURIComponent(track.id);
    },

    /* 回退歌词地址：第三方 Meting（有每日限额，仅作兜底） */
    lyricFallbackUrl: function (track) {
      if (!track || !track.id) return '';
      var server = track.s === 'kugou' ? 'kugou' : (track.s === 'netease' ? 'netease' : 'tencent');
      return METING[0] + '?server=' + server + '&type=lrc&id=' + encodeURIComponent(track.id);
    },

    /* 关键词搜索：同源 EdgeOne 函数（网易云官方接口，直连稳定无限额）优先，
       失败再退 Worker 网关 → QQ/酷狗 JSONP。page 从 1 开始。
       全链路统一到网易云后，搜索结果的 id/server 与同源直链/歌词/封面接口一一对应。 */
    search: function (keyword, page, limit) {
      page = page || 1;
      limit = limit || 30;
      var kw = String(keyword || '').trim();
      if (!kw) return Promise.resolve([]);
      var q = encodeURIComponent(kw);

      function parseTracks(text) {
        var d = unwrap(text);
        if (!d || !Array.isArray(d.tracks)) throw new Error('bad response');
        var tracks = d.tracks.filter(function (t) { return t && t.n; });
        if (!tracks.length && page === 1) throw new Error('empty tracks');
        tracks.total = Number(d.total) || tracks.length;
        return tracks;
      }
      function legacy() {
        // 同源失败直接走 JSONP/酷狗兜底：Worker 域名在国内常 QUIC 超时，
        // 加它只会让搜索转圈十几秒（日志里 QUIC_NETWORK_IDLE_TIMEOUT）。
        return searchFallback(q, page, limit);
      }

      var api = '/api/search?q=' + q + '&p=' + page + '&n=' + limit;
      var mainP = fetchRetry(api, { mode: 'cors', cache: 'no-store' }, 2).then(function (r) {
        return r.text();
      }).then(parseTracks).catch(function () { return legacy(); });

      // 四路音源并行搜索，任一失败只返回空数组，绝不影响其他平台。
      // 第一页才并入 QQ/酷狗/B站做补充，翻页只走网易云主曲库（避免重复堆积）。
      var extraP = page === 1
        ? Promise.all([
            qqSearch(q, 1, Math.min(limit, 12)),
            kgSearch(q, 1, Math.min(limit, 12)),
            biliSearch(kw, 8)
          ])
        : Promise.resolve([[], [], []]);
      return Promise.all([mainP, extraP]).then(function (both) {
        var main = both[0] || [];
        var extras = both[1] || [[], [], []];
        var qq = extras[0] || [], kg = extras[1] || [], bili = extras[2] || [];
        // 各平台交错插入前排：网易云 → QQ → 酷狗 → B站 轮转，
        // 让用户第一屏就能看到多个音源（配合搜索页的音源筛选栏）。
        var out = interleaveSources(main, [qq, kg, bili]);
        out.total = (Number(main.total) || main.length) + qq.length + kg.length + bili.length;
        return out;
      });
    },

    /* 解析播放地址：同源优先 → Worker → Meting。
       同源 /api/url 在服务端经 Worker 出口解析网易云直链，稳定可达且国内直连快。
       浏览器直连 Worker 域名在国内常被 ERR_CONNECTION_RESET（GFW/运营商重置），
       绝不能作为主源——否则每次播放都要等连接失败再回落，表现为"音源不可用"。
       Worker 只在同源失败时兜底。 */
    meta: function (track, br) {
      // B站曲目直接走 B站解析（用 bvid 拿音频直链），绝不落到网易云/Meting，
      // 否则拿 bvid 当歌曲 id 去查网易云必然失败或串歌。
      if (track.s === 'bilibili') return Source.biliMeta(track);
      var server = track.s === 'kugou' ? 'kugou' : (track.s === 'netease' ? 'netease' : 'tencent');
      var wb = workerBase();
      var pic = track.pic ? String(track.pic).replace(/^http:\/\//, 'https://') : '';
      br = br || 'high';

      function meting() { return metingMeta(track, server, pic); }

      function worker() {
        if (!wb) return Promise.reject(new Error('无 Worker'));
        // Worker 域名在国内常遭 QUIC 空闲超时，给短超时避免干等十几秒
        return withTimeout(
          fetchText(wb + '/?a=url&server=' + encodeURIComponent(server) +
            '&id=' + encodeURIComponent(track.id) + '&br=' + encodeURIComponent(br), 6000)
        ).then(function (text) {
          var d = unwrap(text);
          if (!d || !d.url) throw new Error(d && d.error || 'Worker 无直链');
          return { url: urlAsHttps(d.url), pic: pic || (track.pic || ''), lrc: d.lrc || track.lrc || '', br: d.br };
        });
      }

      // 同源主源：EdgeOne 服务端已通过 Worker 出口拿到直链，浏览器直连同源快且稳。
      // 偶发抖动时先同源重试一次（换 no-store 请求），不要立刻跳到 QUIC 不稳的 Worker。
      var api = '/api/url?server=' + encodeURIComponent(server) + '&id=' + encodeURIComponent(track.id) + '&br=' + encodeURIComponent(br);
      function sameOrigin() {
        return fetchRetry(api, { mode: 'cors', cache: 'no-store' }).then(function (r) {
          return r.text();
        }).then(function (text) {
          var d = unwrap(text);
          if (!d || !d.url) throw new Error('同源未解析到直链');
          return { url: urlAsHttps(d.url), pic: pic, lrc: track.lrc || '', br: d.br };
        });
      }
      // 自动降级 B站只针对网易云试听版（绕开 30s 试听）。
      // QQ/酷狗是用户明确选的音源，解析失败必须如实报错，绝不能偷换成 B站视频声音。
      var allowBiliFallback = server === 'netease' && !(track && track.noBiliFallback);
      // 区分"上游明确回答无直链"与"网络抖动/超时"：只有前者才把该音源判死并从列表剔除。
      // 弱网下 all-fail 常见是超时，若也剔除会把本来能播的歌误删。
      function definitive(e) {
        var m = String((e && e.message) || e || '');
        return /同源未解析到直链|无可用音源|无可用直链|unknown song|Worker 无直链/i.test(m)
          && !/network|failed to fetch|timeout|超时|abort|http\s*[45]\d\d/i.test(m);
      }
      return sameOrigin().catch(function (e1) {
        return sameOrigin().catch(function (e2) {   // 同源二次尝试（抖动恢复）
          return worker().catch(function (e3) {      // Worker 兜底（短超时）
            return meting().catch(function (e4) {
              if (allowBiliFallback) return Source.biliMeta(track);
              var err = new Error('该音源暂无可用直链');
              var noSrc = [e1, e2, e3, e4].some(definitive);
              if (noSrc) err.noSource = true;
              else { err.message = '网络暂时不稳，无法获取音源'; err.network = true; }
              throw err;
            });
          });
        });
      });
    },

    /* B站完整版音源：用歌名+歌手搜B站视频，按相关度（歌名/歌手/时长匹配，
       排除翻唱现场歌单）选最贴近原曲的版本。用于绕开网易云 30/45 秒试听限制。
       仅在常规音源失败或用户主动选择时调用，不参与常规加载路径。
       返回同源 /api/bili 代理地址（带 Referer 才能播）。 */
    biliNorm: function (s) {
      return String(s == null ? '' : s).replace(/&[a-z]+;/gi, ' ').toLowerCase()
        .replace(/[\s\u3000]/g, '').replace(/[^\u4e00-\u9fa5a-z0-9]/g, '');
    },
    biliPick: function (list, title) {
      if (!list || !list.length) return null;
      // 伴奏/纯音乐硬过滤：服务端已剔，这里再挡一层（旧缓存/兼容路径也安全）。
      // 用户自己搜伴奏时 title 含伴奏词，此时不过滤。
      var instrumental = /(伴奏|纯音乐|纯音|无人声|无vocals|karaoke|卡拉ok|instrumental|backing\s*track|消音|乐器版|伴奏版|纯伴奏|架子鼓|鼓谱|打鼓|爵士鼓|钢琴版|钢琴独奏|吉他版|吉他独奏|弹唱|乐器演奏|教学|教程|讲解|舞蹈|跳舞|跳操|dj版|dj混音|remix|降调|升调|加速|慢速|sped|slowed)/i;
      var wantInst = instrumental.test(String(title || ''));
      var pool = wantInst ? list : list.filter(function (v) { return !instrumental.test(v.n || ''); });
      if (!pool.length) return null;          // 全是伴奏 → 宁可不播，也不放伴奏
      if (!title) return pool[0];
      var raw = String(title).trim();
      var bases = [this.biliNorm(raw)];
      var main = raw.replace(/[（(【\[].*?[）)】\]]/g, '').trim();
      if (main) bases.push(this.biliNorm(main));
      bases = bases.filter(Boolean).filter(function (v, i, a) { return a.indexOf(v) === i; });
      // 服务端已按相关度排序，取第一个标题含歌名的即可；都不含则用服务端首选兜底
      for (var i = 0; i < pool.length; i++) {
        var tn = this.biliNorm(pool[i].n);
        if (bases.some(function (b) { return tn.indexOf(b) >= 0; })) return pool[i];
      }
      return pool[0];
    },
    biliMeta: function (track) {
      // 搜索结果里已经是明确的 B站视频（带 bvid）：直接解析，不再搜一次。
      // 这样点列表里的 B站曲目就是它本身，不会因二次搜索串到别的视频。
      if (track && track.bvid) {
        return withTimeout(
          fetch('/api/bili?a=url&bvid=' + encodeURIComponent(track.bvid), { cache: 'no-store' })
            .then(function (r) { return r.json(); }), TIMEOUT
        ).then(function (u) {
          if (!u || !u.url) throw new Error('B站音频解析失败');
          return {
            url: u.url, pic: track.pic || '', lrc: '', dur: u.dur || track.d || 0, br: 0,
            from: 'bilibili', bvid: String(track.bvid), cid: u.cid || '', title: track.n || ''
          };
        });
      }
      var q = String((track && track.n) || '').trim();
      if (!q) return Promise.reject(new Error('缺少歌名'));
      var artist = String((track && track.a) || '').split(/\s*\/\s*/)[0].trim();
      if (artist) q += ' ' + artist;
      var param = '/api/bili?a=search&q=' + encodeURIComponent(q) +
        '&title=' + encodeURIComponent(track.n || '') +
        '&artist=' + encodeURIComponent(artist) +
        '&dur=' + encodeURIComponent(String(track.d || 0)) + '&p=1';
      return withTimeout(
        fetch(param, { cache: 'no-store' })
          .then(function (r) { return r.json(); }), TIMEOUT
      ).then(function (d) {
        var list = (d && d.tracks) || [];
        if (!list.length) throw new Error('B站无相关完整版');
        var pick = Source.biliPick(list, track.n);
        if (!pick) throw new Error('B站仅找到伴奏版，已跳过');
        return withTimeout(
          fetch('/api/bili?a=url&bvid=' + encodeURIComponent(pick.id), { cache: 'no-store' })
            .then(function (r) { return r.json(); }), TIMEOUT
        ).then(function (u) {
          if (!u || !u.url) throw new Error('B站音频解析失败');
          return {
            url: u.url, pic: pick.pic || '', lrc: '', dur: u.dur || 0, br: 0,
            from: 'bilibili', bvid: pick.id, cid: u.cid || '', title: pick.n
          };
        });
      });
    },

    /* B站字幕歌词：有 CC/AI 字幕时同源；免登录大多为空，返回 '' 让上层回退原曲歌词 */
    biliLyric: function (bvid, cid) {
      if (!bvid) return Promise.resolve('');
      return withTimeout(
        fetch('/api/bili?a=lyric&bvid=' + encodeURIComponent(bvid) +
          (cid ? '&cid=' + encodeURIComponent(cid) : ''), { cache: 'no-store' })
          .then(function (r) { return r.json(); }), TIMEOUT
      ).then(function (d) { return (d && d.ok && d.lrc && d.lrc.indexOf('[') > -1) ? d.lrc : ''; })
        .catch(function () { return ''; });
    },

    /* 歌词文本：no-store 避免缓存住空响应；直取 Meting，不经过 Worker 网关 */
    lyric: function (url) {
      if (!url) return Promise.resolve('');
      return fetchRetry(url, { mode: 'cors', cache: 'no-store' }, 3)
        .then(function (r) { return r.text(); })
        .catch(function () { return ''; });
    },

    /* 探测音频是否可用（HEAD/Range），弱网下给 UI 明确反馈 */
    probe: function (url) {
      return fetch(url, { method: 'GET', headers: { Range: 'bytes=0-0' }, cache: 'no-store' })
        .then(function (r) { return r.ok || r.status === 206; })
        .catch(function () { return false; });
    },

    /* 下载完整音频 Blob：官方 CDN 允许跨域，直连少一跳；失败才用 Worker 代理兜底 */
    download: function (url, onProgress) {
      var direct = String(url);
      var proxy = '';
      if (global.QINGYIN_CACHE_WORKER && /^https:$/.test(location.protocol)) {
        var worker = String(global.QINGYIN_CACHE_WORKER).trim().replace(/\/+$/, '');
        if (!/^https?:\/\//i.test(worker)) worker = 'https://' + worker;
        proxy = worker + '/?url=' + encodeURIComponent(direct);
      } else if (global.QINGYIN_CACHE_PROXY) {
        proxy = global.QINGYIN_CACHE_PROXY(direct);
      }
      return downloadOne(direct, onProgress).catch(function (e) {
        if (!proxy || proxy === direct) throw e;
        return downloadOne(proxy, onProgress);
      });
    },

    /* 分段续传下载：弱网下逐段写入缓存，中断后可续。
       have=已缓存段号，onPart(i,buf,total) 每段落库回调，onProgress(pct) 进度。 */
    downloadSegmented: function (url, have, onPart, onProgress) {
      return downloadSegmented(url, have, onPart, onProgress);
    },

    /* 统一弱网重试请求：给歌词/封面/接口用，失败自动退避重试 */
    fetchRetry: fetchRetry
  };

  global.Source = Source;
})(window);
