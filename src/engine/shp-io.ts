/**
 * SHP ↔ 图片序列的导入导出链路
 *
 * 依赖：
 *   - `../formats/shp`（只读使用，未改动格式层）
 *   - `../formats/pal`
 *   - `../formats/image`（PNG/BMP/TGA/PCX 统一解码）
 *
 * 约定：
 *   - SHP 调色板索引 0 为透明色；导入时 alpha < alphaThreshold 的像素写成索引 0。
 *   - 调色板可以是 768 字节 PAL raw（6 位分量，显示时 v << 2）或 1024 字节 RGBA LUT。
 *   - 导出默认每帧输出 cx×cy 的 PNG（帧图，透明背景），并写 `frames.json` 元数据；
 *     `canvas: true` 时输出 width×height 的整画布图。
 *   - 导入默认按每帧非透明包围盒裁剪（cx/cy）并恢复其在输入图中的位置（x/y）；
 *     `importPngFramesFromDir` 会读取 frames.json，把原始画布尺寸与帧偏移回填，
 *     因此“导出 PNG → 导入 SHP”可以做到与源 SHP 画面逐像素一致。
 *
 * 限制：
 *   - 不支持 JPEG 输入（image.ts 会抛清晰错误）。
 *   - 自动生成调色板最多 240 个量化色（索引 0 透明 + 1..15 保留），使用中位切分。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeShp, frameToRgba, saveShpFile, type Shp, type ShpFrame } from '../formats/shp';
import { decodePal, encodePal, paletteToRgba, shrink8to6, type Palette } from '../formats/pal';
import { createImage, encodePng, readImageFile, type RgbaImage } from '../formats/image';
import { createPaletteMatcher } from '../formats/pcx';

export const SHP_FRAMES_METADATA_NAME = 'frames.json';

export interface ShpFrameMeta {
  /** PNG 文件名（相对导出目录） */
  file: string;
  x: number;
  y: number;
  width: number;
  height: number;
  compression: number;
}

export interface ShpFramesMetadata {
  version: 1;
  /** 导出的 PNG 是整画布图（true）还是帧图（false） */
  canvas: boolean;
  /** SHP 画布尺寸 */
  width: number;
  height: number;
  flag: number;
  frameCount: number;
  frames: ShpFrameMeta[];
}

export interface ExportShpOptions {
  /** PNG 文件名前缀，默认 `frame_` */
  prefix?: string;
  /** 是否写 frames.json，默认 true */
  metadata?: boolean;
  /** 元数据文件名，默认 frames.json */
  metadataName?: string;
  /** 导出整画布图（默认 false = 只导出帧区域） */
  canvas?: boolean;
}

export interface ShpExportResult {
  /** PNG 绝对/相对路径（与 outDir 拼接后的路径） */
  files: string[];
  metadataFile?: string;
  metadata: ShpFramesMetadata;
}

export interface FrameOffset {
  x: number;
  y: number;
}

export interface ShpImportOptions {
  /** 画布宽；默认取所有帧 x+width 的最大值 */
  width?: number;
  /** 画布高；默认取所有帧 y+height 的最大值 */
  height?: number;
  /** 目标调色板（768 字节 PAL raw / 1024 字节 RGBA LUT / Palette 对象）；省略时从图像自动生成 */
  palette?: Uint8Array | Palette;
  /** 是否自动裁剪非透明包围盒，默认 true；false 时整图作为帧 */
  trim?: boolean;
  /** alpha 低于该值视为透明，默认 128 */
  alphaThreshold?: number;
  /** SHP 压缩方式（写入帧头元数据），默认 3 */
  compression?: 0 | 1 | 2 | 3;
  /** 每帧在画布中的偏移；省略时按包围盒在输入图中的位置 */
  offsets?: FrameOffset[];
  /** SHP 头部 A 字段，默认 0 */
  flag?: number;
  /** 未提供 palette 时是否从图像生成调色板，默认 true */
  buildPalette?: boolean;
  /** 自动生成调色板时的参数（reserved / maxColors / alphaThreshold） */
  paletteOptions?: BuildPaletteOptions;
}

