/* 临时诊断：B站音源可达性 */
var HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
var BH = { 'User-Agent': UA, 'Referer': 'https://www.bilibili.com/' };

async function probe(name, url, opts) {
  var out = { name: name, url: url };
  try {
    var r = await fetch(url, opts);
    out.status = r.status;
    out.ct = r.headers.get('content-type') || '';
    var text = await r.text();
    out.len = text.length;
    try {
      var j = JSON.parse(text);
      out.code = j.code;
      if (j.data && j.data.result) out.sample = j.data.result.slice(0, 2).map(function (v) {
        return { title: v.title, bvid: v.bvid, aid: v.aid, author: v.author, dur: v.duration };
      });
      else out.head = text.slice(0, 200);
    } catch (e) { out.head = text.slice(0, 200); }
  } catch (e) { out.error = String((e && e.message) || e); }
  return out;
}

export async function onRequestGet() {
  var r = [];
  r.push(await probe('bili-search',
    'https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=' + encodeURIComponent('晴天 周杰伦') + '&page=1',
    { headers: BH }));
  r.push(await probe('bili-search-hot',
    'https://api.bilibili.com/x/web-interface/wbi/search/type?search_type=video&keyword=' + encodeURIComponent('孤勇者') + '&page=1',
    { headers: BH }));
  return new Response(JSON.stringify(r, null, 2), { headers: HEADERS });
}
