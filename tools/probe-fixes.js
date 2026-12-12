/* 实测三个修复：分页加载更多 / 缓存歌词 / 播放状态恢复 */
const { spawn } = require('child_process');
const path = require('path');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9341;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const OUT = path.join(__dirname, '..', 'screenshots');

(async () => {
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run',
    '--autoplay-policy=no-user-gesture-required',
    '--proxy-server=http://127.0.0.1:65222', '--proxy-bypass-list=<-loopback>',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(OUT, 'fixes-' + Date.now())}`, 'about:blank'], { stdio: 'ignore' });
  let ws;
  try {
    for (let i = 0; i < 60; i++) {
      try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) break; } catch (e) {}
      await sleep(300);
    }
    const tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
    await new Promise(r => { ws.onopen = r; });
    let seq = 0; const p = new Map();
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && p.has(m.id)) { p.get(m.id)(m.result); p.delete(m.id); } };
    const send = (method, params = {}) => new Promise(r => { const id = ++seq; p.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
    const ev = async x => { const r = await send('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400)); return r.result.value; };
    await send('Runtime.enable'); await send('Page.enable');
    await send('Page.navigate', { url: 'http://127.0.0.1:8123/' }); await sleep(2500);

    // --- 测试 1：搜索分页 ---
    await ev(`(async()=>{ const i=document.querySelector('#searchInput'); i.value='SAIKAI'; i.dispatchEvent(new Event('input',{bubbles:true})); await new Promise(r=>setTimeout(r,9000)); return document.querySelectorAll('.track-row').length; })()`).then(n => console.log('搜索首页结果数:', n));
    const more1 = await ev(`(()=>{const b=document.querySelector('#loadMore');return b?{text:b.textContent.trim(),disabled:b.disabled}:null})()`);
    console.log('加载更多按钮:', JSON.stringify(more1));
    if (more1 && !more1.disabled) {
      const after = await ev(`(async()=>{ document.querySelector('#loadMore').click(); await new Promise(r=>setTimeout(r,9000)); return {rows:document.querySelectorAll('.track-row').length, more:!!document.querySelector('#loadMore'), txt:document.querySelector('#loadMore')?.textContent.trim()||''}; })()`);
      console.log('加载更多后:', JSON.stringify(after));
    }

    // --- 测试 2：播放状态恢复 ---
    const status = await ev(`(async()=>{
      const row = [...document.querySelectorAll('.track-row')].find(r => /SAIKAI/i.test(r.textContent) && /Mili/i.test(r.textContent));
      if(!row) return {err:'no row', rows:document.querySelectorAll('.track-row').length};
      row.click();
      await new Promise(r=>setTimeout(r,7000));
      return { artist:document.querySelector('#pArtist').textContent, time:Number(document.querySelector('audio').currentTime.toFixed(1)), paused:document.querySelector('audio').paused };
    })()`);
    console.log('播放状态:', JSON.stringify(status));

    // --- 测试 3：缓存歌词 ---
    const cache = await ev(`(async()=>{
      document.querySelector('#btnCache').click();
      await new Promise(r=>setTimeout(r,25000));
      const dbs = await new Promise(res=>{const r=indexedDB.open('qingyin-cache-v1');r.onsuccess=()=>res(r.result);r.onerror=()=>res(null)});
      if(!dbs) return {err:'no db'};
      const tracks = await new Promise(res=>{const r=dbs.transaction('tracks').objectStore('tracks').getAll();r.onsuccess=()=>res(r.result);r.onerror=()=>res([])});
      const lyrics = await new Promise(res=>{const r=dbs.transaction('lyrics').objectStore('lyrics').getAll();r.onsuccess=()=>res(r.result);r.onerror=()=>res([])});
      return {tracks:tracks.length, lyrics:lyrics.length, lyricKeys:lyrics.map(x=>x.id), hasLrcText:lyrics.some(x=>x.text&&x.text.includes('['))};
    })()`);
    console.log('缓存歌词:', JSON.stringify(cache));

    console.log('完成');
  } catch (e) { console.error('ERR', e); }
  finally { if (ws) ws.close(); chrome.kill(); }
})();