export interface BuildPaletteOptions {
  /** 调色板总槽数上限，默认 256（最多 256） */
  maxColors?: number;
  /** 前 N 个槽保留不参与量化，默认 16（索引 0 为透明） */
  reserved?: number;
  /** alpha 低于该值不参与统计，默认 128 */
  alphaThreshold?: number;
}

export interface ImportPngFramesOptions extends ShpImportOptions {
  /** 直接传入元数据对象；false 表示不读 frames.json */
  metadata?: ShpFramesMetadata | false;
  /** 元数据文件名，默认 frames.json */
  metadataName?: string;
}

export interface ImportPngOptions extends ShpImportOptions {
  /** 可选 PAL 路径（与 palette 二选一，palette 优先） */
  palettePath?: string;
  /** 可选：直接写出 SHP 文件 */
  outPath?: string;
}

/** 768 字节 PAL raw / 1024 字节 RGBA LUT / Palette 对象 → RGBA LUT（1024），索引 0 强制透明 */
function resolvePaletteLut(palette: Uint8Array | Palette): Uint8Array {
  if (!(palette instanceof Uint8Array)) {
    if (palette && typeof palette === 'object' && palette.raw instanceof Uint8Array) {
      return resolvePaletteLut(palette.raw);
    }
    throw new Error('调色板参数非法：应为 Uint8Array 或 Palette');
  }
  let lut: Uint8Array;
  if (palette.length === 768) {
    lut = paletteToRgba(decodePal(palette));
  } else if (palette.length === 1024) {
    lut = palette.slice();
  } else {
    throw new Error(`调色板长度应为 768（PAL raw）或 1024（RGBA LUT），实际 ${palette.length}`);
  }
  lut[3] = 0;
  return lut;
}

/** 内置默认调色板（灰度渐变，索引 0 透明）；仅在没有提供 PAL 时兜底 */
export function createDefaultPalette(): Palette {
  const raw = new Uint8Array(768);
  const rgb6: Array<[number, number, number]> = new Array(256);
  for (let i = 0; i < 256; i++) {
    const v = Math.round((i * 63) / 255);
    rgb6[i] = [v, v, v];
    raw[i * 3] = v;
    raw[i * 3 + 1] = v;
    raw[i * 3 + 2] = v;
  }
  return { raw, rgb6 };
}

/**
 * 把 SHP 的每一帧导出为 PNG。
 *
 * @param shp       已解码的 SHP
 * @param palette   768 字节 PAL raw（6 位）/ 1024 字节 RGBA LUT / Palette 对象
 * @param outDir    输出目录（不存在会创建）
 */
