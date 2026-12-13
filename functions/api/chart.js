/* EdgeOne Pages Function: /api/chart?limit=12
   实时抓网易云官方榜单（热歌榜 + 飙升榜），交错去重后返回统一曲目数组。
   前端按 ISO 周缓存，一周只更新一次；这里只做源头抓取与简短 CDN 缓存。
   返回 { tracks: [{id,n,a,al,d,s,pic,t}], at } */

var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

var HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'public, max-age=3600',
  'Access-Control-Allow-Origin': '*'
};

function strip(s) {
  return String(s == null ? '' : s).replace(/<[^>]*>/g, '').trim();
}

function mapTrack(s) {
  var artists = Array.isArray(s.artists) ? s.artists : (Array.isArray(s.ar) ? s.ar : []);
  var artist = artists.map(function (a) { return strip(a && a.name); }).filter(Boolean).join(' / ');
  var album = s.album || s.al || {};
  return {
    id: String(s.id),
    n: strip(s.name),
    a: artist,
    al: strip(album.name),
    d: Math.round((Number(s.duration != null ? s.duration : s.dt) || 0) / 1000),
    s: 'netease',
    pic: strip(album.picUrl).replace(/^http:\/\//, 'https://'),
    t: []
  };
}

export async function onRequestGet(context) {
  var url = new URL(context.request.url);
  var limit = Math.min(30, Math.max(1, parseInt(url.searchParams.get('limit') || '12', 10) || 12));

  // 3778678 热歌榜（周热度）+ 19723756 飙升榜（本周上升），交错后更能代表"本周热门"
  var ids = ['3778678', '19723756'];
  var lists = [];
  try {
    lists = await Promise.all(ids.map(async function (id) {
      try {
        var r = await fetch('https://music.163.com/api/playlist/detail?id=' + id, {
          headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/' }
        });
        var d = await r.json();
        // 命中风控时 result 会是加密字符串，直接当作该榜单不可用
        if (!d || typeof d.result === 'string') return [];
        return (d.result && d.result.tracks) || [];
      } catch (e) { return []; }
    }));
  } catch (e) {
    lists = [];
  }

  // 两个榜单按名次交错：热1、飙1、热2、飙2……避免一个榜单占满前 12 首
  var mixed = [];
  var max = 0;
  lists.forEach(function (l) { if (l.length > max) max = l.length; });
  for (var i = 0; i < max; i++) {
    lists.forEach(function (l) { if (l[i]) mixed.push(l[i]); });
  }

  var seen = {};
  var tracks = [];
  for (var j = 0; j < mixed.length && tracks.length < limit; j++) {
    var s = mixed[j];
    if (!s || !s.id || seen[s.id]) continue;
    seen[s.id] = 1;
    var t = mapTrack(s);
    if (t.id && t.n) tracks.push(t);
  }

  return new Response(JSON.stringify({ tracks: tracks, at: Date.now() }), { headers: HEADERS });
}
