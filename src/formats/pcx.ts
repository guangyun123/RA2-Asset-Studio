/**
 * PCX（ZSoft Paintbrush）编解码
 *
 * 本模块是 `image.ts` 的下游依赖（`image.ts` 单向 import 本模块），因此这里只做
 * `import type { RgbaImage }`，避免 CommonJS 下的循环 require。
 *
 * 文件结构：
 *   128 字节头：
 *     0      u8  manufacturer = 0x0A（固定）
 *     1      u8  version（5 = 支持 256 色调色板）
 *     2      u8  encoding（1 = RLE）
 *     3      u8  bitsPerPixel（每个平面每像素位数）
 *     4..11  u16 xMin, yMin, xMax, yMax
 *     12..15 u16 hDpi, vDpi
 *     16..63 u8[48] 16 色调色板（R,G,B 8 位）
 *     64     u8  reserved
 *     65     u8  planes
 *     66..67 u16 bytesPerLine（每平面每行字节数，含 padding）
 *     68..69 u16 paletteInfo（1 = 彩色）
 *     70..73 u16 hScreenSize, vScreenSize
 *     74..127 filler
 *   图像数据：全文件范围 RLE 字节流（跨行/跨平面连续）
 *     0xC0|count 后跟 1 字节 → count 次重复（count 1..63）
 *     其它字节                → 字面值一次
 *   256 色调色板：文件末尾 769 字节 = 0x0C + 768 字节 R,G,B
 *
 * 支持：
 *   - 8 位调色板（planes=1, bitsPerPixel=8）
 *   - 24 位真彩（planes=3, bitsPerPixel=8，平面分离；也支持 planes=1, bitsPerPixel=24 交错）
 *   - 编码以上两种；解码额外容忍 encoding=0（未压缩）
 *   - 明确拒绝 1/2/4 位、16 色 EGA、4 平面等旧变体（抛清晰错误）
 *
 * 真彩 PCX 不保存 alpha，透明像素编码时按 alphaThreshold 映射；解码结果 alpha 恒为 255，
 * 除非调用方显式指定 transparentIndex。
 */

import type { RgbaImage } from './image';

export const PCX_HEADER_SIZE = 128;
export const PCX_MANUFACTURER = 0x0a;

export interface PcxEncodeOptions {
  /** 编码模式，默认 rgb24（无损）。palette 模式需要 palette。 */
  mode?: 'rgb24' | 'palette';
  /** 8 位调色板模式使用的调色板：768 字节 PAL raw（6 位）或 1024 字节 RGBA LUT */
  palette?: Uint8Array;
  /** 8 位调色板模式中透明像素写入的索引，默认 0 */
  transparentIndex?: number;
  /** alpha 低于该值视为透明，默认 128 */
  alphaThreshold?: number;
  /** 覆盖每行字节数（必须 >= width，默认 width 向偶数取整） */
  bytesPerLine?: number;
}

export interface PcxDecodeOptions {
  /** 把某个索引视为透明（默认不透明）。用于把 PCX 转成带透明底的 PNG。 */
  transparentIndex?: number;
}

/** 调色板匹配器：输入 0..255 的 R,G,B，返回 0..255 的索引 */
export type PaletteMatcher = (r: number, g: number, b: number) => number;

export interface PaletteMatcherOptions {
  /** 不参与匹配的索引（例如 SHP 的透明索引 0） */
  transparentIndex?: number;
  /** 额外的排除索引 */
  skipIndexes?: number[];
  /** 是否启用 6 位 RGB 缓存（默认 true；对 PAL 派生颜色精确） */
  cache?: boolean;
}

function readU16(buf: Uint8Array, o: number): number {
  return buf[o] | (buf[o + 1] << 8);
}

function writeU16(buf: Uint8Array, o: number, v: number): void {
  buf[o] = v & 0xff;
  buf[o + 1] = (v >> 8) & 0xff;
}

/**
 * 把 768 字节 PAL raw（6 位分量）或 1024 字节 RGBA LUT 统一成 1024 字节 RGBA LUT。
 * 768 输入按 PAL 约定扩展（v << 2），索引 0 透明。
 */
