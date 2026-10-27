/**
 * 渲染帧 → SHP 精灵
 *
 * 提供两级能力：
 *   - rgbaToIndexed：RGBA 渲染图 → 调色板索引（索引 0 = 透明），供自定义拼帧
 *   - imagesToShp：多张 RGBA 帧 → Shp 对象（自动计算每帧 x/y/cx/cy 包围盒），
 *     可直接交给 src/formats/shp.ts 的 encodeShp / saveShpFile 写出
 *   - renderVxlToShp：VXL + HVA → 8 方向 → 一个 SHP 的完整链路
 *
 * 说明：RA2 SHP 的帧头 x/y 是帧（裁掉透明边后的子图）在画布中的左上角偏移，
 * 因此同一组 8 方向帧必须共用同一画布尺寸与模型中心，否则转向时会抖动。
 * render.ts 的 renderVxlDirections 已经保证这一点；imagesToShp 会按画布中心
 * 对齐不同尺寸的输入图。
 */

import type { Shp, ShpFrame } from '../formats/shp';
import type { Hva } from '../formats/hva';
import type { Vxl } from '../formats/vxl';
import {
  ensureRgbaPalette,
  renderVxlDirections,
  type RenderDirectionsOptions,
  type RgbaImage,
} from './render';

// ---------------------------------------------------------------------------
// RGBA → 调色板索引
// ---------------------------------------------------------------------------

export interface RgbaToIndexedOptions {
  /** alpha 低于该值视为透明，默认 128 */
  alphaThreshold?: number;
}

/**
 * 把 RGBA 图逐像素映射到最近的调色板索引。
 * 透明像素（alpha < alphaThreshold）输出索引 0；不透明像素不会选中索引 0。
 *
 * @param palette 1024 字节 RGBA LUT（paletteToRgba 产物），也兼容 768 字节 PAL
 */
