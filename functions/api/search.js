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
  // 网易云搜索：type=1 单曲，limit 最大 100
  var api = 'https://music.163.com/api/search/get/web?s=' +
    encodeURIComponent(q) + '&type=1&offset=' + offset + '&limit=' + n;

  try {
    var r = await fetch(api, {
      headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/' }
    });
    var d = await r.json();
    var songs = (d && d.result && d.result.songs) || [];
    var total = (d && d.result && d.result.songCount) || songs.length;
    var tracks = songs.map(function (s) {
      var artists = Array.isArray(s.artists) ? s.artists : [];
      var artist = artists.map(function (a) { return strip(a.name); }).filter(Boolean).join(' / ');
      var album = s.album || {};
      return {
        id: String(s.id),
        n: strip(s.name),
        a: artist,
        al: strip(album.name),
        d: Math.round((Number(s.duration) || 0) / 1000),
        s: 'netease',
        pic: strip(album.picUrl),
        t: []
      };
    }).filter(function (t) { return t.id && t.n; });
    return new Response(JSON.stringify({ tracks: tracks, total: total }), { headers: HEADERS });
  } catch (e) {
    return new Response(JSON.stringify({ tracks: [], total: 0 }), { headers: HEADERS });
  }
}
