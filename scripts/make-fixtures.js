/**
 * make-fixtures.js — 从本机游戏目录生成测试样本
 *
 * 为什么需要它：
 *   仓库里不包含任何游戏原始素材（版权属于厂商），所以 `test/fixtures/` 被 .gitignore 排除。
 *   新用户 clone 下来后跑这个脚本，从**自己的**游戏目录提取少量样本到 test/fixtures/，
 *   然后就能跑 `node scripts/run-tests.js`。
 *
 * 用法：
 *   node scripts/make-fixtures.js --game "<游戏目录>3"
 *   node scripts/make-fixtures.js --game "..." --limit 5        # 每个类型最多取几个
 *   node scripts/make-fixtures.js --game "..." --dry            # 只报告，不写文件
 *
 * 策略（按优先级）：
 *   1. 游戏根目录直接存在的 .vxl / .hva / .pal → 直接复制（改名去重）
 *   2. 没有的话，扫描 ra2.mix / ra2md.mix → 内嵌 local.mix → 按文件头识别 VXL / HVA 提取
 *   3. .pal 从游戏根目录或 MIX 里找 `unittem.pal` / `temperat.pal`
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'test', 'fixtures');

const args = process.argv.slice(2);
function argValue(name, def) {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}
const GAME_DIR = argValue('game', '');
const LIMIT = Math.max(1, Number(argValue('limit', '3')) || 3);
const DRY = args.includes('--dry');

if (!GAME_DIR) {
  console.error('用法: node scripts/make-fixtures.js --game "<游戏目录>" [--limit 3] [--dry]');
  process.exit(1);
}
if (!fs.existsSync(GAME_DIR)) {
  console.error('游戏目录不存在: ' + GAME_DIR);
  process.exit(1);
}

let mixlib = null;
try {
  mixlib = require(path.join(ROOT, 'dist', 'src', 'formats', 'mix.js'));
} catch (e) {
  console.error('需要先构建：npx tsc -p tsconfig.json');
  process.exit(1);
}

const results = { vxl: [], hva: [], pal: [], fromMix: [] };
const usedNames = new Set();
// 先登记已有的 fixtures 文件名，避免覆盖用户/仓库里现成的样本
if (fs.existsSync(OUT_DIR)) {
  for (const f of fs.readdirSync(OUT_DIR)) usedNames.add(f.toLowerCase());
}

function uniqueName(base, ext) {
  let name = base + ext;
  let i = 1;
  while (usedNames.has(name.toLowerCase())) {
    name = base + '_' + i + ext;
    i++;
  }
  usedNames.add(name.toLowerCase());
  return name;
}

function isVxl(data) {
  return data.length > 32 && Buffer.from(data.slice(0, 15)).toString('latin1').startsWith('Voxel Animation');
}

/** HVA 结构识别：24 + 节×16 + 帧×节×48 == 长度 */
function isHva(data) {
  if (data.length < 88) return false;
  const fc = data.readUInt32LE(16);
  const sc = data.readUInt32LE(20);
  if (!(fc >= 1 && fc <= 100000 && sc >= 1 && sc <= 2000)) return false;
  return 24 + sc * 16 + fc * sc * 48 === data.length;
}

function isPal(data) {
  return data.length === 768;
}

function write(name, buf) {
  if (DRY) return;
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const target = path.join(OUT_DIR, name);
  if (fs.existsSync(target)) return; // 已存在则不覆盖
  fs.writeFileSync(target, buf);
}

function addFromBuffer(buf, kindHint, sourceTag) {
  const kind = kindHint || (isVxl(buf) ? 'vxl' : isHva(buf) ? 'hva' : isPal(buf) ? 'pal' : null);
  if (!kind) return false;
  if (results[kind].length >= LIMIT) return false;
  const ext = '.' + kind;
  const base = 'unit-' + String(results[kind].length).padStart(2, '0');
  const name = uniqueName(base, ext);
  write(name, buf);
  results[kind].push({ name, size: buf.length, source: sourceTag });
  return true;
}

console.log('游戏目录: ' + GAME_DIR);
console.log('输出目录: ' + OUT_DIR + (DRY ? '（dry-run，不写文件）' : ''));
console.log('');

// ── 1. 游戏根目录的独立文件 ────────────────────────────────────────────
const rootFiles = fs.readdirSync(GAME_DIR, { withFileTypes: true }).filter((d) => d.isFile());
const vxlFiles = rootFiles.filter((f) => /\.vxl$/i.test(f.name));
const hvaFiles = rootFiles.filter((f) => /\.hva$/i.test(f.name));
const palFiles = rootFiles.filter((f) => /\.pal$/i.test(f.name));
console.log(`根目录独立文件: .vxl ${vxlFiles.length} 个 / .hva ${hvaFiles.length} 个 / .pal ${palFiles.length} 个`);

