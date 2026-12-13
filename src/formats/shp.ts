/**
 * SHP（TS/RA2 格式）编解码
 *
 * 结构（逆向自 SHP Builder 源码 `Shp_File.pas` / `SHP_Engine.pas`，并用真实游戏文件验证）：
 *
 *   Header（8 字节）:
 *     u16 A           // 未知，通常 0
 *     u16 Width       // 画布宽
 *     u16 Height      // 画布高
 *     u16 NumImages   // 帧数
 *
 *   FrameHeader（24 字节 × NumImages）:
 *     u16 x, y        // 帧在画布中的偏移
 *     u16 cx, cy      // 帧自身宽高（实际存储尺寸）
 *     u8  compression // 0/1=未压缩 2=行头+原始 3=行头+RLE-Zero
 *     u8  align[3]    // 对齐填充
 *     u32 transparent // 透明色（TColor）
 *     u32 zero        // 未知，通常 0
 *     u32 offset      // 帧数据在文件中的绝对偏移
 *
 *   压缩：
 *     0/1: cx*cy 字节原始调色板索引
 *     2  : 每行 u16 行字节数（含头）+ 原始像素
 *     3  : 每行 u16 行字节数（含头）+ RLE-Zero
 *           0x00 + count => count 个零像素
 *           其它字节     => 一个像素
 *
 * 验证样本：
 *   - ECM.shp: 1 帧 42x20, comp=3, offset=32
 *   - sqdg_w.shp: 30 帧 198x198, comp=3, 帧头区 8+30*24=728 后紧跟数据
 *   - spldbr.shp: 1 帧 456x25, comp=0（原始像素）
 *   - result.shp: 1 帧 19x14, comp=1（原始像素）
 */
import { readFileSync, writeFileSync } from 'node:fs';

export const SHP_HEADER_SIZE = 8;
export const SHP_FRAME_HEADER_SIZE = 24;

export interface ShpFrameHeader {
  x: number;
  y: number;
  width: number;
  height: number;
  compression: number;
  transparent: number;
  zero: number;
  dataOffset: number;
}

export interface ShpFrame {
  /** 空帧（w=0/h=0，常见于文件末尾占位或拼接 SHP 的断点） */
  empty?: boolean;
  header: ShpFrameHeader;
  /** 调色板索引像素，长度 width*height */
  pixels: Uint8Array;
}

export interface Shp {
  /** 头部 A 字段（未知，通常 0） */
  flag: number;
  width: number;
  height: number;
  frames: ShpFrame[];
}

export interface ShpEncodeOptions {
  /** 压缩方式：3=RLE-Zero（默认），0=未压缩，2=行头+原始 */
  compression?: 0 | 1 | 2 | 3;
}

function readU16(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8);
}

/** 读有符号 16 位（SHP 帧头的 x/y 是 int16，可以为负） */
function readI16(b: Uint8Array, o: number): number {
  const v = b[o] | (b[o + 1] << 8);
  return v >= 0x8000 ? v - 0x10000 : v;
}

function writeU16(b: Uint8Array, o: number, v: number): void {
  b[o] = v & 0xff;
  b[o + 1] = (v >> 8) & 0xff;
}

/** 写有符号 16 位（负数按补码写入） */
function writeI16(b: Uint8Array, o: number, v: number): void {
  const u = v & 0xffff;
  b[o] = u & 0xff;
  b[o + 1] = (u >> 8) & 0xff;
}

