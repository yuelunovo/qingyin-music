/* 临时诊断 v5：B站音频流防盗链测试 */
var HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36';
var BH = { 'User-Agent': UA, 'Referer': 'https://www.bilibili.com/' };

export async function onRequestGet() {
  var r = [];
  // 拿真实音频URL
  var pr = await fetch('https://api.bilibili.com/x/player/playurl?bvid=BV1y9yrzpE98&cid=43917380639&qn=64&fnval=16&fourk=0', { headers: BH });
  var pj = await pr.json();
  var audioUrl = pj.data.dash.audio[0].baseUrl;
  var durl = null;
  var pr2 = await fetch('https://api.bilibili.com/x/player/playurl?bvid=BV1y9yrzpE98&cid=43917380639&qn=64&fnval=0&fourk=0', { headers: BH });
  var pj2 = await pr2.json();
  durl = pj2.data.durl[0].url;

  async function headTest(name, url, headers) {
    var o = { name: name };
    try {
      var res = await fetch(url, { headers: headers, method: 'GET',
        headers: Object.assign({}, headers || {}, { Range: 'bytes=0-100' }) });
      o.status = res.status;
      o.ct = res.headers.get('content-type');
      o.cr = res.headers.get('content-range');
      o.len = res.headers.get('content-length');
      await res.arrayBuffer();
    } catch (e) { o.error = String((e && e.message) || e); }
    return o;
  }
  r.push(await headTest('audio-noref', audioUrl, {}));
  r.push(await headTest('audio-biliref', audioUrl, BH));
  r.push(await headTest('durl-noref', durl, {}));
  r.push(await headTest('durl-biliref', durl, BH));
  return new Response(JSON.stringify(r, null, 2), { headers: HEADERS });
}
