/* 真实 UI 流程复现：搜索关键词 -> 点第一条 -> 观察是否"音源不可用" */
const { spawn } = require('child_process');
const SITE = 'https://qingyin-music.yuelunovo.dpdns.org/';
const CDP = 9364;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KEYWORDS = ['晴天', '孤勇者', '周杰伦'];

(async () => {
  const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
    '--autoplay-policy=no-user-gesture-required',
    '--remote-debugging-port=' + CDP, '--user-data-dir=/tmp/uiplay-' + Date.now(),
    '--window-size=1280,800', 'about:blank'
  ], { stdio: 'ignore' });
  let ws;
  try {
    await sleep(2500);
    const list = await fetch('http://127.0.0.1:' + CDP + '/json').then((r) => r.json());
    ws = new WebSocket(list.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await new Promise((r) => ws.addEventListener('open', r));
    let id = 0; const p = new Map();
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.id && p.has(m.id)) { p.get(m.id)(m); p.delete(m.id); }
    });
    const send = (method, params = {}) => new Promise((r) => {
      const n = ++id; p.set(n, r); ws.send(JSON.stringify({ id: n, method, params }));
    });
    const ev = async (x) => {
      const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true });
      if (r.result?.exceptionDetails) return { ERR: r.result.exceptionDetails.exception?.description?.slice(0, 100) };
      return r.result?.result?.value;
    };
    await send('Runtime.enable'); await send('Page.enable');
    await send('Page.navigate', { url: SITE });
    await sleep(4500);
    // 清缓存重载确保最新
    await ev(`caches.keys().then(ks=>Promise.all(ks.map(k=>caches.delete(k))))`);
    await send('Page.reload', { ignoreCache: true });
    await sleep(4500);

    for (const kw of KEYWORDS) {
      await ev(`(()=>{var i=document.querySelector('#searchInput');i.value='';i.focus();})()`);
      // 用直接设值 + input 事件触发搜索
      await ev(`(()=>{var i=document.querySelector('#searchInput');i.value=${JSON.stringify(kw)};i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      await sleep(4000);
      const rows = await ev(`document.querySelectorAll('.track-row').length`);
      const first = await ev(`(function(){var r=document.querySelector('.track-row');return r?r.innerText.replace(/\\n/g,' ').slice(0,60):null;})()`);
      if (!rows) { console.log(`[${kw}] 搜索无结果`); continue; }
      // 真实点击第一行
      const box = await ev(`(function(){var r=document.querySelector('.track-row');var b=r.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2};})()`);
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
      await sleep(9000);
      const st = await ev(`(function(){var a=document.querySelector('#audio');var status=document.querySelector('#status')||document.querySelector('.p-status');return {paused:a.paused,t:+a.currentTime.toFixed(1),dur:a.duration,ready:a.readyState,err:a.error&&a.error.code,status:status?status.textContent:''};})()`);
      console.log(`[${kw}] rows=${rows} first="${first}" state=${JSON.stringify(st)}`);
    }
  } catch (e) { console.error('异常:', e.message); }
  finally { if (ws) ws.close(); chrome.kill('SIGKILL'); }
  process.exit(0);
})();
