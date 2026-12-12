/* EdgeOne Pages Function: /api/search?q=<关键词>&p=<页>&n=<每页条数>
   同源搜索：直连网易云官方搜索接口，返回统一曲目数组。
   Cloudflare Worker 网关在国内常被重置，改由 EdgeOne 节点同源请求，稳定且无第三方限额。
   返回 { tracks: [{id,n,a,al,d,s,pic,t}], total } */

var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

function strip(s) {
  return String(s == null ? '' : s).replace(/<[^>]*>/g, '').trim();
}

var HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'Access-Control-Allow-Origin': '*'
};

export async function onRequestGet(context) {
  var url = new URL(context.request.url);
  var q = (url.searchParams.get('q') || '').trim();
  var page = Math.max(1, parseInt(url.searchParams.get('p') || '1', 10) || 1);
  var n = Math.min(100, Math.max(1, parseInt(url.searchParams.get('n') || '50', 10) || 50));
  if (!q) return new Response(JSON.stringify({ tracks: [], total: 0 }), { headers: HEADERS });

  var offset = (page - 1) * n;
  // 网易云搜索：必须用 /api/cloudsearch/pc。
  // /api/search/get/web 会对 EdgeOne 等数据中心出口 IP 返回 AES 加密串（反爬），
  // 导致 songs 解析为空；cloudsearch/pc 对同样出口返回明文，且可避开付费试听版排在首位。
  var api = 'https://music.163.com/api/cloudsearch/pc?s=' +
    encodeURIComponent(q) + '&type=1&offset=' + offset + '&limit=' + n;

  try {
    var r = await fetch(api, {
      headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/' }
    });
    var d = await r.json();
    // result 若是字符串说明命中网易云风控加密串，视为失败（前端会回退其它音源）
    if (d && typeof d.result === 'string') throw new Error('upstream challenge');
    var songs = (d && d.result && d.result.songs) || [];
    var total = (d && d.result && (d.result.songCount || d.result.total)) || songs.length;
    var tracks = songs.map(function (s) {
      // cloudsearch/pc 用 ar/al/dt；老 search/get/web 用 artists/album/duration，两者都兼容
      var artists = Array.isArray(s.ar) ? s.ar : (Array.isArray(s.artists) ? s.artists : []);
      var artist = artists.map(function (a) { return strip(a && a.name); }).filter(Boolean).join(' / ');
      var album = s.al || s.album || {};
      return {
        id: String(s.id),
        n: strip(s.name),
        a: artist,
        al: strip(album.name),
        d: Math.round((Number(s.dt != null ? s.dt : s.duration) || 0) / 1000),
        s: 'netease',
        pic: strip(album.picUrl).replace(/^http:\/\//, 'https://'),
        t: []
      };
    }).filter(function (t) { return t.id && t.n; });
    return new Response(JSON.stringify({ tracks: tracks, total: total }), { headers: HEADERS });
  } catch (e) {
    return new Response(JSON.stringify({ tracks: [], total: 0 }), { headers: HEADERS });
  }
}
