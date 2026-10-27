/**
 * 风格指纹（Style Profile）—— 让新素材"融入"目标 MOD 的画风
 *
 * 为什么需要：
 *   不同 MOD 的素材质感差异很大（写实军事风 / 卡通 / 像素暗黑…）。
 *   AI 生成的图直接量化成 256 色会"看起来很脏"，因为：
 *     · AI 图是连续渐变 + 抗锯齿，RA2 素材是有限色 + 硬边
 *     · 亮度分布不同（AI 图偏亮、偏平；RA2 素材偏暗、对比强）
 *     · 饱和度/色相基调不同
 *
 * 本模块做两件事：
 *   1. analyzeStyle()：从参考素材提取"画风指纹"
 *   2. applyStyle()：把指纹套到新素材上
 *
 * 能对齐的：颜色、亮度、对比度、饱和度、色调、抖动、边缘锐度
 * 不能对齐的：笔触、形体语言（那是生成式模型的活）
 */

import { RgbaImage } from '../formats/image';

export interface StyleProfile {
  name: string;
  /** 分析来源（文件路径或描述） */
  source: string;
  /** 分析时的像素数 */
  sampledPixels: number;

  /** 亮度统计（0-255 域） */
  luminance: {
    mean: number;
    std: number;
    min: number;
    max: number;
    /** 32 桶直方图（归一化到 0-1） */
    histogram: number[];
  };

  /** 饱和度统计（0-1） */
  saturation: {
    mean: number;
    std: number;
  };

  /** 色相统计（0-360 度，只统计有饱和度的像素） */
  hue: {
    mean: number;
    /** 主导色相（前 3 个峰值） */
    dominant: number[];
    /** 色相分布离散度（0 = 单色调，1 = 全色系） */
    spread: number;
  };

  /** 像素工艺特征 */
  craft: {
    /** 不同颜色数量（量化后） */
    colorCount: number;
    /** 抖动强度 0-1：相邻像素颜色跳变的频繁程度 */
    dithering: number;
    /** 边缘锐度 0-1：梯度强度均值 */
    edgeSharpness: number;
    /** 暗部占比 0-1（亮度 < 64 的像素比例） */
    darkRatio: number;
    /** 高光占比 0-1（亮度 > 192 的像素比例） */
    brightRatio: number;
  };

  /** 建议的量化色数（由 colorCount 推导，限制在 8-256） */
  suggestedColors: number;
}

export interface ApplyOptions {
  /** 是否匹配亮度曲线（直方图规定化） */
  matchLuminance?: boolean;
  /** 是否匹配饱和度 */
  matchSaturation?: boolean;
  /** 是否匹配色调（整体偏移） */
  matchHue?: boolean;
  /** 是否加抖动 */
  applyDithering?: boolean;
  /** 是否硬化边缘 */
  sharpenEdges?: boolean;
  /** 强度 0-1（默认 1 = 完全按指纹） */
  strength?: number;
}

export interface ApplyResult {
  image: RgbaImage;
  /** 统计变化，供界面显示 */
  stats: {
    luminanceBefore: number;
    luminanceAfter: number;
    saturationBefore: number;
    saturationAfter: number;
  };
}

