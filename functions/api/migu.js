/* EdgeOne Pages Function: 咪咕音乐（官方 H5 接口，同源代理）
   /api/migu?a=search&q=<关键词>&p=<页>&n=<条数>
   /api/migu?a=url&id=<contentId>&cp=<copyrightId>&br=<standard|high|lossless>
   搜索与播放均走咪咕官方接口；返回统一曲目结构与 {url,pic,lrc,br}。 */

var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
var MOBILE_UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
var SECURE = 'Jk8qzuePiJ1qE3mDYhLQ3T73DtDoAhLP';
var HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'Access-Control-Allow-Origin': '*'
};

function strip(s) {
  return String(s == null ? '' : s).replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim();
}
function safe(u) {
  return String(u || '').replace(/^http:\/\//, 'https://').replace(/\+/g, '%2B');
}
function withTimeout(p, ms) {
  return new Promise(function (resolve, reject) {
    var done = false;
    var timer = setTimeout(function () { if (!done) { done = true; reject(new Error('超时')); } }, ms);
    p.then(function (v) { if (!done) { done = true; clearTimeout(timer); resolve(v); } },
      function (e) { if (!done) { done = true; clearTimeout(timer); reject(e); } });
  });
}

/* 咪咕 H5 播放地址返回的是轻量混淆字节（非标准加密）：
   前 3 字节固定 0xAB 0xCD 0x01，第 4 字节为偏移，后续逐字节减密钥循环。 */
function decrypt(buf) {
  try {
    var b = new Uint8Array(buf);
    if (b.length < 5 || b[0] !== 171 || b[1] !== 205 || b[2] !== 1) return null;
    var t = b[3], key = new TextEncoder().encode(SECURE);
    var out = new Uint8Array(b.length - 4);
    for (var i = 4, j = 0; i < b.length; i++, j++) {
      out[j] = (b[i] + t - key[j % key.length]) & 0xff;
    }
    return JSON.parse(new TextDecoder('utf-8').decode(out));
  } catch (e) { return null; }
}

/* 咪咕图片/歌词 CDN 不带 CORS，前端 fetch 会被浏览器拦；统一走同源媒体代理 */
function proxy(u) {
  return u ? '/api/stream?url=' + encodeURIComponent(safe(u)) : '';
}
function pickPic(s) {
  var items = (s && s.imgItems) || [];
  var pick = items.filter(function (x) { return x && x.imgSizeType === '02'; })[0] ||
    items.filter(function (x) { return x && x.imgSizeType === '01'; })[0] || items[0];
  return proxy(pick && pick.img);
}

/* 咪咕搜索结果不带时长，但有各音质文件大小。用 PQ/HQ 的 mp3 体积反推秒数：
   4317311B × 8 / 128kbps ≈ 270s，与真实时长一致。 */
function guessDuration(s) {
  var formats = (s && (s.newRateFormats || s.rateFormats || s.audioFormats)) || [];
  var rates = { LQ: 64000, PQ: 128000, HQ: 320000 };
  for (var i = 0; i < formats.length; i++) {
    var f = formats[i];
    var br = rates[f && f.formatType];
    var size = Number(f && (f.size || f.isize));
    if (br && size > 0) return Math.round(size * 8 / br);
  }
  return 0;
}
function absMigu(u) {
  u = String(u || '');
  if (/^https?:\/\//i.test(u)) return safe(u);
  if (/^\/\//.test(u)) return 'https:' + u;
  return u ? 'https://d.musicapp.migu.cn' + u : '';
}

function normalizeTrack(s) {
  var singers = Array.isArray(s.singers) ? s.singers : (Array.isArray(s.singerList) ? s.singerList : []);
  var albums = Array.isArray(s.albums) ? s.albums : [];
  var name = s.name || s.songName;
  var pic = '';
  if (Array.isArray(s.imgItems) && s.imgItems.length) {
    var items = s.imgItems;
    var pick = items.filter(function (x) { return x && x.imgSizeType === '02'; })[0] ||
      items.filter(function (x) { return x && x.imgSizeType === '01'; })[0] || items[0];
    pic = absMigu(pick && pick.img);
  } else {
    pic = absMigu(s.img2 || s.img1 || '');
  }
  var duration = Number(s.duration) || guessDuration(s);
  return {
    id: String(s.contentId || s.id || ''),
    cp: String(s.copyrightId || ''),
    n: strip(name),
    a: singers.map(function (x) { return strip(x && x.name); }).filter(Boolean).join(' / '),
    al: strip((albums[0] && albums[0].name) || s.album),
    d: duration > 0 ? Math.round(duration) : 0,
    s: 'migu',
    pic: proxy(pic),
    lrc: proxy(s.lyricUrl || s.lrcUrl),
    t: []
  };
}

/* 搜索接口常把 Live/现场版排在录音室原版前；只做排序，不按版本过滤，
   用户想找 Live 时依然能往下翻到。 */
function rankTracks(tracks, q) {
  var first = strip(String(q || '').trim().split(/\s+/)[0]).toLowerCase();
  if (!first) return tracks;
  return tracks.slice().sort(function (a, b) {
    var ae = strip(a.n) === first ? 0 : 1;
    var be = strip(b.n) === first ? 0 : 1;
    return ae - be;
  });
}

/* EdgeOne 出口偶发被 content/search_all.do 判空（本地直连正常），
   这时退到咪咕 App 用的 bmw/search/song/v1.0，两路都返回统一曲目结构。 */
async function miguSearchFallback(q, page, n) {
  var api = 'https://app.c.nf.migu.cn/bmw/search/song/v1.0?pageNo=' + page + '&text=' + encodeURIComponent(q);
  var r = await withTimeout(fetch(api, {
    headers: { 'User-Agent': UA, 'Referer': 'https://y.migu.cn/' }
  }), 12000);
  var d = await r.json();
  var items = (((d && d.data) || {}).items) || [];
  var tracks = items.map(function (it) { return it && it.song; })
    .filter(function (s) { return s && (s.contentId || s.id) && (s.name || s.songName); })
    .slice(0, n)
    .map(normalizeTrack);
  tracks = rankTracks(tracks, q);
  return { tracks: tracks, total: Number((d && d.data && d.data.total) || tracks.length) };
}

async function miguSearch(q, page, n) {
  var debug = { primary: '', fallback: '' };
  try {
    var sw = encodeURIComponent('{"song":1}');
    var api = 'https://app.c.nf.migu.cn/MIGUM2.0/v1.0/content/search_all.do?text=' + encodeURIComponent(q) +
      '&pageNo=' + page + '&pageSize=' + n + '&isCopyright=1&sort=1&searchSwitch=' + sw;
    var r = await withTimeout(fetch(api, {
      headers: { 'User-Agent': UA, 'Referer': 'https://music.migu.cn/' }
    }), 12000);
    var d = await r.json();
    var list = (((d && d.songResultData) || {}).result) || [];
    debug.primary = 'http=' + r.status + ' keys=' + Object.keys(d || {}).join('|') + ' len=' + list.length;
    var tracks = list.filter(function (s) { return s && (s.contentId || s.id) && s.name; })
      .slice(0, n).map(normalizeTrack);
    if (tracks.length) {
      tracks = rankTracks(tracks, q);
      return { tracks: tracks, total: Number(((d && d.songResultData) || {}).total) || tracks.length, debug: debug };
    }
  } catch (e) { debug.primary = String((e && e.message) || e); /* 主接口抖动，走备用 */ }
  try {
    var fb = await miguSearchFallback(q, page, n);
    debug.fallback = 'len=' + fb.tracks.length;
    fb.debug = debug;
    return fb;
  } catch (e2) {
    debug.fallback = String((e2 && e2.message) || e2);
    return { tracks: [], total: 0, debug: debug };
  }
}

async function miguUrl(id, cp, br) {
  var flags = { standard: 'PQ', high: 'HQ', lossless: 'SQ' };
  var flag = flags[br] || 'PQ';
  /* 咪咕同一套 /strategy/listen-url/h5/v2.4 在两个官方域名下都可用。
     EdgeOne 出口访问 c.musicapp.migu.cn 时偶发只拿到 361 字节（code=000000 但无 url），
     而 app.c.nf.migu.cn 出口正常（搜索接口即用此域名），因此两个域名都尝试，
     任一拿到直链立即返回，避免出口 IP 差异导致整首歌判死。 */
  var hosts = ['https://app.c.nf.migu.cn', 'https://c.musicapp.migu.cn'];
  var headers = {
    'User-Agent': MOBILE_UA,
    'birth': 'h5page',
    'channel': '014X031',
    'Referer': 'https://y.migu.cn/',
    'location-data': '30.6698676660,104.1229614820',
    'location-info': ''
  };
  var attempts = [];
  // 匿名 H5 三档通常返回同一条 128k 直链；仍逐级试一次，若上游 later 开放高码率即可自动受益
  var order = flag === 'PQ' ? ['PQ', 'HQ'] : (flag === 'HQ' ? ['HQ', 'PQ'] : ['SQ', 'PQ']);
  for (var h = 0; h < hosts.length; h++) {
    for (var i = 0; i < order.length; i++) {
      var u = hosts[h] + '/strategy/listen-url/h5/v2.4?contentId=' + encodeURIComponent(id) +
        '&copyrightId=' + encodeURIComponent(cp || '') + '&resourceType=2&netType=01&toneFlag=' + order[i] +
        '&scene=&lowerQualityContentId=' + encodeURIComponent(id);
      try {
        var r = await withTimeout(fetch(u, { headers: headers }), 12000);
        var buf = await r.arrayBuffer();
        var b = new Uint8Array(buf);
        var d = decrypt(buf);
        attempts.push(hosts[h].split('//')[1] + '/' + order[i] + ':http=' + r.status + ' len=' + b.length +
          ' code=' + (d && d.code) + ' info=' + (d && d.info) +
          ' json=' + JSON.stringify(d || {}).slice(0, 320));
        if (d && d.code === '000000' && d.data && d.data.url) {
          return { url: safe(d.data.url), br: { PQ: 128000, HQ: 320000, SQ: 999000 }[order[i]] || 128000 };
        }
      } catch (e) { attempts.push(hosts[h].split('//')[1] + '/' + order[i] + ':' + String((e && e.message) || e)); }
    }
  }
  return { debug: attempts.join(' | ') };
}

export async function onRequestGet(context) {
  var url = new URL(context.request.url);
  var a = (url.searchParams.get('a') || 'search').toLowerCase();
  try {
    if (a === 'search') {
      var q = (url.searchParams.get('q') || '').trim();
      if (!q) return new Response(JSON.stringify({ tracks: [], total: 0 }), { headers: HEADERS });
      var page = Math.max(1, parseInt(url.searchParams.get('p') || '1', 10) || 1);
      var n = Math.min(50, Math.max(1, parseInt(url.searchParams.get('n') || '30', 10) || 30));
      var data = await miguSearch(q, page, n);
      return new Response(JSON.stringify(data), { headers: HEADERS });
    }
    if (a === 'url') {
      var id = (url.searchParams.get('id') || '').trim();
      if (!id) return new Response('{"error":"缺少 id"}', { status: 400, headers: HEADERS });
      var cp = (url.searchParams.get('cp') || '').trim();
      var br = (url.searchParams.get('br') || 'high').toLowerCase();
      var result = await miguUrl(id, cp, br);
      if (!result || !result.url) {
        return new Response(JSON.stringify({ error: '咪咕未解析到直链', debug: result && result.debug || '' }), { headers: HEADERS });
      }
      return new Response(JSON.stringify(result), { headers: HEADERS });
    }
    return new Response('{"error":"未知操作"}', { status: 400, headers: HEADERS });
  } catch (e) {
    return new Response(JSON.stringify({ tracks: [], total: 0, error: String((e && e.message) || e) }), { headers: HEADERS });
  }
}
