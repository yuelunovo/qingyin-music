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

  /* 酷我上游双重转义：JSON 解析后残留字面 \uXXXX（如 \u0026 实为 &），统一解码。
     代理对先合并；只用 fromCharCode 以兼容老安卓 WebView。 */
  function decodeEscapes(s) {
    return String(s == null ? '' : s)
      .replace(/\\+u(d[89ab][0-9a-f]{2})\\+u(d[c-f][0-9a-f]{2})/gi, function (m, hi, lo) {
        return String.fromCharCode(parseInt(hi, 16), parseInt(lo, 16));
      })
      .replace(/\\+u([0-9a-fA-F]{4})/g, function (m, hex) {
        return String.fromCharCode(parseInt(hex, 16));
      });
  }

  function strip(s) {
    return decodeEscapes(String(s == null ? '' : s)).replace(/<[^>]*>/g, '').trim();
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
     支持 Range 才能分段续传；不支持则退回整首下载。
     极弱网放宽超时：探测阶段就超时会误判"不支持 Range"而退回整首，使缓存更难成功。
     不设 cache:'no-store'——播放已下载的数据可能已在浏览器 HTTP 缓存，允许复用实现"听一遍就近乎下完"。 */
  function probeRange(url, o) {
    var weak = !!(o && o.weakNet);
    return fetchRetry(url,
      { headers: { Range: 'bytes=0-0' } },
      weak ? 3 : 4, weak ? 30000 : 12000, weak ? 1400 : 900)
      .then(function (r) {
        var cr = r.headers.get('Content-Range') || '';
        var m = cr.match(/bytes\s+0-0\/(\d+)/i);
        if (r.status === 206 && m) return { total: Number(m[1]), ranged: true };
        var len = Number(r.headers.get('Content-Length')) || 0;
        return { total: len, ranged: false };
      }).catch(function () { return { total: 0, ranged: false }; });
  }

  /* 带真超时的分段请求：AbortController 在超时时真正中断底层请求，
     避免极弱网下"JS 判超时但请求仍在后台跑"，重试请求堆积把带宽打满。
     老 WebView 无 AbortController 时退回 fetchRetry 单发。 */
  function fetchSegment(url, opts, timeout) {
    if (typeof AbortController === 'undefined') return fetchRetry(url, opts, 1, timeout, 0).then(function (r) { return r.arrayBuffer(); });
    var ctrl = new AbortController();
    var o2 = {};
    for (var k in opts) o2[k] = opts[k];
    o2.signal = ctrl.signal;
    var timer = setTimeout(function () { ctrl.abort(); }, timeout);
    return fetch(url, o2).then(function (r) {
      clearTimeout(timer);
      if (!r.ok && r.status !== 206) { var e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
      return r.arrayBuffer();
    }, function (e) { clearTimeout(timer); throw e; });
  }

  /* 把多块 Uint8Array 拼成一段 ArrayBuffer（无 Blob.arrayBuffer 依赖） */
  function concatParts(parts, len) {
    if (parts.length === 1) return parts[0];
    var out = new Uint8Array(len), off = 0;
    for (var i = 0; i < parts.length; i++) { out.set(parts[i], off); off += parts[i].byteLength; }
    return out.buffer;
  }

  /* ============================================================================
     缓存下载 v2（治根）：单连接流式 + 断点续传。

     旧实现先发一个独立的 `Range: bytes=0-0` 探测请求拿 total，极弱网下这个探测
     最易失败——一旦失败就返回 total=0，退化成整首下载，已下的段全部作废、进度
     清零，这就是"缓存一部分又清零、一次都成不了"的根因。而且每段一个独立 Range
     请求＝多次 TLS 握手，弱网 WebView 下握手就超时。

     新实现：
       · 不单独探测。直接一个 fetch 带 `Range: bytes=<续传点>-` 从头读到尾，
         total 从这次响应的 Content-Range / Content-Length 拿（探测融入下载，零额外请求）。
       · 单连接顺序流式读取，按 partSize 切段回调 onPart 落库；段天然连续。
       · 续传点 = 已连续落库的段数 × partSize；重连用 committed 集合推进，
         连接被掐断后从已落库处继续，绝不从头来。
       · 卡死判定用"距上次收到数据超过 stallMs"而非"总时长超时"——弱网慢但不中断
         就该让它慢慢下；总时长超时是弱网必败的元凶。
       · 进度 = 已落库字节 / total，单调递增，切换/重建 DOM 后由 IndexedDB 恢复。
     ============================================================================ */
  function downloadSegmented(url, have, onPart, onProgress, o) {
    o = o || {};
    var weak = !!(o.weakNet);
    var size = NET.partSize;
    var tries = weak ? 3 : 2;
    var knownTotal = Number(o.total) || 0;
    var resumeBytes = Math.max(0, Number(o.resumeBytes) || 0);

    var done = Object.create(null);       // 调用方传入的已有段
    var committed = Object.create(null);  // 本次已确认落库的整段
    (have || []).forEach(function (i) { if (i >= 0 && i === (i | 0)) { done[i] = true; committed[i] = true; } });
    // 真实断点用"精确连续字节数"维护，绝不按整段取整跳过非对齐尾部
    var contiguous = Math.max(resumeBytes, (have || []).reduce(function (m, i) {
      return (i >= 0 && i === (i | 0)) ? Math.max(m, (i + 1) * size) : m;
    }, 0));
    function startByte() { return contiguous; }
    function reportProgress(absBytes, total) {
      if (!onProgress || !total) return;
      var pct = Math.min(100, Math.round(absBytes / total * 100));
      if (pct > lastPct) { lastPct = pct; onProgress(pct); }
    }
    var lastPct = -1;

    /* 把 [baseAbs, baseAbs+buf.length) 按 size 边界切块，边收边提交（await 落库 Promise 做背压）。
       onPart(i, buf, total, absStart) 第 4 参给绝对偏移，支持任意非对齐断点。 */
    function commitOne(idx, part, total, abs) {
      if (committed[idx]) return Promise.resolve();
      return Promise.resolve(onPart ? onPart(idx, part, total, abs) : null)
        .catch(function () {})
        .then(function () {
          if (abs <= contiguous && abs + part.byteLength > contiguous) contiguous = abs + part.byteLength;
          // 只有填满整段才计入 committed；不足一段的尾部靠 contiguous 精确续传
          if (part.byteLength >= size - (abs % size)) committed[idx] = true;
          reportProgress(contiguous, total);
        });
    }
    function commitBuffer(baseAbs, buf, total) {
      var chain = Promise.resolve(), off = 0, abs = baseAbs;
      while (off < buf.byteLength) {
        var idx = Math.floor(abs / size);
        var take = Math.min(buf.byteLength - off, size - (abs % size));
        var part = buf.slice(off, off + take), partAbs = abs;
        off += take; abs += take;
        chain = chain.then((function (i, p, a) {
          return function () { return commitOne(i, p, total, a); };
        })(idx, part, partAbs));
      }
      return chain;
    }

    /* 解析响应：判断服务端是否真的认了 Range。
       请求了 Range 但返回 200（服务端忽略 Range）→ 收到的是从 0 开始的完整文件，
       effectiveStart 必须归 0，否则续传切片会错位、拼出损坏音频。 */
    function parseRange(r, requestStart) {
      var cr = r.headers.get('Content-Range') || '';
      var m = cr.match(/\/(\d+)/);
      var ranged = r.status === 206 && m;
      var total = ranged ? Number(m[1]) : (Number(r.headers.get('Content-Length')) || 0);
      if (!total) total = knownTotal;
      var effStart = ranged ? requestStart : 0;
      var rm = cr.match(/bytes\s+\d+-(\d+)\//);
      // 期望响应字节数：用于识别"服务端声明了长度却提前 FIN"的假成功（极弱网常见）
      var expected = ranged && rm ? (Number(rm[1]) - effStart + 1) : (total ? Math.max(0, total - effStart) : 0);
      return { ranged: ranged, total: total, effectiveStart: effStart, expected: expected };
    }

    /* 无 AbortController 的老 WebView 兜底：普通 Range fetch，拿 ArrayBuffer 后立刻切段落库 */
    function plainFetch(start) {
      var headers = start > 0 ? { Range: 'bytes=' + start + '-' } : {};
      return fetch(url, { headers: headers, cache: 'default' }).then(function (r) {
        if (!r.ok && r.status !== 206 && r.status !== 200) { var e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
        var info = parseRange(r, start);
        var p = r.arrayBuffer ? r.arrayBuffer() : r.blob().then(blobBuffer);
        return p.then(function (buf) { return { buf: buf, total: info.total, start: info.effectiveStart, expected: info.expected }; });
      });
    }

    /* 单连接流式读取：stall watchdog 只在"长时间无数据"时 abort，不按总时长掐断。
       v27.14.0 治根：不再把整个响应缓在内存等下载完才落库——每收满一段就立刻 commit，
       连接被掐断/用户取消时还能把不足一段的尾部也 flush 出去，一个字节都不浪费。 */
    function streamFetch(start, commit) {
      if (typeof AbortController === 'undefined') return plainFetch(start);
      var ctrl = new AbortController();
      var lastData = Date.now();
      var stallMs = weak ? 75000 : 40000;
      var wd = setInterval(function () { if (Date.now() - lastData > stallMs) ctrl.abort(); }, 5000);
      var ext = o && o.signal;
      function abortAll() { try { ctrl.abort(); } catch (e) {} }
      if (ext) {
        if (ext.aborted) abortAll();
        else if (ext.addEventListener) ext.addEventListener('abort', abortAll);
      }
      function cleanup() {
        clearInterval(wd);
        if (ext && ext.removeEventListener) ext.removeEventListener('abort', abortAll);
      }
      var headers = start > 0 ? { Range: 'bytes=' + start + '-' } : {};
      return fetch(url, { headers: headers, signal: ctrl.signal, cache: 'default' }).then(function (r) {
        if (!r.ok && r.status !== 206 && r.status !== 200) { cleanup(); var e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
        var info = parseRange(r, start);
        var total = info.total, effStart = info.effectiveStart;
        // 老 WebView 无 ReadableStream：退回一次性 arrayBuffer
        if (!r.body || !r.body.getReader) {
          var p = r.arrayBuffer ? r.arrayBuffer() : r.blob().then(blobBuffer);
          return p.then(function (buf) { cleanup(); return { buf: buf, total: total, start: effStart }; });
        }
        var reader = r.body.getReader();
        return commit.start(effStart, total).then(function () {
          function pump() {
            return reader.read().then(function (res) {
              if (res.done) {
                cleanup();
                return commit.flush(true).then(function () {
                  // 声明长度还没收齐却收到 EOF：不是下载完成，是连接被提前掐断，交给重试从断点续
                  if (info.expected && commit.received < info.expected) {
                    var e = new Error('SHORT_READ'); e.shortRead = true; throw e;
                  }
                  return { total: total, start: effStart, done: true };
                });
              }
              lastData = Date.now();
              return commit.push(res.value).then(pump);
            }).catch(function (e) {
              // 连接中断/abort：把内存里不足一段的尾部立刻落库，再抛出交给重试/取消逻辑
              cleanup();
              return commit.flush(true).then(function () { throw e; }, function () { throw e; });
            });
          }
          return pump();
        });
      }, function (e) { cleanup(); throw e; });
    }

    function attempt(n) {
      var start = startByte();
      // 已有段已覆盖整个文件：无需任何网络请求，直接完成（省一次往返，弱网尤甚）
      if (knownTotal && start >= knownTotal) {
        if (onProgress) onProgress(100);
        return Promise.resolve({ total: knownTotal, failed: [] });
      }
      var flushed = start, pending = [], pendingLen = 0, curTotal = knownTotal;
      var streamCommit = {
        received: 0,
        start: function (effStart, total) {
          curTotal = total || curTotal;
          // 请求了续传但服务端返回 200（忽略 Range）：旧字节作废，从头覆盖
          if (start > 0 && effStart === 0) {
            Object.keys(committed).forEach(function (i) { delete committed[i]; });
            pending = []; pendingLen = 0; flushed = 0; contiguous = 0; lastPct = -1;
          } else flushed = effStart;
          return Promise.resolve();
        },
        push: function (chunk) {
          streamCommit.received += chunk.byteLength;
          pending.push(chunk); pendingLen += chunk.byteLength;
          var chain = Promise.resolve();
          while (pendingLen >= size) {
            var take = Math.min(pendingLen, size - (flushed % size));
            var buf = takePending(take), abs = flushed;
            flushed += take;
            var idx = Math.floor(abs / size);
            chain = chain.then((function (i, p, a) {
              return function () { return commitOne(i, p, curTotal, a); };
            })(idx, buf, abs));
          }
          return chain;
        },
        flush: function () {
          if (pendingLen <= 0) return Promise.resolve();
          var buf = takePending(pendingLen), abs = flushed;
          flushed += buf.byteLength;
          var idx = Math.floor(abs / size);
          return commitOne(idx, buf, curTotal, abs);
        }
      };
      function takePending(n) {
        var parts = [], left = n;
        while (left > 0 && pending.length) {
          var b = pending[0];
          if (b.byteLength <= left) { parts.push(b); pending.shift(); left -= b.byteLength; }
          else { parts.push(b.slice(0, left)); pending[0] = b.slice(left); left = 0; }
        }
        pendingLen -= n;
        return concatParts(parts, n);
      }
      return streamFetch(start, streamCommit).then(function (out) {
        var total = out.total || knownTotal;
        // 无 ReadableStream 兜底路径：整块返回时也要立刻逐段落库 + 尾部落库
        if (out.buf && out.buf.byteLength) {
          if (start > 0 && out.start === 0) {
            Object.keys(committed).forEach(function (i) { delete committed[i]; });
            contiguous = 0; lastPct = -1;
          }
          return commitBuffer(out.start || 0, out.buf, total).then(function () {
            if (out.expected && out.buf.byteLength < out.expected) throw new Error('SHORT_READ');
            return { total: total, failed: [] };
          });
        }
        reportProgress(Math.max(flushed, start), total);
        return { total: total, failed: [] };
      }).catch(function (e) {
        // 用户主动取消：不再重试、不做续传，已落库字节全部保留。
        if (o && o.signal && o.signal.aborted) return { total: knownTotal, failed: 'CANCELLED' };
        // 连接被掐断/异常：已落库的段保留。还有重试次数就从精确已落库字节继续，不清零。
        if (n >= tries) return { total: knownTotal, failed: 'INCOMPLETE' };
        var wait = Math.min(5000, 1200 * n) + Math.random() * 250;
        return sleep(wait).then(function () { return attempt(n + 1); });
      });
    }
    return attempt(1);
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
  function biliSearch(keyword, limit, page) {
    var q = encodeURIComponent(keyword);
    page = page || 1;
    var api = '/api/bili?a=search&q=' + q + '&title=' + q + '&p=' + page;
    return withTimeout(fetch(api, { cache: 'no-store' }).then(function (r) { return r.json(); }), TIMEOUT)
      .then(function (d) {
        var list = (d && d.tracks) || [];
        var inst = /(伴奏|纯音乐|纯音|无人声|karaoke|instrumental|消音|乐器版|架子鼓|鼓谱|打鼓|爵士鼓|钢琴版|吉他版|弹唱|乐器演奏|教学|教程|舞蹈|跳舞|跳操|dj版|dj混音|remix|降调|升调|加速|慢速|sped|slowed)/i;
        var seen = {};
        var out = list.filter(function (t) {
          if (!t || !t.id || !t.n || inst.test(t.n)) return false;
          if (seen[t.id]) return false;
          seen[t.id] = 1; return true;
        }).slice(0, limit || 30).map(function (t) {
          return {
            id: String(t.id), n: strip(t.n), a: strip(t.a || 'B站UP主'),
            al: 'B站 · 完整版', d: Number(t.d) || 0, s: 'bilibili',
            pic: biliPic(t.pic || ''), bvid: String(t.id), t: []
          };
        });
        out.total = Number(d && d.total) || out.length;
        return out;
      }).catch(function () { return []; });
  }

  /* 咪咕音源已下线：EdgeOne 海外出口访问咪咕 H5 接口全部返回 440001
     「应版权方要求，该内容暂无法在当前地区提供服务」，无法播放。
     按用户规则移除，保留 functions/api/migu.js 以便未来切国内节点时恢复。 */

  /* 酷我搜索：r.s 官方接口同源代理。结果只带 rid，播放时再用歌名+歌手重新解析，
     由服务端做同名校验与音频魔数校验，避免伴奏/串歌。 */
  function kuwoSearch(keyword, limit, page) {
    page = page || 1;
    var api = '/api/kuwo?a=search&q=' + encodeURIComponent(keyword) + '&p=' + page + '&n=' + (limit || 30);
    return withTimeout(fetch(api, { cache: 'no-store' }).then(function (r) { return r.json(); }), TIMEOUT)
      .then(function (d) {
        var list = (d && d.tracks) || [];
        var seen = {};
        var out = list.filter(function (t) {
          if (!t || !t.id || !t.n || seen[t.id]) return false;
          seen[t.id] = 1;
          return true;
        }).slice(0, limit || 30).map(function (t) {
          return {
            id: String(t.id), n: strip(t.n), a: strip(t.a), al: strip(t.al),
            d: Number(t.d) || 0, s: 'kuwo', pic: urlAsHttps(t.pic || ''),
            lrc: '', t: []
          };
        });
        out.total = Number(d && d.total) || out.length;
        return out;
      }).catch(function () { return []; });
  }

  /* 多平台交错合并：主源(网易云) + 酷我 + B站 轮转插入，
     第一屏就能看到不同音源。去重按「音源:ID」——跨平台同名歌是不同音源的可选项，
     不能再按歌名去重把酷我/B站歌曲整批削掉（v27.8.0）。 */
  function interleaveSources(main, extras) {
    var lists = [main || []].concat((extras || []).map(function (x) { return x || []; }));
    var idx = lists.map(function () { return 0; });
    var out = [], seen = {};
    function key(t) {
      return (String(t.s || 'netease')) + ':' + String(t.id || t.n || '');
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
      // 不是可播直链。遇到就判失败，别把死链塞给 audio。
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
  /* 音频下载 URL 统一走同源代理：网易云裸跨域 CDN 在极弱网 WebView 下 CORS/重定向/
     多次 TLS 握手是缓存必败主因。酷我/B站本就是 /api/stream，不再二次包装。 */
  function proxyAudioUrl(u) {
    u = String(u || '');
    if (!u || /^\/api\//.test(u) || /^blob:/.test(u)) return u;
    try {
      var h = new URL(u).hostname.toLowerCase();
      if (/(^|\.)music\.126\.net$/.test(h)) return '/api/stream?url=' + encodeURIComponent(u);
    } catch (e) {}
    return u;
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
    var opts = { mode: 'cors' };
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

  /* B站/酷我无同源歌词时，按歌名在网易云精确匹配取词。
     B站标题清洗掉【】前缀与"官方/MV/完整版"等噪音，提高命中率；
     a 是 B站 UP主（非歌手），传空让后端只按歌名精确匹配，避免误伤。 */
  function autoLyricUrl(track) {
    var raw = String(track.n || '').replace(/^[^【\[]*[【\[]/, '').trim();
    var cleanName = raw.replace(/(官方|完整版|高清|歌词版|字幕版|MV|1080P|4K|【[^】]*】|\[[^\]]*\])/gi, '')
      .replace(/[_|｜]/g, ' ').replace(/\s+/g, ' ').trim() || String(track.n || '');
    var ar = track.s === 'bilibili' ? '' : (track.a || '');
    return '/api/lyric?server=auto&n=' + encodeURIComponent(cleanName) + '&a=' + encodeURIComponent(ar);
  }

  var Source = {
    /* 歌词地址：优先同源 EdgeOne Function（直连官方接口，无第三方限流），
       失败时再回退 Meting。只依赖 id/server，与音源直链解析解耦。 */
    lyricUrl: function (track) {
      if (!track || !track.id) return '';
      if (track.lrc) return String(track.lrc).replace(/^http:\/\//, 'https://');
      // v27.9.0：酷我走官方 H5 歌词接口（lrclist→LRC）；B站视频无官方歌词，
      // 用 auto 按歌名在网易云精确匹配取词（严格校验避免串歌），来源在播放器标注。
      if (track.s === 'kuwo') return '/api/lyric?server=kuwo&id=' + encodeURIComponent(track.id);
      if (track.s === 'bilibili') return autoLyricUrl(track);
      var server = track.s === 'kugou' ? 'kugou' : (track.s === 'netease' ? 'netease' : 'tencent');
      return '/api/lyric?server=' + encodeURIComponent(server) + '&id=' + encodeURIComponent(track.id);
    },

    /* 回退歌词地址：第三方 Meting（有每日限额，仅作兜底）。
       B站主源已是 auto 精确匹配，回退到 Meting 的 bvid 反查必失败，直接留空。 */
    lyricFallbackUrl: function (track) {
      if (!track || !track.id) return '';
      if (track.s === 'bilibili') return '';
      if (track.s === 'kuwo') return '/api/lyric?server=auto&n=' + encodeURIComponent(track.n || '') + '&a=' + encodeURIComponent(track.a || '');
      var server = track.s === 'kugou' ? 'kugou' : (track.s === 'netease' ? 'netease' : 'tencent');
      return METING[0] + '?server=' + server + '&type=lrc&id=' + encodeURIComponent(track.id);
    },

    /* 关键词搜索：同源 EdgeOne 函数（网易云官方接口，直连稳定无限额）为第一路，
       酷我/B站并行流式返回。page 从 1 开始，第一页并入辅助音源，翻页只走网易云主曲库。
       onlySrc（v27.8.0）：筛选到某个辅助音源后点"加载更多"，只翻该音源的下一页，
       不再把网易云混进来。 */
    /* onBatch(src, tracks)：流式搜索回调，任一音源解析成功就立即回调，
       前端可边到边显示，不必等最慢的平台（v27.5.0）。最终仍 resolve 合并结果。 */
    search: function (keyword, page, limit, onBatch, onlySrc) {
      page = page || 1;
      limit = limit || 30;
      var kw = String(keyword || '').trim();
      if (!kw) return Promise.resolve([]);
      var q = encodeURIComponent(kw);
      var emit = typeof onBatch === 'function' ? onBatch : function () {};

      // 单音源翻页：筛选酷我/B站后加载更多，只请求该源，结果带 .total
      if (onlySrc === 'kuwo') {
        return kuwoSearch(kw, limit, page).then(function (t) { emit('kuwo', t); return t; });
      }
      if (onlySrc === 'bilibili') {
        return biliSearch(kw, limit, page).then(function (t) { emit('bilibili', t); return t; });
      }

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

      // 三路音源并行搜索，每路返回立即 emit（谁先加载出来先显示谁）：
      // 网易云主源 + 酷我 + B站完整版。第一页才并入辅助音源，翻页只走网易云主曲库。
      // 咪咕因海外出口地区版权限制（440001）已下线。
      var streams = page === 1 ? [
        kuwoSearch(kw, 30).then(function (t) { emit('kuwo', t); return t; }),
        biliSearch(kw, 30).then(function (t) { emit('bilibili', t); return t; })
      ] : [];
      // 各路内部吞掉自身错误，Promise.all 只等"已完成"的流，不让单路失败拖垮整体。
      var extraP = streams.length
        ? Promise.all(streams.map(function (p) { return p.catch(function () { return []; }); }))
        : Promise.resolve([]);
      return Promise.all([mainP, extraP]).then(function (both) {
        var main = both[0] || [];
        var extras = both[1] || [];
        var kuwo = extras[0] || [], bili = extras[1] || [];
        var out = interleaveSources(main, [kuwo, bili]);
        out.total = (Number(main.total) || main.length) + kuwo.length + bili.length;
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
      // 酷我走官方解析，失败就是真的没有原平台直链，不静默串到别的平台。
      // 咪咕已因地区限制下线，不再路由。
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
      // v27.9.0：取消 B站自动回退竞速。此前 B站搜索 ~1.7s 远快于网易云/酷我直链解析
      // （6-10s），导致点播网易云却总是 B站先赢、左下角显示"B站完整版"。
      // 现在严格按所选音源解析：同源 → Worker → Meting 串行，失败如实报错；
      // 用户想要 B站完整版请手动点播放器上的 B站按钮（useBiliFull），不再静默串源。
      return sameOrigin().catch(function (e1) {
        return worker().catch(function (e2) {
          return meting().catch(function (e3) {
            var err = new Error('该音源暂无可用直链');
            var definitiveRe = /同源未解析到直链|无可用音源|无可用直链|unknown song|Worker 无直链|未解析到同名/i;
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
    downloadSegmented: function (url, have, onPart, onProgress, o) {
      return downloadSegmented(url, have, onPart, onProgress, o);
    },

    /* 统一弱网重试请求：给歌词/封面/接口用，失败自动退避重试 */
    fetchRetry: fetchRetry,
    /* 音频下载 URL 同源代理包装（网易云走 /api/stream） */
    proxyAudioUrl: proxyAudioUrl
  };

  global.Source = Source;
})(window);
