/* 本地开发服务器：静态文件 + 模拟 EdgeOne Function /api/lyric
   用法: node tools/dev-server.js [port=8124] */
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.argv[2] || 8124);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/lyric') {
    const server = (url.searchParams.get('server') || 'tencent').toLowerCase();
    const id = (url.searchParams.get('id') || '').trim();
    let text = '';
    try {
      if (server === 'netease') {
        const r = await fetch('https://music.163.com/api/song/lyric?id=' + encodeURIComponent(id) + '&lv=1&kv=1&tv=-1',
          { headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com/' } });
        const d = await r.json();
        text = (d && d.lrc && d.lrc.lyric) || '';
      } else if (server === 'tencent') {
        const r = await fetch('https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=' +
          encodeURIComponent(id) + '&g_tk=5381&format=json&inCharset=utf-8&outCharset=utf-8' +
          '&notice=0&platform=yqq.json&needNewCode=0',
          { headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/' } });
        const d = await r.json();
        if (d && d.retcode === 0 && d.lyric) text = Buffer.from(d.lyric, 'base64').toString('utf8');
      }
    } catch (e) { text = ''; }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(text);
    return;
  }
  const rel = url.pathname === '/' ? '/index.html' : url.pathname.split('?')[0];
  const file = path.join(ROOT, decodeURIComponent(rel));
  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}).listen(PORT, '127.0.0.1', () => console.log('dev server on http://127.0.0.1:' + PORT));