function readU32(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

function writeU32(b: Uint8Array, o: number, v: number): void {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
  b[o + 2] = (v >>> 16) & 0xff;
  b[o + 3] = (v >>> 24) & 0xff;
}

/** 解码一帧数据（comp=2/3 按行处理，行长包含 2 字节头） */
function decodeFrameData(
  data: Uint8Array,
  start: number,
  width: number,
  height: number,
  compression: number
): Uint8Array {
  const out = new Uint8Array(width * height);
  if (compression === 0 || compression === 1) {
    // 未压缩：直接 cx*cy 字节
    const n = Math.min(width * height, data.length - start);
    out.set(data.subarray(start, start + n), 0);
    return out;
  }
  let sp = start;
  for (let y = 0; y < height; y++) {
    if (sp + 2 > data.length) break;
    const lineLen = readU16(data, sp);
    sp += 2;
    let count = lineLen - 2;
    if (count < 0) count = 0;
    let x = 0;
    const lineEnd = Math.min(sp + count, data.length);
    while (sp < lineEnd && x < width) {
      const v = data[sp++];
      if (v !== 0) {
        out[y * width + x] = v;
        x++;
      } else {
        if (sp >= lineEnd) break;
        let run = data[sp++];
        if (x + run > width) run = width - x;
        // 零像素保持 0，无需写入
        x += run;
      }
    }
    sp = lineEnd;
  }
  return out;
}

/** RLE-Zero 编码一行，返回行数据（不含 2 字节行长头） */
function encodeRleLine(pixels: Uint8Array, base: number, width: number): Uint8Array {
  const out: number[] = [];
  let x = 0;
  while (x < width) {
    const v = pixels[base + x];
    if (v !== 0) {
      out.push(v);
      x++;
    } else {
      let run = 0;
      while (x + run < width && pixels[base + x + run] === 0 && run < 255) run++;
      out.push(0, run);
      x += run;
    }
  }
  return Uint8Array.from(out);
}

export function decodeShp(buf: Uint8Array): Shp {
  if (buf.length < SHP_HEADER_SIZE) throw new Error(`SHP 太小: ${buf.length}`);
  const flag = readU16(buf, 0);
  const width = readU16(buf, 2);
  const height = readU16(buf, 4);
  const frameCount = readU16(buf, 6);
  if (frameCount === 0) throw new Error('SHP 帧数为 0');
  const headersEnd = SHP_HEADER_SIZE + frameCount * SHP_FRAME_HEADER_SIZE;
  if (headersEnd > buf.length) throw new Error(`SHP 帧头超出文件: ${headersEnd} > ${buf.length}`);

  const frames: ShpFrame[] = [];
  for (let i = 0; i < frameCount; i++) {
    const o = SHP_HEADER_SIZE + i * SHP_FRAME_HEADER_SIZE;
    const header: ShpFrameHeader = {
      x: readI16(buf, o),
      y: readI16(buf, o + 2),
      width: readU16(buf, o + 4),
      height: readU16(buf, o + 6),
      compression: buf[o + 8],
      transparent: readU32(buf, o + 12),
      zero: readU32(buf, o + 16),
      dataOffset: readU32(buf, o + 20),
    };
    let dataOffset = header.dataOffset;
    if (dataOffset < headersEnd || dataOffset >= buf.length) {
      // 容错：部分工具写相对偏移或 0，退化为按顺序排列
      dataOffset = i === 0 ? headersEnd : (frames[i - 1].header.dataOffset + frames[i - 1].header.width * frames[i - 1].header.height);
      if (dataOffset < headersEnd || dataOffset >= buf.length) {
        dataOffset = headersEnd;
      }
    }
    // 空帧（w=0 或 h=0）在真实 SHP 里存在：末尾占位、或拼接型 SHP 的分段断点。
    // 这类帧没有像素数据，解码时跳过 RLE 解析，直接给空数组并打上标记。
    const isEmpty = header.width <= 0 || header.height <= 0;
    const pixels = isEmpty
      ? new Uint8Array(0)
      : decodeFrameData(buf, dataOffset, header.width, header.height, header.compression);
    frames.push(isEmpty ? { header, pixels, empty: true } : { header, pixels });
  }
  return { flag, width, height, frames };
}

export function encodeShp(shp: Shp, options: ShpEncodeOptions = {}): Uint8Array {
  const compression = options.compression ?? 3;
  const frameCount = shp.frames.length;
  const headersEnd = SHP_HEADER_SIZE + frameCount * SHP_FRAME_HEADER_SIZE;

  // 先编码每帧数据体
  const bodies: Uint8Array[] = [];
  let dataCursor = headersEnd;
  const offsets: number[] = [];
  for (const frame of shp.frames) {
    const { width, height } = frame.header;
    let body: Uint8Array;
    if (compression === 0 || compression === 1) {
      body = frame.pixels.slice(0, width * height);
    } else {
      const chunks: Uint8Array[] = [];
      for (let y = 0; y < height; y++) {
        const line = compression === 2
          ? frame.pixels.slice(y * width, y * width + width)
          : encodeRleLine(frame.pixels, y * width, width);
        const lineLen = line.length + 2;
        const lineBuf = new Uint8Array(lineLen);
        writeU16(lineBuf, 0, lineLen);
        lineBuf.set(line, 2);
        chunks.push(lineBuf);
      }
      const total = chunks.reduce((s, c) => s + c.length, 0);
      body = new Uint8Array(total);
      let p = 0;
      for (const c of chunks) {
        body.set(c, p);
        p += c.length;
      }
    }
    offsets.push(dataCursor);
    bodies.push(body);
    dataCursor += body.length;
  }

  const out = new Uint8Array(dataCursor);
  writeU16(out, 0, shp.flag ?? 0);
  writeU16(out, 2, shp.width);
  writeU16(out, 4, shp.height);
  writeU16(out, 6, frameCount);

  for (let i = 0; i < frameCount; i++) {
    const o = SHP_HEADER_SIZE + i * SHP_FRAME_HEADER_SIZE;
    const f = shp.frames[i];
    writeI16(out, o, f.header.x);
    writeI16(out, o + 2, f.header.y);
    writeU16(out, o + 4, f.header.width);
    writeU16(out, o + 6, f.header.height);
    out[o + 8] = compression;
    writeU32(out, o + 12, f.header.transparent ?? 0);
    writeU32(out, o + 16, f.header.zero ?? 0);
    writeU32(out, o + 20, offsets[i]);
    out.set(bodies[i], offsets[i]);
  }
  return out;
}

export function parseShpFile(path: string): Shp {
  return decodeShp(readFileSync(path));
}

export function saveShpFile(path: string, shp: Shp, options?: ShpEncodeOptions): void {
  writeFileSync(path, encodeShp(shp, options));
}

/** 把帧渲染为 RGBA（用于预览） */
export function frameToRgba(frame: ShpFrame, palette: Uint8Array): Uint8Array {
  const { width, height } = frame.header;
  const out = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const idx = frame.pixels[i];
    const p = idx * 4;
    out[i * 4] = palette[p];
    out[i * 4 + 1] = palette[p + 1];
    out[i * 4 + 2] = palette[p + 2];
    out[i * 4 + 3] = idx === 0 ? 0 : 255;
  }
  return out;
}
