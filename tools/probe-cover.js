/* 封面实测：首页与搜索结果的图片是否真的加载出来（naturalWidth > 0） */
const { spawn } = require('child_process');
const path = require('path');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9367;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const OUT = path.join(__dirname, '..', 'screenshots');
const SITE = process.env.QY_SITE || 'https://qingyin-music.yuelunovo.dpdns.org/';

(async () => {
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-proxy-server',
    '--autoplay-policy=no-user-gesture-required', `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(OUT, 'cover-' + Date.now())}`, 'about:blank'], { stdio: 'ignore' });
  let ws; const events = [];
  try {
    for (let i = 0; i < 60; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) break; } catch (e) {} await sleep(300); }
    const tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
    await new Promise(r => { ws.onopen = r; });
    let seq = 0; const p = new Map();
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && p.has(m.id)) { p.get(m.id)(m.result); p.delete(m.id); } if (m.method) events.push(m); };
    const send = (method, params = {}) => new Promise(r => { const id = ++seq; p.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
    const ev = async x => {
      const r = await send('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) return { ERR: JSON.stringify(r.exceptionDetails).slice(0, 200) };
      return r.result.value;
    };
    await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable');
    await send('Page.navigate', { url: SITE }); await sleep(6000);

    const stats = async label => console.log(label, JSON.stringify(await ev(`(()=>{
      const imgs=[...document.querySelectorAll('.t-thumb img, #pCoverImg')].filter(i=>!i.hidden);
      return {total:imgs.length, loaded:imgs.filter(i=>i.complete&&i.naturalWidth>0).length,
        srcs:imgs.slice(0,3).map(i=>({src:(i.src||'').slice(0,90),w:i.naturalWidth}))};
    })()`)));

    await stats('[首页封面]');
    await ev(`(async()=>{const i=document.querySelector('#searchInput');i.value='Mili';i.dispatchEvent(new Event('input',{bubbles:true}));i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));await new Promise(r=>setTimeout(r,18000));return 1})()`);
    console.log('[搜索视图]', JSON.stringify(await ev(`({rows:document.querySelectorAll('.track-row').length, imgs:document.querySelectorAll('.t-thumb img').length, view:document.querySelector('#view')?.className||''})`)));
    await stats('[搜索封面]');

    // 播放器封面
    await ev(`(async()=>{const row=document.querySelector('.track-row');if(row)row.click();await new Promise(r=>setTimeout(r,5000));return 1})()`);
    await stats('[播放后封面]');

    const failed = events.filter(e => e.method === 'Network.loadingFailed')
      .map(e => e.params.errorText);
    console.log('[失败请求]', failed.length, JSON.stringify(failed.slice(0, 8)));
    const picNet = events.filter(e => e.method === 'Network.responseReceived' && /\/api\/pic/.test(e.params.response.url))
      .map(e => ({ url: e.params.response.url.slice(0, 100), status: e.params.response.status }));
    console.log('[封面接口]', JSON.stringify(picNet.slice(0, 8)));
  } catch (e) { console.error('ERR', e.stack || e); }
  finally { if (ws) ws.close(); chrome.kill(); }
})();
