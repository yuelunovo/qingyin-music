/* EdgeOne Pages Function: /api/url?server=netease|tencent&id=<songId>
   直连官方接口解析播放直链。Cloudflare Worker 出口在国内常被重置，
   同源函数走 EdgeOne 节点稳定可用；返回 JSON {url, pic, lrc}。 */

var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

function safe(u) {
  return String(u || '').replace(/^http:\/\//, 'https://').replace(/\+/g, '%2B');
}

/* 音质档位 → 网易云 level（v1 端点原生支持，比老 br 端点更少触发风控） */
/* 降级链：无损→极高→高→标准；高→极高→标准；标准→标准→高 */
function levelChain(br) {
  if (br === 'standard') return ['standard', 'exhigh'];
  if (br === 'lossless') return ['lossless', 'exhigh', 'higher', 'standard'];
  return ['exhigh', 'higher', 'standard']; // high 及默认
}
var LEVEL_BR = { standard: 128000, higher: 320000, exhigh: 320000, lossless: 999000 };

async function neteaseUrl(id, br) {
  // 使用 v1 端点（/api/song/enhance/player/url/v1），歌词/封面同源接口同域可达，
  // 老端点 /player/url 在部分 EdgeOne 出口 IP 被风控，v1 更稳。
  // 按所选音质优先，失败逐级降级，保证能播。
  var levels = levelChain(br);
  for (var attempt = 0; attempt < 2; attempt++) {
    for (var i = 0; i < levels.length; i++) {
      try {
        var u = 'https://music.163.com/api/song/enhance/player/url/v1?ids=%5B' +
          encodeURIComponent(id) + '%5D&level=' + levels[i] + '&encodeType=mp3';
        var r = await fetch(u, { headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/' } });
        var d = await r.json();
        var item = d && d.data && d.data[0];
        if (item && item.url) {
          return { url: safe(item.url), br: item.br || LEVEL_BR[levels[i]] || 0 };
        }
      } catch (e) { /* 换下一档/下一次重试 */ }
    }
  }
  // 最后兜底：老端点（部分环境 v1 不可用）
  try {
    var old = 'https://music.163.com/api/song/enhance/player/url?ids=%5B' +
      encodeURIComponent(id) + '%5D&br=320000';
    var rr = await fetch(old, { headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/' } });
    var dd = await rr.json();
    var it = dd && dd.data && dd.data[0];
    if (it && it.url) return { url: safe(it.url), br: it.br || 320000 };
  } catch (e) {}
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
