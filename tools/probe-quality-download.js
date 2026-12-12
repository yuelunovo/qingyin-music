/* 验证：音质切换（三档 + 重播）+ 下载弹窗（封面/歌词可选） */
const { spawn } = require('child_process');
const SITE = process.env.QY_SITE || 'https://qingyin-music.yuelunovo.dpdns.org/';
const CDP = 9336;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
    '--remote-debugging-port=' + CDP, '--user-data-dir=/tmp/cdp-qd-' + Date.now(),
    '--autoplay-policy=no-user-gesture-required', '--window-size=1440,900', 'about:blank'
  ], { stdio: 'ignore' });
  await sleep(2500);
  let ws;
  try {
    const list = await fetch('http://127.0.0.1:' + CDP + '/json').then((r) => r.json());
    const page = list.find((t) => t.type === 'page');
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r) => ws.addEventListener('open', r));
    let id = 0; const pending = new Map(); const events = [];
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
      else if (m.method === 'Browser.downloadWillBegin') events.push({ name: m.params.suggestedFilename });
    });
    const send = (method, params = {}) => new Promise((resolve) => {
      const n = ++id; pending.set(n, resolve); ws.send(JSON.stringify({ id: n, method, params }));
    });
    const ev = async (expr) => {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      return r.result && r.result.result && r.result.result.value;
    };

    await send('Runtime.enable'); await send('Page.enable');
    await send('Browser.enable'); await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: 'C:/Users/Administrator/WorkBuddy/2026-12-06-16-04-24/music-site/.dltest', eventsEnabled: true });
    await send('Page.navigate', { url: SITE });
    await sleep(6000);
    console.log('[初始]', JSON.stringify(await ev(`({
      ver: document.querySelector('script[src*="app.js"]')?.src.match(/v=(\\d+)/)?.[1],
      qualityBtn: !!document.querySelector('#btnQuality'),
      qualityLabel: document.querySelector('#btnQuality em')?.textContent,
      dlBtn: !!document.querySelector('#btnDownload'),
      dlDialog: !!document.querySelector('#downloadDialog')
    })`)));

    // 搜索并播放
    await ev(`(async()=>{const i=document.querySelector('#searchInput');i.value='SAIKAI';i.dispatchEvent(new Event('input',{bubbles:true}));i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));await new Promise(r=>setTimeout(r,4500));
      document.querySelectorAll('.track-row')[0]?.click();
      for(let i=0;i<40;i++){await new Promise(r=>setTimeout(r,500));const a=document.querySelector('#audio');if(!a.paused&&a.duration>0)break;}return 1})()`);
    const before = await ev(`(()=>{const a=document.querySelector('#audio');return {dur:Math.round(a.duration||0),src:a.src.slice(0,60),title:document.querySelector('#pTitle')?.textContent}})()`);
    console.log('[播放]', JSON.stringify(before));

    // 音质循环：高品质→无损→标准，验证请求 br 参数与重播
    for (const expect of ['无损', '标准', '高品质']) {
      await ev(`document.querySelector('#btnQuality').click()`);
      await sleep(3500);
      const q = await ev(`(()=>({label:document.querySelector('#btnQuality em')?.textContent,
        title:document.querySelector('#btnQuality')?.title,
        paused:document.querySelector('#audio').paused,
        src:document.querySelector('#audio').src.slice(0,55)}))()`);
      console.log('[音质切换]', expect, JSON.stringify(q));
    }

    // 下载弹窗：打开 → 勾选封面/歌词 → 下载
    await ev(`document.querySelector('#btnDownload').click()`);
    await sleep(400);
    console.log('[下载弹窗]', JSON.stringify(await ev(`(()=>({
      open:document.querySelector('#downloadDialog').classList.contains('open'),
      song:document.querySelector('#dlSongName')?.textContent,
      cover:document.querySelector('#dlCover').checked,
      lyric:document.querySelector('#dlLyric').checked,
      quality:document.querySelector('#dlQuality')?.textContent
    }))()`)));

    await ev(`document.querySelector('#dlConfirm').click()`);
    await sleep(9000);
    console.log('[下载结果]', JSON.stringify({ events, closed: await ev(`!document.querySelector('#downloadDialog').classList.contains('open')`), btnReset: await ev(`document.querySelector('#dlConfirm').textContent`) }));
  } finally { if (ws) ws.close(); chrome.kill(); }
})().catch((e) => { console.error('探针失败:', e.message); process.exit(1); });
