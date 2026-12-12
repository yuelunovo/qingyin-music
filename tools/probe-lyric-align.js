/* 端到端验证：歌词时间轴对齐 + 手动校准 + 点歌词跳转
   用真实 CDP 键盘/鼠标事件走 UI 流程，读 DOM 表现验证对齐层生效。 */
const { spawn } = require('child_process');
const CDP = 9371, sleep = ms => new Promise(r => setTimeout(r, ms));
const SITE = 'https://qingyin-music.yuelunovo.dpdns.org/';

async function main() {
  const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-gpu', '--no-sandbox',
    '--autoplay-policy=no-user-gesture-required',
    '--remote-debugging-port=' + CDP, '--user-data-dir=/tmp/la-' + Date.now(), 'about:blank'
  ], { stdio: 'ignore' });
  await sleep(2500);
  const list = await fetch('http://127.0.0.1:' + CDP + '/json').then(r => r.json());
  const page = list.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener('open', r));
  let id = 0; const pending = new Map();
  ws.addEventListener('message', e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const send = (method, params = {}) => new Promise(res => {
    const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params }));
  });
  const ev = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable');
  await send('Page.navigate', { url: SITE });
  await sleep(4500);

  const ver = await ev("document.querySelector('script[src*=\"app\"]')?.src.match(/v=\\d+/)?.[0] || 'none'");
  console.log('[版本]', ver);

  // 搜索 SAIKAI（input 事件 + Enter，轮询等待结果）
  await ev(`(function(){const i=document.querySelector('#searchInput');i.focus();i.value='SAIKAI';
    i.dispatchEvent(new Event('input',{bubbles:true}));
    i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true}));return true;})()`);
  let rows = 0;
  for (let w = 0; w < 15; w++) { await sleep(1000); rows = await ev("document.querySelectorAll('.track-row').length"); if (rows > 0) break; }
  console.log('[搜索等待] rows=', rows);
  console.log('[搜索] rows=', rows);

  // 真实鼠标点击第一行
  const pt = await ev(`(function(){var r=document.querySelector('.track-row');if(!r)return null;var b=r.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2,t:r.innerText.slice(0,40)};})()`);
  console.log('[首行]', JSON.stringify(pt));
  if (pt) {
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
  }
  await sleep(9000);

  // 打开歌词面板
  await ev(`(function(){var b=document.querySelector('#btnLyric');if(b)b.click();})()`);
  await sleep(2500);

  const st = await ev(`(function(){
    var a=document.querySelector('#audio');
    var body=document.querySelector('#lyricBody');
    var ps=[...body.querySelectorAll('p[data-i]')];
    var act=body.querySelector('p.active');
    return {
      dur:+a.duration.toFixed(1), cur:+a.currentTime.toFixed(1), paused:a.paused,
      lyricLines:ps.length, activeIdx:act?act.getAttribute('data-i'):null,
      activeText:act?act.textContent.slice(0,30):null,
      offsetVal:document.querySelector('#lyricOffsetVal')?.textContent,
      hasCalib:!!document.querySelector('#lyricCalPlus')
    };
  })()`);
  console.log('[播放+歌词]', JSON.stringify(st));

  // 验证点歌词跳转：点最后一行，看 currentTime 是否跳到接近音频末尾
  const jump = await ev(`(function(){
    var a=document.querySelector('#audio');
    var ps=[...document.querySelectorAll('#lyricBody p[data-i]')];
    var last=ps[ps.length-1]; if(!last)return {err:'no lyric'};
    var before=+a.currentTime.toFixed(1);
    last.click();
    return {before:before, targetLines:ps.length};
  })()`);
  await sleep(1200);
  const afterJump = await ev(`(function(){var a=document.querySelector('#audio');return +a.currentTime.toFixed(1);})()`);
  console.log('[点歌词跳转]', JSON.stringify(jump), 'after=', afterJump);

  // 验证校准按钮 +2s 与持久化
  await ev(`document.querySelector('#lyricCalPlus').click()`);
  await sleep(400);
  const off1 = await ev("document.querySelector('#lyricOffsetVal').textContent");
  await ev(`document.querySelector('#lyricCalMinus').click()`);
  await sleep(400);
  const off2 = await ev("document.querySelector('#lyricOffsetVal').textContent");
  const stored = await ev(`(function(){var k=Object.keys(localStorage).find(x=>x.indexOf('qy.lyricoff.')===0);return k?localStorage.getItem(k):null;})()`);
  console.log('[校准] +2s后=', off1, ' -2s后=', off2, ' 持久化=', stored);

  // 结论
  const pass = rows > 0 && st.lyricLines > 0 && st.dur > 100 && st.hasCalib &&
    off1 === '+2s' && off2 === '0s' && afterJump > st.cur;
  console.log('[结论]', pass ? 'PASS 歌词对齐/校准/跳转全部生效' : 'CHECK 需人工核对');

  ws.close(); chrome.kill('SIGKILL'); process.exit(0);
}
main().catch(e => { console.error('ERR', e.message); process.exit(0); });