export function pcxPaletteToRgba(palette: Uint8Array): Uint8Array {
  if (palette.length === 1024) {
    const out = palette.slice();
    out[3] = 0;
    return out;
  }
  if (palette.length === 768) {
    const out = new Uint8Array(1024);
    for (let i = 0; i < 256; i++) {
      out[i * 4] = (palette[i * 3] & 0x3f) << 2;
      out[i * 4 + 1] = (palette[i * 3 + 1] & 0x3f) << 2;
      out[i * 4 + 2] = (palette[i * 3 + 2] & 0x3f) << 2;
      out[i * 4 + 3] = i === 0 ? 0 : 255;
    }
    return out;
  }
  throw new Error(`调色板长度应为 768（PAL raw）或 1024（RGBA LUT），实际 ${palette.length}`);
}

/**
 * 建立“最近调色板色”匹配器。
 *
 * - 用 6 位 RGB（262144 槽）缓存：对 PAL 派生颜色精确命中，任意 24 位图最多量化误差 ±3/通道。
 * - 排除索引由 transparentIndex / skipIndexes 指定，避免把不透明像素映射到透明索引。
 * - 调色板项全部被排除时回退到索引 0。
 */
export function createPaletteMatcher(
  paletteRgba: Uint8Array,
  options: PaletteMatcherOptions = {}
): PaletteMatcher {
  if (paletteRgba.length < 1024) {
    throw new Error(`调色板 RGBA LUT 至少需要 1024 字节，实际 ${paletteRgba.length}`);
  }
  const skip = new Uint8Array(256);
  if (options.transparentIndex !== undefined) skip[options.transparentIndex & 0xff] = 1;
  for (const idx of options.skipIndexes ?? []) skip[idx & 0xff] = 1;
  const useCache = options.cache !== false;
  const cache = useCache ? new Int16Array(1 << 18).fill(-1) : null;

  return (r: number, g: number, b: number): number => {
    const key = useCache ? ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2) : -1;
    if (cache && key >= 0) {
      const hit = cache[key];
      if (hit >= 0) return hit;
    }
    let best = -1;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 256; i++) {
      if (skip[i]) continue;
      const dr = r - paletteRgba[i * 4];
      const dg = g - paletteRgba[i * 4 + 1];
      const db = b - paletteRgba[i * 4 + 2];
      const d = dr * dr + dg * dg + db * db;
      if (d < bestDist) {
        bestDist = d;
        best = i;
        if (d === 0) break;
      }
    }
    if (best < 0) best = 0;
    if (cache && key >= 0) cache[key] = best;
    return best;
  };
}

function rleDecode(buf: Uint8Array, start: number, total: number, encoding: number): Uint8Array {
  const out = new Uint8Array(total);
  if (encoding === 0) {
    out.set(buf.subarray(start, Math.min(buf.length, start + total)));
    return out;
  }
  let p = 0;
  let i = start;
  while (p < total && i < buf.length) {
    const b = buf[i++];
    if ((b & 0xc0) === 0xc0) {
      const count = b & 0x3f;
      if (i >= buf.length) break;
      const v = buf[i++];
      const n = Math.min(count, total - p);
      out.fill(v, p, p + n);
      p += n;
    } else {
      out[p++] = b;
    }
  }
  return out;
}

function rleEncode(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  let i = 0;
  while (i < data.length) {
    const v = data[i];
    let run = 1;
    while (i + run < data.length && data[i + run] === v && run < 63) run++;
    if (run > 1 || (v & 0xc0) === 0xc0) {
      out.push(0xc0 | run, v);
      i += run;
    } else {
      out.push(v);
      i++;
    }
  }
  return Uint8Array.from(out);
}

function tailPalette(buf: Uint8Array): Uint8Array | null {
  if (buf.length >= 769 && buf[buf.length - 769] === 0x0c) {
    return buf.subarray(buf.length - 768);
  }
  return null;
}

function headerPalette(buf: Uint8Array): Uint8Array {
  return buf.subarray(16, 64);
}

/**
 * 解码 PCX。
 * 支持 8 位调色板（尾部 256 色或头部 16 色）与 24 位真彩（3 平面 / 1 平面交错）。
 */
