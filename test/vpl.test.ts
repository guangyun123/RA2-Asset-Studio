/**
 * VPL 体素光照表测试
 *
 * 格式（reverse-analyst 逐字节确认）：
 *   16B header + 768B palette(256×RGB) + 8192B remap(32 sector × 256 colorIndex)
 *   语义：outPaletteIndex = remap[sector*256 + colorIndex]，再查 palette 得 RGB
 *
 * 真实样本：`VXL/vpl editor/voxels.vpl`（8,976 字节）。
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  VPL_COLOR_COUNT,
  VPL_DEFAULT_END_REMAP,
  VPL_DEFAULT_START_REMAP,
  VPL_FILE_SIZE,
  VPL_HEADER_SIZE,
  VPL_NEUTRAL_SECTOR,
  VPL_PALETTE_SIZE,
  VPL_REMAP_SIZE,
  VPL_SECTOR_COUNT,
  applyVpl,
  applyVplRgb,
  createEmptyVpl,
  decodeVpl,
  encodeVpl,
  paletteColor,
  paletteFromPal6,
  remapSector,
  setPaletteColor,
  setVplRemap,
  vplColor,
  vplEndPaletteRemap,
  vplRemapEnd,
  vplRemapStart,
  vplSections,
  vplSectorCount,
  vplStartPaletteRemap,
} from '../src/formats/vpl';

// 编译产物位于 dist/test/，仓库根目录是上两级
const ROOT = join(__dirname, '..', '..');
// 样本来源：项目内的 VXL/vpl editor/，或环境变量 RA2_VPL_SAMPLE 指定的路径
const CANDIDATES = [
  join(ROOT, 'VXL', 'vpl editor', 'voxels.vpl'),
  process.env.RA2_VPL_SAMPLE || '',
].filter(Boolean);
const VPL_PATH = CANDIDATES.find((p) => existsSync(p));
const skipNoSample = VPL_PATH ? false : '找不到 voxels.vpl 样本';
const PAL6_PATH = join(ROOT, 'VXL', 'vpl editor', 'unittem.pal');
const skipNoPal = skipNoSample || !existsSync(PAL6_PATH) ? '找不到 unittem.pal 样本' : false;

test('VPL：真实样本的头部与分区长度', { skip: skipNoSample }, () => {
  const raw = readFileSync(VPL_PATH!);
  assert.strictEqual(raw.length, VPL_FILE_SIZE);
  assert.strictEqual(raw.length, 8976);

  const vpl = decodeVpl(raw);
  assert.strictEqual(vpl.header.length, 4);
  assert.deepStrictEqual(Array.from(vpl.header), [16, 31, 32, 0xcdcdcdcd]);
  assert.strictEqual(vplStartPaletteRemap(vpl), VPL_DEFAULT_START_REMAP);
  assert.strictEqual(vplEndPaletteRemap(vpl), VPL_DEFAULT_END_REMAP);
  assert.strictEqual(vpl.palette.length, VPL_PALETTE_SIZE);
  assert.strictEqual(vpl.palette.length, 768);
  assert.strictEqual(vpl.remap.length, VPL_REMAP_SIZE);
  assert.strictEqual(vpl.remap.length, 8192);
  assert.strictEqual(VPL_FILE_SIZE, VPL_HEADER_SIZE + VPL_PALETTE_SIZE + VPL_REMAP_SIZE);
  assert.strictEqual(VPL_SECTOR_COUNT, 32);
  assert.strictEqual(VPL_COLOR_COUNT, 256);
});

test('VPL：round-trip 字节完全一致', { skip: skipNoSample }, () => {
  const raw = readFileSync(VPL_PATH!);
  const encoded = encodeVpl(decodeVpl(raw));
  assert.strictEqual(encoded.length, raw.length);
  assert.strictEqual(Buffer.compare(Buffer.from(encoded), Buffer.from(raw)), 0);

  const again = decodeVpl(encoded);
  assert.deepStrictEqual(Array.from(again.header), Array.from(decodeVpl(raw).header));
  assert.strictEqual(Buffer.compare(Buffer.from(again.palette), Buffer.from(decodeVpl(raw).palette)), 0);
  assert.strictEqual(Buffer.compare(Buffer.from(again.remap), Buffer.from(decodeVpl(raw).remap)), 0);
});

test('VPL：调色板前 3 项（8 位分量，原样保留）', { skip: skipNoSample }, () => {
  const vpl = decodeVpl(readFileSync(VPL_PATH!));
  assert.deepStrictEqual(paletteColor(vpl, 0), [0, 0, 0]);
  assert.deepStrictEqual(paletteColor(vpl, 1), [171, 0, 171]);
  assert.deepStrictEqual(paletteColor(vpl, 2), [0, 171, 171]);
});

test('VPL：applyVpl = remap[sector*256+colorIndex]，并可直接查 RGB', { skip: skipNoSample }, () => {
  const vpl = decodeVpl(readFileSync(VPL_PATH!));
  // 样本实测值
  assert.strictEqual(applyVpl(vpl, 0, 0), 205);
  assert.strictEqual(applyVpl(vpl, 8, 0), 205);
  assert.strictEqual(applyVpl(vpl, 8, 1), 1);
  assert.strictEqual(applyVpl(vpl, 0, 4), 172);
  assert.strictEqual(applyVpl(vpl, 31, 255), 15);

  // 与底层 remap 表一致（抽若干点）
  for (const [sector, color] of [
    [0, 0],
    [7, 128],
    [8, 200],
    [15, 33],
    [31, 255],
  ] as const) {
    assert.strictEqual(applyVpl(vpl, sector, color), vpl.remap[sector * 256 + color]);
  }

  // applyVplRgb = palette[applyVpl * 3 ...]
  const index = applyVpl(vpl, 8, 1);
  assert.deepStrictEqual(applyVplRgb(vpl, 8, 1), paletteColor(vpl, index));
  assert.deepStrictEqual(
    applyVplRgb(vpl, 8, 1),
    [vpl.palette[index * 3], vpl.palette[index * 3 + 1], vpl.palette[index * 3 + 2]]
  );

  // 文档 VPL-FORMAT.md 的命名/参数顺序兼容层
  assert.strictEqual(vplRemapStart(vpl), 16);
  assert.strictEqual(vplRemapEnd(vpl), 31);
  assert.strictEqual(vplSectorCount(vpl), 32);
  const sections = vplSections(vpl);
  assert.strictEqual(sections.length, 32);
  assert.deepStrictEqual(Array.from(sections[8]), Array.from(remapSector(vpl, 8)));
  assert.deepStrictEqual(vplColor(vpl, 1, 8), applyVplRgb(vpl, 8, 1)); // 文档顺序：colorIndex, sector
});

test('VPL：第 8 个 sector 接近中性光照（与恒等映射 199/256 相同）', { skip: skipNoSample }, () => {
  const vpl = decodeVpl(readFileSync(VPL_PATH!));
  assert.strictEqual(VPL_NEUTRAL_SECTOR, 8);
  const sector = remapSector(vpl, VPL_NEUTRAL_SECTOR);
  let identity = 0;
  for (let color = 0; color < VPL_COLOR_COUNT; color++) {
    if (sector[color] === color) identity++;
  }
  assert.strictEqual(identity, 199);
  assert.ok(identity > 128, `中性层至少应有过半项保持原索引，实际 ${identity}`);
});

test('VPL：越界与非法输入抛错', { skip: skipNoSample }, () => {
  const vpl = decodeVpl(readFileSync(VPL_PATH!));
  assert.throws(() => applyVpl(vpl, -1, 0), RangeError);
  assert.throws(() => applyVpl(vpl, 32, 0), RangeError);
  assert.throws(() => applyVpl(vpl, 0, -1), RangeError);
  assert.throws(() => applyVpl(vpl, 0, 256), RangeError);
  assert.throws(() => applyVpl(vpl, 0.5, 0), RangeError);
  assert.throws(() => paletteColor(vpl, 256), RangeError);
  assert.throws(() => remapSector(vpl, 32), RangeError);

  // 长度必须精确 8976
  assert.throws(() => decodeVpl(new Uint8Array(8975)), /8976/);
  assert.throws(() => decodeVpl(new Uint8Array(8977)), /8976/);
  assert.throws(() => decodeVpl(new Uint8Array(16)), /8976/);

  // 序列化参数校验
  assert.throws(
    () => encodeVpl({ header: new Uint32Array(3), palette: new Uint8Array(768), remap: new Uint8Array(8192) }),
    /4 个 u32/
  );
  assert.throws(
    () => encodeVpl({ header: new Uint32Array(4), palette: new Uint8Array(767), remap: new Uint8Array(8192) }),
    /palette/
  );
  assert.throws(
    () => encodeVpl({ header: new Uint32Array(4), palette: new Uint8Array(768), remap: new Uint8Array(8191) }),
    /remap/
  );
});

test('VPL：6 位 PAL → 8 位 VPL 调色板换算（实测 (v<<2)|3，不是 ×255/63）', { skip: skipNoPal }, () => {
  const pal6 = readFileSync(PAL6_PATH);
  const conv = paletteFromPal6(pal6);
  const vpl = decodeVpl(readFileSync(VPL_PATH!));

  // 颜色索引 2..239 逐字节 100% 吻合（714 字节）
  for (let color = 2; color <= 239; color++) {
    for (let ch = 0; ch < 3; ch++) {
      const i = color * 3 + ch;
      assert.strictEqual(conv[i], vpl.palette[i], `颜色 ${color} 通道 ${ch} 换算应一致`);
    }
  }
  // 关键映射点（注意 52/41/30 与 round(v*255/63) 不同）
  assert.strictEqual(conv[16 * 3], 255); // 63
  assert.strictEqual(conv[17 * 3], 239); // 59
  assert.strictEqual(conv[19 * 3], 211); // 52（round 会得 210）
  assert.strictEqual(conv[22 * 3], 167); // 41（round 会得 166）
  assert.strictEqual(conv[25 * 3], 123); // 30（round 会得 121）
  assert.strictEqual(conv[0], 0); // 0 → 0
  const single = new Uint8Array(768);
  single[0] = 1;
  assert.strictEqual(paletteFromPal6(single)[0], 7); // 1 → 7
  assert.throws(() => paletteFromPal6(new Uint8Array(767)), /768/);
});

test('VPL：createEmptyVpl 默认头 + 恒等 remap + 可编辑', () => {
  const vpl = createEmptyVpl();
  assert.deepStrictEqual(Array.from(vpl.header), [16, 31, 32, 0xcdcdcdcd]);
  assert.strictEqual(vpl.palette.length, 768);
  assert.strictEqual(vpl.remap.length, 8192);
  for (const sector of [0, 8, 31]) {
    for (const color of [0, 1, 100, 255]) {
      assert.strictEqual(applyVpl(vpl, sector, color), color, `sector ${sector} color ${color} 应为恒等`);
    }
  }
  assert.strictEqual(encodeVpl(vpl).length, VPL_FILE_SIZE);

  // 修改重映射与调色板后可 round-trip
  const old = setVplRemap(vpl, 3, 7, 200);
  assert.strictEqual(old, 7);
  assert.strictEqual(applyVpl(vpl, 3, 7), 200);
  setPaletteColor(vpl, 200, [12, 34, 56]);
  assert.deepStrictEqual(paletteColor(vpl, 200), [12, 34, 56]);
  assert.deepStrictEqual(applyVplRgb(vpl, 3, 7), [12, 34, 56]);

  const round = decodeVpl(encodeVpl(vpl));
  assert.strictEqual(applyVpl(round, 3, 7), 200);
  assert.deepStrictEqual(paletteColor(round, 200), [12, 34, 56]);
  assert.throws(() => setVplRemap(vpl, 3, 7, 256), RangeError);
});
