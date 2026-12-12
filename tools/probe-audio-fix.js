/* 端到端验证：同源搜索(netease) → 播放 → 歌词 → 封面 → 缓存 全链路 */
const { spawn } = require('child_process');
const SITE = process.env.QY_SITE || 'https://qingyin-music.yuelunovo.dpdns.org/';
const CDP_PORT = 9333;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
    '--remote-debugging-port=' + CDP_PORT, '--user-data-dir=/tmp/cdp-audiofix-' + Date.now(),
    '--autoplay-policy=no-user-gesture-required', '--window-size=1440,900', 'about:blank'
  ], { stdio: 'ignore' });
  await sleep(2500);
  let ws;
  try {
    const list = await fetch('http://127.0.0.1:' + CDP_PORT + '/json').then((r) => r.json());
    const page = list.find((t) => t.type === 'page');
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r) => ws.addEventListener('open', r));
    let id = 0; const pending = new Map();
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    });
    const send = (method, params = {}) => new Promise((resolve) => {
      const n = ++id; pending.set(n, resolve); ws.send(JSON.stringify({ id: n, method, params }));
    });
    const ev = async (expr) => {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      return r.result && r.result.result && r.result.result.value;
    };

    await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable');
    await send('Page.navigate', { url: SITE });
    await sleep(6000);
    console.log('[初始]', JSON.stringify(await ev(`({
      appVer: document.querySelector('script[src*="app.js"]')?.src.match(/v=(\\d+)/)?.[1],
      rows: document.querySelectorAll('.track-row').length,
      net: document.querySelector('#netBadge')?.textContent||''
    })`)));

    // 搜索 SAIKAI（验证同源搜索返回 netease 来源）
    await ev(`(async()=>{const i=document.querySelector('#searchInput');i.value='SAIKAI';i.dispatchEvent(new Event('input',{bubbles:true}));i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));await new Promise(r=>setTimeout(r,5000));return 1})()`);
    console.log('[搜索]', JSON.stringify(await ev(`(()=>{
      const rows=[...document.querySelectorAll('.track-row')];
      return {rows:rows.length, first:rows[0]?.textContent.replace(/\\s+/g,' ').trim().slice(0,60),
        spinner:document.querySelector('#searchSpinner')?.hidden};
    })()`)));

    // 取同源搜索接口原始结果确认 server=netease
    const apiCheck = await fetch(SITE.replace(/\/$/, '') + '/api/search?q=SAIKAI&p=1&n=5').then((r) => r.json()).catch(() => null);
    console.log('[同源搜索接口]', JSON.stringify(apiCheck ? { total: apiCheck.total, servers: [...new Set(apiCheck.tracks.map((t) => t.s))], first: apiCheck.tracks[0] && { n: apiCheck.tracks[0].n, id: apiCheck.tracks[0].id } } : 'FAIL'));

    // 点击第一首播放，等直链解析与播放
    await ev(`(async()=>{document.querySelectorAll('.track-row')[0]?.click();
      for(let i=0;i<40;i++){await new Promise(r=>setTimeout(r,500));const a=document.querySelector('#audio');if(!a.paused&&a.duration>0)break;}return 1})()`);
    console.log('[播放]', JSON.stringify(await ev(`(()=>{
      const a=document.querySelector('#audio');
      return {paused:a.paused, t:Math.round(a.currentTime), dur:Math.round(a.duration||0),
        title:document.querySelector('#pTitle')?.textContent, status:document.querySelector('#pArtist')?.textContent,
        src:a.src.slice(0,55)};
    })()`)));

    // 歌词
    await sleep(2500);
    console.log('[歌词]', JSON.stringify(await ev(`(()=>({
      bodyLines:document.querySelectorAll('#lyricBody p').length,
      imLines:document.querySelectorAll('#imLyricBody p').length,
      text:document.querySelector('#lyricBody p')?.textContent?.slice(0,30)
    }))()`)));

    // 封面（列表首图 + 播放器封面）
    console.log('[封面]', JSON.stringify(await ev(`(()=>{
      const imgs=[...document.querySelectorAll('.track-row img')];
      return {rowImgs:imgs.length, loaded:imgs.filter(i=>i.complete&&i.naturalWidth>0).length,
        sample:imgs[0]?.src.slice(0,70)};
    })()`)));

    // 缓存
    await ev(`document.querySelector('#btnCache')?.click()`);
    await sleep(6000);
    console.log('[缓存]', JSON.stringify(await ev(`(async()=>{
      const rows=await new Promise(res=>{const rq=indexedDB.open('qingyin-db');rq.onsuccess=()=>{const db=rq.result;const tx=db.transaction('tracks');const g=tx.objectStore('tracks').getAll();g.onsuccess=()=>res(g.result)};rq.onerror=()=>res([])});
      return {cachedTracks:rows.length, lastSize:rows[0]?.blob?.size||0, status:document.querySelector('#pArtist')?.textContent};
    })()`)));

    console.log('[JS异常]', await ev(`window.__errs||0`));
  } finally {
    if (ws) ws.close(); chrome.kill();
  }
})().catch((e) => { console.error('探针失败:', e.message); process.exit(1); });
