/* EdgeOne Pages Function: 酷我音乐（官方搜索 + 聚合解析，严格同名校验）
   /api/kuwo?a=search&q=<关键词>&p=<页>&n=<条数>
   /api/kuwo?a=url&id=<rid>&n=<歌名>&ar=<歌手>&al=<专辑>&br=<standard|high|lossless>
   搜索结果带 rid；播放时按歌名+歌手重新解析并校验，避免拿到伴奏/串歌。 */

var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
var HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'Access-Control-Allow-Origin': '*'
};

/* 酷我把 & 等字符做了双重转义：原始字节是 \\u0026，JSON 解析后残留成字面 "\u0026"。
   这里把字面 \uXXXX（含代理对）还原为真实字符，例："周杰伦\u0026那英" → "周杰伦&那英"。 */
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
  return decodeEscapes(String(s == null ? '' : s))
    .replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&#\d+;/g, ' ').trim();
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

/* 酷我 r.s 返回单引号 JS 字面量，不是 JSON。这里做一个有状态转换：
   只在字符串外给裸 key 加双引号、把单引号字符串换双引号，字符串内原样保留。 */
function parseKuwoLiteral(text) {
  var s = String(text || '').trim(), out = '', inStr = false, i = 0;
  function prevToken() {
    var j = out.length - 1;
    while (j >= 0 && /\s/.test(out.charAt(j))) j--;
    return j >= 0 ? out.charAt(j) : '';
  }
  while (i < s.length) {
    var ch = s.charAt(i);
    if (ch === '\\' && i + 1 < s.length) {
      var nx = s.charAt(i + 1);
      if (nx === "'") out += inStr ? "'" : "\\'";
      else if (nx === '"') out += inStr ? '\\"' : '"';
      else out += ch + nx;
      i += 2;
      continue;
    }
    if (ch === "'") { out += '"'; inStr = !inStr; i++; continue; }
    if (!inStr && /[A-Za-z_$]/.test(ch)) {
      var j = i;
      while (j < s.length && /[A-Za-z0-9_$]/.test(s.charAt(j))) j++;
      var word = s.slice(i, j);
      var p = prevToken();
      if (s.charAt(j) === ':' && (p === '{' || p === ',')) out += '"' + word + '"';
      else out += word;
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return JSON.parse(out);
}

function normalize(s) {
  return strip(s)
    .replace(/[（(【\[].*?[）)】\]]/g, '')
    .replace(/[\s\u3000·•\/、,，&+]/g, '')
    .toLowerCase();
}
function coreName(s) {
  return strip(s).replace(/[（(【\[《].*?[）)】\]》]/g, '').split(/[-—]/)[0].trim();
}
function sameSong(info, name, artist) {
  var gotRaw = String(info.song || info.name || '');
  var got = normalize(coreName(gotRaw));
  var want = normalize(coreName(name));
  if (!got || !want) return false;
  // 用户选的是普通版本时，聚合接口返回的伴奏/改编一律判为不匹配
  if (DERIVATIVE.test(gotRaw) && !DERIVATIVE.test(String(name || ''))) return false;
  if (got.indexOf(want) < 0 && want.indexOf(got) < 0) return false;
  if (artist) {
    var first = strip(artist).split(/[\/、,]/)[0];
    var ga = normalize(info.singer);
    var wa = normalize(first);
    // 酷我多歌手用 & 拼接；只要包含目标歌手即可。若上游没带歌手则不拦截。
    if (ga && wa && ga.indexOf(wa) < 0 && wa.indexOf(ga) < 0) return false;
  }
  return true;
}

/* 官方 r.s 搜索排序很差（伴奏/串烧/改编常排在原唱前），先过滤明显衍生版本，
   再用 oiapi 的「歌名+歌手」搜索补一个精确命中的原唱条目。 */
var DERIVATIVE = /(伴奏|KTV|纯音乐|纯音|无人声|karaoke|instrumental|消音|钢琴版|吉他版|弹唱|教学|教程|舞蹈|跳舞|DJ|Remix|混音|降调|升调|加速|慢速|sped|slowed|片段|串烧|演唱会|现场|Live版|翻唱|Cover|奥特曼|作业版|懒羊羊)/i;

async function kuwoSearch(q, page, n) {
  var tracks = [];
  var seen = {};

  // 1) 精确命中：oiapi 搜索模式直接返回同名同歌手的原唱元数据
  if (page === 1) {
    try {
      var exact = await oiapi(q, 7);
      if (exact && exact.song && matchesQuery(exact, q)) {
        var eid = String(exact.rid || '').replace(/^MUSIC_/, '');
        if (eid) {
          seen[normalize(exact.song) + '|' + normalize(exact.singer)] = 1;
          tracks.push({
            id: eid,
            n: strip(exact.song),
            a: strip(exact.singer),
            al: strip(exact.album),
            d: Math.round(Number(exact.time) || 0),
            s: 'kuwo',
            pic: exact.picture ? safe(exact.picture) : '',
            lrc: '',
            t: []
          });
        }
      }
    } catch (e) { /* 聚合接口抖动不影响官方搜索补充 */ }
  }

  // 2) 官方搜索补充：只留非衍生版本，且歌名/歌手至少一项与关键词相关
  var api = 'https://search.kuwo.cn/r.s?all=' + encodeURIComponent(q) +
    '&ft=music&itemset=web_2013&client=kt&pn=' + ((page - 1) * n) + '&rn=' + n +
    '&rformat=json&encoding=utf8';
  var r = await withTimeout(fetch(api, {
    headers: { 'User-Agent': UA, 'Referer': 'https://www.kuwo.cn/' }
  }), 12000);
  var d = parseKuwoLiteral(await r.text());
  var list = (d && d.abslist) || [];
  var firstWord = normalize(String(q || '').split(/\s+/)[0]);
  list.forEach(function (s) {
    var rid = String(s.MUSICRID || s.DC_TARGETID || '').replace(/^MUSIC_/, '');
    var name = strip(s.SONGNAME);
    var artist = strip(s.ARTIST || s.AARTIST);
    if (!rid || !name || DERIVATIVE.test(name)) return;
    if (firstWord && normalize(name).indexOf(firstWord) < 0 && normalize(artist).indexOf(firstWord) < 0) return;
    var k = normalize(name) + '|' + normalize(artist);
    if (seen[k]) return;
    seen[k] = 1;
    tracks.push({
      id: rid, n: name, a: artist, al: strip(s.ALBUM),
      d: Math.round(Number(s.DURATION) || 0), s: 'kuwo',
      pic: s.ARTISTPIC ? safe(s.ARTISTPIC) : '', lrc: '', t: []
    });
  });
  return { tracks: tracks.slice(0, n), total: tracks.length };
}

function matchesQuery(info, q) {
  var song = normalize(info.song || info.name);
  var artist = normalize(info.singer || info.artist);
  var query = normalize(q);
  var firstWord = normalize(String(q || '').trim().split(/\s+/)[0]);
  if (!song || !query) return false;
  if (query.indexOf(song) < 0 && song.indexOf(firstWord) < 0) return false;
  var words = String(q || '').trim().split(/\s+/);
  if (words.length > 1 && artist) {
    var wantArtist = normalize(words[words.length - 1]);
    if (wantArtist && artist.indexOf(wantArtist) < 0 && wantArtist.indexOf(artist) < 0) return false;
  }
  return true;
}

async function oiapi(key, br) {
  var u = 'https://oiapi.net/api/Kuwo?msg=' + encodeURIComponent(key) + '&n=1&br=' + br;
  var r = await withTimeout(fetch(u, { headers: { 'User-Agent': UA } }), 6000);
  var d = await r.json();
  return d && d.data && d.data.url ? d.data : null;
}

async function verifyAudio(url) {
  var r = await withTimeout(fetch(url, {
    headers: { 'Range': 'bytes=0-1023', 'Referer': 'https://www.kuwo.cn/', 'User-Agent': UA }
  }), 6000);
  if (r.status !== 200 && r.status !== 206) return false;
  var buf = await r.arrayBuffer();
  if (!buf || buf.byteLength < 4) return false;
  var b = new Uint8Array(buf);
  return /ID3|fLaC|OggS|RIFF/i.test(String.fromCharCode(b[0], b[1], b[2], b[3])) ||
    (b[0] === 0xff && (b[1] & 0xe0) === 0xe0);
}

function firstValid(tasks) {
  return new Promise(function (resolve, reject) {
    var left = tasks.length, lastErr = null, done = false;
    if (!left) return reject(new Error('无任务'));
    tasks.forEach(function (p) {
      Promise.resolve().then(function () { return p; }).then(function (v) {
        if (done) return;
        if (v && v.url) { done = true; resolve(v); }
        else if (--left === 0) { done = true; reject(lastErr || new Error('无直链')); }
      }, function (e) {
        lastErr = e;
        if (!done && --left === 0) { done = true; reject(e); }
      });
    });
  });
}

async function kuwoUrl(id, name, artist, br) {
  // oiapi 的 br 不是固定码率档位（同一数字对不同歌返回不同格式），实测 8 多为完整 FLAC，
  // 4 多为 MP3/OGG。v27.9.0：EdgeOne 海外出口访问 oiapi.net 很慢，原来 3 key × 4 档 = 12
  // 个并发请求要等最慢的回来，实测单此步 10.7s。压到 2 key × 2 档 = 4 个，且超时收紧。
  var order = br === 'lossless' ? [8, 4] : (br === 'standard' ? [4, 8] : [8, 4]);
  var first = strip(artist).split(/[\/、,]/)[0];
  // 去掉「(旧版)-原曲：…」这类尾巴，先用短歌名重新解析，成功率高很多
  var shortName = strip(name).replace(/[（(【\[《].*?[）)】\]》]/g, '').split(/[-—]/)[0].trim() || strip(name);
  var keys = [];
  if (shortName && first) keys.push(shortName + ' ' + first);
  if (shortName) keys.push(shortName);
  if (!keys.length) return null;
  var tasks = [];
  // 并行发出，谁先拿到「同名 + 音频字节有效」的直链就用谁
  for (var k = 0; k < keys.length; k++) {
    for (var i = 0; i < order.length; i++) {
      (function (key, bitrate) {
        tasks.push((async function () {
          var info = await oiapi(key, bitrate);
          if (!info || !sameSong(info, name, artist)) return null;
          var url = safe(info.url);
          if (!(await verifyAudio(url))) return null;
          return {
            url: url,
            br: Number(info.bitrate) ? Number(info.bitrate) * 1000 : ({ 8: 999000, 4: 320000 }[bitrate] || 128000),
            title: strip(info.song),
            artist: strip(info.singer),
            pic: info.picture ? safe(strip(info.picture)) : ''
          };
        })().catch(function () { return null; }));
      })(keys[k], order[i]);
    }
  }
  try { return await firstValid(tasks); } catch (e) { return null; }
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
      var data = await kuwoSearch(q, page, n);
      return new Response(JSON.stringify(data), { headers: HEADERS });
    }
    if (a === 'url') {
      var id = (url.searchParams.get('id') || '').trim();
      var name = (url.searchParams.get('n') || '').trim();
      var artist = (url.searchParams.get('ar') || '').trim();
      if (!id || !name) return new Response('{"error":"缺少 id 或歌名"}', { status: 400, headers: HEADERS });
      var br = (url.searchParams.get('br') || 'high').toLowerCase();
      var result = await kuwoUrl(id, name, artist, br);
      if (!result || !result.url) return new Response('{"error":"酷我未解析到同名直链"}', { headers: HEADERS });
      return new Response(JSON.stringify(result), { headers: HEADERS });
    }
    return new Response('{"error":"未知操作"}', { status: 400, headers: HEADERS });
  } catch (e) {
    return new Response(JSON.stringify({ tracks: [], total: 0, error: String((e && e.message) || e) }), { headers: HEADERS });
  }
}
