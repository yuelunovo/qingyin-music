/* EdgeOne Pages Function: /api/lyric?server=netease|tencent&id=<songId>
   直接对接官方歌词接口，绕开第三方 Meting 服务的每日调用限额。
   同源请求，无 CORS 问题；返回纯 LRC 文本。 */

var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

function base64ToUtf8(b64) {
  try {
    var bin = atob(String(b64).replace(/\s/g, ''));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  } catch (e) { return ''; }
}

async function neteaseLyric(id) {
  var u = 'https://music.163.com/api/song/lyric?id=' + encodeURIComponent(id) + '&lv=1&kv=1&tv=-1';
  var r = await fetch(u, { headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/' } });
  var d = await r.json();
  return (d && d.lrc && d.lrc.lyric) || '';
}

async function tencentLyric(id) {
  var u = 'https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=' +
    encodeURIComponent(id) + '&g_tk=5381&format=json&inCharset=utf-8&outCharset=utf-8' +
    '&notice=0&platform=yqq.json&needNewCode=0';
  var r = await fetch(u, { headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/' } });
  var d = await r.json();
  if (!d || d.retcode !== 0 || !d.lyric) return '';
  return base64ToUtf8(d.lyric);
}

export async function onRequestGet(context) {
  var url = new URL(context.request.url);
  var server = (url.searchParams.get('server') || 'tencent').toLowerCase();
  var id = (url.searchParams.get('id') || '').trim();
  var headers = {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'public, max-age=86400',
    'Access-Control-Allow-Origin': '*'
  };
  if (!id) return new Response('', { status: 400, headers: headers });
  try {
    var text = '';
    if (server === 'netease') text = await neteaseLyric(id);
    else if (server === 'tencent') text = await tencentLyric(id);
    return new Response(text, { headers: headers });
  } catch (e) {
    // 空文本让前端回退到 Meting，不把错误暴露给用户
    return new Response('', { headers: headers });
  }
}
