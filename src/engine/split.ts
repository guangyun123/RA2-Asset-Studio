/**
 * 部件自动拆分 —— 把一张角色图拆成多个部件 PNG
 *
 * 为什么需要：
 *   骨骼动画要「部件图」（头/身/臂/腿各自独立），
 *   但 AI 生成的图或现成 SHP 帧都是"一张完整的角色"。
 *   手工剪开很劝退，所以需要工具帮忙。
 *
 * 两种模式：
 *   1. connected（连通区域）：背景透明或纯色 → 找出每个不连通的块
 *      适合：各部件之间有间隙的角色图
 *   2. grid（网格）：按行列均分
 *      适合：整齐排版的部件图（如素材包里的九宫格拆分表）
 *
 * 局限（诚实说明）：
 *   · 连通区域无法处理"手臂和身体贴在一起"的情况（会连成一块）
 *   · 网格切分会把跨越网格线的部件切坏
 *   · 没有语义识别（不知道哪块是头、哪块是手）
 */

import type { RgbaImage } from '../formats/image';

export type SplitMode = 'connected' | 'grid';

export interface SplitOptions {
  mode?: SplitMode;
  /** 连通区域模式下：小于这个像素数的块忽略（去噪点），默认 9 */
  minPixels?: number;
  /** 网格模式的列数与行数 */
  gridCols?: number;
  gridRows?: number;
  /** 是否给每块留 1px 透明边（避免相邻块粘连），默认 true */
  padding?: boolean;
  /** 背景判定：alpha 低于此值算背景，默认 16 */
  alphaThreshold?: number;
}

export interface SplitPart {
  /** 序号（从 1 开始） */
  index: number;
  /** 建议名字 */
  name: string;
  /** 在原图里的位置与尺寸 */
  x: number;
  y: number;
  width: number;
  height: number;
  /** 非透明像素数 */
  pixels: number;
  /** RGBA 数据（宽高见上） */
  rgba: Uint8Array;
}

export interface SplitResult {
  mode: SplitMode;
  /** 原图尺寸 */
  sourceWidth: number;
  sourceHeight: number;
  parts: SplitPart[];
  /** 被忽略的小块数量 */
  ignored: number;
  /** 提示 */
  hint: string;
}

/** 背景是否透明（统计四角与边缘的 alpha） */
function detectBackgroundAlpha(img: RgbaImage, alphaThreshold: number): boolean {
  const { width: w, height: h, rgba } = img;
  let transparent = 0;
  let total = 0;
  // 四条边采样
  for (let x = 0; x < w; x++) {
    for (const y of [0, h - 1]) {
      const a = rgba[(y * w + x) * 4 + 3];
      total++;
      if (a < alphaThreshold) transparent++;
    }
  }
  for (let y = 0; y < h; y++) {
    for (const x of [0, w - 1]) {
      const a = rgba[(y * w + x) * 4 + 3];
      total++;
      if (a < alphaThreshold) transparent++;
    }
  }
  return total > 0 && transparent / total > 0.5;
}