export function exportShpFramesToPng(
  shp: Shp,
  palette: Uint8Array | Palette,
  outDir: string,
  options: ExportShpOptions = {}
): ShpExportResult {
  if (!shp || !Array.isArray(shp.frames)) throw new Error('SHP 对象非法');
  if (shp.frames.length === 0) throw new Error('SHP 没有帧');
  const lut = resolvePaletteLut(palette);
  mkdirSync(outDir, { recursive: true });

  const prefix = options.prefix ?? 'frame_';
  const useCanvas = options.canvas === true;
  const canvasWidth = Math.max(1, shp.width | 0);
  const canvasHeight = Math.max(1, shp.height | 0);
  const files: string[] = [];
  const frames: ShpFrameMeta[] = [];

  for (let i = 0; i < shp.frames.length; i++) {
    const frame = shp.frames[i];
    const fw = Math.max(1, frame.header.width | 0);
    const fh = Math.max(1, frame.header.height | 0);
    const frameRgba =
      frame.header.width > 0 && frame.header.height > 0
        ? frameToRgba(frame, lut)
        : new Uint8Array(4);
    const frameImage: RgbaImage = { width: fw, height: fh, rgba: frameRgba };
    let img: RgbaImage;
    if (useCanvas) {
      img = createImage(canvasWidth, canvasHeight);
      // 逐像素贴图（透明像素不覆盖）
      const ox = frame.header.x;
      const oy = frame.header.y;
      for (let y = 0; y < fh; y++) {
        const ty = oy + y;
        if (ty < 0 || ty >= canvasHeight) continue;
        for (let x = 0; x < fw; x++) {
          const tx = ox + x;
          if (tx < 0 || tx >= canvasWidth) continue;
          const si = (y * fw + x) * 4;
          if (frameImage.rgba[si + 3] === 0) continue;
          const di = (ty * canvasWidth + tx) * 4;
          img.rgba[di] = frameImage.rgba[si];
          img.rgba[di + 1] = frameImage.rgba[si + 1];
          img.rgba[di + 2] = frameImage.rgba[si + 2];
          img.rgba[di + 3] = frameImage.rgba[si + 3];
        }
      }
    } else {
      img = frameImage;
    }

    const fileName = `${prefix}${String(i).padStart(4, '0')}.png`;
    writeFileSync(join(outDir, fileName), encodePng(img));
    files.push(join(outDir, fileName));
    frames.push({
      file: fileName,
      x: frame.header.x,
      y: frame.header.y,
      width: frame.header.width,
      height: frame.header.height,
      compression: frame.header.compression,
    });
  }

  const metadata: ShpFramesMetadata = {
    version: 1,
    canvas: useCanvas,
    width: shp.width,
    height: shp.height,
    flag: shp.flag ?? 0,
    frameCount: shp.frames.length,
    frames,
  };

  let metadataFile: string | undefined;
  if (options.metadata !== false) {
    metadataFile = join(outDir, options.metadataName ?? SHP_FRAMES_METADATA_NAME);
    writeFileSync(metadataFile, JSON.stringify(metadata, null, 2), 'utf8');
  }
  return { files, metadataFile, metadata };
}

/** 找到 alpha >= threshold 的非透明包围盒；全透明返回 null */
function findOpaqueBounds(
  img: RgbaImage,
  alphaThreshold: number
): { x: number; y: number; width: number; height: number } | null {
  let minX = img.width;
  let minY = img.height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < img.height; y++) {
    const rowBase = y * img.width * 4;
    for (let x = 0; x < img.width; x++) {
      if (img.rgba[rowBase + x * 4 + 3] >= alphaThreshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0 || maxY < 0) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

function checkU16(value: number, what: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new Error(`SHP ${what} 超出 u16 范围: ${value}`);
  }
}

/**
 * 把一组 RGBA 图像导入为 SHP。
 *
 * - 每帧自动计算非透明包围盒（trim 默认 true）→ cx/cy/x/y；
 * - 颜色量化到调色板最近色；透明像素写索引 0；
 * - 未提供调色板时用 `buildPaletteFromImages` 从图像生成。
 */
export function importImagesToShp(images: RgbaImage[], options: ShpImportOptions = {}): Shp {
  if (!Array.isArray(images) || images.length === 0) throw new Error('导入 SHP 需要至少一张图像');
  const trim = options.trim !== false;
  const alphaThreshold = options.alphaThreshold ?? 128;
  const compression = options.compression ?? 3;
  if (compression !== 0 && compression !== 1 && compression !== 2 && compression !== 3) {
    throw new Error(`SHP 压缩方式应为 0..3，实际 ${compression}`);
  }
  if (options.offsets && options.offsets.length !== images.length) {
    throw new Error(`offsets 数量 ${options.offsets.length} 与图像数量 ${images.length} 不符`);
  }

  let lut: Uint8Array;
  if (options.palette) {
    lut = resolvePaletteLut(options.palette);
  } else if (options.buildPalette === false) {
    throw new Error('未提供 palette，且 buildPalette=false');
  } else {
    const palette = buildPaletteFromImages(images, {
      alphaThreshold,
      ...options.paletteOptions,
    });
    lut = paletteToRgba(palette);
    lut[3] = 0;
  }
  const matcher = createPaletteMatcher(lut, { transparentIndex: 0 });

  const frames: ShpFrame[] = [];
  let maxRight = 0;
  let maxBottom = 0;

  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    if (!img || !Number.isInteger(img.width) || !Number.isInteger(img.height) || img.width <= 0 || img.height <= 0) {
      throw new Error(`第 ${i} 帧图像尺寸非法`);
    }
    if (img.rgba.length !== img.width * img.height * 4) {
      throw new Error(`第 ${i} 帧 RGBA 长度 ${img.rgba.length} 与 ${img.width}×${img.height} 不符`);
    }

    let bx = 0;
    let by = 0;
    let bw = img.width;
    let bh = img.height;
    if (trim) {
      const bounds = findOpaqueBounds(img, alphaThreshold);
      if (bounds) {
        bx = bounds.x;
        by = bounds.y;
        bw = bounds.width;
        bh = bounds.height;
      } else {
        // 全透明帧：1×1，避免出现 0 尺寸帧
        bw = 1;
        bh = 1;
      }
    }

    const offset = options.offsets?.[i];
    const x = offset ? offset.x : trim ? bx : 0;
    const y = offset ? offset.y : trim ? by : 0;
    checkU16(x, `第 ${i} 帧 x`);
    checkU16(y, `第 ${i} 帧 y`);
    checkU16(bw, `第 ${i} 帧宽度`);
    checkU16(bh, `第 ${i} 帧高度`);

    const pixels = new Uint8Array(bw * bh);
    for (let yy = 0; yy < bh; yy++) {
      const sy = trim ? by + yy : yy;
      if (sy >= img.height) continue;
      for (let xx = 0; xx < bw; xx++) {
        const sx = trim ? bx + xx : xx;
        if (sx >= img.width) continue;
        const si = (sy * img.width + sx) * 4;
        if (img.rgba[si + 3] < alphaThreshold) continue;
        pixels[yy * bw + xx] = matcher(img.rgba[si], img.rgba[si + 1], img.rgba[si + 2]);
      }
    }

    frames.push({
      header: {
        x,
        y,
        width: bw,
        height: bh,
        compression,
        transparent: 0,
        zero: 0,
        dataOffset: 0,
      },
      pixels,
    });
    maxRight = Math.max(maxRight, x + bw);
    maxBottom = Math.max(maxBottom, y + bh);
  }

  const width = Math.max(options.width ?? 0, maxRight, 1);
  const height = Math.max(options.height ?? 0, maxBottom, 1);
  checkU16(width, '画布宽');
  checkU16(height, '画布高');

  return { flag: options.flag ?? 0, width, height, frames };
}

