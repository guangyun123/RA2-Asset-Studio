/**
 * 内置 VXL 体素渲染器（兜底实现）
 *
 * 正式的 8 方向渲染器由 src/engine/render.ts 负责（render-engine）；
 * MCP 在官方模块缺失或接口不匹配时使用本实现，保证「AI 能一直看到渲染结果」。
 *
 * 算法：
 *   1. 合并所有 section 的体素（应用 HVA 矩阵；全零矩阵视为隐藏/未动画，按原样处理）
 *   2. 绕 Z 轴按方向旋转（每方向 45°），等距投影（30° 轴测）
 *   3. 2× 超采样 + 逐像素深度缓冲，按法线近似方向做明暗（顶面亮/侧面暗）
 *   4. 用调色板 RGBA 查找表上色，输出透明背景 PNG 用的 RGBA
 *
 * 这是近似渲染，用于给 AI 提供视觉反馈；不是游戏内逐像素一致的最终渲染。
 */
import { applyMatrix, Hva } from '../formats/hva';
import { Vxl, VxlSection } from '../formats/vxl';
import { scaleRgba, RgbaImage } from './png';

export interface VxlRenderOptions {
  /** 调色板 RGBA 查找表（1024 字节） */
  palette: Uint8Array;
  /** 方向：0..7（也允许小数，用于转台动画） */
  direction?: number;
  hva?: Hva;
  hvaFrame?: number;
  /** 输出放大倍数，默认 1 */
  scale?: number;
  /** 超采样倍数，默认 2（1 = 关闭） */
  supersample?: number;
  /** 输出最长边上限，默认 1024，超过会自动降低超采样 */
  maxSize?: number;
}

function matrixForSection(hva: Hva | undefined, hvaFrame: number, section: VxlSection, sectionIndex: number): number[] | null {
  if (!hva) return null;
  const frameIndex = Math.max(0, Math.min(hva.frames.length - 1, Math.floor(hvaFrame)));
  const frame = hva.frames[frameIndex];
  if (!frame) return null;
  let idx = hva.sectionNames.indexOf(section.header.name);
  if (idx < 0) idx = Math.min(sectionIndex, frame.matrices.length - 1);
  const m = frame.matrices[idx];
  if (!m || m.length < 12) return null;
  // 全零矩阵：部分 HVA 用它表示未使用的节，直接按原样处理，避免模型塌缩成一个点
  if (m.every((v) => v === 0)) return null;
  return m;
}

/** 计算某个体素的近似光照（顶面暴露最亮，侧面次之） */
function voxelShade(section: VxlSection, x: number, y: number, z: number): number {
  const { xSize, ySize, zSize, used } = section.grid;
  const at = (xx: number, yy: number, zz: number): boolean => {
    if (xx < 0 || yy < 0 || zz < 0 || xx >= xSize || yy >= ySize || zz >= zSize) return false;
    return used[(zz * ySize + yy) * xSize + xx] !== 0;
  };
  if (!at(x, y, z + 1)) return 1.0; // 顶面
  if (!at(x + 1, y, z) || !at(x, y + 1, z)) return 0.78; // 侧面
  return 0.62; // 内部面/被遮挡
}

/**
 * 渲染单个方向。
 * direction：0..7 对应 [S, SW, W, NW, N, NE, E, SE]（与 docs/API.md 约定一致）。
 */
