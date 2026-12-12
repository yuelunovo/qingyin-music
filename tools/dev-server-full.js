/* 本地全功能测试服务器：静态文件 + 模拟 EdgeOne Functions(/api/search|url|lyric|pic)
   仅用于本地无代理实测，线上由 EdgeOne Pages Functions 提供相同接口。 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.argv[2] || 8125);
const ROOT = path.resolve(__dirname, '..');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
const CORS = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };

function strip(s) { return String(s == null ? '' : s).replace(/<[^>]*>/g, '').trim(); }

async function api(req, res, u) {
  const q = u.searchParams;
  const json = (obj) => { res.writeHead(200, { ...CORS, 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
  try {
    if (u.pathname === '/api/search') {
      const kw = (q.get('q') || '').trim();
      const page = Math.max(1, parseInt(q.get('p') || '1', 10) || 1);
      const n = Math.min(100, parseInt(q.get('n') || '50', 10) || 50);
      if (!kw) return json({ tracks: [], total: 0 });
      const api = 'https://music.163.com/api/search/get/web?s=' + encodeURIComponent(kw) + '&type=1&offset=' + ((page - 1) * n) + '&limit=' + n;
      const r = await fetch(api, { headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/' } });
      const d = await r.json();
      const songs = (d && d.result && d.result.songs) || [];
      const total = (d && d.result && d.result.songCount) || songs.length;
      const tracks = songs.map((s) => ({
        id: String(s.id), n: strip(s.name),
        a: (s.artists || []).map((x) => strip(x.name)).filter(Boolean).join(' / '),
        al: strip((s.album || {}).name), d: Math.round((Number(s.duration) || 0) / 1000),
        s: 'netease', pic: strip((s.album || {}).picUrl), t: []
      })).filter((t) => t.id && t.n);
      return json({ tracks, total });
    }
    if (u.pathname === '/api/url') {
      const id = (q.get('id') || '').trim();
      const qbr = (q.get('br') || 'high').toLowerCase();
      const chain = qbr === 'standard' ? [128000, 128000] : qbr === 'lossless' ? [999000, 320000, 128000] : [320000, 128000];
      for (const br of chain) {
        try {
          const r = await fetch('https://music.163.com/api/song/enhance/player/url?ids=%5B' + id + '%5D&br=' + br, { headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/' } });
          const d = await r.json();
          const item = d && d.data && d.data[0];
          if (item && item.url) return json({ url: String(item.url).replace(/^http:\/\//, 'https://').replace(/\+/g, '%2B') });
        } catch (e) {}
      }
      return json({ error: '同源未解析到直链' });
    }
    if (u.pathname === '/api/lyric') {
      const id = (q.get('id') || '').trim();
      const r = await fetch('https://music.163.com/api/song/lyric?id=' + id + '&lv=1&kv=1&tv=-1', { headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/' } });
      const d = await r.json();
      return json({ lyric: (d && d.lrc && d.lrc.lyric) || '' });
    }
    if (u.pathname === '/api/pic') {
      const id = (q.get('id') || '').trim();
      const r = await fetch('https://music.163.com/api/song/detail?ids=%5B' + id + '%5D', { headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/' } });
      const d = await r.json();
      const song = d && d.songs && d.songs[0];
      const pic = (song && song.album && song.album.picUrl) || '';
      if (!pic) { res.writeHead(404); return res.end(); }
      const img = await fetch(pic, { headers: { 'User-Agent': UA } });
      res.writeHead(200, { 'Content-Type': img.headers.get('content-type') || 'image/jpeg', 'Cache-Control': 'public, max-age=604800' });
      return res.end(Buffer.from(await img.arrayBuffer()));
    }
  } catch (e) {
    return json({ error: e.message });
  }
  res.writeHead(404); res.end();
}

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://' + req.headers.host);
  if (u.pathname.indexOf('/api/') === 0) return api(req, res, u);
  let rel = u.pathname === '/' ? '/index.html' : u.pathname.split('?')[0];
  const file = path.join(ROOT, decodeURIComponent(rel));
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('404'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}).listen(PORT, () => console.log('dev-server-full listening on ' + PORT));
