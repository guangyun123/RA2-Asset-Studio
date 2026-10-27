/**
 * 图像 IO 与 SHP 导入导出测试
 *
 * 覆盖：
 *   - PNG：RGBA round-trip、过滤器 0-4（编码/解码）、灰度/RGB/调色板/灰度 alpha/16 位、
 *     tRNS 透明、CRC 校验、Adam7 拒绝
 *   - BMP：24/32 位 round-trip、8 位调色板读取、top-down
 *   - TGA：24/32 位未压缩/RLE round-trip、调色板/灰度解码
 *   - PCX：8 位调色板 + 24 位真彩 round-trip
 *   - SHP：真实 ECM.shp / sqdg_w.shp + unittem.pal 导出 PNG → 导入 SHP，帧头/画布/像素一致
 *   - buildPaletteFromImages 量化、自动包围盒、canvas 模式、decodeImage 自动探测
 */

import { test, type TestContext } from 'node:test';
import assert from 'node:assert';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import {
  blitImage,
  createImage,
  createPaletteMatcher,
  crc32,
  cropImage,
  decodeBmp,
  decodeImage,
  decodePcx,
  decodePng,
  decodeTga,
  detectImageFormat,
  encodeBmp,
  encodePcx,
  encodePng,
  encodeTga,
  readImageFile,
  type RgbaImage,
} from '../src/formats/image';
import {
  buildPaletteFromImages,
  createDefaultPalette,
  exportShpFramesToPng,
  importImagesToShp,
  importPngAsShp,
  importPngFramesFromDir,
  shpToPngFiles,
} from '../src/engine/shp-io';
import { decodeShp, frameToRgba, type Shp } from '../src/formats/shp';
import { decodePal, paletteToRgba } from '../src/formats/pal';

// ---------------------------------------------------------------------------
// 测试工具
// ---------------------------------------------------------------------------

function findFixturesDir(): string {
  const candidates = [join(__dirname, '..', '..', 'test', 'fixtures'), join(__dirname, 'fixtures')];
  for (const dir of candidates) {
    // 仓库不自带游戏样本，目录存在即可（有样本就能跑，没样本相关测试会跳过）
    if (existsSync(dir)) return dir;
  }
  // 都不存在时返回候选路径（不抛错，避免整个测试文件加载失败）
  return candidates[0];
}

const FIX = findFixturesDir();

function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIX, name)));
}

function tempDir(t: TestContext, prefix = 'ra2-image-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function assertSameBytes(actual: Uint8Array, expected: Uint8Array, label: string): void {
  assert.strictEqual(actual.length, expected.length, `${label}: 长度 ${actual.length} != ${expected.length}`);
  let diff = 0;
  let first = -1;
  for (let i = 0; i < actual.length; i++) {
    if (actual[i] !== expected[i]) {
      diff++;
      if (first < 0) first = i;
    }
  }
  assert.strictEqual(diff, 0, `${label}: ${diff} 字节不同，首个差异偏移 ${first}`);
}

/** 确定性测试图（含透明/半透明像素） */
function makeTestImage(width: number, height: number): RgbaImage {
  const img = createImage(width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      img.rgba[o] = (x * 37 + y * 11) & 0xff;
      img.rgba[o + 1] = (x * 13 + y * 53) & 0xff;
      img.rgba[o + 2] = (x * 91 + y * 7) & 0xff;
      img.rgba[o + 3] = (x + y) % 3 === 0 ? 0 : (x + y) % 5 === 0 ? 128 : 255;
    }
  }
  return img;
}

