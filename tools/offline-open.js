/* 实测：断网后重新打开网站（PWA 离线访问） */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9343;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const OUT = path.join(__dirname, '..', 'screenshots');
const PROFILE = path.join(OUT, 'offline-profile-' + Date.now());

(async () => {
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run',
    '--autoplay-policy=no-user-gesture-required',
    '--proxy-server=http://127.0.0.1:65222', '--proxy-bypass-list=<-loopback>',
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, 'about:blank'], { stdio: 'ignore' });
  let ws;
  try {
    for (let i = 0; i < 60; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) break; } catch (e) {} await sleep(300); }
    const tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
    await new Promise(r => { ws.onopen = r; });
    let seq = 0; const p = new Map();
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && p.has(m.id)) { p.get(m.id)(m.result); p.delete(m.id); } };
    const send = (method, params = {}) => new Promise(r => { const id = ++seq; p.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
    const ev = async x => { const r = await send('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true }); return r.result?.value; };
    await send('Runtime.enable'); await send('Page.enable');

    // 首次联网加载
    await send('Page.navigate', { url: 'http://127.0.0.1:8123/' }); await sleep(4000);
    const reg = await ev(`(async()=>{const r=await navigator.serviceWorker.getRegistration();if(!r)return 'no-reg';await navigator.serviceWorker.ready;const keys=await caches.keys();const c=await caches.open(keys[0]);const items=await c.keys();return {scope:r.scope,cache:keys,count:items.length}})()`);
    console.log('SW 注册与缓存:', JSON.stringify(reg));

    // 断网
    await send('Network.enable');
    await send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    await sleep(500);

    // 断网后重新导航
    await send('Page.navigate', { url: 'http://127.0.0.1:8123/' }); await sleep(3500);
    const offline = await ev(`({title:document.title, hasApp:!!document.querySelector('.app'), rows:document.querySelectorAll('.track-row').length, cs:getComputedStyle(document.body).backgroundColor, net:navigator.onLine, html:document.documentElement.outerHTML.length})`);
    console.log('断网重开:', JSON.stringify(offline));
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, 'offline-open.png'), Buffer.from(shot.data, 'base64'));

    // 断网播放已缓存歌曲（若之前缓存过需同一 profile；这里用首页缓存）
    const play = await ev(`(async()=>{const row=document.querySelector('#view .track-row');row?.click();await new Promise(r=>setTimeout(r,4000));const a=document.querySelector('audio');return {src:a.src.slice(0,40),time:Number(a.currentTime.toFixed(1)),paused:a.paused,toast:document.querySelector('#toast').textContent}})()`);
    console.log('断网播放:', JSON.stringify(play));
  } catch (e) { console.error('ERR', e); }
  finally { if (ws) ws.close(); chrome.kill(); }
})();
