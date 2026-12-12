const { spawn } = require('child_process');
const CDP = 9402, sleep = ms => new Promise(r=>setTimeout(r,ms));
(async function(){
  const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe',[
    '--headless=new','--disable-gpu','--no-sandbox','--mute-audio',
    '--autoplay-policy=no-user-gesture-required','--remote-debugging-port='+CDP,
    '--user-data-dir=/tmp/a2-'+Date.now(),'about:blank'],{stdio:'ignore'});
  await sleep(2500);
  const list=await fetch('http://127.0.0.1:'+CDP+'/json').then(r=>r.json());
  const ws=new WebSocket(list.find(t=>t.type==='page').webSocketDebuggerUrl);
  await new Promise(r=>ws.addEventListener('open',r));
  let id=0;const p=new Map();
  ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id&&p.has(m.id)){p.get(m.id)(m);p.delete(m.id);}});
  const send=(me,pa={})=>new Promise(res=>{const n=++id;p.set(n,res);ws.send(JSON.stringify({id:n,method:me,params:pa}));});
  const ev=async x=>{const r=await send('Runtime.evaluate',{expression:x,returnByValue:true,awaitPromise:true});return r.result?.result?.value;};
  await send('Runtime.enable');await send('Page.enable');await send('Page.navigate',{url:'http://127.0.0.1:8131/'});
  for(let w=0;w<25;w++){if(await ev("document.querySelectorAll('.track-row').length>0"))break;await sleep(1000);}
  await ev("document.querySelector('.track-row').click()");
  await sleep(5000);
  await ev("(function(){if(!document.querySelector('#lyricPanel').classList.contains('open'))document.querySelector('#btnLyric').click();})()");
  await sleep(1000);
  // 跳到 20s，期望高亮接近 19.56s 的"分分合合太多"
  await ev("(function(){var a=document.querySelector('#audio');a.pause();a.currentTime=20;})()");
  await sleep(800);
  await ev("(function(){var a=document.querySelector('#audio');a.play().catch(function(){});})()");
  await sleep(1200);
  const r=await ev(`(function(){var a=document.querySelector('#audio');var act=document.querySelector('#lyricBody p.active');
    var ps=[...document.querySelectorAll('#lyricBody p[data-i]')];var idx=act?+act.getAttribute('data-i'):-1;
    return {cur:+a.currentTime.toFixed(1), active:act?act.textContent:null, idx:idx,
      neighbors:ps.slice(Math.max(0,idx-1),idx+2).map(x=>x.textContent)};})()`);
  console.log('跳到20s:',JSON.stringify(r));
  const pass = r.active && /分分合合|示弱|过去/.test(r.active);
  console.log('[结论]',pass?'✅ PASS 20s高亮对应19.56s歌词(scale=1正确)':'CHECK 高亮='+r.active);
  ws.close();chrome.kill('SIGKILL');process.exit(pass?0:1);
})().catch(e=>{console.error(e.stack);process.exit(2);});
