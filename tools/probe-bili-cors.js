/* 测试浏览器直连B站API的CORS与可用性 */
const { spawn } = require('child_process');
const CDP = 9366;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
    '--remote-debugging-port=' + CDP, '--user-data-dir=/tmp/bili-' + Date.now(),
    '--window-size=1280,800', 'about:blank'
  ], { stdio: 'ignore' });
  let ws;
  try {
    await sleep(2500);
    const list = await fetch('http://127.0.0.1:' + CDP + '/json').then((r) => r.json());
    ws = new WebSocket(list.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await new Promise((r) => ws.addEventListener('open', r));
    let id = 0; const p = new Map();
    ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && p.has(m.id)) { p.get(m.id)(m); p.delete(m.id); } });
    const send = (method, params = {}) => new Promise((r) => { const n = ++id; p.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); });
    const ev = async (x) => {
      const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true });
      if (r.result?.exceptionDetails) return { ERR: r.result.exceptionDetails.exception?.description?.slice(0, 100) };
      return r.result?.result?.value;
    };
    await send('Runtime.enable'); await send('Page.enable');
    // 从本站页面上下文发起（有 origin）
    await send('Page.navigate', { url: 'https://qingyin-music.yuelunovo.dpdns.org/' });
    await sleep(4000);

    const tests = {
      search: `https://api.bilibili.com/x/web-interface/wbi/search/type?search_type=video&keyword=${encodeURIComponent('孤勇者')}&page=1`,
      view: 'https://api.bilibili.com/x/web-interface/view?bvid=BV1y9yrzpE98',
      playurl: 'https://api.bilibili.com/x/player/playurl?bvid=BV1y9yrzpE98&cid=0&qn=64&fnval=16'
    };
    for (const [name, url] of Object.entries(tests)) {
      const r = await ev(`fetch(${JSON.stringify(url)},{mode:'cors'}).then(r=>r.text()).then(t=>t.slice(0,150)).catch(e=>'ERR '+e.message)`);
      console.log(`[${name}]`, r);
    }
  } catch (e) { console.error('异常:', e.message); }
  finally { if (ws) ws.close(); chrome.kill('SIGKILL'); }
  process.exit(0);
})();
