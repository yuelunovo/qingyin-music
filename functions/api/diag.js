/* 临时诊断端点：/api/diag —— 排查 EdgeOne 出口对网易云接口的可达性。
   完成后删除。返回各目标的 HTTP 状态与响应体前 300 字符。 */
var HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

async function probe(name, url, opts) {
  var out = { name: name, url: url };
  try {
    var r = await fetch(url, opts);
    out.status = r.status;
    out.ct = r.headers.get('content-type') || '';
    var text = await r.text();
    out.len = text.length;
    out.head = text.slice(0, 300);
  } catch (e) {
    out.error = String((e && e.message) || e);
  }
  return out;
}

export async function onRequestGet() {
  var r = [];
  r.push(await probe('163-search-with-header',
    'https://music.163.com/api/search/get/web?s=SAIKAI&type=1&offset=0&limit=2',
    { headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/' } }));
  r.push(await probe('163-search-no-header',
    'https://music.163.com/api/search/get/web?s=SAIKAI&type=1&offset=0&limit=2'));
  r.push(await probe('163-suggest',
    'https://music.163.com/api/search/suggest/web?s=SAIKAI',
    { headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/' } }));
  r.push(await probe('example-com', 'https://example.com/'));
  return new Response(JSON.stringify(r, null, 2), { headers: HEADERS });
}
