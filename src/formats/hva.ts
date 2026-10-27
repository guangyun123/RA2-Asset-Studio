/**
 * HVA 动画格式（Hierarchical Voxel Animation）
 *
 * 结构（由真实游戏文件 xv-24.hva / xv-24tur.hva 完整验证）：
 *
 *   u8  reserved[16]      全 0（保留区，可能是 2000 版标记）
 *   u32 frameCount
 *   u32 sectionCount
 *   char sectionName[16] × sectionCount   ASCIIZ）
 *   for each frame:
 *     for each section:
 *       f32 transform[12]   3×4 矩阵（旋转 3×3 + 平移 3）
 *
 * 验证：
 *   xv-24tur.hva (88B) = 16 + 4 + 4 + 16 + 1帧×1节×48
 *   xv-24.hva (856B)   = 16 + 4 + 4 + 4×16 + 4帧×4节×48
 */
import { readFileSync, writeFileSync } from 'node:fs';

export const HVA_RESERVED_SIZE = 16;
export const HVA_TRANSFORM_SIZE = 12;

export interface HvaSectionMatrix {
  /** 3×4 矩阵，行优先：r0..r11 */
  matrix: number[];
}

export interface HvaFrame {
  /** 每个 section 一个矩阵（与 sectionNames 一一对应） */
  matrices: number[][];
}

export interface Hva {
  sectionNames: string[];
  frames: HvaFrame[];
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

function readF32(b: Uint8Array, o: number): number {
  const dv = new DataView(b.buffer, b.byteOffset + o, 4);
  return dv.getFloat32(0, true);
}

function writeF32(b: Uint8Array, o: number, v: number): void {
  const dv = new DataView(b.buffer, b.byteOffset + o, 4);
  dv.setFloat32(0, v, true);
}

function readName16(b: Uint8Array, o: number): string {
  let s = '';
  for (let i = 0; i < 16; i++) {
    const c = b[o + i];
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s;
}

function writeName16(b: Uint8Array, o: number, name: string): void {
  for (let i = 0; i < 16; i++) {
    b[o + i] = i < name.length ? name.charCodeAt(i) & 0xff : 0;
  }
}

export function identityMatrix(): number[] {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
}

export function decodeHva(buf: Uint8Array): Hva {
  if (buf.length < HVA_RESERVED_SIZE + 8) throw new Error(`HVA 太小: ${buf.length}`);
  const frameCount = readU32(buf, 16);
  const sectionCount = readU32(buf, 20);
  if (frameCount === 0) throw new Error('HVA 帧数为 0');
  if (sectionCount === 0 || sectionCount > 4096) throw new Error(`HVA section 数异常: ${sectionCount}`);
  const namesOfs = 24;
  const namesEnd = namesOfs + sectionCount * 16;
  if (namesEnd > buf.length) throw new Error(`HVA section 名称越界: ${namesEnd} > ${buf.length}`);
  const sectionNames: string[] = [];
  for (let i = 0; i < sectionCount; i++) sectionNames.push(readName16(buf, namesOfs + i * 16));

  const frameSize = sectionCount * HVA_TRANSFORM_SIZE * 4;
  const framesEnd = namesEnd + frameCount * frameSize;
  if (framesEnd > buf.length) throw new Error(`HVA 帧数据越界: ${framesEnd} > ${buf.length}`);
  const frames: HvaFrame[] = [];
  for (let f = 0; f < frameCount; f++) {
    const matrices: number[][] = [];
    for (let s = 0; s < sectionCount; s++) {
      const o = namesEnd + f * frameSize + s * HVA_TRANSFORM_SIZE * 4;
      const m: number[] = new Array(12);
      for (let k = 0; k < 12; k++) m[k] = readF32(buf, o + k * 4);
      matrices.push(m);
    }
    frames.push({ matrices });
  }
  return { sectionNames, frames };
}

export function encodeHva(hva: Hva): Uint8Array {
  const frameCount = hva.frames.length;
  const sectionCount = hva.sectionNames.length;
  if (frameCount === 0) throw new Error('HVA 至少需要 1 帧');
  if (sectionCount === 0) throw new Error('HVA 至少需要 1 个 section');
  const frameSize = sectionCount * HVA_TRANSFORM_SIZE * 4;
  const total = 24 + sectionCount * 16 + frameCount * frameSize;
  const out = new Uint8Array(total);
  // 前 16 字节保留
  writeU32(out, 16, frameCount);
  writeU32(out, 20, sectionCount);
  for (let i = 0; i < sectionCount; i++) writeName16(out, 24 + i * 16, hva.sectionNames[i]);
  const framesOfs = 24 + sectionCount * 16;
  for (let f = 0; f < frameCount; f++) {
    const frame = hva.frames[f];
    for (let s = 0; s < sectionCount; s++) {
      const m = frame.matrices[s] ?? identityMatrix();
      const o = framesOfs + f * frameSize + s * HVA_TRANSFORM_SIZE * 4;
      for (let k = 0; k < 12; k++) writeF32(out, o + k * 4, m[k] ?? (k % 5 === 0 ? 1 : 0));
    }
  }
  return out;
}

export function createEmptyHva(sectionNames: string[], frameCount = 1): Hva {
  const frames: HvaFrame[] = [];
  for (let f = 0; f < frameCount; f++) {
    frames.push({ matrices: sectionNames.map(() => identityMatrix()) });
  }
  return { sectionNames, frames };
}

export function parseHvaFile(path: string): Hva {
  return decodeHva(readFileSync(path));
}

export function saveHvaFile(path: string, hva: Hva): void {
  writeFileSync(path, encodeHva(hva));
}

/** 把 3×4 矩阵应用到点 */
export function applyMatrix(m: number[], x: number, y: number, z: number): [number, number, number] {
  return [
    m[0] * x + m[1] * y + m[2] * z + m[3],
    m[4] * x + m[5] * y + m[6] * z + m[7],
    m[8] * x + m[9] * y + m[10] * z + m[11],
  ];
}
