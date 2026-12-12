/* 沉浸模式 / 切歌 / 创意功能实测
   用法: QY_SITE=http://127.0.0.1:8124/ node tools/probe-immersive.js */
const { spawn } = require('child_process');
const path = require('path');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9371;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const OUT = path.join(__dirname, '..', 'screenshots');
const SITE = process.env.QY_SITE || 'https://qingyin-music.yuelunovo.dpdns.org/';

(async () => {
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-proxy-server',
    '--autoplay-policy=no-user-gesture-required', `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(OUT, 'immersive-' + Date.now())}`, 'about:blank'], { stdio: 'ignore' });
  let ws; const errors = [];
  try {
    for (let i = 0; i < 60; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) break; } catch (e) {} await sleep(300); }
    const tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
    await new Promise(r => { ws.onopen = r; });
    let seq = 0; const p = new Map();
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.id && p.has(m.id)) { p.get(m.id)(m.result); p.delete(m.id); }
      if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text);
    };
    const send = (method, params = {}) => new Promise(r => { const id = ++seq; p.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
    const ev = async x => {
      const r = await send('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) return { ERR: JSON.stringify(r.exceptionDetails).slice(0, 240) };
      return r.result.value;
    };
    await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: SITE }); await sleep(6000);

    console.log('[初始]', JSON.stringify(await ev(`({
      rows:document.querySelectorAll('.track-row').length,
      immersive:!!document.querySelector('#immersive'),
      hidden:document.querySelector('#immersive').getAttribute('aria-hidden'),
      appJs:[...performance.getEntriesByType('resource')].filter(r=>/app\\.js/.test(r.name)).map(r=>r.name.split('/').pop()),
      imPlayBound:typeof document.querySelector('#imPlay').onclick,
      pCoverLabel:document.querySelector('#pCover').getAttribute('aria-label'),
      sw:navigator.serviceWorker.controller?navigator.serviceWorker.controller.scriptURL:'none'
    })`)));

    // 播放首页第一首
    await ev(`(async()=>{for(let k=0;k<3;k++){
      document.querySelectorAll('.track-row')[k]?.click();
      for(let i=0;i<24;i++){await new Promise(r=>setTimeout(r,500));
        const a=document.querySelector('#audio');if(!a.paused&&a.duration>0)return k;}
      }return -1})()`);
    console.log('[播放]', JSON.stringify(await ev(`({
      title:document.querySelector('#pTitle').textContent,
      src:!!document.querySelector('#audio').getAttribute('src'),
      paused:document.querySelector('#audio').paused,
      dur:Math.round(document.querySelector('#audio').duration||0)
    })`)));

    // 点封面进入沉浸模式
    await ev(`document.querySelector('#pCover').click()`);
    await sleep(600);
    console.log('[沉浸进入]', JSON.stringify(await ev(`(()=>{
      const im=document.querySelector('#immersive'), disc=document.querySelector('#imDisc'), ly=document.querySelector('.im-lyric-col');
      const d=disc.getBoundingClientRect(), l=ly.getBoundingClientRect();
      return {open:im.classList.contains('open'),aria:im.getAttribute('aria-hidden'),
        title:document.querySelector('#imTitle').textContent,
        cover:document.querySelector('#imCoverImg').hidden?null:document.querySelector('#imCoverImg').naturalWidth,
        lyricLines:document.querySelectorAll('#imLyricBody p').length,
        active:document.querySelectorAll('#imLyricBody p.active').length,
        spin:getComputedStyle(disc).animationPlayState,
        layout:d.right<=l.left+2?'左右':'上下',
        bg:!!document.querySelector('#imBg').style.backgroundImage};
    })()`)));
    await send('Page.captureScreenshot', { format: 'png' }).then(r => require('fs').writeFileSync(path.join(OUT, 'immersive-desktop.png'), Buffer.from(r.data, 'base64')));

    // 创意功能：歌词点读跳转
    console.log('[歌词点读]', JSON.stringify(await ev(`(async()=>{
      const a=document.querySelector('#audio');
      if(!a.duration) return {skip:'无时长'};
      const ps=[...document.querySelectorAll('#imLyricBody p[data-i]')];
      const target=ps[Math.min(12,ps.length-1)]; if(!target) return {skip:'无歌词'};
      const before=a.currentTime; target.click(); await new Promise(r=>setTimeout(r,400));
      return {before:Math.round(before),after:Math.round(a.currentTime),lines:ps.length};
    })()`)));

    // 睡眠定时 0->15->30->60->0
    const timer = [];
    for (let i = 0; i < 4; i++) {
      await ev(`document.querySelector('#imTimer').click()`);
      timer.push(await ev(`document.querySelector('#imTimerText').textContent`));
    }
    console.log('[睡眠定时]', JSON.stringify(timer));

    // 沉浸模式内控制：下一首 + 播放暂停
    await ev(`document.querySelector('#imNext').click()`); await sleep(1800);
    const st1 = await ev(`({title:document.querySelector('#imTitle').textContent,src:!!document.querySelector('#audio').getAttribute('src')})`);
    await ev(`document.querySelector('#imPlay').click()`); await sleep(150);
    const st2 = await ev(`({paused:document.querySelector('#audio').paused,label:document.querySelector('#imPlay').getAttribute('aria-label')})`);
    console.log('[沉浸控制]', JSON.stringify({ next: st1, playToggle: st2 }));

    // 关键：切歌是否立刻停掉旧曲
    await ev(`(async()=>{const row=document.querySelectorAll('.track-row')[0];if(row)row.click();await new Promise(r=>setTimeout(r,6000));return 1})()`);
    const cut = await ev(`(async()=>{
      const a=document.querySelector('#audio');
      const before={title:document.querySelector('#pTitle').textContent,paused:a.paused,t:a.currentTime};
      const rows=[...document.querySelectorAll('.track-row')];
      const other=rows.find(r=>!r.textContent.includes(before.title))||rows[1];
      other.click();
      // 同步读取：点击 handler 内已 pause 并移除 src，此时必须立刻停住
      const immediate={paused:a.paused,src:a.getAttribute('src'),t:a.currentTime};
      await new Promise(r=>setTimeout(r,60));
      await new Promise(r=>setTimeout(r,7000));
      const after={title:document.querySelector('#pTitle').textContent,paused:a.paused,src:!!a.getAttribute('src')};
      return {before,immediate,after};
    })()`);
    console.log('[切歌立刻停]', JSON.stringify(cut));

    // ESC 退出
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(400);
    console.log('[ESC退出]', JSON.stringify(await ev(`({open:document.querySelector('#immersive').classList.contains('open'),aria:document.querySelector('#immersive').getAttribute('aria-hidden')})`)));

    // 移动端布局
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await sleep(1200);
    await ev(`document.querySelector('#pCover').click()`); await sleep(500);
    console.log('[移动端]', JSON.stringify(await ev(`(()=>{
      const d=document.querySelector('#imDisc').getBoundingClientRect();
      const l=document.querySelector('.im-lyric-col').getBoundingClientRect();
      const b=document.querySelector('.im-bottom').getBoundingClientRect();
      const st=document.querySelector('.im-stage').getBoundingClientRect();
      return {w:window.innerWidth,h:window.innerHeight,mq:matchMedia('(max-width:900px)').matches,
        cssDisc:getComputedStyle(document.querySelector('#imDisc')).width,
        open:document.querySelector('#immersive').classList.contains('open'),
        overflow:document.documentElement.scrollWidth-window.innerWidth,
        layout:d.bottom<=l.top+2?'上下':'左右',
        rects:{d:[Math.round(d.top),Math.round(d.bottom)],l:[Math.round(l.top),Math.round(l.bottom)],st:[Math.round(st.top),Math.round(st.bottom)]},
        cols:getComputedStyle(document.querySelector('.im-stage')).gridTemplateColumns,
        discW:Math.round(d.width),lyricH:Math.round(l.height),
        bottomVisible:b.bottom<=window.innerHeight+2&&b.top>0,
        lyricLines:document.querySelectorAll('#imLyricBody p').length};
    })()`)));
    await send('Page.captureScreenshot', { format: 'png' }).then(r => require('fs').writeFileSync(path.join(OUT, 'immersive-mobile.png'), Buffer.from(r.data, 'base64')));

    console.log('[JS异常]', errors.length, JSON.stringify(errors.slice(0, 5)));
  } catch (e) { console.error('ERR', e.stack || e); }
  finally { if (ws) ws.close(); chrome.kill(); }
})();
