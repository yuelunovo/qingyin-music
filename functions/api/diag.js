/* 临时诊断 v2：B站 cid/playurl/音频流 */
var HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
var BH = { 'User-Agent': UA, 'Referer': 'https://www.bilibili.com/' };

async function probe(name, url, opts) {
  var out = { name: name, url: url };
  try {
    var r = await fetch(url, opts);
    out.status = r.status;
    out.ct = r.headers.get('content-type') || '';
    if (opts && opts.method === 'HEAD') { out.headHeaders = { loc: r.headers.get('location'), cl: r.headers.get('content-length') }; return out; }
    var text = await r.text();
    out.len = text.length;
    try {
      var j = JSON.parse(text);
      out.code = j.code;
      if (j.data && j.data.bvid) out.cid = j.data.cid;
      else if (j.data && j.data.dash) {
        out.dash = { dur: j.data.dash.duration, audioCnt: (j.data.dash.audio || []).length,
          audioBaseUrl: j.data.dash.audio && j.data.dash.audio[0] ? j.data.dash.audio[0].baseUrl.slice(0, 130) : null,
          hasDurl: !!j.data.durl, durlSize: j.data.durl && j.data.durl.length };
      } else out.head = text.slice(0, 200);
    } catch (e) { out.head = text.slice(0, 200); }
  } catch (e) { out.error = String((e && e.message) || e); }
  return out;
}

export async function onRequestGet() {
  var r = [], bvid = 'BV1y9yrzpE98'; // 孤勇者原版
  // 通过 view 接口拿 cid
  var view = await probe('view-cid', 'https://api.bilibili.com/x/web-interface/view?bvid=' + bvid, { headers: BH });
  r.push(view);
  var cid = view.cid;
  if (cid) {
    // dash 音流（fnval=16 音视分离）
    r.push(await probe('playurl-dash',
      'https://api.bilibili.com/x/player/playurl?bvid=' + bvid + '&cid=' + cid + '&qn=64&fnval=16&fourk=0',
      { headers: BH }));
    // durl 合并流（fnval=1）
    r.push(await probe('playurl-durl',
      'https://api.bilibili.com/x/player/playurl?bvid=' + bvid + '&cid=' + cid + '&qn=64&fnval=1&fourk=0',
      { headers: BH }));
  }
  return new Response(JSON.stringify(r, null, 2), { headers: HEADERS });
}
