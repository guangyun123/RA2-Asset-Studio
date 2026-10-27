/**
 * 内置 PNG 编解码（MCP 自包含实现，不依赖其他队友的模块）
 *
 * 用途：
 *   - 渲染工具把 RGBA 像素落盘为 PNG（render_shp_frame / render_vxl_view / sprite_sheet …）
 *   - 创作工具读取 PNG（shp_import_png / sprite_sheet 的 pngDir 模式）
 *
 * 支持范围：
 *   编码：8 位 RGBA
 *   解码：8 位灰度/灰度+Alpha/RGB/RGBA、1·2·4·8 位调色板 PNG；不支持 16 位与隔行扫描。
 */
import * as zlib from 'node:zlib';

export interface RgbaImage {
  width: number;
  height: number;
  /** RGBA，长度 width*height*4，非预乘 */
  rgba: Uint8Array;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let crcTable: Uint32Array | null = null;

function makeCrcTable(): Uint32Array {
  if (crcTable) return crcTable;
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  crcTable = t;
  return t;
}

/** 标准 CRC32（PNG chunk 校验） */
export function crc32(buf: Uint8Array): number {
  const t = makeCrcTable();
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = t[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** 编码 8 位 RGBA 为 PNG */
export function encodePngRgba(width: number, height: number, rgba: Uint8Array): Buffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`PNG 尺寸非法: ${width}x${height}`);
  }
  if (rgba.length !== width * height * 4) {
    throw new Error(`RGBA 长度不符: ${rgba.length} != ${width * height * 4}`);
  }
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  const src = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    src.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function encodePng(img: RgbaImage): Buffer {
  return encodePngRgba(img.width, img.height, img.rgba);
}

function readU32BE(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** 按行反过滤，返回过滤后的连续像素字节（每行 stride 字节） */
function unfilterRows(data: Uint8Array, width: number, height: number, bpp: number): Uint8Array {
  const stride = width * bpp;
  const out = new Uint8Array(stride * height);
  let p = 0;
  for (let y = 0; y < height; y++) {
    if (p + stride + 1 > data.length) {
      throw new Error(`PNG 像素数据不完整（第 ${y} 行，需 ${stride + 1} 字节，剩 ${data.length - p}）`);
    }
    const filter = data[p++];
    const row = out.subarray(y * stride, (y + 1) * stride);
    const src = data.subarray(p, p + stride);
    p += stride;
    switch (filter) {
      case 0:
        row.set(src);
        break;
      case 1:
        for (let x = 0; x < stride; x++) {
          row[x] = (src[x] + (x >= bpp ? row[x - bpp] : 0)) & 0xff;
        }
        break;
      case 2: {
        const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
        for (let x = 0; x < stride; x++) {
          row[x] = (src[x] + (prev ? prev[x] : 0)) & 0xff;
        }
        break;
      }
      case 3: {
        const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
        for (let x = 0; x < stride; x++) {
          const left = x >= bpp ? row[x - bpp] : 0;
          const up = prev ? prev[x] : 0;
          row[x] = (src[x] + ((left + up) >> 1)) & 0xff;
        }
        break;
      }
      case 4: {
        const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
        for (let x = 0; x < stride; x++) {
          const left = x >= bpp ? row[x - bpp] : 0;
          const up = prev ? prev[x] : 0;
          const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
          row[x] = (src[x] + paeth(left, up, upLeft)) & 0xff;
        }
        break;
      }
      default:
        throw new Error(`PNG 过滤类型未知: ${filter}`);
    }
  }
  return out;
}

/** 解码 PNG（支持常见 8 位色彩类型与 1/2/4/8 位调色板） */
export function decodePng(input: Uint8Array): RgbaImage {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('不是有效的 PNG 文件（签名不符）');
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let transparency: Uint8Array | null = null;
  const idatChunks: Buffer[] = [];

  while (pos + 8 <= buf.length) {
    const len = readU32BE(buf, pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) throw new Error(`PNG chunk 越界: ${type} len=${len}`);
    const data = buf.subarray(dataStart, dataEnd);
    pos = dataEnd + 4; // 跳过 CRC
    switch (type) {
      case 'IHDR': {
        if (len < 13) throw new Error('PNG IHDR 长度不足');
        width = readU32BE(data, 0);
        height = readU32BE(data, 4);
        bitDepth = data[8];
        colorType = data[9];
        interlace = data[12];
        break;
      }
      case 'PLTE':
        palette = data;
        break;
      case 'tRNS':
        transparency = data;
        break;
      case 'IDAT':
        idatChunks.push(Buffer.from(data));
        break;
      case 'IEND':
        pos = buf.length;
        break;
      default:
        break;
    }
  }

  if (width <= 0 || height <= 0) throw new Error('PNG 缺少有效的 IHDR');
  if (interlace !== 0) throw new Error('暂不支持隔行扫描(interlace)的 PNG');
  if (idatChunks.length === 0) throw new Error('PNG 缺少 IDAT 数据');

  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : -1;
  if (channels < 0) throw new Error(`不支持的 PNG 色彩类型: ${colorType}`);
  if (colorType === 3) {
    if (!palette) throw new Error('调色板 PNG 缺少 PLTE');
    if (![1, 2, 4, 8].includes(bitDepth)) throw new Error(`不支持的调色板位深: ${bitDepth}`);
  } else if (bitDepth !== 8) {
    throw new Error(`暂不支持 ${bitDepth} 位 PNG（仅支持 8 位真彩/灰度）`);
  }

  const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  const bpp = Math.max(1, Math.ceil((channels * bitDepth) / 8));
  const rows = unfilterRows(inflated, width, height, bpp);
  const out = new Uint8Array(width * height * 4);

  if (colorType === 3) {
    const count = (palette as Uint8Array).length / 3;
    const rowBytes = Math.ceil((width * bitDepth) / 8);
    const mask = (1 << bitDepth) - 1;
    for (let y = 0; y < height; y++) {
      const row = rows.subarray(y * rowBytes, (y + 1) * rowBytes);
      for (let x = 0; x < width; x++) {
        let idx: number;
        if (bitDepth === 8) {
          idx = row[x];
        } else {
          const bitPos = x * bitDepth;
          const byte = row[bitPos >> 3];
          const shift = 8 - bitDepth - (bitPos & 7);
          idx = (byte >> shift) & mask;
        }
        if (idx >= count) idx = 0;
        const o = (y * width + x) * 4;
        out[o] = (palette as Uint8Array)[idx * 3];
        out[o + 1] = (palette as Uint8Array)[idx * 3 + 1];
        out[o + 2] = (palette as Uint8Array)[idx * 3 + 2];
        out[o + 3] = transparency && idx < transparency.length ? transparency[idx] : 255;
      }
    }
  } else {
    const stride = width * channels;
    for (let y = 0; y < height; y++) {
      const row = rows.subarray(y * stride, (y + 1) * stride);
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        const s = x * channels;
        if (colorType === 0) {
          out[o] = out[o + 1] = out[o + 2] = row[s];
          out[o + 3] = 255;
        } else if (colorType === 4) {
          out[o] = out[o + 1] = out[o + 2] = row[s];
          out[o + 3] = row[s + 1];
        } else if (colorType === 2) {
          out[o] = row[s];
          out[o + 1] = row[s + 1];
          out[o + 2] = row[s + 2];
          out[o + 3] = 255;
        } else {
          out[o] = row[s];
          out[o + 1] = row[s + 1];
          out[o + 2] = row[s + 2];
          out[o + 3] = row[s + 3];
        }
      }
    }
  }
  return { width, height, rgba: out };
}

/** 读取 PNG 文件 */
export function readPngFile(path: string): RgbaImage {
  // 延迟 require，避免顶层引入 fs 影响浏览器环境复用
  const fs = require('node:fs') as typeof import('node:fs');
  return decodePng(fs.readFileSync(path));
}

/** 基于 RGBA 简单最近邻缩放（用于渲染倍数 / 雪碧图单元格统一尺寸） */
export function scaleRgba(img: RgbaImage, scale: number): RgbaImage {
  if (!Number.isFinite(scale) || scale <= 0) throw new Error(`缩放倍数非法: ${scale}`);
  const sw = Math.max(1, Math.round(img.width * scale));
  const sh = Math.max(1, Math.round(img.height * scale));
  const out = new Uint8Array(sw * sh * 4);
  for (let y = 0; y < sh; y++) {
    const sy = Math.min(img.height - 1, Math.floor((y * img.height) / sh));
    for (let x = 0; x < sw; x++) {
      const sx = Math.min(img.width - 1, Math.floor((x * img.width) / sw));
      const s = (sy * img.width + sx) * 4;
      const d = (y * sw + x) * 4;
      out[d] = img.rgba[s];
      out[d + 1] = img.rgba[s + 1];
      out[d + 2] = img.rgba[s + 2];
      out[d + 3] = img.rgba[s + 3];
    }
  }
  return { width: sw, height: sh, rgba: out };
}
