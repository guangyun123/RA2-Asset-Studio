/**
 * tileset.ts — 等距地块图集生成器
 *
 * 程序化生成 2:1 等距菱形地块，每种地形输出 16 个变体：
 *   变体编号 = 四邻边连接掩码（iso.ts 的 EDGE_NW/NE/SE/SW 位组合）
 *   - 掩码位为 1 的边：不画"断边"，与邻居无缝拼接
 *   - 掩码位为 0 的边：画暗边/高光，表示地形边界
 *
 * 输出布局：4×4 网格（16 个变体），每格 tileW × tileH，格间留 padding。
 * 这个图集可以直接当"地块素材图"用，也可以作为 AI 生成地块的几何模板。
 */

import { TILE_W, TILE_H, EDGE_NW, EDGE_NE, EDGE_SE, EDGE_SW } from './iso';
import type { RgbaImage } from '../formats/image';

export type TerrainType = 'grass' | 'water' | 'sand' | 'rock';

export interface TilesetOptions {
  type: TerrainType;
  /** 单格宽（默认 60） */
  tileW?: number;
  /** 单格高（默认 30） */
  tileH?: number;
  /** 变体间留白（默认 2） */
  padding?: number;
  /** 噪点强度 0~1（默认 0.18） */
  noise?: number;
}

export interface GeneratedTileset {
  image: RgbaImage;
  variants: number;
  /** 每个变体在图集中的位置（左上角） */
  positions: Array<{ mask: number; x: number; y: number }>;
  tileW: number;
  tileH: number;
}

/** 地形配色（基础色 / 暗边 / 高光） */
const PALETTE: Record<TerrainType, { base: [number, number, number]; dark: [number, number, number]; light: [number, number, number] }> = {
  grass: { base: [62, 118, 48], dark: [34, 70, 26], light: [96, 156, 72] },
  water: { base: [38, 78, 158], dark: [20, 44, 100], light: [86, 140, 210] },
  sand: { base: [190, 168, 112], dark: [140, 120, 74], light: [222, 204, 150] },
  rock: { base: [108, 108, 112], dark: [66, 66, 70], light: [150, 150, 156] },
};

/** 确定性伪随机（同一个 seed 每次结果相同，便于复现） */
function hashNoise(x: number, y: number, seed: number): number {
  let h = x * 374761393 + y * 668265263 + seed * 1442695040888963407;
  h = (h ^ (h >>> 13)) >>> 0;
  h = Math.imul(h, 1274126177) >>> 0;
  return (h >>> 0) / 4294967295;
}

function putPixel(img: RgbaImage, x: number, y: number, r: number, g: number, b: number, a = 255): void {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
  const o = (y * img.width + x) * 4;
  img.rgba[o] = r;
  img.rgba[o + 1] = g;
  img.rgba[o + 2] = b;
  img.rgba[o + 3] = a;
}

/**
 * 在地图画布上画一个菱形地块（以菱形中心为基准）。
 * @param cx 菱形中心的像素 X
 * @param cy 菱形中心的像素 Y
 * @param mask 四邻边连接掩码（EDGE_NW/NE/SE/SW）
 */
