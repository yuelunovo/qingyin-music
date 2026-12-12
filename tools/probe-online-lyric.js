/* 线上歌词全链路实测：直连（模拟普通用户），搜索 Mili -> 播放 City Blue -> 打开歌词面板 */
const { spawn } = require('child_process');
const path = require('path');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9357;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const OUT = path.join(__dirname, '..', 'screenshots');
const SITE = process.env.QY_SITE || 'https://qingyin-music.yuelunovo.dpdns.org/';

(async () => {
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run',
    '--no-proxy-server', '--autoplay-policy=no-user-gesture-required',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(OUT, 'online-lyric-' + Date.now())}`, 'about:blank'], { stdio: 'ignore' });
  let ws; const events = [];
  try {
    for (let i = 0; i < 60; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) break; } catch (e) {} await sleep(300); }
    const tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
    await new Promise(r => { ws.onopen = r; });
    let seq = 0; const p = new Map();
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.id && p.has(m.id)) { p.get(m.id)(m.result); p.delete(m.id); }
      if (m.method) events.push(m);
    };
    const send = (method, params = {}) => new Promise(r => { const id = ++seq; p.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
    const ev = async x => {
      const r = await send('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) return { ERR: JSON.stringify(r.exceptionDetails).slice(0, 300) };
      return r.result.value;
    };
    await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable');

    await send('Page.navigate', { url: SITE }); await sleep(3500);
    console.log('[页面标题]', JSON.stringify(await ev(`document.title`)));
    console.log('[初始状态]', JSON.stringify(await ev(`({
      status:document.querySelector('#status')?.textContent||'',
      worker:window.QINGYIN_CACHE_WORKER||'',
      online:!document.querySelector('#view')?.classList.contains('offline')
    })`)));

    // 搜索 mili
    await ev(`(async()=>{
      const i=document.querySelector('#searchInput');
      if(!i) return 'no-input';
      i.value='mili'; i.dispatchEvent(new Event('input',{bubbles:true}));
      i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
      await new Promise(r=>setTimeout(r,8000));
      return document.querySelectorAll('.track-row').length;
    })()`).then(n => console.log('[搜索结果行数]', n));

    // 点击 City Blue
    const clicked = await ev(`(async()=>{
      const rows=[...document.querySelectorAll('.track-row')];
      const row=rows.find(r=>/City Blue/i.test(r.textContent)) || rows[0];
      if(!row) return {err:'无结果行',rows:rows.length};
      row.click();
      await new Promise(r=>setTimeout(r,7000));
      return {title:document.querySelector('#pTitle')?.textContent||'',artist:document.querySelector('#pArtist')?.textContent||'',status:document.querySelector('#status')?.textContent||''};
    })()`);
    console.log('[点击播放]', JSON.stringify(clicked));

    // 打开歌词面板
    const btn = await ev(`(()=>{
      const b=document.querySelector('#lyricBtn')||document.querySelector('[data-act=lyric]');
      if(b) b.click();
      return b?b.id:'no-btn';
    })()`);
    await sleep(5000);
    console.log('[歌词按钮]', btn);
    console.log('[歌词面板]', JSON.stringify(await ev(`(()=>({
      title:document.querySelector('#lyricTitle')?.textContent||'',
      body:document.querySelector('#lyricBody')?.textContent?.slice(0,180)||'',
      pCount:document.querySelectorAll('#lyricBody p').length,
      open:document.querySelector('#lyricPanel')?.className||''
    }))()`)));

    // IDB 歌词记录
    console.log('[IDB歌词]', JSON.stringify(await ev(`(async()=>new Promise(res=>{
      const req=indexedDB.open('qingyin-cache-v1');
      req.onsuccess=()=>{
        const db=req.result;
        if(!db.objectStoreNames.contains('lyrics')){res({err:'无lyrics store'});return;}
        const g=db.transaction('lyrics','readonly').objectStore('lyrics').getAll();
        g.onsuccess=()=>res(g.result.map(r=>({id:r.id,len:(r.text||'').length,sample:(r.text||'').slice(0,50)})));
        g.onerror=()=>res({err:'getAll失败'});
      };
      req.onerror=()=>res({err:'open失败'});
    }))()`)));

    // 歌词相关网络
    const lyricNet = events.filter(e => {
      const s = JSON.stringify(e.params || {});
      return s.includes('type=lrc') || s.includes('a=lrc');
    }).map(e => {
      const p = e.params || {};
      const req = p.request || {}, resp = p.response || {};
      return {
        m: e.method, url: (req.url || resp.url || '').slice(0, 160),
        status: resp.status, mime: resp.mimeType,
        reason: p.errorText || ''
      };
    });
    console.log('[歌词网络事件]', JSON.stringify(lyricNet.slice(0, 20), null, 1));

    // 所有失败请求，看看是不是歌词被拦
    const failed = events.filter(e => e.method === 'Network.loadingFailed')
      .map(e => ({ url: (e.params.requestId || ''), text: e.params.errorText }));
    console.log('[失败请求数]', failed.length, JSON.stringify(failed.slice(0, 10)));
  } catch (e) { console.error('ERR', e.stack || e); }
  finally { if (ws) ws.close(); chrome.kill(); }
})();
