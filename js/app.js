/* 轻音 — 应用逻辑：搜索 / 播放 / 收藏 / 离线缓存 */
(function () {
  'use strict';

  var $ = function (s) { return document.querySelector(s); };
  var $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmt(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
  }
  function toast(msg) {
    var el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.classList.remove('show'); }, 2400);
  }
  /* 把浏览器底层英文网络错误翻成中文。极弱网下 fetch 抛 "Failed to fetch"，
     用户看到的应是"网络不稳"而不是英文异常，避免制造"又坏了"的错觉。 */
  function friendlyErr(e) {
    var m = String((e && e.message) || e || '').trim();
    if (!m) return '网络不稳，请稍后重试';
    if (/failed to fetch|networkerror|network request failed|load failed|fetch failed/i.test(m)) return '网络暂时不稳';
    if (/timeout|超时|aborted|abort/i.test(m)) return '连接超时，网络恢复后重试';
    if (/^http\s*5\d\d/i.test(m)) return '服务暂时不可用，请稍后重试';
    if (/^http\s*4\d\d/i.test(m)) return '资源暂时不可用';
    if (/^\[object/i.test(m)) return '网络暂时不稳';
    if (/该音源暂无可用直链|unknown song|无可用直链/i.test(m)) return '该平台暂无免费直链，已自动移除该音源';
    return m;
  }
  window.QYFriendlyErr = friendlyErr; // 供弱网探针验证文案映射
  function load(key, fallback) {
    try { var v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); }
    catch (e) { return fallback; }
  }
  function save(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
  }
  /* 同步 range 的绿色填充比例：--fill 驱动背景渐变 */
  function setFill(el, pct) {
    if (!el) return;
    var v = Math.max(0, Math.min(100, Number(pct) || 0));
    el.style.setProperty('--fill', v + '%');
  }

  var S = {
    view: 'discover', library: [], charts: {}, lastList: [], query: '', srcFilter: 'all',
    hotChart: null, chartAt: 0,
    current: null, queue: [], index: -1, playing: false,
    shuffle: load('qy.shuffle', false), repeat: load('qy.repeat', 'all'),
    favorites: load('qy.favorites', []), recent: load('qy.recent', []),
    online: navigator.onLine !== false, weakNet: false, searchSeq: 0, searching: false, fromCache: false,
    searchTotal: 0, searchPage: 0, searchMore: false, loadingMore: false,
    metaCache: {}, objectUrl: null, coverUrls: {}, badCovers: {}, lyrics: [], lyricIdx: -1,
    autoCache: load('qy.autocache', true), cacheRows: [],
    immersiveOpen: false, sleepMin: 0, sleepTimer: null, cachingKeys: {},
    quality: load('qy.quality', 'high'), downloading: false,
    srcFailCount: 0, srcFailKey: '', biliPlaying: null,
    lyricScale: 1, lyricOffset: 0, posterData: null, lyricFrom: '',
    playStats: load('qy.playstats', { total: 0, days: {} })
  };
  var QUALITY_LABEL = { standard: '标准', high: '高品质', lossless: '无损' };
  var SEG_SIZE = 512 * 1024;  // 与 source.js NET.partSize 一致，用于段连续性校验
  var audio = $('#audio');

  /* ---------------- 音源过滤 ----------------
     v27.9.0 起删除"播放失败自动从列表删歌"的逻辑：曲目播不了只提示，
     不再拉黑、不再从搜索结果/队列里移除，用户可自行重试或手动换源。
     trackKey 仍被缓存/去重广泛使用，保留。
     已下线平台（QQ/酷狗/咪咕）仍从搜索流过滤——这是平台级下线，非按播放结果剔除。 */
  function trackKey(t) { return (t && t.s || 'tencent') + ':' + (t && t.id); }
  function isRemovedSrc(t) { return !!t && (t.s === 'tencent' || t.s === 'kugou' || t.s === 'migu'); }
  function filterDead(list) {
    return (list || []).filter(function (t) { return !isRemovedSrc(t); });
  }

  /* ---------------- 元数据与封面 ---------------- */
  function meta(track, force) {
    // 缓存按 来源:ID:音质 维度隔离，切换音质不会拿到旧码率直链
    var key = (track.s || 'tencent') + ':' + track.id;
    var ck = key + ':' + S.quality;
    if (!force && S.metaCache[ck]) return Promise.resolve(S.metaCache[ck]);
    // v27.9.0：持久化直链缓存。上游解析要 6-10s，刷新/重进页面后二次播放走 IndexedDB 秒开。
    // B站签名直链时效短（10 分钟），网易云/酷我 30 分钟；过期自动重解析。
    var ttl = track.s === 'bilibili' ? 600000 : 1800000;
    if (!force && CacheDB && CacheDB.getUrl) {
      return CacheDB.getUrl(ck, ttl).then(function (row) {
        if (row && row.url) {
          var hit = { url: row.url, pic: row.pic || '', lrc: row.lrc || '', br: row.br || 0,
            from: row.from || '', bvid: row.bvid || '', cid: row.cid || '', title: row.title || '' };
          S.metaCache[ck] = hit; S.metaCache[key] = hit;
          return hit;
        }
        return resolveFresh();
      });
    }
    return resolveFresh();

    function resolveFresh() {
      // 无论是否 force，都带上当前音质请求
      return Source.meta(track, S.quality).then(function (m) {
        S.metaCache[ck] = m;
        // 无音质维度的副本供 coverUrl / updateCover 取 pic（音质只影响音源，不影响封面）
        S.metaCache[key] = m;
        if (CacheDB && CacheDB.putUrl) CacheDB.putUrl(ck, m);
        return m;
      });
    }
  }

  /* 封面直链加缩略参数：网易云完整封面约 350KB，?param=300y300 约 11KB。
     官方 CDN 带 Access-Control-Allow-Origin:* 且长缓存，浏览器可直连，
     不必每次都走 /api/pic 两跳（详情接口 + 取图），弱网下快一个数量级。 */
  function thumbUrl(u) {
    if (!u) return '';
    u = String(u).replace(/^http:\/\//, 'https://').replace(/^\/\//, 'https://');
    try {
      var x = new URL(u);
      // Meting 链接服务端写死 param=90y90（头像级，糊），前端 302 后无法改；
      // 只在官方 126 直链上加 300y300。Meting 结果本身约 4KB，可接受。
      if (/music\.126\.net$/i.test(x.hostname)) {
        x.searchParams.set('param', '300y300');
        return x.toString();
      }
    } catch (e) {}
    return u;
  }

  /* 同源封面地址：直连官方接口，绕开 Meting 的每日限额。
     netease 用歌曲 id 查官方详情拿 album.picUrl；tencent 用专辑 mid 拼官方图片直链。 */
  function coverApi(track) {
    if (!track || !track.id) return '';
    var s = track.s || 'tencent';
    if (s === 'netease' && /^\d+$/.test(String(track.id))) {
      return '/api/pic?server=netease&id=' + encodeURIComponent(track.id);
    }
    if (s !== 'kugou') {
      var mid = track.albummid || '';
      if (!mid && track.pic) {
        var m = String(track.pic).match(/T002R300x300M000([A-Za-z0-9]+)\.jpg/i);
        if (m) mid = m[1];
      }
      if (mid) return '/api/pic?server=tencent&id=' + encodeURIComponent(mid);
    }
    return '';
  }

  function coverUrl(track) {
    if (!track) return '';
    var key = (track.s || 'tencent') + ':' + track.id;
    if (S.coverUrls[key]) return S.coverUrls[key];
    // 封面优先级（都不走 /api/pic：网易云 song/detail 对 EdgeOne 出口返回 405 操作频繁，
    // 代理必失败且慢）：
    //   1) 官方 126 CDN 直链（搜索/榜单/metadata 返回，带 CORS，可加缩略参数）
    //   2) 曲库快照里的 Meting 链接：它会 302 到官方 126 直链，一次请求约 4KB，够快
    //   3) 兜底才用同源代理（腾讯专辑 mid 等无直链场景）
    var url = '';
    if (track.pic && /music\.126\.net/i.test(String(track.pic))) url = thumbUrl(track.pic);
    else if (track.pic && /injahow|meting/i.test(String(track.pic))) url = String(track.pic).replace(/^http:\/\//, 'https://');
    else url = coverApi(track);
    if (!url && S.metaCache[key] && S.metaCache[key].pic) url = thumbUrl(S.metaCache[key].pic);
    if (!url && track.pic) url = thumbUrl(track.pic);
    if (url) {
      // 封面从未写入 covers store，原先每行渲染都白开一个 IndexedDB 事务，长列表切页会卡
      S.coverUrls[key] = url;
      return url;
    }
    return '';
  }

  function coverHTML(track, cls) {
    var u = coverUrl(track);
    var g = 'g' + (hashId(track ? track.id : '0') % 10);
    // 渐变占位始终在底层：图片加载失败时 onerror 隐藏 img，露出占位，绝不显示浏览器破图。
    // 同一 URL 失败过就记进 badCovers，后续渲染直接不生成 img。
    var k = track ? ((track.s || 'tencent') + ':' + track.id) : '';
    var bad = u && S.badCovers[k] === u;
    return '<div class="' + (cls || 't-thumb') + ' ' + g + '">' +
      '<svg class="cover-ph"><use href="#i-disc"/></svg>' +
      (u && !bad ? '<img src="' + esc(u) + '" alt="" loading="lazy" decoding="async" data-cover-key="' + esc(k) + '">' : '') +
      '</div>';
  }
  function hashId(s) {
    var h = 0, str = String(s || '');
    for (var i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
    return Math.abs(h);
  }

  /* ---------------- 视图渲染 ---------------- */
  function setView(view) {
    S.view = view;
    $$('.nav-item,.mnav').forEach(function (b) { b.classList.toggle('active', b.dataset.view === view); });
    if (view === 'search' && $('#searchInput').value.trim()) doSearch($('#searchInput').value.trim());
    else renderView();
    $('#view').scrollTop = 0;
  }

  function renderView() {
    var v = $('#view');
    // 点歌后 play() 会调本函数整页重建 innerHTML。.view 带 scroll-behavior:smooth，
    // 重建时浏览器滚动锚定会把视口乱跳（实测从发现页底部跳到"最近播放"板块）。
    // 这里在重建前后保持原滚动位置；切视图归零由 setView() 统一负责，互不干扰。
    var keepTop = v.scrollTop;
    var prevBehavior = v.style.scrollBehavior;
    v.style.scrollBehavior = 'auto';
    if (S.view === 'search') renderSearch();
    else if (S.view === 'favorites') renderList('我的收藏', S.favorites, '收藏你喜欢的歌曲，本地保存，无需登录。', true);
    else if (S.view === 'offline') renderOffline();
    else if (S.view === 'recent') renderList('最近播放', S.recent, '最近听过的歌曲会记录在这里。', false);
    else renderDiscover();
    v.scrollTop = keepTop;
    v.style.scrollBehavior = prevBehavior;
    // DOM 刚重建：把所有进行中的缓存任务进度重新画到新按钮上（真相源 = IndexedDB 段/内存快照）
    restoreCacheProgress();
  }

  /* 渲染后恢复进行中缓存任务的进度环：切歌/翻页/renderView 重建 DOM 后进度不丢。
     进度值以内存快照为准（它由已落库字节驱动，单调递增）。 */
  function restoreCacheProgress() {
    if (!S.cachingPcts) return;
    var tasks = S.cacheTasks || {};
    Object.keys(S.cachingPcts).forEach(function (key) {
      var task = tasks[key];
      if (!task || task.done) return;
      setCacheProgress(S.cachingPcts[key], task.t);
    });
  }

  /* 本周热榜：ISO 周标识作缓存键，一周只抓一次；抓不到就回落本地曲库快照 */
  function weekKey(d) {
    d = d || new Date();
    var t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    var day = t.getUTCDay() || 7;
    t.setUTCDate(t.getUTCDate() + 4 - day);
    var y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
    var wk = Math.ceil(((t - y0) / 86400000 + 1) / 7);
    return t.getUTCFullYear() + '-W' + String(wk).padStart(2, '0');
  }
  function loadWeeklyChart() {
    var wk = weekKey();
    var cached = load('qy.weekchart', null);
    if (cached && cached.week === wk && cached.tracks && cached.tracks.length) {
      S.hotChart = cached.tracks;
      S.chartAt = cached.at || Date.now();
      return Promise.resolve('cache');
    }
    return fetch('/api/chart?limit=12', { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (d) {
      var tracks = (d && d.tracks) || [];
      if (!tracks.length) throw new Error('empty chart');
      S.hotChart = tracks;
      S.chartAt = d.at || Date.now();
      save('qy.weekchart', { week: wk, at: S.chartAt, tracks: tracks });
      return 'network';
    }).catch(function () {
      S.hotChart = null; // 渲染时回退本地曲库快照
      return 'fallback';
    });
  }
  window.QYChart = { load: loadWeeklyChart, weekKey: weekKey };
  window.QYCacheTest = { cacheKey: cacheKey, isCached: isCached, thumbUrl: thumbUrl, getCoverUrl: coverUrl };
  window.QYCoverTest = { fail: coverFailed }; // 供探针验证破图降级

  /* ---------------- 主题 ----------------
     只切换 html[data-theme]，CSS 里用变量覆盖配色；不重建 DOM，正在播放不受影响。 */
  var THEMES = [
    { id: 'default',  name: '墨绿', swatch: '#57c7a3', bg: '#0b0e11' },
    { id: 'midnight', name: '午夜蓝', swatch: '#5b9cff', bg: '#080d18' },
    { id: 'sunset',   name: '暖橙',   swatch: '#ff9c5b', bg: '#140d0a' },
    { id: 'violet',   name: '紫罗兰', swatch: '#b98cff', bg: '#0d0a16' },
    { id: 'light',    name: '浅色',   swatch: '#159a78', bg: '#f4f6f5' },
    { id: 'contrast', name: '高对比', swatch: '#4dffd0', bg: '#000000' }
  ];
  function applyTheme(name) {
    var t = THEMES.some(function (x) { return x.id === name; }) ? name : 'default';
    document.documentElement.setAttribute('data-theme', t === 'default' ? '' : t);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      var cur = THEMES.filter(function (x) { return x.id === t; })[0];
      meta.setAttribute('content', cur ? cur.bg : '#0b0e11');
    }
    save('qy.theme', t);
    var btns = document.querySelectorAll('[data-theme-opt]');
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      var on = b.getAttribute('data-theme-opt') === t;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }
  function themeHTML() {
    return '<div class="section"><div class="section-head"><h2>外观主题<small>点击即换 · 自动记住</small></h2></div>' +
      '<div class="theme-list">' + THEMES.map(function (t) {
        return '<button class="theme-opt" data-theme-opt="' + t.id + '" aria-pressed="false" title="' + esc(t.name) + '">' +
          '<span class="theme-swatch" style="background:' + t.bg + '"><i style="background:' + t.swatch + '"></i></span>' +
          '<span>' + esc(t.name) + '</span></button>';
      }).join('') + '</div></div>';
  }
  window.QYTheme = { list: THEMES, apply: applyTheme, current: function () { return load('qy.theme', 'default'); } };

  /* 国产 ROM 的后台策略无法靠代码绕过，这里把必要开关做成可诊断、可一键跳转的引导 */
  function mediaHelpHTML() {
    if (MediaCtl.isNative) {
      return '<div class="section media-help" id="mediaHelp">' +
        '<div class="section-head"><h2>状态栏播放控制<small>歌名 / 封面 / 播放切歌 · 后台不被杀</small></h2></div>' +
        '<div class="mh-body">' +
          '<div class="mh-status" id="mhStatus">正在检测…</div>' +
          '<div class="mh-actions">' +
            '<button class="btn ghost" data-mh="notify">开启通知</button>' +
            '<button class="btn ghost" data-mh="battery">电池不优化</button>' +
            '<button class="btn ghost" data-mh="autostart">自启动设置</button>' +
          '</div>' +
          '<p class="mh-tip" id="mhTip"></p>' +
        '</div></div>';
    }
    if (!('mediaSession' in navigator)) {
      return '<div class="section media-help"><div class="section-head"><h2>状态栏播放控制</h2></div>' +
        '<div class="mh-body"><p class="mh-tip">当前浏览器不支持系统媒体控件。建议用 Chrome 或 Edge 打开本站，播放后即可在下拉状态栏看到控制按钮。</p></div></div>';
    }
    return '';
  }

  function bindMediaHelp(v) {
    var box = v.querySelector('#mediaHelp');
    if (!box || !MediaCtl.isNative) return;
    function refresh() {
      MediaCtl.diagnose().then(function (d) {
        if (!d) return;
        var st = v.querySelector('#mhStatus'), tip = v.querySelector('#mhTip');
        if (st) {
          st.innerHTML = '<span class="mh-dot ' + (d.notifications ? 'ok' : 'bad') + '"></span>通知 ' +
            (d.notifications ? '已开启' : '未开启') +
            '<span class="mh-dot ' + (d.batteryIgnored ? 'ok' : 'bad') + '"></span>电池 ' +
            (d.batteryIgnored ? '已放行' : '未放行') +
            '<span class="mh-brand">' + esc(d.brandName || '') + '</span>';
        }
        if (tip) {
          tip.textContent = d.notifications && d.batteryIgnored
            ? '状态栏应显示正在播放。若仍不显示，请在最近任务里锁定本应用，并在「' + (d.brandName || '手机') + '」设置中允许自启动与后台活动。'
            : '国产 ROM 会拦截通知和后台播放，请依次点上方按钮放行，然后在最近任务里锁定本应用。';
        }
      });
    }
    refresh();
    box.addEventListener('click', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('[data-mh]') : null;
      if (!b) return;
      var k = b.getAttribute('data-mh');
      MediaCtl.openSettings(k === 'notify' ? 'notify' : k === 'battery' ? 'battery' : 'autostart');
      toast(k === 'notify' ? '请允许通知' : k === 'battery' ? '请选择「不优化 / 无限制」' : '请开启自启动与后台活动');
      setTimeout(refresh, 1500);
    });
  }

  function renderDiscover() {
    var v = $('#view');
    var hot = filterDead((S.hotChart && S.hotChart.length) ? S.hotChart : S.library).slice(0, 12);
    S.lastList = hot;
    var recent = S.recent.slice(0, 5);
    v.innerHTML =
      '<div class="hero">' +
        '<div class="hero-main">' +
          '<span class="hero-kicker">Free · No Login · Hi-Fi</span>' +
          '<h1>好音乐，不该有门槛。</h1>' +
          '<p>免费、免登录、高音质。全网曲库统一搜索，热门与小众一视同仁；搜过、听过的歌会留在本地，断网照样能找、能听。</p>' +
          '<div class="hero-cta"><button class="btn" id="heroSearch"><svg><use href="#i-search"/></svg>搜全网歌曲</button>' +
          '<button class="btn ghost" id="heroLucky"><svg><use href="#i-dice"/></svg>手气不错</button></div>' +
        '</div>' +
        '<div class="hero-side">' +
          '<div class="stat"><b>∞</b><span>全网曲库</span></div>' +
          '<div class="stat"><b>' + S.cacheRows.length + '</b><span>首已缓存</span></div>' +
        '</div>' +
      '</div>' +
      '<div class="section"><div class="section-head"><h2>热门推荐<small>' +
        (S.hotChart ? '本周热榜 · 每周一更新 · ' + new Date(S.chartAt).toLocaleDateString('zh-CN') : '仅作断网时的少量推荐 · 不是曲库上限') +
        '</small></h2></div>' +
        trackList(hot) + '</div>' +
      (recent.length ? '<div class="section"><div class="section-head"><h2>最近播放</h2>' +
        '<button class="more" data-goto="recent">查看全部 →</button></div>' + trackList(recent) + '</div>' : '') +
      dnaHTML() +
      themeHTML() +
      mediaHelpHTML() +
      '<div class="section"><div class="section-head"><h2>关于轻音 · 快捷键</h2></div>' +
        '<div class="about-grid"><p style="color:var(--muted);font-size:12px;margin:0;max-width:60ch">' +
        '页面不到 100KB，无框架、无追踪。所有歌曲都通过公开接口实时搜索，没有热门/小众的差别；' +
        '搜索结果和缓存的歌曲只存在你自己的浏览器里，不需要账号，也不跨设备同步。' +
        '</p><table class="keys-table">' +
        '<tr><td><kbd>空格</kbd>播放 / 暂停</td><td><kbd>←</kbd><kbd>→</kbd>快退 / 快进 5 秒</td></tr>' +
        '<tr><td><kbd>↑</kbd><kbd>↓</kbd>音量调节</td><td><kbd>L</kbd>歌词面板</td></tr>' +
        '<tr><td><kbd>M</kbd>静音切换</td><td><kbd>F</kbd>收藏当前</td></tr>' +
        '<tr><td><kbd>R</kbd>随机播放</td><td><kbd>N</kbd><kbd>P</kbd>下一首 / 上一首</td></tr>' +
        '</table></div></div>';

    $('#heroSearch').onclick = function () { $('#searchInput').focus(); setView('search'); };
    $('#heroLucky').onclick = surpriseMe;
    var dnaPoster = $('#dnaPoster');
    if (dnaPoster) dnaPoster.onclick = openProfilePoster;
    var goto = $('[data-goto="recent"]');
    if (goto) goto.onclick = function () { setView('recent'); };
    var themeBtns = v.querySelectorAll('[data-theme-opt]');
    for (var ti = 0; ti < themeBtns.length; ti++) {
      (function (b) {
        b.onclick = function () {
          applyTheme(b.getAttribute('data-theme-opt'));
          toast('已切换主题：' + b.textContent.trim());
        };
      })(themeBtns[ti]);
    }
    bindMediaHelp(v);
    bindList(v);
  }

  /* ---------------- 音乐画像：由本地听歌数据生成，零上传 ---------------- */
  function dnaHTML() {
    var topArtist = '';
    var count = {};
    S.recent.concat(S.favorites).forEach(function (t) {
      var a = (t.a || '').split(/[、,\/&]/)[0].trim() || '未知歌手';
      count[a] = (count[a] || 0) + 1;
    });
    Object.keys(count).forEach(function (a) { if (!topArtist || count[a] > count[topArtist]) topArtist = a; });
    var days = Object.keys(S.playStats.days || {}).length;
    var tags = [];
    if (S.playStats.total >= 100) tags.push('资深乐迷');
    else if (S.playStats.total >= 20) tags.push('音乐常客');
    else if (S.playStats.total >= 3) tags.push('渐入佳境');
    if (S.cacheRows.length >= 10) tags.push('离线收藏家');
    if (S.favorites.length >= 5) tags.push('心动收藏家');
    if (days >= 3) tags.push('日日有歌');
    if (!tags.length) tags.push('初来乍到');
    if (topArtist) tags.push('偏爱 ' + topArtist);
    return '<div class="section"><div class="section-head"><h2>你的音乐画像<small>只统计这台设备的听歌足迹</small></h2></div>' +
      '<div class="dna-card"><div class="dna-top"><span class="dna-badge"><svg><use href="#i-sparkle"/></svg></span>' +
      '<div class="dna-title"><strong>' + esc(tags[0]) + '</strong><span>' +
      (S.playStats.total ? '累计播放 ' + S.playStats.total + ' 次 · 陪你听了 ' + days + ' 天' : '听几首歌，画像就会慢慢长出来') +
      '</span></div></div>' +
      '<div class="dna-tags">' + tags.map(function (g, i) {
        return '<span class="dna-tag' + (i === tags.length - 1 && topArtist ? ' alt' : '') + '">' + esc(g) + '</span>';
      }).join('') + '</div>' +
      '<div class="dna-stats">' +
      '<div class="dna-stat"><b>' + S.playStats.total + '</b><span>累计播放</span></div>' +
      '<div class="dna-stat"><b>' + S.favorites.length + '</b><span>收藏歌曲</span></div>' +
      '<div class="dna-stat"><b>' + S.cacheRows.length + '</b><span>离线缓存</span></div>' +
      '<div class="dna-stat"><b>' + S.recent.length + '</b><span>最近听过</span></div>' +
      '</div><div class="dna-actions"><button class="btn ghost" id="dnaPoster"><svg><use href="#i-poster"/></svg>生成我的音乐名片</button></div>' +
      '</div></div>';
  }

  var SRC_LABEL = { netease: '网易云', migu: '咪咕', kuwo: '酷我', tencent: 'QQ音乐', kugou: '酷狗', bilibili: 'B站' };
  function sourceBadge(t) {
    var s = t.s || 'tencent';
    return '<span class="t-src s-' + esc(s) + '">' + esc(SRC_LABEL[s] || '在线') + '</span>';
  }

  function trackList(list, opts) {
    opts = opts || {};
    if (!list.length) return emptyState(opts.emptyTitle || '这里还没有歌曲', opts.emptyText || '');
    var head = '<div class="track-head"><span>#</span><span>标题</span><span>' +
      (opts.col3 || '专辑') + '</span><span class="t-time">时长</span><span></span></div>';
    return '<div class="track-list">' + head + list.map(function (t, i) {
      var playing = S.current && t.id === S.current.id && (t.s || 'tencent') === (S.current.s || 'tencent');
      var fav = isFav(t);
      var cached = isCached(t);
      return '<div class="track-row' + (playing ? ' playing' : '') + '" data-id="' + esc(t.id) + '" data-source="' + esc(t.s || 'tencent') + '" data-i="' + i + '">' +
        '<span class="t-idx"><span class="num">' + String(i + 1).padStart(2, '0') + '</span><svg><use href="#i-play"/></svg></span>' +
        '<span class="t-main">' + coverHTML(t) +
          '<span style="min-width:0"><span class="t-name" style="display:block">' + esc(t.n) + sourceBadge(t) +
          (cached ? '<span class="t-badge">已缓存</span>' : '') + '</span>' +
          '<span class="t-artist" style="display:block">' + esc(t.a || '未知歌手') + '</span></span></span>' +
        '<span class="t-album">' + esc(t.al || '—') + '</span>' +
        '<span class="t-time">' + (t.d ? fmt(t.d) : '—') + '</span>' +
        '<span class="t-act">' +
          '<button class="fav-btn ' + (fav ? 'on' : '') + '" data-act="fav" aria-label="收藏" title="收藏"><svg><use href="#i-heart"/></svg></button>' +
          (opts.cachedView
            ? '<button data-act="uncache" aria-label="删除缓存" title="删除缓存"><svg><use href="#i-trash"/></svg></button>'
            : '<button class="cache-btn ' + (cached ? 'on' : '') + '" data-act="cache" aria-label="' + (cached ? '取消缓存' : '缓存') + '" title="' + (cached ? '点一下取消缓存' : '缓存到本地') + '"><svg><use href="#' + (cached ? 'i-cached' : 'i-download') + '"/></svg><span class="cache-pct"></span></button>') +
        '</span></div>';
    }).join('') + '</div>';
  }

  function emptyState(title, text, icon) {
    return '<div class="state"><div class="empty-icon"><svg><use href="#' + (icon || 'i-disc') + '"/></svg></div>' +
      '<b>' + esc(title) + '</b><p>' + esc(text) + '</p></div>';
  }

  function bindList(root) {
    $$('.track-row', root).forEach(function (row) {
      row.addEventListener('click', function (e) {
        var btn = e.target.closest('[data-act]');
        if (btn) {
          e.stopPropagation();
          var t = findTrack(row.dataset.id, row.dataset.source);
          if (!t) return;
          var act = btn.dataset.act;
          if (act === 'fav') toggleFav(t);
          else if (act === 'cache') toggleCache(t);
          else if (act === 'uncache') {
            var k = (t.s || 'tencent') + ':' + t.id;
            CacheDB.del('tracks', k).then(function () { return refreshCache(); }).then(function () {
              renderView(); updateCounts(); toast('已删除缓存：' + t.n);
            });
          }
          else if (act === 'remove') removeFromCurrentView(t);
          return;
        }
        var list = S.lastList;
        var t2 = findTrack(row.dataset.id, row.dataset.source, list);
        if (t2) {
          S.queue = list.slice();
          play(t2);
        }
      });
    });
  }

  function findTrack(id, source, list) {
    var pool = list || S.lastList;
    return pool.filter(function (t) { return t.id === id && (t.s || 'tencent') === source; })[0] || null;
  }

  function removeFromCurrentView(t) {
    if (S.view === 'favorites') { toggleFav(t); return; }
    if (S.view === 'recent') {
      S.recent = S.recent.filter(function (x) { return x.id !== t.id; });
      save('qy.recent', S.recent); renderView(); return;
    }
    toast('已在播放列表中隐藏');
  }

  function renderList(title, list, hint, showHint) {
    S.lastList = list.slice();
    $('#view').innerHTML = '<div class="section"><div class="section-head"><h2>' + esc(title) +
      '<small>' + list.length + ' 首</small></h2></div>' +
      (showHint && hint ? '<p style="color:var(--muted);font-size:12px;margin:-4px 0 16px">' + esc(hint) + '</p>' : '') +
      trackList(list, { emptyTitle: title + '为空', emptyText: hint }) + '</div>';
    bindList($('#view'));
  }

  function renderOffline() {
    // 关键：渲染与点击查找必须用同一份 meta 数组。
    // cacheRows 的 id 是复合键（source:id），而 meta.id 是纯 id，混用会导致 findTrack 匹配失败。
    var list = S.cacheRows.map(function (t) { return t.meta || t; });
    S.lastList = list.slice();
    var bytes = 0;
    S.cacheRows.forEach(function (t) { bytes += (t.blob && t.blob.size) || 0; });
    $('#view').innerHTML = '<div class="section"><div class="section-head"><h2>离线缓存<small>' +
      S.cacheRows.length + ' 首 · ' + (bytes / 1048576).toFixed(1) + ' MB</small></h2>' +
      (S.cacheRows.length ? '<button class="more" id="clearCache">清空缓存</button>' : '') + '</div>' +
      '<p style="color:var(--muted);font-size:12px;margin:-4px 0 16px">缓存的歌曲与搜索过的关键词都保存在本机浏览器，断网也能搜到、能听。自动缓存：' +
      (S.autoCache ? '<button id="toggleAuto" style="color:var(--accent)">已开启</button>' : '<button id="toggleAuto" style="color:var(--warn)">已关闭</button>') + '</p>' +
      trackList(list, { cachedView: true, emptyTitle: '还没有缓存歌曲', emptyText: '点击歌曲右侧的下载按钮，或播放后自动缓存。' }) + '</div>';
    bindList($('#view'));
    var cc = $('#clearCache');
    if (cc) cc.onclick = function () {
      if (!confirm('确定清空所有已缓存歌曲？此操作不可撤销。')) return;
      CacheDB.clear('tracks').then(function () { return refreshCache(); }).then(function () {
        renderView(); updateCounts(); toast('缓存已清空');
      });
    };
    var ta = $('#toggleAuto');
    if (ta) ta.onclick = function () {
      S.autoCache = !S.autoCache; save('qy.autocache', S.autoCache); renderView();
      toast(S.autoCache ? '已开启播放后自动缓存' : '已关闭自动缓存');
    };
  }

  function renderSearch() {
    var q = S.query;
    var v = $('#view');
    if (!q) {
      v.innerHTML = '<div class="section"><div class="section-head"><h2>搜索<small>全网曲库</small></h2></div>' +
        '<p style="color:var(--muted);font-size:12px;margin:0">输入歌名或歌手，全网实时搜索。热门与小众一视同仁；搜过的词会留下缓存，断网也能找。</p></div>';
      return;
    }
    // 音源筛选：按当前选择过滤列表，统计各音源数量（QQ/酷狗/咪咕已下线）
    var counts = { all: S.results.length, netease: 0, kuwo: 0, bilibili: 0 };
    if (S.srcFilter !== 'all' && counts[S.srcFilter] === undefined) S.srcFilter = 'all';
    S.results.forEach(function (t) { var s = t.s; if (counts[s] !== undefined) counts[s]++; });
    var shown = S.srcFilter === 'all' ? S.results : S.results.filter(function (t) {
      return t.s === S.srcFilter;
    });
    S.lastList = shown.slice();
    var loading = S.searching && !S.results.length
      ? '<div style="margin-top:14px">' + '<div class="skel"></div>'.repeat(6) + '</div>' : '';
    var source = S.fromCache ? '此前缓存 · 离线可听' : (S.searching ? '正在搜索全网…' : '全网实时结果');
    // 加载更多按钮的数量与可用性：筛选态按该音源独立记录，避免一个音源加载失败
    // 就把其它音源的"加载更多"也一起关掉。
    var moreShown = S.srcFilter === 'all' ? S.results.length : shown.length;
    var moreTotal = S.srcFilter === 'all' ? S.searchTotal : ((S.srcTotals && S.srcTotals[S.srcFilter]) || shown.length);
    // 总数只是上游估计值：单源翻页累加后，分母可能停在首次搜索值，出现"已显示 56 / 11 首"
    // 这种自相矛盾的文案。分母不大于分子时干脆不显示分母，只报已显示数。
    var moreText = (moreTotal && moreTotal > moreShown)
      ? ('加载更多 · 已显示 ' + moreShown + ' / ' + moreTotal + ' 首')
      : ('加载更多 · 已显示 ' + moreShown + ' 首');
    var canMore = S.srcFilter === 'all' || S.srcFilter === 'netease'
      ? S.searchMore
      : (S.srcMore && S.srcMore[S.srcFilter] !== undefined ? S.srcMore[S.srcFilter] : true);
    var srcOpts = [['all', '全部'], ['netease', '网易云'], ['kuwo', '酷我'], ['bilibili', 'B站']];
    var filterBar = S.results.length ? '<div class="src-filter" role="group" aria-label="按音源筛选">' +
      srcOpts.map(function (o) {
        var n = counts[o[0]];
        return '<button class="src-chip' + (S.srcFilter === o[0] ? ' on' : '') + '" data-src="' + o[0] + '"' +
          (n ? '' : ' disabled') + '>' + o[1] + (n ? '<i>' + n + '</i>' : '') + '</button>';
      }).join('') + '</div>' : '';
    v.innerHTML = '<div class="section"><div class="section-head"><h2>“' + esc(q) + '”的搜索结果<small>' +
      (S.results.length ? S.results.length + ' 首 · ' + source : source) + '</small></h2></div>' +
      filterBar +
      (shown.length ? trackList(shown, { emptyTitle: '', emptyText: '' }) : '') +
      loading +
      ((!S.results.length && !S.searching) ? emptyState('没有找到相关歌曲', '换个关键词试试，或检查网络连接。', 'i-search') : '') +
      ((S.results.length && !shown.length) ? emptyState('该音源暂无结果', '点上面的「全部」看其他音源。', 'i-search') : '') +
      (S.searching && S.results.length ? '<p style="color:var(--faint);font-size:11px;margin:14px 2px 0">正在搜索全网曲库…</p>' : '') +
      (canMore ? '<div style="text-align:center;margin:18px 0 6px"><button class="more" id="loadMore"' + (S.loadingMore ? ' disabled' : '') + '>' +
        (S.loadingMore ? '正在加载…' : moreText) + '</button></div>' : '') +
      '</div>';
    bindList(v);
    var chips = v.querySelectorAll('.src-chip');
    for (var ci = 0; ci < chips.length; ci++) {
      (function (chip) {
        chip.onclick = function () {
          S.srcFilter = chip.getAttribute('data-src') || 'all';
          renderSearch();
        };
      })(chips[ci]);
    }
    var more = $('#loadMore');
    if (more) more.onclick = loadMoreResults;
  }

  /* 搜索结果分页加载：按当前筛选音源翻页，追加去重后重渲染。
     筛选酷我/B站时只翻该音源（v27.8.0），不再把网易云混进来；
     各辅助音源维护独立页码，避免与主源页码互相踩踏。 */
  function loadMoreResults() {
    if (!S.online || S.loadingMore || !S.searchMore) return;
    var q = S.query, seq = S.searchSeq;
    var src = S.srcFilter;
    var onlySrc = (src === 'kuwo' || src === 'bilibili') ? src : '';
    var page;
    if (onlySrc) {
      S.srcPages = S.srcPages || { kuwo: 1, bilibili: 1 };
      page = (S.srcPages[onlySrc] || 1) + 1;
    } else {
      page = S.searchPage + 1;
    }
    S.loadingMore = true;
    renderSearch();
    Source.search(q, page, 50, null, onlySrc).then(function (more) {
      if (seq !== S.searchSeq) return;
      S.loadingMore = false;
      var added = 0;
      var seen = {};
      S.results.forEach(function (t) { seen[trackKey(t)] = 1; });
      filterDead(more || []).forEach(function (t) {
        var k = trackKey(t);
        if (!seen[k]) { seen[k] = 1; S.results.push(t); added++; }
      });
      if (onlySrc) {
        S.srcPages[onlySrc] = page;
        // 该源返回空 / 只返回重复 → 下次不再翻（但只关掉这一个源）
        S.srcMore[onlySrc] = added > 0;
        // 翻页后同步该源总数：首次搜索的 total 常偏小（酷我/B站只报当页），
        // 用上游新报值与当前该源已显示数的较大者，避免分母停在旧值。
        var reported = Number(more && more.total) || 0;
        var srcShown = 0;
        S.results.forEach(function (t) { if (t.s === onlySrc) srcShown++; });
        S.srcTotals[onlySrc] = Math.max(reported, srcShown);
      } else {
        S.searchPage = page;
        // 总数只增不减：上游 total 偏小时以已显示数兜底，避免分母 < 分子
        S.searchTotal = Math.max(Number(S.searchTotal) || 0, S.results.length);
        S.searchMore = more && more.length > 0 && S.results.length < S.searchTotal;
      }
      S.results.sort(function (a, b) { return (a.fee === 1 ? 1 : 0) - (b.fee === 1 ? 1 : 0); });
      renderSearch();
      CacheDB.putSearch(q, S.results);
    }).catch(function () {
      if (seq !== S.searchSeq) return;
      S.loadingMore = false;
      if (onlySrc) S.srcMore[onlySrc] = false;  // 仅关掉该源，不影响其它音源
      else S.searchMore = false;
      renderSearch();
      toast('加载更多失败，请稍后重试');
    });
  }

  /* ---------------- 搜索 ---------------- */
  function doSearch(q) {
    q = String(q || '').trim();
    S.query = q;
    S.srcFilter = 'all';
    if (!q) { S.results = []; renderView(); return; }
    var seq = ++S.searchSeq;
    S.searching = S.online;
    S.fromCache = false;
    S.results = [];
    S.searchTotal = 0; S.searchPage = 0; S.searchMore = false; S.loadingMore = false;
    S.srcPages = { kuwo: 1, bilibili: 1 };  // 各辅助音源独立翻页计数
    S.srcTotals = {};                       // 各音源独立总数，供筛选态按钮文案使用
    S.srcMore = {};                         // 各音源是否还能加载更多（独立，互不干扰）
    var seen = {};          // 跨批次去重（key = 来源:ID）
    var remoteStarted = false;
    renderSearch();

    // 第一步：此前搜索过的结果先占位，实时数据到达后被替换
    CacheDB.getSearch(q).then(function (cached) {
      if (seq !== S.searchSeq || !cached || !cached.length || remoteStarted) return;
      filterDead(cached).forEach(function (t) {
        var k = trackKey(t);
        if (!seen[k]) { seen[k] = 1; S.results.push(t); }
      });
      S.fromCache = true;
      renderSearch();
    });

    if (!S.online) {
      S.searching = false;
      renderSearch();
      toast(S.results.length ? '离线：显示此前缓存的搜索结果' : '离线且无缓存，联网后即可搜索全网曲库');
      return;
    }
    $('#searchSpinner').hidden = false;

    /* 第二步：流式搜索——哪个音源先返回就先显示哪个，不等最慢的平台。
       第一批实时数据到达时清掉缓存占位，后续每批追加去重后立刻重渲染。 */
    Source.search(q, 1, 50, function (src, batch) {
      if (seq !== S.searchSeq) return;
      if (!remoteStarted) {
        remoteStarted = true;
        S.results = [];
        seen = {};
        S.fromCache = false;
      }
      if (src && (src === 'kuwo' || src === 'bilibili' || src === 'netease')) {
        S.srcTotals[src] = Number(batch && batch.total) || (batch && batch.length) || 0;
      }
      filterDead(batch || []).forEach(function (t) {
        var k = trackKey(t);
        if (!seen[k]) { seen[k] = 1; S.results.push(t); }
      });
      $('#searchSpinner').hidden = true;
      renderSearch();
    }).then(function (remote) {
      if (seq !== S.searchSeq) return;
      $('#searchSpinner').hidden = true;
      S.searching = false;
      S.fromCache = false;
      // 最终兜底：若回调一次都没触发（旧缓存/异常路径），用合并结果补齐
      if (!remoteStarted) {
        S.results = filterDead(remote).slice();
      }
      S.searchTotal = Number(remote.total) || S.results.length;
      S.searchPage = 1;
      S.searchMore = remote.length > 0 && S.results.length < S.searchTotal;
      renderSearch();
      CacheDB.putSearch(q, S.results);
      if (!S.results.length) toast('没有找到相关歌曲');
    }).catch(function (err) {
      if (seq !== S.searchSeq) return;
      $('#searchSpinner').hidden = true;
      S.searching = false;
      renderSearch();
      toast('网络搜索失败：' + friendlyErr(err) + (S.results.length ? '，已显示缓存结果' : ''));
    });
  }

  /* ---------------- 播放 ---------------- */
  /* 切歌第一步：立刻停旧曲并解开 src，加载新曲期间绝不残留上一首的声音 */
  function stopAudio() {
    clearTimeout(audio._cacheTimer);
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    if (S.objectUrl) { URL.revokeObjectURL(S.objectUrl); S.objectUrl = null; }
    S.playing = false;
    syncPlayState();
    syncProgress();
  }

  /* 在线播放：缓存缺失/损坏时的统一回退路径 */
  function playOnline(track) {
    if (!S.online) { toast('该歌曲尚未缓存，离线无法播放'); return; }
    setStatus('加载中…');
    meta(track).then(function (m) {
      if (S.current !== track) return;
      audio.src = m.url;
      audio.play().catch(function () {
        updatePlayerMeta();
        toast('播放失败，点击播放重试');
      });
    }).catch(function (e) {
      if (S.current !== track) return;
      // v27.9.0：不再自动删歌。无直链只如实提示，可手动点"B站完整版"换源
      toast(friendlyErr(e) + '，无法获取播放地址（可点 B站完整版）');
      setStatus('音源不可用');
    });
  }

  /* 缓存完整性校验：损坏或不完整（只存了片段）绝不能直接塞给 audio，
     否则用户只会听到半首歌。size 快速比对 + 临时 Audio 读时长双重校验。 */
  function validateCachedAudio(row) {
    return new Promise(function (resolve) {
      var blob = row && row.blob;
      if (!blob || blob.size < 10000) return resolve(false);
      if (row.size && blob.size < row.size * 0.98) return resolve(false);
      var a = new Audio(), u = URL.createObjectURL(blob), done = false;
      function finish(ok) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { a.removeAttribute('src'); a.load(); } catch (e) {}
        URL.revokeObjectURL(u);
        resolve(ok);
      }
      var timer = setTimeout(function () { finish(false); }, 3000);
      a.preload = 'metadata';
      a.onloadedmetadata = function () {
        var d = a.duration;
        // 老缓存没有 dur：只排除明显损坏（<10s）；有 dur 则要求 ≥80%，容忍封装差异
        finish(isFinite(d) && d >= 10 && (!row.dur || d >= row.dur * 0.8));
      };
      a.onerror = function () { finish(false); };
      a.src = u;
    });
  }
  /* 缓存损坏：删除坏缓存（含歌词/分段），刷新状态后回退在线 */
  function dropBadCache(row, track) {
    return CacheDB.del('tracks', row.id)
      .then(function () { return CacheDB.del('lyrics', row.id).catch(function () {}); })
      .then(function () { return CacheDB.delChunks(segKeyFor(track, row.from === 'bilibili')); })
      .then(refreshCache).then(function () {
        updateCounts(); updatePlayerMeta(); renderView();
      }).catch(function () {});
  }

  function play(track) {
    if (!track) return;
    stopAudio();
    S.current = track;
    S.biliPlaying = null;
    S.srcFailKey = ''; S.srcFailCount = 0;
    var key = (track.s || 'tencent') + ':' + track.id;
    S.index = S.queue.findIndex(function (t) { return t.id === track.id && (t.s || 'tencent') === (track.s || 'tencent'); });
    updatePlayerMeta();
    addRecent(track);

    // 优先播放本地缓存：B站完整版 > 原曲版。
    // 用户为绕开试听而缓存了完整版，之后不该再退回 30/45s 试听缓存。
    CacheDB.get('tracks', cacheKey(track, true)).then(function (biliRow) {
      return (biliRow && biliRow.blob) ? biliRow : CacheDB.get('tracks', key);
    }).then(function (row) {
      if (S.current !== track) return;
      if (!row || !row.blob) { playOnline(track); return; }
      validateCachedAudio(row).then(function (ok) {
        if (S.current !== track) return;  // 校验期间用户切歌了，丢弃这次结果
        if (ok) {
          if (S.objectUrl) URL.revokeObjectURL(S.objectUrl);
          S.objectUrl = URL.createObjectURL(row.blob);
          audio.src = S.objectUrl;
          setStatus((row.from === 'bilibili' ? 'B站完整版 · 离线' : '离线播放'));
          audio.play().catch(function () {});
          return;
        }
        // 缓存损坏/不完整：删掉坏缓存再回退在线，避免下次点歌又播片段
        dropBadCache(row, track);
        if (S.online) { toast('缓存不完整，已改为在线播放'); playOnline(track); }
        else { toast('缓存已损坏，请联网后重新缓存'); setStatus('缓存已损坏 · 请联网重新缓存'); }
      });
    }).catch(function () { if (S.current === track) playOnline(track); });

    loadLyric(track);
    renderView();
  }

  /* 换用 B站完整版：网易云对热门歌常只给 30/45 秒试听，这里用同名在 B站搜完整视频音轨。
     不走 Source.meta 缓存（B站直链带时效），拿到后直接播放并同步播放器信息。 */
  function useBiliFull() {
    if (!S.current) { toast('请先播放一首歌'); return; }
    var track = S.current;
    setStatus('正在搜索B站完整版…');
    Source.biliMeta(track).then(function (m) {
      if (S.current !== track) return;
      S.biliPlaying = m;
      S.srcFailKey = ''; S.srcFailCount = 0;
      audio.src = m.url;
      audio.play().catch(function () { toast('B站音源播放失败，点击重试'); });
      setStatus('B站完整版 · ' + (m.title || '').slice(0, 18));
      // 更新封面为 B站视频封面（若有），同时写进映射让缓存按钮/媒体通知/离线封面一致
      if (m.pic) {
        var ck = (track.s || 'tencent') + ':' + track.id;
        S.coverUrls[ck] = thumbUrl(m.pic);
        each(['#pCoverImg', '#imCoverImg'], function (img) { if (img) img.src = m.pic; });
        cacheCover(track);
      }
      // 有 CC 字幕就用B站同源歌词；没有则沿用原曲歌词并明确标注来源
      if (m.bvid) {
        Source.biliLyric(m.bvid, m.cid).then(function (blrc) {
          if (S.current !== track || !S.biliPlaying || S.biliPlaying.bvid !== m.bvid) return;
          if (blrc) {
            S.lyricFrom = 'bilibili';
            applyLyric(blrc);
            syncLyricSource();
            setStatus('B站完整版 · 字幕歌词');
            toast('已用B站字幕歌词（同源）');
          } else {
            S.lyricFrom = 'netease';
            syncLyricSource();
            toast('B站视频无字幕歌词，已用原曲歌词（可点校准对齐）');
          }
        });
      }
      toast('已切换B站完整版：' + (m.title || track.n).slice(0, 24));
    }).catch(function (e) {
      toast('B站未找到可用完整版：' + friendlyErr(e));
      setStatus('');
    });
  }

  /* 底部播放器与沉浸模式共用同一份状态：所有控件一次同步，避免两处 UI 打架 */
  function each(list, fn) { list.forEach(function (sel) { var el = $(sel); if (el) fn(el); }); }

  function syncPlayState() {
    var html = S.playing ? '<svg><use href="#i-pause"/></svg>' : '<svg><use href="#i-play"/></svg>';
    var label = S.playing ? '暂停' : '播放';
    each(['#btnPlay', '#imPlay'], function (b) { b.innerHTML = html; b.setAttribute('aria-label', label); });
    $('#immersive').classList.toggle('playing', !!S.playing && !!audio.src);
    MediaCtl.push(true);
  }

  function syncProgress() {
    var d = audio.duration || 0, c = audio.currentTime || 0, r = d ? c / d : 0;
    each(['#seek', '#imSeek'], function (el) { el.value = Math.round(r * 1000); setFill(el, r * 100); });
    each(['#timeCur', '#imTimeCur'], function (el) { el.textContent = fmt(c); });
    each(['#timeDur', '#imTimeDur'], function (el) { el.textContent = fmt(d); });
  }

  /* 封面加载失败统一降级：记入 badCovers（同一 URL 不再重试，避免破图闪烁），
     隐藏 img 露出底层渐变占位。列表图用事件委托，播放器/沉浸图用 onerror。 */
  function coverFailed(img) {
    if (!img || img.tagName !== 'IMG') return;
    var k = img.getAttribute('data-cover-key');
    var u = img.getAttribute('src');
    if (k && u) S.badCovers[k] = u;
    img.style.display = 'none';
    // 播放器/沉浸封面：同时恢复占位层
    if (img.id === 'pCoverImg' || img.id === 'imCoverImg') {
      var small = $('#pCoverImg'), ph = $('#pCover .cover-ph');
      var big = $('#imCoverImg'), bph = $('#imCoverPh');
      if (small) { small.hidden = true; small.style.display = ''; }
      if (ph) ph.hidden = false;
      if (big) { big.hidden = true; big.style.display = ''; }
      if (bph) bph.hidden = false;
      var bg = $('#imBg'); if (bg) bg.style.backgroundImage = '';
      // 失败的 URL 从映射里清掉：下次 updateCover 会重新解析（meta 可能给出新直链），
      // 但 badCovers 保证同一坏 URL 不会立刻再显示。
      if (S.current) {
        var ck = (S.current.s || 'tencent') + ':' + S.current.id;
        if (S.coverUrls[ck] === u) delete S.coverUrls[ck];
      }
    }
  }

  function setCoverImage(u) {
    u = thumbUrl(u);   // B站图床偶发返回 http://，混合内容会被浏览器拦成 403
    var small = $('#pCoverImg'), ph = $('#pCover .cover-ph');
    var big = $('#imCoverImg'), bph = $('#imCoverPh');
    var ck = S.current ? ((S.current.s || 'tencent') + ':' + S.current.id) : '';
    // 同一 URL 已知失败：直接占位，不再塞给 img（否则又是一张破图）
    if (u && ck && S.badCovers[ck] === u) u = '';
    if (u) {
      // onerror 每次都绑定：之前只在 src 变化时绑定，同一 URL 二次显示时
      // onerror 丢失 → 加载失败就成了破图。
      small.onerror = function () { coverFailed(this); };
      big.onerror = function () { coverFailed(this); };
      small.style.display = ''; big.style.display = '';
      if (small.getAttribute('src') !== u) { small.src = u; big.src = u; }
      var bg = $('#imBg'); if (bg) bg.style.backgroundImage = 'url("' + String(u).replace(/"/g, '%22') + '")';
      small.hidden = false; ph.hidden = true; big.hidden = false; bph.hidden = true;
    } else {
      small.hidden = true; ph.hidden = false;
      big.hidden = true; bph.hidden = false;
      var bg2 = $('#imBg'); if (bg2) bg2.style.backgroundImage = '';
    }
  }

  function setStatus(text) {
    if (!S.current) return;
    var v = (S.current.a || '未知歌手') + ' · ' + text;
    var a = $('#pArtist'), b = $('#imArtist');
    if (a) a.textContent = v;
    if (b) b.textContent = v;
  }

  function updatePlayerMeta() {
    var t = S.current;
    if (!t) return;
    var artist = t.a || '未知歌手';
    var srcName = isBiliSource(t) ? 'B站完整版' : (SRC_LABEL[t.s || 'tencent'] || '在线');
    var state = (isCached(t) ? '已缓存 · ' : '') + srcName;
    $('#pTitle').textContent = t.n;
    $('#pArtist').textContent = artist + ' · ' + state;
    $('#imTitle').textContent = t.n;
    $('#imArtist').textContent = artist + ' · ' + state;
    $('#pFav').classList.toggle('on', isFav(t));
    $('#imFav').classList.toggle('on', isFav(t));
    $('#btnCache').classList.toggle('on', isCached(t));
    $('#imCache').classList.toggle('on', isCached(t));
    updateCover();
    MediaCtl.push(true);
  }

  function updateCover() {
    var t = S.current;
    if (!t) return;
    var u = coverUrl(t);
    setCoverImage(u);
    // 封面一显示就后台缓存到 IndexedDB：弱网/离线下次秒开，不依赖 SW 是否留存
    var ck = (t.s || 'tencent') + ':' + t.id;
    if (u && S.online && !/^blob:/.test(S.coverUrls[ck] || '')) cacheCover(t);
    // 拿到元数据后再刷新封面
    if (!u && S.online) meta(t).then(function () {
      if (S.current === t) {
        var u2 = coverUrl(t);
        if (u2) { setCoverImage(u2); cacheCover(t); }
      }
    }).catch(function () {});
  }

  function syncShuffle() {
    each(['#btnShuffle', '#imShuffle'], function (b) { b.classList.toggle('on', S.shuffle); });
  }
  function syncRepeat() {
    var href = S.repeat === 'one' ? '#i-one' : '#i-repeat';
    var title = S.repeat === 'one' ? '单曲循环' : S.repeat === 'none' ? '不循环' : '列表循环';
    each(['#btnRepeat', '#imRepeat'], function (b) {
      b.querySelector('use').setAttribute('href', href);
      b.classList.toggle('on', S.repeat !== 'all');
      b.title = title;
    });
  }
  function syncVolumeUI() {
    var v = audio.volume || 0;
    each(['#volume', '#imVolume'], function (el) { el.value = Math.round(v * 100); setFill(el, v * 100); });
    each(['#btnMute', '#imMute'], function (b) { b.querySelector('use').setAttribute('href', v === 0 ? '#i-mute' : '#i-volume'); });
  }

  function togglePlay() {
    if (!S.current) { toast('先选一首歌'); return; }
    if (audio.paused) audio.play().catch(function () { toast('播放失败，请重试'); });
    else audio.pause();
  }

  function nextIndex(step) {
    if (!S.queue.length) return -1;
    if (S.shuffle) {
      if (S.queue.length === 1) return 0;
      var i;
      do { i = Math.floor(Math.random() * S.queue.length); } while (i === S.index);
      return i;
    }
    var n = S.index + step;
    if (n < 0) n = S.queue.length - 1;
    if (n >= S.queue.length) n = 0;
    return n;
  }

  function nextTrack() {
    var i = nextIndex(1);
    if (i >= 0) play(S.queue[i]);
  }
  function prevTrack() {
    if (audio.currentTime > 4) { audio.currentTime = 0; return; }
    var i = nextIndex(-1);
    if (i >= 0) play(S.queue[i]);
  }

  /* ---------------- 系统媒体控制（下拉状态栏 / 通知栏） ----------------
     网页端：Media Session API，Chrome Android 会生成系统媒体通知；
     APK 端：Capacitor WebView 不会产生系统媒体通知，走原生 MediaSession 插件。
     两端共用同一套状态推送与按钮回调，避免只在某一端可用。 */
  var MediaCtl = (function () {
    var cap = window.Capacitor;
    var native = !!(cap && typeof cap.isNativePlatform === 'function' &&
      cap.isNativePlatform() && cap.Plugins && cap.Plugins.MediaSession);
    var lastMeta = '';
    var lastPush = 0;
    var lastPlaying = null;

    function absUrl(u) {
      if (!u) return '';
      if (/^https?:\/\//i.test(u)) return u;
      if (/^blob:/i.test(u)) return ''; // blob URL 原生端和 MediaMetadata 都读不到
      return location.origin + u;
    }
    function artwork() {
      if (!S.current) return '';
      var t = S.current;
      var u = coverUrl(t);
      // 封面落库后 coverUrl 可能变成 blob:，原生端与 MediaMetadata 都读不到；
      // 退回曲库直链（Meting 会 302 到官方图），别走已确认失效的 /api/pic。
      if (!u || /^blob:/i.test(u)) {
        var ck = (t.s || 'tencent') + ':' + t.id;
        u = t.pic || (S.metaCache[ck] && S.metaCache[ck].pic) || '';
        if (u && /injahow|meting/i.test(String(u))) u = String(u).replace(/^http:\/\//, 'https://');
      }
      if (!u) u = coverApi(t);
      return absUrl(u);
    }
    function push(force) {
      if (!S.current) {
        if (native) { try { cap.Plugins.MediaSession.clear(); } catch (e) {} }
        return;
      }
      var now = Date.now();
      var playingNow = !!S.playing;
      // 播放/暂停状态变化必须立即推送：此前 progress 的 3 秒节流会把 pause 吞掉，
      // 状态栏于是长期显示"正在播放"，按钮图标也和实际状态相反。
      if (!force && now - lastPush < 3000 && playingNow === lastPlaying) return;
      lastPush = now;
      lastPlaying = playingNow;
      var info = {
        title: S.current.n || '轻音',
        artist: S.current.a || '未知歌手',
        album: S.current.al || '',
        artwork: artwork(),
        playing: !!S.playing,
        position: audio.currentTime || 0,
        duration: audio.duration || 0
      };
      if (native) {
        try { cap.Plugins.MediaSession.update(info).catch(function () {}); } catch (e) {}
        return;
      }
      if (!('mediaSession' in navigator)) return;
      try {
        var key = info.title + '|' + info.artist + '|' + info.album + '|' + info.artwork;
        if (key !== lastMeta && window.MediaMetadata) {
          navigator.mediaSession.metadata = new MediaMetadata({
            title: info.title, artist: info.artist, album: info.album,
            artwork: info.artwork ? [{ src: info.artwork, sizes: '512x512', type: 'image/jpeg' }] : []
          });
          lastMeta = key;
        }
        navigator.mediaSession.playbackState = info.playing ? 'playing' : 'paused';
        if (info.playing && info.duration > info.position) {
          navigator.mediaSession.setPositionState({
            duration: info.duration, playbackRate: 1,
            position: Math.min(info.position, info.duration - 0.1)
          });
        }
      } catch (e) {}
    }
    function handle(action, value) {
      try {
        if (action === 'play' || action === 'toggle') { if (audio.paused) togglePlay(); }
        else if (action === 'pause') { if (!audio.paused) audio.pause(); }
        else if (action === 'next') nextTrack();
        else if (action === 'prev') prevTrack();
        else if (action === 'seekto' || action === 'seek') {
          var t = Number(value);
          if (isFinite(t) && audio.duration) {
            audio.currentTime = Math.max(0, Math.min(t, audio.duration - 0.2));
          }
        } else if (action === 'notify-error') {
          if (!handle._warned) {
            handle._warned = true;
            toast('通知权限未开启 · 发现页「状态栏播放控制」可一键设置');
          }
        }
      } catch (e) {}
    }
    function diagnose() {
      if (native) {
        try { return cap.Plugins.MediaSession.diagnose().catch(function () { return null; }); }
        catch (e) { return Promise.resolve(null); }
      }
      if ('mediaSession' in navigator) {
        return Promise.resolve({ web: true, notifications: true, batteryIgnored: true,
          brandName: '浏览器', supported: true });
      }
      return Promise.resolve({ web: true, notifications: false, batteryIgnored: true,
        brandName: '当前浏览器', supported: false });
    }
    function openSettings(kind) {
      if (!native) return Promise.resolve();
      var name = kind === 'notify' ? 'openNotificationSettings'
        : kind === 'battery' ? 'openBatterySettings' : 'openAutostartSettings';
      try { return cap.Plugins.MediaSession[name]().catch(function () {}); }
      catch (e) { return Promise.resolve(); }
    }
    function bind() {
      if (native) {
        try { cap.Plugins.MediaSession.addListener('action', function (e) { handle(e && e.action, e && e.value); }); } catch (e) {}
        try { cap.Plugins.MediaSession.enable(); } catch (e) {}
      } else if ('mediaSession' in navigator) {
        var set = function (a, fn) { try { navigator.mediaSession.setActionHandler(a, fn); } catch (e) {} };
        set('play', function () { handle('play'); });
        set('pause', function () { handle('pause'); });
        set('previoustrack', function () { handle('prev'); });
        set('nexttrack', function () { handle('next'); });
        set('seekto', function (e) { handle('seekto', e && e.seekTime); });
        set('seekbackward', function () { seekBy(-10); });
        set('seekforward', function () { seekBy(10); });
      }
    }
    return { bind: bind, push: push, handle: handle, isNative: native,
      diagnose: diagnose, openSettings: openSettings };
  })();
  window.QYMediaCtl = MediaCtl; // 供自动化探针验证状态推送

  /* 键盘快捷键的微小辅助：相对跳转 / 相对音量 */
  function seekBy(sec) {
    if (!audio.duration || !audio.src) return;
    audio.currentTime = Math.max(0, Math.min(audio.duration - 0.2, (audio.currentTime || 0) + sec));
    syncProgress();
  }
  function volumeBy(delta) {
    audio.volume = Math.max(0, Math.min(1, (audio.volume || 0) + delta));
    syncVolumeUI();
    save('qy.volume', audio.volume);
  }
  function toggleMuteFromKey() {
    audio.volume = audio.volume ? 0 : (Number($('#volume').value) / 100 || 0.8);
    syncVolumeUI();
    save('qy.volume', audio.volume);
  }

  /* 记录本地听歌足迹：累计播放次数 + 按天分布，供音乐画像使用 */
  function recordPlay() {
    var st = S.playStats;
    st.total = (st.total || 0) + 1;
    if (!st.days || typeof st.days !== 'object') st.days = {};
    var day = new Date().toISOString().slice(0, 10);
    st.days[day] = (st.days[day] || 0) + 1;
    save('qy.playstats', st);
  }

  audio.addEventListener('play', function () { S.playing = true; syncPlayState(); });
  audio.addEventListener('pause', function () { S.playing = false; syncPlayState(); });
  audio.addEventListener('loadedmetadata', function () {
    syncProgress();
    // 音频时长就位后重算歌词对齐（歌词可能先于音频加载完成）
    if (S.lyrics.length) { calcLyricScale(); S.lyricIdx = -1; updateLyric(); }
  });
  audio.addEventListener('timeupdate', function () {
    // 播放已在推进，若状态文字还停留在"加载中/缓存中"则恢复，避免卡住
    if (S.current && !Object.keys(S.cachingKeys).length && /加载中|音源失效|缓存 \d+%/.test($('#pArtist').textContent)) updatePlayerMeta();
    syncProgress();
    updateLyric();
    MediaCtl.push(); // 节流推送播放进度到系统媒体控制中心
  });
  audio.addEventListener('ended', function () {
    if (S.repeat === 'one') { audio.currentTime = 0; audio.play().catch(function () {}); return; }
    if (S.repeat === 'none' && S.index === S.queue.length - 1) { S.playing = false; return; }
    nextTrack();
  });
  audio.addEventListener('error', function () {
    if (!audio.src) return;
    var src = audio.src;
    // 熔断：同一地址连续失败超过阈值就停止，避免带时效签名的 B站 URL 失效后
    // error→meta→biliMeta→新B站URL→再error 的死循环。弱网给更多重试次数+退避，
    // 但真断网（offline 事件，S.online=false）仍立即停，避免无谓重试。
    if (S.srcFailKey === src) S.srcFailCount++;
    else { S.srcFailKey = src; S.srcFailCount = 1; }
    var maxTry = S.weakNet ? 4 : 2;
    if (S.srcFailCount > maxTry || !S.online) {
      S.playing = false; syncPlayState();
      setStatus(S.online ? '音源暂不可用，稍后重试' : '离线 · 该歌曲未缓存');
      return;
    }
    setStatus('网络/音源重试 ' + S.srcFailCount + '/' + maxTry + '…');
    if (!S.current) return;
    var t = S.current;
    setTimeout(function () {
      if (S.current !== t || audio.src !== src) return;
      // B站源失败：只重新解析 B站（拿新签名地址），绝不走 meta（会 fallback 回 B站形成循环）
      var task = S.biliPlaying
        ? Source.biliMeta(t).then(function (m) { return { url: m.url }; })
        : meta(t, true);
      task.then(function (m) {
        if (S.current !== t) return;
        audio.src = m.url;
        audio.play().catch(function () { setStatus('音源暂不可用，稍后重试'); });
      }).catch(function () { setStatus('音源暂不可用，稍后重试'); });
    }, S.weakNet ? 1200 * S.srcFailCount : 700);  // 弱网指数退避，给网络恢复时间
  });

  /* 播放优先的"边听边缓存"（v27.12.0）。
     v27.10.0 起自动缓存一播放就用 /api/stream 单连接拉完整首歌；弱网实测
     26 秒只播了 11 秒（关闭自动缓存时 17 秒）——常驻下载把 audio 的 Range
     请求饿死了。现在：缓冲余量 ≥15s 才启动缓存；播放 waiting 立即中止缓存，
     但保留 IndexedDB 已落库分段；恢复播放后从断点续传。既保留边听边存，
     又不让缓存牺牲播放流畅度。 */
  function bufferedAhead() {
    try {
      if (!audio.buffered || !audio.buffered.length) return 0;
      return Math.max(0, audio.buffered.end(audio.buffered.length - 1) - (audio.currentTime || 0));
    } catch (e) { return 0; }
  }
  function pauseAutoCache() {
    clearTimeout(audio._cacheTimer);
    var tasks = S.cacheTasks || {};
    Object.keys(tasks).forEach(function (k) {
      var task = tasks[k];
      if (!task || !task.auto || task.done || task.userCancelled) return;
      if (task.ctrl) { try { task.ctrl.cancel(); } catch (e) {} }
    });
  }
  function scheduleAutoCache() {
    if (!S.autoCache || !S.current || !S.online || audio.paused) return;
    var t = S.current;
    clearTimeout(audio._cacheTimer);
    var tries = 0;
    function tryStart() {
      if (S.current !== t || !S.autoCache || !S.online || audio.paused || isCached(t)) return;
      if (bufferedAhead() < 15) {
        // 始终缓冲不足就放弃本轮自动缓存：弱网下先保证"能听"
        if (++tries > 13) return;
        audio._cacheTimer = setTimeout(tryStart, 1500);
        return;
      }
      cacheTrack(t, true, true);
    }
    audio._cacheTimer = setTimeout(tryStart, 600);
  }
  audio.addEventListener('waiting', function () {
    pauseAutoCache();
    if (S.current && !Object.keys(S.cachingKeys).length) setStatus('缓冲中…');
  });
  audio.addEventListener('playing', function () {
    if (S.current) { updatePlayerMeta(); recordPlay(); }
    scheduleAutoCache();
  });

  /* ---------------- 歌词 ---------------- */
  function setLyricHTML(html) {
    each(['#lyricBody', '#imLyricBody'], function (el) { el.innerHTML = html; });
  }
  function parseLRC(text) {
    var out = [];
    String(text || '').split(/\r?\n/).forEach(function (line) {
      // 一行可能有多个时间戳：[00:13.47][01:13.47]歌词 → 每个时间戳都生成一条
      var stamps = [];
      var re = /\[(\d{1,3}):(\d{2}(?:\.\d+)?)\]/g, m;
      while ((m = re.exec(line)) !== null) stamps.push(Number(m[1]) * 60 + Number(m[2]));
      if (!stamps.length) return;
      var content = line.replace(re, '').trim();
      if (!content) return;
      stamps.forEach(function (t) { out.push({ t: t, text: content }); });
    });
    return out.sort(function (a, b) { return a.t - b.t; });
  }

  /* 歌词双通道：同源官方接口优先，失败再退第三方 Meting。
     同源端点由 EdgeOne Pages Function 实现，不受 Meting 每日限额影响。 */
  function fetchLyricText(track, primary) {
    function tryUrl(url) {
      if (!url) return Promise.resolve('');
      return Source.lyric(url).then(function (t) { return (t && t.indexOf('[') > -1) ? t : ''; });
    }
    return tryUrl(primary).then(function (t) {
      if (t) return t;
      var fb = Source.lyricFallbackUrl(track);
      return (fb && fb !== primary) ? tryUrl(fb) : '';
    });
  }

  /* 歌词来源标注：同源=音频来源与歌词来源一致；B站音源无字幕时用原曲歌词，明确告知 */
  function syncLyricSource() {
    var sub = '';
    var isBili = S.biliPlaying || (S.current && S.current.s === 'bilibili');
    if (S.lyricFrom === 'bilibili') sub = 'B站字幕 · 同源';
    else if (isBili) sub = '原曲歌词（B站音源无字幕）';
    else if (S.current && S.current.s === 'kuwo') sub = '酷我歌词 · 同源';
    else sub = (S.current && S.current.a) || '';
    var el = $('#lyricSub'); if (el) el.textContent = sub;
  }

  function loadLyric(track) {
    var key = (track.s || 'tencent') + ':' + track.id;
    $('#lyricTitle').textContent = track.n;
    S.lyricFrom = '';
    syncLyricSource();
    S.lyrics = []; S.lyricIdx = -1;
    setLyricHTML('<p class="lyric-empty">歌词加载中…</p>');

    CacheDB.get('lyrics', key).then(function (row) {
      if (row && row.text) { applyLyric(row.text); return true; }
      return false;
    }).then(function (hit) {
      // 歌词请求不因"离线模式"跳过：Worker 网关在国内直连可能被重置导致误判离线，
      // 但歌词走的是同源接口，依然可取。真断网时 fetch 会快速失败并显示"暂无歌词"。
      if (hit) return;
      return fetchLyricText(track, track.lrc || Source.lyricUrl(track)).then(function (t) {
        if (!t) throw new Error('歌词为空');
        return t;
      });
    }).then(function (text) {
      if (!text) return;
      CacheDB.put('lyrics', { id: key, text: text, at: Date.now() });
      if (S.current === track) applyLyric(text);
    }).catch(function () {
      if (S.current === track) setLyricHTML('<p class="lyric-empty">暂无歌词</p>');
    });
  }

  /* 歌词对齐：同源歌词（同一 id 的官方 LRC）时间轴与音频本来就对齐。
     之前用 scale=音频时长/歌词末行 做线性拉伸是错的：
       - 完整曲带尾奏/制作名单 → 歌词末行 << 音频时长 → 歌词被整体拉慢，越到后面越飘；
       - 30/45s 试听是"从头截取前 N 秒"，不是把整首压缩到 N 秒 → 拉伸会把整首歌词
         塞进前 N 秒，全面错位。
     两者都是"从头开始、同一速度"，只有整体偏移需要修正。因此 scale 恒为 1，
     对齐只靠 offset（用户手动 ±2s 校准，按歌曲持久化）。若某首确实有系统性快慢，
     校准按钮即可解决，且不会像线性拉伸那样越往后越离谱。 */
  function lyricKey() {
    return S.current ? (S.current.s || 'tencent') + ':' + S.current.id : '';
  }
  function loadLyricOffset() {
    var k = lyricKey();
    S.lyricOffset = k ? (load('qy.lyricoff.' + k, 0) || 0) : 0;
  }
  function calcLyricScale() { S.lyricScale = 1; }
  function mappedT(l) { return l.t * S.lyricScale + S.lyricOffset; }

  function applyLyric(text) {
    S.lyrics = parseLRC(text);
    if (!S.lyrics.length) { setLyricHTML('<p class="lyric-empty">暂无歌词</p>'); return; }
    loadLyricOffset();
    calcLyricScale();
    setLyricHTML(S.lyrics.map(function (l, i) {
      return '<p data-i="' + i + '">' + esc(l.text) + '</p>';
    }).join(''));
    S.lyricIdx = -1;
    updateLyric();
    syncCalibUI();
  }

  /* 把当前行滚到容器垂直中心。用 getBoundingClientRect 差值而非 offsetTop：
     offsetTop 相对 offsetParent（侧边=lyric-panel、沉浸=im-stage），两个容器结构不同，
     直接拿来设 scrollTop 会整整偏移一个头部高度（实测偏上 80~97px）。
     用两元素视口坐标差，与 offsetParent / padding 无关，两个容器都准。 */
  function centerLyric(box, active) {
    if (!active || !box.clientHeight) return;
    var br = box.getBoundingClientRect();
    var ar = active.getBoundingClientRect();
    var delta = (ar.top + ar.height / 2) - (br.top + br.height / 2);
    box.scrollTop = Math.max(0, box.scrollTop + delta);
  }
  function updateLyric(force) {
    if (!S.lyrics.length) return;
    if (!$('#lyricPanel').classList.contains('open') && !S.immersiveOpen) return;
    var t = audio.currentTime, idx = -1;
    for (var i = 0; i < S.lyrics.length; i++) {
      if (mappedT(S.lyrics[i]) <= t + 0.15) idx = i; else break;
    }
    // 两个容器共用 S.lyricIdx：从沉浸切到侧边（或反之）时 idx 没变，
    // 若不强制刷新，新打开的容器不会滚动到当前行 → 需 force 重滚。
    if (idx === S.lyricIdx && !force) return;
    S.lyricIdx = idx;
    each(['#lyricBody', '#imLyricBody'], function (box) {
      var ps = box.querySelectorAll('p');
      for (var i = 0; i < ps.length; i++) ps[i].classList.toggle('active', i === idx);
      centerLyric(box, ps[idx]);
    });
  }
  /* 面板打开/切歌后重新居中：动画期间容器高度/位置在变，延迟到动画结束后校准 */
  function recenterLyric() {
    requestAnimationFrame(function () {
      each(['#lyricBody', '#imLyricBody'], function (box) {
        if (box.clientHeight) centerLyric(box, box.querySelector('p.active'));
      });
    });
    setTimeout(function () {
      each(['#lyricBody', '#imLyricBody'], function (box) {
        if (box.clientHeight) centerLyric(box, box.querySelector('p.active'));
      });
    }, 360);
  }

  /* 创意功能：点歌词跳到那一句，零依赖、零网络请求（反向映射回音频时间轴） */
  function bindLyricJump(sel) {
    $(sel).addEventListener('click', function (e) {
      var p = e.target.closest && e.target.closest('p[data-i]');
      if (!p || !S.current || !audio.duration) return;
      var l = S.lyrics[Number(p.getAttribute('data-i'))];
      if (!l) return;
      audio.currentTime = Math.min(Math.max(0, mappedT(l) + 0.02), Math.max(0, audio.duration - 0.2));
      if (audio.paused) audio.play().catch(function () {});
      updateLyric();
    });
  }

  /* 歌词时间轴手动校准：offset 按歌曲持久化，±2s 步进，实时重渲染 */
  function adjustLyricOffset(delta) {
    if (!S.current) { toast('请先播放一首歌'); return; }
    S.lyricOffset = Math.max(-120, Math.min(120, S.lyricOffset + delta));
    save('qy.lyricoff.' + lyricKey(), S.lyricOffset);
    S.lyricIdx = -1;
    updateLyric();
    syncCalibUI();
    toast('歌词校准 ' + (S.lyricOffset > 0 ? '+' : '') + S.lyricOffset.toFixed(0) + 's');
  }
  function resetLyricAlign() {
    if (!S.current) return;
    var k = lyricKey();
    try { localStorage.removeItem('qy.lyricoff.' + k); } catch (e) {}
    S.lyricOffset = 0;
    calcLyricScale();
    S.lyricIdx = -1;
    updateLyric();
    syncCalibUI();
    toast('歌词校准已重置');
  }
  function syncCalibUI() {
    var txt = (S.lyricOffset > 0 ? '+' : '') + S.lyricOffset.toFixed(0) + 's';
    each(['#lyricOffsetVal', '#imLyricOffsetVal'], function (el) { el.textContent = txt; });
  }

  /* ---------------- 收藏 / 最近 / 缓存 ---------------- */
  function sameTrack(a, b) { return a && b && a.id === b.id && (a.s || 'tencent') === (b.s || 'tencent'); }
  function isFav(t) { return S.favorites.some(function (x) { return sameTrack(x, t); }); }
  function toggleFav(t) {
    var i = S.favorites.findIndex(function (x) { return sameTrack(x, t); });
    if (i > -1) { S.favorites.splice(i, 1); toast('已取消收藏'); }
    else { S.favorites.unshift({ id: t.id, n: t.n, a: t.a, al: t.al, d: t.d, s: t.s || 'tencent', pic: coverUrl(t) }); toast('已收藏'); }
    save('qy.favorites', S.favorites);
    updateCounts(); renderView(); updatePlayerMeta();
  }
  function addRecent(t) {
    S.recent = [t].concat(S.recent.filter(function (x) { return !sameTrack(x, t); })).slice(0, 100);
    save('qy.recent', S.recent);
  }
  /* 缓存标识：B站完整版与网易云试听版必须分开存，否则
     ① 试听版已缓存会误判"已缓存"，没法再存完整版；
     ② 缓存流程走 meta() 拿到 30/45s 试听直链，存的还是试听版。
     biliKey 一旦命中，播放时也优先用它，避免下次又回到试听。 */
  function cacheKey(t, bili) {
    var base = (t.s || 'tencent') + ':' + t.id;
    // 搜索结果里的 B站曲目本身就是完整版，基础键即是完整版键，不再叠加 :bili。
    if (t.s === 'bilibili') return base;
    return bili ? base + ':bili' : base;
  }
  function isBiliSource(t) {
    return !!(t && (t.s === 'bilibili' || (S.biliPlaying && S.current === t && S.biliPlaying.bvid)));
  }
  /* 缓存/下载的音频 URL 统一走同源代理（逻辑在 source.js，可单测） */
  function proxyAudioUrl(u) { return Source.proxyAudioUrl(u); }
  /* 每首歌的段 key（带音质维度），缓存下载与进度恢复共用，避免两处拼出不同 key */
  function segKeyFor(t, bili) { return cacheKey(t, bili) + '#' + S.quality; }
  function activeCacheKey(t) {
    return cacheKey(t, !!(S.biliPlaying && S.current === t && S.biliPlaying.bvid));
  }
  function isCached(t) {
    var key = activeCacheKey(t);
    return S.cacheRows.some(function (r) { return r.id === key; });
  }
  function refreshCache() {
    return CacheDB.all('tracks').then(function (rows) {
      S.cacheRows = rows.sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
      return rows;
    }).catch(function () { S.cacheRows = []; });
  }
  function updateCounts() {
    $('#favCount').textContent = S.favorites.length;
    $('#cacheCount').textContent = S.cacheRows.length;
  }
  /* 只改当前行的角标和按钮，不重建整页 DOM（搜索 50 行时重建会明显顿一下） */
  function markCachedInList(t) {
    $$('.track-row').forEach(function (row) {
      if (row.dataset.id !== String(t.id)) return;
      var name = row.querySelector('.t-name');
      if (name && !name.querySelector('.t-badge')) {
        var badge = document.createElement('span');
        badge.className = 't-badge';
        badge.textContent = '已缓存';
        name.appendChild(badge);
      }
      var btn = row.querySelector('[data-act="cache"]');
      if (btn) {
        btn.classList.add('on');
        var use = btn.querySelector('use');
        if (use) use.setAttribute('href', '#i-cached');
      }
    });
  }

  /* 缓存进度：直接显示在缓存按钮上（环形 + 百分比），pct=null 表示清除状态。
     v27.9.3：进度必须绑到"被缓存的那首歌 t"，不能用 S.current 定位——
     缓存期间切歌后 S.current 已变，旧实现会把 A 的进度画到 B 的行按钮上，
     且播放器按钮按钮显示的也是 B。现在：只有 t 就是当前播放歌时才更新播放器/
     沉浸按钮；列表行按钮严格按 t 的 source+id 定位，互不串台。 */
  function setCacheProgress(pct, t) {
    var nodes = [];
    // 播放器/沉浸按钮：只在被缓存歌就是当前播放歌时更新
    if (t && S.current && sameTrack(t, S.current)) {
      nodes.push($('#btnCache'), $('#imCache'));
    }
    // 列表行按钮：严格按被缓存歌定位（切歌不影响）
    if (t) {
      var src = t.s || 'tencent';
      var row = $('.track-row[data-source="' + src + '"][data-id="' + String(t.id).replace(/"/g, '\\"') + '"]');
      if (row) nodes.push(row.querySelector('[data-act="cache"]'));
    }
    // 没有指定 t（兼容旧调用）：仍更新播放器按钮
    if (!t) nodes.push($('#btnCache'), $('#imCache'));
    nodes.forEach(function (btn) {
      if (!btn) return;
      var label = btn.querySelector('.cache-pct');
      if (pct == null) {
        btn.classList.remove('caching');
        btn.style.removeProperty('--pct');
        if (label) label.textContent = '';
      } else {
        btn.classList.add('caching');
        btn.style.setProperty('--pct', pct);
        if (label) label.textContent = pct + '%';
      }
    });
  }

  /* 缓存进度显示：优先用 IndexedDB 里已落库的字节算（唯一真相源）。
     这样即使切歌触发 renderView 重建了 DOM、或刷新页面，进度都能从磁盘恢复，
     不会因内存态丢失而"清零"。仅在确实无段时回退到内存百分比。 */
  function showCacheProgress(t, pctFromDb) {
    var pct = pctFromDb;
    if (pct == null) {
      var key = activeCacheKey(t);
      var mem = S.cachingPcts && S.cachingPcts[key];
      pct = mem || 0;
    }
    setCacheProgress(pct, t);
    // 状态栏只在被缓存歌就是当前播放歌时更新，避免覆盖切歌后的歌手信息
    if (sameTrack(t, S.current) && pct > 0) setStatus('缓存 ' + pct + '%');
  }

  /* 缓存按钮 toggle：未缓存→开始；缓存中→取消(中止下载+清段+清状态)；已缓存→删除。
     同一入口同时服务列表行、播放器、沉浸页按钮，行为始终一致。 */
  function toggleCache(t, silent) {
    var bili = isBiliSource(t);
    var key = cacheKey(t, bili);
    var segKey = segKeyFor(t, bili);
    var task = (S.cacheTasks || {})[key];
    // 1) 正在缓存：点一下取消。真中止 fetch，避免继续下载/写段；已下载部分清空。
    if (S.cachingKeys[key] && task && !task.done) {
      task.userCancelled = true;
      if (task.ctrl) { try { task.ctrl.cancel(); } catch (e) {} }
      delete S.cachingKeys[key];
      delete S.cacheTasks[key];
      delete S.cachingPcts[key];
      setCacheProgress(null, t);
      CacheDB.delChunks(segKey).catch(function () {});
      updatePlayerMeta();
      if (!silent) toast('已取消缓存：' + t.n);
      return Promise.resolve();
    }
    // 2) 已缓存：点一下删除（含音频/歌词/分段）
    if (S.cacheRows.some(function (r) { return r.id === key; })) {
      CacheDB.del('tracks', key)
        .then(function () { return CacheDB.del('lyrics', key).catch(function () {}); })
        .then(function () { return CacheDB.delChunks(segKey); })
        .then(function () { return refreshCache(); })
        .then(function () {
          renderView(); updateCounts(); updatePlayerMeta();
          if (!silent) toast('已取消缓存：' + t.n);
        }).catch(function () { toast('取消缓存失败，请重试'); });
      return Promise.resolve();
    }
    // 3) 未缓存：开始缓存
    return cacheTrack(t, silent);
  }

  function cacheTrack(t, silent, auto) {
    var bili = isBiliSource(t);
    var key = cacheKey(t, bili);
    var segKey = segKeyFor(t, bili);
    // 同一首歌同时只允许一个任务：重复点击直接忽略（并发不同歌互不干扰）
    if (S.cachingKeys[key]) return Promise.resolve();
    if (S.cacheRows.some(function (r) { return r.id === key; })) {
      if (!silent) toast(bili ? '这首完整版已经缓存过了' : '这首已经缓存过了');
      return Promise.resolve();
    }
    if (!S.online) { toast('离线状态无法缓存新歌曲'); return Promise.resolve(); }
    if (!silent) toast('开始缓存：' + t.n + (bili ? '（B站完整版）' : ''));
    S.cachingKeys[key] = true;
    S.cachingPcts = S.cachingPcts || {};
    S.cachingPcts[key] = 0;
    S.cacheTasks = S.cacheTasks || {};
    // 取消令牌：外部 cancel 时真中止 fetch（老 WebView 无 AbortController 时只标记）
    var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    // 任务句柄完全独立于 S.current：切歌不影响它，它也不碰别的歌的 UI
    var task = S.cacheTasks[key] = { key: key, t: t, segKey: segKey, bili: bili, silent: silent,
      auto: !!auto, putFail: 0, done: false, startedAt: Date.now(),
      ctrl: controller ? { cancel: function () { try { controller.abort(); } catch (e) {} } } : null };
    // 缓存的是当前播放歌时，播放器按钮点亮；否则只动列表行按钮，不碰播放器
    if (sameTrack(t, S.current)) {
      var btn = $('#btnCache');
      if (btn) btn.classList.add('on');
    }
    // 歌词/封面独立缓存：失败不影响音频
    var lrcUrl = t.lrc || Source.lyricUrl(t);
    var lyricP = lrcUrl
      ? fetchLyricText(t, lrcUrl).then(function (text) {
          if (text) return CacheDB.put('lyrics', { id: key, text: text, at: Date.now() });
        }).catch(function () {})
      : Promise.resolve();
    var coverP = cacheCover(t);

    // B站完整版必须走 B站音源（新鲜直链），绝不能走 meta() 的试听直链
    var sourceP = bili
      ? Source.biliMeta(t).then(function (m) { return { url: m.url, pic: m.pic, from: 'bilibili', bvid: m.bvid }; })
      : meta(t);

    return sourceP.then(function (m) {
      // 播放卡顿可能已在直链解析阶段暂停本任务：不再发起下载，直接静默收尾
      if (controller && controller.signal.aborted) return { failed: 'CANCELLED' };
      // 预期时长随任务保存：写完 tracks 后供播放前校验，识别"缓存了试听片段"的情况
      task.expDur = (m && m.dur) || t.d || 0;
      // 先把已有段及 total 读出来：续传起点 + 进度真相源。探测失败也不清零。
      // 同时取段号（续传起点）与进度快照（真相源）
      return Promise.all([
        CacheDB.getChunksInfo(segKey),
        CacheDB.getChunks(segKey)
      ]).then(function (pair) {
        var info = pair[0], haveRows = pair[1];
        var have = haveRows.map(function (r) { return r.i; });
        var startPct = info.total ? Math.min(99, Math.round(info.bytes / info.total * 100)) : 0;
        S.cachingPcts[key] = startPct;
        showCacheProgress(t, startPct);
        var dlUrl = proxyAudioUrl(m.url);
        task.dlUrl = dlUrl;
        // 单连接流式下载：have 传已落库段号（从断点续），total 传已知总长（探测融入下载响应）
        return Source.downloadSegmented(dlUrl, have, function (i, buf, total) {
          // 每段落库：失败要可见并计数，不再 .catch 静默吞掉
          return CacheDB.putChunks(segKey, [{ i: i, buf: buf }], total).catch(function () {
            task.putFail++;
          });
        }, function (pct) {
          // 进度同时写内存与 DB 真相（DB 由段落库时写入）；显示只按被缓存歌 t 定位
          S.cachingPcts[key] = pct;
          showCacheProgress(t, pct);
        }, { weakNet: S.weakNet, total: info.total, signal: controller ? controller.signal : null }).then(function (res) {
          if (res && res.failed === 'CANCELLED') return { failed: 'CANCELLED' };
          if (res && res.failed === 'INCOMPLETE') return { partial: true };
          // 下载声称完成：从 DB 读回真实段落，校验连续性与完整性后才合成 blob
          return CacheDB.getChunksInfo(segKey).then(function (after) {
            var expected = after.total ? Math.ceil(after.total / SEG_SIZE) : 0;
            if (!after.count || after.bytes < 10000) throw new Error('分段缓存为空');
            // 连续性：maxIdx 之后的段号应恰好覆盖 0..maxIdx（允许最后一段不足）
            if (expected && after.maxIdx + 1 < expected) return { partial: true };
            // 字节数必须达到音频总长：段号齐全但某段落库短了，也会导致合成后只能播片段
            if (after.total && after.bytes < after.total * 0.99) return { partial: true };
            if (task.putFail) return { partial: true };
            return CacheDB.getChunks(segKey);
          });
        });
      });
    }).then(function (res) {
      task.done = true;
      // 中止收尾：用户取消由 toggleCache 清状态/分段；播放卡顿的暂停只清状态、保留断点，
      // 等缓冲充足后 playing 事件会重新调度，从 IndexedDB 已落库段续传。
      if ((controller && controller.signal.aborted) || (res && res.failed === 'CANCELLED')) {
        if (task.auto && !task.userCancelled) {
          delete S.cachingKeys[key];
          delete S.cacheTasks[key];
          delete S.cachingPcts[key];
          setCacheProgress(null, t);
        }
        return;
      }
      if (res && res.partial) {
        delete S.cachingKeys[key];
        setCacheProgress(null, t);
        delete S.cachingPcts[key];
        if (sameTrack(t, S.current)) setStatus('网络不稳，已保留进度 · 点缓存可续传');
        if (!silent) toast('已保留已下载部分，联网稳定后点缓存继续');
        return;
      }
      var rows = res;
      if (!rows || !rows.length) throw new Error('分段缓存为空');
      var blob = new Blob(rows.map(function (r) { return r.buf; }), { type: 'audio/mpeg' });
      if (blob.size < 10000) throw new Error('音频内容异常');
      return CacheDB.put('tracks', {
        id: key,
        meta: { id: t.id, n: t.n, a: t.a, al: t.al, d: t.d, s: t.s || 'tencent', from: bili ? 'bilibili' : 'netease' },
        blob: blob, at: Date.now(), q: S.quality, from: bili ? 'bilibili' : 'netease',
        // 完整性校验元数据：播前核对字节数与时长，识别截断/损坏缓存
        size: blob.size, dur: task.expDur || t.d || 0
      }).then(function () { return blob; });
    }).then(function (blob) {
      if (!blob) return;  // partial 分支已 return，不走到这
      return Promise.all([lyricP, coverP, CacheDB.delChunks(segKey)]).catch(function () {});
    }).then(function (blob) {
      if (!blob) return;
      delete S.cachingKeys[key];
      delete S.cacheTasks[key];
      delete S.cachingPcts[key];
      setCacheProgress(100, t);
      updateCounts();
      markCachedInList(t);
      updatePlayerMeta();  // 基于 S.current 渲染，切歌后仍是当前歌的正确信息
      setTimeout(function () { setCacheProgress(null, t); }, 600);
      if (!silent) toast('已缓存：' + t.n);
      setTimeout(function () {
        CacheDB.trim().then(function () { return refreshCache(); }).then(function () {
          updateCounts();
          if (S.view === 'offline') renderView();
        }).catch(function () {});
      }, 0);
    }).catch(function (e) {
      task.done = true;
      delete S.cachingKeys[key];
      setCacheProgress(null, t);
      delete S.cachingPcts[key];
      updatePlayerMeta();
      // 中止：用户取消已由 toggleCache 清理；播放卡顿暂停则清状态保留分段供续传
      if (controller && controller.signal.aborted) {
        if (task.auto && !task.userCancelled) {
          delete S.cachingKeys[key];
          delete S.cacheTasks[key];
          delete S.cachingPcts[key];
          setCacheProgress(null, t);
        }
        return;
      }
      if (!silent) toast('缓存中断：' + friendlyErr(e) + '，已下载部分可续传');
    });
  }

  /* 封面缓存：图片存 IndexedDB covers store，弱网/离线时 coverUrl 直接返回本地 blob URL。
     SW 也有一层缓存，双保险；这里存 DB 是为了 SW 被清理后仍能秒开。 */
  /* 封面持久化：不重复发网络请求（弱网下省流量），优先从 Service Worker 的图片缓存
     复用已加载的 Response 写入 IndexedDB；SW 缓存未命中时才 fetch 一次。
     这样图片缓存有三层：内存 blob URL → IndexedDB → SW HTTP 缓存。 */
  function cacheCover(t) {
    var key = (t.s || 'tencent') + ':' + t.id;
    if (/^blob:/.test(S.coverUrls[key] || '')) return Promise.resolve();
    function persist(b) {
      if (!b || b.size < 100) return;
      // 只缓存真图片：接口偶发返回 HTML/XML 错误页（大小可能 >100B），
      // 存进去就是一张永远显示不出来的破图，还会顶掉正常封面。
      if (b.type && b.type.indexOf('image/') !== 0) return;
      return CacheDB.put('covers', { id: key, blob: b, at: Date.now() }).then(function () {
        if (S.coverUrls[key] && /^blob:/.test(S.coverUrls[key])) URL.revokeObjectURL(S.coverUrls[key]);
        S.coverUrls[key] = URL.createObjectURL(b);
        // 已渲染的图片同步切到 blob，弱网下不再等第二跳网络
        each(['#pCoverImg', '#imCoverImg'], function (img) {
          if (S.current === t) img.src = S.coverUrls[key];
        });
      });
    }
    function grab(u) {
      if (!u || /^blob:/.test(u)) return Promise.resolve();
      // force-cache：优先命中 SW/HTTP 缓存，弱网下不重复穿透到源站
      return Source.fetchRetry(u, { cache: 'force-cache' }, 2)
        .then(function (r) { return r.blob(); }).then(persist).catch(function () {});
    }
    var u = coverUrl(t);
    if (u) return grab(u);
    // 封面地址还没就绪（搜索结果无 pic、详情未返回）：先等一次元数据，
    // 避免"点缓存时封面还没加载 → 直接 return → 以后再也不缓存"。
    return meta(t).then(function (m) {
      var pic = (m && m.pic) || '';
      if (pic && !/injahow|meting/i.test(pic)) {
        S.coverUrls[key] = thumbUrl(pic);
        return grab(S.coverUrls[key]);
      }
    }).catch(function () {});
  }

  /* ---------------- 事件绑定 ---------------- */
  function bindEvents() {
    // 列表封面 img 的加载失败：捕获阶段统一降级（img 本身没有 onerror 属性）
    document.addEventListener('error', function (e) {
      if (e.target && e.target.tagName === 'IMG' && e.target.hasAttribute('data-cover-key')) coverFailed(e.target);
    }, true);
    $$('#sideNav .nav-item,#mobileNav .mnav').forEach(function (b) {
      b.addEventListener('click', function () { setView(b.dataset.view); });
    });
    var timer;
    $('#searchInput').addEventListener('input', function (e) {
      var q = e.target.value.trim();
      $('#searchClear').hidden = !q;
      clearTimeout(timer);
      if (!q) { S.searchSeq++; S.results = []; S.query = ''; renderView(); return; }
      if (S.view !== 'search') setView('search');
      timer = setTimeout(function () { doSearch(q); }, 280);
    });
    $('#searchInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { clearTimeout(timer); doSearch(e.target.value); }
    });
    $('#searchClear').onclick = function () {
      $('#searchInput').value = ''; $('#searchClear').hidden = true;
      S.searchSeq++; S.results = []; S.query = ''; renderView();
    };

    each(['#btnPlay', '#imPlay'], function (b) { b.onclick = togglePlay; });
    each(['#btnNext', '#imNext'], function (b) { b.onclick = nextTrack; });
    each(['#btnPrev', '#imPrev'], function (b) { b.onclick = prevTrack; });

    function toggleShuffle() {
      S.shuffle = !S.shuffle; save('qy.shuffle', S.shuffle);
      syncShuffle();
      toast(S.shuffle ? '随机播放已开启' : '随机播放已关闭');
    }
    each(['#btnShuffle', '#imShuffle'], function (b) { b.onclick = toggleShuffle; });

    function cycleRepeat() {
      S.repeat = S.repeat === 'all' ? 'one' : S.repeat === 'one' ? 'none' : 'all';
      save('qy.repeat', S.repeat);
      syncRepeat();
      toast($('#btnRepeat').title);
    }
    each(['#btnRepeat', '#imRepeat'], function (b) { b.onclick = cycleRepeat; });

    each(['#seek', '#imSeek'], function (el) {
      el.addEventListener('input', function (e) {
        if (!audio.duration) return;
        var pct = Number(e.target.value) / 10;
        each(['#seek', '#imSeek'], function (x) { setFill(x, pct); });
        audio.currentTime = pct / 100 * audio.duration;
      });
    });
    each(['#volume', '#imVolume'], function (el) {
      el.addEventListener('input', function (e) {
        audio.volume = Number(e.target.value) / 100;
        each(['#volume', '#imVolume'], function (x) { setFill(x, audio.volume * 100); });
        save('qy.volume', audio.volume);
        each(['#btnMute', '#imMute'], function (b) {
          b.querySelector('use').setAttribute('href', audio.volume === 0 ? '#i-mute' : '#i-volume');
        });
      });
    });
    function toggleMute() {
      audio.volume = audio.volume ? 0 : (Number($('#volume').value) / 100 || 0.8);
      syncVolumeUI();
      save('qy.volume', audio.volume);
    }
    each(['#btnMute', '#imMute'], function (b) { b.onclick = toggleMute; });

    each(['#pFav', '#imFav'], function (b) {
      b.onclick = function () { if (S.current) toggleFav(S.current); };
    });
    each(['#btnCache', '#imCache'], function (b) {
      b.onclick = function () { if (S.current) toggleCache(S.current); };
    });
    each(['#btnQuality', '#imQuality'], function (b) { b.onclick = cycleQuality; });
    each(['#btnBili', '#imBili'], function (b) { b.onclick = useBiliFull; });
    each(['#btnDownload', '#imDownload'], function (b) { b.onclick = openDownloadDialog; });
    $('#dlClose').onclick = closeDownloadDialog;
    $('#dlCancel').onclick = closeDownloadDialog;
    $('#dlConfirm').onclick = doDownload;
    $('#downloadDialog').addEventListener('click', function (e) {
      if (e.target === e.currentTarget) closeDownloadDialog();
    });

    $('#lyricPoster').onclick = openLyricPoster;
    $('#posterClose').onclick = closePoster;
    $('#posterCancel').onclick = closePoster;
    $('#posterSave').onclick = savePoster;
    $('#posterDialog').addEventListener('click', function (e) {
      if (e.target === e.currentTarget) closePoster();
    });

    $('#imTimer').onclick = cycleSleep;
    $('#imClose').onclick = function () { toggleImmersive(false); };
    $('.im-stage').addEventListener('click', function (e) {
      if (e.target === e.currentTarget) toggleImmersive(false);
    });
    bindLyricJump('#lyricBody');
    bindLyricJump('#imLyricBody');
    each(['#lyricCalMinus', '#imLyricCalMinus'], function (b) { b.onclick = function () { adjustLyricOffset(-2); }; });
    each(['#lyricCalPlus', '#imLyricCalPlus'], function (b) { b.onclick = function () { adjustLyricOffset(2); }; });
    each(['#lyricCalReset', '#imLyricCalReset'], function (b) { b.onclick = resetLyricAlign; });
    syncCalibUI();

    $('#btnLyric').onclick = toggleLyric;
    $('#pCover').onclick = function () { toggleImmersive(true); };
    $('#lyricClose').onclick = toggleLyric;
    document.addEventListener('keydown', function (e) {
      var tag = e.target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (e.code === 'Space') { e.preventDefault(); togglePlay(); return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); seekBy(5); return; }
      if (e.key === 'ArrowLeft') { e.preventDefault(); seekBy(-5); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); volumeBy(0.05); return; }
      if (e.key === 'ArrowDown') { e.preventDefault(); volumeBy(-0.05); return; }
      var k = e.key.toLowerCase();
      if (k === 'l') { toggleLyric(); return; }
      if (k === 'm') { toggleMuteFromKey(); return; }
      if (k === 'f') { if (S.current) toggleFav(S.current); return; }
      if (k === 'r') { $('#btnShuffle').click(); return; }
      if (k === 'n') { nextTrack(); return; }
      if (k === 'p') { prevTrack(); return; }
      if (e.key === 'Escape') {
        if ($('#posterDialog').classList.contains('open')) closePoster();
        else if ($('#downloadDialog').classList.contains('open')) closeDownloadDialog();
        else if (S.immersiveOpen) toggleImmersive(false);
        else if ($('#lyricPanel').classList.contains('open')) toggleLyric();
      }
    });
    window.addEventListener('online', function () { S.online = true; updateNet(); toast('网络已恢复'); });
    window.addEventListener('offline', function () { S.online = false; updateNet(); toast('已离线，可播放缓存歌曲'); });
  }

  /* ---------------- 趣味：手气不错 ---------------- */
  function surpriseMe() {
    // 曲库可能还在异步加载，先等它到位再抽，避免刚进页面点击时无歌可抽
    (S.libReady || Promise.resolve()).then(function () { doSurprise(); });
  }

  function doSurprise() {
    // 抽奖池优先级：收藏 > 最近 > 当前列表 > 热门曲库；排除正在播放的那首
    var pool = [];
    var seen = {};
    [S.favorites, S.recent, S.lastList, S.library].forEach(function (list) {
      (list || []).forEach(function (t) {
        var k = (t.s || 'tencent') + ':' + t.id;
        if (seen[k]) return;
        seen[k] = 1; pool.push(t);
      });
    });
    var cur = S.current ? (S.current.s || 'tencent') + ':' + S.current.id : '';
    var pick = pool.filter(function (t) { return ((t.s || 'tencent') + ':' + t.id) !== cur; });
    if (!pick.length) pick = pool;
    if (!pick.length) { toast('还没有可抽的歌，先搜一首或收藏几首吧'); return; }
    var chosen = pick[Math.floor(Math.random() * pick.length)];
    // 用整个抽奖池作为队列，这样抽中后还能继续下一首
    S.queue = pick.slice();
    play(chosen);
    toast('手气不错，抽中了：' + chosen.n + (chosen.a ? ' — ' + chosen.a : ''));
  }

  /* ---------------- 趣味：Canvas 海报生成 ----------------
     全部用 Canvas 2D 绘制，零依赖；封面来自同源 /api/pic（带 CORS 头，不会污染画布）。
     封面加载失败时降级为纯色渐变，绝不让海报功能失效。 */
  function wrapText(ctx, text, maxWidth, maxLines) {
    var chars = String(text || '').split('');
    var lines = [], line = '';
    for (var i = 0; i < chars.length; i++) {
      var test = line + chars[i];
      if (ctx.measureText(test).width > maxWidth && line) { lines.push(line); line = chars[i]; }
      else line = test;
    }
    if (line) lines.push(line);
    if (maxLines && lines.length > maxLines) { lines = lines.slice(0, maxLines); lines[maxLines - 1] += '…'; }
    return lines;
  }

  function drawPosterBase(ctx, W, H) {
    var g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, '#1a2b27'); g.addColorStop(.55, '#0f1519'); g.addColorStop(1, '#0a0d10');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    // 顶部光晕
    var glow = ctx.createRadialGradient(W * .5, H * .28, 10, W * .5, H * .28, W * .7);
    glow.addColorStop(0, 'rgba(87,199,163,.28)'); glow.addColorStop(1, 'rgba(87,199,163,0)');
    ctx.fillStyle = glow; ctx.fillRect(0, 0, W, H * .7);
  }

  function drawBrand(ctx, W, H) {
    ctx.fillStyle = 'rgba(238,242,244,.62)';
    ctx.font = '600 26px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('轻音 · 免费听歌', W / 2, H - 88);
    ctx.fillStyle = 'rgba(238,242,244,.32)';
    ctx.font = '18px system-ui, sans-serif';
    ctx.fillText('好音乐，不该有门槛', W / 2, H - 52);
    ctx.textAlign = 'left';
  }

  /* 把同源封面画到画布指定矩形（cover-fit），失败返回 false 走降级 */
  function loadImage(src) {
    return new Promise(function (resolve) {
      if (!src) return resolve(null);
      var done = false;
      function finish(img) { if (done) return; done = true; clearTimeout(timer); resolve(img); }
      // 封面慢/卡时不让海报一直空白：2.5 秒超时走纯色渐变降级
      var timer = setTimeout(function () { finish(null); }, 2500);
      var img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = function () { finish(img); };
      img.onerror = function () { finish(null); };
      img.src = src;
    });
  }
  function coverFit(ctx, img, x, y, w, h) {
    var iw = img.width, ih = img.height;
    var scale = Math.max(w / iw, h / ih);
    var dw = iw * scale, dh = ih * scale;
    ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
  }

  function renderProfilePoster(canvas) {
    var ctx = canvas.getContext('2d'), W = canvas.width, H = canvas.height;
    drawPosterBase(ctx, W, H);
    // 顶部标签
    ctx.fillStyle = '#57c7a3';
    ctx.font = '600 22px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('M Y   M U S I C   D N A', W / 2, 96);
    // 主标题：口味标签
    var count = {}, topArtist = '';
    S.recent.concat(S.favorites).forEach(function (t) {
      var a = (t.a || '').split(/[、,\/&]/)[0].trim() || '未知歌手';
      count[a] = (count[a] || 0) + 1;
    });
    Object.keys(count).forEach(function (a) { if (!topArtist || count[a] > count[topArtist]) topArtist = a; });
    var title = S.playStats.total >= 100 ? '资深乐迷' : S.playStats.total >= 20 ? '音乐常客' :
      S.playStats.total >= 3 ? '渐入佳境' : '初来乍到';
    ctx.fillStyle = '#eef2f4';
    ctx.font = '700 84px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.fillText(title, W / 2, 250);
    ctx.fillStyle = 'rgba(238,242,244,.55)';
    ctx.font = '26px system-ui, "PingFang SC", sans-serif';
    ctx.fillText(topArtist ? '偏爱 · ' + topArtist : '从这一首开始', W / 2, 306);
    // 统计数字
    var stats = [
      [S.playStats.total, '累计播放'], [S.favorites.length, '收藏'],
      [S.cacheRows.length, '离线缓存'], [S.recent.length, '最近听过']
    ];
    var boxW = 300, gap = 22, cols = 2, rows = 2;
    var startX = (W - (boxW * cols + gap)) / 2, startY = 400;
    stats.forEach(function (s, i) {
      var cx = startX + (i % cols) * (boxW + gap), cy = startY + Math.floor(i / cols) * (boxW + gap);
      ctx.fillStyle = 'rgba(255,255,255,.05)';
      roundRect(ctx, cx, cy, boxW, 130, 22); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,.1)'; ctx.lineWidth = 2;
      roundRect(ctx, cx, cy, boxW, 130, 22); ctx.stroke();
      ctx.fillStyle = '#eef2f4'; ctx.font = '700 54px system-ui, sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(String(s[0]), cx + boxW / 2, cy + 66);
      ctx.fillStyle = 'rgba(238,242,244,.5)'; ctx.font = '22px system-ui, "PingFang SC", sans-serif';
      ctx.fillText(s[1], cx + boxW / 2, cy + 102);
    });
    ctx.textAlign = 'left';
    drawBrand(ctx, W, H);
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function renderLyricPoster(canvas, track, img) {
    var ctx = canvas.getContext('2d'), W = canvas.width, H = canvas.height;
    if (img) { coverFit(ctx, img, 0, 0, W, H); }
    else drawPosterBase(ctx, W, H);
    // 压暗遮罩保证文字可读
    var veil = ctx.createLinearGradient(0, 0, 0, H);
    veil.addColorStop(0, 'rgba(8,11,14,.35)'); veil.addColorStop(.45, 'rgba(8,11,14,.62)'); veil.addColorStop(1, 'rgba(8,11,14,.9)');
    ctx.fillStyle = veil; ctx.fillRect(0, 0, W, H);
    // 歌名 / 歌手
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(238,242,244,.92)';
    ctx.font = '700 42px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
    var nameLines = wrapText(ctx, track.n, W - 100, 2);
    nameLines.forEach(function (ln, i) { ctx.fillText(ln, W / 2, 130 + i * 52); });
    ctx.fillStyle = 'rgba(238,242,244,.6)';
    ctx.font = '24px system-ui, "PingFang SC", sans-serif';
    ctx.fillText((track.a || '未知歌手'), W / 2, 130 + nameLines.length * 52 + 8);
    // 当前歌词（取当下高亮行及上下文）
    var lines = [];
    if (S.lyrics.length) {
      var idx = S.lyricIdx < 0 ? 0 : S.lyricIdx;
      for (var i = Math.max(0, idx - 1); i <= Math.min(S.lyrics.length - 1, idx + 2); i++) {
        lines.push({ text: S.lyrics[i].text, active: i === idx });
      }
    }
    if (!lines.length) lines = [{ text: '好音乐，不该有门槛', active: true }];
    var y = H * .52;
    lines.forEach(function (l) {
      var size = l.active ? 40 : 28;
      ctx.font = (l.active ? '600 ' : '') + size + 'px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.fillStyle = l.active ? '#eef2f4' : 'rgba(238,242,244,.45)';
      wrapText(ctx, l.text, W - 110, 3).forEach(function (seg, j) {
        ctx.fillText(seg, W / 2, y + j * (size + 12));
      });
      y += (l.active ? 150 : 90);
    });
    ctx.textAlign = 'left';
    drawBrand(ctx, W, H);
  }

  function showPoster(drawFn, title) {
    var dlg = $('#posterDialog');
    $('#posterTitle').textContent = title;
    dlg.classList.add('open'); dlg.setAttribute('aria-hidden', 'false');
    drawFn().then(function () {
      S.posterData = $('#posterCanvas').toDataURL('image/png');
    }).catch(function () { toast('海报生成失败'); });
  }

  function openProfilePoster() {
    showPoster(function () {
      return Promise.resolve().then(function () { renderProfilePoster($('#posterCanvas')); });
    }, '我的音乐名片');
  }

  function openLyricPoster() {
    if (!S.current) { toast('先播放一首歌再生成海报'); return; }
    var t = S.current;
    var src = coverApi(t);
    showPoster(function () {
      return loadImage(src).then(function (img) { renderLyricPoster($('#posterCanvas'), t, img); });
    }, '歌词海报');
  }

  function savePoster() {
    if (!S.posterData) { toast('海报还在生成中'); return; }
    var a = document.createElement('a');
    a.href = S.posterData;
    a.download = '轻音海报-' + Date.now() + '.png';
    document.body.appendChild(a); a.click(); a.remove();
    toast('海报已保存');
  }
  function closePoster() {
    $('#posterDialog').classList.remove('open');
    $('#posterDialog').setAttribute('aria-hidden', 'true');
  }

  function toggleLyric() {
    var p = $('#lyricPanel');
    var open = p.classList.toggle('open');
    p.setAttribute('aria-hidden', open ? 'false' : 'true');
    if (open) { updateLyric(true); recenterLyric(); }
  }

  /* ---------------- 音质切换 ----------------
     标准 128k / 高品质 320k / 无损 999k（无版权或无会员自动降级）。
     切换后清掉当前曲的直链缓存，若正在播放则用新音质无缝重播。 */
  function syncQualityUI() {
    each(['#btnQuality', '#imQuality'], function (b) {
      b.title = '音质：' + QUALITY_LABEL[S.quality] + '（点击切换）';
      b.setAttribute('aria-label', b.title);
      var em = b.querySelector('em');
      if (em) em.textContent = S.quality === 'lossless' ? 'HQ' : (S.quality === 'high' ? '320' : '128');
      b.classList.toggle('on', S.quality !== 'high');
    });
  }
  function cycleQuality() {
    var steps = ['high', 'lossless', 'standard'];
    S.quality = steps[(steps.indexOf(S.quality) + 1) % steps.length];
    save('qy.quality', S.quality);
    syncQualityUI();
    toast('音质已切换：' + QUALITY_LABEL[S.quality] + (S.current ? '，正在重新加载' : ''));
    if (!S.current) return;
    var t = S.current;
    var wasPlaying = !audio.paused;
    var resumeAt = audio.currentTime || 0;
    // 清掉该曲所有音质的直链缓存，强制重新解析
    Object.keys(S.metaCache).forEach(function (k) {
      if (k.indexOf((t.s || 'tencent') + ':' + t.id + ':') === 0) delete S.metaCache[k];
    });
    // 已缓存的本地音频不受音质档位影响（缓存时即固定），仅在线曲重解析
    if (isCached(t)) return;
    audio.pause();
    setStatus('加载中…');
    meta(t).then(function (m) {
      if (S.current !== t) return;
      audio.src = m.url;
      if (resumeAt > 0) {
        audio.addEventListener('loadedmetadata', function seek() {
          audio.removeEventListener('loadedmetadata', seek);
          try { audio.currentTime = Math.min(resumeAt, (audio.duration || resumeAt) - 1); } catch (e) {}
        });
      }
      if (wasPlaying) audio.play().catch(function () { updatePlayerMeta(); });
      else updatePlayerMeta();
    }).catch(function () { if (S.current === t) { toast('该音质暂不可用'); updatePlayerMeta(); } });
  }

  /* ---------------- 下载音乐（可选封面 / 歌词）----------------
     纯前端 Blob 下载，零依赖、零常驻请求；只有点"下载"才按需取资源。 */
  function safeName(s) {
    return String(s == null ? '' : s).replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim();
  }
  function saveBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }
  function downloadBlobText(text, filename, type) {
    saveBlob(new Blob([text], { type: type || 'text/plain;charset=utf-8' }), filename);
  }

  function openDownloadDialog() {
    if (!S.current) { toast('请先选择一首歌'); return; }
    var t = S.current;
    var dlg = $('#downloadDialog');
    $('#dlSongName').textContent = t.n + (t.a ? ' — ' + t.a : '');
    $('#dlQuality').textContent = QUALITY_LABEL[S.quality];
    dlg.classList.add('open');
    dlg.setAttribute('aria-hidden', 'false');
  }
  function closeDownloadDialog() {
    var dlg = $('#downloadDialog');
    dlg.classList.remove('open');
    dlg.setAttribute('aria-hidden', 'true');
  }

  function doDownload() {
    if (S.downloading) return;
    var t = S.current;
    if (!t) { closeDownloadDialog(); return; }
    var wantCover = $('#dlCover').checked;
    var wantLyric = $('#dlLyric').checked;
    var base = safeName(t.a ? t.a + ' - ' + t.n : t.n);
    S.downloading = true;
    var btn = $('#dlConfirm');
    btn.disabled = true; btn.textContent = '下载中…';
    closeDownloadDialog();
    toast('开始下载：' + t.n);

    // 音频：优先用已缓存的本地 Blob，否则按当前音质解析直链后下载
    var audioP;
    var key = (t.s || 'tencent') + ':' + t.id;
    audioP = CacheDB.get('tracks', key).then(function (row) {
      // 损坏/不完整的缓存不能被下载出去，否则本地文件也是半首歌
      if (row && row.blob) return validateCachedAudio(row).then(function (ok) { return ok ? row.blob : null; });
      return null;
    }).then(function (cachedBlob) {
      if (cachedBlob) return cachedBlob;
      // 复用分段缓存能力：单段失败可重试，避免弱网整首下载超时
      var segKey = key + '#' + S.quality;
      return meta(t).then(function (m) {
        return Promise.all([
          CacheDB.getChunks(segKey),
          CacheDB.getChunksInfo(segKey)
        ]).then(function (pair) {
          var have = pair[0].map(function (r) { return r.i; });
          return Source.downloadSegmented(proxyAudioUrl(m.url), have,
            function (i, buf, total) { return CacheDB.putChunks(segKey, [{ i: i, buf: buf }], total).catch(function () {}); },
            null, { weakNet: S.weakNet, total: pair[1].total });
        }).then(function () { return CacheDB.getChunks(segKey); });
      }).then(function (rows) {
        if (!rows || !rows.length) throw new Error('下载为空');
        var blob = new Blob(rows.map(function (r) { return r.buf; }), { type: 'audio/mpeg' });
        return CacheDB.delChunks(segKey).catch(function () {}).then(function () { return blob; });
      });
    });

    audioP.then(function (blob) {
      if (!blob || blob.size < 10000) throw new Error('音频内容异常');
      saveBlob(blob, base + '.mp3');
      return blob;
    }).then(function () {
      // 封面与歌词并行下载，任一失败不影响其他文件
      var extras = [];
      if (wantCover) {
        extras.push(fetch('/api/pic?server=' + encodeURIComponent(t.s || 'tencent') + '&id=' + encodeURIComponent(t.albummid || t.id), { cache: 'no-store' })
          .then(function (r) { if (!r.ok) throw new Error(); return r.blob(); })
          .then(function (b) { saveBlob(b, base + '-封面.jpg'); }).catch(function () { toast('封面下载失败'); }));
      }
      if (wantLyric) {
        extras.push(fetchLyricText(t, t.lrc || Source.lyricUrl(t)).then(function (text) {
          if (!text) throw new Error();
          downloadBlobText(text, base + '.lrc', 'application/octet-stream');
        }).catch(function () { toast('歌词下载失败'); }));
      }
      return Promise.all(extras);
    }).then(function () {
      toast('下载完成：' + t.n);
    }).catch(function (e) {
      toast('下载失败：' + friendlyErr(e));
    }).then(function () {
      S.downloading = false;
      btn.disabled = false; btn.textContent = '下载';
    });
  }

  function toggleImmersive(force) {
    var open = typeof force === 'boolean' ? force : !S.immersiveOpen;
    if (open === S.immersiveOpen) return;
    S.immersiveOpen = open;
    var el = $('#immersive');
    el.classList.toggle('open', open);
    el.setAttribute('aria-hidden', open ? 'false' : 'true');
    if (open) {
      updatePlayerMeta();
      syncProgress();
      syncPlayState();
      updateLyric(true);
      recenterLyric();
    } else {
      // 关闭时焦点若还在沉浸模式内部按钮上，会被 aria-hidden 警告拦截；先移出
      if (el.contains(document.activeElement) && document.activeElement.blur) document.activeElement.blur();
    }
  }

  /* 创意功能：睡眠定时，点一下切换 关 / 15 / 30 / 60 分钟，纯本地计时 */
  function updateSleepBtn() {
    var b = $('#imTimer');
    b.classList.toggle('on', !!S.sleepMin);
    $('#imTimerText').textContent = S.sleepMin ? S.sleepMin + '分' : '';
    b.title = S.sleepMin ? '睡眠定时 ' + S.sleepMin + ' 分钟，点击调整' : '睡眠定时';
  }
  function cycleSleep() {
    var steps = [0, 15, 30, 60];
    var next = steps[(steps.indexOf(S.sleepMin) + 1) % steps.length];
    clearTimeout(S.sleepTimer);
    S.sleepTimer = null;
    S.sleepMin = next;
    if (next) {
      S.sleepTimer = setTimeout(function () {
        audio.pause();
        S.sleepMin = 0;
        updateSleepBtn();
        toast('睡眠定时已结束');
      }, next * 60000);
    }
    updateSleepBtn();
    toast(next ? '睡眠定时：' + next + ' 分钟后停止' : '睡眠定时已关闭');
  }

  function updateNet() {
    $('#netText').textContent = S.online ? '在线' : '离线';
    $('#netChip').classList.toggle('off', !S.online);
    $('#netMobile').classList.toggle('off', !S.online);
  }

  /* 极弱网探测：navigator.onLine=true 不代表真能联网，但探测超时同样不代表真断网。
     旧逻辑 6s 超时就把 S.online=false，导致极弱网下播放/歌词/缓存全被误杀并报
     "音源不可用"。改为：探测失败只做提示，不直接置离线；只有浏览器明确断网事件
     （offline）或 navigator.onLine===false 才切离线。弱网交给请求层重试+退避兜底。 */
  function probeNetwork() {
    if (navigator.onLine === false) { S.online = false; updateNet(); return; }
    // 探测仅用于提示信号强弱，不改变 S.online
    fetch('manifest.webmanifest?probe=' + Date.now(), { cache: 'no-store' }).then(function (r) {
      if (!r.ok && r.type !== 'opaque') S.weakNet = true;
    }).catch(function () { S.weakNet = true; });
  }

  /* ---------------- 启动 ---------------- */
  function init() {
    audio.volume = load('qy.volume', 0.8);
    setFill($('#seek'), 0);
    syncShuffle();
    syncRepeat();
    syncVolumeUI();
    syncPlayState();
    syncQualityUI();
    updateSleepBtn();
    applyTheme(load('qy.theme', 'default'));
    bindEvents();
    MediaCtl.bind();
    updateNet();
    probeNetwork();
    renderView();
    loadWeeklyChart().then(function () { if (S.view === 'discover') renderView(); });

    S.libReady = fetch('data/library.json', { cache: 'force-cache' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (data) {
      S.library = data.tracks || [];
      S.library.forEach(function (t) {
        (t.t || []).forEach(function (tag) {
          if (!S.charts[tag]) S.charts[tag] = [];
          if (S.charts[tag].length < 120) S.charts[tag].push(t);
        });
      });
      if (S.view === 'discover') renderView();
    }).catch(function () { toast('离线曲库加载失败，在线搜索仍可用'); });

    refreshCache().then(function () { updateCounts(); if (S.view === 'offline' || S.view === 'discover') renderView(); });
    // 恢复已缓存封面为本地 blob URL：弱网/离线下列表与播放器封面秒开
    CacheDB.all('covers').then(function (rows) {
      rows.forEach(function (r) {
        if (r && r.blob) { try { S.coverUrls[r.id] = URL.createObjectURL(r.blob); } catch (e) {} }
      });
      if (S.view === 'discover' || S.view === 'offline' || S.view === 'recent') renderView();
      if (S.current) updatePlayerMeta();
    }).catch(function () {});
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch(function () {});
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