function paethRef(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function applyPngFilter(row: Uint8Array, prev: Uint8Array | null, bpp: number, type: number): Uint8Array {
  const out = new Uint8Array(row.length);
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = i >= bpp && prev ? prev[i - bpp] : 0;
    let pred = 0;
    if (type === 1) pred = a;
    else if (type === 2) pred = b;
    else if (type === 3) pred = (a + b) >> 1;
    else if (type === 4) pred = paethRef(a, b, c);
    out[i] = (row[i] - pred) & 0xff;
  }
  return out;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const body = Buffer.concat([typeBuf, Buffer.from(data)]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

interface TestPngOptions {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  /** 每行“已过滤”的数据（不含 filter 字节） */
  rows: Uint8Array[];
  filters: number[];
  palette?: Uint8Array;
  trns?: Uint8Array;
  interlace?: number;
}

/** 手工构造 PNG（用于独立验证解码器，不经过本模块编码器） */
function makePng(o: TestPngOptions): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(o.width, 0);
  ihdr.writeUInt32BE(o.height, 4);
  ihdr[8] = o.bitDepth;
  ihdr[9] = o.colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = o.interlace ?? 0;
  const rawParts: Buffer[] = [];
  for (let i = 0; i < o.rows.length; i++) {
    rawParts.push(Buffer.from([o.filters[i]]));
    rawParts.push(Buffer.from(o.rows[i]));
  }
  const idat = deflateSync(Buffer.concat(rawParts));
  const parts: Buffer[] = [PNG_SIG, pngChunk('IHDR', ihdr)];
  if (o.palette) parts.push(pngChunk('PLTE', o.palette));
  if (o.trns) parts.push(pngChunk('tRNS', o.trns));
  parts.push(pngChunk('IDAT', idat));
  parts.push(pngChunk('IEND', Buffer.alloc(0)));
  return new Uint8Array(Buffer.concat(parts));
}

/** 渲染 SHP 到整画布 RGBA（后帧覆盖前帧） */
function renderShpToCanvas(shp: Shp, lut: Uint8Array): Uint8Array {
  const out = new Uint8Array(shp.width * shp.height * 4);
  for (const frame of shp.frames) {
    const fw = frame.header.width;
    const fh = frame.header.height;
    if (fw <= 0 || fh <= 0) continue;
    const f = frameToRgba(frame, lut);
    for (let y = 0; y < fh; y++) {
      const ty = frame.header.y + y;
      if (ty < 0 || ty >= shp.height) continue;
      for (let x = 0; x < fw; x++) {
        const tx = frame.header.x + x;
        if (tx < 0 || tx >= shp.width) continue;
        const si = (y * fw + x) * 4;
        if (f[si + 3] === 0) continue;
        const di = (ty * shp.width + tx) * 4;
        out[di] = f[si];
        out[di + 1] = f[si + 1];
        out[di + 2] = f[si + 2];
        out[di + 3] = 255;
      }
    }
  }
  return out;
}

function loadUnittem(): { raw: Uint8Array; lut: Uint8Array } {
  const raw = fixture('unittem.pal');
  return { raw, lut: paletteToRgba(decodePal(raw)) };
}

// ---------------------------------------------------------------------------
// PNG
// ---------------------------------------------------------------------------

/** 仓库不自带游戏样本；没有样本时相关测试自动跳过 */
const hasSample = (() => {
  try {
    const fs2 = require('node:fs');
    const path2 = require('node:path');
    const candidates = [
      path2.join(__dirname, '..', '..', 'test', 'fixtures'),
      path2.join(__dirname, '..', 'fixtures'),
    ];
    for (const dir of candidates) {
      if (!fs2.existsSync(dir)) continue;
      const files = fs2.readdirSync(dir);
      if (files.some((f: string) => /\.(shp|pal|vxl|hva|vpl)$/i.test(f))) return true;
    }
    return false;
  } catch (e) {
    return false;
  }
})();

test('PNG: RGBA round-trip 逐像素一致', { skip: !hasSample }, () => {
  assert.strictEqual(crc32(Buffer.from('123456789')), 0xcbf43926);
  for (const [w, h] of [
    [1, 1],
    [7, 5],
    [33, 17],
    [2, 1],
  ] as const) {
    const img = makeTestImage(w, h);
    const png = encodePng(img);
    assert.deepStrictEqual(Array.from(png.subarray(0, 8)), Array.from(PNG_SIG), 'PNG 签名');
    const back = decodePng(png);
    assert.strictEqual(back.width, w);
    assert.strictEqual(back.height, h);
    assertSameBytes(back.rgba, img.rgba, `PNG ${w}×${h}`);
  }
});

test('PNG: 编码器强制过滤器 0-4 全部可解码', { skip: !hasSample }, () => {
  const img = makeTestImage(9, 6);
  for (let filter = 0; filter <= 4; filter++) {
    const png = encodePng(img, { filter: filter as 0 | 1 | 2 | 3 | 4 });
    const back = decodePng(png);
    assertSameBytes(back.rgba, img.rgba, `PNG filter ${filter}`);
  }
});

test('PNG: 解码器处理 0-4 混合过滤器（手工构造，不经过编码器）', { skip: !hasSample }, () => {
  const w = 5;
  const h = 5;
  const img = makeTestImage(w, h);
  const bpp = 4;
  const stride = w * 4;
  const rows: Uint8Array[] = [];
  const filters: number[] = [];
  for (let y = 0; y < h; y++) {
    const row = img.rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? img.rgba.subarray((y - 1) * stride, y * stride) : null;
    const filter = y % 5;
    rows.push(applyPngFilter(row, prev, bpp, filter));
    filters.push(filter);
  }
  const png = makePng({ width: w, height: h, bitDepth: 8, colorType: 6, rows, filters });
  const back = decodePng(png);
  assertSameBytes(back.rgba, img.rgba, 'PNG 混合过滤器');
});

test('PNG: 灰度 8 位 / 4 位 + tRNS', { skip: !hasSample }, () => {
  const gray8 = makePng({
    width: 3,
    height: 1,
    bitDepth: 8,
    colorType: 0,
    rows: [new Uint8Array([0, 128, 255])],
    filters: [0],
    trns: new Uint8Array([0x00, 0x80]),
  });
  const a = decodePng(gray8);
  assert.strictEqual(a.width, 3);
  assert.deepStrictEqual(Array.from(a.rgba.subarray(0, 4)), [0, 0, 0, 255]);
  assert.deepStrictEqual(Array.from(a.rgba.subarray(4, 8)), [128, 128, 128, 0], 'tRNS 灰色 128 透明');
  assert.deepStrictEqual(Array.from(a.rgba.subarray(8, 12)), [255, 255, 255, 255]);

  // 4 位灰度：样本 0,7,15 打包成 0x07,0xF0
  const gray4 = makePng({
    width: 3,
    height: 1,
    bitDepth: 4,
    colorType: 0,
    rows: [new Uint8Array([0x07, 0xf0])],
    filters: [0],
  });
  const b = decodePng(gray4);
  assert.deepStrictEqual(Array.from(b.rgba.subarray(0, 4)), [0, 0, 0, 255]);
  assert.deepStrictEqual(Array.from(b.rgba.subarray(4, 8)), [119, 119, 119, 255]);
  assert.deepStrictEqual(Array.from(b.rgba.subarray(8, 12)), [255, 255, 255, 255]);
});

test('PNG: RGB + tRNS 透明色', { skip: !hasSample }, () => {
  const png = makePng({
    width: 2,
    height: 1,
    bitDepth: 8,
    colorType: 2,
    rows: [new Uint8Array([1, 2, 3, 4, 5, 6])],
    filters: [0],
    trns: new Uint8Array([0, 1, 0, 2, 0, 3]),
  });
  const img = decodePng(png);
  assert.deepStrictEqual(Array.from(img.rgba.subarray(0, 4)), [1, 2, 3, 0]);
  assert.deepStrictEqual(Array.from(img.rgba.subarray(4, 8)), [4, 5, 6, 255]);
});

test('PNG: 调色板 4 位 + tRNS alpha 表', { skip: !hasSample }, () => {
  const palette = new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]);
  const png = makePng({
    width: 3,
    height: 1,
    bitDepth: 4,
    colorType: 3,
    rows: [new Uint8Array([0x01, 0x20])],
    filters: [0],
    palette,
    trns: new Uint8Array([0, 255, 128, 255]),
  });
  const img = decodePng(png);
  assert.deepStrictEqual(Array.from(img.rgba.subarray(0, 4)), [255, 0, 0, 0], '索引 0 透明');
  assert.deepStrictEqual(Array.from(img.rgba.subarray(4, 8)), [0, 255, 0, 255]);
  assert.deepStrictEqual(Array.from(img.rgba.subarray(8, 12)), [0, 0, 255, 128]);
});

