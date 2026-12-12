/* EdgeOne Pages Function: /api/url?server=netease|tencent&id=<songId>
   直连官方接口解析播放直链。Cloudflare Worker 出口在国内常被重置，
   同源函数走 EdgeOne 节点稳定可用；返回 JSON {url, pic, lrc}。 */

var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

function safe(u) {
  return String(u || '').replace(/^http:\/\//, 'https://').replace(/\+/g, '%2B');
}

async function neteaseUrl(id) {
  var u = 'https://music.163.com/api/song/enhance/player/url?ids=%5B' +
    encodeURIComponent(id) + '%5D&br=320000';
  var r = await fetch(u, { headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/' } });
  var d = await r.json();
  var item = d && d.data && d.data[0];
  if (!item || !item.url) return null;
  // 只做直链这一件事：封面和歌词已有各自同源接口，不在这里串行拖慢关键路径
  return { url: safe(item.url) };
}

export async function onRequestGet(context) {
  var url = new URL(context.request.url);
  var server = (url.searchParams.get('server') || 'tencent').toLowerCase();
  var id = (url.searchParams.get('id') || '').trim();
  var headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  };
  if (!id) return new Response('{"error":"缺少 id"}', { status: 400, headers: headers });
  try {
    var result = server === 'netease' ? await neteaseUrl(id) : null;
    if (!result || !result.url) return new Response('{"error":"同源未解析到直链"}', { status: 200, headers: headers });
    return new Response(JSON.stringify(result), { headers: headers });
  } catch (e) {
    return new Response('{"error":"解析失败"}', { status: 200, headers: headers });
  }
}
