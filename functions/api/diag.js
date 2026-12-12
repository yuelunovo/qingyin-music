/* 临时诊断 v3：B站拿cid的宽松端点 */
var HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
var BH = { 'User-Agent': UA, 'Referer': 'https://www.bilibili.com/' };

async function probe(name, url, opts) {
  var out = { name: name };
  try {
    var r = await fetch(url, opts);
    out.status = r.status;
    var text = await r.text();
    try { var j = JSON.parse(text); out.code = j.code; out.data = JSON.stringify(j.data).slice(0, 200); }
    catch (e) { out.head = text.slice(0, 120); }
  } catch (e) { out.error = String((e && e.message) || e); }
  return out;
}

export async function onRequestGet() {
  var r = [], bv = 'BV1y9yrzpE98';
  r.push(await probe('pagelist', 'https://api.bilibili.com/x/player/pagelist?bvid=' + bv, { headers: BH }));
  r.push(await probe('view-by-aid', 'https://api.bilibili.com/x/web-interface/view?aid=117677305633466', { headers: BH }));
  r.push(await probe('view-with-buvid', 'https://api.bilibili.com/x/web-interface/view?bvid=' + bv,
    { headers: Object.assign({}, BH, { 'Cookie': 'buvid3=' + Math.random().toString(36).slice(2) + 'infoc; buvid4=test' }) }));
  r.push(await probe('player-v2', 'https://api.bilibili.com/x/player/v2?bvid=' + bv + '&cid=0', { headers: BH }));
  r.push(await probe('playurl-by-aid', 'https://api.bilibili.com/x/player/playurl?avid=117677305633466&cid=0&qn=64&fnval=16', { headers: BH }));
  return new Response(JSON.stringify(r, null, 2), { headers: HEADERS });
}
