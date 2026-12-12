/**
 * 轻音 · Cloudflare Worker（音源网关）
 *
 * 为什么这样设计：
 *  网易云官方 API 会识别 Cloudflare 出口 IP 并返回混淆串（反爬），
 *  因此服务端搜索改用 QQ 音乐公开接口；直链通过 Meting 获取 QQ CDN
 *  的 302 地址并转成 HTTPS，避免浏览器混合内容拦截。
 *
 * 接口：
 *  ?a=search&q=<关键词>            全网搜索，返回统一曲目数组
 *  ?a=url&id=<QQ音乐mid>&server=tencent   解析播放直链
 *  ?url=<直链>                    代理音频流，供 HTTPS 页面缓存
 *
 * 兼容旧参数：?type=url&id=  => a=url；?a=proxy&url= => 音频代理
 *
 * 部署：wrangler deploy worker.js --name qingyin-cache --compatibility-date 2026-12-08
 */

var CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
  'Cache-Control': 'public, max-age=600'
};

var UA = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
  'Referer': 'https://y.qq.com/'
};

var METING = 'https://api.injahow.cn/meting/';

function json(body, status) {
  var h = Object.assign({}, CORS, { 'Content-Type': 'application/json; charset=utf-8' });
  return new Response(JSON.stringify(body), { status: status || 200, headers: h });
}

function strip(s) {
  return String(s == null ? '' : s).replace(/<[^>]*>/g, '').trim();
}

/* 网易云 CDN 直链的 vuutv 签名里常含 '+'，浏览器会把它当空格导致签名失效；
   curl 不转换所以看起来正常。必须在服务端编码成 %2B 再交给前端。 */
