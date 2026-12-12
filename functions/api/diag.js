/* 临时诊断 v4：确认 url/lyric/pic 所用端点在 EdgeOne 出口是否明文 */
var HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
var H = { 'User-Agent': UA, 'Referer': 'https://music.163.com/' };

async function probe(name, url, opts) {
  var out = { name: name, status: 0 };
  try {
    var r = await fetch(url, opts);
    out.status = r.status;
    out.ct = r.headers.get('content-type') || '';
    var text = await r.text();
    out.len = text.length;
    try { var j = JSON.parse(text); out.head = JSON.stringify(j).slice(0, 220); }
    catch (e) { out.head = text.slice(0, 120); }
  } catch (e) { out.error = String((e && e.message) || e); }
  return out;
}

export async function onRequestGet() {
  var r = [], id = '357238182';
  r.push(await probe('url-v1', 'https://music.163.com/api/song/enhance/player/url/v1?ids=%5B' + id + '%5D&level=exhigh&encodeType=mp3', { headers: H }));
  r.push(await probe('url-old', 'https://music.163.com/api/song/enhance/player/url?ids=%5B' + id + '%5D&br=320000', { headers: H }));
  r.push(await probe('lyric', 'https://music.163.com/api/song/lyric?id=' + id + '&lv=1&kv=1&tv=-1', { headers: H }));
  r.push(await probe('detail', 'https://music.163.com/api/song/detail?ids=%5B' + id + '%5D', { headers: H }));
  return new Response(JSON.stringify(r, null, 2), { headers: HEADERS });
}
