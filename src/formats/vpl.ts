/**
 * VPL 体素光照表（Westwood / RA2 / TS）
 *
 * 格式已由 reverse-analyst 逐字节解出，并在真实样本
 * `VXL/vpl editor/voxels.vpl`（8,976 字节）上验证：
 *
 *   header  16 字节   u32 × 4 = [16, 31, 32, 0xCDCDCDCD]
 *   palette 768 字节  256 × RGB（每分量 8 位，样本中最大 255）
 *   remap   8192 字节 32 个 sector × 256 个 colorIndex
 *
 * 语义：
 *   outPaletteIndex = remap[sector * 256 + colorIndex]
 *   RGB             = palette[outPaletteIndex * 3 .. +3]
 *
 * - sector 0..31 由暗到亮；实测第 8 组与恒等映射有 199/256 项相同，≈中性光照。
 * - colorIndex 是体素原来的调色板索引（0..255）。
 * - header[0]/header[1] = 16/31，与 VXL 的 start/endPaletteRemap 一致；
 *   header[2] = 32（与 sector 数一致，推测为 sector 数）；header[3] = 0xCDCDCDCD
 *   （MSVC Debug 未初始化内存填充，疑似废弃字段，原样保留以保证 round-trip）。
 *
 * `docs/reverse-engineering/VPL-FORMAT.md`（reverse-analyst，IL 反汇编 + 样本验证）：
 *
 * - header[0]/[1] = 16/31，调色板重映射区间的起止，与 VXL 的 start/endPaletteRemap
 *   同值同义（16..31 共 16 个阵营重映射色）。
 * - header[2] = 32：光照档位数（【推断】编辑器两处都硬编码 32，并不从该字段读取；
 *   本模块按固定 32 解析，但仍原样保留该字段）。
 * - header[3] = 0xCDCDCDCD：Windows Debug heap 未初始化填充，无意义、读写都当垃圾，
 *   但为 round-trip 原样保留。
 * - palette 每分量是 **8 位（0..255）**。与本机 `unittem.pal` 的逐字节对照给出
 *   实测换算：`v === 0 ? 0 : (v << 2) | 3` —— **不是** `v << 2`，也不是
 *   `round(v*255/63)`（后者对 52→211、41→167、30→123 都不成立）。
 *   颜色索引 2..239 共 714 字节 100% 吻合；0/1/240..254 是 VPL 用的标准特殊色。
 *   可用 `paletteFromPal6()` 做换算。
 * - sector 0..31 是**光照档位（light level）**，0 最暗 → 31 最亮，不是方向；
 *   第 8 档 ≈ 中性（与恒等映射 199/256 相同，亮度比 1.004）。
 *   第 8 档的例外项规律：idx 0→205(0xCD)、32→15、42→14、52→13、63→12、
 *   142→118、idx≥205→204(0xCC)。
 *
 * 未知（见 VPL-FORMAT.md §6）：`normal(0..243) → sector(0..31)` 的映射、
 * 以及游戏侧如何索引这张表；VPL 文件本身不含这两条信息。
 */
import { readFileSync, writeFileSync } from 'node:fs';

/** 完整文件长度：16 + 768 + 8192 */
export const VPL_FILE_SIZE = 8976;
/** 头部长度（4 × u32） */
export const VPL_HEADER_SIZE = 16;
/** 调色板长度（256 × RGB） */
export const VPL_PALETTE_SIZE = 768;
/** 光照层数（sector） */
export const VPL_SECTOR_COUNT = 32;
/** 每层覆盖的调色板索引数 */
export const VPL_COLOR_COUNT = 256;
/** 重映射表长度（32 × 256） */
export const VPL_REMAP_SIZE = VPL_SECTOR_COUNT * VPL_COLOR_COUNT;
/** header 之后的数据长度（palette + remap） */
export const VPL_BODY_SIZE = VPL_PALETTE_SIZE + VPL_REMAP_SIZE;
/** header[0]：与 VXL 的 startPaletteRemap 同义（样本 16） */
export const VPL_DEFAULT_START_REMAP = 16;
/** header[1]：与 VXL 的 endPaletteRemap 同义（样本 31） */
export const VPL_DEFAULT_END_REMAP = 31;
/** 实测最接近中性光照的 sector（与恒等映射 199/256 相同） */
export const VPL_NEUTRAL_SECTOR = 8;

/** VPL：header 4 × u32 + 调色板 + 光照重映射表 */
export interface Vpl {
  /** 4 个 u32 头部字段（小端） */
  header: Uint32Array;
  /** 256 × RGB，长度 768；每分量按文件原值（样本为 8 位） */
  palette: Uint8Array;
  /** 32 × 256，长度 8192；值是调色板索引 */
  remap: Uint8Array;
}

