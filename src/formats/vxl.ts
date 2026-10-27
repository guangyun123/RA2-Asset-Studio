/**
 * VXL 体素模型格式（Westwood Voxel）
 *
 * 结构（逆向自 vcf/Voxel.pas 源码 + 真实游戏文件 xv-24.vxl / xv-24tur.vxl 验证）：
 *
 *   Header（802 字节）:
 *     char magic[16]       "Voxel Animation\0"
 *     u32  unknown         = 1
 *     u32  numSections
 *     u32  numSections2
 *     u32  bodySize        从 BodyOfs 到 Tailers 起始的字节数
 *     u8   startPaletteRemap
 *     u8   endPaletteRemap
 *     u8   paletteData[768] 几乎永远未使用（全 0）
 *
 *   SectionHeader（28 字节 × N）:
 *     char name[16]        ASCIIZ，如 "Body"/"Turret"
 *     i32  number
 *     i32  unknown1        = 1
 *     i32  unknown2        = 2
 *
 *   Body（bodySize 字节）：各 section 的 span 数据，用 tailer 中的相对偏移定位
 *
 *   Tailer（× N，可能是 104 字节或 92 字节两个变体）:
 *     i32 spanStartOfs   相对 BodyOfs：SpanStart 数组（xSize*ySize × i32）
 *     i32 spanEndOfs     相对 BodyOfs：SpanEnd 数组
 *     i32 spanDataOfs    相对 BodyOfs：span 数据
 *     f32 det
 *     f32 transform[12]  3×4 变换矩阵
 *     f32 minBounds[3]
 *     f32 maxBounds[3]
 *     XSize, YSize, ZSize, Unknown  —— 标准变体为 4×i32（104B）
 *                                     紧凑变体为 4×u8 （ 92B）
 *
 *   Span 数据（每个 (x,y) 列的 z 段）：
 *     u8 skip       // 跳过（空）的 z 数量
 *     u8 count      // 接下来连续体素数量
 *     u8 color, u8 normal × count
 *     u8 count2     // 校验，必须 === count
 *
 * 验证样本：
 *   - xv-24.vxl: 4 sections 180x103x66，92B tailer，span 数组 74160B = 18540×4
 *   - xv-24tur.vxl: 1 section 186x93x55，92B tailer
 *
 * 两个 tailer 变体都会被自动识别；写出时默认标准 104B，可用 compact 选项写 92B。
 */
import { readFileSync, writeFileSync } from 'node:fs';

export const VXL_MAGIC = 'Voxel Animation';
export const VXL_HEADER_SIZE = 802;
export const VXL_SECTION_HEADER_SIZE = 28;
export const VXL_TAILER_SIZE = 104;
export const VXL_TAILER_COMPACT_SIZE = 92;

export interface VxlSectionHeader {
  name: string;
  number: number;
  unknown1: number;
  unknown2: number;
}

export interface VxlTailer {
  spanStartOfs: number;
  spanEndOfs: number;
  spanDataOfs: number;
  det: number;
  transform: number[]; // 12
  minBounds: [number, number, number];
  maxBounds: [number, number, number];
  xSize: number;
  ySize: number;
  zSize: number;
  unknown: number;
}

export interface VxlVoxelGrid {
  xSize: number;
  ySize: number;
  zSize: number;
  /** 调色板索引，长度 x*y*z */
  colours: Uint8Array;
  /** 法线索引，长度 x*y*z */
  normals: Uint8Array;
  /** 1=该位置有体素 */
  used: Uint8Array;
}

export interface VxlSection {
  header: VxlSectionHeader;
  tailer: VxlTailer;
  grid: VxlVoxelGrid;
}

export interface Vxl {
  sections: VxlSection[];
  startPaletteRemap: number;
  endPaletteRemap: number;
  paletteData: Uint8Array;
  /** 源文件使用的 tailer 版式 */
  tailerVariant: 'standard' | 'compact';
}

