/**
 * Electron 桌面版 CDP 交互验证
 *
 * 通过 Chromium DevTools Protocol 检查桌面窗口内的页面状态与交互：
 *   1. 页面标题 / 加载完成
 *   2. 切换标签页到 SHP 动画
 *   3. 通过页面 UI 加载真实样本 ECM.shp，检查帧画布状态
 *   4. 截图存档
 *
 * 用法：node scripts/verify-desktop.js [--port 9223]
 */
const fs = require('node:fs');
const path = require('node:path');

const portArg = process.argv.indexOf('--port');
const PORT = portArg >= 0 ? Number(process.argv[portArg + 1]) : 9223;
const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'out', 'desktop-verify');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`PASS  ${name}${detail ? '  ' + detail : ''}`); }
  else { failed++; console.log(`FAIL  ${name}${detail ? '  ' + detail : ''}`); }
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = list.find((t) => t.type === 'page');
  if (!page) throw new Error('未找到页面 target');
  console.log(`连接 CDP: ${page.title}  ${page.url}`);

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let msgId = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const id = ++msgId;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text || 'JS 异常');
    return r.result?.result?.value;
  };

  // 1. 基础状态
  check('页面已加载', page.url.startsWith('http://127.0.0.1:'), page.url);
  const title = await evalJs('document.title');
  check('页面标题', String(title).includes('红警'), title);
  const apiOk = await evalJs(`(async()=>{const r=await fetch('/api/health');return (await r.json()).ok})()`);
  check('页面内 API 可用', apiOk === true, `health.ok=${apiOk}`);

  // 2. 切换到 SHP 动画面板
  const clicked = await evalJs(`(()=>{const t=document.querySelector('.tab[data-view="shp"], [data-view="shp"]');if(!t)return 'no-tab';t.click();return 'clicked'})()`);
  check('切换 SHP 面板', clicked === 'clicked', String(clicked));
  await sleep(800);
  const shpActive = await evalJs(`!!document.querySelector('#view-shp.active, .view[data-view="shp"].active, #view-shp')`);
  check('SHP 面板存在', shpActive === true);

  // 3. 加载真实样本 ECM.shp（优先点样本按钮，退化为直接调用内部加载）
  const loaded = await evalJs(`(async()=>{
    const btns=[...document.querySelectorAll('button, .sample, .file-item, [data-file]')];
    const hit=btns.find(b=>/ECM\\.shp/i.test(b.textContent||'')||/ECM\\.shp/i.test(b.title||''));
    if(hit){hit.click();return 'clicked-sample'}
    return 'no-sample-button'
  })()`);
  check('找到 ECM.shp 样本按钮', String(loaded) === 'clicked-sample', String(loaded));
  await sleep(2000);
  const state = await evalJs(`(async()=>{
    const r = await fetch('/api/shp/info',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path:${JSON.stringify(path.join(ROOT, 'test', 'fixtures', 'ECM.shp'))}})});
    const j = await r.json();
    return { ok: r.ok, width: j.width, height: j.height, frames: j.frameCount };
  })()`);
  check('SHP 信息接口（桌面内）', state?.ok === true && state.frames === 1, JSON.stringify(state));

  const canvasCount = await evalJs(`document.querySelectorAll('#view-shp canvas, .view canvas').length`);
  check('SHP 面板 canvas 存在', canvasCount > 0, `canvas=${canvasCount}`);

  // 4. 截图
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  const b64 = shot.result?.data;
  if (b64) {
    const file = path.join(OUT, 'shp-panel.png');
    fs.writeFileSync(file, Buffer.from(b64, 'base64'));
    check('截图已保存', fs.existsSync(file), `${fs.statSync(file).size}B`);
  } else {
    check('截图已保存', false, '无截图数据');
  }

  // 5. 回到总览再截图
  await evalJs(`(()=>{const t=document.querySelector('.tab[data-view="dashboard"], [data-view="dashboard"]');if(t)t.click()})()`);
  await sleep(600);
  const shot2 = await send('Page.captureScreenshot', { format: 'png' });
  if (shot2.result?.data) {
    fs.writeFileSync(path.join(OUT, 'dashboard.png'), Buffer.from(shot2.result.data, 'base64'));
  }

  ws.close();
  console.log(`\n结果: ${passed} 通过 / ${failed} 失败`);
  console.log(`截图: ${OUT}`);
  if (failed > 0) process.exit(1);
})().catch((e) => {
  console.error('验证失败:', e.message);
  process.exit(1);
});
