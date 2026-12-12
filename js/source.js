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

  /* 回退搜索：QQ 音乐 JSONP，失败再退酷狗 */
  function searchFallback(q, page, limit) {
    return withTimeout(qqJSONP('p=' + page + '&n=' + limit + '&w=' + q), TIMEOUT)
      .then(function (data) {
        var song = (((data || {}).data || {}).song) || {};
        var list = song.list || [];
        var tracks = list.map(normalizeQQ).filter(function (t) { return t && t.n; });
        tracks.total = Number(song.totalnum) || tracks.length;
        return tracks;
      })
      .catch(function () {
        var cb = 'kg_cb_' + Date.now();
        return withTimeout(jsonp(KG_SEARCH + '?keyword=' + q + '&page=' + page + '&pagesize=' + limit + '&callback=' + cb, cb), TIMEOUT)
          .then(function (data) {
            var list = (((data || {}).data || {}).lists) || [];
            return list.map(normalizeKG).filter(function (t) { return t && t.n; });
          });
      });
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
  function downloadOne(url, onProgress) {
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (controller) controller.abort(); }, 60000);
    function done() { clearTimeout(timer); }
    var opts = { mode: 'cors', cache: 'no-store' };
    if (controller) opts.signal = controller.signal;
    return fetch(url, opts).then(function (r) {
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
      return withTimeout(
        fetch(api, { mode: 'cors', cache: 'no-store' }).then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.text();
        }), TIMEOUT
      ).then(parseTracks).catch(function () { return legacy(); });
    },

    /* 解析播放地址：同源优先 → Worker → Meting。
       同源 /api/url 在服务端经 Worker 出口解析网易云直链，稳定可达且国内直连快。
       浏览器直连 Worker 域名在国内常被 ERR_CONNECTION_RESET（GFW/运营商重置），
       绝不能作为主源——否则每次播放都要等连接失败再回落，表现为"音源不可用"。
       Worker 只在同源失败时兜底。 */
    meta: function (track, br) {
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
        return withTimeout(
          fetch(api, { mode: 'cors', cache: 'no-store' }).then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.text();
          }), TIMEOUT
        ).then(function (text) {
          var d = unwrap(text);
          if (!d || !d.url) throw new Error('同源未解析到直链');
          return { url: urlAsHttps(d.url), pic: pic, lrc: track.lrc || '', br: d.br };
        });
      }
      return sameOrigin().catch(function () {
        return sameOrigin().catch(function () {   // 同源二次尝试（抖动恢复）
          return worker().catch(function () {      // Worker 兜底（短超时）
            return meting().catch(function () { return Source.biliMeta(track); });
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
      if (!title) return list[0];
      var raw = String(title).trim();
      var bases = [this.biliNorm(raw)];
      var main = raw.replace(/[（(【\[].*?[）)】\]]/g, '').trim();
      if (main) bases.push(this.biliNorm(main));
      bases = bases.filter(Boolean).filter(function (v, i, a) { return a.indexOf(v) === i; });
      // 服务端已按相关度排序，取第一个标题含歌名的即可；都不含则用服务端首选兜底
      for (var i = 0; i < list.length; i++) {
        var tn = this.biliNorm(list[i].n);
        if (bases.some(function (b) { return tn.indexOf(b) >= 0; })) return list[i];
      }
      return list[0];
    },
    biliMeta: function (track) {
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
      return withTimeout(fetch(url, { mode: 'cors', cache: 'no-store' }), 10000, '歌词请求超时')
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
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
    }
  };

  global.Source = Source;
})(window);