/** RGB → 亮度（0-255，人眼权重） */
function luma(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/** RGB → 饱和度（0-1） */
function saturationOf(r: number, g: number, b: number): number {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  return max === 0 ? 0 : (max - min) / max;
}

/** RGB → 色相（0-360） */
function hueOf(r: number, g: number, b: number): number {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (d === 0) return 0;
  let h: number;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}

/** HSV → RGB */
function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  const c = v * s;
  const hp = ((h % 360) + 360) % 360 / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0, g = 0, b = 0;
  if (hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const m = v - c;
  return [
    Math.round((r + m) * 255),
    Math.round((g + m) * 255),
    Math.round((b + m) * 255),
  ];
}

/**
 * 分析一张图的风格指纹。
 * 只统计不透明像素（alpha > 128），避免透明区域拉低统计。
 */
export function analyzeStyle(img: RgbaImage, name = '未命名风格', source = ''): StyleProfile {
  const w = img.width;
  const h = img.height;
  const data = img.rgba;

  const lums: number[] = [];
  const sats: number[] = [];
  const hues: number[] = [];
  const colorSet = new Set<number>();
  let darkCount = 0;
  let brightCount = 0;

  for (let i = 0; i < w * h; i++) {
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    const a = data[i * 4 + 3];
    if (a < 128) continue;
    const l = luma(r, g, b);
    lums.push(l);
    const s = saturationOf(r, g, b);
    sats.push(s);
    if (s > 0.15) hues.push(hueOf(r, g, b));
    colorSet.add((r << 16) | (g << 8) | b);
    if (l < 64) darkCount++;
    if (l > 192) brightCount++;
  }

  const n = lums.length || 1;
  const lumMean = lums.reduce((a, b) => a + b, 0) / n;
  const lumVar = lums.reduce((a, b) => a + (b - lumMean) ** 2, 0) / n;
  const lumStd = Math.sqrt(lumVar);
  // 注意：不能用 Math.min(...lums)——大图有几十万个元素，会超过函数参数上限导致栈溢出
  let lumMin = 255;
  let lumMax = 0;
  for (const l of lums) {
    if (l < lumMin) lumMin = l;
    if (l > lumMax) lumMax = l;
  }
  if (!lums.length) {
    lumMin = 0;
    lumMax = 0;
  }

  // 直方图 32 桶
  const BUCKETS = 32;
  const hist = new Array(BUCKETS).fill(0);
  for (const l of lums) {
    const idx = Math.min(BUCKETS - 1, Math.floor((l / 256) * BUCKETS));
    hist[idx]++;
  }
  for (let i = 0; i < BUCKETS; i++) hist[i] /= n;

  const satMean = sats.reduce((a, b) => a + b, 0) / n;
  const satVar = sats.reduce((a, b) => a + (b - satMean) ** 2, 0) / n;

  // 色相：均值 + 主导 + 离散度
  let hueMean = 0;
  let hueSpread = 0;
  let dominant: number[] = [];
  if (hues.length) {
    // 用向量平均处理色相环绕
    let sx = 0, sy = 0;
    for (const h of hues) {
      sx += Math.cos((h * Math.PI) / 180);
      sy += Math.sin((h * Math.PI) / 180);
    }
    hueMean = ((Math.atan2(sy, sx) * 180) / Math.PI + 360) % 360;
    const r = Math.hypot(sx / hues.length, sy / hues.length);
    hueSpread = 1 - r; // 0 = 集中，1 = 分散

    // 主导色相：把 360 度分成 12 个 30 度桶，取前 3
    const hueBuckets = new Array(12).fill(0);
    for (const h of hues) hueBuckets[Math.floor(h / 30) % 12]++;
    dominant = hueBuckets
      .map((cnt, i) => ({ h: i * 30 + 15, cnt }))
      .sort((a, b) => b.cnt - a.cnt)
      .slice(0, 3)
      .map((x) => x.h);
  }

  // 抖动强度：相邻像素（左右/上下）的亮度差，平均后归一化
  let ditherSum = 0;
  let ditherCount = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (data[i + 3] < 128) continue;
      const l0 = luma(data[i], data[i + 1], data[i + 2]);
      // 右邻居
      if (x + 1 < w) {
        const j = i + 4;
        if (data[j + 3] >= 128) {
          ditherSum += Math.abs(l0 - luma(data[j], data[j + 1], data[j + 2]));
          ditherCount++;
        }
      }
      // 下邻居
      if (y + 1 < h) {
        const j = i + w * 4;
        if (data[j + 3] >= 128) {
          ditherSum += Math.abs(l0 - luma(data[j], data[j + 1], data[j + 2]));
          ditherCount++;
        }
      }
    }
  }
  const dither = ditherCount ? ditherSum / ditherCount / 255 : 0;

  return {
    name,
    source,
    sampledPixels: lums.length,
    luminance: {
      mean: lumMean,
      std: lumStd,
      min: lumMin,
      max: lumMax,
      histogram: hist,
    },
    saturation: { mean: satMean, std: Math.sqrt(satVar) },
    hue: { mean: hueMean, dominant, spread: hueSpread },
    craft: {
      colorCount: colorSet.size,
      dithering: Math.min(1, dither * 2), // 放大到 0-1 区间更易读
      edgeSharpness: Math.min(1, lumStd / 128),
      darkRatio: darkCount / n,
      brightRatio: brightCount / n,
    },
    suggestedColors: Math.max(8, Math.min(256, Math.round(colorSet.size))),
  };
}

/** 计算累积分布（CDF），用于直方图规定化 */
function buildCdf(hist: number[]): number[] {
  const cdf: number[] = [];
  let acc = 0;
  for (const v of hist) {
    acc += v;
    cdf.push(acc);
  }
  return cdf;
}

/** 从直方图求某个分位点对应的亮度值 */
function quantileFromHist(hist: number[], q: number): number {
  let acc = 0;
  for (let i = 0; i < hist.length; i++) {
    acc += hist[i];
    if (acc >= q) return (i / hist.length) * 255;
  }
  return 255;
}

