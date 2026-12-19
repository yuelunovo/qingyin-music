/* IndexedDB：音频 / 封面 / 歌词 / 搜索结果本地缓存。无第三方依赖。 */
(function (global) {
  'use strict';
  var DB_NAME = 'qingyin-cache-v1';
  var VERSION = 3;
  // chunks：音频分段缓存，弱网下逐段下载+断点续传，避免整首下载超时失败
  // urls：直链解析结果缓存（短 TTL），避免每次播放都等 6-10s 的上游解析
  var STORES = ['tracks', 'covers', 'lyrics', 'search', 'chunks', 'urls'];
  var db = null;
  // 每个段库的删除代数：取消/删除后，任何在途的 putSpan 都不能再把僵尸字节写回来
  var EPOCH = Object.create(null);

  function open() {
    if (db) return Promise.resolve(db);
    return new Promise(function (resolve, reject) {
      if (!global.indexedDB) return reject(new Error('浏览器不支持 IndexedDB'));
      var req = indexedDB.open(DB_NAME, VERSION);
      req.onupgradeneeded = function () {
        var d = req.result;
        STORES.forEach(function (name) {
          if (!d.objectStoreNames.contains(name)) d.createObjectStore(name, { keyPath: name === 'search' ? 'q' : 'id' });
        });
      };
      req.onsuccess = function () { db = req.result; resolve(db); };
      req.onerror = function () { reject(req.error); };
    });
  }

  function tx(store, mode, fn) {
    return open().then(function (d) {
      return new Promise(function (resolve, reject) {
        var t = d.transaction(store, mode);
        var req = fn(t.objectStore(store));
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error); };
        t.onabort = function () { reject(t.error); };
      });
    });
  }

  var DB = {
    get: function (store, key) { return tx(store, 'readonly', function (s) { return s.get(key); }); },
    put: function (store, value) { return tx(store, 'readwrite', function (s) { return s.put(value); }); },
    del: function (store, key) { return tx(store, 'readwrite', function (s) { return s.delete(key); }); },
    all: function (store) { return tx(store, 'readonly', function (s) { return s.getAll(); }); },
    count: function (store) { return tx(store, 'readonly', function (s) { return s.count(); }); },
    clear: function (store) { return tx(store, 'readwrite', function (s) { return s.clear(); }); },

    /* 保留最近 300MB 音频，超出按时间淘汰 */
    trim: function (limitBytes) {
      limitBytes = limitBytes || 300 * 1024 * 1024;
      return DB.all('tracks').then(function (rows) {
        var total = rows.reduce(function (s, r) { return s + ((r.blob && r.blob.size) || 0); }, 0);
        if (total <= limitBytes) return 0;
        rows.sort(function (a, b) { return (a.at || 0) - (b.at || 0); });
        var doomed = [];
        for (var i = 0; i < rows.length && total > limitBytes; i++) {
          total -= (rows[i].blob && rows[i].blob.size) || 0;
          doomed.push(rows[i].id);
        }
        if (!doomed.length) return 0;
        // 一个事务批量删除：原先每首歌一次事务，超容量时会连续阻塞主线程
        return open().then(function (d) {
          return new Promise(function (resolve, reject) {
            var t = d.transaction('tracks', 'readwrite');
            var store = t.objectStore('tracks');
            doomed.forEach(function (id) { store.delete(id); });
            t.oncomplete = function () { resolve(doomed.length); };
            t.onerror = function () { reject(t.error); };
          });
        });
      });
    },

    /* ---------------- 统一字节流存储 ----------------
       v27.14.0：播放与缓存共用同一份 IndexedDB 字节段，不再各走一条流。
       · 新段按绝对字节偏移存：{id: "<segKey>@<start>", s, e, buf, total, at}
         —— 任意长度（含不足一段的尾部）都能立刻落库，网络中断不丢字节。
       · 兼容旧版固定段：{id: "<segKey>:<i>", i, buf, total, at}
       · getChunks 返回归一化、去重叠、按偏移升序的行，可直接拼成 Blob。 */
    LEGACY_SEG: 512 * 1024,
    chunkKey: function (key, idx) { return key + ':' + idx; },
    spanKey: function (key, start) { return key + '@' + start; },

    /* 归一化 + 去重叠：任意来源写入的字节只保留一份，拼接后绝不错位 */
    normalizeRows: function (rows, size) {
      var unit = size || DB.LEGACY_SEG;
      var list = (rows || []).map(function (r) {
        var len = r.buf ? (r.buf.byteLength || r.buf.size || 0) : 0;
        var s = (typeof r.s === 'number') ? r.s : (typeof r.i === 'number' ? r.i * unit : 0);
        return { id: r.id, s: s, e: s + len, len: len, buf: r.buf, total: Number(r.total) || 0, at: r.at || 0, i: r.i };
      }).filter(function (r) { return r.len > 0; })
        .sort(function (a, b) { return a.s - b.s || a.at - b.at; });
      var out = [], cursor = 0;
      list.forEach(function (r) {
        if (r.e <= cursor) return;
        var buf = r.buf, s = r.s, e = r.e;
        if (s < cursor) {
          var cut = cursor - s;
          buf = buf.slice ? buf.slice(cut) : null;
          if (!buf) return;
          s = cursor;
        }
        if (!buf) return;
        out.push({ id: r.id, s: s, e: e, i: Math.floor(s / unit), buf: buf, total: r.total, at: r.at });
        cursor = e;
      });
      return out;
    },

    rawChunks: function (key) {
      return DB.all('chunks').then(function (rows) {
        return rows.filter(function (r) {
          return r && r.id && (r.id.indexOf(key + ':') === 0 || r.id.indexOf(key + '@') === 0);
        });
      });
    },

    getChunks: function (key) {
      return DB.rawChunks(key).then(function (rows) { return DB.normalizeRows(rows); });
    },

    /* 立刻落库一段任意长度的字节（流式边收边存的核心）。返回 Promise 供下载循环背压等待。 */
    putSpan: function (key, start, buf, total) {
      if (!buf || !buf.byteLength) return Promise.resolve();
      var epoch = EPOCH[key] || 0;
      return open().then(function (d) {
        if ((EPOCH[key] || 0) !== epoch) return;  // 期间已取消/删除，丢弃在途写入
        return new Promise(function (resolve, reject) {
          var t = d.transaction('chunks', 'readwrite');
          t.objectStore('chunks').put({
            id: DB.spanKey(key, start), s: start, e: start + buf.byteLength,
            buf: buf, total: Number(total) || 0, at: Date.now()
          });
          t.oncomplete = function () { resolve(); };
          t.onerror = function () { reject(t.error); };
          t.onabort = function () { reject(t.error); };
        });
      });
    },

    /* 一次事务写入多段（兼容旧调用） */
    putChunks: function (key, parts, total) {
      var epoch = EPOCH[key] || 0;
      return open().then(function (d) {
        if ((EPOCH[key] || 0) !== epoch) return;
        return new Promise(function (resolve, reject) {
          var t = d.transaction('chunks', 'readwrite');
          var st = t.objectStore('chunks');
          parts.forEach(function (p) {
            var start = typeof p.s === 'number' ? p.s : p.i * DB.LEGACY_SEG;
            st.put({ id: DB.spanKey(key, start), s: start, e: start + p.buf.byteLength,
              buf: p.buf, total: Number(total) || 0, at: Date.now() });
          });
          t.oncomplete = function () { resolve(); };
          t.onerror = function () { reject(t.error); };
          t.onabort = function () { reject(t.error); };
        });
      });
    },

    /* 字节流真相：总长、已落库唯一字节数、从 0 开始的连续可用字节数（精确断点） */
    getStreamState: function (key) {
      return DB.getChunks(key).then(function (rows) {
        var total = 0, bytes = 0, contiguousEnd = 0;
        rows.forEach(function (r) {
          bytes += (r.e - r.s);
          if (r.total > total) total = r.total;
          if (r.s <= contiguousEnd && r.e > contiguousEnd) contiguousEnd = r.e;
        });
        return { count: rows.length, bytes: bytes, total: total, contiguousEnd: contiguousEnd, rows: rows };
      });
    },

    /* 已落库分段的进度快照：{count, bytes, total, maxIdx, contiguousEnd}。
       作为缓存进度的唯一真相源——切歌/DOM 重建后据此恢复，不依赖内存态。 */
    getChunksInfo: function (key, partSize) {
      return DB.getStreamState(key).then(function (st) {
        var size = partSize || DB.LEGACY_SEG;
        return { count: st.count, bytes: st.bytes, total: st.total,
          maxIdx: Math.floor(st.contiguousEnd / size) - 1, contiguousEnd: st.contiguousEnd };
      });
    },

    /* 列出所有存在字节段的 segKey（去重）。供离线列表显示"部分缓存/缓存中"的歌：
       即使用户只听了半首、或缓存中断，这些字节也是真实存在的宝藏，应可见可续传。 */
    streamKeys: function () {
      return DB.all('chunks').then(function (rows) {
        var keys = Object.create(null);
        (rows || []).forEach(function (r) {
          if (!r || !r.id) return;
          var at = r.id.indexOf('@'), colon = r.id.indexOf(':');
          var cut = at > 0 ? at : colon;
          if (cut > 0) keys[r.id.slice(0, cut)] = true;
        });
        return Object.keys(keys);
      });
    },

    delChunks: function (key) {
      EPOCH[key] = (EPOCH[key] || 0) + 1;
      return DB.rawChunks(key).then(function (rows) {
        if (!rows.length) return 0;
        return open().then(function (d) {
          return new Promise(function (resolve, reject) {
            var t = d.transaction('chunks', 'readwrite');
            var st = t.objectStore('chunks');
            rows.forEach(function (r) { st.delete(r.id); });
            t.oncomplete = function () { resolve(rows.length); };
            t.onerror = function () { reject(t.error); };
          });
        });
      });
    },

    /* 搜索结果缓存 24 小时 */
    getSearch: function (q) {
      return DB.get('search', q).then(function (row) {
        if (!row || Date.now() - row.at > 86400000) return null;
        return row.tracks;
      }).catch(function () { return null; });
    },
    putSearch: function (q, tracks) {
      return DB.put('search', { q: q, tracks: tracks, at: Date.now() }).catch(function () {});
    },

    /* 直链缓存：直链带时效签名，短 TTL 过期即重解析。
       v27.9.0：网易云/酷我上游解析要 6-10s，缓存后二次播放秒开。 */
    getUrl: function (key, ttl) {
      return DB.get('urls', key).then(function (row) {
        if (!row || !row.url) return null;
        if (Date.now() - row.at > (ttl || 1800000)) return null;  // 默认 30 分钟
        return row;
      }).catch(function () { return null; });
    },
    putUrl: function (key, meta) {
      return DB.put('urls', { id: key, url: meta.url, pic: meta.pic || '', lrc: meta.lrc || '',
        br: meta.br || 0, from: meta.from || '', bvid: meta.bvid || '', cid: meta.cid || '',
        title: meta.title || '', at: Date.now() }).catch(function () {});
    }
  };

  global.CacheDB = DB;
})(window);
