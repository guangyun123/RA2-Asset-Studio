/**
 * TMP 解析器的端到端验证（RA2/YR 雪地图块 clear01.sno）。
 *
 * 做的事情：
 *   1. 解析 out/clear01.sno，打印文件头 / 图块头 / 数据布局
 *   2. 用 ISOSNO.PAL 渲染成 PNG（out/tmp-verify.png），可直接目视确认雪地
 *   3. 往返测试：parse → encode → parse，逐字节比较像素 / Z 数据 / 头部字段
 *   4. RGBA → 索引 → 菱形采样 → encode → parse 的二次往返
 *   5. 输出 Z 数据灰度图（out/tmp-verify-z.png）用于确认菱形形状
 *
 * 用法：node scripts/verify-tmp.js [样本路径]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const {
  parseTmpFile,
  encodeTmpFile,
  decodeTileRgba,
  encodeTileRgba,
  diamondRowWidths,
  tilePixelCount,
  TMP_FILE_HEADER_SIZE,
  TMP_TILE_HEADER_SIZE,
} = require('../dist/src/formats/tmp.js');
const { parsePalFile, paletteToRgba } = require('../dist/src/formats/pal.js');
const { createImage, encodePng } = require('../dist/src/formats/image.js');

const ROOT = path.join(__dirname, '..');
const SAMPLE = process.argv[2] || path.join(ROOT, 'out', 'clear01.sno');
const PAL_PATH =
  process.env.TMP_PAL ||
  'D:\\xlzj\\红警2modder工具箱2\\美工类\\其他\\TMPIconHandler\\PALETTES\\RA2_YR\\ISOSNO.PAL';
const OUT_PNG = path.join(ROOT, 'out', 'tmp-verify.png');
const OUT_Z_PNG = path.join(ROOT, 'out', 'tmp-verify-z.png');

const failures = [];
function check(name, cond, detail) {
  if (cond) {
    console.log(`  [OK]   ${name}`);
  } else {
    console.log(`  [FAIL] ${name}${detail === undefined ? '' : ` — ${detail}`}`);
    failures.push(name);
  }
}

function hex(v) {
  return '0x' + (v >>> 0).toString(16).toUpperCase();
}

function main() {
  if (!fs.existsSync(SAMPLE)) {
    console.error(`样本不存在: ${SAMPLE}`);
    process.exit(2);
  }
  if (!fs.existsSync(PAL_PATH)) {
    console.error(`调色板不存在: ${PAL_PATH}\n可用环境变量 TMP_PAL 覆盖。`);
    process.exit(2);
  }

  const buf = fs.readFileSync(SAMPLE);
  console.log('='.repeat(72));
  console.log('TMP 解析验证');
  console.log('='.repeat(72));
  console.log(`样本: ${SAMPLE} (${buf.length} 字节)`);

  // ---------- 1. 解析 ----------
  const tmp = parseTmpFile(buf);
  console.log(`\n[1] 文件头: ${tmp.blockWidth}×${tmp.blockHeight} 个图块，` +
    `每个 ${tmp.imageWidth}×${tmp.imageHeight} 像素`);
  const rows = diamondRowWidths(tmp.imageWidth, tmp.imageHeight);
  const pixelsPerTile = tilePixelCount(tmp.imageWidth, tmp.imageHeight);
  console.log(`    菱形行数=${rows.length} 行宽=[${rows.join(',')}] 合计=${pixelsPerTile} 像素`);
  check('图块数量 = blockWidth*blockHeight', tmp.tiles.length === tmp.blockWidth * tmp.blockHeight);
  check('菱形像素数 = 宽*高/2', pixelsPerTile === (tmp.imageWidth * tmp.imageHeight) / 2,
    `${pixelsPerTile} vs ${(tmp.imageWidth * tmp.imageHeight) / 2}`);

  const tile = tmp.tiles[0];
  const h = tile.header;
  console.log('\n[2] 图块 0 头部:');
  console.log(`    TileX=${h.tileX} TileY=${h.tileY}`);
  console.log(`    ExtraDataOffset=${h.extraDataOffset} (${hex(h.extraDataOffset)})`);
  console.log(`    ZDataOffset=${h.zDataOffset} (${hex(h.zDataOffset)})`);
  console.log(`    ExtraZDataOffset=${h.extraZDataOffset} (${hex(h.extraZDataOffset)})`);
  console.log(`    Bitfield: HasExtraData=${h.hasExtraData} HasZData=${h.hasZData} HasDamagedData=${h.hasDamagedData}`);
  console.log(`    Height=${h.height} LandType=${h.landType} SlopeType=${h.slopeType}`);
  console.log(`    RadarTL=(${h.radarTopLeft.join(',')}) RadarBR=(${h.radarBottomRight.join(',')})`);
  console.log(`    图像数据: 偏移 ${tile.imageOffset}..${tile.imageOffset + tile.imageLength} (${tile.imageLength} 字节)`);
  console.log(`    Z 数据  : 偏移 ${tile.zOffset}..${tile.zOffset + tile.zLength} (${tile.zLength} 字节)`);

  const tileOff = buf.readUInt32LE(TMP_FILE_HEADER_SIZE);
  check('图像数据从图块头之后开始',
    tile.imageOffset === tileOff + TMP_TILE_HEADER_SIZE,
    `${tile.imageOffset} vs ${tileOff + TMP_TILE_HEADER_SIZE}`);
  check('图像数据长度 = 菱形像素数', tile.imageLength === pixelsPerTile, `${tile.imageLength}`);
  check('存在 Z 数据且长度正确', tile.zData !== null && tile.zLength === pixelsPerTile,
    `zLength=${tile.zLength}`);
  check('雷达色为雪白系', h.radarTopLeft.every((v) => v > 180),
    `TL=${h.radarTopLeft.join(',')}`);

  // ---------- 2. 渲染 ----------
  const pal = parsePalFile(PAL_PATH);
  const lut = paletteToRgba(pal);
  const rgba = decodeTileRgba(tile.pixels, tmp.imageWidth, tmp.imageHeight, lut);
  const img = createImage(tmp.imageWidth, tmp.imageHeight);
  img.rgba.set(rgba);
  fs.writeFileSync(OUT_PNG, encodePng(img));
  console.log(`\n[3] 已渲染: ${OUT_PNG}`);

  // 统计菱形内索引分布，确认是雪地色而非低索引彩色
  let nonZero = 0;
  let sum = 0;
  for (const v of tile.pixels) {
    if (v !== 0) nonZero++;
    sum += v;
  }
  const avg = sum / tile.pixels.length;
  console.log(`    非零像素=${nonZero}/${tile.pixels.length} 平均索引=${avg.toFixed(1)}`);
  check('菱形像素全部非零（无透明空洞）', nonZero === tile.pixels.length,
    `${tile.pixels.length - nonZero} 个为 0`);
  check('像素索引集中在雪地色域（avg > 30）', avg > 30, `avg=${avg.toFixed(1)}`);

  // Z 数据灰度图（值越小越暗，便于看菱形轮廓）
  if (tile.zData) {
    const zImg = createImage(tmp.imageWidth, tmp.imageHeight);
    const zRgba = new Uint8Array(tmp.imageWidth * tmp.imageHeight * 4);
    let p = 0;
    for (let y = 0; y < rows.length; y++) {
      const w = rows[y];
      const x0 = (tmp.imageWidth - w) / 2;
      for (let k = 0; k < w; k++) {
        const z = tile.zData[p++];
        const o = (y * tmp.imageWidth + x0 + k) * 4;
        const g = Math.round((z / 29) * 255);
        zRgba[o] = g;
        zRgba[o + 1] = g;
        zRgba[o + 2] = g;
        zRgba[o + 3] = 255;
      }
    }
    zImg.rgba.set(zRgba);
    fs.writeFileSync(OUT_Z_PNG, encodePng(zImg));
    console.log(`    Z 数据灰度图: ${OUT_Z_PNG}`);
  }

  // ---------- 3. 往返测试 ----------
  console.log('\n[4] 往返测试 parse → encode → parse');
  const encoded = encodeTmpFile(tmp);
  const tmp2 = parseTmpFile(encoded);
  check('往返后文件头一致',
    tmp2.blockWidth === tmp.blockWidth &&
    tmp2.blockHeight === tmp.blockHeight &&
    tmp2.imageWidth === tmp.imageWidth &&
    tmp2.imageHeight === tmp.imageHeight);
  const tile2 = tmp2.tiles[0];
  check('往返后像素逐字节一致',
    Buffer.compare(Buffer.from(tile2.pixels), Buffer.from(tile.pixels)) === 0);
  check('往返后 Z 数据逐字节一致',
    tile.zData !== null && tile2.zData !== null &&
    Buffer.compare(Buffer.from(tile2.zData), Buffer.from(tile.zData)) === 0);
  check('往返后 LandType/Height/雷达色一致',
    tile2.header.landType === h.landType &&
    tile2.header.height === h.height &&
    tile2.header.radarTopLeft.join(',') === h.radarTopLeft.join(',') &&
    tile2.header.radarBottomRight.join(',') === h.radarBottomRight.join(','));
  check('往返后 ZDataOffset 一致', tile2.header.zDataOffset === h.zDataOffset,
    `${tile2.header.zDataOffset} vs ${h.zDataOffset}`);
  console.log(`    编码结果 ${encoded.length} 字节（原始 ${buf.length} 字节）`);

  // ---------- 4. RGBA → 索引 → 菱形采样 → 编码 → 解析 ----------
  console.log('\n[5] RGBA 采样往返（模拟「PS 画图 → 存 TMP」流程）');
  // 用调色板建立 RGBA→索引 反查表（同色取最小索引）
  const lutMap = new Map();
  for (let i = 0; i < 256; i++) {
    const key = `${lut[i * 4]},${lut[i * 4 + 1]},${lut[i * 4 + 2]}`;
    if (!lutMap.has(key)) lutMap.set(key, i);
  }
  const indices = new Uint8Array(tmp.imageWidth * tmp.imageHeight);
  let unmapped = 0;
  for (let y = 0; y < tmp.imageHeight; y++) {
    for (let x = 0; x < tmp.imageWidth; x++) {
      const o = (y * tmp.imageWidth + x) * 4;
      const key = `${rgba[o]},${rgba[o + 1]},${rgba[o + 2]}`;
      const idx = lutMap.get(key);
      if (idx === undefined) {
        unmapped++;
        indices[y * tmp.imageWidth + x] = 0;
      } else {
        indices[y * tmp.imageWidth + x] = idx;
      }
    }
  }
  check('RGBA 反查调色板无遗漏', unmapped === 0, `${unmapped} 个未命中`);
  const sampled = encodeTileRgba(indices, tmp.imageWidth, tmp.imageHeight);
  check('菱形采样长度正确', sampled.length === pixelsPerTile);
  check('菱形采样与原始像素一致',
    Buffer.compare(Buffer.from(sampled), Buffer.from(tile.pixels)) === 0);

  const rebuilt = encodeTmpFile({
    ...tmp,
    tiles: [
      {
        ...tile,
        pixels: sampled,
      },
    ],
  });
  const tmp3 = parseTmpFile(rebuilt);
  check('重建 TMP 再解析像素一致',
    Buffer.compare(Buffer.from(tmp3.tiles[0].pixels), Buffer.from(tile.pixels)) === 0);

  // ---------- 4b. 多图块样本交叉验证（可选，需要 out/isosnow.mix） ----------
  const snowMix = path.join(ROOT, 'out', 'isosnow.mix');
  if (fs.existsSync(snowMix)) {
    console.log('\n[4b] 多图块样本交叉验证（isosnow.mix）');
    const mix = require('../dist/src/formats/mix.js');
    const snow = fs.readFileSync(snowMix);
    const inner = mix.decodeMixHeader(snow);
    const cases = [
      ['clear01.sno', 1, 0],
      ['water01.sno', 4, 0],
      ['rough01.sno', 28, 0],
      ['cliff01.sno', 4, 4],
    ];
    for (const [name, expectTiles, expectExtra] of cases) {
      const entry = inner.files.find((f) => f.id === mix.mixIdFromName(name));
      if (!entry) {
        console.log(`  [SKIP] ${name} 不在 isosnow.mix 中`);
        continue;
      }
      const data = mix.extractMixFile(snow, entry);
      const t = parseTmpFile(data);
      check(`${name} 图块数 = ${expectTiles}`, t.tiles.length === expectTiles,
        `${t.tiles.length}`);
      check(`${name} 每图块图像 900 + Z 900`,
        t.tiles.every((x) => x.imageLength === 900 && x.zLength === 900));
      const extras = t.tiles.filter((x) => x.extraPixels).length;
      check(`${name} 额外图像块数 = ${expectExtra}`, extras === expectExtra, `${extras}`);
    }
  } else {
    console.log(`\n[4b] 跳过多图块交叉验证（未找到 ${snowMix}）`);
  }

  // ---------- 5. 汇总 ----------
  console.log('\n' + '='.repeat(72));
  if (failures.length === 0) {
    console.log('验证通过：所有检查项 OK');
    console.log(`渲染图: ${OUT_PNG}`);
    process.exit(0);
  } else {
    console.error(`验证失败：${failures.length} 项未通过`);
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
}

main();
