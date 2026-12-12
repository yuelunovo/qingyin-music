/* 临时诊断端点 v3：寻找 EdgeOne 出口可拿明文的方案 */
var HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

async function probe(name, url, opts) {
  var out = { name: name, url: url };
  try {
    var r = await fetch(url, opts);
    out.status = r.status;
    out.ct = r.headers.get('content-type') || '';
    var text = await r.text();
    out.len = text.length;
    try {
      var j = JSON.parse(text);
      var res = j.result;
      if (typeof res === 'string') { out.enc = true; out.encLen = res.length; }
      else if (res && res.songs) { out.songs = res.songs.length; out.first = res.songs[0] && res.songs[0].name; }
      else if (j.data && j.data.song) { out.songs = j.data.song.length || 1; out.first = j.data.song[0] && j.data.song[0].name; }
      else out.head = text.slice(0, 160);
    } catch (e) { out.head = text.slice(0, 160); }
  } catch (e) { out.error = String((e && e.message) || e); }
  return out;
}

export async function onRequestGet() {
  var r = [];
  var cy = encodeURIComponent('SAIKAI');
  // 1. 带网易云常用 Cookie 的 search
  r.push(await probe('163+cookie', 'https://music.163.com/api/search/get/web?s=' + cy + '&type=1&offset=0&limit=2',
    { headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/', 'Cookie': 'NMTID=001; os=pc; __csrf=' } }));
  // 2. weapi/cloudsearch (POST 需加密参数，测可达性即可)
  r.push(await probe('163-cloudsearch-api', 'https://music.163.com/api/cloudsearch/pc?s=' + cy + '&type=1&offset=0&limit=2',
    { headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/' } }));
  // 3. m.music 移动端接口
  r.push(await probe('m.music-search', 'https://m.music.163.com/mobile/search?keyword=' + cy,
    { headers: { 'User-Agent': UA } }));
  // 4. 公共聚合 API 候选
  r.push(await probe('meting-injahow', 'https://api.injahow.cn/meting/?type=search&id=' + cy));
  r.push(await probe('vkeys', 'https://api.vkeys.cn/v2/music/netease?word=' + cy));
  r.push(await probe('mutsumi', 'https://api.mtsumi.cn/netease/search?keywords=' + cy));
  return new Response(JSON.stringify(r, null, 2), { headers: HEADERS });
}
