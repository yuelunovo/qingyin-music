const { spawn } = require('child_process');
const path = require('path');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9334;
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--proxy-server=http://127.0.0.1:65222', '--proxy-bypass-list=<-loopback>', `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(__dirname, '..', 'screenshots', 'probe-' + Date.now())}`,
    'about:blank'
  ], { stdio: 'ignore' });
  let ws;
  try {
    let ver;
    for (let i = 0; i < 60; i++) {
      try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) { ver = await r.json(); break; } } catch (e) {}
      await sleep(300);
    }
    const tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    const page = tabs.find(t => t.type === 'page');
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let seq = 0; const pending = new Map(); const events = [];
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); }
      else if (m.method) events.push(m);
    };
    const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
    await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
    await send('Page.navigate', { url: 'http://127.0.0.1:8123/' });
    await sleep(2000);
    const out = await send('Runtime.evaluate', {
      expression: `(async () => {
        const urls = [
          'https://cache.yuelunovo.dpdns.org/?a=url&server=tencent&id=0029oait3ogMaj',
          'https://cache.yuelunovo.dpdns.org/?a=search&q=SAIKAI'
        ];
        const r = [];
        for (const u of urls) {
          try {
            const resp = await fetch(u, { mode: 'cors', cache: 'force-cache' });
            const t = await resp.text();
            r.push({ u: u.slice(0, 70), ok: resp.ok, status: resp.status, body: t.slice(0, 180) });
          } catch (e) { r.push({ u: u.slice(0, 70), error: String(e) }); }
        }
        return r;
      })()`, awaitPromise: true, returnByValue: true
    });
    console.log(JSON.stringify(out.result.value, null, 2));
    const failed = events.filter(e => e.method === 'Network.loadingFailed').map(e => `${e.params.errorText} ${e.params.type}`);
    console.log('failed:', JSON.stringify(failed.slice(0, 10)));
  } catch (e) { console.error(e.stack || e); process.exitCode = 1; }
  finally { if (ws) ws.close(); chrome.kill(); }
})();
