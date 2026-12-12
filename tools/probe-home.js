const { spawn } = require('child_process');
const path = require('path');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9335;
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--proxy-server=http://127.0.0.1:65222', '--proxy-bypass-list=<-loopback>',
    '--autoplay-policy=no-user-gesture-required',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(__dirname, '..', 'screenshots', 'home-' + Date.now())}`,
    '--window-size=1440,900', 'about:blank'
  ], { stdio: 'ignore' });
  let ws;
  try {
    for (let i = 0; i < 60; i++) {
      try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) break; } catch (e) {}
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
    await sleep(3000);
    const evaluate = async expr => {
      const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
      return r.result.value;
    };
    // 测首页前 5 首
    const out = await evaluate(`(async () => {
      const rows = [...document.querySelectorAll('#view .track-row')].slice(0, 5);
      const results = [];
      for (const row of rows) {
        const name = row.querySelector('.t-name')?.textContent.trim();
        row.click();
        await new Promise(r => setTimeout(r, 6500));
        const a = document.querySelector('#audio');
        results.push({
          name,
          id: row.dataset.id,
          src: a.src.slice(0, 70),
          fromNetease: /music\\.126\\.net/.test(a.src),
          playing: !a.paused && a.currentTime > 0,
          time: Number(a.currentTime.toFixed(1)),
          error: a.error ? a.error.code : null,
          readyState: a.readyState, networkState: a.networkState,
          srcFull: a.src,
          toast: document.querySelector('#toast').textContent
        });
      }
      return results;
    })()`);
    console.log(JSON.stringify(out, null, 2));
    const errs = events.filter(e => e.method === 'Runtime.exceptionThrown').map(e => e.params.exceptionDetails.text);
    console.log('JS异常:', errs.length ? JSON.stringify(errs.slice(0,5)) : '无');
    const failed = events.filter(e => e.method === 'Network.loadingFailed')
      .map(e => ({ error: e.params.errorText, type: e.params.type, id: e.params.requestId }));
    console.log('网络失败:', JSON.stringify(failed.slice(0,10), null, 2));
    const mediaResp = events.filter(e => e.method === 'Network.responseReceived')
      .map(e => e.params.response)
      .filter(r => /126\.net|music/.test(r.url));
    console.log('音频响应:', JSON.stringify(mediaResp.map(r => ({status:r.status, mime:r.mimeType, url:r.url.slice(0,80)})).slice(0,10), null, 2));
  } catch (e) { console.error(e.stack || e); process.exitCode = 1; }
  finally { if (ws) ws.close(); chrome.kill(); }
})();
