/* 验证根因：音源解析(a=url)失败时，歌词是否连带失败 */
const { spawn } = require('child_process');
const path = require('path');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9345;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const OUT = path.join(__dirname, '..', 'screenshots');

(async () => {
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run',
    '--autoplay-policy=no-user-gesture-required',
    '--proxy-server=http://127.0.0.1:65222', '--proxy-bypass-list=<-loopback>',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(OUT, 'lyb-' + Date.now())}`, 'about:blank'], { stdio: 'ignore' });
  let ws;
  try {
    for (let i = 0; i < 60; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) break; } catch (e) {} await sleep(300); }
    const tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
    await new Promise(r => { ws.onopen = r; });
    let seq = 0; const p = new Map();
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && p.has(m.id)) { p.get(m.id)(m.result); p.delete(m.id); } };
    const send = (method, params = {}) => new Promise(r => { const id = ++seq; p.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
    const ev = async x => { const r = await send('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) return { ERR: JSON.stringify(r.exceptionDetails).slice(0, 200) }; return r.result.value; };
    await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable');
    // 拦截 a=url（音源解析），让 meta() 失败；同时拦截 meting type=song 兜底
    await send('Network.setBlockedURLs', { urls: ['*a=url*', '*type=song*'] });
    await send('Page.navigate', { url: 'http://127.0.0.1:8123/' }); await sleep(2500);
    await ev(`(async()=>{const i=document.querySelector('#searchInput');i.value='mili';i.dispatchEvent(new Event('input',{bubbles:true}));await new Promise(r=>setTimeout(r,9000));return document.querySelectorAll('.track-row').length})()`).then(n => console.log('[搜索]', n));
    await ev(`(async()=>{const row=[...document.querySelectorAll('.track-row')].find(r=>/City Blue/i.test(r.textContent));if(!row)return 'no row';row.click();await new Promise(r=>setTimeout(r,3000));return 'clicked'})()`).then(x => console.log('[点歌]', x));
    const b = await ev(`(()=>{const btn=[...document.querySelectorAll('button')].find(x=>/歌词/.test(x.title||''));if(btn){btn.click();return 'opened'};return 'no btn'})()`);
    console.log('[歌词面板]', b);
    await sleep(5000);
    const dom = await ev(`(()=>({title:document.querySelector('#lyricTitle')?.textContent||'',body:document.querySelector('#lyricBody')?.textContent?.slice(0,80)||'',pCount:document.querySelectorAll('#lyricBody p').length}))()`);
    console.log('[歌词DOM]', JSON.stringify(dom));
  } catch (e) { console.error('ERR', e.stack || e); }
  finally { if (ws) ws.close(); chrome.kill(); }
})();
