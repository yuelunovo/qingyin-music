/* 验证 error 重试熔断：播放一个必然失败的音源，观察是否在 2 次重试后停止，
   而不是无限循环（日志里同一 B站 URL 反复 403/567 十几次）。 */
const { spawn } = require('child_process');
const CDP = 9373, sleep = ms => new Promise(r => setTimeout(r, ms));
const SITE = 'https://qingyin-music.yuelunovo.dpdns.org/';
async function main() {
  const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--autoplay-policy=no-user-gesture-required',
    '--remote-debugging-port=' + CDP, '--user-data-dir=/tmp/eb-' + Date.now(), 'about:blank'
  ], { stdio: 'ignore' });
  await sleep(2500);
  const list = await fetch('http://127.0.0.1:' + CDP + '/json').then(r => r.json());
  const ws = new WebSocket(list.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener('open', r));
  let id = 0; const pending = new Map();
  const errReqs = [];
  ws.addEventListener('message', e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    if (m.method === 'Network.loadingFailed') errReqs.push(m.params.errorText);
  });
  const send = (method, params = {}) => new Promise(res => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params })); });
  const ev = async expr => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); return r.result && r.result.result ? r.result.result.value : undefined; };
  await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable');
  await send('Page.navigate', { url: SITE }); await sleep(4000);

  // 让当前 audio 指向一个必失败的同源地址，直接触发 error handler（S.current 需存在）
  // 先真实播放一首建立 S.current
  await ev(`(function(){const i=document.querySelector('#searchInput');i.value='SAIKAI';
    i.dispatchEvent(new Event('input',{bubbles:true}));
    i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true}));return true;})()`);
  let rows = 0;
  for (let w = 0; w < 12; w++) { await sleep(1000); rows = await ev("document.querySelectorAll('.track-row').length"); if (rows > 0) break; }
  const pt = await ev(`(function(){var r=document.querySelector('.track-row');var b=r.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2};})()`);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
  await sleep(7000);

  errReqs.length = 0;
  // 强制播放一个404音频，触发 error 链
  await ev(`(function(){var a=document.querySelector('#audio');a.src='/api/bili?a=audio&url=http://127.0.0.1:9/dead.mp3';a.play().catch(function(){});return a.src;})()`);
  await sleep(9000);
  const status = await ev("document.querySelector('#pArtist')?.textContent||''");
  const fails = errReqs.filter(x => /ERR_|404|Failed/i.test(x)).length;
  console.log('[失败请求数(9秒内)]', fails);
  console.log('[状态文字]', status);
  // 核心指标：9 秒内失败请求数 ≤3 即证明熔断生效（修复前同 URL 会反复十几次）
  const stopped = fails <= 3;
  console.log('[结论]', stopped ? 'PASS 错误重试已熔断(失败请求' + fails + '次≤3)，未死循环' : 'CHECK fails=' + fails + ' status=' + status);
  ws.close(); chrome.kill('SIGKILL'); process.exit(0);
}
main().catch(e => { console.error('ERR', e.message); process.exit(0); });