export interface VxlSaveOptions {
  /** 写出 tailer 版式，默认沿用读取时的版式 */
  tailerVariant?: 'standard' | 'compact';
}

function readI32(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) | 0;
}

function readU32(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

function readF32(b: Uint8Array, o: number): number {
  const dv = new DataView(b.buffer, b.byteOffset + o, 4);
  return dv.getFloat32(0, true);
}

function writeI32(b: Uint8Array, o: number, v: number): void {
  b[o] = v & 0xff;
  b[o + 1] = (v >> 8) & 0xff;
  b[o + 2] = (v >> 16) & 0xff;
  b[o + 3] = (v >> 24) & 0xff;
}

function writeU32(b: Uint8Array, o: number, v: number): void {
  writeI32(b, o, v | 0);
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

/** 解析 span 数据到三维网格
 *
 * 关键语义（来自 Voxel.pas SaveToFileBody 验证）：
 *   - spanStart/spanEnd 是相对 spanDataOfs 的字节偏移，spanEnd 为 inclusive
 *   - 每列数据 [start..end] 内是若干段：skip(1B) count(1B) [colour,normal]×count check(1B)
 *   - 数据尾部可能有哑段 skip,0,0（剩余的 z 全部为空）
 */
function decodeSpans(
  body: Uint8Array,
  tailer: VxlTailer
): VxlVoxelGrid {
  const { xSize, ySize, zSize } = tailer;
  const grid: VxlVoxelGrid = {
    xSize,
    ySize,
    zSize,
    colours: new Uint8Array(xSize * ySize * zSize),
    normals: new Uint8Array(xSize * ySize * zSize),
    used: new Uint8Array(xSize * ySize * zSize),
  };
  const spanCount = xSize * ySize;
  const spanStartOfs = tailer.spanStartOfs;
  const spanEndOfs = tailer.spanEndOfs;
  const spanDataOfs = tailer.spanDataOfs;
  if (spanStartOfs < 0 || spanEndOfs < 0 || spanDataOfs < 0) return grid;
  if (spanStartOfs + spanCount * 4 > body.length) return grid;
  if (spanEndOfs + spanCount * 4 > body.length) return grid;

  for (let y = 0; y < ySize; y++) {
    for (let x = 0; x < xSize; x++) {
      const idx = y * xSize + x;
      const sStart = readI32(body, spanStartOfs + idx * 4);
      const sEnd = readI32(body, spanEndOfs + idx * 4);
      if (sStart === -1 || sEnd === -1) continue;
      const startOfs = spanDataOfs + sStart;
      const endOfs = spanDataOfs + sEnd; // inclusive
      if (startOfs >= body.length || endOfs < startOfs) continue;
      let z = 0;
      let ofs = startOfs;
      while (z < zSize && ofs <= endOfs && ofs < body.length) {
        const skip = body[ofs++];
        z += skip;
        if (z >= zSize) break;
        if (ofs > endOfs || ofs >= body.length) break;
        const numVoxels = body[ofs++];
        if (numVoxels === 0) break; // 哑段（尾部空段），结束
        if (z + numVoxels > zSize) break;
        for (let v = 0; v < numVoxels; v++) {
          if (ofs + 1 > endOfs || ofs + 1 >= body.length) break;
          const colour = body[ofs++];
          const normal = body[ofs++];
          const o = (z * ySize + y) * xSize + x;
          grid.colours[o] = colour;
          grid.normals[o] = normal;
          grid.used[o] = 1;
          z++;
        }
        if (ofs > endOfs || ofs >= body.length) break;
        const check = body[ofs++];
        if (check !== numVoxels) break;
      }
    }
  }
  return grid;
}

/** 把三维网格编码为 span 数据，返回 {spanStart[], spanEnd[], data} */
function encodeSpans(grid: VxlVoxelGrid): {
  spanStart: Int32Array;
  spanEnd: Int32Array;
  data: Uint8Array;
} {
  const { xSize, ySize, zSize } = grid;
  const spanCount = xSize * ySize;
  const spanStart = new Int32Array(spanCount).fill(-1);
  const spanEnd = new Int32Array(spanCount).fill(-1);
  const chunks: Uint8Array[] = [];
  let cursor = 0;

  for (let y = 0; y < ySize; y++) {
    for (let x = 0; x < xSize; x++) {
      const idx = y * xSize + x;
      const bytes: number[] = [];
      let z = 0;
      let pendingSkip = 0; // 最后一个体素段之后的空段数
      while (z < zSize) {
        // skip 空段
        let skip = 0;
        while (z < zSize && !grid.used[(z * ySize + y) * xSize + x]) {
          skip++;
          z++;
        }
        if (z >= zSize) {
          pendingSkip = skip;
          break;
        }
        // 格式限制：skip 为单字节（≤255），zSize>255 的极端模型会被截断
        const skipByte = Math.min(skip, 255);
        // 连续体素段
        let count = 0;
        const zStart = z;
        while (z < zSize && grid.used[(z * ySize + y) * xSize + x]) {
          count++;
          z++;
        }
        bytes.push(skipByte, count);
        for (let v = 0; v < count; v++) {
          const o = ((zStart + v) * ySize + y) * xSize + x;
          bytes.push(grid.colours[o], grid.normals[o]);
        }
        bytes.push(count);
        pendingSkip = 0;
      }
      // 尾部哑段：剩余 z 全空（格式限制 skip 单字节）
      if (pendingSkip > 0) {
        bytes.push(Math.min(pendingSkip, 255), 0, 0);
      }
      if (bytes.length === 0) {
        spanStart[idx] = -1;
        spanEnd[idx] = -1;
        continue;
      }
      spanStart[idx] = cursor;
      spanEnd[idx] = cursor + bytes.length - 1; // inclusive
      chunks.push(Uint8Array.from(bytes));
      cursor += bytes.length;
    }
  }

  const data = new Uint8Array(cursor);
  let p = 0;
  for (const c of chunks) {
    data.set(c, p);
    p += c.length;
  }
  return { spanStart, spanEnd, data };
}

export function decodeVxl(buf: Uint8Array): Vxl {
  if (buf.length < VXL_HEADER_SIZE) throw new Error(`VXL 太小: ${buf.length}`);
  const magic = readName16(buf, 0);
  if (magic !== VXL_MAGIC) throw new Error(`VXL 魔数不符: "${magic}"`);
  const unknown = readU32(buf, 16);
  const numSections = readU32(buf, 20);
  const numSections2 = readU32(buf, 24);
  const bodySize = readU32(buf, 28);
  const startPaletteRemap = buf[32];
  const endPaletteRemap = buf[33];
  const paletteData = buf.slice(34, 34 + 768);
  if (numSections === 0 || numSections > 65535) throw new Error(`VXL section 数异常: ${numSections}`);

  const bodyOfs = VXL_HEADER_SIZE + numSections * VXL_SECTION_HEADER_SIZE;
  const tailOfs = bodyOfs + bodySize;
  if (tailOfs > buf.length) throw new Error(`VXL tailer 越界: ${tailOfs} > ${buf.length}`);
  const remain = buf.length - tailOfs;
  let tailerSize: number;
  let variant: 'standard' | 'compact';
  if (remain === numSections * VXL_TAILER_COMPACT_SIZE) {
    tailerSize = VXL_TAILER_COMPACT_SIZE;
    variant = 'compact';
  } else if (remain === numSections * VXL_TAILER_SIZE) {
    tailerSize = VXL_TAILER_SIZE;
    variant = 'standard';
  } else {
    // 容错：按“每节 tailer 尾部 4 字节尺寸”估计
    tailerSize = Math.max(0, Math.floor(remain / numSections));
    variant = tailerSize === VXL_TAILER_COMPACT_SIZE ? 'compact' : 'standard';
    if (tailerSize < VXL_TAILER_COMPACT_SIZE) {
      throw new Error(`VXL tailer 尺寸异常: remain=${remain} sections=${numSections}`);
    }
  }

  const sections: VxlSection[] = [];
  for (let i = 0; i < numSections; i++) {
    const hOff = VXL_HEADER_SIZE + i * VXL_SECTION_HEADER_SIZE;
    const header: VxlSectionHeader = {
      name: readName16(buf, hOff),
      number: readI32(buf, hOff + 16),
      unknown1: readI32(buf, hOff + 20),
      unknown2: readI32(buf, hOff + 24),
    };
    const tOff = tailOfs + i * tailerSize;
    const tailer: VxlTailer = {
      spanStartOfs: readI32(buf, tOff),
      spanEndOfs: readI32(buf, tOff + 4),
      spanDataOfs: readI32(buf, tOff + 8),
      det: readF32(buf, tOff + 12),
      transform: [],
      minBounds: [0, 0, 0],
      maxBounds: [0, 0, 0],
      xSize: 0,
      ySize: 0,
      zSize: 0,
      unknown: 0,
    };
    for (let k = 0; k < 12; k++) tailer.transform.push(readF32(buf, tOff + 16 + k * 4));
    for (let k = 0; k < 3; k++) tailer.minBounds[k] = readF32(buf, tOff + 64 + k * 4);
    for (let k = 0; k < 3; k++) tailer.maxBounds[k] = readF32(buf, tOff + 76 + k * 4);
    if (variant === 'compact') {
      tailer.xSize = buf[tOff + 88];
      tailer.ySize = buf[tOff + 89];
      tailer.zSize = buf[tOff + 90];
      tailer.unknown = buf[tOff + 91];
    } else {
      tailer.xSize = readI32(buf, tOff + 88);
      tailer.ySize = readI32(buf, tOff + 92);
      tailer.zSize = readI32(buf, tOff + 96);
      tailer.unknown = readI32(buf, tOff + 100);
    }
    const grid = decodeSpans(buf.subarray(bodyOfs, tailOfs), tailer);
    sections.push({ header, tailer, grid });
  }

  return {
    sections,
    startPaletteRemap,
    endPaletteRemap,
    paletteData,
    tailerVariant: variant,
  };
}

export function encodeVxl(vxl: Vxl, options: VxlSaveOptions = {}): Uint8Array {
  // 默认写 compact（92B）变体：实测原版 184 个 VXL 全部是 compact，
  // standard（104B）变体游戏是否认还没有验证过，所以默认选游戏实际使用的格式。
  const variant = options.tailerVariant ?? vxl.tailerVariant ?? 'compact';
  const tailerSize = variant === 'compact' ? VXL_TAILER_COMPACT_SIZE : VXL_TAILER_SIZE;
  const numSections = vxl.sections.length;

  // 1. 编码所有 section 的 span
  const encoded = vxl.sections.map((s) => encodeSpans(s.grid));

  // 2. 组装 body：每节 [spanStart 数组][spanEnd 数组][span 数据]
  const bodyChunks: Uint8Array[] = [];
  let bodyLen = 0;
  const offsets: Array<{ spanStartOfs: number; spanEndOfs: number; spanDataOfs: number }> = [];
  for (const e of encoded) {
    const startArr = new Uint8Array(e.spanStart.length * 4);
    for (let i = 0; i < e.spanStart.length; i++) writeI32(startArr, i * 4, e.spanStart[i]);
    const endArr = new Uint8Array(e.spanEnd.length * 4);
    for (let i = 0; i < e.spanEnd.length; i++) writeI32(endArr, i * 4, e.spanEnd[i]);
    offsets.push({
      spanStartOfs: bodyLen,
      spanEndOfs: bodyLen + startArr.length,
      spanDataOfs: bodyLen + startArr.length + endArr.length,
    });
    bodyChunks.push(startArr, endArr, e.data);
    bodyLen += startArr.length + endArr.length + e.data.length;
  }

  // 3. 文件总长
  const bodyOfs = VXL_HEADER_SIZE + numSections * VXL_SECTION_HEADER_SIZE;
  const tailOfs = bodyOfs + bodyLen;
  const total = tailOfs + numSections * tailerSize;
  const out = new Uint8Array(total);

  // 4. 头部
  writeName16(out, 0, VXL_MAGIC);
  writeU32(out, 16, 1);
  writeU32(out, 20, numSections);
  writeU32(out, 24, numSections);
  writeU32(out, 28, bodyLen);
  out[32] = vxl.startPaletteRemap;
  out[33] = vxl.endPaletteRemap;
  out.set(vxl.paletteData.subarray(0, 768), 34);

  // 5. section 头
  for (let i = 0; i < numSections; i++) {
    const hOff = VXL_HEADER_SIZE + i * VXL_SECTION_HEADER_SIZE;
    const s = vxl.sections[i];
    writeName16(out, hOff, s.header.name);
    writeI32(out, hOff + 16, s.header.number);
    writeI32(out, hOff + 20, s.header.unknown1);
    writeI32(out, hOff + 24, s.header.unknown2);
  }

  // 6. body
  let p = bodyOfs;
  for (const c of bodyChunks) {
    out.set(c, p);
    p += c.length;
  }

  // 7. tailers
  for (let i = 0; i < numSections; i++) {
    const s = vxl.sections[i];
    const t = s.tailer;
    const tOff = tailOfs + i * tailerSize;
    writeI32(out, tOff, offsets[i].spanStartOfs);
    writeI32(out, tOff + 4, offsets[i].spanEndOfs);
    writeI32(out, tOff + 8, offsets[i].spanDataOfs);
    writeF32(out, tOff + 12, t.det);
    for (let k = 0; k < 12; k++) writeF32(out, tOff + 16 + k * 4, t.transform[k] ?? (k % 5 === 0 ? 1 : 0));
    for (let k = 0; k < 3; k++) writeF32(out, tOff + 64 + k * 4, t.minBounds[k] ?? 0);
    for (let k = 0; k < 3; k++) writeF32(out, tOff + 76 + k * 4, t.maxBounds[k] ?? 0);
    if (variant === 'compact') {
      out[tOff + 88] = t.xSize & 0xff;
      out[tOff + 89] = t.ySize & 0xff;
      out[tOff + 90] = t.zSize & 0xff;
      out[tOff + 91] = t.unknown & 0xff;
    } else {
      writeI32(out, tOff + 88, t.xSize);
      writeI32(out, tOff + 92, t.ySize);
      writeI32(out, tOff + 96, t.zSize);
      writeI32(out, tOff + 100, t.unknown);
    }
  }

  return out;
}

export function createEmptyVxlSection(
  name: string,
  xSize: number,
  ySize: number,
  zSize: number
): VxlSection {
  return {
    header: { name, number: 0, unknown1: 1, unknown2: 2 },
    tailer: {
      spanStartOfs: 0,
      spanEndOfs: 0,
      spanDataOfs: 0,
      det: 1,
      transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0],
      minBounds: [0, 0, 0],
      maxBounds: [xSize, ySize, zSize],
      xSize,
      ySize,
      zSize,
      unknown: 4,
    },
    grid: {
      xSize,
      ySize,
      zSize,
      colours: new Uint8Array(xSize * ySize * zSize),
      normals: new Uint8Array(xSize * ySize * zSize),
      used: new Uint8Array(xSize * ySize * zSize),
    },
  };
}

export function parseVxlFile(path: string): Vxl {
  return decodeVxl(readFileSync(path));
}

export function saveVxlFile(path: string, vxl: Vxl, options?: VxlSaveOptions): void {
  writeFileSync(path, encodeVxl(vxl, options));
}

/** 体素网格统计（用于 UI 展示） */
export function voxelCount(grid: VxlVoxelGrid): number {
  let n = 0;
  for (let i = 0; i < grid.used.length; i++) if (grid.used[i]) n++;
  return n;
}
