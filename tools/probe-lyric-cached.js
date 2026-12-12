/* 复现：旧缓存（有音频无歌词）+ force-cache 坏响应 → 歌词抓不到 */
const { spawn } = require('child_process');
const path = require('path');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9344;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const OUT = path.join(__dirname, '..', 'screenshots');

(async () => {
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run',
    '--autoplay-policy=no-user-gesture-required',
    '--proxy-server=http://127.0.0.1:65222', '--proxy-bypass-list=<-loopback>',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(OUT, 'lyc-' + Date.now())}`, 'about:blank'], { stdio: 'ignore' });
  let ws; const events = [];
  try {
    for (let i = 0; i < 60; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) break; } catch (e) {} await sleep(300); }
    const tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
    await new Promise(r => { ws.onopen = r; });
    let seq = 0; const p = new Map();
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && p.has(m.id)) { p.get(m.id)(m.result); p.delete(m.id); } if (m.method) events.push(m); };
    const send = (method, params = {}) => new Promise(r => { const id = ++seq; p.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
    const ev = async x => { const r = await send('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) return { ERR: JSON.stringify(r.exceptionDetails).slice(0, 300) }; return r.result.value; };
    await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable');
    await send('Page.navigate', { url: 'http://127.0.0.1:8123/' }); await sleep(2500);

    // 搜 mili，点 City Blue，等缓存完成
    await ev(`(async()=>{const i=document.querySelector('#searchInput');i.value='mili';i.dispatchEvent(new Event('input',{bubbles:true}));await new Promise(r=>setTimeout(r,9000));return document.querySelectorAll('.track-row').length})()`).then(n=>console.log('[搜索]',n));
    await ev(`(async()=>{const row=[...document.querySelectorAll('.track-row')].find(r=>/City Blue/i.test(r.textContent));if(!row)return 'no row';row.click();await new Promise(r=>setTimeout(r,3000));return 'clicked'})()`).then(x=>console.log('[点歌]',x));
    // 手动触发缓存（若已缓存则跳过）
    const cached = await ev(`(async()=>{
      return new Promise(res=>{
        const req=indexedDB.open('qingyin-cache-v1');
        req.onsuccess=()=>{const db=req.result;const tx=db.transaction('lyrics','readwrite');
          tx.objectStore('lyrics').delete('tencent:003xtKla3EH6rg');
          tx.oncomplete=()=>res('deleted lyrics');};
        req.onerror=()=>res('open fail');
      });
    })()`);
    console.log('[删歌词缓存]', cached);

    // 重新加载页面（模拟用户下次打开），搜 mili，点已缓存的 City Blue
    await send('Page.reload'); await sleep(2500);
    await ev(`(async()=>{const i=document.querySelector('#searchInput');i.value='mili';i.dispatchEvent(new Event('input',{bubbles:true}));await new Promise(r=>setTimeout(r,9000));return document.querySelectorAll('.track-row').length})()`).then(n=>console.log('[重载后搜索]',n));
    const click2 = await ev(`(async()=>{
      const row=[...document.querySelectorAll('.track-row')].find(r=>/City Blue/i.test(r.textContent));
      if(!row)return 'no row';
      row.click();
      await new Promise(r=>setTimeout(r,6000));
      return {artist:document.querySelector('#pArtist')?.textContent||''};
    })()`).then(x=>console.log('[重载后点歌]',JSON.stringify(x)));

    // 打开歌词面板
    const lyricBtn = await ev(`(()=>{const b=document.querySelector('#lyricBtn');if(b){b.click();return 'clicked #lyricBtn'};const all=[...document.querySelectorAll('button')].filter(x=>/歌词/.test(x.title||''));if(all[0]){all[0].click();return 'clicked title btn'};return 'no btn'})()`);
    console.log('[开歌词面板]', lyricBtn);
    await sleep(5000);
    const dom = await ev(`(()=>({title:document.querySelector('#lyricTitle')?.textContent||'',body:document.querySelector('#lyricBody')?.textContent?.slice(0,100)||'',pCount:document.querySelectorAll('#lyricBody p').length,open:document.querySelector('#lyricPanel')?.classList.contains('open')}))()`);
    console.log('[歌词DOM]', JSON.stringify(dom));
    const idb = await ev(`(async()=>new Promise(res=>{const req=indexedDB.open('qingyin-cache-v1');req.onsuccess=()=>{const g=req.result.transaction('lyrics','readonly').objectStore('lyrics').getAll();g.onsuccess=()=>res(g.result.map(r=>({id:r.id,len:(r.text||'').length}))) ;req.onerror=()=>res({err:'open fail'});}))()`);
    console.log('[IDB歌词]', JSON.stringify(idb));

    const lrcNet = events.filter(e => JSON.stringify(e.params||{}).includes('type=lrc')).map(e=>{
      const s=JSON.stringify(e.params);
      let status='';
      if(e.method==='Network.responseReceived') status=' status='+(e.params.response?.status||'');
      return e.method+status;
    });
    console.log('[歌词请求序列]', JSON.stringify(lrcNet));
    const failures = events.filter(e => e.method==='Network.loadingFailed').map(e=>e.params.errorText);
    console.log('[网络失败]', JSON.stringify(failures.slice(0,8)));
  } catch (e) { console.error('ERR', e.stack || e); }
  finally { if (ws) ws.close(); chrome.kill(); }
})();
