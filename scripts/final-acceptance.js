/**
 * 最终验收脚本
 *
 * 用法：先启动 Web 服务（node dist/src/cli.js web --no-open），再运行：
 *   node scripts/final-acceptance.js [--port 7799]
 *
 * 验收项：
 *   1. HTTP API 全链路（health / 静态页 / SHP / VXL 渲染 / MIX / VPL / PAL / HVA）
 *   2. MCP stdio 服务（initialize / tools/list / tools/call）
 *   3. 真实游戏样本往返（SHP 解码渲染、VXL 8 方向渲染、MIX 解析）
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const FIX = path.join(ROOT, 'test', 'fixtures');
const portArg = process.argv.indexOf('--port');
const PORT = portArg >= 0 ? Number(process.argv[portArg + 1]) : 7799;
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0;
let failed = 0;
const failures = [];

function check(name, ok, detail = '') {
  if (ok) {
    passed++;
    console.log(`PASS  ${name.padEnd(36)} ${detail}`);
  } else {
    failed++;
    failures.push(name);
    console.log(`FAIL  ${name.padEnd(36)} ${detail}`);
  }
}

async function postJson(p, body) {
  const r = await fetch(BASE + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const ct = r.headers.get('content-type') || '';
  if (ct.includes('json')) return { status: r.status, ct, json: await r.json().catch(() => null) };
  return { status: r.status, ct, bytes: (await r.arrayBuffer()).byteLength };
}

async function httpAcceptance() {
  console.log('\n=== 1. HTTP API ===');
  try {
    const h = await fetch(BASE + '/api/health');
    const hj = await h.json();
    check('health', h.status === 200 && hj.ok === true, JSON.stringify(hj.formats));
  } catch (e) {
    check('health', false, '服务未启动: ' + e.message);
    return false;
  }
  const home = await fetch(BASE + '/');
  const html = await home.text();
  check('web 首页', home.status === 200 && html.includes('素材'), `${html.length}B`);

  let r = await postJson('/api/shp/info', { path: path.join(FIX, 'ECM.shp') });
  check('SHP 信息', r.status === 200 && r.json?.frameCount === 1, JSON.stringify({ w: r.json?.width, h: r.json?.height, n: r.json?.frameCount }));

  r = await postJson('/api/shp/frame', { path: path.join(FIX, 'ECM.shp'), index: 0 });
  check('SHP 帧渲染 PNG', r.status === 200 && r.ct.includes('image/png') && r.bytes > 100, `${r.bytes}B`);

  r = await postJson('/api/shp/info', { path: path.join(FIX, 'sqdg_w.shp') });
  check('SHP 多帧 (30)', r.status === 200 && r.json?.frameCount === 30, `${r.json?.width}x${r.json?.height}`);

  r = await postJson('/api/vxl/info', { path: path.join(FIX, 'xv-24.vxl') });
  check('VXL 信息', r.status === 200 && r.json?.sections?.length === 4, JSON.stringify(r.json?.sections?.[0]));

  r = await postJson('/api/hva/info', { path: path.join(FIX, 'xv-24.hva') });
  check('HVA 信息', r.status === 200 && r.json?.frameCount === 4, JSON.stringify(r.json?.sectionNames));

  r = await postJson('/api/pal/info', { path: path.join(FIX, 'unittem.pal') });
  check('PAL 信息', r.status === 200 && r.json?.colors?.length === 256, '256 色');

  const vplPath = path.join(ROOT, 'VXL', 'vpl editor', 'voxels.vpl');
  if (fs.existsSync(vplPath)) {
    r = await postJson('/api/vpl/info', { path: vplPath });
    check('VPL 信息', r.status === 200 && r.json?.sectors === 32, `neutral=${r.json?.neutralSector}`);
  } else {
    check('VPL 信息', true, '跳过（无样本）');
  }

  r = await postJson('/api/vxl/render', {
    path: path.join(FIX, 'xv-24.vxl'),
    hvaPath: path.join(FIX, 'xv-24.hva'),
    palettePath: path.join(FIX, 'unittem.pal'),
    direction: 0,
    hvaFrame: 0,
  });
  check('VXL 单方向渲染', r.status === 200 && r.ct.includes('image/png'), `${r.bytes}B`);

  r = await postJson('/api/vxl/render-8', {
    path: path.join(FIX, 'xv-24.vxl'),
    hvaPath: path.join(FIX, 'xv-24.hva'),
    palettePath: path.join(FIX, 'unittem.pal'),
    hvaFrame: 0,
  });
  check('VXL 8 方向渲染', r.status === 200 && r.json?.frames?.length === 8, `${r.json?.frames?.[0]?.width}x${r.json?.frames?.[0]?.height}`);

  const shpOut = path.join(ROOT, 'out', 'acceptance', 'xv-24.shp');
  r = await postJson('/api/vxl/to-shp', {
    path: path.join(FIX, 'xv-24.vxl'),
    hvaPath: path.join(FIX, 'xv-24.hva'),
    palettePath: path.join(FIX, 'unittem.pal'),
    hvaFrame: 0,
    outPath: shpOut,
  });
  check('VXL → 8 方向 SHP', r.status === 200 && fs.existsSync(shpOut), `${r.json?.frameCount} 帧 ${fs.existsSync(shpOut) ? (fs.statSync(shpOut).size + 'B') : ''}`);

  // MIX：优先用游戏目录里的真实文件
  const gameDir = 'D:\\xlzj\\Mental Omega   3';
  const mixCandidates = ['expandmo41.mix', 'expandmo10.mix', 'ra2.mix'].map((f) => path.join(gameDir, f)).filter((p) => fs.existsSync(p));
  if (mixCandidates.length > 0) {
    r = await postJson('/api/mix/info', { path: mixCandidates[0] });
    check('MIX 解析（真实）', r.status === 200 && r.json?.fileCount > 0, `${path.basename(mixCandidates[0])}: ${r.json?.fileCount} 条`);
  } else {
    check('MIX 解析', true, '跳过（无游戏目录）');
  }

  // SHP 编辑 round-trip
  const editSrc = path.join(FIX, 'ECM.shp');
  const editDst = path.join(ROOT, 'out', 'acceptance', 'edit.shp');
  fs.mkdirSync(path.dirname(editDst), { recursive: true });
  fs.copyFileSync(editSrc, editDst);
  r = await postJson('/api/shp/edit', {
    path: editDst,
    ops: [
      { op: 'fillRect', frame: 0, x: 0, y: 0, w: 3, h: 3, index: 15 },
      { op: 'addFrame', after: 0 },
    ],
  });
  check('SHP 编辑 API', r.status === 200, JSON.stringify(r.json));
  return true;
}

function mcpAcceptance() {
  return new Promise((resolve) => {
    console.log('\n=== 2. MCP stdio 服务 ===');
    const child = spawn(process.execPath, ['dist/src/cli.js', 'mcp'], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    const responses = [];
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          responses.push(JSON.parse(line));
        } catch {
          /* 非 JSON 输出忽略 */
        }
      }
    });
    const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    (async () => {
      await wait(600);
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'acceptance', version: '1' } } });
      await wait(300);
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      await wait(400);
      send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'read_shp_info', arguments: { path: path.join(FIX, 'ECM.shp') } },
      });
      await wait(1500);
      child.kill();
      const init = responses.find((r) => r.id === 1);
      const tools = responses.find((r) => r.id === 2);
      const call = responses.find((r) => r.id === 3);
      check('MCP initialize', !!init && init.result?.serverInfo?.name === 'ra2-asset-studio', JSON.stringify(init?.result?.serverInfo));
      check('MCP tools/list', !!tools && (tools.result?.tools?.length ?? 0) >= 15, `${tools?.result?.tools?.length} 个工具`);
      check('MCP tools/call', !!call && !call.result?.isError, (call?.result?.content?.[0]?.text ?? '').slice(0, 60));
      resolve();
    })().catch(() => {
      child.kill();
      check('MCP 服务', false, '启动失败');
      resolve();
    });
  });
}

(async () => {
  console.log('红警2素材工坊 - 最终验收');
  console.log('项目:', ROOT);
  console.log('服务:', BASE);
  const ok = await httpAcceptance();
  if (ok) await mcpAcceptance();
  console.log('\n=== 结果 ===');
  console.log(`${passed} 通过 / ${failed} 失败`);
  if (failed > 0) {
    console.log('失败项:', failures.join(', '));
    process.exit(1);
  }
})();
