/* 无依赖 CDP 端到端测试：使用系统 Chrome 无头模式验证真实流程 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9333;
const BASE = 'http://127.0.0.1:8123/';
const OUT = path.join(__dirname, '..', 'screenshots');
if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitEndpoint() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (r.ok) return await r.json();
    } catch (e) {}
    await sleep(300);
  }
  throw new Error('Chrome CDP 未就绪');
}

(async () => {
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--proxy-server=http://127.0.0.1:65222', '--proxy-bypass-list=<-loopback>', '--autoplay-policy=no-user-gesture-required',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(OUT, 'chrome-profile-' + Date.now())}`,
    '--window-size=1440,900', 'about:blank'
  ], { stdio: 'ignore' });

  let ws;
  try {
    const ver = await waitEndpoint();
    console.log('CDP:', ver.Browser);
    const tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    const page = tabs.find(t => t.type === 'page');
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

    let seq = 0;
    const pending = new Map();
    const events = [];
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id); pending.delete(m.id);
        m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result);
      } else if (m.method) events.push(m);
    };
    const send = (method, params = {}) => new Promise((res, rej) => {
      const id = ++seq; pending.set(id, { res, rej });
      ws.send(JSON.stringify({ id, method, params }));
    });

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Network.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: BASE });
    await sleep(2500);

    const evaluate = async (expr) => {
      const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + JSON.stringify(r.exceptionDetails.exception));
      return r.result.value;
    };

    // ---------- 测试 1：首屏与曲库 ----------
    const step1 = await evaluate(`(() => ({
      title: document.title,
      cards: document.querySelectorAll('.card').length,
      stat: document.querySelector('.stat b')?.textContent,
      rows: document.querySelectorAll('.track-row').length,
      css: getComputedStyle(document.body).backgroundColor,
      net: document.querySelector('#netText')?.textContent
    }))()`);
    console.log('[首屏]', JSON.stringify(step1));

    const shot1 = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, '01-discover.png'), Buffer.from(shot1.data, 'base64'));

    // ---------- 测试 2：搜索 SAIKAI ----------
    const step2 = await evaluate(`(async () => {
      const input = document.querySelector('#searchInput');
      input.value = 'SAIKAI';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 12000));
      const rows = [...document.querySelectorAll('.track-row')];
      return {
        count: rows.length,
        source: document.querySelector('.section-head small')?.textContent,
        hasMili: rows.some(r => /Mili/i.test(r.textContent) && /SAIKAI/i.test(r.textContent)),
        firstFive: rows.slice(0,5).map(r => r.querySelector('.t-name')?.textContent.trim()),
        spinner: document.querySelector('#searchSpinner').hidden,
        toast: document.querySelector('#toast').textContent
      };
    })()`);
    console.log('[搜索]', JSON.stringify(step2));

    const shot2 = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, '02-search.png'), Buffer.from(shot2.data, 'base64'));

    // ---------- 测试 2b：首页热门推荐播放 ----------
    const step2b = await evaluate(`(async () => {
      // 回到发现页，点第一张推荐卡
      document.querySelector('.nav-item[data-view="discover"]')?.click();
      await new Promise(r => setTimeout(r, 800));
      const row = document.querySelector('#view .track-row');
      if (!row) return { error: '无推荐行' };
      const name = row.querySelector('.t-name')?.textContent.trim();
      const dataset = { id: row.dataset.id, source: row.dataset.source };
      row.click();
      await new Promise(r => setTimeout(r, 9000));
      const a = document.querySelector('#audio');
      return {
        name, dataset,
        title: document.querySelector('#pTitle').textContent,
        src: a.src.slice(0, 90),
        fromNetease: /music\\.126\\.net/.test(a.src),
        paused: a.paused,
        currentTime: a.currentTime,
        duration: a.duration,
        error: a.error ? a.error.code : null,
        toast: document.querySelector('#toast').textContent
      };
    })()`);
    console.log('[首页播放]', JSON.stringify(step2b));

    const shot2b = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, '02b-discover-play.png'), Buffer.from(shot2b.data, 'base64'));

    // 回到搜索结果页，继续后续测试
    await evaluate(`(async () => {
      document.querySelector('.nav-item[data-view="search"]')?.click();
      await new Promise(r => setTimeout(r, 600));
      return true;
    })()`);

    // ---------- 测试 3：播放 + 收藏 ----------
    const step3 = await evaluate(`(async () => {
      const row = [...document.querySelectorAll('.track-row')].find(r => /Mili/i.test(r.textContent) && /SAIKAI/i.test(r.textContent));
      if (!row) return { error: '未找到 Mili SAIKAI 行' };
      row.click();
      await new Promise(r => setTimeout(r, 8000));
      const a = document.querySelector('#audio');
      document.querySelector('#pFav').click();
      return {
        title: document.querySelector('#pTitle').textContent,
        artist: document.querySelector('#pArtist').textContent,
        src: a.src.slice(0, 150),
        paused: a.paused,
        currentTime: a.currentTime,
        duration: a.duration,
        error: a.error ? a.error.code : null,
        fav: JSON.parse(localStorage.getItem('qy.favorites') || '[]').length,
        recent: JSON.parse(localStorage.getItem('qy.recent') || '[]').length,
        lyricText: document.querySelector('#lyricBody').textContent.slice(0, 60)
      };
    })()`);
    console.log('[播放]', JSON.stringify(step3));

    // ---------- 测试 4：缓存到 IndexedDB ----------
    const step4 = await evaluate(`(async () => {
      document.querySelector('#btnCache').click();
      await new Promise(r => setTimeout(r, 20000));
      return await new Promise(res => {
        const req = indexedDB.open('qingyin-cache-v1');
        req.onsuccess = () => {
          const d = req.result;
          const c = d.transaction('tracks', 'readonly').objectStore('tracks').count();
          c.onsuccess = () => {
            const g = d.transaction('tracks', 'readonly').objectStore('tracks').getAll();
            g.onsuccess = () => res({ count: c.result, size: g.result.reduce((s,r) => s + (r.blob?.size||0), 0), ids: g.result.map(r => r.id) });
          };
        };
        req.onerror = () => res({ error: 'idb failed' });
      });
    })()`);
    console.log('[缓存]', JSON.stringify(step4));

    // ---------- 测试 5：离线播放已缓存歌曲 ----------
    await send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    await evaluate(`window.dispatchEvent(new Event('offline'))`);
    await sleep(500);
    const step5 = await evaluate(`(async () => {
      document.querySelector('#audio').pause();
      const row = [...document.querySelectorAll('.track-row')].find(r => /Mili/i.test(r.textContent));
      if (row) row.click();
      await new Promise(r => setTimeout(r, 4000));
      const a = document.querySelector('#audio');
      return {
        net: document.querySelector('#netText').textContent,
        src: a.src.slice(0, 40),
        isBlob: a.src.startsWith('blob:'),
        paused: a.paused,
        currentTime: a.currentTime,
        artist: document.querySelector('#pArtist').textContent
      };
    })()`);
    console.log('[离线]', JSON.stringify(step5));

    // ---------- 测试 5b：离线搜索（搜过的词 vs 没搜过的词） ----------
    const step5b = await evaluate(`(async () => {
      const input = document.querySelector('#searchInput');
      input.value = 'SAIKAI';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 1600));
      const cached = {
        count: document.querySelectorAll('.track-row').length,
        source: document.querySelector('.section-head small')?.textContent,
        hasMili: [...document.querySelectorAll('.track-row')].some(r => /Mili/i.test(r.textContent))
      };
      input.value = 'ZZZ_UNSEARCHED_KEYWORD_999';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 1600));
      const uncached = {
        count: document.querySelectorAll('.track-row').length,
        empty: !!document.querySelector('.state'),
        toast: document.querySelector('#toast').textContent
      };
      return { cached, uncached };
    })()`);
    console.log('[离线搜索]', JSON.stringify(step5b));
    await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });

    // ---------- 测试 6：移动端布局 ----------
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await sleep(600);
    const step6 = await evaluate(`(() => ({
      sidebarHidden: getComputedStyle(document.querySelector('.sidebar')).display === 'none',
      mobileNav: getComputedStyle(document.querySelector('#mobileNav')).display,
      playerH: getComputedStyle(document.querySelector('.player')).height,
      overflowX: document.documentElement.scrollWidth > window.innerWidth
    }))()`);
    console.log('[移动端]', JSON.stringify(step6));
    const shot3 = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, '03-mobile.png'), Buffer.from(shot3.data, 'base64'));

    // ---------- 错误汇总 ----------
    const errs = events.filter(e => e.method === 'Runtime.exceptionThrown')
      .map(e => e.params.exceptionDetails.text + ' ' + (e.params.exceptionDetails.exception?.description || '').slice(0, 160));
    const failed = events.filter(e => e.method === 'Network.loadingFailed')
      .map(e => `${e.params.errorText} ${e.params.type}`);
    console.log('[JS异常]', errs.length ? JSON.stringify(errs.slice(0, 8)) : '无');
    console.log('[网络失败]', failed.length ? JSON.stringify(failed.slice(0, 8)) : '无');
    console.log('截图目录:', OUT);
  } catch (e) {
    console.error('测试失败:', e.stack || e);
    process.exitCode = 1;
  } finally {
    if (ws) ws.close();
    chrome.kill();
  }
})();