function readU32(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

function writeU32(b: Uint8Array, o: number, v: number): void {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
  b[o + 2] = (v >>> 16) & 0xff;
  b[o + 3] = (v >>> 24) & 0xff;
}

function assertInteger(value: number, what: string): void {
  if (!Number.isInteger(value)) throw new RangeError(`${what} 必须是整数: ${value}`);
}

/** 解析 VPL（严格校验总长度 = 8976 字节） */
export function decodeVpl(buf: Uint8Array): Vpl {
  if (buf.length !== VPL_FILE_SIZE) {
    throw new Error(`VPL 长度应为 ${VPL_FILE_SIZE} 字节，实际 ${buf.length}`);
  }
  const header = new Uint32Array(4);
  for (let i = 0; i < 4; i++) header[i] = readU32(buf, i * 4);
  const palette = buf.slice(VPL_HEADER_SIZE, VPL_HEADER_SIZE + VPL_PALETTE_SIZE);
  const remap = buf.slice(VPL_HEADER_SIZE + VPL_PALETTE_SIZE, VPL_FILE_SIZE);
  return { header, palette, remap };
}

/** 序列化 VPL（header + palette + remap，round-trip 字节一致） */
export function encodeVpl(vpl: Vpl): Uint8Array {
  if (vpl.header.length !== 4) {
    throw new Error(`VPL header 必须是 4 个 u32，实际 ${vpl.header.length}`);
  }
  if (vpl.palette.length !== VPL_PALETTE_SIZE) {
    throw new Error(`VPL palette 长度应为 ${VPL_PALETTE_SIZE}，实际 ${vpl.palette.length}`);
  }
  if (vpl.remap.length !== VPL_REMAP_SIZE) {
    throw new Error(`VPL remap 长度应为 ${VPL_REMAP_SIZE}，实际 ${vpl.remap.length}`);
  }
  const out = new Uint8Array(VPL_FILE_SIZE);
  for (let i = 0; i < 4; i++) writeU32(out, i * 4, vpl.header[i]);
  out.set(vpl.palette, VPL_HEADER_SIZE);
  out.set(vpl.remap, VPL_HEADER_SIZE + VPL_PALETTE_SIZE);
  return out;
}

/** header[0]：startPaletteRemap（样本 = 16） */
export function vplStartPaletteRemap(vpl: Vpl): number {
  return vpl.header[0];
}

/** header[1]：endPaletteRemap（样本 = 31） */
export function vplEndPaletteRemap(vpl: Vpl): number {
  return vpl.header[1];
}

/** 取调色板第 index 项 RGB（文件原值） */
export function paletteColor(vpl: Vpl, index: number): [number, number, number] {
  assertInteger(index, '调色板索引');
  if (index < 0 || index >= VPL_COLOR_COUNT) {
    throw new RangeError(`调色板索引越界: ${index}（0..${VPL_COLOR_COUNT - 1}）`);
  }
  const o = index * 3;
  return [vpl.palette[o], vpl.palette[o + 1], vpl.palette[o + 2]];
}

/**
 * 核心查询：给定光照层（sector）与原始调色板索引（colorIndex），
 * 返回重映射后的调色板索引。
 */
export function applyVpl(vpl: Vpl, sector: number, colorIndex: number): number {
  assertInteger(sector, 'sector');
  assertInteger(colorIndex, 'colorIndex');
  if (sector < 0 || sector >= VPL_SECTOR_COUNT) {
    throw new RangeError(`VPL sector 越界: ${sector}（0..${VPL_SECTOR_COUNT - 1}）`);
  }
  if (colorIndex < 0 || colorIndex >= VPL_COLOR_COUNT) {
    throw new RangeError(`VPL colorIndex 越界: ${colorIndex}（0..${VPL_COLOR_COUNT - 1}）`);
  }
  return vpl.remap[sector * VPL_COLOR_COUNT + colorIndex];
}

/** 核心查询 + 调色板查表：直接得到该光照下的 RGB */
export function applyVplRgb(vpl: Vpl, sector: number, colorIndex: number): [number, number, number] {
  return paletteColor(vpl, applyVpl(vpl, sector, colorIndex));
}

/** 写入某一项重映射值（会检查范围；返回原值） */
export function setVplRemap(
  vpl: Vpl,
  sector: number,
  colorIndex: number,
  paletteIndex: number
): number {
  assertInteger(paletteIndex, 'paletteIndex');
  if (paletteIndex < 0 || paletteIndex >= VPL_COLOR_COUNT) {
    throw new RangeError(`paletteIndex 越界: ${paletteIndex}（0..${VPL_COLOR_COUNT - 1}）`);
  }
  const old = applyVpl(vpl, sector, colorIndex);
  vpl.remap[sector * VPL_COLOR_COUNT + colorIndex] = paletteIndex;
  return old;
}

/** 写入调色板某一项 RGB（分量按 0..255 截断） */
export function setPaletteColor(
  vpl: Vpl,
  index: number,
  rgb: [number, number, number]
): void {
  assertInteger(index, '调色板索引');
  if (index < 0 || index >= VPL_COLOR_COUNT) {
    throw new RangeError(`调色板索引越界: ${index}（0..${VPL_COLOR_COUNT - 1}）`);
  }
  const o = index * 3;
  for (let i = 0; i < 3; i++) vpl.palette[o + i] = Math.max(0, Math.min(255, Math.round(rgb[i])));
}

/**
 * 把 6 位分量的 `.pal` 调色板（768 字节）换算为 VPL 的 8 位分量（768 字节）。
 *
 * 实测映射（`voxels.vpl` 自带 palette vs `unittem.pal`）：
 *   `v === 0 ? 0 : min(255, (v << 2) | 3)`，即 6 位值左移 2 位后低两位填 1。
 *   对颜色索引 **2..239（714 字节）逐字节 100% 吻合**；不匹配的只有
 *   idx 0/1/240..254 —— 这些位置 VPL 用的是标准 RA2 特殊色（纯黑/品红/
 *   255 高亮色），本来就不来自 `.pal`。
 *
 * 注意：VPL-FORMAT.md §2.2 写的 `round(v*255/63)` 只在部分值上巧合成立
 * （63→255、59→239…），但 52→211（round 得 210）、41→167（round 得 166）、
 * 30→123（round 得 121）等不符；以本函数的实测映射为准。
 */
export function paletteFromPal6(pal6: Uint8Array): Uint8Array {
  if (pal6.length !== VPL_PALETTE_SIZE) {
    throw new Error(`PAL 调色板长度应为 ${VPL_PALETTE_SIZE}，实际 ${pal6.length}`);
  }
  const out = new Uint8Array(VPL_PALETTE_SIZE);
  for (let i = 0; i < VPL_PALETTE_SIZE; i++) {
    const v = pal6[i] & 0x3f;
    out[i] = v === 0 ? 0 : Math.min(255, (v << 2) | 3);
  }
  return out;
}

/** 取某一层的重映射表（只读视图，长度 256） */
export function remapSector(vpl: Vpl, sector: number): Uint8Array {
  assertInteger(sector, 'sector');
  if (sector < 0 || sector >= VPL_SECTOR_COUNT) {
    throw new RangeError(`VPL sector 越界: ${sector}（0..${VPL_SECTOR_COUNT - 1}）`);
  }
  return vpl.remap.subarray(sector * VPL_COLOR_COUNT, (sector + 1) * VPL_COLOR_COUNT);
}

// ─────────────────────────────────────────────────────────────────────────────
// 与 docs/reverse-engineering/VPL-FORMAT.md 的命名对齐（兼容别名）
// 文档里的字段名：remapStart / remapEnd / sectorCount / sections；
// 查色函数签名是 vplColor(vpl, colorIndex, sector) —— 注意参数顺序。
// ─────────────────────────────────────────────────────────────────────────────

/** header[0]（文档命名：remapStart） */
export function vplRemapStart(vpl: Vpl): number {
  return vpl.header[0];
}

/** header[1]（文档命名：remapEnd） */
export function vplRemapEnd(vpl: Vpl): number {
  return vpl.header[1];
}

/** 光照档位数（固定 32；文档 header[2] 也记录这个值） */
export function vplSectorCount(vpl: Vpl): number {
  return vpl.header[2] === VPL_SECTOR_COUNT ? vpl.header[2] : VPL_SECTOR_COUNT;
}

/** 32 张 256 字节的表（文档命名：sections；返回只读视图数组） */
export function vplSections(vpl: Vpl): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let sector = 0; sector < VPL_SECTOR_COUNT; sector++) {
    out.push(remapSector(vpl, sector));
  }
  return out;
}