export function rgbaToIndexed(
  img: RgbaImage,
  palette: Uint8Array,
  opts: RgbaToIndexedOptions = {}
): Uint8Array {
  const lut = ensureRgbaPalette(palette);
  const rawThreshold = opts.alphaThreshold;
  const threshold =
    typeof rawThreshold === 'number' && Number.isFinite(rawThreshold) ? rawThreshold : 128;
  const n = img.width * img.height;
  const out = new Uint8Array(n);

  // 预先收集不透明调色板项（跳过索引 0 与 alpha 不足项）
  const cand: number[] = [];
  for (let i = 1; i < 256; i++) {
    if (lut[i * 4 + 3] >= threshold) cand.push(i);
  }
  if (cand.length === 0) return out;

  // 颜色 → 索引缓存（渲染图颜色数通常远小于像素数）
  const cache = new Map<number, number>();
  const cachedNearest = (r: number, g: number, b: number): number => {
    const key = (r << 16) | (g << 8) | b;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    let best = cand[0];
    let bestDist = Infinity;
    for (let ci = 0; ci < cand.length; ci++) {
      const p = cand[ci] * 4;
      const dr = r - lut[p];
      const dg = g - lut[p + 1];
      const db = b - lut[p + 2];
      // 人眼对绿色更敏感：使用 2/4/3 权重
      const dist = dr * dr * 2 + dg * dg * 4 + db * db * 3;
      if (dist < bestDist) {
        bestDist = dist;
        best = cand[ci];
        if (dist === 0) break;
      }
    }
    cache.set(key, best);
    return best;
  };

  const rgba = img.rgba;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    if (rgba[o + 3] < threshold) continue;
    out[i] = cachedNearest(rgba[o], rgba[o + 1], rgba[o + 2]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// RGBA 帧 → SHP
// ---------------------------------------------------------------------------

export interface ImagesToShpOptions extends RgbaToIndexedOptions {
  /** 画布宽，默认取所有帧的最大宽度 */
  canvasWidth?: number;
  /** 画布高，默认取所有帧的最大高度 */
  canvasHeight?: number;
  /** 写入帧头的压缩方式（encodeShp 会按自己的选项覆盖），默认 3（RLE-Zero） */
  compression?: 0 | 1 | 2 | 3;
  /** 帧头透明色，默认 0 */
  transparent?: number;
}

interface AlphaBBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 计算 alpha≥threshold 像素的包围盒，全透明返回 null */
export function alphaBBox(img: RgbaImage, alphaThreshold = 128): AlphaBBox | null {
  const { width, height, rgba } = img;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    let o = (y * width) * 4 + 3;
    for (let x = 0; x < width; x++, o += 4) {
      if (rgba[o] >= alphaThreshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

/**
 * 把若干 RGBA 帧打包成 SHP 对象（尚未编码为字节）。
 *
 * - 画布尺寸默认取所有帧的最大尺寸；也可以显式指定。
 * - 每帧自动计算不透明区域包围盒，仅把包围盒内的像素写入帧数据。
 * - 帧头 x/y = 包围盒在画布中的位置；不同尺寸的输入图按画布中心对齐。
 * - 全透明帧写 1×1 透明像素，保证 cx/cy 非 0。
 */
export function imagesToShp(
  images: RgbaImage[],
  palette: Uint8Array,
  opts: ImagesToShpOptions = {}
): Shp {
  if (images.length === 0) throw new Error('imagesToShp: 至少需要 1 帧');
  const lut = ensureRgbaPalette(palette);
  const rawThreshold = opts.alphaThreshold;
  const threshold =
    typeof rawThreshold === 'number' && Number.isFinite(rawThreshold) ? rawThreshold : 128;
  const compression = opts.compression ?? 3;
  const transparent = opts.transparent ?? 0;

  let canvasWidth = Number.isFinite(opts.canvasWidth) ? Math.floor(opts.canvasWidth as number) : 0;
  let canvasHeight = Number.isFinite(opts.canvasHeight) ? Math.floor(opts.canvasHeight as number) : 0;
  if (canvasWidth <= 0) for (const img of images) canvasWidth = Math.max(canvasWidth, img.width);
  if (canvasHeight <= 0) for (const img of images) canvasHeight = Math.max(canvasHeight, img.height);
  canvasWidth = Math.max(1, canvasWidth);
  canvasHeight = Math.max(1, canvasHeight);

  const frames: ShpFrame[] = [];
  for (const img of images) {
    const indexed = rgbaToIndexed(img, lut, { alphaThreshold: threshold });
    const box = alphaBBox(img, threshold);
    if (!box) {
      frames.push({
        header: {
          x: Math.max(0, Math.floor((canvasWidth - 1) / 2)),
          y: Math.max(0, Math.floor((canvasHeight - 1) / 2)),
          width: 1,
          height: 1,
          compression,
          transparent,
          zero: 0,
          dataOffset: 0,
        },
        pixels: new Uint8Array(1),
      });
      continue;
    }

    const cx = Math.min(box.width, canvasWidth);
    const cy = Math.min(box.height, canvasHeight);
    const baseX = Math.floor((canvasWidth - img.width) / 2) + box.x;
    const baseY = Math.floor((canvasHeight - img.height) / 2) + box.y;
    const x = Math.max(0, Math.min(canvasWidth - cx, baseX));
    const y = Math.max(0, Math.min(canvasHeight - cy, baseY));

    const pixels = new Uint8Array(cx * cy);
    for (let row = 0; row < cy; row++) {
      const src = (box.y + row) * img.width + box.x;
      pixels.set(indexed.subarray(src, src + cx), row * cx);
    }

    frames.push({
      header: {
        x,
        y,
        width: cx,
        height: cy,
        compression,
        transparent,
        zero: 0,
        dataOffset: 0,
      },
      pixels,
    });
  }

  return { flag: 0, width: canvasWidth, height: canvasHeight, frames };
}

// ---------------------------------------------------------------------------
// VXL → 8 方向 SHP
// ---------------------------------------------------------------------------

export interface RenderVxlToShpOptions extends RenderDirectionsOptions, ImagesToShpOptions {
  /** 是否返回方向名称列表（默认不返回） */
  withMeta?: boolean;
}

/**
 * 一站式：VXL（+ 可选 HVA）→ 渲染 8 方向 → 打包成 SHP。
 *
 * @example
 * const palette = paletteToRgba(parsePalFile('unittem.pal'));
 * const shp = renderVxlToShp(vxl, hva, palette, { hvaFrame: 0, scale: 2 });
 * saveShpFile('xv-24.shp', shp);
 */
export function renderVxlToShp(
  vxl: Vxl,
  hva: Hva | null,
  palette?: Uint8Array | null,
  opts: RenderVxlToShpOptions = {}
): Shp {
  const lut = ensureRgbaPalette(palette);
  const images = renderVxlDirections(vxl, {
    ...opts,
    hva,
    palette: lut,
  });
  return imagesToShp(images, lut, opts);
}

/** imagesToShp 的别名（语义更直观） */
export const framesToShp = imagesToShp;

export interface RenderVxlAnimationOptions extends RenderVxlToShpOptions {
  /** 要渲染的 HVA 帧数（默认 = HVA 实际帧数） */
  frameCount?: number;
}

export interface RenderVxlAnimationResult {
  shp: Shp;
  /** 每个方向的动画帧数 */
  frameCount: number;
  /** 方向数（固定 8） */
  directionCount: number;
  /** SHP 总帧数 = frameCount × directionCount */
  totalFrames: number;
}

/**
 * VXL + HVA → **整段动画** × 8 方向 → 一个 SHP。
 *
 * 帧顺序按 RA2 约定：**方向优先**（方向 0 的全部帧、方向 1 的全部帧 ……），
 * 每个方向内是 HVA 的时间序列。art.ini 里对应 `Facings=8` 的单位动画。
 *
 * 与 renderVxlToShp（只渲染单帧的 8 方向）不同，这个函数会遍历 HVA 所有帧；
 * 所有帧共用同一画布尺寸与模型中心（imagesToShp 按画布中心对齐），避免转向/播放时抖动。
 */
export function renderVxlAnimationToShp(
  vxl: Vxl,
  hva: Hva,
  palette?: Uint8Array | null,
  opts: RenderVxlAnimationOptions = {}
): RenderVxlAnimationResult {
  const lut = ensureRgbaPalette(palette);
  const wanted = Math.floor(opts.frameCount ?? hva.frames.length);
  const frameCount = Math.max(1, Math.min(512, Number.isFinite(wanted) ? wanted : hva.frames.length));
  // 逐方向收集：perDirection[d] = 该方向所有帧图
  const perDirection: RgbaImage[][] = [[], [], [], [], [], [], [], []];
  for (let fi = 0; fi < frameCount; fi++) {
    const dirs = renderVxlDirections(vxl, {
      ...opts,
      hva,
      hvaFrame: fi,
      palette: lut,
    });
    for (let d = 0; d < dirs.length && d < 8; d++) {
      perDirection[d].push(dirs[d]);
    }
  }
  const flat: RgbaImage[] = [];
  for (let d = 0; d < 8; d++) {
    for (const img of perDirection[d]) flat.push(img);
  }
  const shp = imagesToShp(flat, lut, opts);
  return {
    shp,
    frameCount,
    directionCount: 8,
    totalFrames: flat.length,
  };
}
