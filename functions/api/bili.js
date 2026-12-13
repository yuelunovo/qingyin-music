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

/* 归一化标题用于宽松匹配：小写、去空白与所有标点，只留中文/字母/数字。
   这样「𝐇𝐢-𝐑𝐞𝐬无损音质】《海屿你》- 马也_Crabbit」也能命中「海屿你」。 */
function normTitle(s) {
  return String(s == null ? '' : s)
    .replace(/&[a-z]+;/gi, ' ')
    .toLowerCase()
    .replace(/[\s\u3000]/g, '')
    .replace(/[^\u4e00-\u9fa5a-z0-9]/g, '');
}
/* 目标歌名的几种等价主干：原名、去括号副标题、破折号前主歌名。
   例如「海屿你（破碎版）」也能用「海屿你」匹配。 */
function titleBases(title) {
  var raw = String(title || '').trim();
  var arr = [normTitle(raw)];
  var main = raw.replace(/[（(【\[].*?[）)】\]]/g, '').trim();
  if (main) arr.push(normTitle(main));
  var dash = raw.split(/\s*[-–—]\s*/)[0].trim();
  if (dash) arr.push(normTitle(dash));
  return arr.filter(Boolean).filter(function (v, i, a) { return a.indexOf(v) === i; });
}
/* 硬淘汰：伴奏/纯音乐/无演唱版本。用户点的是原曲，放出来却是伴奏就是这类混入的。
   仅当用户自己搜的就是"XX伴奏"时才允许（此时 title 含伴奏关键词）。 */
var INSTRUMENTAL = /(伴奏|纯音乐|纯音|无人声|无vocals|无 vocal|karaoke|卡拉ok|instrumental|backing\s*track|消音|乐器版|伴奏版|纯伴奏|band版|乐队伴奏|架子鼓|鼓谱|打鼓|爵士鼓|钢琴版|钢琴独奏|吉他版|吉他独奏|弹唱|乐器演奏|教学|教程|讲解|舞蹈|跳舞|跳操|dj版|dj混音|remix|降调|升调|加速|慢速|sped|slowed)/i;
/* 软惩罚：现场/首唱/歌单/串烧等，重罚但不一刀切（有些现场版也值得听） */
var NON_ORIGINAL = /(翻唱|cover|钢琴|吉他|reaction|反应|串烧|歌单|循环|混剪|现场|live|首唱|演唱会|解说)/i;

/* 相关度打分：歌名必须命中（否则直接淘汰），歌手/时长匹配加分，
   非原曲类型重罚，播放量仅作次要权重。
   返回 -2 = 硬淘汰（伴奏/纯音乐，绝不兜底放回）；-1 = 歌名未命中（可兜底）。 */
function relevance(t, title, artist, dur) {
  var bases = titleBases(title);
  if (!bases.length) return 0;
  // 用户明确搜伴奏时不排除；否则伴奏/纯音乐直接淘汰，不能靠"分低但保留"混进播放
  if (!INSTRUMENTAL.test(title) && INSTRUMENTAL.test(t.n)) return -2;
  var tn = normTitle(t.n);
  var hit = bases.some(function (b) { return tn.indexOf(b) >= 0; });
  if (!hit) return -1;
  var score = 100;
  var an = normTitle(artist);
  if (an && (normTitle(t.n).indexOf(an) >= 0 || normTitle(t.a).indexOf(an) >= 0)) score += 35;
  // 歌名越靠标题前面越可能是原曲（"歌名 - 歌手" 优于 "歌手新歌串烧…歌名"）
  var pos = Math.min.apply(null, bases.map(function (b) { var p = tn.indexOf(b); return p < 0 ? 999 : p; }));
  score -= Math.min(15, pos / 2);
  if (dur > 0 && t.d > 0) {
    var diff = Math.abs(t.d - dur);
    if (diff <= 4) score += 35;
    else if (diff <= 12) score += 22;
    else if (diff <= 25) score += 8;
    else if (diff <= 60) score -= 15;
    else score -= 60; // 歌单/串烧/破碎版时长差一个量级
  }
  if (NON_ORIGINAL.test(t.n)) score -= 55;
  var deco = (t.n.match(/[【】《》]/g) || []).length;
  score -= Math.min(12, deco * 2);
  score += Math.min(12, Math.log10(1 + t.play) * 1.3);
  return score;
}

/* 搜索 B站视频。q 支持 "歌名 歌手"；额外传 title/artist/dur 做相关度排序，
   避免按播放量取到首唱现场、歌单或同名不同曲。无 title 时保持旧的播放量排序。 */
async function search(q, page, opts) {
  page = Math.max(1, page || 1);
  opts = opts || {};
  var api = 'https://api.bilibili.com/x/web-interface/wbi/search/type?search_type=video&keyword=' +
    encodeURIComponent(q) + '&page=' + page;
  // EdgeOne 出口偶发被 B站风控：wbi 端点需要 wts/w_rid 签名，未签名时返回 -412/-403。
  // 依次尝试 wbi（带时间戳）→ 老 search/type → 带 cookie 的 wbi，任一成功即用。
  var attempts = [
    api,
    'https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=' + encodeURIComponent(q) + '&page=' + page,
    api + '&wts=' + Math.floor(Date.now() / 1000)
  ];
  var d = null;
  for (var ai = 0; ai < attempts.length; ai++) {
    try {
      var r = await fetch(attempts[ai], { headers: BH });
      var cand = await r.json();
      if (cand && cand.code === 0 && cand.data && cand.data.result) { d = cand; break; }
    } catch (e) { /* 下一个端点 */ }
  }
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
  var title = String(opts.title || '').trim();
  if (title) {
    var artist = String(opts.artist || '').trim();
    var dur = Number(opts.dur) || 0;
    tracks.forEach(function (t) { t._score = relevance(t, title, artist, dur); });
    // -2 伴奏/纯音乐一律剔除（即使全被淘汰也不兜底放回）；
    // -1 歌名未命中的只在没有任何命中结果时才按分数兜底。
    tracks = tracks.filter(function (t) { return t._score > -2; });
    var good = tracks.filter(function (t) { return t._score >= 0; });
    if (good.length) tracks = good;
    tracks.sort(function (a, b) { return (b._score - a._score) || (b.play - a.play); });
  } else {
    tracks.sort(function (a, b) { return b.play - a.play; });
  }
  tracks.forEach(function (t) { delete t._score; });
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
    if (a === 'debug') {
      var dq = encodeURIComponent((q.get('q') || 'hello').trim());
      var urls = [
        'https://api.bilibili.com/x/web-interface/wbi/search/type?search_type=video&keyword=' + dq + '&page=1',
        'https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=' + dq + '&page=1'
      ];
      var out = [];
      for (var di = 0; di < urls.length; di++) {
        try {
          var dr = await fetch(urls[di], { headers: BH });
          var dd = await dr.json();
          out.push({ http: dr.status, code: dd && dd.code, msg: dd && dd.message, n: (dd && dd.data && dd.data.result && dd.data.result.length) || 0 });
        } catch (de) { out.push({ err: String(de && de.message || de) }); }
      }
      return json({ endpoints: out });
    }
    if (a === 'search') {
      var kw = (q.get('q') || '').trim();
      if (!kw) return json({ tracks: [], total: 0 });
      var res = await search(kw, parseInt(q.get('p') || '1', 10), {
        title: q.get('title') || '',
        artist: q.get('artist') || '',
        dur: q.get('dur') || 0
      });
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
