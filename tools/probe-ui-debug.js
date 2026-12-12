/* UI点击深度诊断：捕获console错误/网络失败/status变化 */
const { spawn } = require('child_process');
const SITE = 'https://qingyin-music.yuelunovo.dpdns.org/';
const CDP = 9365;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
    '--autoplay-policy=no-user-gesture-required',
    '--remote-debugging-port=' + CDP, '--user-data-dir=/tmp/uidebug-' + Date.now(),
    '--window-size=1280,800', 'about:blank'
  ], { stdio: 'ignore' });
  let ws;
  try {
    await sleep(2500);
    const list = await fetch('http://127.0.0.1:' + CDP + '/json').then((r) => r.json());
    ws = new WebSocket(list.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await new Promise((r) => ws.addEventListener('open', r));
    let id = 0; const p = new Map();
    const logs = [];
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.id && p.has(m.id)) { p.get(m.id)(m); p.delete(m.id); }
      if (m.method === 'Runtime.consoleAPICalled') {
        logs.push('console.' + m.params.type + ': ' + m.params.args.map(a => a.value || a.description || '').join(' ').slice(0, 150));
      }
      if (m.method === 'Runtime.exceptionThrown') {
        logs.push('EXCEPTION: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).slice(0, 200));
      }
    });
    const send = (method, params = {}) => new Promise((r) => {
      const n = ++id; p.set(n, r); ws.send(JSON.stringify({ id: n, method, params }));
    });
    const ev = async (x) => {
      const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true });
      if (r.result?.exceptionDetails) return { ERR: r.result.exceptionDetails.exception?.description?.slice(0, 120) };
      return r.result?.result?.value;
    };
    await send('Runtime.enable'); await send('Page.enable');
    await send('Network.enable');
    const netFail = [];
    const reqUrl = {};
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.method === 'Network.requestWillBeSent') reqUrl[m.params.requestId] = m.params.request.url;
      if (m.method === 'Network.loadingFailed') netFail.push(m.params.errorText + ' :: ' + (reqUrl[m.params.requestId] || '?').slice(0, 120));
    });
    await send('Page.navigate', { url: SITE });
    await sleep(4500);
    await ev(`caches.keys().then(ks=>Promise.all(ks.map(k=>caches.delete(k))))`);
    await send('Page.reload', { ignoreCache: true });
    await sleep(4500);
    logs.length = 0; netFail.length = 0;

    // 搜索晴天
    await ev(`(()=>{var i=document.querySelector('#searchInput');i.value='晴天';i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await sleep(5000);
    const info = await ev(`(function(){
      var r=document.querySelector('.track-row');
      if(!r) return {rows:0};
      var b=r.getBoundingClientRect();
      return {rows:document.querySelectorAll('.track-row').length,id:r.getAttribute('data-id'),source:r.getAttribute('data-source'),
        x:b.x+b.width/2,y:b.y+b.height/2,text:r.innerText.replace(/\\n/g,' ').slice(0,50)};
    })()`);
    console.log('[第一行]', JSON.stringify(info));
    logs.length = 0; netFail.length = 0;

    if (info.rows) {
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: info.x, y: info.y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: info.x, y: info.y, button: 'left', clickCount: 1 });
      await sleep(10000);
      const st = await ev(`(function(){var a=document.querySelector('#audio');return {paused:a.paused,t:+a.currentTime.toFixed(1),dur:a.duration,ready:a.readyState,err:a.error&&a.error.code,src:(a.currentSrc||'').slice(0,80),net:a.networkState};})()`);
      console.log('[播放状态]', JSON.stringify(st));
    }
    console.log('[console]', JSON.stringify(logs.slice(-15)));
    console.log('[netFail]', JSON.stringify(netFail.slice(-10)));
  } catch (e) { console.error('异常:', e.message); }
  finally { if (ws) ws.close(); chrome.kill('SIGKILL'); }
  process.exit(0);
})();