export function drawTile(
  img: RgbaImage,
  cx: number,
  cy: number,
  tileW: number,
  tileH: number,
  mask: number,
  type: TerrainType,
  noise: number
): void {
  const halfW = tileW / 2;
  const halfH = tileH / 2;
  const pal = PALETTE[type];
  // 每个变体用不同 seed，让噪点纹理不重复
  const seed = 1000 + mask * 37 + type.charCodeAt(0) * 13;
  const ox = Math.round(cx - halfW);
  const oy = Math.round(cy - halfH);

  for (let ty = 0; ty < tileH; ty++) {
    for (let tx = 0; tx < tileW; tx++) {
      // 以菱形中心为原点
      const dx = tx - halfW + 0.5;
      const dy = ty - halfH + 0.5;
      // 菱形方程：|dx|/halfW + |dy|/halfH <= 1
      const d = Math.abs(dx) / halfW + Math.abs(dy) / halfH;
      if (d > 1) continue; // 菱形外：透明

      // 基础色 + 噪点
      const n = hashNoise(tx, ty, seed);
      const shade = 1 + (n - 0.5) * noise * 2;
      let r = Math.min(255, Math.round(pal.base[0] * shade));
      let g = Math.min(255, Math.round(pal.base[1] * shade));
      let b = Math.min(255, Math.round(pal.base[2] * shade));

      // 边缘处理：四条边分别判断是否连接
      // 边由菱形顶点连线决定：
      //   左上半边（NW 边）：dx < 0 且 dy < 0 侧的外沿
      //   右上（NE 边）：dx > 0 且 dy < 0
      //   右下（SE 边）：dx > 0 且 dy > 0
      //   左下（SW 边）：dx < 0 且 dy > 0
      // 用"距离边界的远近"判定：d 接近 1 时在边缘
      const edgeBand = 0.14; // 边缘带宽度（相对比例）
      if (d > 1 - edgeBand) {
        // 判断当前像素属于哪条边：按 dx/dy 的符号
        let edgeBit = 0;
        if (dx < 0 && dy < 0) edgeBit = EDGE_NW;
        else if (dx >= 0 && dy < 0) edgeBit = EDGE_NE;
        else if (dx >= 0 && dy >= 0) edgeBit = EDGE_SE;
        else edgeBit = EDGE_SW;

        const connected = (mask & edgeBit) !== 0;
        if (!connected) {
          // 未连接：暗边（地形边界）
          const t = 1 - (d - (1 - edgeBand)) / edgeBand; // 越靠外越暗
          const k = 0.45 + 0.55 * t;
          r = Math.round(pal.dark[0] + (r - pal.dark[0]) * k);
          g = Math.round(pal.dark[1] + (g - pal.dark[1]) * k);
          b = Math.round(pal.dark[2] + (b - pal.dark[2]) * k);
        } else {
          // 已连接：不画暗边，但加一点高光让边缘有体积感
          const k = 0.75;
          r = Math.round(r + (pal.light[0] - r) * (1 - k) * 0.5);
          g = Math.round(g + (pal.light[1] - g) * (1 - k) * 0.5);
          b = Math.round(b + (pal.light[2] - b) * (1 - k) * 0.5);
        }
      }

      putPixel(img, ox + tx, oy + ty, r, g, b, 255);
    }
  }
}

/** 生成一张地块图集（4×4 = 16 个变体） */
export function generateTileset(opts: TilesetOptions): GeneratedTileset {
  const type = opts.type;
  if (!PALETTE[type]) throw new Error(`未知地形类型: ${type}（可选 grass/water/sand/rock）`);
  const tileW = Math.max(8, Math.min(256, Math.round(opts.tileW ?? TILE_W)));
  const tileH = Math.max(4, Math.min(256, Math.round(opts.tileH ?? TILE_H)));
  const padding = Math.max(0, Math.min(32, Math.round(opts.padding ?? 2)));
  const noise = Math.max(0, Math.min(1, opts.noise ?? 0.18));

  const cols = 4;
  const rows = 4;
  const width = cols * (tileW + padding) + padding;
  const height = rows * (tileH + padding) + padding;
  const img: RgbaImage = { width, height, rgba: new Uint8Array(width * height * 4) };

  const positions: Array<{ mask: number; x: number; y: number }> = [];
  for (let mask = 0; mask < 16; mask++) {
    const cx = mask % cols;
    const cy = Math.floor(mask / cols);
    const ox = padding + cx * (tileW + padding);
    const oy = padding + cy * (tileH + padding);
    drawTile(img, ox + tileW / 2, oy + tileH / 2, tileW, tileH, mask, type, noise);
    positions.push({ mask, x: ox, y: oy });
  }

  return { image: img, variants: 16, positions, tileW, tileH };
}
