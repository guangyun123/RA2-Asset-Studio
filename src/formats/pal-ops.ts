/**
 * 调色板批量运算（批量调色 / 渐变生成 / 合并 / 最近色 / 动画段识别）
 *
 * 能力来源：Palette Studio 的 Tools 菜单（Gradient / Find / Merge / Sort）与
 * 它的模板体系（Templates/Animations 下 10 套火焰色盘、Templates/Colors 下 8 套
 * 纯色色盘、Templates/Units 下 5 套重映射色盘）。
 *
 * 全部是纯函数：输入 256 项 rgb6（0..63），输出新数组，**不修改入参**，
 * 不碰文件系统 —— 让 API、单元测试、浏览器端能用同一套语义。
 *
 * 注意：所有内部中间计算都在 8 位（0..255）精度下进行，最后再收束回 6 位，
 * 避免多次 6 位加减把色阶踩平（一档淡色调整在 6 位域只有 1/63 的分辨率）。
 */
import type { Rgb6 } from './pal-anim';

/** 6 位 → 8 位（游戏显示方式：v << 2） */
function to8(v: number): number {
  return Math.max(0, Math.min(63, v | 0)) << 2;
}

/** 8 位 → 6 位（四舍五入，避免系统性偏暗） */
function to6(v: number): number {
  return Math.max(0, Math.min(63, Math.round(v / 4)));
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** 复制一份 256 色调色板，防止调用方意外改到共享数组 */
export function clonePalette(rgb6: ReadonlyArray<Rgb6>): Rgb6[] {
  const out: Rgb6[] = new Array(256);
  for (let i = 0; i < 256; i++) {
    const c = rgb6[i] ?? [0, 0, 0];
    out[i] = [c[0] | 0, c[1] | 0, c[2] | 0];
  }
  return out;
}

/** 把任意输入补齐/截断成恰好 256 项（容忍前端传来的短数组） */
export function normalizePalette(input: unknown): Rgb6[] {
  const arr = Array.isArray(input) ? input : [];
  const out: Rgb6[] = new Array(256);
  for (let i = 0; i < 256; i++) {
    const c = arr[i] as Partial<Rgb6> | undefined;
    const r = Number(Array.isArray(c) ? c[0] : (c as any)?.r);
    const g = Number(Array.isArray(c) ? c[1] : (c as any)?.g);
    const bl = Number(Array.isArray(c) ? c[2] : (c as any)?.b);
    out[i] = [
      clamp(Number.isFinite(r) ? Math.round(r) : 0, 0, 63),
      clamp(Number.isFinite(g) ? Math.round(g) : 0, 0, 63),
      clamp(Number.isFinite(bl) ? Math.round(bl) : 0, 0, 63),
    ];
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// 批量调色
// ─────────────────────────────────────────────────────────────────────────────

/** 批量调色参数（全部可省略；省略即不变） */
export interface AdjustOptions {
  /** 亮度 -100..100（加性，100 ≈ 提亮到纯白） */
  brightness?: number;
  /** 对比度 -100..100（以中灰为轴） */
  contrast?: number;
  /** 饱和度 -100..100（-100 = 完全去色） */
  saturation?: number;
  /** 色相旋转 -180..180 度 */
  hue?: number;
  /** 伽马 0.2..5（>1 变暗、<1 变亮） */
  gamma?: number;
  /** 只作用于索引 [start, end]（含两端）；省略 = 全盘 */
  range?: { start: number; end: number };
  /** 跳过索引 0（SHP 里的透明色，通常不希望被改） */
  skipIndex0?: boolean;
}

/** 调色结果 */
export interface AdjustResult {
  colors: Rgb6[];
  /** 实际发生变化的索引数 */
  changed: number;
  /** 生效的索引区间（含两端） */
  range: { start: number; end: number };
}

/** RGB(0..255) ↔ HSL(0..1 / 0..360) */
function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
    else if (max === gn) h = ((bn - rn) / d + 2) * 60;
    else h = ((rn - gn) / d + 4) * 60;
  }
  return [h, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hh = ((h % 360) + 360) % 360 / 360;
  if (s <= 0) {
    const v = l * 255;
    return [v, v, v];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (t: number): number => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return [hue2rgb(hh + 1 / 3) * 255, hue2rgb(hh) * 255, hue2rgb(hh - 1 / 3) * 255];
}

/**
 * 批量调色。
 *
 * 处理顺序固定（可预期）：色相 → 饱和度 → 对比度 → 亮度 → 伽马。
 * 都在 8 位域里算完再回 6 位，比在 6 位域里逐步加减稳定得多。
 */
export function adjustPalette(
  rgb6: ReadonlyArray<Rgb6>,
  opts: AdjustOptions,
): AdjustResult {
  const out = clonePalette(rgb6);
  const start = clamp(Math.floor(Number(opts.range?.start ?? 0)) || 0, 0, 255);
  const end = clamp(Math.floor(Number(opts.range?.end ?? 255)) || 0, 0, 255);
  const lo = Math.min(start, end);
  const hi = Math.max(start, end);

  const hue = clamp(Number(opts.hue ?? 0) || 0, -180, 180);
  const sat = clamp(Number(opts.saturation ?? 0) || 0, -100, 100);
  const con = clamp(Number(opts.contrast ?? 0) || 0, -100, 100);
  const bri = clamp(Number(opts.brightness ?? 0) || 0, -100, 100);
  const gamma = clamp(Number(opts.gamma ?? 1) || 1, 0.2, 5);

  const noop = hue === 0 && sat === 0 && con === 0 && bri === 0 && gamma === 1;
  if (noop) return { colors: out, changed: 0, range: { start: lo, end: hi } };

  // 对比度系数：100 → ×∞（这里用 ×5 封顶，避免直接压成纯黑白）
  const conK = con === 0 ? 1 : con > 0 ? 1 + (con / 100) * 4 : 1 + con / 100;
  // 亮度加性量（8 位域）
  const briAdd = (bri / 100) * 255;
  const satK = sat === 0 ? 1 : sat > 0 ? 1 + (sat / 100) * 2 : 1 + sat / 100;

  let changed = 0;
  for (let i = lo; i <= hi; i++) {
    if (opts.skipIndex0 && i === 0) continue;
    const c = out[i];
    let r = to8(c[0]);
    let g = to8(c[1]);
    let b = to8(c[2]);
    const before: Rgb6 = [c[0], c[1], c[2]];

    if (hue !== 0 || satK !== 1) {
      const [h0, s0, l0] = rgbToHsl(r, g, b);
      const [r2, g2, b2] = hslToRgb(h0 + hue, clamp(s0 * satK, 0, 1), l0);
      r = r2;
      g = g2;
      b = b2;
    }
    if (conK !== 1) {
      r = (r - 127.5) * conK + 127.5;
      g = (g - 127.5) * conK + 127.5;
      b = (b - 127.5) * conK + 127.5;
    }
    if (briAdd !== 0) {
      r += briAdd;
      g += briAdd;
      b += briAdd;
    }
    if (gamma !== 1) {
      // 标准定义：out = in^gamma；gamma > 1 压暗，< 1 提亮
      r = 255 * Math.pow(clamp(r, 0, 255) / 255, gamma);
      g = 255 * Math.pow(clamp(g, 0, 255) / 255, gamma);
      b = 255 * Math.pow(clamp(b, 0, 255) / 255, gamma);
    }

    const nr = to6(clamp(r, 0, 255));
    const ng = to6(clamp(g, 0, 255));
    const nb = to6(clamp(b, 0, 255));
    out[i] = [nr, ng, nb];
    if (nr !== before[0] || ng !== before[1] || nb !== before[2]) changed++;
  }
  return { colors: out, changed, range: { start: lo, end: hi } };
}

// ─────────────────────────────────────────────────────────────────────────────
// 渐变生成（对标 Palette Studio 的 Tools → Gradient）
// ─────────────────────────────────────────────────────────────────────────────

/** 渐变参数（与 Palette Studio 的 Gradient 对话框一一对应） */
export interface GradientOptions {
  /** 起始索引 */
  start: number;
  /** 步数（参与填充的索引个数，≥2） */
  length: number;
  /** 起始色（0..63） */
  from: Rgb6;
  /** 结束色（0..63） */
  to: Rgb6;
  /** 从后向前填充（等价 Palette Studio 的 Back to front） */
  backToFront?: boolean;
  /** 允许循环：首尾相接，第 length 步回到 from（不做 length-1 等分） */
  cycle?: boolean;
}

export interface GradientResult {
  colors: Rgb6[];
  range: { start: number; end: number };
  /** 每步颜色（不含循环闭合那一帧） */
  steps: Rgb6[];
}

/**
 * 在 [start, start+length) 上生成线性渐变。
 *
 * - 普通模式：t = i / (length - 1)，首项 = from、末项 = to。
 * - 循环模式：t = i / length，首项 = from，末项到 to 之前一步；
 *   配合 `PaletteAnimation` 的旋转就能无接缝地滚动（这正是 Palette Studio
 *   的「Allow cycle」+ 模板色带的用法）。
 * - `backToFront`：整体反向写入（from/to 互换位置）。
 */
export function makeGradient(
  rgb6: ReadonlyArray<Rgb6>,
  opts: GradientOptions,
): GradientResult {
  const start = clamp(Math.floor(Number(opts.start) || 0), 0, 255);
  const length = clamp(Math.floor(Number(opts.length) || 0), 2, 256 - start);
  const from = normalizeRgb(opts.from);
  const to = normalizeRgb(opts.to);
  const out = clonePalette(rgb6);
  const denom = opts.cycle ? length : Math.max(1, length - 1);

  const steps: Rgb6[] = [];
  for (let i = 0; i < length; i++) {
    const t = i / denom;
    const c: Rgb6 = [
      Math.round(from[0] + (to[0] - from[0]) * t),
      Math.round(from[1] + (to[1] - from[1]) * t),
      Math.round(from[2] + (to[2] - from[2]) * t),
    ];
    steps.push([clamp(c[0], 0, 63), clamp(c[1], 0, 63), clamp(c[2], 0, 63)]);
  }
  for (let i = 0; i < length; i++) {
    const src = opts.backToFront ? steps[length - 1 - i] : steps[i];
    out[start + i] = [src[0], src[1], src[2]];
  }
  return { colors: out, range: { start, end: start + length - 1 }, steps };
}

function normalizeRgb(c: unknown): Rgb6 {
  const arr = Array.isArray(c) ? c : [];
  return [
    clamp(Math.round(Number(arr[0]) || 0), 0, 63),
    clamp(Math.round(Number(arr[1]) || 0), 0, 63),
    clamp(Math.round(Number(arr[2]) || 0), 0, 63),
  ];
}

// ─────────────────────────────────────────────────────────────────────────────
// 颜色距离 / 最近色（对标 Tools → Find）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 感知加权欧氏距离（6 位域）。
 * 权重用 "redmean" 近似式，比裸欧氏更贴近人眼对绿/红敏感、蓝不敏感的特性。
 */
export function colorDistance(a: Rgb6, b: Rgb6): number {
  const rMean = (a[0] + b[0]) / 2;
  const dr = a[0] - b[0];
  const dg = a[1] - b[1];
  const db = a[2] - b[2];
  const wr = 2 + rMean / 32;
  const wg = 4;
  const wb = 2 + (63 - rMean) / 32;
  return Math.sqrt(wr * dr * dr + wg * dg * dg + wb * db * db);
}

/** 最近色查询结果 */
export interface NearestResult {
  index: number;
  color: Rgb6;
  distance: number;
}

/**
 * 在调色板里找最接近的颜色。
 * `indices` 可限定搜索范围（如「只在选中项里找」）。
 */
export function nearestColor(
  rgb6: ReadonlyArray<Rgb6>,
  target: Rgb6,
  indices?: ReadonlyArray<number>,
): NearestResult {
  const pool = indices && indices.length ? indices : null;
  let bestIdx = 0;
  let bestDist = Infinity;
  // 注意：入参可能只有 N 项（如合并后的调色板表），不能硬编码 256
  const count = pool ? pool.length : Math.min(256, rgb6.length);
  for (let n = 0; n < count; n++) {
    const i = pool ? pool[n] : n;
    if (i < 0 || i > 255) continue;
    const d = colorDistance(rgb6[i] ?? [0, 0, 0], target);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return {
    index: bestIdx,
    color: (rgb6[bestIdx] ?? [0, 0, 0]).slice() as Rgb6,
    distance: Math.round(bestDist * 1000) / 1000,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 合并颜色（对标 Tools → Merge colors）
// ─────────────────────────────────────────────────────────────────────────────

/** 合并结果 */
export interface MergeResult {
  /** 合并后的 256 色调色板（不同颜色个数 ≤ target） */
  colors: Rgb6[];
  /** 原索引 → 新调色板索引 的映射（长度 256） */
  mapping: number[];
  /** 实际保留的颜色表 */
  palette: Rgb6[];
  /** 被合并掉的索引数 */
  mergedCount: number;
}

/**
 * 中位切分（median cut）合并颜色。
 *
 * Palette Studio 的 Merge 是「把色盘压成更少的颜色」；由于调色板没有像素频率，
 * 这里按**等权**中位切分：每次挑跨度最大的盒子，按最长轴排序后从中间切开。
 * 与「按使用频率切分」相比结果更稳定，也更容易预测与测试。
 *
 * 输出仍是 256 项（游戏格式不变），但只有 ≤ target 种不同颜色；
 * 同时返回 mapping，便于把已经画好的 SHP 像素索引一起重映射。
 */
export function mergePalette(
  rgb6: ReadonlyArray<Rgb6>,
  target: number,
): MergeResult {
  const want = clamp(Math.floor(Number(target) || 0), 2, 256);
  const src = clonePalette(rgb6);
  if (want >= 256) {
    const identity = Array.from({ length: 256 }, (_, i) => i);
    return { colors: src, mapping: identity, palette: src.map((c) => c.slice() as Rgb6), mergedCount: 0 };
  }

  interface Box { indices: number[] }
  const boxes: Box[] = [{ indices: Array.from({ length: 256 }, (_, i) => i) }];

  const extent = (box: Box): { axis: number; size: number } => {
    let min = [63, 63, 63];
    let max = [0, 0, 0];
    for (const i of box.indices) {
      const c = src[i];
      for (let a = 0; a < 3; a++) {
        if (c[a] < min[a]) min[a] = c[a];
        if (c[a] > max[a]) max[a] = c[a];
      }
    }
    const sizes = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
    let axis = 0;
    if (sizes[1] > sizes[axis]) axis = 1;
    if (sizes[2] > sizes[axis]) axis = 2;
    return { axis, size: sizes[axis] };
  };

  while (boxes.length < want) {
    // 找跨度最大且可切的盒子
    let pick = -1;
    let pickSize = -1;
    let pickAxis = 0;
    for (let b = 0; b < boxes.length; b++) {
      if (boxes[b].indices.length < 2) continue;
      const e = extent(boxes[b]);
      if (e.size > pickSize) {
        pick = b;
        pickSize = e.size;
        pickAxis = e.axis;
      }
    }
    if (pick < 0) break; // 所有盒子都只剩一种颜色，无法再切
    const box = boxes[pick];
    box.indices.sort((x, y) => src[x][pickAxis] - src[y][pickAxis]);
    const mid = Math.floor(box.indices.length / 2);
    const left = { indices: box.indices.slice(0, mid) };
    const right = { indices: box.indices.slice(mid) };
    boxes.splice(pick, 1, left, right);
  }

  const palette: Rgb6[] = boxes.map((box) => {
    let r = 0;
    let g = 0;
    let b = 0;
    for (const i of box.indices) {
      r += src[i][0];
      g += src[i][1];
      b += src[i][2];
    }
    const n = Math.max(1, box.indices.length);
    return [Math.round(r / n), Math.round(g / n), Math.round(b / n)] as Rgb6;
  });

  const mapping: number[] = new Array(256).fill(0);
  const colors: Rgb6[] = new Array(256);
  let mergedCount = 0;
  for (let i = 0; i < 256; i++) {
    const near = nearestColor(palette, src[i]);
    mapping[i] = near.index;
    colors[i] = (palette[near.index] ?? [0, 0, 0]).slice() as Rgb6;
    if (mapping[i] !== i) mergedCount++;
  }
  return { colors, mapping, palette, mergedCount };
}

// ─────────────────────────────────────────────────────────────────────────────
// 动画段自动识别（从现成色盘反推「这条色带像不像循环渐变」）
// ─────────────────────────────────────────────────────────────────────────────

/** 识别出的候选动画区间 */
export interface GradientRange {
  start: number;
  /** 结束索引（含） */
  end: number;
  length: number;
  /** 该段总颜色行程（6 位域，三通道绝对值之和） */
  totalDelta: number;
  /** 平均每步行程 */
  meanStep: number;
  /** 变化密度：有颜色变化的步数 / 总步数（1 = 每步都在变，0 = 纯色） */
  density: number;
}

export interface DetectOptions {
  /** 最短区间长度（默认 6） */
  minLength?: number;
  /** 最小总行程，低于此视为「死区」（默认 12） */
  minDelta?: number;
  /**
   * 最小变化密度 0..1（默认 0.2）。
   * 实测必要：unittem.pal 的索引 203..255 是一大片近似色 + 首尾陡跳，
   * 密度只有 0.02，若不设阈值会被误判成「最长渐变段」。
   */
  minDensity?: number;
}

/**
 * 扫描调色板，找出「单调渐变段」——也就是最像调色板动画色带的区间。
 *
 * 判据（对 Palette Studio 的 AnimTem_Exp1 实测有效）：
 *   1. 三个通道各自的相邻差分**不变号**（等于 0 的「平台」步允许），即整段朝一个方向走；
 *      某通道如果在段中途才开始变化（先平台后启动），把它纳入方向继续走，
 *      不因此截断 —— 这是 6 位量化后最常见的形态（例如 B 通道跨度很小）；
 *   2. 至少 3 步真的在变颜色，且变化密度 ≥ minDensity（排除「一片纯色夹两次跳变」）；
 *   3. 总行程 ≥ minDelta 且长度 ≥ minLength。
 *
 * 结果按长度降序，最多返回 8 段（够 UI 用，也不至于刷屏）。
 */
export function detectGradientRanges(
  rgb6: ReadonlyArray<Rgb6>,
  opts: DetectOptions = {},
): GradientRange[] {
  const minLength = clamp(Math.floor(Number(opts.minLength ?? 6)), 2, 256);
  const minDelta = clamp(Number(opts.minDelta ?? 12), 1, 63 * 3);
  const minDensity = clamp(Number(opts.minDensity ?? 0.2), 0, 1);
  const out: GradientRange[] = [];
  const sign = (v: number): number => (v > 0 ? 1 : v < 0 ? -1 : 0);

  let i = 0;
  while (i < 255) {
    const dir: [number, number, number] = [0, 0, 0];
    let j = i;
    let total = 0;
    let changedSteps = 0;
    let steps = 0;

    while (j < 255) {
      const a = rgb6[j] ?? [0, 0, 0];
      const b = rgb6[j + 1] ?? [0, 0, 0];
      let conflict = false;
      let nonzero = false;
      for (let ch = 0; ch < 3; ch++) {
        const s = sign(b[ch] - a[ch]);
        if (s === 0) continue;
        nonzero = true;
        if (dir[ch] === 0) dir[ch] = s; // 该通道在本段首次启动
        else if (dir[ch] !== s) conflict = true;
      }
      if (conflict) break;
      if (nonzero) {
        changedSteps++;
        for (let ch = 0; ch < 3; ch++) total += Math.abs(b[ch] - a[ch]);
      }
      steps++;
      j++;
    }

    const length = j - i + 1;
    const density = changedSteps / Math.max(1, steps);
    if (
      changedSteps >= 3 &&
      density >= minDensity &&
      length >= minLength &&
      total >= minDelta
    ) {
      out.push({
        start: i,
        end: j,
        length,
        totalDelta: total,
        meanStep: Math.round((total / Math.max(1, length - 1)) * 100) / 100,
        density: Math.round(density * 100) / 100,
      });
    }
    // 段尾处就是与新方向冲突的位置，作为下一段起点（保证不丢色）
    i = j > i ? j : i + 1;
  }

  return out.sort((a, b) => b.length - a.length).slice(0, 8);
}

// ─────────────────────────────────────────────────────────────────────────────
// 调色板比较（两盘对比：哪些索引不同、差异多大）
// ─────────────────────────────────────────────────────────────────────────────

export interface PaletteDiffEntry {
  index: number;
  a: Rgb6;
  b: Rgb6;
  distance: number;
}

export interface PaletteDiff {
  changedCount: number;
  /** 平均颜色距离（仅统计不同项；全同则为 0） */
  meanDistance: number;
  /** 最大距离项 */
  maxDistance: { index: number; distance: number } | null;
  /** 差异明细（最多 64 条，避免响应过大） */
  entries: PaletteDiffEntry[];
  /** 差异区间的粗略分段（连续不同的索引合并成段） */
  ranges: Array<{ start: number; end: number }>;
}

/** 比较两份 256 色调色板 */
export function comparePalettes(
  a: ReadonlyArray<Rgb6>,
  b: ReadonlyArray<Rgb6>,
): PaletteDiff {
  const entries: PaletteDiffEntry[] = [];
  const ranges: Array<{ start: number; end: number }> = [];
  let changed = 0;
  let sum = 0;
  let max = { index: -1, distance: 0 };
  let rangeStart = -1;

  for (let i = 0; i < 256; i++) {
    const ca = (a[i] ?? [0, 0, 0]) as Rgb6;
    const cb = (b[i] ?? [0, 0, 0]) as Rgb6;
    const same = ca[0] === cb[0] && ca[1] === cb[1] && ca[2] === cb[2];
    if (same) {
      if (rangeStart >= 0) {
        ranges.push({ start: rangeStart, end: i - 1 });
        rangeStart = -1;
      }
      continue;
    }
    if (rangeStart < 0) rangeStart = i;
    changed++;
    const d = colorDistance(ca, cb);
    sum += d;
    if (d > max.distance) max = { index: i, distance: d };
    if (entries.length < 64) {
      entries.push({ index: i, a: [ca[0], ca[1], ca[2]], b: [cb[0], cb[1], cb[2]], distance: Math.round(d * 100) / 100 });
    }
  }
  if (rangeStart >= 0) ranges.push({ start: rangeStart, end: 255 });

  return {
    changedCount: changed,
    meanDistance: changed ? Math.round((sum / changed) * 100) / 100 : 0,
    maxDistance: max.index >= 0 ? { index: max.index, distance: Math.round(max.distance * 100) / 100 } : null,
    entries,
    ranges,
  };
}
