/**
 * VXL 8 方向软件渲染器 + SHP 合成验收测试
 *
 * 使用真实游戏素材：
 *   - test/fixtures/xv-24.vxl（4 节 180×103×66，HVA 第 0 帧只有 anim00 可见）
 *   - test/fixtures/xv-24.hva（4 帧 × 4 节）
 *   - test/fixtures/unittem.pal（RA2 温带单位调色板）
 *
 * 产物写入 test/output/：
 *   - xv24_dir{0..7}_{S,SW,...}.png / .ppm / .txt（ASCII 缩略图）
 *   - xv24_8dir_montage.png / .ppm / .txt（4×2 蒙太奇，带方向标签）
 *   - xv24_8dir.shp（8 帧 RLE-Zero SHP，可直接再用 decodeShp 读回）
 *   - xv24_8dir_scale2.shp（scale=2 大图版）
 *   - xv24_vpl_8dir_montage.png（VPL 光照 8 方向）
 *   - xv24_vpl_sectors_montage.png（direction=2、sector 0..31 亮度对比）
 *   - xv24_render_report.txt / xv24_vpl_report.txt（耗时 / 像素统计 / 方向差异）
 *
 * 由于 src/formats/image.ts 尚未落地，这里用 node:zlib 自带一个最小 PNG 编码器，
 * 同时按任务要求输出 PPM P6 与 ASCII 预览。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { performance } from 'node:perf_hooks';

import { parseVxlFile, createEmptyVxlSection, type Vxl } from '../src/formats/vxl';
import { parseHvaFile, type Hva } from '../src/formats/hva';
import { parsePalFile, paletteToRgba } from '../src/formats/pal';
import { encodeShp, decodeShp } from '../src/formats/shp';
import { decodeVpl } from '../src/formats/vpl';
import {
  DIRECTION_NAMES,
  VPL_PALETTE_SIZE,
  VPL_REMAP_SIZE,
  VPL_SECTOR_COUNT,
  parseVplLighting,
  renderAllDirections,
  renderVxl,
  renderVxlDirections,
  renderVxlVplSectors,
  renderVxlView,
  type RgbaDirectionFrame,
  type RgbaImage,
} from '../src/engine/render';
import { imagesToShp, renderVxlToShp, rgbaToIndexed } from '../src/engine/sprite';

// ---------------------------------------------------------------------------
// fixture / 输出目录
// ---------------------------------------------------------------------------

const FIX = join(__dirname, 'fixtures');
const OUT = join(__dirname, '../../test/output');
const REPO = join(__dirname, '../..');
const TEST_SCALE = 2;

/**
 * 样本来源优先级：
 *   1. test/fixtures/ 里已存在的（仓库自带的最小样本）
 *   2. 环境变量 RA2_SAMPLES 指向的目录（开发者本机自备的大样本，如 xv-24.vxl）
 *   3. 都没有 → 相关测试自动跳过
 *
 * 说明：大体积样本（3MB+）不随仓库分发，因为版权属于游戏厂商。
 */
const EXTERNAL = process.env.RA2_SAMPLES || '';
// 样本随仓库提供（test/fixtures/）；需要额外大样本时设环境变量 RA2_SAMPLES
const SAMPLES: Record<string, string> = {};

/** 尝试从外部目录捞一个大样本进来（可选） */
function tryFetchExternal(name: string): boolean {
  if (!EXTERNAL) return false;
  const src = join(EXTERNAL, name);
  if (!existsSync(src)) return false;
  mkdirSync(FIX, { recursive: true });
  copyFileSync(src, join(FIX, name));
  return true;
}

function ensureFixture(name: string): string | null {
  mkdirSync(FIX, { recursive: true });
  const dst = join(FIX, name);
  if (existsSync(dst)) return dst;
  const src = SAMPLES[name];
  if (src && existsSync(src)) {
    copyFileSync(src, dst);
    return dst;
  }
  // 最后尝试从 RA2_SAMPLES 目录捞
  if (tryFetchExternal(name)) return dst;
  return null;
}

/** 缺少大样本时，测试直接 skip（而不是失败） */
function needFixture(name: string): boolean {
  return ensureFixture(name) !== null;
}

/** 大样本是否可用（不可用时相关测试自动跳过） */
const hasVxl = ensureFixture('xv-24.vxl') !== null;

interface FixtureData {
  vxl: Vxl;
  hva: Hva;
  paletteLut: Uint8Array;
  paletteRaw: Uint8Array;
}