/**
 * 读取一个目录下的帧图并导入为 SHP。
 *
 * 若目录存在 frames.json（且 options.metadata !== false），会：
 *   - 使用元数据里的画布尺寸；
 *   - `canvas: false`（帧图）时按元数据回填 x/y 并保持每张图的原始尺寸（trim=false）；
 *   - `canvas: true`（整画布图）时从画布图自动裁剪包围盒。
 */
export function importPngFramesFromDir(dir: string, options: ImportPngFramesOptions = {}): Shp {
  let metadata: ShpFramesMetadata | null = null;
  if (options.metadata) {
    metadata = options.metadata;
  } else if (options.metadata !== false) {
    const metaPath = join(dir, options.metadataName ?? SHP_FRAMES_METADATA_NAME);
    if (existsSync(metaPath)) {
      try {
        metadata = JSON.parse(readFileSync(metaPath, 'utf8')) as ShpFramesMetadata;
      } catch (e) {
        throw new Error(`frames.json 解析失败: ${(e as Error).message}`);
      }
    }
  }

  let fileNames: string[];
  if (metadata) {
    if (metadata.version !== 1 || !Array.isArray(metadata.frames) || metadata.frames.length === 0) {
      throw new Error('frames.json 结构非法（version/frames）');
    }
    fileNames = metadata.frames.map((f) => f.file);
  } else {
    fileNames = readdirSync(dir)
      .filter((f) => /\.(png|bmp|tga|pcx)$/i.test(f))
      .sort();
    if (fileNames.length === 0) throw new Error(`目录中没有可读图像: ${dir}`);
  }

  const images = fileNames.map((name) => readImageFile(join(dir, name)));

  // 只把 ShpImportOptions 关心的字段往下传（去掉 metadata / metadataName）
  const base: ShpImportOptions = {
    width: options.width,
    height: options.height,
    palette: options.palette,
    trim: options.trim,
    alphaThreshold: options.alphaThreshold,
    compression: options.compression,
    offsets: options.offsets,
    flag: options.flag,
    buildPalette: options.buildPalette,
    paletteOptions: options.paletteOptions,
  };

  if (!metadata) {
    return importImagesToShp(images, base);
  }
  if (metadata.frames.length !== images.length) {
    throw new Error(`frames.json 帧数 ${metadata.frames.length} 与文件数 ${images.length} 不符`);
  }
  if (metadata.canvas) {
    return importImagesToShp(images, {
      ...base,
      width: metadata.width,
      height: metadata.height,
      trim: options.trim ?? true,
    });
  }
  return importImagesToShp(images, {
    ...base,
    width: metadata.width,
    height: metadata.height,
    trim: options.trim ?? false,
    offsets: metadata.frames.map((f) => ({ x: f.x, y: f.y })),
  });
}

