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

    /* 关键词搜索，主源 Worker 网关，失败回退 QQ/酷狗 JSONP。page 从 1 开始。 */
    search: function (keyword, page, limit) {
      page = page || 1;
      limit = limit || 30;
      var kw = String(keyword || '').trim();
      if (!kw) return Promise.resolve([]);
      var q = encodeURIComponent(kw);

      // 优先走 Worker 音源网关（服务端请求 QQ 音乐，支持分页）
      if (workerBase()) {
        return withTimeout(fetchText(workerBase() + '/?a=search&q=' + q + '&p=' + page + '&n=' + limit), TIMEOUT)
          .then(function (text) {
            var d = unwrap(text);
            if (!d || !Array.isArray(d.tracks)) throw new Error('bad response');
            var tracks = d.tracks.filter(function (t) { return t && t.n; });
            // Worker 网关异常时返回空数组，此时必须回退 JSONP，不能当作"无结果"
            if (!tracks.length && page === 1) throw new Error('empty tracks');
            tracks.total = Number(d.total) || tracks.length;
            return tracks;
          })
          .catch(function () { return searchFallback(q, page, limit); });
      }
      return searchFallback(q, page, limit);
    },

    /* 解析播放地址。Worker 配置时由它调官方接口拿直链；否则用 Meting。 */
    meta: function (track) {
      var server = track.s === 'kugou' ? 'kugou' : (track.s === 'netease' ? 'netease' : 'tencent');
      var wb = workerBase();
      var pic = track.pic ? String(track.pic).replace(/^http:\/\//, 'https://') : '';

      // Worker 音源网关：三种来源统一由服务端解析直链，失败再回退 Meting
      if (wb) {
        return withTimeout(
          fetchText(wb + '/?a=url&server=' + encodeURIComponent(server) + '&id=' + encodeURIComponent(track.id)),
          TIMEOUT
        ).then(function (text) {
          var d = unwrap(text);
          if (!d || !d.url) throw new Error(d && d.error || '该歌曲无可用直链（可能需 VIP）');
          return { url: d.url, pic: pic || (track.pic || ''), lrc: d.lrc || track.lrc || '' };
        }).catch(function () {
          return metingMeta(track, server, pic);
        });
      }

      return metingMeta(track, server, pic);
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

    /* 下载完整音频 Blob，供离线缓存使用 */
    download: function (url, onProgress) {
      // HTTPS 站点走 Worker 代理；HTTP / localhost 直连
      if (global.QINGYIN_CACHE_WORKER && /^https:$/.test(location.protocol)) {
        var worker = String(global.QINGYIN_CACHE_WORKER).trim().replace(/\/+$/, '');
        if (!/^https?:\/\//i.test(worker)) worker = 'https://' + worker;
        url = worker + '/?url=' + encodeURIComponent(url);
      } else if (global.QINGYIN_CACHE_PROXY) {
        url = global.QINGYIN_CACHE_PROXY(url);
      }
      return fetch(url, { mode: 'cors', cache: 'no-store' }).then(function (r) {
        if (!r.ok && r.status !== 206) throw new Error('下载失败 ' + r.status);
        var total = Number(r.headers.get('Content-Length')) || 0;
        if (!r.body || !onProgress) return r.blob();
        var reader = r.body.getReader();
        var chunks = [];
        var got = 0;
        function pump() {
          return reader.read().then(function (res) {
            if (res.done) return new Blob(chunks, { type: r.headers.get('Content-Type') || 'audio/mpeg' });
            chunks.push(res.value);
            got += res.value.length;
            if (total) onProgress(Math.min(99, Math.round(got / total * 100)));
            return pump();
          });
        }
        return pump();
      });
    }
  };

  global.Source = Source;
})(window);
