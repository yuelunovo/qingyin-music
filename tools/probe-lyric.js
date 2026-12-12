/* 诊断：City Blue 有歌词但抓不到 */
const { spawn } = require('child_process');
const path = require('path');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9343;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const OUT = path.join(__dirname, '..', 'screenshots');

(async () => {
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run',
    '--autoplay-policy=no-user-gesture-required',
    '--proxy-server=http://127.0.0.1:65222', '--proxy-bypass-list=<-loopback>',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(OUT, 'lyric-' + Date.now())}`, 'about:blank'], { stdio: 'ignore' });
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

    // 直接测试：页面里 fetch 歌词 URL 能否拿到
    await send('Page.navigate', { url: 'http://127.0.0.1:8123/' }); await sleep(2500);
    const direct = await ev(`(async()=>{
      const url='https://api.injahow.cn/meting/?server=tencent&type=lrc&id=003xtKla3EH6rg';
      try {
        const r=await fetch(url,{mode:'cors',cache:'force-cache'});
        const t=await r.text();
        return {ok:r.ok,status:r.status,len:t.length,sample:t.slice(0,80)};
      } catch(e){ return {ERR:String(e)}; }
    })()`);
    console.log('[直接fetch歌词]', JSON.stringify(direct));

    // 搜 mili 并点 City Blue
    await ev(`(async()=>{const i=document.querySelector('#searchInput');i.value='mili';i.dispatchEvent(new Event('input',{bubbles:true}));await new Promise(r=>setTimeout(r,9000));return document.querySelectorAll('.track-row').length})()`).then(n=>console.log('[搜索结果数]', n));
    const clicked = await ev(`(()=>{const rows=[...document.querySelectorAll('.track-row')].filter(Boolean);return rows.length})()`).catch(()=>null);
    const clickRes = await ev(`(async()=>{
      const rows=[...document.querySelectorAll('.track-row')];
      const row=rows.find(r=>/City Blue/i.test(r.textContent));
      if(!row) return {err:'无City Blue行',rows:rows.length};
      row.click();
      await new Promise(r=>setTimeout(r,6000));
      return {artist:document.querySelector('#pArtist')?.textContent||'', status:document.querySelector('#status')?.textContent||''};
    })()`).catch(e=>({ERR:String(e)}));
    console.log('[点击City Blue]', JSON.stringify(clickRes));

    // 打开歌词面板
    await ev(`(()=>{const b=document.querySelector('#lyricBtn')||document.querySelector('[data-act=lyric]');if(b)b.click();return b?b.id:'no-btn'})()`);
    await sleep(4000);
    const lyricDom = await ev(`(()=>({
      title:document.querySelector('#lyricTitle')?.textContent||'',
      body:document.querySelector('#lyricBody')?.textContent?.slice(0,120)||'',
      pCount:document.querySelectorAll('#lyricBody p').length,
      panelOpen:document.querySelector('#lyricPanel')?.classList.contains('open')
    }))()`);
    console.log('[歌词面板DOM]', JSON.stringify(lyricDom));

    // 从 IDB 读 lyrics
    const idb = await ev(`(async()=>{
      return new Promise(res=>{
        const req=indexedDB.open('qingyin-cache-v1');
        req.onsuccess=()=>{
          const db=req.result;
          if(!db.objectStoreNames.contains('lyrics')){res({err:'无lyrics store'});return;}
          const tx=db.transaction('lyrics','readonly');
          const g=tx.objectStore('lyrics').getAll();
          g.onsuccess=()=>res(g.result.map(r=>({id:r.id,len:(r.text||'').length,sample:(r.text||'').slice(0,60)})));
          g.onerror=()=>res({err:'getAll失败'});
        };
        req.onerror=()=>res({err:'open失败'});
      });
    })()`);
    console.log('[IDB歌词]', JSON.stringify(idb));

    // meta 返回的 lrc 地址
    const metaLrc = await ev(`(async()=>{
      const row=[...document.querySelectorAll('.track-row')].find(r=>/City Blue/i.test(r.textContent));
      if(!row||!window.Source) return {err:'无行或Source未暴露'};
      return {src:document.querySelector('audio')?.src?.slice(0,60)||''};
    })()`);
    console.log('[audio src]', JSON.stringify(metaLrc));

    // 歌词相关网络事件
    const lyricNet = events.filter(e => {
      const u = (e.params?.request?.url || e.params?.response?.url || e.params?.requestId || '');
      const s = JSON.stringify(e.params || {});
      return s.includes('type=lrc') || s.includes('lyric');
    }).map(e => ({ m: e.method, d: JSON.stringify(e.params).slice(0, 220) }));
    console.log('[歌词网络事件]', JSON.stringify(lyricNet.slice(0, 12), null, 1));
  } catch (e) { console.error('ERR', e.stack || e); }
  finally { if (ws) ws.close(); chrome.kill(); }
})();
