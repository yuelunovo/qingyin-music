const { spawn } = require('child_process');
const CDP = 9401, sleep = ms => new Promise(r=>setTimeout(r,ms));
const SITE = process.env.SITE || 'http://127.0.0.1:8131/';
(async function(){
  const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe',[
    '--headless=new','--disable-gpu','--no-sandbox','--mute-audio',
    '--autoplay-policy=no-user-gesture-required','--remote-debugging-port='+CDP,
    '--user-data-dir=/tmp/lf-'+Date.now(),'about:blank'],{stdio:'ignore'});
  await sleep(2500);
  const list = await fetch('http://127.0.0.1:'+CDP+'/json').then(r=>r.json());
  const ws = new WebSocket(list.find(t=>t.type==='page').webSocketDebuggerUrl);
  await new Promise(r=>ws.addEventListener('open',r));
  let id=0;const p=new Map();const errs=[];
  ws.addEventListener('message',e=>{const m=JSON.parse(e.data);
    if(m.method==='Runtime.exceptionThrown')errs.push(m.params.exceptionDetails.text);
    if(m.id&&p.has(m.id)){p.get(m.id)(m);p.delete(m.id);}});
  const send=(me,pa={})=>new Promise(res=>{const n=++id;p.set(n,res);ws.send(JSON.stringify({id:n,method:me,params:pa}));});
  const ev=async x=>{const r=await send('Runtime.evaluate',{expression:x,returnByValue:true,awaitPromise:true});return r.result?.result?.value;};
  await send('Runtime.enable');await send('Page.enable');await send('Page.navigate',{url:SITE});
  const ver = await ev("document.querySelector('script[src*=\"app\"]').src").then(s=>(s||'').match(/v=\d+/)?.[0]);
  for(let w=0;w<25;w++){if(await ev("document.querySelectorAll('.track-row').length>0"))break;await sleep(1000);}

  // 打开歌词面板（点首页第一行）
  await ev("document.querySelector('.track-row').click()");
  await sleep(5000);
  await ev("(function(){if(!document.querySelector('#lyricPanel').classList.contains('open'))document.querySelector('#btnLyric').click();})()");
  await sleep(1500);

  const R = {ver};
  R.diag = await ev(`(function(){
    var a=document.querySelector('#audio');
    var ps=[...document.querySelectorAll('#lyricBody p[data-i]')];
    var texts=ps.map(p=>p.textContent);
    var meta=texts.filter(t=>/^(作词|作曲|编曲|制作人|混音|母带|监制|封面|录音|和声|音频|剪辑|工程师|设计|OP|SP)\s*[:：]/i.test(t));
    var act=document.querySelector('#lyricBody p.active');
    return {lines:ps.length, first3:texts.slice(0,3), last3:texts.slice(-3),
      metaCount:meta.length, metaSample:meta.slice(0,3),
      active:act?act.textContent:null, activeIdx:act?act.getAttribute('data-i'):null,
      dur:+a.duration.toFixed(1), cur:+a.currentTime.toFixed(1),
      title:document.querySelector('#pTitle').textContent, offset:document.querySelector('#lyricOffsetVal').textContent};
  })()`);

  // 验证 offset 仍可校准
  await ev("document.querySelector('#lyricCalPlus').click()");
  await sleep(300);
  R.offsetAfterPlus = await ev("document.querySelector('#lyricOffsetVal').textContent");
  R.errs = errs.length;
  console.log(JSON.stringify(R,null,2));

  // 判定：无制作名单行、首句不是制作人、offset 可校准
  const pass = R.diag.lines>0 && R.diag.metaCount===0 &&
    !/^(作词|作曲|编曲|制作人)/.test(R.diag.first3[0]||'') &&
    R.offsetAfterPlus==='+2s' && errs.length===0;
  console.log('[结论]',pass?'✅ PASS 制作名单已过滤/对齐修复/校准可用':'CHECK');
  ws.close();chrome.kill('SIGKILL');process.exit(pass?0:1);
})().catch(e=>{console.error(e.stack);process.exit(2);});
