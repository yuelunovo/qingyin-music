/* EdgeOne Pages Function: /api/lyric
   server=netease&id=      网易云官方歌词
   server=kuwo&id=         酷我官方歌词（lrclist → LRC）
   server=tencent&id=      QQ音乐官方歌词
   server=auto&n=&a=       按歌名+歌手在网易云精确匹配后取词（B站/酷我无同源歌词时的兜底）
   同源请求，无 CORS 问题；返回纯 LRC 文本。 */

var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

function base64ToUtf8(b64) {
  try {
    var bin = atob(String(b64).replace(/\s/g, ''));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  } catch (e) { return ''; }
}

function norm(s) {
  return String(s == null ? '' : s).toLowerCase()
    .replace(/[\s\u3000]/g, '')
    .replace(/[（(【\[《][^）)】\]》]*[）)】\]》]/g, '')
    .replace(/[^\u4e00-\u9fa5a-z0-9]/g, '');
}

async function neteaseLyric(id) {
  var u = 'https://music.163.com/api/song/lyric?id=' + encodeURIComponent(id) + '&lv=1&kv=1&tv=-1';
  var r = await fetch(u, { headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/' } });
  var d = await r.json();
  return (d && d.lrc && d.lrc.lyric) || '';
}

/* 酷我官方 H5 歌词：data.lrclist[] = {lineLyric, time(秒)} → LRC。
   偶发返回 data=null（上游限流），调用方会回退 auto。 */
async function kuwoLyric(id) {
  // 酷我 H5 偶发返回 data=null（实测约 40% 概率），带随机参数重试 3 次。
  // 前端歌词有 IndexedDB 缓存，成功一次后本地永久可用，故重试成本可接受。
  var list = [];
  for (var attempt = 0; attempt < 3 && !list.length; attempt++) {
    try {
      var u = 'https://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId=' + encodeURIComponent(id) +
        '&_=' + Date.now() + attempt;
      var r = await fetch(u, { headers: { 'User-Agent': UA, 'Referer': 'https://www.kuwo.cn/' } });
      var d = await r.json();
      list = (d && d.data && d.data.lrclist) || [];
    } catch (e) { /* 重试 */ }
  }
  if (!list.length) return '';
  return list.map(function (x) {
    var sec = Number(x.time) || 0;
    var mm = Math.floor(sec / 60);
    var ss = (sec % 60).toFixed(2);
    if (ss.length < 5) ss = '0' + ss;
    return '[' + String(mm).padStart(2, '0') + ':' + ss + ']' + String(x.lineLyric || '');
  }).join('\n');
}

async function tencentLyric(id) {
  var u = 'https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=' +
    encodeURIComponent(id) + '&g_tk=5381&format=json&inCharset=utf-8&outCharset=utf-8' +
    '&notice=0&platform=yqq.json&needNewCode=0';
  var r = await fetch(u, { headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/' } });
  var d = await r.json();
  if (!d || d.retcode !== 0 || !d.lyric) return '';
  return base64ToUtf8(d.lyric);
}

/* 按歌名+歌手在网易云搜索，取最精确匹配的 id 再取词。
   严格匹配：歌名须包含查询词、歌手须匹配（若有），避免"同名不同曲"串歌词。
   仅作 B站/酷我无同源歌词时的兜底，宁可不显示也不串歌。 */
async function matchAndLyric(name, artist) {
  var q = artist ? (name + ' ' + artist) : name;
  var api = 'https://music.163.com/api/cloudsearch/pc?s=' +
    encodeURIComponent(q) + '&type=1&offset=0&limit=10';
  var r = await fetch(api, { headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/' } });
  var d = await r.json();
  if (!d || typeof d.result === 'string') return '';  // 风控加密串
  var songs = (d.result && d.result.songs) || [];
  if (!songs.length) return '';
  var target = norm(name), wantArtist = norm(artist);
  var pick = null, i, s, sn, sa;
  // 第一轮：歌名精确包含 + 歌手命中
  for (i = 0; i < songs.length; i++) {
    s = songs[i];
    sn = norm(s.name);
    var ar = Array.isArray(s.ar) ? s.ar : (Array.isArray(s.artists) ? s.artists : []);
    sa = ar.map(function (a) { return norm(a && a.name); }).join('');
    if (sn.indexOf(target) >= 0 &&
        (!wantArtist || sa.indexOf(wantArtist) >= 0 || wantArtist.indexOf(sa) >= 0)) {
      pick = s; break;
    }
  }
  // 第二轮：仅歌名精确命中（歌手写成别名/英文名时）
  if (!pick) {
    for (i = 0; i < songs.length; i++) {
      if (norm(songs[i].name).indexOf(target) >= 0) { pick = songs[i]; break; }
    }
  }
  return pick ? neteaseLyric(pick.id) : '';
}

export async function onRequestGet(context) {
  var url = new URL(context.request.url);
  var server = (url.searchParams.get('server') || 'tencent').toLowerCase();
  var id = (url.searchParams.get('id') || '').trim();
  var name = (url.searchParams.get('n') || '').trim();
  var artist = (url.searchParams.get('a') || '').trim();
  var headers = {
    'Content-Type': 'text/plain; charset=utf-8',
    'Access-Control-Allow-Origin': '*'
  };
  try {
    var text = '';
    if (server === 'netease' && id) text = await neteaseLyric(id);
    else if (server === 'kuwo' && id) text = await kuwoLyric(id);
    else if (server === 'tencent' && id) text = await tencentLyric(id);
    else if (server === 'auto' && name) text = await matchAndLyric(name, artist);
    // 关键：只有拿到歌词才允许 CDN 长缓存。空响应若被缓存 24h，
    // 上游一次抖动会让所有用户一天都看不到歌词（酷我 H5 偶发返回 null）。
    headers['Cache-Control'] = text ? 'public, max-age=86400' : 'no-store';
    return new Response(text, { headers: headers });
  } catch (e) {
    // 空文本让前端回退到 Meting，不把错误暴露给用户
    headers['Cache-Control'] = 'no-store';
    return new Response('', { headers: headers });
  }
}
