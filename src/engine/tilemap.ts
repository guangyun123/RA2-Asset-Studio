/**
 * tilemap.ts — 等距地图渲染器
 *
 * 把「布局数组 + 地形类型」渲染成一整张等距地图 PNG：
 *   - 自动连接：每格按四邻是否为同类地形计算掩码（iso.ts 的 edgeMask）
 *   - 遮挡顺序：从远端（row 小、col 小）往近端画，近处格子覆盖远处
 *   - 支持多层（同一格可以叠加地形，如草地+道路），用 layers 数组表示
 *
 * 输出的是"美术用的地图图"，不是游戏 .map 二进制。
 */

import { TILE_W, TILE_H, canvasSize, gridToPixel } from './iso';
import { drawTile, type TerrainType } from './tileset';
import type { RgbaImage } from '../formats/image';

/** 地图布局：每个格子一个地形类型（null = 空） */
export type TerrainGrid = Array<Array<TerrainType | null>>;

export interface RenderMapOptions {
  /** 布局：cells[row][col] */
  cells: TerrainGrid;
  /** 单格宽（默认 60） */
  tileW?: number;
  /** 单格高（默认 30） */
  tileH?: number;
  /** 噪点强度（默认 0.18） */
  noise?: number;
  /** 背景色（默认透明） */
  background?: [number, number, number, number];
}

/**
 * 判断两个格子是否"同一地形"（用于自动连接）。
 * 空格的相邻不算连接。
 */
function sameTerrain(cells: TerrainGrid, rows: number, cols: number, a: TerrainType | null, col: number, row: number): boolean {
  if (col < 0 || row < 0 || col >= cols || row >= rows) return false;
  return cells[row][col] === a && a !== null;
}

/** 渲染整张地图 */
export function renderTilemap(opts: RenderMapOptions): RgbaImage {
  const cells = opts.cells;
  if (!Array.isArray(cells) || !cells.length) throw new Error('cells 不能为空');
  const rows = cells.length;
  const cols = cells[0].length;
  if (cols <= 0) throw new Error('cells[0] 不能为空');
  const tileW = Math.max(8, Math.min(256, Math.round(opts.tileW ?? TILE_W)));
  const tileH = Math.max(4, Math.min(256, Math.round(opts.tileH ?? TILE_H)));
  const noise = Math.max(0, Math.min(1, opts.noise ?? 0.18));
  const cs = canvasSize(cols, rows);

  const img: RgbaImage = { width: cs.width, height: cs.height, rgba: new Uint8Array(cs.width * cs.height * 4) };
  // 背景
  if (opts.background) {
    const [r, g, b, a] = opts.background;
    for (let i = 0; i < img.rgba.length; i += 4) {
      img.rgba[i] = r;
      img.rgba[i + 1] = g;
      img.rgba[i + 2] = b;
      img.rgba[i + 3] = a;
    }
  }

  // 遮挡顺序：先画远端（row 小 → 大），同 row 内 col 小 → 大
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const type = cells[row][col];
      if (!type) continue;
      // 自动连接掩码：四邻同类
      let mask = 0;
      if (sameTerrain(cells, rows, cols, type, col - 1, row)) mask |= 1; // NW
      if (sameTerrain(cells, rows, cols, type, col, row - 1)) mask |= 2; // NE
      if (sameTerrain(cells, rows, cols, type, col + 1, row)) mask |= 4; // SE
      if (sameTerrain(cells, rows, cols, type, col, row + 1)) mask |= 8; // SW
      const p = gridToPixel(col, row, { originX: cs.originX, originY: cs.originY });
      drawTile(img, p.x, p.y, tileW, tileH, mask, type, noise);
    }
  }
  return img;
}

/**
 * 生成一个测试用布局（一片草地 + 中间一滩水 + 一小片沙地）。
 * 用于验证渲染器和给用户一个起步模板。
 */
export function sampleLayout(cols: number, rows: number): TerrainGrid {
  const grid: TerrainGrid = [];
  for (let r = 0; r < rows; r++) {
    const rowArr: Array<TerrainType | null> = [];
    for (let c = 0; c < cols; c++) {
      let t: TerrainType = 'grass';
      // 中间一个椭圆水塘
      const dx = (c - cols / 2) / (cols * 0.22);
      const dy = (r - rows / 2) / (rows * 0.22);
      if (dx * dx + dy * dy < 1) t = 'water';
      // 角落一小片沙地
      if (c < cols * 0.22 && r > rows * 0.72) t = 'sand';
      rowArr.push(t);
    }
    grid.push(rowArr);
  }
  return grid;
}
