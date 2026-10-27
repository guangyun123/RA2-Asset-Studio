/**
 * Westwood PAL 调色板格式
 *
 * 结构（逆向自 SHP Builder / VXLSE 源码与真实游戏文件验证）：
 *   - 固定 768 字节
 *   - 每项 3 字节 R,G,B（注意：Westwood 的 PAL 是 RGB 顺序）
 *   - 每个分量 6 位（0..63），显示时左移 2 位扩展为 8 位
 *
 * 样本验证：VXL\vxlse\palettes\RA2\unittem.pal，最大分量 = 63，总长 768。
 */
import { readFileSync, writeFileSync } from 'node:fs';

export interface Palette {
  /** 768 字节原始数据（R,G,B × 256），6 位分量 */
  raw: Uint8Array;
  /** 解析后的 RGB，0..63 */
  rgb6: Array<[number, number, number]>;
}

/** 6 位分量扩展为 8 位（与游戏/XCC 的显示方式一致：v << 2） */
export function expand6to8(v: number): number {
  return (v & 0x3f) << 2;
}

/** 8 位收缩为 6 位 */
export function shrink8to6(v: number): number {
  return (v >> 2) & 0x3f;
}

export function decodePal(buf: Uint8Array): Palette {
  if (buf.length < 768) throw new Error(`PAL 文件太短: ${buf.length} 字节（应为 768）`);
  const raw = buf.slice(0, 768);
  const rgb6: Array<[number, number, number]> = new Array(256);
  for (let i = 0; i < 256; i++) {
    rgb6[i] = [raw[i * 3], raw[i * 3 + 1], raw[i * 3 + 2]];
  }
  return { raw, rgb6 };
}

export function encodePal(pal: Palette): Uint8Array {
  const out = new Uint8Array(768);
  for (let i = 0; i < 256; i++) {
    const [r, g, b] = pal.rgb6[i] ?? [0, 0, 0];
    out[i * 3] = r & 0x3f;
    out[i * 3 + 1] = g & 0x3f;
    out[i * 3 + 2] = b & 0x3f;
  }
  return out;
}

/** 转 RGBA 查找表（256 × 4），用于渲染 8 位索引像素 */
export function paletteToRgba(pal: Palette): Uint8Array {
  const out = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const [r, g, b] = pal.rgb6[i] ?? [0, 0, 0];
    out[i * 4] = expand6to8(r);
    out[i * 4 + 1] = expand6to8(g);
    out[i * 4 + 2] = expand6to8(b);
    out[i * 4 + 3] = i === 0 ? 0 : 255;
  }
  return out;
}

export function parsePalFile(path: string): Palette {
  return decodePal(readFileSync(path));
}

export function savePalFile(path: string, pal: Palette): void {
  writeFileSync(path, encodePal(pal));
}

/** 从一个 24 位 RGB 缓冲区构造调色板（用于从图片生成 PAL） */
export function paletteFromRgba(rgba: Uint8Array): Palette {
  const raw = new Uint8Array(768);
  const rgb6: Array<[number, number, number]> = new Array(256);
  // 前 16 项保留为黑色（游戏约定）
  for (let i = 0; i < 256; i++) {
    const off = i * 4;
    const r = shrink8to6(rgba[off] ?? 0);
    const g = shrink8to6(rgba[off + 1] ?? 0);
    const b = shrink8to6(rgba[off + 2] ?? 0);
    rgb6[i] = [r, g, b];
    raw[i * 3] = r;
    raw[i * 3 + 1] = g;
    raw[i * 3 + 2] = b;
  }
  return { raw, rgb6 };
}
