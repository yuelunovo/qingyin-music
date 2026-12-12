/* EdgeOne Pages Function: B站音源（完整版，绕开网易云 30/45 秒试听限制）
   GET /api/bili?a=search&q=<关键词>&p=<页>      搜索音乐视频，返回统一 tracks
   GET /api/bili?a=url&bvid=<bvid>&cid=<cid>     解析音频直链（服务端拿，带 Referer）
   GET /api/bili?a=audio&url=<音频URL>           代理音频流（带 Referer + Range 透传）
   GET /api/bili?a=lyric&bvid=<bvid>             抓B站字幕转LRC（有CC字幕时同源歌词）

   实测（EdgeOne 数据中心出口）：
   - wbi/search/type 可用；老 search/type 与 view 接口 412 风控
   - pagelist 拿 cid 可用；playurl 拿音频流可用（无需 Cookie）
   - 音频 CDN 必须带 Referer=bilibili.com，否则 403；带 Range 支持 206 分段 */

var HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'Access-Control-Allow-Origin': '*'
};
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
var BH = { 'User-Agent': UA, 'Referer': 'https://www.bilibili.com/' };
var AUDIO_HEADERS = ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag', 'Last-Modified'];

function json(body, status) {
  return new Response(JSON.stringify(body), { status: status || 200, headers: HEADERS });
}
function strip(s) {
  return String(s == null ? '' : s).replace(/<[^>]*>/g, '').trim();
}

/* 搜索 B站视频。q 支持 "歌名 歌手"，返回统一曲目数组。
   s='bilibili'，id 用 bvid，extra 带 cid/pic 以便后续解析。 */
