/**
 * 2D 骨骼动画引擎（给 RA2 SHP 用的）
 *
 * 设计目标：轻量、可预测、零依赖，直接把「部件 + 骨骼 + 关键帧」烘成序列帧。
 *
 * 核心概念：
 *   - 部件（Part）：一张带透明通道的图，记着自己在"绑定姿势"下的位置与旋转
 *   - 骨骼（Bone）：一根有名字的变换节点，父子关系；本地变换 = 平移 + 旋转 + 缩放
 *   - 关键帧（Keyframe）：某个时间点上某根骨骼的本地变换
 *   - 动作（Animation）：一组关键帧，循环或单次
 *
 * 坐标约定：
 *   - 世界坐标：x 向右、y 向下（与图像一致），原点在"角色脚下中心"
 *   - 旋转：角度制，顺时针为正（因为 y 向下）
 *   - 部件绕自己的**轴心（pivot）**旋转，pivot 是图片内的像素坐标
 *
 * 烘焙流程：
 *   骨骼求值 → 每个部件算出世界变换 → 按 z 序把部件画到画布 → 输出 RGBA
 */

export interface BoneTransform {
  x: number;
  y: number;
  /** 角度（度），顺时针为正 */
  rotation: number;
  scaleX: number;
  scaleY: number;
}

export interface Bone {
  name: string;
  /** 父骨骼名，空字符串表示根 */
  parent: string;
  /** 绑定姿势下的本地变换 */
  bind: BoneTransform;
}

export interface Part {
  name: string;
  /** 属于哪根骨骼 */
  bone: string;
  /** 图片（RGBA） */
  width: number;
  height: number;
  rgba: Uint8Array;
  /** 轴心（图片内像素坐标） */
  pivotX: number;
  pivotY: number;
  /** 绑定姿势下的位置调整（相对骨骼原点） */
  offsetX: number;
  offsetY: number;
  /** 绘制顺序，越大越靠前 */
  z: number;
  /** 是否可见 */
  visible: boolean;
}

export interface Keyframe {
  /** 时间（毫秒） */
  time: number;
  /** 该骨骼在这个关键帧的本地变换；缺省字段沿用上一个关键帧 */
  transform: Partial<BoneTransform>;
  /** 缓动：'linear' | 'step' | 'easeIn' | 'easeOut' | 'easeInOut' */
  easing?: EasingKind;
}

export type EasingKind = 'linear' | 'step' | 'easeIn' | 'easeOut' | 'easeInOut';

export interface BoneTrack {
  bone: string;
  keys: Keyframe[];
}

export interface Animation {
  name: string;
  /** 总时长（毫秒） */
  duration: number;
  /** 是否循环 */
  loop: boolean;
  tracks: BoneTrack[];
}

export interface Skeleton {
  bones: Bone[];
  parts: Part[];
  animations: Animation[];
}

export const IDENTITY_TRANSFORM: BoneTransform = { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 };

/** 缓动函数（t 是 0..1） */
export function ease(kind: EasingKind | undefined, t: number): number {
  const v = Math.max(0, Math.min(1, t));
  switch (kind) {
    case 'step':
      return 0;
    case 'easeIn':
      return v * v;
    case 'easeOut':
      return 1 - (1 - v) * (1 - v);
    case 'easeInOut':
      return v < 0.5 ? 2 * v * v : 1 - Math.pow(-2 * v + 2, 2) / 2;
    case 'linear':
    default:
      return v;
  }
}

/** 找出时间 t 落在哪两个关键帧之间，返回插值后的变换 */
export function sampleTrack(track: BoneTrack, time: number): BoneTransform {
  const keys = track.keys;
  if (!keys.length) return { ...IDENTITY_TRANSFORM };
  if (keys.length === 1) return { ...IDENTITY_TRANSFORM, ...keys[0].transform };

  // 排序保证可用（外部可能乱序写入）
  const sorted = keys.slice().sort((a, b) => a.time - b.time);
  if (time <= sorted[0].time) return { ...IDENTITY_TRANSFORM, ...sorted[0].transform };
  const last = sorted[sorted.length - 1];
  if (time >= last.time) return { ...IDENTITY_TRANSFORM, ...last.transform };

  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (time >= a.time && time <= b.time) {
      const span = b.time - a.time;
      const raw = span <= 0 ? 0 : (time - a.time) / span;
      const k = ease(b.easing ?? a.easing, raw);
      const ta = { ...IDENTITY_TRANSFORM, ...a.transform };
      const tb = { ...IDENTITY_TRANSFORM, ...b.transform };
      return {
        x: ta.x + (tb.x - ta.x) * k,
        y: ta.y + (tb.y - ta.y) * k,
        rotation: ta.rotation + (tb.rotation - ta.rotation) * k,
        scaleX: ta.scaleX + (tb.scaleX - ta.scaleX) * k,
        scaleY: ta.scaleY + (tb.scaleY - ta.scaleY) * k,
      };
    }
  }
  return { ...IDENTITY_TRANSFORM, ...last.transform };
}

