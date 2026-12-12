/* 临时诊断 v4：B站 playurl 拿音频流（用真实cid） */
var HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
var BH = { 'User-Agent': UA, 'Referer': 'https://www.bilibili.com/', 'Cookie': 'buvid3=ABCDEF12-3456-7890-ABCD-EF1234567890infoc' };

async function probe(name, url, opts) {
  var out = { name: name };
  try {
    var r = await fetch(url, opts);
    out.status = r.status;
    var text = await r.text();
    try {
      var j = JSON.parse(text);
      out.code = j.code;
      if (j.data && j.data.dash) {
        var a = j.data.dash.audio || [];
        out.dash = { dur: j.data.dash.duration, audioCnt: a.length,
          url0: a[0] ? a[0].baseUrl.slice(0, 110) : null,
          backup: a[0] ? a[0].backupUrl && a[0].backupUrl[0].slice(0, 80) : null };
      } else if (j.data && j.data.durl) {
        out.durl = { cnt: j.data.durl.length, size: j.data.durl[0].size, url0: j.data.durl[0].url.slice(0, 110) };
      } else out.head = text.slice(0, 150);
    } catch (e) { out.head = text.slice(0, 150); }
  } catch (e) { out.error = String((e && e.message) || e); }
  return out;
}

export async function onRequestGet() {
  var r = [], bv = 'BV1y9yrzpE98', cid = '43917380639';
  r.push(await probe('playurl-dash-cookie',
    'https://api.bilibili.com/x/player/playurl?bvid=' + bv + '&cid=' + cid + '&qn=64&fnval=16&fourk=0', { headers: BH }));
  r.push(await probe('playurl-durl-cookie',
    'https://api.bilibili.com/x/player/playurl?bvid=' + bv + '&cid=' + cid + '&qn=64&fnval=0&fourk=0', { headers: BH }));
  r.push(await probe('playurl-dash-nocookie',
    'https://api.bilibili.com/x/player/playurl?bvid=' + bv + '&cid=' + cid + '&qn=64&fnval=16&fourk=0',
    { headers: { 'User-Agent': UA, 'Referer': 'https://www.bilibili.com/' } }));
  return new Response(JSON.stringify(r, null, 2), { headers: HEADERS });
}