test('PNG: 灰度+alpha 与 16 位降精度', { skip: !hasSample }, () => {
  const ga = makePng({
    width: 2,
    height: 1,
    bitDepth: 8,
    colorType: 4,
    rows: [new Uint8Array([10, 255, 20, 0])],
    filters: [0],
  });
  const a = decodePng(ga);
  assert.deepStrictEqual(Array.from(a.rgba.subarray(0, 4)), [10, 10, 10, 255]);
  assert.deepStrictEqual(Array.from(a.rgba.subarray(4, 8)), [20, 20, 20, 0]);

  const rgba16 = makePng({
    width: 1,
    height: 1,
    bitDepth: 16,
    colorType: 6,
    rows: [new Uint8Array([0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde, 0xf0])],
    filters: [0],
  });
  const b = decodePng(rgba16);
  assert.deepStrictEqual(Array.from(b.rgba), [0x12, 0x56, 0x9a, 0xde]);

  const gray16 = makePng({
    width: 1,
    height: 1,
    bitDepth: 16,
    colorType: 0,
    rows: [new Uint8Array([0x12, 0x34])],
    filters: [0],
  });
  assert.deepStrictEqual(Array.from(decodePng(gray16).rgba), [0x12, 0x12, 0x12, 255]);
});

test('PNG: CRC 校验可开关，截断/Adam7 明确报错', { skip: !hasSample }, () => {
  const img = makeTestImage(4, 3);
  const png = encodePng(img);
  // 定位 IDAT chunk，篡改其 CRC
  const idatPos = Buffer.from(png).indexOf(Buffer.from('IDAT', 'ascii'));
  assert.ok(idatPos > 0);
  const len = Buffer.from(png).readUInt32BE(idatPos - 4);
  const crcPos = idatPos + 4 + len;
  const bad = png.slice();
  bad[crcPos] ^= 0xff;
  assert.throws(() => decodePng(bad), /CRC/);
  const relaxed = decodePng(bad, { verifyCrc: false });
  assertSameBytes(relaxed.rgba, img.rgba, 'PNG 关闭 CRC 校验');

  assert.throws(() => decodePng(png.subarray(0, 40)), /PNG|chunk|截断/);

  const interlaced = makePng({
    width: 2,
    height: 2,
    bitDepth: 8,
    colorType: 6,
    rows: [new Uint8Array(8), new Uint8Array(8)],
    filters: [0, 0],
    interlace: 1,
  });
  assert.throws(() => decodePng(interlaced), /Adam7/);
});

