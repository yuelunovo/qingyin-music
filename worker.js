/**
 * 轻音 · Cloudflare Worker（音源网关）
 *
 * 三个能力（全部服务端发起，无 CORS / 混合内容问题）：
 *  ?a=search&q=<关键词>          全网搜索（网易云），返回统一曲目数组
 *  ?a=url&id=<网易云ID>          解析播放直链（VIP/无版权返回 404）
 *  ?a=proxy&url=<直链>           代理音频流，供 HTTPS 页面缓存
 *
 * 兼容旧参数：?server=&type=url&id=  -> 等同于 a=url
 *              ?url=<直链>            -> 等同于 a=proxy
 *
 * 部署：Workers & Pages → 你的 Worker → Edit Code → 全选删除 → 粘贴 → Deploy
 */

var CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
  'Cache-Control': 'public, max-age=600'
};

function json(body, status) {
  var h = Object.assign({}, CORS, { 'Content-Type': 'application/json; charset=utf-8' });
  return new Response(JSON.stringify(body), { status: status || 200, headers: h });
}

var UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Referer': 'https://music.163.com/' };

/* ---------- 搜索 ---------- */
async function search(q) {
  var u = 'https://music.163.com/api/search/get/web?s=' + encodeURIComponent(q) +
          '&type=1&offset=0&limit=30';
  var r = await fetch(u, { headers: UA });
  var d = await r.json();
  var songs = (d && d.result && d.result.songs) || [];
  var mapped = songs.map(function (s) {
    return {
      id: String(s.id),
      n: s.name,
      a: (s.artists || []).map(function (x) { return x.name; }).join(' / '),
      al: s.album ? s.album.name : '',
      d: Math.round((s.duration || 0) / 1000),
      pic: s.album ? s.album.picUrl || s.album.pic : '',
      s: 'netease',
      fee: s.fee
    };
  });
  // fee=1 是 VIP 专享，免费接口拿不到直链；标记为不可播但不删除，
  // 前端会把它排到后面并标注，保证用户优先看到能播的版本。
  return mapped;
}

/* ---------- 直链解析 ---------- */
async function resolve(id) {
  var r = await fetch('https://music.163.com/api/song/enhance/player/url', {
    method: 'POST',
    headers: Object.assign({}, UA, { 'Content-Type': 'application/x-www-form-urlencoded' }),
    body: 'ids=%5B' + encodeURIComponent(id) + '%5D&br=128000&csrf_token='
  });
  var d = await r.json();
  var item = d && d.data && d.data[0];
  if (!item || !item.url) return null;
  return String(item.url).replace(/^http:\/\//, 'https://');
}

/* ---------- 音频代理 ---------- */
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
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: out });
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

    // 兼容旧参数
    if (!action && q.get('type') === 'url' && q.get('id')) action = 'url';
    if (!action && q.get('url')) action = 'proxy';

    if (action === 'search') {
      var kw = (q.get('q') || '').trim();
      if (!kw) return json({ error: 'Missing q' }, 400);
      try { return json({ tracks: await search(kw) }); }
      catch (e) { return json({ error: String(e && e.message || e) }, 502); }
    }

    if (action === 'url') {
      var id = q.get('id');
      if (!id) return json({ error: 'Missing id' }, 400);
      try {
        var real = await resolve(id);
        if (!real) return json({ error: '该歌曲无可用直链（VIP / 无版权）', id: id }, 404);
        if (q.get('redirect') === '1') return new Response(null, { status: 302, headers: { Location: real } });
        return json({ url: real, id: id });
      } catch (e) { return json({ error: String(e && e.message || e) }, 502); }
    }

    if (action === 'proxy') {
      var target = q.get('url') || q.get('u');
      if (!target) return new Response('Missing url', { status: 400, headers: CORS });
      try { new URL(target); } catch (e) { return new Response('Invalid url', { status: 400, headers: CORS }); }
      return proxy(request, target);
    }

    return new Response('轻音音源网关 · 参数: a=search|url|proxy', { status: 200, headers: Object.assign({}, CORS, { 'Content-Type': 'text/plain; charset=utf-8' }) });
  }
};
