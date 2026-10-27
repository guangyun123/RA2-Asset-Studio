/**
 * 新建文件的目录/命名处理测试
 *
 * 覆盖：
 *  - 深层目录自动创建（打包版工作目录下没有 out/ 也不会 ENOENT）
 *  - 无扩展名自动补（"2324" → "2324.shp"/"2324.vxl"）
 *  - 扩展名错误自动纠正（wrong.vxl → wrong.shp）
 *  - 非法字符 / 空路径被拒绝
 *  - 编辑写回正常
 *
 * 用法：先启动服务，再 node scripts/test-new-file.js [--port 7799]
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const portArg = process.argv.indexOf('--port');
const PORT = portArg >= 0 ? Number(process.argv[portArg + 1]) : 7799;
const BASE = `http://127.0.0.1:${PORT}`;

async function post(p, body) {
  const r = await fetch(BASE + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (ok) pass++;
  else fail++;
}

(async () => {
  const cleanups = [];

  // 1. 深层目录 + 无扩展名
  let r = await post('/api/shp/new', {
    outPath: 'out/test-new-file/deep/nested/model',
    width: 16,
    height: 16,
    frameCount: 1,
  });
  const p1 = r.json && r.json.path;
  check(
    'SHP 新建：深层目录自动创建 + 补 .shp',
    r.status === 200 && !!p1 && p1.endsWith('model.shp') && fs.existsSync(p1),
    p1 ? path.relative(ROOT, p1) : '无返回'
  );
  if (p1) cleanups.push(p1);

  // 2. VXL 无扩展名（模拟用户输入 "2324"）
  r = await post('/api/vxl/new', { outPath: 'out/test-new-file/2324', width: 8, height: 8, depth: 4 });
  const p2 = r.json && r.json.path;
  check(
    'VXL 新建：补 .vxl',
    r.status === 200 && !!p2 && p2.endsWith('2324.vxl') && fs.existsSync(p2),
    p2 ? path.relative(ROOT, p2) : '无返回'
  );
  if (p2) cleanups.push(p2);

  // 3. 扩展名错误自动纠正
  r = await post('/api/shp/new', { outPath: 'out/test-new-file/wrong.vxl', width: 8, height: 8, frameCount: 1 });
  const p3 = r.json && r.json.path;
  check(
    '扩展名错误自动纠正为 .shp',
    r.status === 200 && !!p3 && p3.endsWith('wrong.shp') && fs.existsSync(p3),
    p3 ? path.relative(ROOT, p3) : '无返回'
  );
  if (p3) cleanups.push(p3);

  // 4. 非法字符
  r = await post('/api/shp/new', { outPath: 'out/test-new-file/bad<>name', width: 8, height: 8, frameCount: 1 });
  check('非法字符被拒绝', r.status === 500 && /非法字符/.test((r.json && r.json.error) || ''), (r.json && r.json.error) || '');

  // 5. 空路径
  r = await post('/api/shp/new', { outPath: '', width: 8, height: 8, frameCount: 1 });
  check('空路径被拒绝', r.status === 500, (r.json && r.json.error) || '');

  // 6. SHP 编辑写回（深层目录）
  r = await post('/api/shp/new', { outPath: 'out/test-new-file/edit/deep/a', width: 8, height: 8, frameCount: 1 });
  const p6 = r.json && r.json.path;
  if (p6) {
    cleanups.push(p6);
    r = await post('/api/shp/edit', {
      path: p6,
      ops: [{ op: 'fillRect', frame: 0, x: 0, y: 0, w: 4, h: 4, index: 15 }],
    });
    check('SHP 编辑写回正常', r.status === 200, JSON.stringify(r.json));
  } else {
    check('SHP 编辑写回正常', false, '前置创建失败');
  }

  // 7. VXL 编辑写回（深层目录）
  r = await post('/api/vxl/new', { outPath: 'out/test-new-file/ve/deep/b', width: 8, height: 8, depth: 4 });
  const p7 = r.json && r.json.path;
  if (p7) {
    cleanups.push(p7);
    r = await post('/api/vxl/edit', {
      path: p7,
      ops: [{ op: 'fillBox', section: 0, x0: 1, y0: 1, z0: 0, x1: 5, y1: 5, z1: 2, colour: 33, normal: 12 }],
    });
    check('VXL 编辑写回正常', r.status === 200, JSON.stringify(r.json));
  } else {
    check('VXL 编辑写回正常', false, '前置创建失败');
  }

  // 清理
  for (const f of cleanups) {
    try {
      fs.unlinkSync(f);
    } catch {
      /* 忽略 */
    }
  }
  try {
    fs.rmSync(path.join(ROOT, 'out', 'test-new-file'), { recursive: true, force: true });
  } catch {
    /* 忽略 */
  }

  console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
  if (fail > 0) process.exit(1);
})().catch((e) => {
  console.error('ERR', e);
  process.exit(1);
});