/** 连通区域拆分 */
function splitConnected(img: RgbaImage, opts: SplitOptions): SplitResult {
  const w = img.width;
  const h = img.height;
  const data = img.rgba;
  const alphaThreshold = opts.alphaThreshold ?? 16;
  const minPixels = opts.minPixels ?? 9;

  // 判断"前景"：有 alpha 就算前景（如果图是完全不透明的，则用"非背景色"判定）
  const hasAlpha = detectBackgroundAlpha(img, alphaThreshold);

  // 若没有 alpha 通道，取左上角像素当作背景色
  let bg: [number, number, number] | null = null;
  if (!hasAlpha) {
    bg = [data[0], data[1], data[2]];
  }

  const isForeground = (i: number): boolean => {
    const a = data[i * 4 + 3];
    if (a < alphaThreshold) return false;
    if (bg) {
      const dr = Math.abs(data[i * 4] - bg[0]);
      const dg = Math.abs(data[i * 4 + 1] - bg[1]);
      const db = Math.abs(data[i * 4 + 2] - bg[2]);
      // 与背景色接近则视为背景（阈值 12，容忍轻微压缩误差）
      if (dr + dg + db < 36) return false;
    }
    return true;
  };

  const visited = new Uint8Array(w * h);
  const parts: SplitPart[] = [];
  let ignored = 0;

  // BFS 找连通块（4 邻域）
  const queue: number[] = [];
  for (let start = 0; start < w * h; start++) {
    if (visited[start] || !isForeground(start)) continue;
    queue.length = 0;
    queue.push(start);
    visited[start] = 1;
    let minX = w;
    let minY = h;
    let maxX = -1;
    let maxY = -1;
    let count = 0;
    const pixels: number[] = [];

    while (queue.length) {
      const idx = queue.pop() as number;
      const x = idx % w;
      const y = (idx - x) / w;
      count++;
      pixels.push(idx);
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      // 4 邻域
      const neighbors = [
        x > 0 ? idx - 1 : -1,
        x < w - 1 ? idx + 1 : -1,
        y > 0 ? idx - w : -1,
        y < h - 1 ? idx + w : -1,
      ];
      for (const n of neighbors) {
        if (n < 0 || visited[n]) continue;
        if (!isForeground(n)) continue;
        visited[n] = 1;
        queue.push(n);
      }
    }

    if (count < minPixels) {
      ignored++;
      continue;
    }

    const pw = maxX - minX + 1;
    const ph = maxY - minY + 1;
    const rgba = new Uint8Array(pw * ph * 4);
    for (const idx of pixels) {
      const sx = idx % w;
      const sy = (idx - sx) / w;
      const dx = sx - minX;
      const dy = sy - minY;
      const di = (dy * pw + dx) * 4;
      const si = idx * 4;
      rgba[di] = data[si];
      rgba[di + 1] = data[si + 1];
      rgba[di + 2] = data[si + 2];
      rgba[di + 3] = data[si + 3];
    }
    parts.push({
      index: parts.length + 1,
      name: 'part' + (parts.length + 1),
      x: minX,
      y: minY,
      width: pw,
      height: ph,
      pixels: count,
      rgba,
    });
  }

  // 按面积从大到小（通常身体最大）
  parts.sort((a, b) => b.pixels - a.pixels);
  parts.forEach((p, i) => {
    p.index = i + 1;
    p.name = 'part' + (i + 1);
  });

  return {
    mode: 'connected',
    sourceWidth: w,
    sourceHeight: h,
    parts,
    ignored,
    hint:
      parts.length === 1
        ? '只识别出 1 块——说明各部件是连在一起的。建议：① 用绘图软件在部件之间留 1-2px 透明缝隙；② 或改用「网格」模式手动切。'
        : `识别出 ${parts.length} 个连通区域（已忽略 ${ignored} 个小于 ${minPixels} 像素的噪点）。大块通常在前面（通常是身体）。`,
  };
}

/** 网格拆分 */
function splitGrid(img: RgbaImage, opts: SplitOptions): SplitResult {
  const w = img.width;
  const h = img.height;
  const data = img.rgba;
  const cols = Math.max(1, Math.min(16, Math.round(opts.gridCols ?? 2)));
  const rows = Math.max(1, Math.min(16, Math.round(opts.gridRows ?? 2)));
  const cw = Math.floor(w / cols);
  const ch = Math.floor(h / rows);
  const parts: SplitPart[] = [];
  let ignored = 0;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x0 = c * cw;
      const y0 = r * ch;
      const rgba = new Uint8Array(cw * ch * 4);
      let opaque = 0;
      for (let y = 0; y < ch; y++) {
        for (let x = 0; x < cw; x++) {
          const si = ((y0 + y) * w + (x0 + x)) * 4;
          const di = (y * cw + x) * 4;
          rgba[di] = data[si];
          rgba[di + 1] = data[si + 1];
          rgba[di + 2] = data[si + 2];
          rgba[di + 3] = data[si + 3];
          if (data[si + 3] > 16) opaque++;
        }
      }
      // 全透明的格子跳过
      if (opaque === 0) {
        ignored++;
        continue;
      }
      parts.push({
        index: parts.length + 1,
        name: 'cell-' + (r + 1) + '-' + (c + 1),
        x: x0,
        y: y0,
        width: cw,
        height: ch,
        pixels: opaque,
        rgba,
      });
    }
  }

  return {
    mode: 'grid',
    sourceWidth: w,
    sourceHeight: h,
    parts,
    ignored,
    hint: `${cols}×${rows} 网格，切出 ${parts.length} 块（${ignored} 个全透明格子已跳过）。网格切分会把跨越网格线的部件切开，适合整齐排版的拆分表。`,
  };
}

/** 主入口 */
export function splitParts(img: RgbaImage, opts: SplitOptions = {}): SplitResult {
  const mode = opts.mode ?? 'connected';
  return mode === 'grid' ? splitGrid(img, opts) : splitConnected(img, opts);
}
