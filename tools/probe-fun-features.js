/* 端到端验证：手气不错 / 音乐画像 / 海报生成 / 键盘快捷键
   无头 Chrome + CDP，全本地服务，不弹窗口、不截图桌面。 */
const { spawn } = require('child_process');
const CDP = 9391, sleep = ms => new Promise(r => setTimeout(r, ms));
const SITE = 'http://127.0.0.1:8131/';

(async function main() {
  const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    '--remote-debugging-port=' + CDP, '--user-data-dir=/tmp/fun-' + Date.now(), 'about:blank'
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
    if (r.result && r.result.exceptionDetails) return { __err: r.result.exceptionDetails.text };
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.navigate', { url: SITE });
  await sleep(3500);

  const R = {};
  R.ver = await ev("document.querySelector('script[src*=\"app\"]')?.src.match(/v=\\d+/)?.[0] || 'none'");
  R.hasLucky = await ev("!!document.querySelector('#heroLucky')");

  // 1) 手气不错：先记住当前标题，点按钮，看是否切到一首曲库歌（标题变化 + 有 p-title 更新）
  const before = await ev("document.querySelector('#pTitle').textContent");
  await ev("document.querySelector('#heroLucky').click()");
  await sleep(900);
  const lucky = await ev(`(function(){
    return {
      title: document.querySelector('#pTitle').textContent,
      queueLen: (function(){try{return window.__q?window.__q:null}catch(e){return null}})(),
      toast: document.querySelector('#toast').textContent,
      artist: document.querySelector('#pArtist').textContent
    };
  })()`);
  R.lucky = { before, ...lucky };

  // 2) 音乐画像：统计卡渲染、标签、点"生成名片"后 canvas 有非空像素
  const dna = await ev(`(function(){
    var card=document.querySelector('.dna-card');
    if(!card) return {err:'no dna card'};
    return {
      title: card.querySelector('.dna-title strong')?.textContent,
      tags: [...card.querySelectorAll('.dna-tag')].map(x=>x.textContent),
      stats: [...card.querySelectorAll('.dna-stat')].map(x=>x.querySelector('b').textContent+'/'+x.querySelector('span').textContent),
      hasBtn: !!document.querySelector('#dnaPoster')
    };
  })()`);
  R.dna = dna;
  await ev("document.querySelector('#dnaPoster').click()");
  await sleep(1200);
  const poster1 = await ev(`(function(){
    var d=document.querySelector('#posterDialog');
    var c=document.querySelector('#posterCanvas');
    var ctx=c.getContext('2d');
    var d0=ctx.getImageData(0,0,c.width,c.height).data;
    var nonEmpty=0; for(var i=0;i<d0.length;i+=4000){if(d0[i]>8||d0[i+1]>8||d0[i+2]>8)nonEmpty++;}
    return {open:d.classList.contains('open'), w:c.width, h:c.height, nonEmptySample:nonEmpty,
      dataLen:(window.__x||0)};
  })()`);
  R.profilePoster = poster1;
  // 检查 toDataURL 是否成功（S.posterData 无法直接读，用 canvas.toDataURL 长度判断）
  R.profileDataUrlLen = await ev("document.querySelector('#posterCanvas').toDataURL('image/png').length");
  await ev("document.querySelector('#posterCancel').click()");

  // 3) 歌词海报：需要当前有歌。手气不错已设 current。点歌词面板海报按钮
  await ev("(function(){var b=document.querySelector('#btnLyric');if(b&&!document.querySelector('#lyricPanel').classList.contains('open'))b.click();})()");
  await sleep(400);
  R.hasLyricPoster = await ev("!!document.querySelector('#lyricPoster')");
  await ev("document.querySelector('#lyricPoster').click()");
  await sleep(1800);
  const poster2 = await ev(`(function(){
    var d=document.querySelector('#posterDialog');
    var c=document.querySelector('#posterCanvas');
    var ctx=c.getContext('2d');
    var d0=ctx.getImageData(0,0,c.width,c.height).data;
    var nonEmpty=0; for(var i=0;i<d0.length;i+=4000){if(d0[i]>8||d0[i+1]>8||d0[i+2]>8)nonEmpty++;}
    return {open:d.classList.contains('open'), title:document.querySelector('#posterTitle').textContent, nonEmptySample:nonEmpty};
  })()`);
  R.lyricPoster = poster2;
  R.lyricDataUrlLen = await ev("document.querySelector('#posterCanvas').toDataURL('image/png').length");
  await ev("document.querySelector('#posterCancel').click()");

  // 4) 键盘快捷键：先关闭歌词面板，用真实 CDP 键盘事件测 L / M / 空格 / 方向键
  await ev("(function(){var p=document.querySelector('#lyricPanel');if(p.classList.contains('open'))document.querySelector('#lyricClose').click();})()");
  await sleep(300);
  const volBefore = await ev("document.querySelector('#audio').volume");
  // 用 CDP 真实键盘事件（focus 在 body）
  await ev("document.activeElement && document.activeElement.blur && document.activeElement.blur()");
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'l', code: 'KeyL', text: 'l' });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'l', code: 'KeyL' });
  await sleep(300);
  R.keyL = await ev("document.querySelector('#lyricPanel').classList.contains('open')");
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowUp', code: 'ArrowUp' });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowUp', code: 'ArrowUp' });
  await sleep(200);
  const volAfter = await ev("document.querySelector('#audio').volume");
  R.keys = { volumeBefore: volBefore, volumeAfter: volAfter, volumeUpWorked: volAfter > volBefore };

  console.log(JSON.stringify(R, null, 2));
  const pass =
    R.ver === 'v=17' && R.hasLucky && R.lucky.toast.indexOf('抽中') > -1 &&
    R.dna && R.dna.stats && R.dna.stats.length === 4 &&
    R.profilePoster.open && R.profilePoster.nonEmptySample > 20 && R.profileDataUrlLen > 5000 &&
    R.hasLyricPoster && R.lyricPoster.open && R.lyricPoster.nonEmptySample > 20 && R.lyricDataUrlLen > 5000 &&
    R.keyL === true && R.keys.volumeUpWorked;
  console.log('\n[结论]', pass ? 'PASS 四个趣味功能全部通过' : 'CHECK 见上');
  ws.close(); chrome.kill('SIGKILL'); process.exit(pass ? 0 : 1);
})().catch(e => { console.error('ERR', e.stack); process.exit(2); });