async function search(q, page) {
  page = Math.max(1, page || 1);
  var api = 'https://api.bilibili.com/x/web-interface/wbi/search/type?search_type=video&keyword=' +
    encodeURIComponent(q) + '&page=' + page;
  var r = await fetch(api, { headers: BH });
  var d = await r.json();
  if (!d || d.code !== 0 || !d.data || !d.data.result) return { tracks: [], total: 0 };
  var list = d.data.result.filter(function (v) { return v.bvid && v.title; });
  var tracks = list.map(function (v) {
    return {
      id: strip(v.bvid),
      n: strip(v.title),
      a: strip(v.author),
      al: 'B站',
      d: parseDur(v.duration),
      s: 'bilibili',
      pic: String(v.pic || '').replace(/^http:\/\//, 'https://'),
      play: Number(v.play) || 0,
      t: []
    };
  }).filter(function (t) { return t.id && t.n; });
  // 按播放量排序，完整版/官方音源通常播放量更高，排在前面
  tracks.sort(function (a, b) { return b.play - a.play; });
  return { tracks: tracks, total: Number(d.data.numResults) || tracks.length };
}

function parseDur(s) {
  s = String(s || '');
  var m = s.match(/^(?:(\d+):)?(\d+):(\d+)$/);
  if (m) return (m[1] ? Number(m[1]) * 3600 : 0) + Number(m[2]) * 60 + Number(m[3]);
  var p = s.split(':').map(Number);
  if (p.length === 2) return p[0] * 60 + p[1];
  return 0;
}

/* 用 bvid 拿 cid（pagelist 端点，EdgeOne 出口 200，不触发 view 的 412） */
async function getCid(bvid) {
  var r = await fetch('https://api.bilibili.com/x/player/pagelist?bvid=' + encodeURIComponent(bvid), { headers: BH });
  var d = await r.json();
  if (d && d.code === 0 && d.data && d.data.length) return d.data[0].cid;
  return null;
}

/* 拿音频直链：优先 DASH 纯音频（m4s），失败退 durl 合并流（mp4） */
async function audioUrl(bvid, cid) {
  try {
    var dashApi = 'https://api.bilibili.com/x/player/playurl?bvid=' + encodeURIComponent(bvid) +
      '&cid=' + encodeURIComponent(cid) + '&qn=64&fnval=16&fourk=0';
    var r = await fetch(dashApi, { headers: BH });
    var d = await r.json();
    if (d && d.code === 0 && d.data && d.data.dash && d.data.dash.audio && d.data.dash.audio.length) {
      var a = d.data.dash.audio[0];
      return { url: a.baseUrl, backup: (a.backupUrl || [])[0] || '', dur: d.data.dash.duration || 0, type: 'm4s' };
    }
  } catch (e) { /* 退 durl */ }
  try {
    var durlApi = 'https://api.bilibili.com/x/player/playurl?bvid=' + encodeURIComponent(bvid) +
      '&cid=' + encodeURIComponent(cid) + '&qn=64&fnval=0&fourk=0';
    var r2 = await fetch(durlApi, { headers: BH });
    var d2 = await r2.json();
    if (d2 && d2.code === 0 && d2.data && d2.data.durl && d2.data.durl.length) {
      var u = d2.data.durl[0];
      return { url: u.url, backup: (u.backup_url || [])[0] || '', dur: Math.round((u.length || 0) / 1000), type: 'mp4' };
    }
  } catch (e) {}
  return null;
}

/* 抓 B站字幕并转成 LRC。
   现实：B站字幕列表 x/player/wbi/v2 的 subtitle.subtitles 通常要登录(SESSDATA)
   才非空，免登录的音乐 MV 几乎都没有字幕轨——抓不到属正常，返回空让上层回退原曲歌词。
   若某视频确有 CC/AI 字幕，subtitle_url 指向的 JSON 结构为
   { body: [{ from:秒, to:秒, content:文本, location:2 }] }，这里转成标准 LRC。 */
async function biliLyric(bvid, cid) {
  if (!cid) cid = await getCid(bvid);
  if (!cid) return { ok: false, lrc: '' };
  var r = await fetch('https://api.bilibili.com/x/player/wbi/v2?bvid=' +
    encodeURIComponent(bvid) + '&cid=' + encodeURIComponent(cid), { headers: BH });
  var d = await r.json();
  var subs = (d && d.data && d.data.subtitle && d.data.subtitle.subtitles) || [];
  if (!subs.length) return { ok: false, lrc: '' };
  // 优先中文，其次第一个
  var pick = subs.filter(function (s) { return /zh|chi/i.test(s.lan || ''); })[0] || subs[0];
  var u = String(pick.subtitle_url || '');
  if (/^\/\//.test(u)) u = 'https:' + u;
  if (!/^https?:\/\//.test(u)) return { ok: false, lrc: '' };
  var sr = await fetch(u, { headers: BH });
  var sd = await sr.json();
  var body = (sd && sd.body) || [];
  if (!body.length) return { ok: false, lrc: '' };
  function stamp(sec) {
    sec = Number(sec) || 0;
    var mm = Math.floor(sec / 60), ss = sec - mm * 60;
    return '[' + String(mm).padStart(2, '0') + ':' + ss.toFixed(2).padStart(5, '0') + ']';
  }
  var lrc = body.map(function (b) { return stamp(b.from) + strip(b.content || ''); }).join('\n');
  return { ok: !!lrc, lrc: lrc, lan: pick.lan_doc || pick.lan || '' };
}

/* 代理音频流：带 B站 Referer，透传 Range，支持拖动进度 */
async function proxyAudio(request, target) {
  var h = { 'User-Agent': UA, 'Referer': 'https://www.bilibili.com/' };
  var range = request.headers.get('Range');
  if (range) h['Range'] = range;
  var upstream = await fetch(target, { headers: h, redirect: 'follow' });
  var out = {};
  AUDIO_HEADERS.forEach(function (k) {
    var v = upstream.headers.get(k);
    if (v) out[k] = v;
  });
  out['Access-Control-Allow-Origin'] = '*';
  out['Accept-Ranges'] = 'bytes';
  if (!out['Content-Type']) out['Content-Type'] = 'audio/mp4';
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: out });
}

export async function onRequestGet(context) {
  var url = new URL(context.request.url);
  var q = url.searchParams;
  var a = q.get('a') || 'search';

  try {
    if (a === 'search') {
      var kw = (q.get('q') || '').trim();
      if (!kw) return json({ tracks: [], total: 0 });
      var res = await search(kw, parseInt(q.get('p') || '1', 10));
      return json(res);
    }
    if (a === 'url') {
      var bvid = (q.get('bvid') || '').trim();
      if (!bvid) return json({ error: '缺少 bvid' }, 400);
      var cid = (q.get('cid') || '').trim() || await getCid(bvid);
      if (!cid) return json({ error: '无法解析 cid' }, 404);
      var au = await audioUrl(bvid, cid);
      if (!au || !au.url) return json({ error: '无法解析音频流' }, 404);
      // 返回同源代理地址，前端 <audio> 直接播放（代理会带 Referer）
      var proxy = '/api/bili?a=audio&url=' + encodeURIComponent(au.url) +
        (au.backup ? '&backup=' + encodeURIComponent(au.backup) : '');
      return json({ url: proxy, dur: au.dur, type: au.type, cid: String(cid) });
    }
    if (a === 'lyric') {
      var lbvid = (q.get('bvid') || '').trim();
      if (!lbvid) return json({ ok: false, lrc: '' }, 400);
      return json(await biliLyric(lbvid, (q.get('cid') || '').trim()));
    }
    if (a === 'audio') {
      var target = q.get('url') || '';
      if (!target || !/^https?:\/\//.test(target)) return json({ error: 'invalid url' }, 400);
      try { return await proxyAudio(context.request, target); }
      catch (e) {
        var backup = q.get('backup') || '';
        if (backup) { try { return await proxyAudio(context.request, backup); } catch (e2) {} }
        return json({ error: '代理失败' }, 502);
      }
    }
    return json({ error: 'unknown action' }, 400);
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 502);
  }
}
