/**
 * 像素化后处理 —— 把 AI 生成的「照片感/插画感」图变成「像素画」
 *
 * 为什么需要：
 *   AI 图有连续渐变和抗锯齿边缘，直接量化成 256 色会"脏糊"。
 *   RA2 素材是手工像素画：有限色阶、硬边、深色轮廓、抖动颗粒。
 *
 * 四道工序（顺序重要）：
 *   1. 色阶量化（posterize）  —— 把连续渐变压成 N 个色阶
 *   2. 边缘硬化（alpha 二值化）—— 去掉抗锯齿的半透明过渡
 *   3. 轮廓描边（outline）     —— 在 alpha 边缘外侧画 1px 深色边（RA2 单位的标志性特征）
 *   4. 抖动（dither）         —— Bayer 4×4，制造"颗粒感"
 *
 * 可选最后一步：量化到指定调色板（256 色限制）。
 */

import { RgbaImage } from '../formats/image';

export interface PixelizeOptions {
  /** 色阶数（2-64，默认 12）；数值越小越"像素" */
  levels?: number;
  /** 边缘硬化：把半透明像素二值化，去掉抗锯齿 */
  hardenAlpha?: boolean;
  /** alpha 阈值（默认 128） */
  alphaThreshold?: number;
  /** 是否描边 */
  outline?: boolean;
  /** 描边颜色（默认接近黑） */
  outlineColor?: [number, number, number];
  /** 描边宽度（1-3，默认 1） */
  outlineWidth?: number;
  /** 描边透明度（0-255，默认 255） */
  outlineAlpha?: number;
  /** 是否加抖动 */
  dithering?: boolean;
  /** 抖动强度（0-1，默认 0.5） */
  ditherAmount?: number;
  /** 可选：量化到指定 RGBA 调色板（长度须为 256*4） */
  palette?: Uint8Array | null;
}

export interface PixelizeResult {
  image: RgbaImage;
  stats: {
    /** 处理前后不同颜色数 */
    colorsBefore: number;
    colorsAfter: number;
    /** 处理前后半透明像素数 */
    semiAlphaBefore: number;
    semiAlphaAfter: number;
    /** 描边新增的像素数 */
    outlinePixels: number;
  };
}

const BAYER_4X4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];

/** 统计不同颜色数与半透明像素数 */
function countStats(rgba: Uint8Array): { colors: number; semi: number } {
  const set = new Set<number>();
  let semi = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3];
    if (a === 0) continue;
    if (a > 0 && a < 255) semi++;
    set.add((rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2]);
  }
  return { colors: set.size, semi };
}

/** 色阶量化：把 0-255 压成 N 个台阶 */
function posterize(v: number, levels: number): number {
  if (levels <= 1) return v;
  const step = 255 / (levels - 1);
  return Math.round(Math.round(v / step) * step);
}

/** RGB → HSL（h 0-360, s/l 0-1） */
function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
  else if (max === gn) h = ((bn - rn) / d + 2) * 60;
  else h = ((rn - gn) / d + 4) * 60;
  return [h, s, l];
}

/** HSL → RGB */
function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (pp: number, qq: number, t: number): number => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return pp + (qq - pp) * 6 * tt;
    if (tt < 1 / 2) return qq;
    if (tt < 2 / 3) return pp + (qq - pp) * (2 / 3 - tt) * 6;
    return pp;
  };
  const hn = h / 360;
  return [
    Math.round(hue2rgb(p, q, hn + 1 / 3) * 255),
    Math.round(hue2rgb(p, q, hn) * 255),
    Math.round(hue2rgb(p, q, hn - 1 / 3) * 255),
  ];
}

/**
 * 主处理函数
 */