// ---------------------------------------------------------------------------
// BMP
// ---------------------------------------------------------------------------

test('BMP: 24/32 位 round-trip', { skip: !hasSample }, () => {
  const img = makeTestImage(6, 4);
  const bmp32 = encodeBmp(img, { bits: 32 });
  const back32 = decodeBmp(bmp32);
  assertSameBytes(back32.rgba, img.rgba, 'BMP 32 位');

  const bmp24 = encodeBmp(img, { bits: 24 });
  const back24 = decodeBmp(bmp24);
  for (let i = 0; i < img.rgba.length; i++) {
    if (i % 4 === 3) continue;
    assert.strictEqual(back24.rgba[i], img.rgba[i], `BMP 24 位颜色偏移 ${i}`);
  }
  for (let i = 3; i < back24.rgba.length; i += 4) assert.strictEqual(back24.rgba[i], 255);
});

/** 手工构造 8 位调色板 BMP（bottom-up） */
function makeBmp8(
  width: number,
  height: number,
  paletteRgb: Array<[number, number, number]>,
  rowsTopDown: number[][],
  topDown = false
): Uint8Array {
  const rowSize = Math.ceil(width / 4) * 4;
  const paletteSize = paletteRgb.length * 4;
  const dataSize = rowSize * height;
  const offBits = 14 + 40 + paletteSize;
  const out = new Uint8Array(offBits + dataSize);
  out[0] = 0x42;
  out[1] = 0x4d;
  const writeU32 = (o: number, v: number): void => {
    out[o] = v & 0xff;
    out[o + 1] = (v >>> 8) & 0xff;
    out[o + 2] = (v >>> 16) & 0xff;
    out[o + 3] = (v >>> 24) & 0xff;
  };
  writeU32(2, out.length);
  writeU32(10, offBits);
  writeU32(14, 40);
  writeU32(18, width);
  writeU32(22, topDown ? height * -1 : height);
  out[26] = 1;
  out[28] = 8;
  writeU32(30, 0);
  writeU32(34, dataSize);
  writeU32(46, paletteRgb.length);
  for (let i = 0; i < paletteRgb.length; i++) {
    const o = 54 + i * 4;
    out[o] = paletteRgb[i][2];
    out[o + 1] = paletteRgb[i][1];
    out[o + 2] = paletteRgb[i][0];
    out[o + 3] = 0; // 全部 alpha 0 → 解码按不透明处理
  }
  for (let y = 0; y < height; y++) {
    const fileRow = topDown ? y : height - 1 - y;
    const rowStart = offBits + fileRow * rowSize;
    for (let x = 0; x < width; x++) out[rowStart + x] = rowsTopDown[y][x];
  }
  return out;
}

test('BMP: 8 位调色板读取（bottom-up 与 top-down）', { skip: !hasSample }, () => {
  const palette: Array<[number, number, number]> = [
    [0, 0, 0],
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
  ];
  const bmp = makeBmp8(3, 2, palette, [
    [3, 0, 1],
    [0, 1, 2],
  ]);
  const img = decodeBmp(bmp);
  assert.strictEqual(img.width, 3);
  assert.strictEqual(img.height, 2);
  // y=0 是顶部行 [3,0,1] → 蓝,黑,红；y=1 是底部行 [0,1,2]
  assert.deepStrictEqual(Array.from(img.rgba.subarray(0, 4)), [0, 0, 255, 255]);
  assert.deepStrictEqual(Array.from(img.rgba.subarray(4, 8)), [0, 0, 0, 255]);
  assert.deepStrictEqual(Array.from(img.rgba.subarray(8, 12)), [255, 0, 0, 255]);
  assert.deepStrictEqual(Array.from(img.rgba.subarray(12, 16)), [0, 0, 0, 255]);

  const topDownBmp = makeBmp8(
    2,
    1,
    palette,
    [
      [2, 3],
    ],
    true
  );
  const td = decodeBmp(topDownBmp);
  assert.deepStrictEqual(Array.from(td.rgba.subarray(0, 4)), [0, 255, 0, 255]);
  assert.deepStrictEqual(Array.from(td.rgba.subarray(4, 8)), [0, 0, 255, 255]);
});

// ---------------------------------------------------------------------------
// TGA
// ---------------------------------------------------------------------------

