/* 验证 HTTPS 页面下音频重定向是否触发混合内容拦截 */
const { spawn } = require('child_process');
const path = require('path');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9334;
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-proxy-server',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(__dirname, '..', 'screenshots', 'https-profile')}`, 'about:blank'
  ], { stdio: 'ignore' });
  let ws;
  try {
    for (let i = 0; i < 60; i++) {
      try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) break; } catch (e) {}
      await sleep(300);
    }
    const tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let seq = 0; const pending = new Map();
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); p.res(m.result); }
    };
    const send = (method, params = {}) => new Promise(res => { const id = ++seq; pending.set(id, { res }); ws.send(JSON.stringify({ id, method, params })); });
    const evalJS = async expr => (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.value;

    await send('Page.enable'); await send('Runtime.enable');
    await send('Page.navigate', { url: 'https://www.baidu.com/' });
    await sleep(3000);
    console.log('页面协议:', await evalJS('location.protocol'));
    const r = await evalJS(`(async () => {
      const out = {};
      try {
        const res = await fetch('https://api.injahow.cn/meting/?server=tencent&type=url&id=0029oait3ogMaj');
        out.fetchUrl = res.url.slice(0, 90);
        out.status = res.status;
      } catch(e) { out.fetchError = String(e); }
      const a = document.createElement('audio');
      a.src = 'https://api.injahow.cn/meting/?server=tencent&type=url&id=0029oait3ogMaj';
      out.audio = await new Promise(resolve => {
        const t = setTimeout(() => resolve('timeout'), 8000);
        a.addEventListener('canplay', () => { clearTimeout(t); resolve('canplay duration=' + a.duration); }, { once: true });
        a.addEventListener('error', () => { clearTimeout(t); resolve('error ' + (a.error && a.error.code)); }, { once: true });
        a.load();
      });
      return out;
    })()`);
    console.log('HTTPS 测试结果:', JSON.stringify(r));
  } catch (e) { console.error(e.stack || e); process.exitCode = 1; }
  finally { if (ws) ws.close(); chrome.kill(); }
})();
