/* EdgeOne Pages Function: /api/pic?server=netease|tencent&id=<songId|albummid>
   同源封面代理：直连官方接口，绕开 Meting 的每日调用限额。 */

var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

export async function onRequestGet(context) {
  var url = new URL(context.request.url);
  var server = (url.searchParams.get('server') || 'tencent').toLowerCase();
  var id = (url.searchParams.get('id') || '').trim();
  var headers = { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=604800' };
  if (!id) return new Response('', { status: 400, headers: headers });

  try {
    var imageUrl = '';
    if (server === 'netease' && /^\d+$/.test(id)) {
      var detail = await fetch('https://music.163.com/api/song/detail?ids=%5B' + id + '%5D',
        { headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/' } });
      var d = await detail.json();
      var song = d && d.songs && d.songs[0];
      imageUrl = (song && song.album && song.album.picUrl) || '';
    } else if (server === 'tencent' && /^[A-Za-z0-9]+$/.test(id)) {
      imageUrl = 'https://y.qq.com/music/photo_new/T002R300x300M000' + id + '.jpg';
    }
    if (!imageUrl) return new Response('', { status: 404, headers: headers });
    // 网易云完整封面约 350KB，缩略仅 11KB；代理端也做一次压缩，给没有直链的旧客户端兜底
    if (/music\.126\.net/i.test(imageUrl)) {
      imageUrl += (imageUrl.indexOf('?') < 0 ? '?' : '&') + 'param=300y300';
    }

    var img = await fetch(imageUrl, { headers: { 'User-Agent': UA, 'Referer': server === 'netease' ? 'https://music.163.com/' : 'https://y.qq.com/' } });
    if (!img.ok) return new Response('', { status: 404, headers: headers });
    return new Response(img.body, {
      status: 200,
      headers: {
        'Content-Type': img.headers.get('content-type') || 'image/jpeg',
        'Cache-Control': 'public, max-age=604800',
        'Access-Control-Allow-Origin': '*'
      }
    });
  } catch (e) {
    return new Response('', { status: 404, headers: headers });
  }
}