let fixture: FixtureData | null = null;
function getFixture(): FixtureData {
  if (fixture) return fixture;
  const vxlPath = ensureFixture('xv-24.vxl');
  const hvaPath = ensureFixture('xv-24.hva');
  const palPath = ensureFixture('unittem.pal');
  if (!vxlPath || !hvaPath || !palPath) throw new Error('缺少大样本 xv-24.vxl（可用 RA2_SAMPLES 环境变量提供）');
  const vxl = parseVxlFile(vxlPath);
  const hva = parseHvaFile(hvaPath);
  const pal = parsePalFile(palPath);
  fixture = {
    vxl,
    hva,
    paletteLut: paletteToRgba(pal),
    paletteRaw: pal.raw,
  };
  return fixture;
}

// ---------------------------------------------------------------------------
// 通用图像工具
// ---------------------------------------------------------------------------

function opaqueCount(img: RgbaImage, threshold = 128): number {
  let n = 0;
  for (let i = 3; i < img.rgba.length; i += 4) if (img.rgba[i] >= threshold) n++;
  return n;
}

function distinctColors(img: RgbaImage): number {
  const set = new Set<number>();
  for (let i = 0; i < img.width * img.height; i++) {
    const o = i * 4;
    if (img.rgba[o + 3] < 128) continue;
    set.add((img.rgba[o] << 16) | (img.rgba[o + 1] << 8) | img.rgba[o + 2]);
  }
  return set.size;
}

function luminanceStats(img: RgbaImage): { min: number; max: number; avg: number; black: number; white: number } {
  let min = 255;
  let max = 0;
  let sum = 0;
  let black = 0;
  let white = 0;
  let n = 0;
  for (let i = 0; i < img.width * img.height; i++) {
    const o = i * 4;
    if (img.rgba[o + 3] < 128) continue;
    const lum = 0.2126 * img.rgba[o] + 0.7152 * img.rgba[o + 1] + 0.0722 * img.rgba[o + 2];
    n++;
    sum += lum;
    if (lum < min) min = lum;
    if (lum > max) max = lum;
    if (lum < 8) black++;
    if (lum > 247) white++;
  }
  return { min, max, avg: n ? sum / n : 0, black, white };
}

function diffPixels(a: RgbaImage, b: RgbaImage): number {
  if (a.width !== b.width || a.height !== b.height) return a.width * a.height;
  let diff = 0;
  for (let i = 0; i < a.width * a.height; i++) {
    const o = i * 4;
    if (
      a.rgba[o] !== b.rgba[o] ||
      a.rgba[o + 1] !== b.rgba[o + 1] ||
      a.rgba[o + 2] !== b.rgba[o + 2] ||
      a.rgba[o + 3] !== b.rgba[o + 3]
    ) {
      diff++;
    }
  }
  return diff;
}

function composite(img: RgbaImage, bg: [number, number, number]): Buffer {
  const out = Buffer.alloc(img.width * img.height * 3);
  for (let i = 0; i < img.width * img.height; i++) {
    const o = i * 4;
    const q = i * 3;
    if (img.rgba[o + 3] >= 128) {
      out[q] = img.rgba[o];
      out[q + 1] = img.rgba[o + 1];
      out[q + 2] = img.rgba[o + 2];
    } else {
      out[q] = bg[0];
      out[q + 1] = bg[1];
      out[q + 2] = bg[2];
    }
  }
  return out;
}