function safeAudioUrl(u) {
  var s = String(u || '').replace(/^http:\/\//, 'https://');
  try {
    var p = new URL(s);
    // 只编码 query 里的裸 '+'（path 里的 + 应保留）
    p.search = p.search.replace(/\+/g, '%2B');
    return p.toString();
  } catch (e) { return s.replace(/\+/g, '%2B'); }
}

/* ---------- 搜索：QQ 音乐公开接口 ---------- */
async function search(q, page, n) {
  var u = 'https://c.y.qq.com/soso/fcgi-bin/client_search_cp?p=' + (page || 1) +
          '&n=' + (n || 50) + '&w=' + encodeURIComponent(q) + '&format=json';
  var r = await fetch(u, { headers: UA });
  var d = await r.json();
  var song = (d && d.data && d.data.song) || {};
  var list = song.list || [];
  var result = list.map(function (s) {
    var mid = s.songmid || '';
    var singers = Array.isArray(s.singer)
      ? s.singer.map(function (x) { return x.name; }).join(' / ')
      : (s.singer || '');
    var pay = s.pay || {};
    return {
      id: mid,
      n: strip(s.songname || s.title),
      a: strip(singers),
      al: strip(s.albumname),
      d: Math.round(Number(s.interval) || 0),
      pic: s.albummid
        ? 'https://y.qq.com/music/photo_new/T002R300x300M000' + s.albummid + '.jpg'
        : '',
      s: 'tencent',
      // payplay>0 表示付费才能播，前端排到后面并标注
      fee: (Number(pay.payplay) > 0 || Number(s.isonly) > 0) ? 1 : 0
    };
  }).filter(function (t) { return t.id && t.n; });
  return { tracks: result, total: Number(song.totalnum) || result.length };
}

/* ---------- 直链：Meting 302 -> QQ CDN，转 HTTPS ---------- */
async function resolve(id, server, br) {
  server = server || 'tencent';
  if (!id) return null;

  // 网易云数字 ID：POST 老端点，按所选音质逐级降级（br 为码率字符串）
  if (server === 'netease' && /^\d+$/.test(id)) {
    var QUALITY = { standard: 128000, high: 320000, exhigh: 320000, lossless: 999000 };
    var target = Number(br) || QUALITY[br] || 320000;
    var chain = [target, 320000, 128000].filter(function (v, i, a) { return a.indexOf(v) === i; });
    for (var i = 0; i < chain.length; i++) {
      try {
        var nr = await fetch('https://music.163.com/api/song/enhance/player/url', {
          method: 'POST',
          headers: Object.assign({}, UA, { 'Content-Type': 'application/x-www-form-urlencoded' }),
          body: 'ids=%5B' + id + '%5D&br=' + chain[i] + '&csrf_token='
        });
        var nd = await nr.json();
        var item = nd && nd.data && nd.data[0];
        if (item && item.url) return safeAudioUrl(item.url);
      } catch (e) { /* 下一档 */ }
    }
  }

  // Meting 的 type=url 返回 302 到 CDN；manual 模式拿 Location，不下载音频体
  var murl = METING + '?server=' + encodeURIComponent(server) +
             '&type=url&id=' + encodeURIComponent(id);
  var r;
  try {
    r = await fetch(murl, { headers: UA, redirect: 'manual' });
    var loc = r.headers.get('Location');
    if (loc) return safeAudioUrl(loc);
    // 某些情况下 Cloudflare 会隐藏手工重定向的 Location，用最终 URL 兜底
    if (r.url && r.url !== murl && /^https?:\/\//.test(r.url)) {
      return safeAudioUrl(r.url);
    }
    var ct = r.headers.get('Content-Type') || '';
    if (/audio|mpeg|octet-stream/i.test(ct)) return murl;
  } catch (e) { /* 下面统一返回 null */ }
  return null;
}

/* ---------- 音频代理：缓存下载走这里，规避混合内容 ---------- */
async function proxy(request, target) {
  var headers = new Headers();
  var range = request.headers.get('Range');
  if (range) headers.set('Range', range);
  headers.set('User-Agent', 'Mozilla/5.0');
  try {
    var upstream = await fetch(target, { headers: headers, redirect: 'follow' });
    var out = new Headers(CORS);
    ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag', 'Last-Modified'].forEach(function (h) {
      var v = upstream.headers.get(h);
      if (v) out.set(h, v);
    });
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: out
    });
  } catch (e) {
    return new Response('Upstream error: ' + (e && e.message), { status: 502, headers: CORS });
  }
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    var url = new URL(request.url);
    var q = url.searchParams;
    var action = q.get('a');

    // 轻量连通性探测（前端弱网判断用）
    if (action === 'ping') return json({ ok: true });

    // 兼容旧参数
    if (!action && q.get('type') === 'url' && q.get('id')) action = 'url';
    if (!action && q.get('url')) action = 'proxy';

    if (action === 'search') {
      var kw = (q.get('q') || '').trim();
      if (!kw) return json({ error: 'Missing q' }, 400);
      try {
        var page = Math.max(1, parseInt(q.get('p') || '1', 10) || 1);
        var n = Math.min(50, Math.max(1, parseInt(q.get('n') || '50', 10) || 50));
        var res = await search(kw, page, n);
        return json({ tracks: res.tracks, total: res.total, page: page });
      } catch (e) { return json({ error: String(e && e.message || e), tracks: [] }, 502); }
    }

    if (action === 'url') {
      var id = q.get('id');
      if (!id) return json({ error: 'Missing id' }, 400);
      var server = q.get('server') || 'tencent';
      try {
        var real = await resolve(id, server, q.get('br'));
        if (!real) return json({ error: '该歌曲无可用直链（可能需 VIP / 版权限制）', id: id }, 404);
        if (q.get('redirect') === '1') {
          return new Response(null, { status: 302, headers: { Location: real } });
        }
        var lrc = METING + '?server=' + encodeURIComponent(server) + '&type=lrc&id=' + encodeURIComponent(id);
        return json({ url: real, id: id, lrc: lrc });
      } catch (e) { return json({ error: String(e && e.message || e) }, 502); }
    }

    if (action === 'proxy' || q.get('url')) {
      var target = q.get('url') || q.get('u');
      if (!target) return new Response('Missing url', { status: 400, headers: CORS });
      try { new URL(target); } catch (e) { return new Response('Invalid url', { status: 400, headers: CORS }); }
      return proxy(request, target);
    }

    return new Response('轻音音源网关 · 参数: a=search|url|proxy', {
      status: 200,
      headers: Object.assign({}, CORS, { 'Content-Type': 'text/plain; charset=utf-8' })
    });
  }
};