export function decodePcx(buf: Uint8Array, options: PcxDecodeOptions = {}): RgbaImage {
  if (buf.length < PCX_HEADER_SIZE + 1) {
    throw new Error(`PCX 文件太小: ${buf.length} 字节`);
  }
  if (buf[0] !== PCX_MANUFACTURER) {
    throw new Error(`不是 PCX 文件（manufacturer=0x${buf[0].toString(16)}）`);
  }
  const version = buf[1];
  const encoding = buf[2];
  const bitsPerPixel = buf[3];
  const xMin = readU16(buf, 4);
  const yMin = readU16(buf, 6);
  const xMax = readU16(buf, 8);
  const yMax = readU16(buf, 10);
  const width = xMax - xMin + 1;
  const height = yMax - yMin + 1;
  if (width <= 0 || height <= 0) {
    throw new Error(`PCX 尺寸非法: ${width}×${height}`);
  }
  const planes = buf[65];
  const bytesPerLine = readU16(buf, 66);
  if (bytesPerLine === 0) throw new Error('PCX bytesPerLine 为 0');
  if (bytesPerLine < width) {
    throw new Error(`PCX bytesPerLine(${bytesPerLine}) 小于宽度(${width})`);
  }
  if (encoding !== 0 && encoding !== 1) {
    throw new Error(`不支持的 PCX 编码: ${encoding}`);
  }

  const total = bytesPerLine * planes * height;
  const raw = rleDecode(buf, PCX_HEADER_SIZE, total, encoding);
  const out = new Uint8Array(width * height * 4);
  const transparentIndex = options.transparentIndex ?? -1;

  if (planes === 1 && bitsPerPixel === 8) {
    // 8 位调色板：优先文件尾 256 色调色板，否则退回头部 16 色
    const tail = tailPalette(buf);
    if (tail) {
      const lut = new Uint8Array(1024);
      for (let i = 0; i < 256; i++) {
        lut[i * 4] = tail[i * 3];
        lut[i * 4 + 1] = tail[i * 3 + 1];
        lut[i * 4 + 2] = tail[i * 3 + 2];
        lut[i * 4 + 3] = 255;
      }
      for (let y = 0; y < height; y++) {
        const rowBase = y * bytesPerLine;
        for (let x = 0; x < width; x++) {
          const idx = raw[rowBase + x];
          const o = (y * width + x) * 4;
          out[o] = lut[idx * 4];
          out[o + 1] = lut[idx * 4 + 1];
          out[o + 2] = lut[idx * 4 + 2];
          out[o + 3] = transparentIndex >= 0 && idx === transparentIndex ? 0 : 255;
        }
      }
    } else {
      const pal16 = headerPalette(buf);
      for (let y = 0; y < height; y++) {
        const rowBase = y * bytesPerLine;
        for (let x = 0; x < width; x++) {
          const idx = raw[rowBase + x];
          const o = (y * width + x) * 4;
          if (idx < 16) {
            out[o] = pal16[idx * 3];
            out[o + 1] = pal16[idx * 3 + 1];
            out[o + 2] = pal16[idx * 3 + 2];
          }
          out[o + 3] = transparentIndex >= 0 && idx === transparentIndex ? 0 : 255;
        }
      }
    }
    return { width, height, rgba: out };
  }

  if (planes === 3 && bitsPerPixel === 8) {
    // 24 位真彩，平面分离
    for (let y = 0; y < height; y++) {
      const rowBase = y * bytesPerLine * 3;
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        out[o] = raw[rowBase + x];
        out[o + 1] = raw[rowBase + bytesPerLine + x];
        out[o + 2] = raw[rowBase + bytesPerLine * 2 + x];
        out[o + 3] = 255;
      }
    }
    return { width, height, rgba: out };
  }

  if (planes === 1 && bitsPerPixel === 24) {
    // 24 位真彩，RGB 交错（少见变体）
    for (let y = 0; y < height; y++) {
      const rowBase = y * bytesPerLine;
      for (let x = 0; x < width; x++) {
        const si = rowBase + x * 3;
        const o = (y * width + x) * 4;
        out[o] = raw[si];
        out[o + 1] = raw[si + 1];
        out[o + 2] = raw[si + 2];
        out[o + 3] = 255;
      }
    }
    return { width, height, rgba: out };
  }

  throw new Error(
    `不支持的 PCX 像素布局: planes=${planes}, bitsPerPixel=${bitsPerPixel}（仅支持 8 位调色板 / 24 位真彩）`
  );
}

/**
 * 编码 PCX。
 * - `mode: 'rgb24'`（默认）无损保存 RGB，24 位。
 * - `mode: 'palette'` 需要提供 palette，索引图 + 769 字节尾部调色板。
 */
