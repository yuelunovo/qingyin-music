/* 批量实测热门歌在浏览器内能否真正播放，定位"音源不可用"根因 */
const { spawn } = require('child_process');
const SITE = 'https://qingyin-music.yuelunovo.dpdns.org/';
const CDP = 9363;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SONGS = [
  { id: '1901371647', n: '孤勇者' },
  { id: '1330348068', n: '起风了' },
  { id: '5257138', n: '屋顶-周杰伦' },
  { id: '2668397359', n: '晴天' }
];

(async () => {
  const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
    '--autoplay-policy=no-user-gesture-required',
    '--remote-debugging-port=' + CDP, '--user-data-dir=/tmp/hot-' + Date.now(),
    '--window-size=1280,800', 'about:blank'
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
      const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true });
      if (r.result?.exceptionDetails) return { ERR: r.result.exceptionDetails.text };
      return r.result?.result?.value;
    };
    await send('Runtime.enable'); await send('Page.enable');
    await send('Page.navigate', { url: SITE });
    await sleep(4500);

    for (const s of SONGS) {
      // meta 解析
      const meta = await ev(`window.Source.meta({id:'${s.id}',s:'netease',pic:'',n:'${s.n}'},'high')
        .then(m=>({url:(m.url||'').slice(0,70),ok:!!m.url})).catch(e=>({ERR:e.message}))`);
      // 直接用 audio 播放该 url
      const play = await ev(`(function(){
        return new Promise(function(res){
          var a=document.querySelector('#audio');
          a.src='${s.id}'===''?'':a.src; // no-op
          window.Source.meta({id:'${s.id}',s:'netease',pic:'',n:'${s.n}'},'high').then(function(m){
            a.src=m.url;
            a.play().then(function(){res({played:true});}).catch(function(e){res({played:false,err:e.name+':'+e.message});});
          }).catch(function(e){res({metaErr:e.message});});
          setTimeout(function(){res({timeout:true,ready:a.readyState,net:a.networkState});},12000);
        });
      })()`);
      await sleep(4000);
      const state = await ev(`(function(){var a=document.querySelector('#audio');return {paused:a.paused,t:+a.currentTime.toFixed(2),dur:a.duration,ready:a.readyState,err:a.error&&a.error.code,src:(a.currentSrc||'').slice(0,60)};})()`);
      console.log(`[${s.n}] meta=${JSON.stringify(meta)} play=${JSON.stringify(play)} state=${JSON.stringify(state)}`);
    }
  } catch (e) { console.error('异常:', e.message); }
  finally { if (ws) ws.close(); chrome.kill('SIGKILL'); }
  process.exit(0);
})();