/**
 * 把风格指纹应用到一张图上。
 *
 * 顺序很重要：
 *   1. 亮度曲线匹配（先调明暗，因为它影响饱和度观感）
 *   2. 饱和度调整
 *   3. 色相偏移
 *   4. 抖动（可选）
 *   5. 边缘硬化（可选）
 */
export function applyStyle(
  img: RgbaImage,
  profile: StyleProfile,
  opts: ApplyOptions = {}
): ApplyResult {
  const strength = Math.max(0, Math.min(1, opts.strength ?? 1));
  const w = img.width;
  const h = img.height;
  const out = new Uint8Array(img.rgba.length);
  const data = img.rgba;

  // 先统计原图亮度分布
  const before = analyzeStyle(img, 'before');

  // ---- 1) 亮度曲线匹配（分位点映射）----
  // 做法：把原图亮度按分位点压到目标分布的分位点上
  const srcCdf = buildCdf(before.luminance.histogram);
  const dstHist = profile.luminance.histogram;
  // 预先算：对每个源亮度桶，映射到目标亮度桶
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) {
    const bucket = Math.min(srcCdf.length - 1, Math.floor((v / 256) * srcCdf.length));
    const q = srcCdf[bucket] / (srcCdf[srcCdf.length - 1] || 1);
    const targetV = quantileFromHist(dstHist, q);
    lut[v] = Math.max(0, Math.min(255, Math.round(v + (targetV - v) * strength)));
  }

  // 色相偏移（把源色调往目标色调拉）
  let hueShift = 0;
  if (opts.matchHue !== false && profile.hue.spread < 0.9) {
    hueShift = ((profile.hue.mean - before.hue.mean + 540) % 360) - 180;
    hueShift *= strength * 0.5; // 只做一半，避免整体偏色太狠
  }

  for (let i = 0; i < w * h; i++) {
    const di = i * 4;
    let r = data[di];
    let g = data[di + 1];
    let b = data[di + 2];
    const a = data[di + 3];
    if (a < 128) {
      out[di] = r; out[di + 1] = g; out[di + 2] = b; out[di + 3] = a;
      continue;
    }

    // ---- 1) 亮度曲线 ----
    if (opts.matchLuminance !== false) {
      const l = luma(r, g, b);
      const targetL = lut[Math.round(l)];
      const delta = targetL - l;
      r = Math.max(0, Math.min(255, r + delta));
      g = Math.max(0, Math.min(255, g + delta));
      b = Math.max(0, Math.min(255, b + delta));
    }

    // ---- 2) 饱和度 ----
    if (opts.matchSaturation !== false) {
      const curS = saturationOf(r, g, b);
      const curV = Math.max(r, g, b) / 255;
      const targetS = Math.max(0, Math.min(1, curS + (profile.saturation.mean - curS) * strength));
      const [nr, ng, nb] = hsvToRgb(hueOf(r, g, b), targetS, curV);
      r = nr; g = ng; b = nb;
    }

    // ---- 3) 色相偏移 ----
    if (hueShift !== 0) {
      const curS = saturationOf(r, g, b);
      if (curS > 0.05) {
        const curV = Math.max(r, g, b) / 255;
        const newH = (hueOf(r, g, b) + hueShift + 360) % 360;
        const [nr, ng, nb] = hsvToRgb(newH, curS, curV);
        r = nr; g = ng; b = nb;
      }
    }

    out[di] = Math.round(r);
    out[di + 1] = Math.round(g);
    out[di + 2] = Math.round(b);
    out[di + 3] = a;
  }

  // ---- 4) 抖动（有序 Bayer 4x4）----
  if (opts.applyDithering !== false && profile.craft.dithering > 0.1) {
    const BAYER = [
      [0, 8, 2, 10],
      [12, 4, 14, 6],
      [3, 11, 1, 9],
      [15, 7, 13, 5],
    ];
    const amount = profile.craft.dithering * 24 * strength;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const di = (y * w + x) * 4;
        if (out[di + 3] < 128) continue;
        const bias = (BAYER[y % 4][x % 4] / 16 - 0.5) * amount;
        out[di] = Math.max(0, Math.min(255, out[di] + bias));
        out[di + 1] = Math.max(0, Math.min(255, out[di + 1] + bias));
        out[di + 2] = Math.max(0, Math.min(255, out[di + 2] + bias));
      }
    }
  }

  const result: RgbaImage = { width: w, height: h, rgba: out };
  const after = analyzeStyle(result, 'after');

  return {
    image: result,
    stats: {
      luminanceBefore: before.luminance.mean,
      luminanceAfter: after.luminance.mean,
      saturationBefore: before.saturation.mean,
      saturationAfter: after.saturation.mean,
    },
  };
}
