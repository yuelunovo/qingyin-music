/* 端到端验收：B站完整版音源切换 */
const { spawn } = require('child_process');
const SITE = 'https://qingyin-music.yuelunovo.dpdns.org/';
const CDP = 9367;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
    '--autoplay-policy=no-user-gesture-required',
    '--remote-debugging-port=' + CDP, '--user-data-dir=/tmp/bilie2e-' + Date.now(),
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
      if (r.result?.exceptionDetails) return { ERR: r.result.exceptionDetails.exception?.description?.slice(0, 120) };
      return r.result?.result?.value;
    };
    await send('Runtime.enable'); await send('Page.enable');
    await send('Page.navigate', { url: SITE });
    await sleep(4500);
    await ev(`caches.keys().then(ks=>Promise.all(ks.map(k=>caches.delete(k))))`);
    await send('Page.reload', { ignoreCache: true });
    await sleep(4500);

    console.log('[版本]', await ev(`[...document.scripts].map(s=>s.src).filter(s=>s.includes('source.js'))[0]`));
    console.log('[按钮存在]', await ev(`(function(){var b=document.querySelector('#btnBili');return !!b && b.getAttribute('title');})()`));

    // 用 Source 层直接测 biliMeta（歌曲名=孤勇者）
    const bm = await ev(`window.Source.biliMeta({n:'孤勇者',a:'陈奕迅'}).then(m=>({url:(m.url||'').slice(0,60),dur:m.dur,from:m.from,title:(m.title||'').slice(0,30)})).catch(e=>({ERR:e.message}))`);
    console.log('[biliMeta]', JSON.stringify(bm));

    if (bm && bm.url && !bm.ERR) {
      // 用 audio 播放 B站代理流
      const full = await ev(`(function(){return new Promise(function(res){
        var a=document.querySelector('#audio');
        window.Source.biliMeta({n:'孤勇者',a:'陈奕迅'}).then(function(m){
          a.src=m.url; a.play().then(function(){res({played:true});}).catch(function(e){res({played:false,err:e.name+':'+e.message});});
        }).catch(function(e){res({ERR:e.message});});
        setTimeout(function(){res({timeout:true});},20000);
      });})()`);
      await sleep(5000);
      const st = await ev(`(function(){var a=document.querySelector('#audio');return {paused:a.paused,t:+a.currentTime.toFixed(1),dur:a.duration,ready:a.readyState,err:a.error&&a.error.code};})()`);
      console.log('[播放]', JSON.stringify(full), JSON.stringify(st));
      console.log('[结果]', st && !st.paused && st.t > 0 && st.dur > 120 ? 'PASS 完整版' : 'FAIL');
    }
  } catch (e) { console.error('异常:', e.message); }
  finally { if (ws) ws.close(); chrome.kill('SIGKILL'); }
  process.exit(0);
})();
