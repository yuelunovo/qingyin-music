/**
 * 轻音 · Cloudflare Worker 音频代理
 *
 * 作用：HTTPS 页面通过它下载音频存到浏览器，绕过浏览器的混合内容限制。
 * 在线播放不需要它，只有「缓存歌曲 / 断网听」需要。
 *
 * 部署：Cloudflare Dashboard → Workers & Pages → Create Worker →
 *       Deploy 后点 “Edit code” → 清空默认代码 → 粘贴本文件 → Deploy
 */

// 安全白名单：只允许代理已知音频源，避免 Worker 被当作通用代理滥用
function allowedHost(host) {
  return host === 'api.injahow.cn' ||          // Meting 入口（会 302 到 CDN）
         host.endsWith('.tc.qq.com') ||        // QQ 音乐音频 CDN
         host.endsWith('.music.126.net');      // 网易云音频 CDN（备用）
}

var CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
  'Cache-Control': 'public, max-age=14400'
};

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    var url = new URL(request.url);
    var target = url.searchParams.get('url');
    if (!target) {
      return new Response('Missing url parameter', { status: 400, headers: CORS });
    }

    try {
      var parsed = new URL(target);
      if (!allowedHost(parsed.hostname)) {
        return new Response('Forbidden host', { status: 403, headers: CORS });
      }
    } catch (e) {
      return new Response('Invalid url', { status: 400, headers: CORS });
    }

    var headers = new Headers();
    var range = request.headers.get('Range');
    if (range) headers.set('Range', range);
    headers.set('User-Agent', 'Mozilla/5.0');

    try {
      // Worker 运行在云端，不受浏览器混合内容策略限制，会自动跟随 302 到音频 CDN
      var upstream = await fetch(target, { headers: headers, redirect: 'follow' });

      var out = new Headers(CORS);
      ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag', 'Last-Modified'].forEach(function (h) {
        var v = upstream.headers.get(h);
        if (v) out.set(h, v);
      });

      return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: out
      });
    } catch (e) {
      return new Response('Upstream error: ' + (e && e.message), { status: 502, headers: CORS });
    }
  }
};