/**
 * 文档 `VPL-FORMAT.md` 的查色签名：`vplColor(vpl, colorIndex, sector)`。
 * 注意本函数参数顺序是 **colorIndex, sector**（与 `applyVpl(sector, colorIndex)` 相反）。
 */
export function vplColor(
  vpl: Vpl,
  colorIndex: number,
  sector: number
): [number, number, number] {
  return applyVplRgb(vpl, sector, colorIndex);
}


/**
 * 新建空 VPL：header 用样本默认值，palette 全 0，remap 每层都是恒等映射。
 */
export function createEmptyVpl(): Vpl {
  const remap = new Uint8Array(VPL_REMAP_SIZE);
  for (let sector = 0; sector < VPL_SECTOR_COUNT; sector++) {
    for (let color = 0; color < VPL_COLOR_COUNT; color++) {
      remap[sector * VPL_COLOR_COUNT + color] = color;
    }
  }
  return {
    header: new Uint32Array([VPL_DEFAULT_START_REMAP, VPL_DEFAULT_END_REMAP, 32, 0xcdcdcdcd]),
    palette: new Uint8Array(VPL_PALETTE_SIZE),
    remap,
  };
}

export function parseVplFile(path: string): Vpl {
  return decodeVpl(readFileSync(path));
}

export function saveVplFile(path: string, vpl: Vpl): void {
  writeFileSync(path, encodeVpl(vpl));
}