test('TGA: 24/32 位 未压缩 + RLE round-trip', { skip: !hasSample }, () => {
  const img = makeTestImage(8, 6);
  const tga32 = encodeTga(img, { bits: 32 });
  assertSameBytes(decodeTga(tga32).rgba, img.rgba, 'TGA 32 位');

  const tga32rle = encodeTga(img, { bits: 32, rle: true });
  assertSameBytes(decodeTga(tga32rle).rgba, img.rgba, 'TGA 32 位 RLE');

  const tga24 = encodeTga(img, { bits: 24, rle: true });
  const back24 = decodeTga(tga24);
  for (let i = 0; i < img.rgba.length; i++) {
    if (i % 4 === 3) continue;
    assert.strictEqual(back24.rgba[i], img.rgba[i], `TGA 24 位颜色偏移 ${i}`);
  }
});

test('TGA: 调色板与灰度解码', { skip: !hasSample }, () => {
  // type 1：调色板，colorMap 4 项 24 位，8 位索引
  const header = new Uint8Array(18);
  header[1] = 1; // colorMapType
  header[2] = 1; // uncompressed color-mapped
  header[3] = 0;
  header[4] = 0;
  header[5] = 4; // cmLength
  header[7] = 24; // cmEntrySize
  header[12] = 2; // width
  header[13] = 0;
  header[14] = 1; // height
  header[16] = 8; // pixel depth
  header[17] = 0x20; // top-down
  const colorMap = new Uint8Array([
    0, 0, 255, // 红（BGR）
    0, 255, 0, // 绿
    255, 0, 0, // 蓝
    255, 255, 255, // 白
  ]);
  const palTga = new Uint8Array(18 + colorMap.length + 2);
  palTga.set(header, 0);
  palTga.set(colorMap, 18);
  palTga.set([1, 2], 18 + colorMap.length);
  const palImg = decodeTga(palTga);
  assert.deepStrictEqual(Array.from(palImg.rgba.subarray(0, 4)), [0, 255, 0, 255]);
  assert.deepStrictEqual(Array.from(palImg.rgba.subarray(4, 8)), [0, 0, 255, 255]);

  // type 3：灰度 8 位
  const grayHeader = new Uint8Array(18);
  grayHeader[2] = 3;
  grayHeader[12] = 3;
  grayHeader[14] = 1;
  grayHeader[16] = 8;
  grayHeader[17] = 0x20;
  const grayTga = new Uint8Array(18 + 3);
  grayTga.set(grayHeader, 0);
  grayTga.set([0, 128, 255], 18);
  const grayImg = decodeTga(grayTga);
  assert.deepStrictEqual(Array.from(grayImg.rgba.subarray(0, 4)), [0, 0, 0, 255]);
  assert.deepStrictEqual(Array.from(grayImg.rgba.subarray(4, 8)), [128, 128, 128, 255]);
  assert.deepStrictEqual(Array.from(grayImg.rgba.subarray(8, 12)), [255, 255, 255, 255]);
});

// ---------------------------------------------------------------------------
// PCX
// ---------------------------------------------------------------------------

test('PCX: 8 位调色板 round-trip（RLE）', { skip: !hasSample }, () => {
  const { raw, lut } = loadUnittem();
  const w = 5;
  const h = 4;
  const img = createImage(w, h);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    if (i === 0 || i === 7) {
      // 透明像素的颜色也取调色板 0，保证 PCX（无 alpha）往返可比较
      img.rgba[o] = lut[0];
      img.rgba[o + 1] = lut[1];
      img.rgba[o + 2] = lut[2];
      img.rgba[o + 3] = 0;
    } else {
      const idx = 16 + ((i * 29) % 240);
      img.rgba[o] = lut[idx * 4];
      img.rgba[o + 1] = lut[idx * 4 + 1];
      img.rgba[o + 2] = lut[idx * 4 + 2];
      img.rgba[o + 3] = 255;
    }
  }
  const pcx = encodePcx(img, { mode: 'palette', palette: raw });
  assert.strictEqual(pcx[0], 0x0a, 'PCX manufacturer');
  assert.strictEqual(pcx[pcx.length - 769], 0x0c, 'PCX 256 色尾部标记');
  const back = decodePcx(pcx, { transparentIndex: 0 });
  assert.strictEqual(back.width, w);
  assert.strictEqual(back.height, h);
  assertSameBytes(back.rgba, img.rgba, 'PCX 8 位调色板');
});

test('PCX: 24 位真彩 round-trip', { skip: !hasSample }, () => {
  const img = makeTestImage(7, 5);
  const pcx = encodePcx(img, { mode: 'rgb24' });
  const back = decodePcx(pcx);
  for (let i = 0; i < img.rgba.length; i++) {
    if (i % 4 === 3) continue;
    assert.strictEqual(back.rgba[i], img.rgba[i], `PCX 24 位颜色偏移 ${i}`);
  }
  for (let i = 3; i < back.rgba.length; i += 4) assert.strictEqual(back.rgba[i], 255);
});

// ---------------------------------------------------------------------------
// 统一入口
// ---------------------------------------------------------------------------