/** 读取 SHP + PAL 文件，把帧导出为 PNG（读盘封装） */
export function shpToPngFiles(
  shpPath: string,
  outDir: string,
  palettePath?: string,
  options: ExportShpOptions = {}
): ShpExportResult {
  const shp = decodeShp(new Uint8Array(readFileSync(shpPath)));
  let palette: Uint8Array;
  if (palettePath) {
    palette = new Uint8Array(readFileSync(palettePath));
  } else {
    palette = encodePal(createDefaultPalette());
  }
  return exportShpFramesToPng(shp, palette, outDir, options);
}

/** 读取单张图片，导入为 1 帧 SHP；可选直接写文件 */
export function importPngAsShp(imagePath: string, options: ImportPngOptions = {}): Shp {
  const image = readImageFile(imagePath);
  let palette = options.palette;
  if (!palette && options.palettePath) {
    palette = new Uint8Array(readFileSync(options.palettePath));
  }
  const shp = importImagesToShp([image], {
    width: options.width,
    height: options.height,
    palette,
    trim: options.trim,
    alphaThreshold: options.alphaThreshold,
    compression: options.compression,
    offsets: options.offsets,
    flag: options.flag,
    buildPalette: options.buildPalette,
  });
  if (options.outPath) {
    saveShpFile(options.outPath, shp, { compression: options.compression ?? 3 });
  }
  return shp;
}

// ---------------------------------------------------------------------------
// 调色板生成（中位切分）
// ---------------------------------------------------------------------------

interface ColorCount {
  r: number;
  g: number;
  b: number;
  count: number;
}

interface ColorBox {
  colors: ColorCount[];
  count: number;
}

function boxRange(box: ColorBox): { channel: 0 | 1 | 2; range: number } {
  let minR = 255;
  let maxR = 0;
  let minG = 255;
  let maxG = 0;
  let minB = 255;
  let maxB = 0;
  for (const c of box.colors) {
    if (c.r < minR) minR = c.r;
    if (c.r > maxR) maxR = c.r;
    if (c.g < minG) minG = c.g;
    if (c.g > maxG) maxG = c.g;
    if (c.b < minB) minB = c.b;
    if (c.b > maxB) maxB = c.b;
  }
  const rr = maxR - minR;
  const rg = maxG - minG;
  const rb = maxB - minB;
  if (rr >= rg && rr >= rb) return { channel: 0, range: rr };
  if (rg >= rb) return { channel: 1, range: rg };
  return { channel: 2, range: rb };
}

function splitBox(box: ColorBox): [ColorBox, ColorBox] {
  const { channel } = boxRange(box);
  const sorted = box.colors.slice().sort((a, b) => {
    const va = channel === 0 ? a.r : channel === 1 ? a.g : a.b;
    const vb = channel === 0 ? b.r : channel === 1 ? b.g : b.b;
    return va - vb;
  });
  let acc = 0;
  let splitIndex = 0;
  for (; splitIndex < sorted.length - 1; splitIndex++) {
    acc += sorted[splitIndex].count;
    if (acc * 2 >= box.count) break;
  }
  const left = sorted.slice(0, splitIndex + 1);
  const right = sorted.slice(splitIndex + 1);
  const sum = (arr: ColorCount[]): number => arr.reduce((s, c) => s + c.count, 0);
  return [
    { colors: left, count: sum(left) },
    { colors: right, count: sum(right) },
  ];
}

