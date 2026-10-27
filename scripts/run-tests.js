/**
 * 测试运行器：收集 dist/test 下所有 *.test.js 并交给 node --test。
 * 用法：node scripts/run-tests.js [过滤关键词]
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const filter = process.argv[2] || '';
const dir = path.join(__dirname, '..', 'dist', 'test');
if (!fs.existsSync(dir)) {
  console.error('dist/test 不存在，请先编译: npx tsc -p tsconfig.json');
  process.exit(1);
}
const files = fs
  .readdirSync(dir)
  .filter((f) => f.endsWith('.test.js'))
  .filter((f) => !filter || f.includes(filter))
  .map((f) => path.join('dist', 'test', f));
if (files.length === 0) {
  console.error('没有找到测试文件' + (filter ? `（过滤: ${filter}）` : ''));
  process.exit(1);
}
console.log(`运行 ${files.length} 个测试文件:`);
for (const f of files) console.log('  ' + f);
const r = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
process.exit(r.status ?? 1);
