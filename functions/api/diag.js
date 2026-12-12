/* 临时诊断 v5：测 EdgeOne 出口 POST 直链端点 */
var HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36';

async function probe(name, fn) {
  var out = { name: name };
  try { out.data = await fn(); } catch (e) { out.error = String((e && e.message) || e); }
  return out;
}

export async function onRequestGet() {
  var r = [], id = '3336080601';
  r.push(await probe('POST-old', async function () {
    var res = await fetch('https://music.163.com/api/song/enhance/player/url', {
      method: 'POST',
      headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'ids=%5B' + id + '%5D&br=320000&csrf_token='
    });
    var t = await res.text();
    return { status: res.status, head: t.slice(0, 260) };
  }));
  r.push(await probe('POST-v1', async function () {
    var res = await fetch('https://music.163.com/api/song/enhance/player/url/v1', {
      method: 'POST',
      headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'ids=%5B' + id + '%5D&level=exhigh&encodeType=mp3&csrf_token='
    });
    var t = await res.text();
    return { status: res.status, head: t.slice(0, 260) };
  }));
  r.push(await probe('POST-old-cookie', async function () {
    var res = await fetch('https://music.163.com/api/song/enhance/player/url', {
      method: 'POST',
      headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/', 'Content-Type': 'application/x-www-form-urlencoded', 'Cookie': 'os=pc; NMTID=001' },
      body: 'ids=%5B' + id + '%5D&br=128000&csrf_token='
    });
    var t = await res.text();
    return { status: res.status, head: t.slice(0, 260) };
  }));
  return new Response(JSON.stringify(r, null, 2), { headers: HEADERS });
}