for (const f of vxlFiles) {
  if (results.vxl.length >= LIMIT) break;
  const data = fs.readFileSync(path.join(GAME_DIR, f.name));
  if (isVxl(data) && data.length <= 4 * 1024 * 1024) {
    const name = uniqueName(f.name.replace(/\.vxl$/i, ''), '.vxl');
    write(name, data);
    results.vxl.push({ name, size: data.length, source: 'root:' + f.name });
    usedNames.add(name.toLowerCase());
  }
}
for (const f of hvaFiles) {
  if (results.hva.length >= LIMIT) break;
  const data = fs.readFileSync(path.join(GAME_DIR, f.name));
  if (isHva(data)) {
    const name = uniqueName(f.name.replace(/\.hva$/i, ''), '.hva');
    write(name, data);
    results.hva.push({ name, size: data.length, source: 'root:' + f.name });
    usedNames.add(name.toLowerCase());
  }
}
for (const f of palFiles) {
  if (results.pal.length >= LIMIT) break;
  const data = fs.readFileSync(path.join(GAME_DIR, f.name));
  if (isPal(data)) {
    const name = uniqueName(f.name.replace(/\.pal$/i, ''), '.pal');
    write(name, data);
    results.pal.push({ name, size: data.length, source: 'root:' + f.name });
    usedNames.add(name.toLowerCase());
  }
}

// ── 2. 从 ra2.mix / ra2md.mix 的 local.mix 提取 ─────────────────────────
function scanMixForFixtures(mixPath) {
  if (!fs.existsSync(mixPath)) return;
  const tag = path.basename(mixPath);
  let outer;
  try {
    outer = mixlib.decodeMixHeader(fs.readFileSync(mixPath));
  } catch (e) {
    console.log(`  ${tag}: 解析失败 ${e.message}`);
    return;
  }
  const localId = mixlib.mixIdFromName('local.mix');
  const entry = (outer.files || []).find((f) => f.id === localId);
  if (!entry) {
    console.log(`  ${tag}: 未找到内嵌 local.mix`);
    return;
  }
  const outerBuf = fs.readFileSync(mixPath);
  let innerBuf;
  try {
    innerBuf = mixlib.extractMixFile(outerBuf, entry);
  } catch (e) {
    console.log(`  ${tag}: local.mix 提取失败 ${e.message}`);
    return;
  }
  let inner;
  try {
    inner = mixlib.decodeMixHeader(innerBuf);
  } catch (e) {
    console.log(`  ${tag}: local.mix 解析失败 ${e.message}`);
    return;
  }
  // 先按名字精确找调色板（PAL 无内容特征，只能靠文件名哈希定位）
  const palNames = ['unittem.pal', 'temperat.pal', 'unitsno.pal', 'uniturb.pal', 'cameo.pal'];
  for (const pn of palNames) {
    if (results.pal.length >= LIMIT) break;
    const id = mixlib.mixIdFromName(pn);
    const hit = (inner.files || []).find((f) => f.id === id);
    if (!hit) continue;
    try {
      const data = mixlib.extractMixFile(innerBuf, hit);
      if (isPal(data)) {
        const name = uniqueName(pn.replace(/\.pal$/i, ''), '.pal');
        write(name, data);
        results.pal.push({ name, size: data.length, source: tag + '/local.mix:' + pn });
      }
    } catch {
      /* 忽略 */
    }
  }
  let got = 0;
  for (const f of inner.files || []) {
    if (results.vxl.length >= LIMIT && results.hva.length >= LIMIT) break;
    let data;
    try {
      data = mixlib.extractMixFile(innerBuf, f);
    } catch {
      continue;
    }
    if (data.length > 4 * 1024 * 1024) continue;
    if (isVxl(data) && results.vxl.length < LIMIT) {
      const base = 'mix-' + String(results.vxl.length).padStart(2, '0');
      const name = uniqueName(base, '.vxl');
      write(name, data);
      results.vxl.push({ name, size: data.length, source: tag + '/local.mix' });
      got++;
    } else if (isHva(data) && results.hva.length < LIMIT) {
      const base = 'mix-' + String(results.hva.length).padStart(2, '0');
      const name = uniqueName(base, '.hva');
      write(name, data);
      results.hva.push({ name, size: data.length, source: tag + '/local.mix' });
      got++;
    }
  }
  console.log(`  ${tag}: 提取 ${got} 个（累计 vxl ${results.vxl.length} / hva ${results.hva.length}）`);
}

if (results.vxl.length < LIMIT || results.hva.length < LIMIT) {
  console.log('\n从 MIX 提取...');
  scanMixForFixtures(path.join(GAME_DIR, 'ra2.mix'));
  scanMixForFixtures(path.join(GAME_DIR, 'ra2md.mix'));
}

// ── 3. 报告 ───────────────────────────────────────────────────────────
console.log('\n=== 结果 ===');
for (const kind of ['vxl', 'hva', 'pal']) {
  console.log(`${kind.toUpperCase()} (${results[kind].length}):`);
  for (const r of results[kind]) {
    console.log(`  ${r.name.padEnd(16)} ${String(r.size).padStart(9)} B  ← ${r.source}`);
  }
}
if (!DRY && results.vxl.length && results.hva.length) {
  console.log('\n完成。现在可以运行: node scripts/run-tests.js');
} else if (!DRY) {
  console.log('\n⚠ VXL/HVA 数量不足，测试可能不完整。可以手动从游戏目录复制几个到 test/fixtures/。');
}