function boxAverage(box: ColorBox): [number, number, number] {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (const c of box.colors) {
    r += c.r * c.count;
    g += c.g * c.count;
    b += c.b * c.count;
    n += c.count;
  }
  if (n === 0) return [0, 0, 0];
  return [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
}

/**
 * 从一组 RGBA 图像生成 256 色 PAL（前 `reserved` 槽保留，索引 0 透明）。
 *
 * - 唯一色数不超过可用槽位时精确收录（按出现次数降序），无量化损失；
 * - 否则用中位切分压缩到最多 240 色。
 */
export function buildPaletteFromImages(images: RgbaImage[], options: BuildPaletteOptions = {}): Palette {
  if (!Array.isArray(images) || images.length === 0) throw new Error('生成调色板需要至少一张图像');
  const maxColors = Math.max(1, Math.min(256, options.maxColors ?? 256));
  const reserved = Math.max(1, Math.min(255, options.reserved ?? 16));
  const available = Math.max(1, Math.min(256 - reserved, maxColors > reserved ? maxColors - reserved : 1));
  const alphaThreshold = options.alphaThreshold ?? 128;

  const hist = new Map<number, number>();
  for (const img of images) {
    if (!img || img.width <= 0 || img.height <= 0) continue;
    const pixelCount = img.width * img.height;
    for (let i = 0; i < pixelCount; i++) {
      const o = i * 4;
      if (img.rgba[o + 3] < alphaThreshold) continue;
      const key = (img.rgba[o] << 16) | (img.rgba[o + 1] << 8) | img.rgba[o + 2];
      hist.set(key, (hist.get(key) ?? 0) + 1);
    }
  }

  const entries: ColorCount[] = [];
  for (const [key, count] of hist) {
    entries.push({ r: (key >>> 16) & 0xff, g: (key >>> 8) & 0xff, b: key & 0xff, count });
  }
  entries.sort((a, b) => b.count - a.count);

  let colors: Array<[number, number, number]>;
  if (entries.length === 0) {
    colors = [];
  } else if (entries.length <= available) {
    colors = entries.map((e) => [e.r, e.g, e.b]);
  } else {
    const boxes: ColorBox[] = [{ colors: entries, count: entries.reduce((s, e) => s + e.count, 0) }];
    while (boxes.length < available) {
      let bestIndex = -1;
      let bestScore = 0;
      for (let i = 0; i < boxes.length; i++) {
        if (boxes[i].colors.length <= 1) continue;
        const { range } = boxRange(boxes[i]);
        if (range <= 0) continue;
        const score = range * boxes[i].count;
        if (score > bestScore) {
          bestScore = score;
          bestIndex = i;
        }
      }
      if (bestIndex < 0) break;
      const [left, right] = splitBox(boxes[bestIndex]);
      if (left.colors.length === 0 || right.colors.length === 0) break;
      boxes.splice(bestIndex, 1, left, right);
    }
    boxes.sort((a, b) => b.count - a.count);
    colors = boxes.map(boxAverage);
  }

  const raw = new Uint8Array(768);
  const rgb6: Array<[number, number, number]> = new Array(256);
  for (let i = 0; i < 256; i++) {
    let r = 0;
    let g = 0;
    let b = 0;
    if (i >= reserved) {
      const c = colors[i - reserved];
      if (c) {
        r = c[0];
        g = c[1];
        b = c[2];
      }
    }
    const r6 = shrink8to6(r);
    const g6 = shrink8to6(g);
    const b6 = shrink8to6(b);
    rgb6[i] = [r6, g6, b6];
    raw[i * 3] = r6;
    raw[i * 3 + 1] = g6;
    raw[i * 3 + 2] = b6;
  }
  return { raw, rgb6 };
}