/** 2D 仿射矩阵：(a, b, c, d, tx, ty) —— 展开形式 x' = a*x + c*y + tx */
export interface Mat2D {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
}

export const IDENTITY_MAT: Mat2D = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

export function matMul(m1: Mat2D, m2: Mat2D): Mat2D {
  return {
    a: m1.a * m2.a + m1.c * m2.b,
    b: m1.b * m2.a + m1.d * m2.b,
    c: m1.a * m2.c + m1.c * m2.d,
    d: m1.b * m2.c + m1.d * m2.d,
    tx: m1.a * m2.tx + m1.c * m2.ty + m1.tx,
    ty: m1.b * m2.tx + m1.d * m2.ty + m1.ty,
  };
}

export function matFromTransform(t: BoneTransform): Mat2D {
  const rad = (t.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return {
    a: cos * t.scaleX,
    b: sin * t.scaleX,
    c: -sin * t.scaleY,
    d: cos * t.scaleY,
    tx: t.x,
    ty: t.y,
  };
}

/**
 * 计算每根骨骼的世界矩阵（按拓扑顺序，父在前）。
 * 返回 Map<骨骼名, 世界矩阵>。
 */
export function computeWorldTransforms(
  bones: Bone[],
  animation: Animation | null,
  time: number
): Map<string, Mat2D> {
  const world = new Map<string, Mat2D>();
  const byName = new Map(bones.map((b) => [b.name, b]));
  const trackOf = new Map<string, BoneTrack>();
  if (animation) {
    for (const t of animation.tracks) trackOf.set(t.bone, t);
  }

  // 骨骼的本地变换 = 绑定变换 + 动画覆盖（动画里给的是"本地变换"，不是偏移）
  const localOf = (bone: Bone): BoneTransform => {
    const track = trackOf.get(bone.name);
    if (!track) return bone.bind;
    const sampled = sampleTrack(track, time);
    // 动画值优先；绑定值只在动画没给该字段时使用
    const has = track.keys.some((k) => k.transform && Object.keys(k.transform).length > 0);
    if (!has) return bone.bind;
    return {
      x: sampled.x,
      y: sampled.y,
      rotation: sampled.rotation,
      scaleX: sampled.scaleX,
      scaleY: sampled.scaleY,
    };
  };

  const resolving = new Set<string>();
  const resolve = (name: string): Mat2D => {
    const cached = world.get(name);
    if (cached) return cached;
    const bone = byName.get(name);
    if (!bone) return IDENTITY_MAT;
    if (resolving.has(name)) return IDENTITY_MAT; // 循环父链保护
    resolving.add(name);
    const local = matFromTransform(localOf(bone));
    const parentMat = bone.parent ? resolve(bone.parent) : IDENTITY_MAT;
    const m = matMul(parentMat, local);
    resolving.delete(name);
    world.set(name, m);
    return m;
  };

  for (const b of bones) resolve(b.name);
  return world;
}

/** 把点用矩阵变换 */
export function applyMat(m: Mat2D, x: number, y: number): { x: number; y: number } {
  return { x: m.a * x + m.c * y + m.tx, y: m.b * x + m.d * y + m.ty };
}

/** 计算渲染需要的包围盒（像素，含 1px 余量） */
export function computeBounds(
  skeleton: Skeleton,
  world: Map<string, Mat2D>
): { minX: number; minY: number; maxX: number; maxY: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const part of skeleton.parts) {
    if (!part.visible) continue;
    const m = world.get(part.bone) ?? IDENTITY_MAT;
    // 部件在骨骼空间的四角（以 pivot 为原点）
    const corners = [
      [-part.pivotX + part.offsetX, -part.pivotY + part.offsetY],
      [part.width - part.pivotX + part.offsetX, -part.pivotY + part.offsetY],
      [-part.pivotX + part.offsetX, part.height - part.pivotY + part.offsetY],
      [part.width - part.pivotX + part.offsetX, part.height - part.pivotY + part.offsetY],
    ];
    for (const [cx, cy] of corners) {
      const p = applyMat(m, cx, cy);
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  }
  if (!Number.isFinite(minX)) return { minX: 0, minY: 0, maxX: 1, maxY: 1 };
  return {
    minX: Math.floor(minX) - 1,
    minY: Math.floor(minY) - 1,
    maxX: Math.ceil(maxX) + 1,
    maxY: Math.ceil(maxY) + 1,
  };
}

/**
 * 把骨架在指定时刻渲染成 RGBA 图。
 *
 * 采用最近邻采样（像素风素材必须如此，双线会让颜色脏掉）。
 */
export function renderSkeleton(
  skeleton: Skeleton,
  animation: Animation | null,
  time: number,
  opts: { width: number; height: number; originX: number; originY: number }
): Uint8Array {
  const { width, height, originX, originY } = opts;
  const out = new Uint8Array(width * height * 4);
  const world = computeWorldTransforms(skeleton.bones, animation, time);

  // 按 z 排序（稳定：z 相同保持原序）
  const ordered = skeleton.parts
    .map((p, i) => ({ p, i }))
    .filter((x) => x.p.visible)
    .sort((a, b) => a.p.z - b.p.z || a.i - b.i)
    .map((x) => x.p);

  for (const part of ordered) {
    const m = world.get(part.bone) ?? IDENTITY_MAT;
    // 反变换：屏幕像素 → 部件像素
    const det = m.a * m.d - m.b * m.c;
    if (Math.abs(det) < 1e-9) continue;
    const ia = m.d / det;
    const ib = -m.b / det;
    const ic = -m.c / det;
    const id = m.a / det;
    const itx = -(ia * m.tx + ic * m.ty);
    const ity = -(ib * m.tx + id * m.ty);

    for (let sy = 0; sy < height; sy++) {
      for (let sx = 0; sx < width; sx++) {
        // 屏幕坐标（以 origin 为原点，y 向下）
        const wx = sx - originX;
        const wy = sy - originY;
        // 转到部件像素坐标
        const px = ia * wx + ic * wy + itx + part.pivotX - part.offsetX;
        const py = ib * wx + id * wy + ity + part.pivotY - part.offsetY;
        const ix = Math.floor(px);
        const iy = Math.floor(py);
        if (ix < 0 || iy < 0 || ix >= part.width || iy >= part.height) continue;
        const si = (iy * part.width + ix) * 4;
        const srcA = part.rgba[si + 3];
        if (srcA === 0) continue;
        const di = (sy * width + sx) * 4;
        // 源覆盖目标（不做混合，保持调色板索引纯净；alpha 只区分全透明/不透明）
        out[di] = part.rgba[si];
        out[di + 1] = part.rgba[si + 1];
        out[di + 2] = part.rgba[si + 2];
        out[di + 3] = srcA;
      }
    }
  }
  return out;
}

/** 校验骨架：返回错误信息数组（空 = 通过） */
export function validateSkeleton(skeleton: Skeleton): string[] {
  const errors: string[] = [];
  const names = new Set<string>();
  for (const b of skeleton.bones) {
    if (!b.name) errors.push('骨骼名为空');
    if (names.has(b.name)) errors.push(`骨骼重名: ${b.name}`);
    names.add(b.name);
  }
  for (const b of skeleton.bones) {
    if (b.parent && !names.has(b.parent)) {
      errors.push(`骨骼 ${b.name} 的父级 ${b.parent} 不存在`);
    }
  }
  // 循环检测
  for (const b of skeleton.bones) {
    const seen = new Set<string>();
    let cur = b;
    while (cur && cur.parent) {
      if (seen.has(cur.parent)) {
        errors.push(`骨骼 ${b.name} 的父链存在循环`);
        break;
      }
      seen.add(cur.parent);
      cur = skeleton.bones.find((x) => x.name === cur.parent) as Bone;
      if (!cur) break;
    }
  }
  const partNames = new Set<string>();
  for (const p of skeleton.parts) {
    if (!p.name) errors.push('部件名为空');
    if (partNames.has(p.name)) errors.push(`部件重名: ${p.name}`);
    partNames.add(p.name);
    if (!names.has(p.bone)) errors.push(`部件 ${p.name} 绑定的骨骼 ${p.bone} 不存在`);
    if (p.width <= 0 || p.height <= 0) errors.push(`部件 ${p.name} 尺寸非法`);
  }
  for (const a of skeleton.animations) {
    for (const t of a.tracks) {
      if (!names.has(t.bone)) errors.push(`动作 ${a.name} 引用了不存在的骨骼 ${t.bone}`);
    }
  }
  return errors;
}
