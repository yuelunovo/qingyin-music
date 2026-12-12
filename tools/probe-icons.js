/* 验证缓存/下载按钮图标引用不同且渲染正常 */
const { spawn } = require('child_process');
const CDP = 9362;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-gpu', '--no-sandbox',
    '--remote-debugging-port=' + CDP, '--user-data-dir=/tmp/ico3-' + Date.now(), 'about:blank'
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
      const r = await send('Runtime.evaluate', { expression: x, returnByValue: true });
      return r.result?.result?.value;
    };
    await send('Runtime.enable'); await send('Page.enable');
    await send('Page.navigate', { url: 'https://qingyin-music.yuelunovo.dpdns.org/' });
    await sleep(4500);

    const r = await ev(`(function(){
      function info(sel){
        var b=document.querySelector(sel); if(!b) return {missing:true};
        var u=b.querySelector('use'); var href=u&&u.getAttribute('href');
        var sym=href&&document.querySelector(href);
        var svg=b.querySelector('svg'); var bb=svg&&svg.getBoundingClientRect();
        return {use:href,title:b.getAttribute('title'),symLen:sym?sym.innerHTML.length:0,
          renderW:bb?Math.round(bb.width):0,renderH:bb?Math.round(bb.height):0};
      }
      return {
        download:info('#btnDownload'), cache:info('#btnCache'),
        imDownload:info('#imDownload'), imCache:info('#imCache'),
        offlineNav:info('[data-view=offline]'),
        different:document.querySelector('#btnDownload use').getAttribute('href')!==document.querySelector('#btnCache use').getAttribute('href')
      };
    })()`);
    console.log(JSON.stringify(r, null, 2));
  } catch (e) { console.error('异常:', e.message); }
  finally { if (ws) ws.close(); chrome.kill('SIGKILL'); }
  process.exit(0);
})();