export function pixelize(img: RgbaImage, opts: PixelizeOptions = {}): PixelizeResult {
  const w = img.width;
  const h = img.height;
  const levels = Math.max(2, Math.min(64, Math.round(opts.levels ?? 12)));
  const harden = opts.hardenAlpha !== false;
  const alphaThreshold = Math.max(1, Math.min(254, Math.round(opts.alphaThreshold ?? 128)));
  const doOutline = opts.outline !== false;
  const outlineColor = opts.outlineColor ?? [16, 16, 16];
  const outlineWidth = Math.max(1, Math.min(3, Math.round(opts.outlineWidth ?? 1)));
  const outlineAlpha = Math.max(0, Math.min(255, Math.round(opts.outlineAlpha ?? 255)));
  const doDither = opts.dithering !== false;
  const ditherAmount = Math.max(0, Math.min(1, opts.ditherAmount ?? 0.5));
  const palette = opts.palette ?? null;

  const before = countStats(img.rgba);
  const src = img.rgba;
  const out = new Uint8Array(src.length);

  // ---------- 1) 色阶量化 + 抖动 ----------
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const a = src[i + 3];
      if (a === 0) {
        out[i + 3] = 0;
        continue;
      }
      // 抖动偏置只作用在**亮度**上（保持色相不跳，避免出现彩色噪点）
      const bias = doDither
        ? (BAYER_4X4[y % 4][x % 4] / 16 - 0.5) * (1 / (levels - 1)) * ditherAmount
        : 0;
      const [hue, sat, lum] = rgbToHsl(src[i], src[i + 1], src[i + 2]);
      const newLum = Math.max(0, Math.min(1, lum + bias));
      const quantLum = posterize(newLum * 255, levels) / 255;
      // 色相/饱和度也量化，否则 HSL 浮点误差会让色数不降反增
      const quantHue = Math.round(hue / 15) * 15;
      const quantSat = Math.round(sat * 7) / 7;
      const [r2, g2, b2] = hslToRgb(quantHue, quantSat, quantLum);
      out[i] = r2;
      out[i + 1] = g2;
      out[i + 2] = b2;
      out[i + 3] = a;
    }
  }

  // ---------- 2) 边缘硬化（alpha 二值化）----------
  if (harden) {
    for (let i = 0; i < out.length; i += 4) {
      const a = out[i + 3];
      if (a === 0 || a === 255) continue;
      if (a >= alphaThreshold) {
        out[i + 3] = 255;
      } else {
        out[i + 3] = 0;
        out[i] = 0;
        out[i + 1] = 0;
        out[i + 2] = 0;
      }
    }
  }

  // ---------- 3) 轮廓描边 ----------
  // 做法：先复制一份快照，然后对每个"透明但附近有不透明"的像素染成描边色
  let outlinePixels = 0;
  if (doOutline) {
    for (let pass = 0; pass < outlineWidth; pass++) {
      const snapshot = new Uint8Array(out); // 每轮基于上一轮结果扩边
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          if (snapshot[i + 3] !== 0) continue; // 已不透明，跳过
          // 检查 4 邻域是否有不透明像素
          let nearOpaque = false;
          for (let dy = -1; dy <= 1 && !nearOpaque; dy++) {
            for (let dx = -1; dx <= 1 && !nearOpaque; dx++) {
              if (dx === 0 && dy === 0) continue;
              const nx = x + dx;
              const ny = y + dy;
              if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
              const ni = (ny * w + nx) * 4;
              if (snapshot[ni + 3] > 0) nearOpaque = true;
            }
          }
          if (nearOpaque) {
            out[i] = outlineColor[0];
            out[i + 1] = outlineColor[1];
            out[i + 2] = outlineColor[2];
            out[i + 3] = outlineAlpha;
            outlinePixels++;
          }
        }
      }
    }
  }

  // ---------- 4) 可选：量化到指定调色板 ----------
  if (palette && palette.length >= 256 * 4) {
    for (let i = 0; i < out.length; i += 4) {
      if (out[i + 3] === 0) continue;
      const r = out[i];
      const g = out[i + 1];
      const b = out[i + 2];
      let best = 0;
      let bestDist = Infinity;
      // 跳过索引 0（透明色）
      for (let k = 1; k < 256; k++) {
        const pi = k * 4;
        const dr = r - palette[pi];
        const dg = g - palette[pi + 1];
        const db = b - palette[pi + 2];
        const d = dr * dr + dg * dg + db * db;
        if (d < bestDist) {
          bestDist = d;
          best = k;
        }
      }
      const pi = best * 4;
      out[i] = palette[pi];
      out[i + 1] = palette[pi + 1];
      out[i + 2] = palette[pi + 2];
    }
  }

  const result: RgbaImage = { width: w, height: h, rgba: out };
  const after = countStats(out);

  return {
    image: result,
    stats: {
      colorsBefore: before.colors,
      colorsAfter: after.colors,
      semiAlphaBefore: before.semi,
      semiAlphaAfter: after.semi,
      outlinePixels,
    },
  };
}

/** 预设：小单位（32-48px） */
export const PRESET_SMALL_UNIT: PixelizeOptions = {
  levels: 8,
  hardenAlpha: true,
  alphaThreshold: 128,
  outline: true,
  outlineColor: [16, 16, 16],
  outlineWidth: 1,
  dithering: true,
  ditherAmount: 0.6,
};

/** 预设：中等单位（48-96px） */
export const PRESET_MEDIUM_UNIT: PixelizeOptions = {
  levels: 12,
  hardenAlpha: true,
  alphaThreshold: 128,
  outline: true,
  outlineColor: [16, 16, 16],
  outlineWidth: 1,
  dithering: true,
  ditherAmount: 0.45,
};

/** 预设：建筑/大物体（96px+） */
export const PRESET_BUILDING: PixelizeOptions = {
  levels: 16,
  hardenAlpha: true,
  alphaThreshold: 128,
  outline: true,
  outlineColor: [12, 12, 12],
  outlineWidth: 1,
  dithering: true,
  ditherAmount: 0.3,
};
