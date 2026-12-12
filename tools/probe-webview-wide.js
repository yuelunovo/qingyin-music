/* 模拟移动端 WebView：验证列表可用手指滚动 + 侧边栏底部信息不越界 */
const { spawn } = require('child_process');
const SITE = process.env.QY_SITE || 'https://qingyin-music.yuelunovo.dpdns.org/';
const CDP = 9342;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UA = 'Mozilla/5.0 (Linux; Android 12; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/107.0.0.0 Mobile Safari/537.36';

(async () => {
  const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
    '--remote-debugging-port=' + CDP, '--user-data-dir=/tmp/cdp-wv-' + Date.now(),
    '--window-size=1024,700', 'about:blank'
  ], { stdio: 'ignore' });
  await sleep(2500);
  let ws;
  try {
    const list = await fetch('http://127.0.0.1:' + CDP + '/json').then((r) => r.json());
    const page = list.find((t) => t.type === 'page');
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r) => ws.addEventListener('open', r));
    let id = 0; const pending = new Map();
    ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
    const send = (method, params = {}) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params })); });
    const ev = async (x) => { const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true }); return r.result?.result?.value; };

    await send('Runtime.enable'); await send('Page.enable');
    await send('Network.enable');
    await send('Network.setUserAgentOverride', { userAgent: UA });
    await send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 700, deviceScaleFactor: 2, mobile: true });
    await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await send('Page.navigate', { url: SITE });
    await sleep(6000);

    console.log('[布局]', JSON.stringify(await ev(`(()=>{
      const app=document.querySelector('.app'), view=document.querySelector('.view');
      const cs=getComputedStyle(view);
      return {w:innerWidth,h:innerHeight,
        appH:Math.round(app.getBoundingClientRect().height),
        viewH:Math.round(view.getBoundingClientRect().height),
        overflowY:cs.overflowY, touchAction:cs.touchAction,
        scrollH:view.scrollHeight, clientH:view.clientHeight,
        canScroll:view.scrollHeight>view.clientHeight};
    })()`)));

    // 用真实 touch 手势滑动列表：dispatchTouchEvent
    const before = await ev(`document.querySelector('.view').scrollTop`);
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 600, y: 500 }] });
    for (let y = 500; y >= 120; y -= 40) {
      await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 600, y }] });
      await sleep(30);
    }
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(600);
    const after = await ev(`document.querySelector('.view').scrollTop`);
    console.log('[手指滑动]', JSON.stringify({ before, after, moved: after > before }));

    // 检查 side-foot 是否在视口内、不越界
    console.log('[侧边栏底部信息]', JSON.stringify(await ev(`(()=>{
      const sf=document.querySelector('.side-foot');
      const sb=document.querySelector('.sidebar');
      if(!sf||!sb) return {exist:false};
      const sfr=sf.getBoundingClientRect();
      return {sidebarDisplay:getComputedStyle(sb).display,
        footTop:Math.round(sfr.top),footBottom:Math.round(sfr.bottom),
        inViewport:sfr.top>=0&&sfr.bottom<=innerHeight+2,
        text:sf.textContent.replace(/\\s+/g,' ').trim().slice(0,40)};
    })()`)));
  } finally { if (ws) ws.close(); chrome.kill(); }
})().catch((e) => { console.error('探针失败:', e.message); process.exit(1); });
