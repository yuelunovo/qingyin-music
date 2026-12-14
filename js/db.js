/* IndexedDB：音频 / 封面 / 歌词 / 搜索结果本地缓存。无第三方依赖。 */
(function (global) {
  'use strict';
  var DB_NAME = 'qingyin-cache-v1';
  var VERSION = 3;
  // chunks：音频分段缓存，弱网下逐段下载+断点续传，避免整首下载超时失败
  // urls：直链解析结果缓存（短 TTL），避免每次播放都等 6-10s 的上游解析
  var STORES = ['tracks', 'covers', 'lyrics', 'search', 'chunks', 'urls'];
  var db = null;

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

    /* ---------------- 分段缓存 ----------------
       每首歌切成固定大小的段，逐段下载逐段落库；弱网断在中途，重进可续传。
       key 形如 "netease:12345:0"，按 key 前缀聚合。 */
    chunkKey: function (key, idx) { return key + ':' + idx; },

    getChunks: function (key) {
      return DB.all('chunks').then(function (rows) {
        return rows.filter(function (r) { return r.id.indexOf(key + ':') === 0; })
          .sort(function (a, b) { return a.i - b.i; });
      });
    },

    /* 一次事务写入一段，避免每段各开一次事务在弱网/移动端卡顿 */
    putChunks: function (key, parts, total) {
      return open().then(function (d) {
        return new Promise(function (resolve, reject) {
          var t = d.transaction('chunks', 'readwrite');
          var st = t.objectStore('chunks');
          parts.forEach(function (p) {
            st.put({ id: DB.chunkKey(key, p.i), i: p.i, buf: p.buf, total: total, at: Date.now() });
          });
          t.oncomplete = function () { resolve(); };
          t.onerror = function () { reject(t.error); };
          t.onabort = function () { reject(t.error); };
        });
      });
    },

    /* 已落库分段的进度快照：{count, bytes, total, maxIdx}。
       作为缓存进度的唯一真相源——切歌/DOM 重建后据此恢复，不依赖内存态。 */
    getChunksInfo: function (key, partSize) {
      return DB.getChunks(key).then(function (rows) {
        var size = partSize || 512 * 1024;
        var bytes = 0, total = 0, maxIdx = -1;
        rows.forEach(function (r) {
          var seg = 0;
          if (r.buf) seg = r.buf.byteLength || (r.buf.size || 0);
          if (!seg) seg = size;
          bytes += seg;
          if (r.total > total) total = r.total;
          if (typeof r.i === 'number' && r.i > maxIdx) maxIdx = r.i;
        });
        return { count: rows.length, bytes: bytes, total: total, maxIdx: maxIdx };
      });
    },

    delChunks: function (key) {
      return DB.getChunks(key).then(function (rows) {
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
