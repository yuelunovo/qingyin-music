/* 端到端验收：线上搜索 SAIKAI -> 播放 -> 音频真正出声 -> 封面/歌词 */
const { spawn } = require('child_process');
const SITE = process.env.QY_SITE || 'https://qingyin-music.yuelunovo.dpdns.org/';
const CDP = 9355;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
    '--autoplay-policy=no-user-gesture-required',
    '--remote-debugging-port=' + CDP, '--user-data-dir=/tmp/cdp-e2e-' + Date.now(),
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

    // 清 SW 缓存重载，确保拿到 v11
    await ev(`caches.keys().then(ks=>Promise.all(ks.map(k=>caches.delete(k))))`);
    await send('Page.reload', { ignoreCache: true });
    await sleep(4000);

    console.log('[版本]', JSON.stringify(await ev(`({v:[...document.scripts].map(s=>s.src).find(s=>s.includes('source.js'))})`)));

    // 输入搜索：等待脚本绑定完成后用真实键盘输入
    await sleep(3000);
    await ev(`(()=>{const i=document.querySelector('#searchInput');if(!i)return false;i.focus();return true;})()`);
    await send('Input.insertText', { text: 'SAIKAI' });
    await sleep(500);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });

    // 轮询等待结果出现
    let searchInfo = { rows: 0 };
    for (let w = 0; w < 15; w++) {
      await sleep(1000);
      searchInfo = await ev(`(()=>{
        const rows=[...document.querySelectorAll('.track-row')];
        return {rows:rows.length, first:rows[0]?rows[0].innerText.slice(0,80):null};
      })()`);
      if (searchInfo.rows > 0) break;
    }
    console.log('[搜索]', JSON.stringify(searchInfo));

    // 用真实鼠标点击第一行（触发绑定的 click handler）
    const box = await ev(`(()=>{const r=document.querySelector('.track-row');if(!r)return null;const b=r.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2};})()`);
    console.log('[第一行坐标]', JSON.stringify(box));
    if (box) {
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    }
    await sleep(12000);

    const audio = await ev(`(()=>{const a=document.querySelector('audio');return a?{
      paused:a.paused, t:a.currentTime, dur:a.duration, src:(a.currentSrc||'').slice(0,90),
      readyState:a.readyState, err:a.error&&a.error.code}:null;})()`);
    console.log('[音频状态]', JSON.stringify(audio));

    // 等 3 秒看时间是否前进
    const t1 = await ev(`document.querySelector('audio')?.currentTime||0`);
    await sleep(3000);
    const t2 = await ev(`document.querySelector('audio')?.currentTime||0`);
    console.log('[播放进度]', JSON.stringify({ t1: +t1.toFixed(2), t2: +t2.toFixed(2), advancing: t2 > t1 }));

    // 封面与歌词
    const media = await ev(`(()=>{
      const cover=document.querySelector('.p-cover img,.player img,#pCoverImg');
      const lyric=[...document.querySelectorAll('.lyric-line,.lyric-panel p,.lyric-panel .line')];
      return {cover:cover?(cover.src||'').slice(0,80):null, coverLoaded:cover?cover.complete&&cover.naturalWidth>0:false,
        lyricLines:lyric.length, lyricText:(document.querySelector('.lyric-panel')?.innerText||'').slice(0,60)};
    })()`);
    console.log('[封面歌词]', JSON.stringify(media));

    console.log('[结果]', audio && !audio.paused && audio.t > 0 && t2 > t1 ? 'PASS' : 'FAIL');
  } catch (e) {
    console.error('探针异常:', e.message);
  } finally {
    if (ws) ws.close();
    chrome.kill('SIGKILL');
  }
  process.exit(0);
})();
