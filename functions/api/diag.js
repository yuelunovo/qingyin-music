/* 临时诊断端点 v2：排查网易云加密响应与候选源 */
var HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
var H = { 'User-Agent': UA, 'Referer': 'https://music.163.com/' };

async function probe(name, url, opts) {
  var out = { name: name, url: url };
  try {
    var r = await fetch(url, opts);
    out.status = r.status;
    out.ct = r.headers.get('content-type') || '';
    var text = await r.text();
    out.len = text.length;
    // 尽量解析出 result 字段判断明文/密文
    try {
      var j = JSON.parse(text);
      var res = j.result;
      out.resultType = typeof res;
      if (typeof res === 'string') { out.encLen = res.length; out.encHead = res.slice(0, 64); out.fullEnc = res; }
      else if (res && res.songs) { out.songs = res.songs.length; out.first = res.songs[0] && res.songs[0].name; }
      else { out.keys = Object.keys(j); out.head = text.slice(0, 150); }
    } catch (e) { out.head = text.slice(0, 150); }
  } catch (e) {
    out.error = String((e && e.message) || e);
  }
  return out;
}

export async function onRequestGet() {
  var r = [];
  r.push(await probe('music.163 https', 'https://music.163.com/api/search/get/web?s=SAIKAI&type=1&offset=0&limit=2', { headers: H }));
  r.push(await probe('api.music.163 https', 'https://api.music.163.com/api/search/get/web?s=SAIKAI&type=1&offset=0&limit=2', { headers: H }));
  r.push(await probe('music.163 http', 'http://music.163.com/api/search/get/web?s=SAIKAI&type=1&offset=0&limit=2', { headers: H }));
  r.push(await probe('QQ soso', 'https://c.y.qq.com/soso/fcgi-bin/client_search_cp?w=SAIKAI&format=json&n=2&p=1', { headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/' } }));
  return new Response(JSON.stringify(r, null, 2), { headers: HEADERS });
}
