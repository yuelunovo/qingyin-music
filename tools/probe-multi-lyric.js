/* 线上抽查多首歌的歌词：首页推荐前 3 首 + 搜索结果前 2 首 */
const { spawn } = require('child_process');
const path = require('path');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9361;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const OUT = path.join(__dirname, '..', 'screenshots');
const SITE = process.env.QY_SITE || 'https://qingyin-music.yuelunovo.dpdns.org/';

(async () => {
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-proxy-server',
    '--autoplay-policy=no-user-gesture-required', `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(OUT, 'multi-lyric-' + Date.now())}`, 'about:blank'], { stdio: 'ignore' });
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
      if (r.exceptionDetails) return { ERR: JSON.stringify(r.exceptionDetails).slice(0, 200) };
      return r.result.value;
    };
    await send('Page.navigate', { url: SITE }); await sleep(4000);

    for (let i = 0; i < 3; i++) {
      const r = await ev(`(async()=>{
        const rows=[...document.querySelectorAll('.track-row')];
        if(!rows[${i}]) return {err:'无曲目',total:rows.length};
        const name=rows[${i}].textContent.slice(0,50);
        rows[${i}].click();
        await new Promise(r=>setTimeout(r,6000));
        return {name, title:document.querySelector('#pTitle')?.textContent||'',
          pCount:document.querySelectorAll('#lyricBody p').length,
          body:document.querySelector('#lyricBody')?.textContent?.slice(0,60)||''};
      })()`);
      console.log(`[首页第${i + 1}首]`, JSON.stringify(r));
    }

    // 搜索后再抽查 2 首
    await ev(`(async()=>{const i=document.querySelector('#searchInput');i.value='Mili';i.dispatchEvent(new Event('input',{bubbles:true}));i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));await new Promise(r=>setTimeout(r,9000));return 1})()`);
    for (let i = 0; i < 2; i++) {
      const r = await ev(`(async()=>{
        const rows=[...document.querySelectorAll('.track-row')];
        if(!rows[${i}]) return {err:'无结果',total:rows.length};
        const name=rows[${i}].textContent.slice(0,50);
        rows[${i}].click();
        await new Promise(r=>setTimeout(r,6000));
        return {name, title:document.querySelector('#pTitle')?.textContent||'',
          pCount:document.querySelectorAll('#lyricBody p').length,
          body:document.querySelector('#lyricBody')?.textContent?.slice(0,60)||''};
      })()`);
      console.log(`[搜索第${i + 1}首]`, JSON.stringify(r));
    }
  } catch (e) { console.error('ERR', e.stack || e); }
  finally { if (ws) ws.close(); chrome.kill(); }
})();
