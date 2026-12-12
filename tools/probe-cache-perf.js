/* 缓存性能诊断：测量 getAll 全量 Blob 读取与一次完整缓存的耗时/长任务 */
const { spawn } = require('child_process');
const path = require('path');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9375;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const OUT = path.join(__dirname, '..', 'screenshots');
const SITE = process.env.QY_SITE || 'https://qingyin-music.yuelunovo.dpdns.org/';

(async () => {
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-proxy-server',
    '--autoplay-policy=no-user-gesture-required', `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(OUT, 'cacheperf-' + Date.now())}`, 'about:blank'], { stdio: 'ignore' });
  let ws;
  try {
    for (let i = 0; i < 60; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) break; } catch (e) {} await sleep(300); }
    const tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
    await new Promise(r => { ws.onopen = r; });
    let seq = 0; const p = new Map();
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && p.has(m.id)) { p.get(m.id)(m.result); p.delete(m.id); } };
    const send = (method, params = {}) => new Promise(r => { const id = ++seq; p.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
    const ev = async x => {
      const r = await send('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) return { ERR: JSON.stringify(r.exceptionDetails).slice(0, 300) };
      return r.result.value;
    };
    await send('Runtime.enable'); await send('Page.enable');
    await send('Page.navigate', { url: SITE }); await sleep(6000);

    console.log('[现有缓存]', JSON.stringify(await ev(`(async()=>{
      const t=performance.now(); const rows=await CacheDB.all('tracks');
      return {n:rows.length,ms:Math.round(performance.now()-t),
        mb:Math.round(rows.reduce((s,r)=>s+((r.blob&&r.blob.size)||0),0)/1048576*10)/10};
    })()`)));

    // 放大场景：塞 40 首 × 5MB 假缓存，模拟重度用户
    console.log('[填充40首]', JSON.stringify(await ev(`(async()=>{
      const blob=new Blob([new Uint8Array(5*1024*1024)],{type:'audio/mpeg'});
      const t=performance.now();
      for(let i=0;i<40;i++) await CacheDB.put('tracks',{id:'fake:'+i,meta:{id:'f'+i,n:'测试'+i,a:'x',s:'tencent',d:200},blob,at:Date.now()-i*1000});
      return {ms:Math.round(performance.now()-t)};
    })()`)));
    await send('Page.reload'); await sleep(8000);
    console.log('[40首 getAll]', JSON.stringify(await ev(`(async()=>{
      const t=performance.now();const rows=await CacheDB.all('tracks');
      return {n:rows.length,ms:Math.round(performance.now()-t)};
    })()`)));
    console.log('[离线页渲染]', JSON.stringify(await ev(`(async()=>{
      const t=performance.now();
      document.querySelector('[data-view="offline"]')?.click();
      await new Promise(r=>setTimeout(r,120));
      return {ms:Math.round(performance.now()-t),rows:document.querySelectorAll('.track-row').length};
    })()`)));

    await ev(`window.__long=[];new PerformanceObserver(l=>l.getEntries().forEach(e=>window.__long.push(Math.round(e.duration)))).observe({entryTypes:['longtask']});1`);

    // 关闭自动缓存避免干扰
    await ev(`localStorage.setItem('qy.autocache','false');1`);
    await send('Page.reload'); await sleep(6000);
    await ev(`window.__long=[];new PerformanceObserver(l=>l.getEntries().forEach(e=>window.__long.push(Math.round(e.duration)))).observe({entryTypes:['longtask']});1`);

    // 播放一首歌，然后缓存另一首
    const result = await ev(`(async()=>{
      const rows=[...document.querySelectorAll('.track-row')];
      rows[0]?.click(); await new Promise(r=>setTimeout(r,5000));
      const before=await CacheDB.all('tracks');
      const target=rows.find(r=>{
        const name=r.textContent.slice(0,12);
        return !before.some(b=>b.meta&&b.meta.n&&name.includes(b.meta.n.slice(0,6)));
      })||rows[1];
      const title=target.textContent.slice(0,16);
      const t=performance.now(); target.click();
      // 点缓存按钮
      const btn=document.querySelector('#btnCache'); btn.click();
      let done=false, status='';
      for(let i=0;i<150;i++){
        await new Promise(r=>setTimeout(r,400));
        status=document.querySelector('#toast').textContent;
        if(/已缓存|缓存失败|已经缓存/.test(status)){done=true;break;}
      }
      const ms=Math.round(performance.now()-t);
      const after=await CacheDB.all('tracks');
      return {title,ms,done,status,add:after.length-before.length,long:window.__long.slice(-20)};
    })()`);
    console.log('[缓存一首]', JSON.stringify(result));
    console.log('[缓存后 getAll]', JSON.stringify(await ev(`(async()=>{
      const t=performance.now();const rows=await CacheDB.all('tracks');
      return {n:rows.length,ms:Math.round(performance.now()-t)};
    })()`)));
  } catch (e) { console.error('ERR', e.stack || e); }
  finally { if (ws) ws.close(); chrome.kill(); }
})();