export function encodePcx(img: RgbaImage, options: PcxEncodeOptions = {}): Uint8Array {
  if (!Number.isInteger(img.width) || !Number.isInteger(img.height) || img.width <= 0 || img.height <= 0) {
    throw new Error(`图像尺寸非法: ${img.width}×${img.height}`);
  }
  if (img.rgba.length !== img.width * img.height * 4) {
    throw new Error(`RGBA 数据长度 ${img.rgba.length} 与尺寸 ${img.width}×${img.height} 不符`);
  }
  const width = img.width;
  const height = img.height;
  if (width > 0xffff || height > 0xffff) throw new Error(`PCX 尺寸超出 65535: ${width}×${height}`);

  const mode = options.mode ?? 'rgb24';
  const bytesPerLine = options.bytesPerLine ?? width + (width & 1);
  if (bytesPerLine < width || bytesPerLine > 0xffff) {
    throw new Error(`非法 bytesPerLine: ${bytesPerLine}（宽度 ${width}）`);
  }

  let planes: number;
  let bitsPerPixel: number;
  let stream: Uint8Array;
  let tail: Uint8Array | null = null;
  let headerPaletteData = new Uint8Array(48);

  if (mode === 'palette') {
    if (!options.palette) throw new Error('encodePcx palette 模式需要 palette 参数');
    const lut = pcxPaletteToRgba(options.palette);
    const transparentIndex = options.transparentIndex ?? 0;
    const alphaThreshold = options.alphaThreshold ?? 128;
    const matcher = createPaletteMatcher(lut, { transparentIndex });
    planes = 1;
    bitsPerPixel = 8;
    stream = new Uint8Array(bytesPerLine * height);
    for (let y = 0; y < height; y++) {
      const rowBase = y * bytesPerLine;
      for (let x = 0; x < width; x++) {
        const si = (y * width + x) * 4;
        const idx =
          img.rgba[si + 3] < alphaThreshold
            ? transparentIndex
            : matcher(img.rgba[si], img.rgba[si + 1], img.rgba[si + 2]);
        stream[rowBase + x] = idx & 0xff;
      }
    }
    tail = new Uint8Array(769);
    tail[0] = 0x0c;
    for (let i = 0; i < 256; i++) {
      tail[1 + i * 3] = lut[i * 4];
      tail[1 + i * 3 + 1] = lut[i * 4 + 1];
      tail[1 + i * 3 + 2] = lut[i * 4 + 2];
      if (i < 16) {
        headerPaletteData[i * 3] = lut[i * 4];
        headerPaletteData[i * 3 + 1] = lut[i * 4 + 1];
        headerPaletteData[i * 3 + 2] = lut[i * 4 + 2];
      }
    }
  } else if (mode === 'rgb24') {
    planes = 3;
    bitsPerPixel = 8;
    stream = new Uint8Array(bytesPerLine * 3 * height);
    for (let y = 0; y < height; y++) {
      const rowBase = y * bytesPerLine * 3;
      const srcBase = y * width * 4;
      for (let x = 0; x < width; x++) {
        const si = srcBase + x * 4;
        stream[rowBase + x] = img.rgba[si];
        stream[rowBase + bytesPerLine + x] = img.rgba[si + 1];
        stream[rowBase + bytesPerLine * 2 + x] = img.rgba[si + 2];
      }
    }
  } else {
    throw new Error(`不支持的 PCX 编码模式: ${String(mode)}`);
  }

  const body = rleEncode(stream);
  const out = new Uint8Array(PCX_HEADER_SIZE + body.length + (tail ? tail.length : 0));
  out[0] = PCX_MANUFACTURER;
  out[1] = 5; // version 5（256 色 / 真彩）
  out[2] = 1; // RLE
  out[3] = bitsPerPixel;
  writeU16(out, 4, 0); // xMin
  writeU16(out, 6, 0); // yMin
  writeU16(out, 8, width - 1); // xMax
  writeU16(out, 10, height - 1); // yMax
  writeU16(out, 12, 300); // hDpi
  writeU16(out, 14, 300); // vDpi
  out.set(headerPaletteData, 16);
  out[64] = 0;
  out[65] = planes;
  writeU16(out, 66, bytesPerLine);
  writeU16(out, 68, 1); // paletteInfo = 彩色
  writeU16(out, 70, 0);
  writeU16(out, 72, 0);
  out.set(body, PCX_HEADER_SIZE);
  if (tail) out.set(tail, PCX_HEADER_SIZE + body.length);
  return out;
}
