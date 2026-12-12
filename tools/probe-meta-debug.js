/* 诊断：浏览器内直接调用 Source.search/meta，看直链解析链路 */
const { spawn } = require('child_process');
const SITE = process.env.QY_SITE || 'https://qingyin-music.yuelunovo.dpdns.org/';
const CDP = 9356;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
    '--remote-debugging-port=' + CDP, '--user-data-dir=/tmp/cdp-meta-' + Date.now(),
    '--window-size=1280,800', 'about:blank'
  ], { stdio: 'ignore' });
  let ws;
  try {
    await sleep(2500);
    const list = await fetch('http://127.0.0.1:' + CDP + '/json').then((r) => r.json());
    const page = list.find((t) => t.type === 'page');
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r) => ws.addEventListener('open', r));
    let id = 0; const pending = new Map();
    ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
    const send = (method, params = {}) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params })); });
    const ev = async (x) => { const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true }); return r.result?.result?.value; };

    await send('Runtime.enable'); await send('Page.enable');
    await send('Page.navigate', { url: SITE });
    await sleep(4000);
    await ev(`caches.keys().then(ks=>Promise.all(ks.map(k=>caches.delete(k))))`);
    await send('Page.reload', { ignoreCache: true });
    await sleep(4000);

    console.log('[workerBase]', await ev(`window.QINGYIN_CACHE_WORKER`));

    // 直接测 Worker a=url
    const workerTest = await ev(`fetch(window.QINGYIN_CACHE_WORKER+'?a=url&server=netease&id=3336080601&br=high').then(r=>r.text()).then(t=>t.slice(0,150)).catch(e=>'ERR '+e.message)`);
    console.log('[worker fetch]', workerTest);

    // 搜索
    const tracks = await ev(`window.Source.search('SAIKAI',1,3).then(t=>t.slice(0,1)).catch(e=>[{ERR:e.message}])`);
    console.log('[Source.search first]', JSON.stringify(tracks));

    // meta
    const meta = await ev(`window.Source.meta({id:'3336080601',s:'netease',pic:'',n:'SAIKAI'},'high').then(m=>({url:(m.url||'').slice(0,90),br:m.br,pic:!!m.pic,lrc:!!m.lrc})).catch(e=>({ERR:e.message}))`);
    console.log('[Source.meta]', JSON.stringify(meta));

    // 同源 url
    const same = await ev(`fetch('/api/url?server=netease&id=3336080601&br=high').then(r=>r.text()).then(t=>t.slice(0,150)).catch(e=>'ERR '+e.message)`);
    console.log('[same-origin url]', same);
  } catch (e) { console.error('异常', e.message); }
  finally { if (ws) ws.close(); chrome.kill('SIGKILL'); }
  process.exit(0);
})();
