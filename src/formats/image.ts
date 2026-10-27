/**
 * 图像编解码：PNG / BMP / TGA / PCX
 *
 * 统一返回带 alpha 的 RGBA 图像（`{ width, height, rgba }`，rgba 长度 = width*height*4）。
 *
 * PNG：
 *   - 编码：8 位 RGBA（color type 6），zlib deflate + 自写 CRC32；默认按行自适应选择过滤器 0-4。
 *   - 解码：位深 1/2/4/8/16，颜色类型 0（灰度）/2（RGB）/3（调色板，支持 PLTE + tRNS）/
 *     4（灰度+alpha）/6（RGBA），过滤器 0-4（含 Paeth）。
 *   - 不支持 Adam7 隔行（抛清晰错误）。
 *
 * BMP：
 *   - 写 24/32 位 BI_RGB（bottom-up，32 位保留 alpha）。
 *   - 读 1/4/8 位调色板、16 位（BI_RGB 555 / BI_BITFIELDS）、24/32 位；支持 top-down（负高度）。
 *   - 不支持 RLE4/RLE8/JPEG/PNG 压缩 BMP（抛清晰错误）。
 *
 * TGA：
 *   - 写 24/32 位真彩，未压缩（type 2）或 RLE（type 10），top-down。
 *   - 读 type 1/2/3/9/10/11（调色板/真彩/灰度，未压缩与 RLE），支持 top-down / right-to-left。
 *
 * PCX：见 `pcx.ts`（8 位调色板 + 24 位真彩，RLE 压缩/解压）。
 *
 * 本模块单向依赖 `./pcx`（`pcx.ts` 只 `import type` 本模块的 RgbaImage），避免循环 require。
 */

import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { createPaletteMatcher, decodePcx, encodePcx, pcxPaletteToRgba } from './pcx';
import type { PaletteMatcher, PaletteMatcherOptions, PcxDecodeOptions, PcxEncodeOptions } from './pcx';

export type { PaletteMatcher, PaletteMatcherOptions, PcxDecodeOptions, PcxEncodeOptions };
export { createPaletteMatcher, decodePcx, encodePcx, pcxPaletteToRgba };

// ---------------------------------------------------------------------------
// 公共类型与基础工具
// ---------------------------------------------------------------------------

export interface RgbaImage {
  width: number;
  height: number;
  /** RGBA，长度 = width * height * 4 */
  rgba: Uint8Array;
}

export type ImageFormat = 'png' | 'bmp' | 'tga' | 'pcx';

export interface DecodeImageOptions {
  /** 显式指定格式（可传 'png' / '.png' / 'PNG'）；省略时按文件头探测 */
  format?: ImageFormat | string;
  /** PNG 解码时是否校验 chunk CRC，默认 true */
  verifyCrc?: boolean;
}

export interface PngEncodeOptions {
  /** 过滤器：'auto'（默认，逐行选最优）或 0..4 强制 */
  filter?: 'auto' | 0 | 1 | 2 | 3 | 4;
  /** zlib 压缩级别 0..9，默认 9 */
  level?: number;
}

export interface PngDecodeOptions {
  /** 是否校验 chunk CRC，默认 true */
  verifyCrc?: boolean;
}

export interface BmpEncodeOptions {
  /** 位深，默认 32（保留 alpha）；24 位会丢弃 alpha */
  bits?: 24 | 32;
}

export interface TgaEncodeOptions {
  /** 位深，默认 32 */
  bits?: 24 | 32;
  /** 是否 RLE 压缩，默认 false */
  rle?: boolean;
}

export type { PcxEncodeOptions as PcxOptions };

/** 把 768 字节 PAL raw（6 位）或 1024 字节 RGBA LUT 统一成 RGBA LUT（索引 0 透明） */
export function normalizePaletteRgba(palette: Uint8Array): Uint8Array {
  return pcxPaletteToRgba(palette);
}

export function createImage(
  width: number,
  height: number,
  fill?: [number, number, number, number] | number
): RgbaImage {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`图像尺寸非法: ${width}×${height}`);
  }
  const rgba = new Uint8Array(width * height * 4);
  if (typeof fill === 'number') {
    rgba.fill(fill & 0xff);
  } else if (fill) {
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = fill[0] & 0xff;
      rgba[i + 1] = fill[1] & 0xff;
      rgba[i + 2] = fill[2] & 0xff;
      rgba[i + 3] = fill[3] & 0xff;
    }
  }
  return { width, height, rgba };
}

export function assertImage(img: RgbaImage): void {
  if (!img || typeof img !== 'object') throw new Error('图像对象为空');
  if (!Number.isInteger(img.width) || !Number.isInteger(img.height) || img.width <= 0 || img.height <= 0) {
    throw new Error(`图像尺寸非法: ${img?.width}×${img?.height}`);
  }
  if (!(img.rgba instanceof Uint8Array) || img.rgba.length !== img.width * img.height * 4) {
    throw new Error(
      `RGBA 数据长度 ${img?.rgba?.length} 与尺寸 ${img?.width}×${img?.height} 不符（应为 ${img?.width * img?.height * 4}）`
    );
  }
}

/** 把 src 贴到 dst 的 (dx,dy)；默认跳过完全透明像素（alpha=0） */
export function blitImage(
  dst: RgbaImage,
  src: RgbaImage,
  dx: number,
  dy: number,
  options: { skipTransparent?: boolean } = {}
): void {
  const skipTransparent = options.skipTransparent !== false;
  for (let y = 0; y < src.height; y++) {
    const ty = dy + y;
    if (ty < 0 || ty >= dst.height) continue;
    for (let x = 0; x < src.width; x++) {
      const tx = dx + x;
      if (tx < 0 || tx >= dst.width) continue;
      const si = (y * src.width + x) * 4;
      const a = src.rgba[si + 3];
      if (skipTransparent && a === 0) continue;
      const di = (ty * dst.width + tx) * 4;
      dst.rgba[di] = src.rgba[si];
      dst.rgba[di + 1] = src.rgba[si + 1];
      dst.rgba[di + 2] = src.rgba[si + 2];
      dst.rgba[di + 3] = a;
    }
  }
}

