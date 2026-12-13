/* EdgeOne Pages Function: /api/url?server=netease|tencent&id=<songId>
   直连官方接口解析播放直链。Cloudflare Worker 出口在国内常被重置，
   同源函数走 EdgeOne 节点稳定可用；返回 JSON {url, pic, lrc}。 */

var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
var WORKER = 'https://cache.yuelunovo.dpdns.org';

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
  // 关键：网易云对所有直链端点在 EdgeOne 出口均返回 code:404 url:null（GET/POST/带Cookie 都实测无效），
  // 而 Cloudflare Worker 出口的 POST 老端点能拿到真实直链。优先经 Worker 网关解析，
  // 前端仍只请求同源 /api/url，Worker 国内可达且只作服务端上游，波动时再回退 EdgeOne 直连。
  // v27.9.0：Worker 明确返回 error（VIP/版权限制）说明该 id 就是无直链，重试只会白等 ~4-5s；
  // 只在真正网络异常时才重试一次，且超时从 15s 降到 8s。
  var workerNetworkErr = false;
  for (var wa = 0; wa < 2; wa++) {
    try {
      var w = await fetch(WORKER + '/?a=url&server=netease&id=' + encodeURIComponent(id) + '&br=' + encodeURIComponent(br), {
        headers: { 'User-Agent': UA }, signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined
      });
      var wd = await w.json();
      if (wd && wd.url) return { url: safe(wd.url), br: wd.br || LEVEL_BR[br] || 320000 };
      // 明确无直链：不再重试，直接进 EdgeOne 直连兜底
      if (wd && wd.error) break;
    } catch (e) { workerNetworkErr = true; }
    if (!workerNetworkErr) break;
    workerNetworkErr = false;
  }

  // EdgeOne 直连兜底：按所选音质逐级降级（部分 id/出口仍可能成功）
  var levels = levelChain(br);
  var brs = levels.map(function (lv) { return LEVEL_BR[lv] || 128000; });
  for (var attempt = 0; attempt < 2; attempt++) {
    for (var i = 0; i < brs.length; i++) {
      try {
        var r = await fetch('https://music.163.com/api/song/enhance/player/url', {
          method: 'POST',
          headers: {
            'User-Agent': UA,
            'Referer': 'https://music.163.com/',
            'Content-Type': 'application/x-www-form-urlencoded'
          },
          body: 'ids=%5B' + encodeURIComponent(id) + '%5D&br=' + brs[i] + '&csrf_token='
        });
        var d = await r.json();
        var item = d && d.data && d.data[0];
        if (item && item.url) {
          return { url: safe(item.url), br: item.br || brs[i] };
        }
      } catch (e) { /* 换下一档/下一次重试 */ }
    }
  }
  // 兜底：v1 端点（GET，部分 id 可用）
  for (var j = 0; j < levels.length; j++) {
    try {
      var u = 'https://music.163.com/api/song/enhance/player/url/v1?ids=%5B' +
        encodeURIComponent(id) + '%5D&level=' + levels[j] + '&encodeType=mp3';
      var rr = await fetch(u, { headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/' } });
      var dd = await rr.json();
      var it = dd && dd.data && dd.data[0];
      if (it && it.url) return { url: safe(it.url), br: it.br || LEVEL_BR[levels[j]] || 0 };
    } catch (e) {}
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
