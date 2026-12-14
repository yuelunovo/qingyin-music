/* EdgeOne Pages Function: 同源媒体代理（仅白名单音源 CDN）
   /api/stream?url=<媒体直链>
   解决咪咕/酷我 CDN 无 CORS、B站图床防盗链 Referer 导致浏览器 403 的问题；
   音频透传 Range，供 IndexedDB 分段断点续传使用。 */

var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
var AUDIO_HEADERS = ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag', 'Last-Modified', 'Content-Disposition'];
var ERROR_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Access-Control-Allow-Origin': '*',
  'Cache-Control': 'no-store'
};

function allowed(host) {
  var h = String(host || '').toLowerCase();
  return /(^|\.)kuwo\.cn$/.test(h) || /(^|\.)migu\.cn$/.test(h) ||
    /(^|\.)musicapp\.migu\.cn$/.test(h) || /(^|\.)hdslb\.com$/.test(h) ||
    // 网易云音频 CDN：加入同源代理，让 WebView 极弱网下的分段缓存走同源稳定链路，
    // 不再直连跨域 CDN（CORS/重定向/TLS 在弱网 WebView 里是缓存必败的主因）。
    /(^|\.)music\.126\.net$/.test(h);
}
function refererFor(host) {
  if (/(^|\.)kuwo\.cn$/i.test(host)) return 'https://www.kuwo.cn/';
  if (/(^|\.)hdslb\.com$/i.test(host)) return 'https://www.bilibili.com/';
  if (/(^|\.)music\.126\.net$/i.test(host)) return 'https://music.163.com/';
  return 'https://y.migu.cn/';
}
function jsonError(msg, status) {
  return new Response(JSON.stringify({ error: msg }), { status: status || 400, headers: ERROR_HEADERS });
}

export async function onRequestGet(context) {
  var url = new URL(context.request.url);
  var target = url.searchParams.get('url') || '';
  var current;
  try { current = new URL(target); } catch (e) { return jsonError('非法 URL'); }
  if (!/^https?:$/.test(current.protocol) || !allowed(current.hostname)) return jsonError('音源域名未授权', 403);

  // 手动跟随重定向，每一跳都重新校验域名，避免白名单被 302 绕过
  var headers = { 'User-Agent': UA, 'Referer': refererFor(current.hostname) };
  var range = context.request.headers.get('Range');
  if (range) headers.Range = range;
  for (var i = 0; i < 4; i++) {
    var r = await fetch(current.toString(), { headers: headers, redirect: 'manual' });
    if (r.status >= 300 && r.status < 400 && r.headers.get('Location')) {
      var next = new URL(r.headers.get('Location'), current);
      if (!/^https?:$/.test(next.protocol) || !allowed(next.hostname)) return jsonError('重定向域名未授权', 403);
      current = next;
      headers.Referer = refererFor(current.hostname);
      continue;
    }
    if (!r.ok && r.status !== 206) return jsonError('上游 ' + r.status, 502);
    var out = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes' };
    AUDIO_HEADERS.forEach(function (h) {
      var v = r.headers.get(h);
      if (v) out[h] = v;
    });
    return new Response(r.body, { status: r.status, headers: out });
  }
  return jsonError('重定向次数过多', 502);
}