export function renderVxlDirection(vxl: Vxl, opts: VxlRenderOptions): RgbaImage {
  const direction = opts.direction ?? 0;
  const angle = (direction * Math.PI) / 4;
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);
  const palette = opts.palette;
  if (!palette || palette.length < 1024) throw new Error('调色板查找表必须是 1024 字节 RGBA');
  const hvaFrame = opts.hvaFrame ?? 0;

  // 先做一遍投影以确定输出尺寸
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let count = 0;
  const project = (x: number, y: number, z: number): [number, number] => {
    const rx = x * cosA - y * sinA;
    const ry = x * sinA + y * cosA;
    return [(rx - ry) * Math.cos(Math.PI / 6), (rx + ry) * 0.5 - z];
  };
  const forEachVoxel = (
    cb: (
      wx: number,
      wy: number,
      wz: number,
      color: number,
      section: VxlSection,
      lx: number,
      ly: number,
      lz: number
    ) => void
  ): void => {
    vxl.sections.forEach((section, si) => {
      const matrix = matrixForSection(opts.hva, hvaFrame, section, si);
      const { xSize, ySize, zSize, used, colours } = section.grid;
      const cx = xSize / 2;
      const cy = ySize / 2;
      for (let z = 0; z < zSize; z++) {
        for (let y = 0; y < ySize; y++) {
          const rowBase = (z * ySize + y) * xSize;
          for (let x = 0; x < xSize; x++) {
            const o = rowBase + x;
            if (!used[o]) continue;
            let wx = x - cx;
            let wy = y - cy;
            let wz = z;
            if (matrix) {
              const [tx, ty, tz] = applyMatrix(matrix, wx, wy, wz);
              wx = tx;
              wy = ty;
              wz = tz;
            }
            cb(wx, wy, wz, colours[o], section, x, y, z);
          }
        }
      }
    });
  };

  forEachVoxel((x, y, z) => {
    const [sx, sy] = project(x, y, z);
    if (sx < minX) minX = sx;
    if (sx > maxX) maxX = sx;
    if (sy < minY) minY = sy;
    if (sy > maxY) maxY = sy;
    count++;
  });
  if (count === 0) throw new Error('模型没有任何体素，无法渲染');
  const pad = 2;
  const nativeW = Math.max(1, Math.ceil(maxX - minX) + pad * 2);
  const nativeH = Math.max(1, Math.ceil(maxY - minY) + pad * 2);
  const maxSize = Math.max(64, opts.maxSize ?? 1024);
  let ss = Math.max(1, Math.min(3, Math.floor(opts.supersample ?? 2)));
  while (ss > 1 && (nativeW * ss > maxSize || nativeH * ss > maxSize)) ss--;
  const width = nativeW * ss;
  const height = nativeH * ss;

  const colorBuf = new Uint8Array(width * height * 4);
  const depthBuf = new Float32Array(width * height).fill(-Infinity);
  const ox = minX - pad;
  const oy = minY - pad;

  // 第二次遍历：投影 + 深度缓冲绘制
  forEachVoxel((x, y, z, color, section, lx, ly, lz) => {
    const [sx, sy] = project(x, y, z);
    const depth = x + y + z * 0.5;
    const shade = voxelShade(section, lx, ly, lz);
    const px = Math.round((sx - ox) * ss);
    const py = Math.round((sy - oy) * ss);
    const r = palette[color * 4] * shade;
    const g = palette[color * 4 + 1] * shade;
    const b = palette[color * 4 + 2] * shade;
    for (let dy = 0; dy < ss; dy++) {
      const yy = py + dy;
      if (yy < 0 || yy >= height) continue;
      for (let dx = 0; dx < ss; dx++) {
        const xx = px + dx;
        if (xx < 0 || xx >= width) continue;
        const p = yy * width + xx;
        if (depth <= depthBuf[p]) continue;
        depthBuf[p] = depth;
        const o = p * 4;
        colorBuf[o] = r;
        colorBuf[o + 1] = g;
        colorBuf[o + 2] = b;
        colorBuf[o + 3] = 255;
      }
    }
  });

  // 超采样降采样（面积平均，得到抗锯齿边缘）
  let rgba: Uint8Array;
  if (ss === 1) {
    rgba = colorBuf;
  } else {
    rgba = new Uint8Array(nativeW * nativeH * 4);
    const inv = 1 / (ss * ss);
    for (let y = 0; y < nativeH; y++) {
      for (let x = 0; x < nativeW; x++) {
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        for (let dy = 0; dy < ss; dy++) {
          for (let dx = 0; dx < ss; dx++) {
            const p = ((y * ss + dy) * width + (x * ss + dx)) * 4;
            const alpha = colorBuf[p + 3];
            if (alpha === 0) continue;
            // 预乘后再平均，避免透明像素把边缘染黑
            r += colorBuf[p] * alpha;
            g += colorBuf[p + 1] * alpha;
            b += colorBuf[p + 2] * alpha;
            a += alpha;
          }
        }
        const o = (y * nativeW + x) * 4;
        if (a > 0) {
          rgba[o] = Math.round(r / a);
          rgba[o + 1] = Math.round(g / a);
          rgba[o + 2] = Math.round(b / a);
          rgba[o + 3] = Math.round(a * inv);
        }
      }
    }
  }

  const result: RgbaImage = { width: nativeW, height: nativeH, rgba };
  const scale = opts.scale ?? 1;
  if (scale !== 1) return scaleRgba(result, scale);
  return result;
}

/** 渲染 8 方向：[S, SW, W, NW, N, NE, E, SE] */
export function renderVxl8Directions(vxl: Vxl, opts: Omit<VxlRenderOptions, 'direction'>): RgbaImage[] {
  const out: RgbaImage[] = [];
  for (let d = 0; d < 8; d++) out.push(renderVxlDirection(vxl, { ...opts, direction: d }));
  return out;
}
