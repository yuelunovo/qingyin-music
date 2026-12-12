/* 诊断B站代理音频在浏览器内能否加载 */
const { spawn } = require('child_process');
const SITE = 'https://qingyin-music.yuelunovo.dpdns.org/';
const CDP = 9368;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
    '--autoplay-policy=no-user-gesture-required',
    '--remote-debugging-port=' + CDP, '--user-data-dir=/tmp/biliaudio-' + Date.now(),
    '--window-size=1280,800', 'about:blank'
  ], { stdio: 'ignore' });
  let ws;
  try {
    await sleep(2500);
    const list = await fetch('http://127.0.0.1:' + CDP + '/json').then((r) => r.json());
    ws = new WebSocket(list.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await new Promise((r) => ws.addEventListener('open', r));
    let id = 0; const p = new Map();
    const netFail = [];
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.id && p.has(m.id)) { p.get(m.id)(m); p.delete(m.id); }
      if (m.method === 'Network.loadingFailed') netFail.push(m.params.errorText + ' ' + m.params.blockedReason);
    });
    const send = (method, params = {}) => new Promise((r) => { const n = ++id; p.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); });
    const ev = async (x) => {
      const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true });
      if (r.result?.exceptionDetails) return { ERR: r.result.exceptionDetails.exception?.description?.slice(0, 120) };
      return r.result?.result?.value;
    };
    await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable');
    await send('Page.navigate', { url: SITE });
    await sleep(4500);

    // 用已知可用 bvid
    const urlInfo = await ev(`fetch('/api/bili?a=url&bvid=BV1y9yrzpE98').then(r=>r.json()).then(j=>({url:j.url,dur:j.dur,type:j.type}))`);
    console.log('[解析]', JSON.stringify(urlInfo));

    if (urlInfo && urlInfo.url) {
      // fetch 代理前 1KB
      const f = await ev(`fetch(${JSON.stringify(urlInfo.url)},{headers:{Range:'bytes=0-1023'}}).then(async r=>({status:r.status,ct:r.headers.get('content-type'),cr:r.headers.get('content-range'),len:(await r.arrayBuffer()).byteLength})).catch(e=>'ERR '+e.message)`);
      console.log('[fetch代理]', JSON.stringify(f));

      // audio 播放
      const play = await ev(`(function(){return new Promise(function(res){
        var a=document.querySelector('#audio');
        a.src=${JSON.stringify(urlInfo.url)};
        a.addEventListener('loadedmetadata',function(){res({meta:true,dur:a.duration});},{once:true});
        a.addEventListener('error',function(){res({error:a.error&&a.error.code,net:a.networkState});},{once:true});
        a.play().catch(function(e){res({playErr:e.name+':'+e.message});});
        setTimeout(function(){res({timeout:true,ready:a.readyState,net:a.networkState,err:a.error&&a.error.code});},15000);
      });})()`);
      console.log('[audio]', JSON.stringify(play));
    }
    console.log('[netFail]', JSON.stringify(netFail.slice(-8)));
  } catch (e) { console.error('异常:', e.message); }
  finally { if (ws) ws.close(); chrome.kill('SIGKILL'); }
  process.exit(0);
})();
