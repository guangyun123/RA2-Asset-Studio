/**
 * iso.ts — 等距（isometric）地图工具
 *
 * RA2 / YR 的地图是 2:1 等距投影：每个地格是一个 60×30 像素的菱形
 * （宽 : 高 = 2 : 1，对应 atan(0.5) ≈ 26.565° 的地面角度）。
 *
 * 本模块提供：
 *   - 地块规格常量（宽/高/半宽/半高）
 *   - 网格坐标 ↔ 像素坐标转换
 *   - 地块四邻边连接掩码（用于自动连接：草地/水面边缘拼接）
 *   - 地块变体编号（16 种连接组合 → 图集序号）
 *
 * 说明：这里只做"地块贴图 + 布局"的数学，不涉及游戏 .map 二进制格式。
 * 导出的 PNG + JSON 可以直接用于其他引擎，或作为美术参考。
 */

/** 单个地格的等距菱形尺寸（像素）。RA2 标准是 60×30。 */
export const TILE_W = 60;
export const TILE_H = 30;

/** 半宽 / 半高（菱形中心到边的距离） */
export const TILE_HALF_W = TILE_W / 2;
export const TILE_HALF_H = TILE_H / 2;

/** 地图默认尺寸（格） */
export const DEFAULT_COLS = 32;
export const DEFAULT_ROWS = 32;

/** 地格坐标 */
export interface GridPos {
  col: number;
  row: number;
}

/** 像素坐标 */
export interface PixelPos {
  x: number;
  y: number;
}

/**
 * 网格坐标 → 该格菱形中心在地图画布上的像素坐标。
 *
 * 等距投影：
 *   screenX = (col - row) * (TILE_W / 2) + 原点X
 *   screenY = (col + row) * (TILE_H / 2) + 原点Y
 *
 * origin 默认让 col=0,row=0 的菱形中心落在 (rows * TILE_HALF_W, TILE_HALF_H)。
 */
export function gridToPixel(col: number, row: number, opts: { originX?: number; originY?: number } = {}): PixelPos {
  const ox = opts.originX ?? 0;
  const oy = opts.originY ?? 0;
  return {
    x: (col - row) * TILE_HALF_W + ox,
    y: (col + row) * TILE_HALF_H + oy,
  };
}

/**
 * 像素坐标 → 网格坐标（菱形命中测试）。
 * 返回最近的格子（四舍五入）；点在菱形外时仍然是"最近格"。
 */
export function pixelToGrid(x: number, y: number, opts: { originX?: number; originY?: number } = {}): GridPos {
  const ox = opts.originX ?? 0;
  const oy = opts.originY ?? 0;
  const dx = x - ox;
  const dy = y - oy;
  const col = (dx / TILE_HALF_W + dy / TILE_HALF_H) / 2;
  const row = (dy / TILE_HALF_H - dx / TILE_HALF_W) / 2;
  return { col: Math.round(col), row: Math.round(row) };
}

/**
 * 菱形命中测试：点 (x,y) 是否落在 (col,row) 这个菱形内。
 * 菱形方程 |dx| / halfW + |dy| / halfH <= 1
 */
export function pointInTile(x: number, y: number, col: number, row: number, opts: { originX?: number; originY?: number } = {}): boolean {
  const c = gridToPixel(col, row, opts);
  const dx = Math.abs(x - c.x);
  const dy = Math.abs(y - c.y);
  return dx / TILE_HALF_W + dy / TILE_HALF_H <= 1;
}

/**
 * 计算画布尺寸（容纳整张地图所需的像素宽高）。
 * 等距地图是菱形分布：宽 = (cols + rows) * halfW，高 = (cols + rows) * halfH + TILE_H。
 */
export function canvasSize(cols: number, rows: number): { width: number; height: number; originX: number; originY: number } {
  const width = (cols + rows) * TILE_HALF_W + TILE_W;
  const height = (cols + rows) * TILE_HALF_H + TILE_H;
  // 让 col=0,row=0 的菱形中心落在 (rows * halfW, halfH)：
  // 这样整张地图在画布上居中（最左的 col=0,row=rows-1 的菱形右边缘贴近 0）
  const originX = rows * TILE_HALF_W;
  const originY = TILE_HALF_H;
  return { width, height, originX, originY };
}

/**
 * 四邻边方向掩码（自动连接用）。
 * 顺序固定为：左上(NW)、右上(NE)、右下(SE)、左下(SW)，
 * 与等距地图的四个邻格对应：
 *   NW = (col-1, row)   向左上
 *   NE = (col, row-1)   向右上
 *   SE = (col+1, row)   向右下
 *   SW = (col, row+1)   向左下
 */
export const EDGE_NW = 1;
export const EDGE_NE = 2;
export const EDGE_SE = 4;
export const EDGE_SW = 8;

/** 四邻格偏移（与上面的掩码顺序一致） */
export const NEIGHBORS: Array<{ dx: number; dy: number; bit: number; name: string }> = [
  { dx: -1, dy: 0, bit: EDGE_NW, name: 'NW' },
  { dx: 0, dy: -1, bit: EDGE_NE, name: 'NE' },
  { dx: 1, dy: 0, bit: EDGE_SE, name: 'SE' },
  { dx: 0, dy: 1, bit: EDGE_SW, name: 'SW' },
];

/**
 * 计算某格的四邻边连接掩码。
 * @param sameTerrain 判断两个格子是否"同一地形"（同类型才连边）
 */
export function edgeMask(
  col: number,
  row: number,
  sameTerrain: (nc: number, nr: number) => boolean
): number {
  let mask = 0;
  for (const nb of NEIGHBORS) {
    if (sameTerrain(col + nb.dx, row + nb.dy)) mask |= nb.bit;
  }
  return mask;
}

/**
 * 16 种连接组合 → 图集变体序号。
 * 直接按掩码顺序排列（0..15），生成地块图集时按这个顺序摆放即可。
 */
export function variantIndex(mask: number): number {
  return mask & 0x0f;
}

/** 掩码可读描述（调试用） */
export function describeMask(mask: number): string {
  const parts: string[] = [];
  if (mask & EDGE_NW) parts.push('NW');
  if (mask & EDGE_NE) parts.push('NE');
  if (mask & EDGE_SE) parts.push('SE');
  if (mask & EDGE_SW) parts.push('SW');
  return parts.length ? parts.join('+') : '孤立';
}
