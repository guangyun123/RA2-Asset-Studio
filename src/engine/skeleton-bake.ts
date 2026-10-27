/**
 * 骨骼动画烘焙：把骨架 + 动作烘成序列帧，再转成 RA2 的 SHP。
 *
 * 为什么叫"烘焙"：
 *   RA2 的 SHP 是逐帧位图，没有骨骼概念。所以必须把骨骼动画在时间轴上
 *   采样成 N 张静态图（"烘"），再按 SHP 的格式写出去。
 *
 * 帧数计算：
 *   帧数 = 动作时长 / (1000 / fps)，向上取整。例如 1000ms + 8fps = 8 帧。
 *
 * 画布与原点：
 *   所有帧必须用**同一块画布、同一个原点**，否则播放时会抖动。
 *   原点默认放在画布底部中心（角色"脚下"），与 RA2 的 SHP 约定一致。
 */

import { Animation, Skeleton, computeBounds, computeWorldTransforms, renderSkeleton } from './skeleton';
import { RgbaImage } from '../formats/image';

export interface BakeOptions {
  /** 每秒帧数，默认 8（RA2 步兵常用） */
  fps?: number;
  /** 强制指定帧数（覆盖 fps 计算） */
  frameCount?: number;
  /** 画布宽（0 = 自动按包围盒） */
  width?: number;
  /** 画布高（0 = 自动） */
  height?: number;
  /** 原点 X（画布内像素），不给则居中 */
  originX?: number;
  /** 原点 Y（画布内像素），不给则贴底 */
  originY?: number;
  /** 是否把原点对齐到"脚底中心"（默认 true） */
  anchorBottom?: boolean;
}

export interface BakeResult {
  frames: RgbaImage[];
  width: number;
  height: number;
  originX: number;
  originY: number;
  fps: number;
  frameTimes: number[];
  /** 自动算出的包围盒（用于调画布大小） */
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

/**
 * 计算所有帧的联合包围盒（避免逐帧抖动）。
 * 会按 fps 采样整个动作时长。
 */
export function computeSequenceBounds(
  skeleton: Skeleton,
  animation: Animation | null,
  fps: number
): { minX: number; minY: number; maxX: number; maxY: number } {
  const duration = animation ? Math.max(1, animation.duration) : 1;
  const count = Math.max(1, Math.ceil((duration / 1000) * fps));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < count; i++) {
    const t = animation ? (i / count) * duration : 0;
    const world = computeWorldTransforms(skeleton.bones, animation, t);
    const b = computeBounds(skeleton, world);
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
  }
  if (!Number.isFinite(minX)) return { minX: -16, minY: -32, maxX: 16, maxY: 0 };
  return { minX, minY, maxX, maxY };
}

/** 把骨架动作烘成序列帧 */
export function bakeAnimation(
  skeleton: Skeleton,
  animation: Animation | null,
  opts: BakeOptions = {}
): BakeResult {
  const fps = Math.max(1, Math.min(60, opts.fps ?? 8));
  const duration = animation ? Math.max(1, animation.duration) : 1;
  const frameCount = Math.max(
    1,
    Math.min(256, opts.frameCount ?? Math.ceil((duration / 1000) * fps))
  );

  const bounds = computeSequenceBounds(skeleton, animation, fps);
  const autoW = Math.max(1, bounds.maxX - bounds.minX);
  const autoH = Math.max(1, bounds.maxY - bounds.minY);
  const width = Math.max(1, Math.min(512, opts.width || autoW));
  const height = Math.max(1, Math.min(512, opts.height || autoH));

  // 原点：默认把包围盒的"底部中心"对齐到画布底部中心
  let originX: number;
  let originY: number;
  if (opts.originX != null && opts.originY != null) {
    originX = opts.originX;
    originY = opts.originY;
  } else if (opts.anchorBottom === false) {
    originX = Math.round(width / 2);
    originY = Math.round(height / 2);
  } else {
    // 让 bounds 的最低点落在画布底部，水平居中
    originX = Math.round(width / 2 - (bounds.minX + bounds.maxX) / 2);
    originY = height - 1 + bounds.maxY;
  }

  const frames: RgbaImage[] = [];
  const frameTimes: number[] = [];
  for (let i = 0; i < frameCount; i++) {
    const t = animation ? (i / frameCount) * duration : 0;
    frameTimes.push(t);
    const rgba = renderSkeleton(skeleton, animation, t, { width, height, originX, originY });
    frames.push({ width, height, rgba });
  }

  return { frames, width, height, originX, originY, fps, frameTimes, bounds };
}

/**
 * 生成一个"8 方向"的近似版本。
 *
 * RA2 的 SHP 每个方向都需要独立的图。真实的 8 方向骨骼动画需要 8 套部件图，
 * 这里先用「水平翻转 + 缩放」做近似：
 *   - 南/北向：原图
 *   - 东/西向：水平压缩 75%（模拟侧视）
 *   - 斜向：水平压缩 88% + 左右翻转
 *
 * 注意：这是**近似**，只适合远景小单位；真正讲究的素材仍需逐方向绘制。
 */
export function approximate8Directions(
  frames: RgbaImage[]
): { dir: string; frames: RgbaImage[] }[] {
  const DIRS = [
    { name: 'S', sx: 1, flip: false },
    { name: 'SW', sx: 0.88, flip: true },
    { name: 'W', sx: 0.75, flip: true },
    { name: 'NW', sx: 0.88, flip: true },
    { name: 'N', sx: 1, flip: false },
    { name: 'NE', sx: 0.88, flip: false },
    { name: 'E', sx: 0.75, flip: false },
    { name: 'SE', sx: 0.88, flip: false },
  ];
  return DIRS.map((d) => ({
    dir: d.name,
    frames: frames.map((f) => squashHorizontal(f, d.sx, d.flip)),
  }));
}

/** 水平压缩 + 可选翻转（最近邻） */
export function squashHorizontal(img: RgbaImage, sx: number, flip: boolean): RgbaImage {
  const w = Math.max(1, Math.round(img.width * sx));
  const h = img.height;
  const out = new Uint8Array(w * h * 4);
  const offX = Math.floor((img.width - w) / 2);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const srcX = flip ? img.width - 1 - (x + offX) : x + offX;
      const si = (y * img.width + Math.max(0, Math.min(img.width - 1, srcX))) * 4;
      const di = (y * w + x) * 4;
      out[di] = img.rgba[si];
      out[di + 1] = img.rgba[si + 1];
      out[di + 2] = img.rgba[si + 2];
      out[di + 3] = img.rgba[si + 3];
    }
  }
  return { width: w, height: h, rgba: out };
}