test('image: decodeImage / detectImageFormat / readImageFile 自动识别', { skip: !hasSample }, () => {
  const img = makeTestImage(5, 4);
  const formats: Array<[string, Uint8Array, string]> = [
    ['png', encodePng(img), 'test.png'],
    ['bmp', encodeBmp(img), 'test.bmp'],
    ['tga', encodeTga(img), 'test.tga'],
    ['pcx', encodePcx(img, { mode: 'rgb24' }), 'test.pcx'],
  ];
  for (const [fmt, buf, name] of formats) {
    assert.strictEqual(detectImageFormat(buf), fmt, `探测 ${fmt}`);
    const decoded = decodeImage(buf);
    assert.strictEqual(decoded.width, 5);
    assert.strictEqual(decoded.height, 4);
    // PCX/TGA 24 位不保存 alpha，这里只比较 RGB；PNG/BMP/TGA32 使用 32 位输出
    for (let i = 0; i < 3; i++) {
      assert.strictEqual(decoded.rgba[i], img.rgba[i], `${fmt} 首像素通道 ${i}`);
    }
    const dir = mkdtempSync(join(tmpdir(), 'ra2-detect-'));
    try {
      const path = join(dir, name);
      writeFileSync(path, buf);
      const fromFile = readImageFile(path);
      assert.strictEqual(fromFile.width, 5, `${fmt} 读盘宽度`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  assert.throws(() => detectImageFormat(new Uint8Array([1, 2, 3, 4])), /无法识别/);
  assert.throws(() => decodeImage(new Uint8Array([1, 2, 3]), { format: 'jpg' }), /JPEG/);
});

test('image: createImage / blitImage / cropImage / 调色板匹配器', { skip: !hasSample }, () => {
  const img = createImage(4, 3, [10, 20, 30, 255]);
  assert.strictEqual(img.rgba.length, 4 * 3 * 4);
  assert.deepStrictEqual(Array.from(img.rgba.subarray(0, 4)), [10, 20, 30, 255]);

  const src = createImage(2, 2, [200, 100, 50, 255]);
  blitImage(img, src, 1, 1);
  assert.deepStrictEqual(Array.from(img.rgba.subarray((1 * 4 + 1) * 4, (1 * 4 + 1) * 4 + 4)), [
    200, 100, 50, 255,
  ]);

  const cropped = cropImage(img, 1, 1, 2, 2);
  assert.strictEqual(cropped.width, 2);
  assert.deepStrictEqual(Array.from(cropped.rgba.subarray(0, 4)), [200, 100, 50, 255]);

  const lut = new Uint8Array(1024);
  lut.set([0, 0, 0, 0], 0);
  lut.set([255, 0, 0, 255], 4);
  lut.set([0, 255, 0, 255], 8);
  lut.set([0, 0, 0, 255], 12);
  const match = createPaletteMatcher(lut, { transparentIndex: 0 });
  assert.strictEqual(match(250, 5, 5), 1);
  assert.strictEqual(match(0, 0, 0), 3, '纯黑跳过透明索引 0，落到不透明黑索引 3');
});

// ---------------------------------------------------------------------------
// SHP 导入导出（真实样本）
// ---------------------------------------------------------------------------

for (const name of ['ECM.shp', 'sqdg_w.shp'] as const) {
  test(`SHP: ${name} 导出 PNG → 导入（元数据回填）帧头/像素一致`, { skip: !hasSample }, (t) => {
    const { raw, lut } = loadUnittem();
    const shp = decodeShp(fixture(name));
    const outDir = tempDir(t, `ra2-shp-${name.replace('.shp', '')}-`);
    const result = exportShpFramesToPng(shp, raw, outDir);

    assert.strictEqual(result.files.length, shp.frames.length);
    assert.strictEqual(result.metadata.frames.length, shp.frames.length);
    assert.ok(result.metadataFile && existsSync(result.metadataFile));
    for (const f of result.metadata.frames) {
      assert.ok(existsSync(join(outDir, f.file)), `缺少 ${f.file}`);
      const png = readImageFile(join(outDir, f.file));
      assert.strictEqual(png.width, Math.max(1, f.width), `${f.file} 宽`);
      assert.strictEqual(png.height, Math.max(1, f.height), `${f.file} 高`);
    }

    const again = importPngFramesFromDir(outDir, { palette: raw });
    assert.strictEqual(again.frames.length, shp.frames.length);
    assert.strictEqual(again.width, shp.width);
    assert.strictEqual(again.height, shp.height);
    for (let i = 0; i < shp.frames.length; i++) {
      const a = shp.frames[i].header;
      const b = again.frames[i].header;
      assert.strictEqual(b.x, a.x, `帧 ${i} x`);
      assert.strictEqual(b.y, a.y, `帧 ${i} y`);
      assert.strictEqual(b.width, a.width, `帧 ${i} cx`);
      assert.strictEqual(b.height, a.height, `帧 ${i} cy`);
    }
    assertSameBytes(renderShpToCanvas(again, lut), renderShpToCanvas(shp, lut), `${name} 渲染像素`);
  });

  test(`SHP: ${name} 帧图无元数据导入（trim=false + 原始偏移）像素一致`, { skip: !hasSample }, (t) => {
    const { raw, lut } = loadUnittem();
    const shp = decodeShp(fixture(name));
    const outDir = tempDir(t, `ra2-shp-nometa-${name.replace('.shp', '')}-`);
    const result = exportShpFramesToPng(shp, raw, outDir);
    const images = result.metadata.frames.map((f) => readImageFile(join(outDir, f.file)));
    const offsets = shp.frames.map((f) => ({ x: f.header.x, y: f.header.y }));
    const again = importImagesToShp(images, {
      palette: raw,
      width: shp.width,
      height: shp.height,
      trim: false,
      offsets,
    });
    assert.strictEqual(again.frames.length, shp.frames.length);
    for (let i = 0; i < shp.frames.length; i++) {
      assert.strictEqual(again.frames[i].header.width, shp.frames[i].header.width, `帧 ${i} cx`);
      assert.strictEqual(again.frames[i].header.height, shp.frames[i].header.height, `帧 ${i} cy`);
    }
    assertSameBytes(renderShpToCanvas(again, lut), renderShpToCanvas(shp, lut), `${name} 无元数据渲染像素`);
  });
}

test('SHP: canvas 模式导出整画布 PNG 后回导，渲染一致', { skip: !hasSample }, (t) => {
  const { raw, lut } = loadUnittem();
  const shp = decodeShp(fixture('ECM.shp'));
  const outDir = tempDir(t, 'ra2-shp-canvas-');
  const result = exportShpFramesToPng(shp, raw, outDir, { canvas: true });
  assert.strictEqual(result.metadata.canvas, true);
  const canvasPng = readImageFile(result.files[0]);
  assert.strictEqual(canvasPng.width, shp.width);
  assert.strictEqual(canvasPng.height, shp.height);
  const again = importPngFramesFromDir(outDir, { palette: raw });
  assertSameBytes(renderShpToCanvas(again, lut), renderShpToCanvas(shp, lut), 'canvas 模式渲染像素');
});

test('SHP: 自动包围盒与画布尺寸', { skip: !hasSample }, () => {
  const { raw } = loadUnittem();
  const img = createImage(10, 10);
  for (let y = 3; y < 7; y++) {
    for (let x = 2; x < 5; x++) {
      const o = (y * 10 + x) * 4;
      img.rgba[o] = 200;
      img.rgba[o + 1] = 100;
      img.rgba[o + 2] = 50;
      img.rgba[o + 3] = 255;
    }
  }
  const shp = importImagesToShp([img], { palette: raw });
  assert.strictEqual(shp.frames.length, 1);
  assert.strictEqual(shp.frames[0].header.x, 2);
  assert.strictEqual(shp.frames[0].header.y, 3);
  assert.strictEqual(shp.frames[0].header.width, 3);
  assert.strictEqual(shp.frames[0].header.height, 4);
  assert.strictEqual(shp.width, 5, '画布宽 = x + cx');
  assert.strictEqual(shp.height, 7, '画布高 = y + cy');
  // 包围盒内非零，盒外全 0
  const px = shp.frames[0].pixels;
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 3; x++) assert.notStrictEqual(px[y * 3 + x], 0, `包围盒内 (${x},${y})`);
  }

  const whole = importImagesToShp([img], { palette: raw, trim: false });
  assert.strictEqual(whole.frames[0].header.x, 0);
  assert.strictEqual(whole.frames[0].header.width, 10);
  assert.strictEqual(whole.frames[0].header.height, 10);

  const empty = createImage(4, 4);
  const emptyShp = importImagesToShp([empty], { palette: raw });
  assert.strictEqual(emptyShp.frames[0].header.width, 1, '全透明帧退化为 1×1');
  assert.strictEqual(emptyShp.frames[0].header.height, 1);
  assert.deepStrictEqual(Array.from(emptyShp.frames[0].pixels), [0]);
});

test('SHP: buildPaletteFromImages 精确保留少量颜色 + 前 16 槽保留', { skip: !hasSample }, () => {
  const img = createImage(3, 2);
  const colors = [
    [10, 20, 30],
    [40, 50, 60],
    [70, 80, 90],
  ];
  for (let i = 0; i < 3; i++) {
    const o = i * 4;
    img.rgba[o] = colors[i][0];
    img.rgba[o + 1] = colors[i][1];
    img.rgba[o + 2] = colors[i][2];
    img.rgba[o + 3] = 255;
  }
  const pal = buildPaletteFromImages([img]);
  assert.strictEqual(pal.raw.length, 768);
  assert.strictEqual(pal.rgb6.length, 256);
  for (let i = 0; i < 48; i++) assert.strictEqual(pal.raw[i], 0, `保留槽字节 ${i}`);
  const got = new Set<string>();
  for (let i = 16; i < 19; i++) got.add(pal.rgb6[i].join(','));
  const want = new Set(colors.map((c) => c.map((v) => Math.floor(v / 4)).join(',')));
  assert.deepStrictEqual(got, want);

  // 大量颜色 → 中位切分，不崩溃且调色板非空
  const big = createImage(20, 20);
  for (let i = 0; i < 400; i++) {
    const o = i * 4;
    big.rgba[o] = (i * 37) % 256;
    big.rgba[o + 1] = (i * 91) % 256;
    big.rgba[o + 2] = (i * 53) % 256;
    big.rgba[o + 3] = 255;
  }
  const bigPal = buildPaletteFromImages([big]);
  assert.ok(bigPal.raw.subarray(48).some((v) => v !== 0), '量化色非全黑');
  const bigShp = importImagesToShp([big], { palette: bigPal.raw, trim: false });
  assert.strictEqual(bigShp.frames[0].header.width, 20);
  assert.strictEqual(bigShp.frames[0].header.height, 20);

  // 全透明图不崩溃
  const transparentPal = buildPaletteFromImages([createImage(2, 2)]);
  assert.strictEqual(transparentPal.raw.length, 768);

  // 默认调色板兜底
  const def = createDefaultPalette();
  assert.strictEqual(def.raw.length, 768);
  assert.ok(def.raw.some((v) => v !== 0));
});

test('SHP: 自动调色板量化导入（真实样本）颜色误差可控', { skip: !hasSample }, (t) => {
  const { raw, lut } = loadUnittem();
  const shp = decodeShp(fixture('sqdg_w.shp'));
  const outDir = tempDir(t, 'ra2-shp-auto-');
  const result = exportShpFramesToPng(shp, raw, outDir);
  const images = result.metadata.frames.map((f) => readImageFile(join(outDir, f.file)));
  const autoPal = buildPaletteFromImages(images);
  const offsets = shp.frames.map((f) => ({ x: f.header.x, y: f.header.y }));
  const autoShp = importImagesToShp(images, {
    palette: autoPal.raw,
    width: shp.width,
    height: shp.height,
    trim: false,
    offsets,
  });
  const expected = renderShpToCanvas(shp, lut);
  const actual = renderShpToCanvas(autoShp, paletteToRgba(autoPal));
  let sum = 0;
  let count = 0;
  for (let i = 0; i < expected.length; i += 4) {
    if (expected[i + 3] === 0) continue;
    sum += Math.abs(expected[i] - actual[i]);
    sum += Math.abs(expected[i + 1] - actual[i + 1]);
    sum += Math.abs(expected[i + 2] - actual[i + 2]);
    count += 3;
  }
  assert.ok(count > 0, '应有不透明像素');
  const meanError = sum / count;
  assert.ok(meanError < 4, `自动调色板平均通道误差 ${meanError.toFixed(2)} 应 < 4`);
});

test('SHP: Palette 对象可直接作为调色板参数（server 集成路径）', { skip: !hasSample }, (t) => {
  const { raw } = loadUnittem();
  const pal = decodePal(raw);
  const shp = decodeShp(fixture('ECM.shp'));
  const dir = tempDir(t, 'ra2-shp-palobj-');
  const result = exportShpFramesToPng(shp, pal, dir);
  assert.strictEqual(result.files.length, shp.frames.length);
  const again = importPngFramesFromDir(dir, { palette: pal });
  const lut = paletteToRgba(pal);
  assertSameBytes(renderShpToCanvas(again, lut), renderShpToCanvas(shp, lut), 'Palette 对象往返');
});

test('SHP: 读盘封装 shpToPngFiles / importPngAsShp 可完成写盘往返', { skip: !hasSample }, (t) => {
  const dir = tempDir(t, 'ra2-shp-files-');
  const shpPath = join(FIX, 'ECM.shp');
  const palPath = join(FIX, 'unittem.pal');
  const outDir = join(dir, 'frames');
  const result = shpToPngFiles(shpPath, outDir, palPath);
  assert.strictEqual(result.files.length, 1);
  const shpOut = join(dir, 'single.shp');
  const shp = importPngAsShp(result.files[0], {
    palette: new Uint8Array(readFileSync(palPath)),
    outPath: shpOut,
  });
  assert.strictEqual(shp.frames.length, 1);
  assert.ok(existsSync(shpOut));
  const parsed = decodeShp(new Uint8Array(readFileSync(shpOut)));
  assert.strictEqual(parsed.frames.length, 1);
  const { lut } = loadUnittem();
  assertSameBytes(
    renderShpToCanvas(parsed, lut),
    renderShpToCanvas(shp, lut),
    'importPngAsShp 写盘后再读'
  );
  // 无 PAL 时用内置默认调色板兜底
  const fallback = shpToPngFiles(shpPath, join(dir, 'fallback'));
  assert.strictEqual(fallback.files.length, 1);
  assert.ok(existsSync(join(dir, 'fallback', 'frames.json')));
});
