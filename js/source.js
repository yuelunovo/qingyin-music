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
            pic: biliPic(t.pic || ''), bvid: String(t.id), t: []
          };
        });
      }).catch(function () { return []; });
  }

  /* 咪咕搜索：官方 H5 接口同源代理。搜索结果自带封面/歌词直链与 contentId，
     播放时凭 contentId + copyrightId 走官方 H5 v2.4 拿原始 CDN 直链。 */
  function miguSearch(keyword, limit) {
    var api = '/api/migu?a=search&q=' + encodeURIComponent(keyword) + '&p=1&n=' + (limit || 12);
    return withTimeout(fetch(api, { cache: 'no-store' }).then(function (r) { return r.json(); }), TIMEOUT)
      .then(function (d) {
        var list = (d && d.tracks) || [];
        var seen = {};
        return list.filter(function (t) {
          if (!t || !t.id || !t.n || seen[t.id]) return false;
          seen[t.id] = 1;
          return true;
        }).slice(0, limit || 12).map(function (t) {
          return {
            id: String(t.id), n: strip(t.n), a: strip(t.a), al: strip(t.al),
            d: Number(t.d) || 0, s: 'migu', pic: urlAsHttps(t.pic || ''),
            lrc: urlAsHttps(t.lrc || ''), cp: String(t.cp || ''), t: []
          };
        });
      }).catch(function () { return []; });
  }

  /* 酷我搜索：r.s 官方接口同源代理。结果只带 rid，播放时再用歌名+歌手重新解析，
     由服务端做同名校验与音频魔数校验，避免伴奏/串歌。 */
  function kuwoSearch(keyword, limit) {
    var api = '/api/kuwo?a=search&q=' + encodeURIComponent(keyword) + '&p=1&n=' + (limit || 12);
    return withTimeout(fetch(api, { cache: 'no-store' }).then(function (r) { return r.json(); }), TIMEOUT)
      .then(function (d) {
        var list = (d && d.tracks) || [];
        var seen = {};
        return list.filter(function (t) {
          if (!t || !t.id || !t.n || seen[t.id]) return false;
          seen[t.id] = 1;
          return true;
        }).slice(0, limit || 12).map(function (t) {
          return {
            id: String(t.id), n: strip(t.n), a: strip(t.a), al: strip(t.al),
            d: Number(t.d) || 0, s: 'kuwo', pic: urlAsHttps(t.pic || ''),
            lrc: '', t: []
          };
        });
      }).catch(function () { return []; });
  }

  /* 多平台交错合并：主源(网易云) + 咪咕 + 酷我 + B站 轮转插入，
     第一屏就能看到不同音源。跨平台同名同歌手去重，保留先出现的（主源优先）。 */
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
      // injahow 公共实例的 type=url 中转已失效：返回空 HTML（audio error=4），
      // 不是可播直链。遇到就判失败，让上层竞速/B站兜底接管，别把死链塞给 audio。
      if (/api\.injahow\.cn\/meting\/\?[^#]*type=url/i.test(String(item.url))) {
        throw new Error('无可用音源');
      }
      return {
        url: urlAsHttps(item.url),
        pic: item.pic ? urlAsHttps(item.pic) : pic,
        lrc: item.lrc ? urlAsHttps(item.lrc) : ''
      };
    });
  }

  function urlAsHttps(u) {
    // B站图床常返回 //i1.hdslb.com/... 协议相对 URL；在 http 本地/站点下会被解析成
    // http:// 并触发 403 混合内容，统一补 https:
    return String(u || '').replace(/^http:\/\//, 'https://').replace(/^\/\//, 'https://');
  }
  /* B站图床有 Referer 防盗链，浏览器直连 403；同源 /api/stream 会带 Referer 代理。 */
  function biliPic(u) {
    u = urlAsHttps(u);
    return u && /hdslb\.com/i.test(u) ? '/api/stream?url=' + encodeURIComponent(u) : u;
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
      // 酷我官方歌词接口已下线；Meting 的 kuwo/tencent 反查又会串歌，宁可不显示。
      if (track.s === 'kuwo') return '';
      var server = track.s === 'kugou' ? 'kugou' : (track.s === 'netease' ? 'netease' : 'tencent');
      return '/api/lyric?server=' + encodeURIComponent(server) + '&id=' + encodeURIComponent(track.id);
    },

    /* 回退歌词地址：第三方 Meting（有每日限额，仅作兜底） */
    lyricFallbackUrl: function (track) {
      if (!track || !track.id) return '';
      if (track.s === 'kuwo' || track.s === 'migu') return '';
      var server = track.s === 'kugou' ? 'kugou' : (track.s === 'netease' ? 'netease' : 'tencent');
      return METING[0] + '?server=' + server + '&type=lrc&id=' + encodeURIComponent(track.id);
    },

    /* 关键词搜索：同源 EdgeOne 函数（网易云官方接口，直连稳定无限额）为第一路，
       咪咕/酷我/B站并行流式返回。page 从 1 开始，翻页只走网易云主曲库。 */
    /* onBatch(src, tracks)：流式搜索回调，任一音源解析成功就立即回调，
       前端可边到边显示，不必等最慢的平台（v27.5.0）。最终仍 resolve 合并结果。 */
    search: function (keyword, page, limit, onBatch) {
      page = page || 1;
      limit = limit || 30;
      var kw = String(keyword || '').trim();
      if (!kw) return Promise.resolve([]);
      var q = encodeURIComponent(kw);
      var emit = typeof onBatch === 'function' ? onBatch : function () {};

      function parseTracks(text) {
        var d = unwrap(text);
        if (!d || !Array.isArray(d.tracks)) throw new Error('bad response');
        var tracks = d.tracks.filter(function (t) { return t && t.n; });
        if (!tracks.length && page === 1) throw new Error('empty tracks');
        tracks.total = Number(d.total) || tracks.length;
        return tracks;
      }
      function legacy() {
        // QQ音乐/酷狗免费直链已确认全网失效，按用户要求彻底移除，不再作为网易云失败兜底。
        // 同源偶发抖动交给 fetchRetry 重试；仍失败则返回空，由 B站流补足结果。
        return [];
      }

      var api = '/api/search?q=' + q + '&p=' + page + '&n=' + limit;
      var mainP = fetchRetry(api, { mode: 'cors', cache: 'no-store' }, 2).then(function (r) {
        return r.text();
      }).then(parseTracks).catch(function () { return legacy(); })
        .then(function (tracks) { emit('netease', tracks); return tracks; });

      // 四路音源并行搜索，每路返回立即 emit（谁先加载出来先显示谁）：
      // 网易云主源 + 咪咕 + 酷我 + B站完整版。第一页才并入辅助音源，翻页只走网易云主曲库。
      var streams = page === 1 ? [
        miguSearch(kw, 10).then(function (t) { emit('migu', t); return t; }),
        kuwoSearch(kw, 10).then(function (t) { emit('kuwo', t); return t; }),
        biliSearch(kw, 8).then(function (t) { emit('bilibili', t); return t; })
      ] : [];
      // 各路内部吞掉自身错误，Promise.all 只等"已完成"的流，不让单路失败拖垮整体。
      var extraP = streams.length
        ? Promise.all(streams.map(function (p) { return p.catch(function () { return []; }); }))
        : Promise.resolve([]);
      return Promise.all([mainP, extraP]).then(function (both) {
        var main = both[0] || [];
        var extras = both[1] || [];
        var migu = extras[0] || [], kuwo = extras[1] || [], bili = extras[2] || [];
        var out = interleaveSources(main, [migu, kuwo, bili]);
        out.total = (Number(main.total) || main.length) + migu.length + kuwo.length + bili.length;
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
      // 咪咕/酷我走各自官方解析，失败就是真的没有原平台直链，不静默串到别的平台。
      if (track.s === 'migu') return Source.miguMeta(track);
      if (track.s === 'kuwo') return Source.kuwoMeta(track);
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
      // 竞速解析（v27.5.0）：同源直链与 B站完整版同时发起，谁先拿到可用直链就用谁。
      // 彻底解决串行兜底干等 17 秒、QQ/酷狗 Meting 死链（空 HTML→error=4）导致"全部播不了"。
      // 同源正常 1-2s 即返回，命中试听版时 B站完整版往往更快，用户体验更好。
      // userChoseSource：用户主动点"B站完整版"以外的源时，同源直链仍优先（尊重所选音源），
      // 但同源明确失败后不再干等 Worker/Meting，直接让 B站兜底接手。
      function firstValid(tasks) {
        return new Promise(function (resolve, reject) {
          var left = tasks.length, lastErr = null, done = false;
          if (!left) return reject(new Error('无可用音源'));
          tasks.forEach(function (p) {
            Promise.resolve().then(function () { return p; }).then(function (m) {
              if (done) return;
              if (m && m.url) { done = true; resolve(m); }
              else if (--left === 0) { done = true; reject(lastErr || new Error('无可用音源')); }
            }, function (e) {
              lastErr = e;
              if (!done && --left === 0) { done = true; reject(e); }
            });
          });
        });
      }
      var tasks = [sameOrigin()];
      // 网易云试听版、以及 QQ/酷狗这类拿不到直链的源，都并行 B站完整版兜底。
      // 只有显式 noBiliFallback（避免循环）才不并入。
      if (!(track && track.noBiliFallback)) tasks.push(Source.biliMeta(track));
      return firstValid(tasks).catch(function (e1) {
        // 同源与B站都失败：再给 Worker/Meting 一次机会（弱网抖动恢复），仍失败才判死。
        return worker().catch(function (e2) {
          return meting().catch(function (e3) {
            var err = new Error('该音源暂无可用直链');
            var definitiveRe = /同源未解析到直链|无可用音源|无可用直链|unknown song|Worker 无直链/i;
            var networkRe = /network|failed to fetch|timeout|超时|abort|http\s*[45]\d\d/i;
            var noSrc = [e1, e2, e3].some(function (x) {
              var m = String((x && x.message) || x || '');
              return definitiveRe.test(m) && !networkRe.test(m);
            });
            if (noSrc) err.noSource = true;
            else { err.message = '网络暂时不稳，无法获取音源'; err.network = true; }
            throw err;
          });
        });
      });
    },

    /* 咪咕原音源：官方 H5 v2.4 解析 contentId → 咪咕 CDN 直链。
       CDN 无 CORS，播放/缓存统一走同源 /api/stream（透传 Range）。 */
    miguMeta: function (track, br) {
      var api = '/api/migu?a=url&id=' + encodeURIComponent(track.id || '') +
        '&cp=' + encodeURIComponent(track.cp || '') +
        '&br=' + encodeURIComponent(br || 'high');
      return withTimeout(fetch(api, { cache: 'no-store' }).then(function (r) { return r.json(); }), TIMEOUT + 6000)
        .then(function (d) {
          if (!d || !d.url) {
            var e = new Error('咪咕暂无可用直链'); e.noSource = true; throw e;
          }
          return {
            url: '/api/stream?url=' + encodeURIComponent(d.url),
            direct: d.url,
            pic: track.pic || d.pic || '',
            lrc: track.lrc || '',
            br: d.br || 128000,
            from: 'migu'
          };
        }).catch(function (e) {
          if (e && e.noSource) throw e;
          var err = new Error('咪咕解析暂时不稳'); err.network = true; throw err;
        });
    },

    /* 酷我原音源：服务端按歌名+歌手重新解析并校验同名、校验音频魔数。
       同样走同源 /api/stream，保证分段缓存可用。 */
    kuwoMeta: function (track, br) {
      var api = '/api/kuwo?a=url&id=' + encodeURIComponent(track.id || '') +
        '&n=' + encodeURIComponent(track.n || '') +
        '&ar=' + encodeURIComponent(track.a || '') +
        '&al=' + encodeURIComponent(track.al || '') +
        '&br=' + encodeURIComponent(br || 'high');
      return withTimeout(fetch(api, { cache: 'no-store' }).then(function (r) { return r.json(); }), TIMEOUT + 6000)
        .then(function (d) {
          if (!d || !d.url) {
            var e = new Error('酷我暂无同名可用直链'); e.noSource = true; throw e;
          }
          return {
            url: '/api/stream?url=' + encodeURIComponent(d.url),
            direct: d.url,
            pic: d.pic || track.pic || '',
            lrc: '',
            br: d.br || 128000,
            from: 'kuwo',
            title: d.title || track.n || ''
          };
        }).catch(function (e) {
          if (e && e.noSource) throw e;
          var err = new Error('酷我解析暂时不稳'); err.network = true; throw err;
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
            url: u.url, pic: biliPic(track.pic || ''), lrc: '', dur: u.dur || track.d || 0, br: 0,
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
            url: u.url, pic: biliPic(pick.pic || ''), lrc: '', dur: u.dur || 0, br: 0,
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
