/* 验证 Service Worker 内 fetch 音频直链能否绕过混合内容限制 */
const { spawn } = require('child_process');
const path = require('path');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9335;
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--ignore-certificate-errors', '--no-first-run', '--no-proxy-server',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(__dirname, '..', 'screenshots', 'sw-profile')}`,
    'about:blank'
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
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); p.res(m.result); } };
    const send = (method, params = {}) => new Promise(res => { const id = ++seq; pending.set(id, { res }); ws.send(JSON.stringify({ id, method, params })); });
    const ev = async expr => (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.value;

    await send('Page.enable'); await send('Runtime.enable');
    await send('Page.navigate', { url: 'https://127.0.0.1:8124/' });
    await sleep(2000);
    await send('Page.reload', { ignoreCache: true });
    await sleep(2500);
    console.log('协议:', await ev('location.protocol'));
    console.log('安全上下文:', await ev('window.isSecureContext'));
    console.log('SW注册诊断:', JSON.stringify(await ev(`(async () => {
      try {
        const rs = await navigator.serviceWorker.getRegistrations();
        const r = await navigator.serviceWorker.register('./sw.js');
        return { regs: rs.length, scope: r.scope, active: !!r.active, controller: !!navigator.serviceWorker.controller };
      } catch(e) { return { error: String(e) }; }
    })()`)));
    let r = await ev(`(async () => {
      try {
        const res = await fetch('/proxy-audio');
        return await res.json();
      } catch(e) { return { error: String(e) }; }
    })()`);
    await send('Page.navigate', { url: 'https://127.0.0.1:8124/?probe=2' });
    await sleep(2500);
    for (let i = 0; i < 20; i++) {
      if (await ev('!!navigator.serviceWorker.controller')) break;
      await sleep(300);
    }
    console.log('二次 reload 后接管:', await ev('!!navigator.serviceWorker.controller'));
    r = await ev(`(async () => {
      try {
        const res = await fetch('/proxy-audio');
        return await res.json();
      } catch(e) { return { error: String(e) }; }
    })()`);
    console.log('SW 内 fetch 结果:', JSON.stringify(r));
  } catch (e) { console.error(e.stack || e); process.exitCode = 1; }
  finally { if (ws) ws.close(); chrome.kill(); }
})();