function writePpm(path: string, img: RgbaImage, bg: [number, number, number] = [18, 22, 30]): void {
  const header = Buffer.from(`P6\n${img.width} ${img.height}\n255\n`, 'ascii');
  writeFileSync(path, Buffer.concat([header, composite(img, bg)]));
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

/** 最小 PNG 编码器（RGBA8，无滤波），仅测试自用 */
function encodePng(img: RgbaImage): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.width, 0);
  ihdr.writeUInt32BE(img.height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = img.width * 4 + 1;
  const scan = Buffer.alloc(stride * img.height);
  for (let y = 0; y < img.height; y++) {
    scan[y * stride] = 0;
    Buffer.from(img.rgba.buffer, img.rgba.byteOffset + y * img.width * 4, img.width * 4).copy(
      scan,
      y * stride + 1
    );
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(scan, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function writePng(path: string, img: RgbaImage): void {
  writeFileSync(path, encodePng(img));
}

/** ASCII 缩略预览：透明为空格，亮度映射到 .:-=+*#%@ */
function asciiPreview(img: RgbaImage, maxW = 100, maxH = 46): string {
  const ramp = ' .:-=+*#%@';
  const stepX = Math.max(1, Math.ceil(img.width / maxW));
  const stepY = Math.max(1, Math.ceil(img.height / maxH));
  const lines: string[] = [];
  for (let y0 = 0; y0 < img.height; y0 += stepY) {
    let line = '';
    for (let x0 = 0; x0 < img.width; x0 += stepX) {
      let sum = 0;
      let n = 0;
      for (let y = y0; y < Math.min(y0 + stepY, img.height); y++) {
        for (let x = x0; x < Math.min(x0 + stepX, img.width); x++) {
          const o = (y * img.width + x) * 4;
          if (img.rgba[o + 3] < 128) continue;
          sum += 0.2126 * img.rgba[o] + 0.7152 * img.rgba[o + 1] + 0.0722 * img.rgba[o + 2];
          n++;
        }
      }
      if (n === 0) {
        line += ' ';
      } else {
        const lum = sum / n;
        const idx = Math.min(ramp.length - 1, Math.max(1, Math.round((lum / 128) * (ramp.length - 1))));
        line += ramp[idx];
      }
    }
    lines.push(line.replace(/\s+$/g, ''));
  }
  // 去掉顶部/底部空行
  while (lines.length && !lines[0]) lines.shift();
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// 蒙太奇 + 文字标签
// ---------------------------------------------------------------------------

const GLYPHS: Record<string, string[]> = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
};

function drawText(
  img: RgbaImage,
  x: number,
  y: number,
  text: string,
  scale: number,
  color: [number, number, number] = [235, 235, 235]
): void {
  let cx = x;
  for (const ch of text) {
    const glyph = GLYPHS[ch] ?? GLYPHS[' '];
    for (let gy = 0; gy < 7; gy++) {
      for (let gx = 0; gx < 5; gx++) {
        if (glyph[gy][gx] !== '1') continue;
        for (let sy = 0; sy < scale; sy++) {
          for (let sx = 0; sx < scale; sx++) {
            const px = cx + gx * scale + sx;
            const py = y + gy * scale + sy;
            if (px < 0 || py < 0 || px >= img.width || py >= img.height) continue;
            const o = (py * img.width + px) * 4;
            img.rgba[o] = color[0];
            img.rgba[o + 1] = color[1];
            img.rgba[o + 2] = color[2];
            img.rgba[o + 3] = 255;
          }
        }
      }
    }
    cx += 6 * scale;
  }
}

function makeMontage(
  items: Array<{ image: RgbaImage; label?: string }>,
  cols = 4,
  gap = 4,
  labelHeight = 18
): RgbaImage {
  const first = items[0].image;
  const cellW = first.width;
  const cellH = first.height + labelHeight;
  const rows = Math.ceil(items.length / cols);
  const width = gap + cols * (cellW + gap);
  const height = gap + rows * (cellH + gap);
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = 20;
    rgba[i * 4 + 1] = 24;
    rgba[i * 4 + 2] = 30;
    rgba[i * 4 + 3] = 255;
  }
  const out: RgbaImage = { width, height, rgba };
  items.forEach(({ image: frame, label }, i) => {
    const ox = gap + (i % cols) * (cellW + gap);
    const oy = gap + Math.floor(i / cols) * (cellH + gap);
    for (let y = 0; y < frame.height; y++) {
      for (let x = 0; x < frame.width; x++) {
        const s = (y * frame.width + x) * 4;
        if (frame.rgba[s + 3] < 128) continue;
        const t = ((oy + y) * width + (ox + x)) * 4;
        rgba[t] = frame.rgba[s];
        rgba[t + 1] = frame.rgba[s + 1];
        rgba[t + 2] = frame.rgba[s + 2];
        rgba[t + 3] = 255;
      }
    }
    if (label) drawText(out, ox + 2, oy + frame.height + 4, label, 2);
  });
  return out;
}

// ---------------------------------------------------------------------------
// 主渲染（整个测试文件共享一次渲染结果）
// ---------------------------------------------------------------------------

interface RenderedFixture {
  frames: RgbaDirectionFrame[];
  times: number[];
}

let rendered: RenderedFixture | null = null;

function getRenderedFrames(): RenderedFixture {
  if (rendered) return rendered;
  const { vxl, hva, paletteLut } = getFixture();
  const frames: RgbaDirectionFrame[] = [];
  const times: number[] = [];
  for (let d = 0; d < 8; d++) {
    const t0 = performance.now();
    const img = renderVxlView(vxl, {
      direction: d,
      hva,
      hvaFrame: 0,
      palette: paletteLut,
      scale: TEST_SCALE,
    });
    times.push(performance.now() - t0);
    frames.push({ direction: d, name: DIRECTION_NAMES[d], ...img });
  }
  rendered = { frames, times };
  return rendered;
}

// ---------------------------------------------------------------------------
// 测试 1：8 方向渲染 + 输出文件 + 断言
// ---------------------------------------------------------------------------

test('render: xv-24 8 方向渲染（HVA 第 0 帧）可辨认且方向互不相同', { skip: !hasVxl }, () => {
  const { vxl, hva, paletteLut } = getFixture();
  const { frames, times } = getRenderedFrames();
  mkdirSync(OUT, { recursive: true });

  assert.strictEqual(frames.length, 8, '必须输出 8 个方向');
  assert.deepStrictEqual(
    frames.map((f) => f.name),
    [...DIRECTION_NAMES],
    '方向名必须是 S,SW,W,NW,N,NE,E,SE'
  );

  // 尺寸统一（8 方向共用画布）
  const width = frames[0].width;
  const height = frames[0].height;
  assert.ok(width > 100 && height > 100, `画布过小: ${width}x${height}`);
  for (const f of frames) {
    assert.strictEqual(f.width, width, `${f.name} 画布宽度不一致`);
    assert.strictEqual(f.height, height, `${f.name} 画布高度不一致`);
  }

  // 逐方向统计 + 输出 PNG / PPM / ASCII
  const reportLines: string[] = [];
  const stats: Array<{ name: string; opaque: number; colors: number; lum: ReturnType<typeof luminanceStats> }> = [];
  for (const f of frames) {
    const opaque = opaqueCount(f);
    const colors = distinctColors(f);
    const lum = luminanceStats(f);
    stats.push({ name: f.name, opaque, colors, lum });

    // 非透明像素数量合理
    assert.ok(opaque > 1000, `${f.name} 非透明像素过少: ${opaque}`);
    // 必须有足够多的颜色（不是纯色/全黑/全白）
    assert.ok(colors > 16, `${f.name} 颜色过少: ${colors}`);
    // 亮度分布：不能全黑、不能全白
    assert.ok(lum.avg > 12 && lum.avg < 240, `${f.name} 平均亮度过暗/过亮: ${lum.avg.toFixed(1)}`);
    assert.ok(lum.max > 60, `${f.name} 最大亮度不足: ${lum.max.toFixed(1)}`);
    assert.ok(lum.min < 220, `${f.name} 最小亮度过高（疑似全白）: ${lum.min.toFixed(1)}`);
    assert.ok(lum.black < opaque * 0.5, `${f.name} 黑色像素过多: ${lum.black}/${opaque}`);
    assert.ok(lum.white < opaque * 0.1, `${f.name} 白色像素过多: ${lum.white}/${opaque}`);

    const base = join(OUT, `xv24_dir${f.direction}_${f.name}`);
    writePng(`${base}.png`, f);
    writePpm(`${base}.ppm`, f);
    writeFileSync(`${base}.txt`, asciiPreview(f), 'utf8');
    reportLines.push(
      `${f.direction} ${f.name}: ${width}x${height}, opaque=${opaque}, colors=${colors}, ` +
        `lum=${lum.min.toFixed(1)}/${lum.avg.toFixed(1)}/${lum.max.toFixed(1)}, ` +
        `black=${lum.black}, white=${lum.white}, time=${times[f.direction].toFixed(1)}ms`
    );

    // 每方向耗时（目标 < 2 秒）
    assert.ok(times[f.direction] < 2000, `${f.name} 渲染过慢: ${times[f.direction].toFixed(1)}ms`);
  }

  // 方向之间必须有差异（任意两方向不同）
  for (let i = 0; i < 8; i++) {
    for (let j = i + 1; j < 8; j++) {
      const diff = diffPixels(frames[i], frames[j]);
      assert.ok(
        diff > 500,
        `方向 ${DIRECTION_NAMES[i]} 与 ${DIRECTION_NAMES[j]} 差异过小: ${diff} 像素`
      );
    }
  }

  // 蒙太奇（方便肉眼验收）
  const montage = makeMontage(
    frames.map((f) => ({ image: f, label: `${f.direction} ${f.name}` }))
  );
  writePng(join(OUT, 'xv24_8dir_montage.png'), montage);
  writePpm(join(OUT, 'xv24_8dir_montage.ppm'), montage);
  writeFileSync(join(OUT, 'xv24_8dir_montage.txt'), asciiPreview(montage, 160, 50), 'utf8');

  // 透明区域必须是干净的 alpha=0（RGB 不残留）
  let transparent = 0;
  for (const f of frames) {
    for (let i = 0; i < f.width * f.height; i++) {
      const o = i * 4;
      if (f.rgba[o + 3] === 0) {
        transparent++;
        assert.ok(f.rgba[o] === 0 && f.rgba[o + 1] === 0 && f.rgba[o + 2] === 0, '透明像素 RGB 必须为 0');
      }
    }
  }
  assert.ok(transparent > 1000, `透明背景像素过少: ${transparent}`);

  // 确定性：同参数重复渲染必须逐字节一致
  const again = renderVxlView(vxl, {
    direction: 3,
    hva,
    hvaFrame: 0,
    palette: paletteLut,
    scale: TEST_SCALE,
  });
  assert.strictEqual(Buffer.compare(Buffer.from(again.rgba), Buffer.from(frames[3].rgba)), 0, '渲染结果不确定');

  // 768 字节 PAL 原始数据与 1024 字节 RGBA LUT 结果一致
  const fromRaw = renderVxlView(vxl, {
    direction: 0,
    hva,
    hvaFrame: 0,
    palette: getFixture().paletteRaw,
    scale: TEST_SCALE,
  });
  assert.strictEqual(
    Buffer.compare(Buffer.from(fromRaw.rgba), Buffer.from(frames[0].rgba)),
    0,
    '768B PAL 与 1024B RGBA LUT 渲染结果不一致'
  );

  // HVA 第 1 帧（anim01 可见）与第 0 帧（anim00 可见）必须有差异
  const frame1 = renderVxlView(vxl, {
    direction: 0,
    hva,
    hvaFrame: 1,
    palette: paletteLut,
    scale: TEST_SCALE,
  });
  const hvaDiff = diffPixels(frame1, frames[0]);
  assert.ok(hvaDiff > 100, `HVA 第 0/1 帧图像差异过小: ${hvaDiff}`);

  // 报告
  const totalMs = times.reduce((a, b) => a + b, 0);
  const report = [
    '=== xv-24 8 方向渲染报告 ===',
    `源: xv-24.vxl (4 sections, 180x103x66), HVA frame 0, palette unittem.pal`,
    `画布: ${width}x${height}, scale=${TEST_SCALE}`,
    `8 方向总耗时: ${totalMs.toFixed(1)}ms, 平均 ${(totalMs / 8).toFixed(1)}ms/方向`,
    ...reportLines,
    `HVA frame0 vs frame1 差异: ${hvaDiff} 像素`,
    `透明背景像素: ${transparent}`,
  ].join('\n');
  writeFileSync(join(OUT, 'xv24_render_report.txt'), report + '\n', 'utf8');

  // 控制台摘要（node --test 会显示）
  console.log('\n[xv24 8 方向渲染]');
  for (const line of reportLines) console.log('  ' + line);
  console.log(`  总计 ${totalMs.toFixed(1)}ms；输出 ${OUT}`);
});

// ---------------------------------------------------------------------------
// 测试 2：RGBA → 调色板索引 / SHP 打包 / 编解码往返
// ---------------------------------------------------------------------------

test('sprite: rgbaToIndexed + imagesToShp + encodeShp 往返', { skip: !hasVxl }, () => {
  const { vxl, hva, paletteLut } = getFixture();
  const { frames } = getRenderedFrames();
  mkdirSync(OUT, { recursive: true });

  // --- RGBA → 索引 ---
  const indexed = rgbaToIndexed(frames[0], paletteLut);
  assert.strictEqual(indexed.length, frames[0].width * frames[0].height);
  let opaque = 0;
  let mapped = 0;
  for (let i = 0; i < indexed.length; i++) {
    const a = frames[0].rgba[i * 4 + 3];
    if (a >= 128) {
      opaque++;
      if (indexed[i] !== 0) mapped++;
      assert.ok(indexed[i] !== 0, '不透明像素不能映射到透明索引 0');
    } else {
      assert.strictEqual(indexed[i], 0, '透明像素必须映射到索引 0');
    }
  }
  assert.strictEqual(mapped, opaque, '存在未映射到调色板的不透明像素');
  assert.ok(opaque > 1000);

  // --- 8 帧 → Shp ---
  const shp = imagesToShp(frames, paletteLut, { compression: 3 });
  assert.strictEqual(shp.frames.length, 8);
  assert.ok(shp.width >= frames[0].width && shp.height >= frames[0].height);
  assert.ok(shp.width > 0 && shp.height > 0);
  for (const [i, frame] of shp.frames.entries()) {
    const h = frame.header;
    assert.ok(h.width > 0 && h.height > 0, `帧 ${i} 尺寸为 0`);
    assert.ok(h.x + h.width <= shp.width, `帧 ${i} x 越界`);
    assert.ok(h.y + h.height <= shp.height, `帧 ${i} y 越界`);
    assert.strictEqual(frame.pixels.length, h.width * h.height);
    assert.ok(frame.pixels.some((v) => v !== 0), `帧 ${i} 全透明`);
  }

  // --- 编码 / 解码往返 ---
  const encoded = encodeShp(shp, { compression: 3 });
  assert.ok(encoded.length > 1000);
  const roundtrip = decodeShp(encoded);
  assert.strictEqual(roundtrip.width, shp.width);
  assert.strictEqual(roundtrip.height, shp.height);
  assert.strictEqual(roundtrip.frames.length, shp.frames.length);
  for (let i = 0; i < shp.frames.length; i++) {
    const a = shp.frames[i].header;
    const b = roundtrip.frames[i].header;
    assert.strictEqual(b.x, a.x);
    assert.strictEqual(b.y, a.y);
    assert.strictEqual(b.width, a.width);
    assert.strictEqual(b.height, a.height);
    assert.strictEqual(
      Buffer.compare(Buffer.from(roundtrip.frames[i].pixels), Buffer.from(shp.frames[i].pixels)),
      0,
      `SHP 帧 ${i} 编解码不一致`
    );
  }
  // scale=2 版本（大图，便于检查细节）；scale=1 版本在下面作为主交付
  writeFileSync(join(OUT, 'xv24_8dir_scale2.shp'), encoded);

  // --- 一站式 renderVxlToShp ---
  const direct = renderVxlToShp(vxl, hva, paletteLut, {
    hvaFrame: 0,
    scale: 1,
    compression: 3,
  });
  assert.strictEqual(direct.frames.length, 8);
  const directEncoded = encodeShp(direct, { compression: 3 });
  const directDecoded = decodeShp(directEncoded);
  assert.strictEqual(directDecoded.frames.length, 8);
  assert.ok(directEncoded.length > 1000);
  for (const f of direct.frames) {
    assert.ok(f.header.width > 10 && f.header.height > 10);
    assert.ok(f.pixels.some((v) => v !== 0));
  }
  // 主交付：scale=1 的 8 帧 SHP（199×140 量级，接近 RA2 单位 SHP 尺寸）
  writeFileSync(join(OUT, 'xv24_8dir.shp'), directEncoded);

  // --- 任务约定签名 renderAllDirections / renderVxl(hvaFrame: number[][]) ---
  const all = renderAllDirections(vxl, hva, 0, paletteLut, { scale: 1 });
  assert.strictEqual(all.length, 8);
  for (const img of all) {
    assert.ok(opaqueCount(img) > 1000);
  }
  const explicitMatrices = renderVxl(vxl, hva, {
    direction: 0,
    palette: paletteLut,
    hvaFrame: hva.frames[0].matrices,
    scale: 1,
  });
  assert.ok(opaqueCount(explicitMatrices) > 1000);
  // 与 renderVxlView 同参数结果一致
  const viaView = renderVxlView(vxl, {
    direction: 0,
    palette: paletteLut,
    hva,
    hvaFrame: 0,
    scale: 1,
  });
  assert.strictEqual(
    Buffer.compare(Buffer.from(explicitMatrices.rgba), Buffer.from(viaView.rgba)),
    0,
    'renderVxl 与 renderVxlView 结果不一致'
  );

  console.log(
    `\n[sprite] SHP ${shp.width}x${shp.height}, ${shp.frames.length} 帧, ${encoded.length} 字节; ` +
      `一站式 renderVxlToShp ${direct.width}x${direct.height}, ${directEncoded.length} 字节`
  );
});

// ---------------------------------------------------------------------------
// 测试 3：VPL 光照表（32 sector）+ VPL 8 方向
// ---------------------------------------------------------------------------

test('vpl: VPL 光照表渲染（sector 亮度单调 + 32 档预览）', { skip: !hasVxl }, () => {
  const { vxl, hva, paletteLut } = getFixture();
  const vplPath = join(REPO, 'VXL/vpl editor/voxels.vpl');
  const vplRaw = readFileSync(vplPath);
  assert.strictEqual(vplRaw.length, 8976, 'VPL 样本应为 16+768+8192 = 8976 字节');

  const parsed = parseVplLighting(vplRaw);
  assert.strictEqual(parsed.palette.length, VPL_PALETTE_SIZE);
  assert.strictEqual(parsed.remap.length, VPL_REMAP_SIZE);
  assert.strictEqual(VPL_SECTOR_COUNT, 32);

  const shadeAt = (sector: number): RgbaImage => {
    return renderVxlView(vxl, {
      direction: 2,
      hva,
      hvaFrame: 0,
      palette: paletteLut,
      vpl: vplRaw,
      vplSector: sector,
      scale: 1,
    });
  };

  const stats0 = luminanceStats(shadeAt(0));
  const stats8 = luminanceStats(shadeAt(8));
  const stats16 = luminanceStats(shadeAt(16));
  const stats31 = luminanceStats(shadeAt(31));
  assert.ok(
    stats0.avg < stats8.avg && stats8.avg < stats16.avg && stats16.avg < stats31.avg,
    `VPL sector 亮度应单调递增: ${stats0.avg.toFixed(1)} / ${stats8.avg.toFixed(1)} / ${stats16.avg.toFixed(1)} / ${stats31.avg.toFixed(1)}`
  );
  assert.ok(stats0.avg < 80, `sector 0 应明显偏暗: ${stats0.avg.toFixed(1)}`);
  assert.ok(stats31.avg > 150, `sector 31 应明显偏亮: ${stats31.avg.toFixed(1)}`);

  // 输出颜色必须全部来自 VPL 自带调色板
  const img = shadeAt(8);
  assert.ok(opaqueCount(img) > 1000);
  const paletteSet = new Set<number>();
  for (let i = 0; i < 256; i++) {
    paletteSet.add(
      (parsed.palette[i * 3] << 16) | (parsed.palette[i * 3 + 1] << 8) | parsed.palette[i * 3 + 2]
    );
  }
  for (let i = 0; i < img.width * img.height; i++) {
    const o = i * 4;
    if (img.rgba[o + 3] < 128) continue;
    const key = (img.rgba[o] << 16) | (img.rgba[o + 1] << 8) | img.rgba[o + 2];
    assert.ok(paletteSet.has(key), `VPL 渲染出现 VPL 调色板之外的颜色: #${key.toString(16)}`);
  }

  // 兼容 src/formats/vpl.ts 的 decodeVpl 对象输入（palette + remap）
  const decoded = decodeVpl(vplRaw);
  const imgFromObject = renderVxlView(vxl, {
    direction: 2,
    hva,
    hvaFrame: 0,
    palette: paletteLut,
    vpl: decoded,
    vplSector: 8,
    scale: 1,
  });
  assert.strictEqual(
    Buffer.compare(Buffer.from(imgFromObject.rgba), Buffer.from(img.rgba)),
    0,
    'decodeVpl 对象输入与原始字节输入结果不一致'
  );

  // 32 档光照预览（一次渲染 32 帧）
  const sectors = renderVxlVplSectors(vxl, {
    hva,
    hvaFrame: 0,
    palette: paletteLut,
    vpl: vplRaw,
    direction: 2,
    scale: 1,
  });
  assert.strictEqual(sectors.length, 32);
  for (const frame of sectors) {
    assert.ok(frame.width > 50 && frame.height > 30);
    assert.ok(opaqueCount(frame) > 1000);
  }
  const sectorMontage = makeMontage(
    sectors.map((f) => ({ image: f, label: String(f.sector) })),
    8
  );
  writePng(join(OUT, 'xv24_vpl_sectors_montage.png'), sectorMontage);

  // VPL 8 方向
  const vplFrames = renderVxlDirections(vxl, {
    hva,
    hvaFrame: 0,
    palette: paletteLut,
    vpl: vplRaw,
    scale: 2,
  });
  assert.strictEqual(vplFrames.length, 8);
  for (const f of vplFrames) {
    assert.ok(opaqueCount(f) > 1000);
    assert.ok(distinctColors(f) > 8);
  }
  writePng(
    join(OUT, 'xv24_vpl_8dir_montage.png'),
    makeMontage(vplFrames.map((f) => ({ image: f, label: `${f.direction} ${f.name}` })))
  );

  const report = [
    '=== xv-24 VPL 光照预览 ===',
    `VPL: ${vplPath}`,
    `16B header + 768B palette + 32×256B remap`,
    `sector 平均亮度: 0=${stats0.avg.toFixed(1)}, 8=${stats8.avg.toFixed(1)}, 16=${stats16.avg.toFixed(1)}, 31=${stats31.avg.toFixed(1)}`,
    `VPL 8 方向: ${vplFrames[0].width}x${vplFrames[0].height}, 输出 test/output/xv24_vpl_8dir_montage.png`,
    `32 sector 预览: 输出 test/output/xv24_vpl_sectors_montage.png`,
  ].join('\n');
  writeFileSync(join(OUT, 'xv24_vpl_report.txt'), report + '\n', 'utf8');
  console.log(
    `\n[VPL] sector 亮度 0/8/16/31 = ${stats0.avg.toFixed(1)}/${stats8.avg.toFixed(1)}/${stats16.avg.toFixed(1)}/${stats31.avg.toFixed(1)}；` +
      `32 档 + 8 方向预览已写入 test/output`
  );
});

// ---------------------------------------------------------------------------
// 测试 4：合成 +X 标记，验证 8 方向顺序（0=S,1=SW,...,7=SE）
// ---------------------------------------------------------------------------

test('render: 方向映射正确（合成 +X 标记的屏幕象限）', () => {
  const section = createEmptyVxlSection('Body', 12, 12, 12);
  section.tailer.minBounds = [-6, -6, 0];
  section.tailer.maxBounds = [6, 6, 12];
  section.tailer.det = 1;
  const grid = section.grid;
  const setVoxel = (x: number, y: number, z: number, color: number): void => {
    const o = (z * grid.ySize + y) * grid.xSize + x;
    grid.used[o] = 1;
    grid.colours[o] = color;
    grid.normals[o] = 232; // 朝上
  };
  // 中央 3×3×3 主体（颜色 100）
  for (let z = 5; z <= 7; z++) {
    for (let y = 5; y <= 7; y++) {
      for (let x = 5; x <= 7; x++) setVoxel(x, y, z, 100);
    }
  }
  // 沿 +X 的悬臂（颜色 200），中心在 x=9，相对主体中心 x=6 偏移 +3 体素
  for (let x = 8; x <= 10; x++) setVoxel(x, 6, 6, 200);

  const vxl: Vxl = {
    sections: [section],
    startPaletteRemap: 16,
    endPaletteRemap: 31,
    paletteData: new Uint8Array(768),
    tailerVariant: 'compact',
  };
  const palette = new Uint8Array(1024);
  for (let i = 0; i < 256; i++) {
    palette[i * 4] = i;
    palette[i * 4 + 1] = i;
    palette[i * 4 + 2] = i;
    palette[i * 4 + 3] = i === 0 ? 0 : 255;
  }
  const frames = renderVxlDirections(vxl, { palette, scale: 4, shade: false, padding: 4 });
  assert.strictEqual(frames.length, 8);

  const expected: Array<{ name: string; dx: number; dy: number }> = [
    { name: 'S', dx: 0, dy: 1 },
    { name: 'SW', dx: -1, dy: 1 },
    { name: 'W', dx: -1, dy: 0 },
    { name: 'NW', dx: -1, dy: -1 },
    { name: 'N', dx: 0, dy: -1 },
    { name: 'NE', dx: 1, dy: -1 },
    { name: 'E', dx: 1, dy: 0 },
    { name: 'SE', dx: 1, dy: 1 },
  ];
  const logRows: string[] = [];

  for (const frame of frames) {
    const centroid = (want: number): { x: number; y: number; n: number } => {
      let sx = 0;
      let sy = 0;
      let n = 0;
      for (let y = 0; y < frame.height; y++) {
        for (let x = 0; x < frame.width; x++) {
          const o = (y * frame.width + x) * 4;
          if (frame.rgba[o + 3] < 128) continue;
          if (frame.rgba[o] !== want || frame.rgba[o + 1] !== want || frame.rgba[o + 2] !== want) continue;
          sx += x;
          sy += y;
          n++;
        }
      }
      return { x: n ? sx / n : 0, y: n ? sy / n : 0, n };
    };
    const body = centroid(100);
    const arm = centroid(200);
    assert.ok(body.n > 50, `${frame.name} 主体像素过少: ${body.n}`);
    assert.ok(arm.n > 5, `${frame.name} 标记像素过少: ${arm.n}`);
    const dx = arm.x - body.x;
    const dy = arm.y - body.y;
    logRows.push(`${frame.name}: dx=${dx.toFixed(1)}, dy=${dy.toFixed(1)}`);
    const exp = expected[frame.direction];
    // 期望方向上的分量必须足够大；垂直分量（期望 0 时）应接近 0
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);
    if (exp.dx === 0) {
      assert.ok(absX <= 4, `${frame.name} 标记水平偏移应接近 0，实际 dx=${dx.toFixed(1)}`);
      assert.ok(dy * exp.dy > 0 && absY > 2, `${frame.name} 标记垂直方向错误: dy=${dy.toFixed(1)}`);
    } else if (exp.dy === 0) {
      assert.ok(absY <= 4, `${frame.name} 标记垂直偏移应接近 0，实际 dy=${dy.toFixed(1)}`);
      assert.ok(dx * exp.dx > 0 && absX > 2, `${frame.name} 标记水平方向错误: dx=${dx.toFixed(1)}`);
    } else {
      assert.ok(dx * exp.dx > 0 && absX > 1.5, `${frame.name} 标记水平方向错误: dx=${dx.toFixed(1)}`);
      assert.ok(dy * exp.dy > 0 && absY > 1.5, `${frame.name} 标记垂直方向错误: dy=${dy.toFixed(1)}`);
    }
  }
  console.log('\n[方向映射] +X 标记相对主体的屏幕偏移: ' + logRows.join(' | '));
});

// ---------------------------------------------------------------------------
// 测试 5：炮塔模型（xv-24tur.vxl，单节 + 单位 HVA）冒烟
// ---------------------------------------------------------------------------
test('render: xv-24tur 单节模型冒烟（HVA 单位矩阵）', { skip: !hasVxl }, () => {
  mkdirSync(OUT, { recursive: true });
  const vxl = parseVxlFile(ensureFixture('xv-24tur.vxl')!);
  const hva = parseHvaFile(ensureFixture('xv-24tur.hva')!);
  const { paletteLut } = getFixture();
  const img = renderVxlView(vxl, {
    direction: 0,
    hva,
    hvaFrame: 0,
    palette: paletteLut,
    scale: 1,
  });
  const n = opaqueCount(img);
  const colors = distinctColors(img);
  assert.ok(n > 1000, `炮塔非透明像素过少: ${n}`);
  assert.ok(colors > 16, `炮塔颜色过少: ${colors}`);
  assert.ok(img.width > 50 && img.height > 30, `炮塔画布异常: ${img.width}x${img.height}`);
  writePng(join(OUT, 'xv24tur_dir0_S.png'), img);
  console.log(`\n[xv24tur] ${img.width}x${img.height}, opaque=${n}, colors=${colors}`);
});

// 测试 6：输出目录兜底创建
test('render: 输出目录已创建', () => {
  mkdirSync(OUT, { recursive: true });
  assert.ok(existsSync(OUT));
});
