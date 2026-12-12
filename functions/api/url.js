/* EdgeOne Pages Function: /api/url?server=netease|tencent&id=<songId>
   直连官方接口解析播放直链。Cloudflare Worker 出口在国内常被重置，
   同源函数走 EdgeOne 节点稳定可用；返回 JSON {url, pic, lrc}。 */

var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

function safe(u) {
  return String(u || '').replace(/^http:\/\//, 'https://').replace(/\+/g, '%2B');
}

/* 音质档位：standard=128k, high=320k, lossless=999k(无损，需会员则自动降级) */
function bitrateChain(br) {
  if (br === 'standard') return [128000, 128000];
  if (br === 'lossless') return [999000, 320000, 128000];
  return [320000, 128000]; // high 及默认
}

async function neteaseUrl(id, br) {
  // 按所选音质优先请求，失败逐级降级到更低码率，保证能播。
  // 网易云偶发返回混淆串/超时，整条链做两次尝试提高命中率。
  var bits = bitrateChain(br);
  for (var attempt = 0; attempt < 2; attempt++) {
    for (var i = 0; i < bits.length; i++) {
      try {
        var u = 'https://music.163.com/api/song/enhance/player/url?ids=%5B' +
          encodeURIComponent(id) + '%5D&br=' + bits[i];
        var r = await fetch(u, { headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/' } });
        var d = await r.json();
        var item = d && d.data && d.data[0];
        if (item && item.url) {
          // 告知客户端实际拿到的码率，便于显示"无损不可用已降级"
          return { url: safe(item.url), br: item.br || bits[i] };
        }
      } catch (e) { /* 换下一档/下一次重试 */ }
    }
  }
  return null;
}

export async function onRequestGet(context) {
  var url = new URL(context.request.url);
  var server = (url.searchParams.get('server') || 'tencent').toLowerCase();
  var id = (url.searchParams.get('id') || '').trim();
  var br = (url.searchParams.get('br') || 'high').toLowerCase();
  var headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  };
  if (!id) return new Response('{"error":"缺少 id"}', { status: 400, headers: headers });
  try {
    var result = server === 'netease' ? await neteaseUrl(id, br) : null;
    if (!result || !result.url) return new Response('{"error":"同源未解析到直链"}', { status: 200, headers: headers });
    return new Response(JSON.stringify(result), { headers: headers });
  } catch (e) {
    return new Response('{"error":"解析失败"}', { status: 200, headers: headers });
  }
}