/** 裁剪；越界区域视为透明黑 */
export function cropImage(img: RgbaImage, x: number, y: number, width: number, height: number): RgbaImage {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`裁剪尺寸非法: ${width}×${height}`);
  }
  const out = new Uint8Array(width * height * 4);
  for (let yy = 0; yy < height; yy++) {
    const sy = y + yy;
    if (sy < 0 || sy >= img.height) continue;
    for (let xx = 0; xx < width; xx++) {
      const sx = x + xx;
      if (sx < 0 || sx >= img.width) continue;
      const si = (sy * img.width + sx) * 4;
      const di = (yy * width + xx) * 4;
      out[di] = img.rgba[si];
      out[di + 1] = img.rgba[si + 1];
      out[di + 2] = img.rgba[si + 2];
      out[di + 3] = img.rgba[si + 3];
    }
  }
  return { width, height, rgba: out };
}

// ---------------------------------------------------------------------------
// CRC32（PNG 使用；标准多项式 0xEDB88320，初始/结尾取反）
// ---------------------------------------------------------------------------

let crcTable: Uint32Array | null = null;

function getCrcTable(): Uint32Array {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  crcTable = table;
  return table;
}

/** 标准 CRC32；seed 传上一次结果可增量计算 */
export function crc32(data: Uint8Array, seed = 0): number {
  const table = getCrcTable();
  let c = (seed ^ 0xffffffff) >>> 0;
  for (let i = 0; i < data.length; i++) {
    c = table[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// 字节读写工具
// ---------------------------------------------------------------------------

function readU16LE(buf: Uint8Array, o: number): number {
  return buf[o] | (buf[o + 1] << 8);
}

function writeU16LE(buf: Uint8Array, o: number, v: number): void {
  buf[o] = v & 0xff;
  buf[o + 1] = (v >> 8) & 0xff;
}

function readI32LE(buf: Uint8Array, o: number): number {
  return (buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16) | (buf[o + 3] << 24)) | 0;
}

function readU32LE(buf: Uint8Array, o: number): number {
  return (buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16) | (buf[o + 3] << 24)) >>> 0;
}

function writeU32LE(buf: Uint8Array, o: number, v: number): void {
  buf[o] = v & 0xff;
  buf[o + 1] = (v >>> 8) & 0xff;
  buf[o + 2] = (v >>> 16) & 0xff;
  buf[o + 3] = (v >>> 24) & 0xff;
}

function writeI32LE(buf: Uint8Array, o: number, v: number): void {
  writeU32LE(buf, o, v >>> 0);
}

function readU16BE(buf: Uint8Array, o: number): number {
  return (buf[o] << 8) | buf[o + 1];
}

function readU32BE(buf: Uint8Array, o: number): number {
  return ((buf[o] << 24) | (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3]) >>> 0;
}

function writeU32BE(buf: Uint8Array, o: number, v: number): void {
  buf[o] = (v >>> 24) & 0xff;
  buf[o + 1] = (v >>> 16) & 0xff;
  buf[o + 2] = (v >>> 8) & 0xff;
  buf[o + 3] = v & 0xff;
}

function readAscii(buf: Uint8Array, o: number, n: number): string {
  let s = '';
  for (let i = 0; i < n; i++) s += String.fromCharCode(buf[o + i]);
  return s;
}

function asciiBytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// PNG
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = asciiBytes(type);
  const out = new Uint8Array(12 + data.length);
  writeU32BE(out, 0, data.length);
  out.set(typeBytes, 4);
  out.set(data, 8);
  writeU32BE(out, 8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function pngFilterRow(
  row: Uint8Array,
  prev: Uint8Array,
  bpp: number,
  filter: number,
  out: Uint8Array
): number {
  let sum = 0;
  for (let i = 0; i < row.length; i++) {
    const left = i >= bpp ? row[i - bpp] : 0;
    const up = prev.length > 0 ? prev[i] : 0;
    const upLeft = i >= bpp && prev.length > 0 ? prev[i - bpp] : 0;
    let pred: number;
    switch (filter) {
      case 0:
        pred = 0;
        break;
      case 1:
        pred = left;
        break;
      case 2:
        pred = up;
        break;
      case 3:
        pred = (left + up) >> 1;
        break;
      case 4:
        pred = paethPredictor(left, up, upLeft);
        break;
      default:
        throw new Error(`非法 PNG 过滤器: ${filter}`);
    }
    const v = (row[i] - pred) & 0xff;
    out[i] = v;
    sum += v < 128 ? v : 256 - v;
  }
  return sum;
}

/** 编码为 8 位 RGBA PNG */
export function encodePng(img: RgbaImage, options: PngEncodeOptions = {}): Uint8Array {
  assertImage(img);
  const width = img.width;
  const height = img.height;
  const stride = width * 4;
  const level = options.level ?? 9;
  if (!Number.isInteger(level) || level < 0 || level > 9) throw new Error(`非法 zlib 级别: ${level}`);

  const raw = new Uint8Array((stride + 1) * height);
  const candidates = [
    new Uint8Array(stride),
    new Uint8Array(stride),
    new Uint8Array(stride),
    new Uint8Array(stride),
    new Uint8Array(stride),
  ];
  const sums = [0, 0, 0, 0, 0];
  const prev = new Uint8Array(stride);
  const forced = typeof options.filter === 'number' ? options.filter : null;
  if (forced !== null && (forced < 0 || forced > 4)) throw new Error(`非法 PNG 过滤器: ${forced}`);

  for (let y = 0; y < height; y++) {
    const row = img.rgba.subarray(y * stride, (y + 1) * stride);
    let chosen = 0;
    if (forced !== null) {
      chosen = forced;
      pngFilterRow(row, prev, 4, chosen, candidates[chosen]);
    } else {
      let bestSum = Number.POSITIVE_INFINITY;
      for (let f = 0; f < 5; f++) {
        sums[f] = pngFilterRow(row, prev, 4, f, candidates[f]);
        if (sums[f] < bestSum) {
          bestSum = sums[f];
          chosen = f;
        }
      }
    }
    raw[y * (stride + 1)] = chosen;
    raw.set(candidates[chosen], y * (stride + 1) + 1);
    prev.set(row);
  }

  const ihdr = new Uint8Array(13);
  writeU32BE(ihdr, 0, width);
  writeU32BE(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // no interlace

  const idat = deflateSync(raw, { level });
  return concatBytes([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', new Uint8Array(0)),
  ]);
}

/** `encodePng` 的便利签名（RGBA 裸数组） */
export function encodePngRgba(
  width: number,
  height: number,
  rgba: Uint8Array,
  options: PngEncodeOptions = {}
): Uint8Array {
  return encodePng({ width, height, rgba }, options);
}

function validPngBitDepth(colorType: number, bitDepth: number): boolean {
  switch (colorType) {
    case 0:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16;
    case 2:
      return bitDepth === 8 || bitDepth === 16;
    case 3:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8;
    case 4:
      return bitDepth === 8 || bitDepth === 16;
    case 6:
      return bitDepth === 8 || bitDepth === 16;
    default:
      return false;
  }
}

function unpackIndex(row: Uint8Array, x: number, bitDepth: number): number {
  if (bitDepth === 8) return row[x];
  const perByte = 8 / bitDepth;
  const byteIndex = Math.floor(x / perByte);
  const shift = 8 - bitDepth * ((x % perByte) + 1);
  return (row[byteIndex] >> shift) & ((1 << bitDepth) - 1);
}

/** 解码 PNG（支持 1/2/4/8/16 位、颜色类型 0/2/3/4/6、过滤器 0-4） */
export function decodePng(buf: Uint8Array, options: PngDecodeOptions = {}): RgbaImage {
  if (buf.length < PNG_SIGNATURE.length + 12 + 13 + 12) {
    throw new Error(`PNG 文件太小: ${buf.length} 字节`);
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (buf[i] !== PNG_SIGNATURE[i]) throw new Error('不是 PNG 文件（签名不匹配）');
  }
  const verifyCrc = options.verifyCrc !== false;

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  let sawIHDR = false;
  let sawIEND = false;
  let pos = PNG_SIGNATURE.length;

  while (pos + 8 <= buf.length) {
    const len = readU32BE(buf, pos);
    if (pos + 12 + len > buf.length) throw new Error(`PNG chunk 截断（偏移 ${pos}, 长度 ${len}）`);
    const type = readAscii(buf, pos + 4, 4);
    const dataStart = pos + 8;
    const data = buf.subarray(dataStart, dataStart + len);
    const expectedCrc = readU32BE(buf, dataStart + len);
    if (verifyCrc) {
      const actual = crc32(buf.subarray(pos + 4, dataStart + len));
      if (actual !== expectedCrc) {
        throw new Error(
          `PNG ${type} chunk CRC 错误: 期望 ${expectedCrc.toString(16)}, 实际 ${actual.toString(16)}`
        );
      }
    }
    if (type === 'IHDR') {
      if (len !== 13) throw new Error(`PNG IHDR 长度错误: ${len}`);
      width = readU32BE(data, 0);
      height = readU32BE(data, 4);
      bitDepth = data[8];
      colorType = data[9];
      if (data[10] !== 0) throw new Error(`不支持的 PNG 压缩方法: ${data[10]}`);
      if (data[11] !== 0) throw new Error(`不支持的 PNG 过滤方法: ${data[11]}`);
      interlace = data[12];
      if (width === 0 || height === 0) throw new Error(`PNG 尺寸非法: ${width}×${height}`);
      if (width > 0x7fffffff || height > 0x7fffffff) throw new Error(`PNG 尺寸过大: ${width}×${height}`);
      if (!validPngBitDepth(colorType, bitDepth)) {
        throw new Error(`非法 PNG 颜色类型/位深组合: colorType=${colorType}, bitDepth=${bitDepth}`);
      }
      sawIHDR = true;
    } else if (type === 'PLTE') {
      if (len % 3 !== 0 || len === 0 || len > 768) throw new Error(`PNG PLTE 长度非法: ${len}`);
      palette = data.slice();
    } else if (type === 'tRNS') {
      trns = data.slice();
    } else if (type === 'IDAT') {
      idatParts.push(data.slice());
    } else if (type === 'IEND') {
      sawIEND = true;
      break;
    } else if (type.length > 0 && type[0] >= 'A' && type[0] <= 'Z') {
      throw new Error(`不支持的 PNG 关键 chunk: ${type}`);
    }
    pos = dataStart + len + 4;
  }

  if (!sawIHDR) throw new Error('PNG 缺少 IHDR');
  if (!sawIEND) throw new Error('PNG 缺少 IEND');
  if (idatParts.length === 0) throw new Error('PNG 缺少 IDAT');
  if (interlace !== 0) throw new Error('暂不支持 Adam7 隔行 PNG');
  if (colorType === 3 && !palette) throw new Error('调色板 PNG 缺少 PLTE');

  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  const bitsPerPixel = channels * bitDepth;
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  const expected = (stride + 1) * height;

  let inflated: Uint8Array;
  try {
    inflated = inflateSync(concatBytes(idatParts));
  } catch (e) {
    throw new Error(`PNG IDAT zlib 解压失败: ${(e as Error).message}`);
  }
  if (inflated.length < expected) {
    throw new Error(`PNG 像素数据不足: ${inflated.length} < ${expected}`);
  }

  const pixels = new Uint8Array(stride * height);
  let ip = 0;
  for (let y = 0; y < height; y++) {
    const ft = inflated[ip++];
    if (ft > 4) throw new Error(`未知 PNG 过滤器类型 ${ft}（行 ${y}）`);
    const rowStart = y * stride;
    const prevStart = rowStart - stride;
    for (let x = 0; x < stride; x++) {
      const raw = inflated[ip++];
      const left = x >= bpp ? pixels[rowStart + x - bpp] : 0;
      const up = y > 0 ? pixels[prevStart + x] : 0;
      const upLeft = y > 0 && x >= bpp ? pixels[prevStart + x - bpp] : 0;
      let v: number;
      switch (ft) {
        case 0:
          v = raw;
          break;
        case 1:
          v = raw + left;
          break;
        case 2:
          v = raw + up;
          break;
        case 3:
          v = raw + ((left + up) >> 1);
          break;
        case 4:
          v = raw + paethPredictor(left, up, upLeft);
          break;
        default:
          v = raw;
      }
      pixels[rowStart + x] = v & 0xff;
    }
  }

  const out = new Uint8Array(width * height * 4);
  const maxVal = (1 << bitDepth) - 1;
  const scaleLowBit = (v: number): number => Math.round((v * 255) / maxVal);
  const trnsU16 = trns && trns.length >= 2 ? readU16BE(trns, 0) : -1;

  for (let y = 0; y < height; y++) {
    const row = pixels.subarray(y * stride, y * stride + stride);
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (colorType === 0) {
        const sample = bitDepth === 16 ? readU16BE(row, x * 2) : unpackIndex(row, x, bitDepth);
        const g = bitDepth === 16 ? sample >> 8 : bitDepth === 8 ? sample : scaleLowBit(sample);
        out[o] = g;
        out[o + 1] = g;
        out[o + 2] = g;
        let alpha = 255;
        if (trnsU16 >= 0) {
          const match = bitDepth === 16 ? sample === trnsU16 : sample === (bitDepth === 8 ? trnsU16 & 0xff : trnsU16);
          if (match) alpha = 0;
        }
        out[o + 3] = alpha;
      } else if (colorType === 2) {
        let r: number;
        let g: number;
        let b: number;
        let alpha = 255;
        if (bitDepth === 16) {
          const r16 = readU16BE(row, x * 6);
          const g16 = readU16BE(row, x * 6 + 2);
          const b16 = readU16BE(row, x * 6 + 4);
          r = r16 >> 8;
          g = g16 >> 8;
          b = b16 >> 8;
          if (trns && trns.length >= 6) {
            if (r16 === readU16BE(trns, 0) && g16 === readU16BE(trns, 2) && b16 === readU16BE(trns, 4)) alpha = 0;
          }
        } else {
          r = row[x * 3];
          g = row[x * 3 + 1];
          b = row[x * 3 + 2];
          if (trns && trns.length >= 6) {
            if (
              r === (readU16BE(trns, 0) & 0xff) &&
              g === (readU16BE(trns, 2) & 0xff) &&
              b === (readU16BE(trns, 4) & 0xff)
            ) {
              alpha = 0;
            }
          }
        }
        out[o] = r;
        out[o + 1] = g;
        out[o + 2] = b;
        out[o + 3] = alpha;
      } else if (colorType === 3) {
        const idx = unpackIndex(row, x, bitDepth);
        if (palette && idx * 3 + 2 < palette.length) {
          out[o] = palette[idx * 3];
          out[o + 1] = palette[idx * 3 + 1];
          out[o + 2] = palette[idx * 3 + 2];
        }
        out[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      } else if (colorType === 4) {
        let g: number;
        let alpha: number;
        if (bitDepth === 16) {
          g = row[x * 4];
          alpha = row[x * 4 + 2];
        } else {
          g = row[x * 2];
          alpha = row[x * 2 + 1];
        }
        out[o] = g;
        out[o + 1] = g;
        out[o + 2] = g;
        out[o + 3] = alpha;
      } else {
        if (bitDepth === 16) {
          out[o] = row[x * 8];
          out[o + 1] = row[x * 8 + 2];
          out[o + 2] = row[x * 8 + 4];
          out[o + 3] = row[x * 8 + 6];
        } else {
          out[o] = row[x * 4];
          out[o + 1] = row[x * 4 + 1];
          out[o + 2] = row[x * 4 + 2];
          out[o + 3] = row[x * 4 + 3];
        }
      }
    }
  }
  return { width, height, rgba: out };
}

// ---------------------------------------------------------------------------
// BMP
// ---------------------------------------------------------------------------

/** 编码 24/32 位 BMP（BI_RGB, bottom-up） */
export function encodeBmp(img: RgbaImage, options: BmpEncodeOptions = {}): Uint8Array {
  assertImage(img);
  const bits = options.bits ?? 32;
  if (bits !== 24 && bits !== 32) throw new Error(`仅支持 24/32 位 BMP，实际 ${bits}`);
  const width = img.width;
  const height = img.height;
  const rowSize = Math.ceil((width * bits) / 8 / 4) * 4;
  const dataSize = rowSize * height;
  const fileSize = 14 + 40 + dataSize;
  const out = new Uint8Array(fileSize);

  out[0] = 0x42; // 'B'
  out[1] = 0x4d; // 'M'
  writeU32LE(out, 2, fileSize);
  writeU32LE(out, 10, 54); // 数据偏移
  writeU32LE(out, 14, 40); // BITMAPINFOHEADER
  writeI32LE(out, 18, width);
  writeI32LE(out, 22, height);
  writeU16LE(out, 26, 1); // planes
  writeU16LE(out, 28, bits);
  writeU32LE(out, 30, 0); // BI_RGB
  writeU32LE(out, 34, dataSize);
  writeI32LE(out, 38, 2835); // 72 DPI
  writeI32LE(out, 42, 2835);
  writeU32LE(out, 46, 0); // clrUsed
  writeU32LE(out, 50, 0); // clrImportant

  const bytesPerPixel = bits / 8;
  for (let y = 0; y < height; y++) {
    const rowStart = 54 + (height - 1 - y) * rowSize;
    const srcBase = y * width * 4;
    for (let x = 0; x < width; x++) {
      const si = srcBase + x * 4;
      const di = rowStart + x * bytesPerPixel;
      out[di] = img.rgba[si + 2]; // B
      out[di + 1] = img.rgba[si + 1]; // G
      out[di + 2] = img.rgba[si]; // R
      if (bits === 32) out[di + 3] = img.rgba[si + 3]; // A（BI_RGB 下 Windows 忽略，但便于往返）
    }
  }
  return out;
}

function extractMask(value: number, mask: number): number {
  if (mask === 0) return 255;
  let m = mask >>> 0;
  let shift = 0;
  while (m !== 0 && (m & 1) === 0) {
    m >>>= 1;
    shift++;
  }
  let bits = 0;
  while ((m & 1) !== 0) {
    bits++;
    m >>>= 1;
  }
  if (bits === 0) return 0;
  const max = (1 << bits) - 1;
  const v = (value >>> shift) & max;
  return Math.round((v * 255) / max);
}

/**
 * 解码 BMP。
 * 支持 BI_RGB 的 1/4/8/16/24/32 位与 BI_BITFIELDS 的 16/32 位；top-down（负高度）。
 */
export function decodeBmp(buf: Uint8Array): RgbaImage {
  if (buf.length < 26) throw new Error(`BMP 文件太小: ${buf.length} 字节`);
  if (buf[0] !== 0x42 || buf[1] !== 0x4d) throw new Error('不是 BMP 文件（缺少 BM 签名）');
  const offBits = readU32LE(buf, 10);
  const headerSize = readU32LE(buf, 14);
  if (headerSize !== 12 && headerSize < 40) {
    throw new Error(`不支持的 BMP 信息头大小: ${headerSize}`);
  }
  let width: number;
  let height: number;
  let bitCount: number;
  let compression = 0;
  let clrUsed = 0;
  let paletteEntrySize = 4;
  let topDown = false;

  if (headerSize === 12) {
    width = readU16LE(buf, 18);
    height = readU16LE(buf, 20);
    bitCount = readU16LE(buf, 24);
    paletteEntrySize = 3;
  } else {
    width = readI32LE(buf, 18);
    height = readI32LE(buf, 22);
    bitCount = readU16LE(buf, 28);
    compression = readU32LE(buf, 30);
    clrUsed = readU32LE(buf, 46);
    if (height < 0) {
      topDown = true;
      height = -height;
    }
  }
  if (width <= 0 || height <= 0) throw new Error(`BMP 尺寸非法: ${width}×${height}`);
  if (![1, 4, 8, 16, 24, 32].includes(bitCount)) {
    throw new Error(`不支持的 BMP 位深: ${bitCount}`);
  }
  if (compression !== 0 && compression !== 3) {
    throw new Error(`不支持的 BMP 压缩方式: ${compression}（仅支持 BI_RGB / BI_BITFIELDS）`);
  }
  if (compression === 3 && bitCount !== 16 && bitCount !== 32) {
    throw new Error(`BI_BITFIELDS 仅支持 16/32 位，实际 ${bitCount}`);
  }

  // 调色板
  const lut = new Uint8Array(256 * 4);
  let anyAlpha = false;
  const paletteCount = bitCount <= 8 ? clrUsed || 1 << bitCount : 0;
  const paletteOffset = 14 + headerSize;
  const paletteEnd = Math.min(buf.length, offBits);
  for (let i = 0; i < Math.min(paletteCount, 256); i++) {
    const o = paletteOffset + i * paletteEntrySize;
    if (o + 2 >= paletteEnd) break;
    lut[i * 4] = buf[o + 2]; // R
    lut[i * 4 + 1] = buf[o + 1]; // G
    lut[i * 4 + 2] = buf[o]; // B
    const a = paletteEntrySize === 4 && o + 3 < paletteEnd ? buf[o + 3] : 255;
    lut[i * 4 + 3] = a;
    if (a !== 0) anyAlpha = true;
  }
  if (!anyAlpha) {
    for (let i = 0; i < 256; i++) lut[i * 4 + 3] = 255;
  }

  // BI_BITFIELDS 掩码
  let rMask = 0;
  let gMask = 0;
  let bMask = 0;
  let aMask = 0;
  if (compression === 3) {
    const masksOffset = headerSize >= 52 ? 14 + 40 : 14 + headerSize;
    if (masksOffset + 12 > buf.length) throw new Error('BMP BI_BITFIELDS 缺少掩码');
    rMask = readU32LE(buf, masksOffset);
    gMask = readU32LE(buf, masksOffset + 4);
    bMask = readU32LE(buf, masksOffset + 8);
    if (masksOffset + 16 <= buf.length) aMask = readU32LE(buf, masksOffset + 12);
  }

  const rowSize = Math.floor((bitCount * width + 31) / 32) * 4;
  const needed = offBits + rowSize * height;
  if (needed > buf.length) {
    throw new Error(`BMP 像素数据截断: 需要 ${needed} 字节，实际 ${buf.length} 字节`);
  }

  const out = new Uint8Array(width * height * 4);
  const bytesPerPixel = bitCount / 8;
  for (let y = 0; y < height; y++) {
    const srcRow = offBits + (topDown ? y : height - 1 - y) * rowSize;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (bitCount === 24) {
        const si = srcRow + x * 3;
        out[o] = buf[si + 2];
        out[o + 1] = buf[si + 1];
        out[o + 2] = buf[si];
        out[o + 3] = 255;
      } else if (bitCount === 32) {
        const si = srcRow + x * 4;
        if (compression === 3) {
          const v = readU32LE(buf, si);
          out[o] = extractMask(v, rMask);
          out[o + 1] = extractMask(v, gMask);
          out[o + 2] = extractMask(v, bMask);
          out[o + 3] = aMask !== 0 ? extractMask(v, aMask) : 255;
        } else {
          out[o] = buf[si + 2];
          out[o + 1] = buf[si + 1];
          out[o + 2] = buf[si];
          out[o + 3] = buf[si + 3];
        }
      } else if (bitCount === 16) {
        const v = readU16LE(buf, srcRow + x * 2);
        if (compression === 3) {
          out[o] = extractMask(v, rMask);
          out[o + 1] = extractMask(v, gMask);
          out[o + 2] = extractMask(v, bMask);
          out[o + 3] = aMask !== 0 ? extractMask(v, aMask) : 255;
        } else {
          out[o] = Math.round((((v >> 10) & 0x1f) * 255) / 31);
          out[o + 1] = Math.round((((v >> 5) & 0x1f) * 255) / 31);
          out[o + 2] = Math.round(((v & 0x1f) * 255) / 31);
          out[o + 3] = 255;
        }
      } else {
        let idx: number;
        if (bitCount === 8) {
          idx = buf[srcRow + x];
        } else if (bitCount === 4) {
          const b = buf[srcRow + Math.floor(x / 2)];
          idx = x % 2 === 0 ? (b >> 4) & 0x0f : b & 0x0f;
        } else {
          const b = buf[srcRow + Math.floor(x / 8)];
          idx = (b >> (7 - (x % 8))) & 1;
        }
        out[o] = lut[idx * 4];
        out[o + 1] = lut[idx * 4 + 1];
        out[o + 2] = lut[idx * 4 + 2];
        out[o + 3] = lut[idx * 4 + 3];
      }
    }
  }

  // 32 位 BI_RGB 的 alpha 常为 0（旧工具），若整图 alpha 全 0 视为不透明
  if (bitCount === 32 && (compression === 0 || aMask === 0)) {
    let any = false;
    for (let i = 3; i < out.length; i += 4) {
      if (out[i] !== 0) {
        any = true;
        break;
      }
    }
    if (!any) {
      for (let i = 3; i < out.length; i += 4) out[i] = 255;
    }
  }

  return { width, height, rgba: out };
}

// ---------------------------------------------------------------------------
// TGA
// ---------------------------------------------------------------------------

function tgaSamePixel(pixels: Uint8Array, pixelSize: number, a: number, b: number): boolean {
  const oa = a * pixelSize;
  const ob = b * pixelSize;
  for (let k = 0; k < pixelSize; k++) {
    if (pixels[oa + k] !== pixels[ob + k]) return false;
  }
  return true;
}

function tgaRleEncode(pixels: Uint8Array, pixelSize: number): Uint8Array {
  const out: number[] = [];
  const count = pixels.length / pixelSize;
  let i = 0;
  while (i < count) {
    let run = 1;
    while (i + run < count && run < 128 && tgaSamePixel(pixels, pixelSize, i, i + run)) run++;
    if (run >= 2) {
      out.push(0x80 | (run - 1));
      const o = i * pixelSize;
      for (let k = 0; k < pixelSize; k++) out.push(pixels[o + k]);
      i += run;
    } else {
      let n = 1;
      let j = i + 1;
      while (j < count && n < 128) {
        if (j + 1 < count && tgaSamePixel(pixels, pixelSize, j, j + 1)) break;
        n++;
        j++;
      }
      out.push(n - 1);
      for (let p = i; p < i + n; p++) {
        const o = p * pixelSize;
        for (let k = 0; k < pixelSize; k++) out.push(pixels[o + k]);
      }
      i += n;
    }
  }
  return Uint8Array.from(out);
}

function tgaRleDecode(buf: Uint8Array, start: number, pixelCount: number, pixelSize: number): Uint8Array {
  const out = new Uint8Array(pixelCount * pixelSize);
  let p = 0;
  let i = start;
  while (p < out.length) {
    if (i >= buf.length) throw new Error('TGA RLE 数据截断');
    const header = buf[i++];
    const run = (header & 0x7f) + 1;
    if ((header & 0x80) !== 0) {
      if (i + pixelSize > buf.length) throw new Error('TGA RLE 像素截断');
      const o = i;
      i += pixelSize;
      for (let k = 0; k < run && p < out.length; k++) {
        for (let b = 0; b < pixelSize; b++) out[p + b] = buf[o + b];
        p += pixelSize;
      }
    } else {
      const bytes = run * pixelSize;
      if (i + bytes > buf.length) throw new Error('TGA RLE 原始包截断');
      if (p + bytes > out.length) throw new Error('TGA RLE 数据超出图像尺寸');
      out.set(buf.subarray(i, i + bytes), p);
      i += bytes;
      p += bytes;
    }
  }
  return out;
}

/** 编码 24/32 位 TGA（top-down） */
export function encodeTga(img: RgbaImage, options: TgaEncodeOptions = {}): Uint8Array {
  assertImage(img);
  const bits = options.bits ?? 32;
  if (bits !== 24 && bits !== 32) throw new Error(`仅支持 24/32 位 TGA，实际 ${bits}`);
  const width = img.width;
  const height = img.height;
  if (width > 0xffff || height > 0xffff) throw new Error(`TGA 尺寸超出 65535: ${width}×${height}`);
  const pixelSize = bits / 8;
  const pixels = new Uint8Array(width * height * pixelSize);
  for (let i = 0; i < width * height; i++) {
    const si = i * 4;
    const di = i * pixelSize;
    pixels[di] = img.rgba[si + 2]; // B
    pixels[di + 1] = img.rgba[si + 1]; // G
    pixels[di + 2] = img.rgba[si]; // R
    if (bits === 32) pixels[di + 3] = img.rgba[si + 3]; // A
  }
  const body = options.rle ? tgaRleEncode(pixels, pixelSize) : pixels;
  const out = new Uint8Array(18 + body.length);
  out[0] = 0; // id length
  out[1] = 0; // no color map
  out[2] = options.rle ? 10 : 2; // RLE true-color / uncompressed true-color
  writeU16LE(out, 8, 0); // x origin
  writeU16LE(out, 10, 0); // y origin
  writeU16LE(out, 12, width);
  writeU16LE(out, 14, height);
  out[16] = bits;
  out[17] = 0x20 | (bits === 32 ? 8 : 0); // top-down + alpha bits
  out.set(body, 18);
  return out;
}

/** 解码 TGA（调色板/真彩/灰度，未压缩与 RLE） */
export function decodeTga(buf: Uint8Array): RgbaImage {
  if (buf.length < 18) throw new Error(`TGA 文件太小: ${buf.length} 字节`);
  const idLength = buf[0];
  const colorMapType = buf[1];
  const imageType = buf[2];
  const cmFirst = readU16LE(buf, 3);
  const cmLength = readU16LE(buf, 5);
  const cmEntrySize = buf[7];
  const width = readU16LE(buf, 12);
  const height = readU16LE(buf, 14);
  const pixelDepth = buf[16];
  const descriptor = buf[17];
  if (width <= 0 || height <= 0) throw new Error(`TGA 尺寸非法: ${width}×${height}`);
  const rle = imageType >= 9;
  const baseType = rle ? imageType - 8 : imageType;
  if (baseType < 1 || baseType > 3) throw new Error(`不支持的 TGA 图像类型: ${imageType}`);
  if (![8, 15, 16, 24, 32].includes(pixelDepth)) {
    throw new Error(`不支持的 TGA 像素深度: ${pixelDepth}`);
  }
  const pixelSize = Math.ceil(pixelDepth / 8);
  if (baseType === 3 && pixelDepth !== 8 && pixelDepth !== 16) {
    throw new Error(`TGA 灰度仅支持 8/16 位，实际 ${pixelDepth}`);
  }
  if (baseType === 1 && pixelDepth !== 8 && pixelDepth !== 16) {
    throw new Error(`TGA 调色板索引仅支持 8/16 位，实际 ${pixelDepth}`);
  }

  let pos = 18 + idLength;
  let colorMap: Uint8Array | null = null;
  let colorMapEntrySize = 0;
  if (colorMapType === 1) {
    colorMapEntrySize = Math.ceil(cmEntrySize / 8);
    if (colorMapEntrySize < 2 || colorMapEntrySize > 4) {
      throw new Error(`不支持的 TGA 调色板项大小: ${cmEntrySize} 位`);
    }
    const cmBytes = cmLength * colorMapEntrySize;
    if (pos + cmBytes > buf.length) throw new Error('TGA 调色板数据截断');
    colorMap = buf.subarray(pos, pos + cmBytes);
    pos += cmBytes;
  }

  const pixelCount = width * height;
  if (baseType === 1 && (!colorMap || cmLength === 0)) {
    throw new Error('TGA 调色板图像缺少 color map');
  }

  const data = rle
    ? tgaRleDecode(buf, pos, pixelCount, pixelSize)
    : (() => {
        const bytes = pixelCount * pixelSize;
        if (pos + bytes > buf.length) throw new Error(`TGA 像素数据截断: 需要 ${pos + bytes} 字节`);
        return buf.subarray(pos, pos + bytes);
      })();

  const tmp = new Uint8Array(pixelCount * 4);
  for (let i = 0; i < pixelCount; i++) {
    const o = i * 4;
    if (baseType === 2) {
      if (pixelDepth === 24) {
        const si = i * 3;
        tmp[o] = data[si + 2];
        tmp[o + 1] = data[si + 1];
        tmp[o + 2] = data[si];
        tmp[o + 3] = 255;
      } else if (pixelDepth === 32) {
        const si = i * 4;
        tmp[o] = data[si + 2];
        tmp[o + 1] = data[si + 1];
        tmp[o + 2] = data[si];
        tmp[o + 3] = data[si + 3];
      } else if (pixelDepth === 16 || pixelDepth === 15) {
        const v = readU16LE(data, i * 2);
        tmp[o] = Math.round((((v >> 10) & 0x1f) * 255) / 31);
        tmp[o + 1] = Math.round((((v >> 5) & 0x1f) * 255) / 31);
        tmp[o + 2] = Math.round(((v & 0x1f) * 255) / 31);
        const alphaBits = descriptor & 0x0f;
        tmp[o + 3] = pixelDepth === 16 && alphaBits > 0 && (v & 0x8000) === 0 ? 0 : 255;
      } else {
        const si = i * 2;
        tmp[o] = data[si + 1];
        tmp[o + 1] = data[si + 1];
        tmp[o + 2] = data[si + 1];
        tmp[o + 3] = 255;
      }
    } else if (baseType === 3) {
      if (pixelDepth === 8) {
        const g = data[i];
        tmp[o] = g;
        tmp[o + 1] = g;
        tmp[o + 2] = g;
        tmp[o + 3] = 255;
      } else {
        const g = data[i * 2];
        tmp[o] = g;
        tmp[o + 1] = g;
        tmp[o + 2] = g;
        tmp[o + 3] = data[i * 2 + 1];
      }
    } else {
      const rawIndex = pixelDepth === 16 ? readU16LE(data, i * 2) : data[i];
      const idx = rawIndex - cmFirst;
      if (colorMap && idx >= 0 && idx < cmLength) {
        const co = idx * colorMapEntrySize;
        if (colorMapEntrySize === 2) {
          const v = readU16LE(colorMap, co);
          tmp[o] = Math.round((((v >> 10) & 0x1f) * 255) / 31);
          tmp[o + 1] = Math.round((((v >> 5) & 0x1f) * 255) / 31);
          tmp[o + 2] = Math.round(((v & 0x1f) * 255) / 31);
          tmp[o + 3] = cmEntrySize === 16 && (descriptor & 0x0f) > 0 && (v & 0x8000) === 0 ? 0 : 255;
        } else if (colorMapEntrySize === 3) {
          tmp[o] = colorMap[co + 2];
          tmp[o + 1] = colorMap[co + 1];
          tmp[o + 2] = colorMap[co];
          tmp[o + 3] = 255;
        } else {
          tmp[o] = colorMap[co + 2];
          tmp[o + 1] = colorMap[co + 1];
          tmp[o + 2] = colorMap[co];
          tmp[o + 3] = colorMap[co + 3];
        }
      }
    }
  }

  const topDown = (descriptor & 0x20) !== 0;
  const rightToLeft = (descriptor & 0x10) !== 0;
  const out = new Uint8Array(pixelCount * 4);
  for (let y = 0; y < height; y++) {
    const dy = topDown ? y : height - 1 - y;
    for (let x = 0; x < width; x++) {
      const dx = rightToLeft ? width - 1 - x : x;
      const si = (y * width + x) * 4;
      const di = (dy * width + dx) * 4;
      out[di] = tmp[si];
      out[di + 1] = tmp[si + 1];
      out[di + 2] = tmp[si + 2];
      out[di + 3] = tmp[si + 3];
    }
  }
  return { width, height, rgba: out };
}

// ---------------------------------------------------------------------------
// 格式探测 / 统一入口
// ---------------------------------------------------------------------------

export function normalizeFormatHint(hint?: string): ImageFormat | null {
  if (!hint) return null;
  const h = hint.toLowerCase().trim();
  if (h === 'png' || h.endsWith('.png')) return 'png';
  if (h === 'bmp' || h.endsWith('.bmp') || h === 'dib') return 'bmp';
  if (h === 'tga' || h.endsWith('.tga') || h.endsWith('.vda') || h.endsWith('.icb') || h.endsWith('.vst'))
    return 'tga';
  if (h === 'pcx' || h.endsWith('.pcx')) return 'pcx';
  if (h === 'jpg' || h.endsWith('.jpg') || h === 'jpeg' || h.endsWith('.jpeg')) {
    throw new Error('暂不支持 JPEG 图像');
  }
  return null;
}

/** 探测图像格式（内容 magic 优先，其次 TGA footer / 扩展名 hint / TGA 头启发式） */
export function detectImageFormat(buf: Uint8Array, hint?: string): ImageFormat {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return 'bmp';
  if (buf.length >= 1 && buf[0] === 0x0a) return 'pcx';

  if (buf.length >= 26) {
    const tail = buf.subarray(buf.length - 18);
    if (readAscii(tail, 0, 17) === 'TRUEVISION-XFILE.') return 'tga';
  }
  const hinted = normalizeFormatHint(hint);
  if (hinted) return hinted;

  if (buf.length >= 18) {
    const type = buf[2];
    const depth = buf[16];
    const isTgaType = (type >= 1 && type <= 3) || (type >= 9 && type <= 11);
    if (isTgaType && [8, 15, 16, 24, 32].includes(depth)) {
      const width = readU16LE(buf, 12);
      const height = readU16LE(buf, 14);
      if (width > 0 && height > 0) {
        if (type <= 3) {
          const size = width * height * Math.ceil(depth / 8);
          if (18 + buf[0] + size <= buf.length + 1) return 'tga';
        } else {
          return 'tga';
        }
      }
    }
  }
  throw new Error(`无法识别的图像格式（${buf.length} 字节）`);
}

/** 统一解码入口：按 magic/扩展名探测格式 */
export function decodeImage(buf: Uint8Array, options: DecodeImageOptions = {}): RgbaImage {
  let format: ImageFormat | null = null;
  if (options.format) {
    format = normalizeFormatHint(options.format);
    if (!format) throw new Error(`不支持的图像格式: ${options.format}`);
  } else {
    format = detectImageFormat(buf);
  }
  switch (format) {
    case 'png':
      return decodePng(buf, { verifyCrc: options.verifyCrc });
    case 'bmp':
      return decodeBmp(buf);
    case 'tga':
      return decodeTga(buf);
    case 'pcx':
      return decodePcx(buf);
    default:
      throw new Error(`不支持的图像格式: ${String(format)}`);
  }
}

/** 读磁盘图像（先按文件头探测；探测失败再按扩展名 hint 重试） */
export function readImageFile(path: string): RgbaImage {
  const buf = new Uint8Array(readFileSync(path));
  try {
    return decodeImage(buf);
  } catch (err) {
    const hinted = normalizeFormatHint(extname(path));
    if (hinted) return decodeImage(buf, { format: hinted });
    throw err;
  }
}
