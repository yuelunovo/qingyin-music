/* 手机视口截图：找出排版问题 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9342;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const OUT = path.join(__dirname, '..', 'screenshots');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run',
    '--autoplay-policy=no-user-gesture-required',
    '--proxy-server=http://127.0.0.1:65222', '--proxy-bypass-list=<-loopback>',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(OUT, 'mobile-' + Date.now())}`, 'about:blank'], { stdio: 'ignore' });
  let ws;
  try {
    for (let i = 0; i < 60; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) break; } catch (e) {} await sleep(300); }
    const tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
    await new Promise(r => { ws.onopen = r; });
    let seq = 0; const p = new Map();
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && p.has(m.id)) { p.get(m.id)(m.result); p.delete(m.id); } };
    const send = (method, params = {}) => new Promise(r => { const id = ++seq; p.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
    const ev = async x => { const r = await send('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300)); return r.result.value; };
    await send('Runtime.enable'); await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await send('Page.navigate', { url: 'http://127.0.0.1:8123/' }); await sleep(3000);

    const shot = async name => { const r = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, name), Buffer.from(r.data, 'base64')); console.log('截图', name); };
    await shot('m1-discover.png');
    // 搜索
    await ev(`(async()=>{document.querySelector('#mobileNav [data-view=search]')?.click();await new Promise(r=>setTimeout(r,300));const i=document.querySelector('#searchInput');i.value='SAIKAI';i.dispatchEvent(new Event('input',{bubbles:true}));await new Promise(r=>setTimeout(r,9000));return 1})()`);
    await shot('m2-search.png');
    // 播放
    await ev(`(async()=>{const row=[...document.querySelectorAll('.track-row')].find(r=>/SAIKAI/i.test(r.textContent)&&/Mili/i.test(r.textContent));row?.click();await new Promise(r=>setTimeout(r,7000));return 1})()`);
    await shot('m3-playing.png');
    // 歌词面板
    await ev(`(async()=>{document.querySelector('#btnLyric')?.click();await new Promise(r=>setTimeout(r,1200));return 1})()`);
    await shot('m4-lyric.png');
    // 采集溢出/重叠诊断
    const diag = await ev(`(() => {
      const vw = document.documentElement.clientWidth;
      const out = [];
      document.querySelectorAll('body *').forEach(el => {
        const r = el.getBoundingClientRect();
        if (r.width===0||r.height===0) return;
        if (r.right > vw + 1 || r.left < -1) {
          out.push({tag:el.tagName, cls:(el.className&&el.className.baseVal!==undefined?el.className.baseVal:el.className)||'', id:el.id||'', left:Math.round(r.left), right:Math.round(r.right), txt:(el.textContent||'').trim().slice(0,30)});
        }
      });
      return {vw, scrollW:document.documentElement.scrollWidth, overflow:out.slice(0,25), playerH:document.querySelector('#player')?.getBoundingClientRect().height};
    })()`);
    console.log('诊断:', JSON.stringify(diag, null, 1));
  } catch (e) { console.error('ERR', e); }
  finally { if (ws) ws.close(); chrome.kill(); }
})();
