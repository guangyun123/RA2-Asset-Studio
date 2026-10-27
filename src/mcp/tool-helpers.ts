/**
 * MCP 工具共享辅助：带缓存的大文件读取、图像读写、SHP 构造、官方引擎适配。
 */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, extname } from 'node:path';
import { Hva, parseHvaFile } from '../formats/hva';
import { Shp, ShpFrame, encodeShp, frameToRgba, parseShpFile } from '../formats/shp';
import { Vxl, parseVxlFile } from '../formats/vxl';
import {
  PROJECT_ROOT,
  PaletteInfo,
  countOpaque,
  ensureParentFile,
  fileExt,
  quantizeRgba,
  requireExistingFile,
  resolvePath,
} from './util';
import { RgbaImage, decodePng, encodePngRgba } from './png';
import { tryLoad } from './deps';

export const DIRECTION_NAMES = ['S', 'SW', 'W', 'NW', 'N', 'NE', 'E', 'SE'] as const;

// ---------------------------------------------------------------------------
// 大文件缓存（VXL 3.4MB 解码后占用较大，避免 AI 连续调用时重复读取）
// ---------------------------------------------------------------------------
interface Cached<T> {
  mtimeMs: number;
  size: number;
  value: T;
}
const vxlCache = new Map<string, Cached<Vxl>>();
const hvaCache = new Map<string, Cached<Hva>>();
const VXL_CACHE_LIMIT = 2;
const HVA_CACHE_LIMIT = 8;

export function loadVxlCached(file: string): Vxl {
  const key = resolvePath(file);
  requireExistingFile(key);
  const st = statSync(key);
  const hit = vxlCache.get(key);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value;
  const value = parseVxlFile(key);
  vxlCache.set(key, { mtimeMs: st.mtimeMs, size: st.size, value });
  while (vxlCache.size > VXL_CACHE_LIMIT) {
    const first = vxlCache.keys().next().value;
    if (first === undefined) break;
    vxlCache.delete(first);
  }
  return value;
}

export function loadHvaCached(file: string): Hva {
  const key = resolvePath(file);
  requireExistingFile(key);
  const st = statSync(key);
  const hit = hvaCache.get(key);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value;
  const value = parseHvaFile(key);
  hvaCache.set(key, { mtimeMs: st.mtimeMs, size: st.size, value });
  while (hvaCache.size > HVA_CACHE_LIMIT) {
    const first = hvaCache.keys().next().value;
    if (first === undefined) break;
    hvaCache.delete(first);
  }
  return value;
}

/** 可选：读取 .hva（未给路径时返回 undefined） */
export function loadOptionalHva(path: string | undefined): Hva | undefined {
  if (!path) return undefined;
  return loadHvaCached(path);
}

// ---------------------------------------------------------------------------
// 图像读写
// ---------------------------------------------------------------------------
export function savePng(file: string, img: RgbaImage): number {
  const png = encodePngRgba(img.width, img.height, img.rgba);
  ensureParentFile(file);
  writeFileSync(file, png);
  return png.length;
}

let imageModule:
  | { loaded: true; mod: Record<string, unknown> }
  | { loaded: false }
  | undefined;

function loadImageModule(): Record<string, unknown> | null {
  if (imageModule === undefined) {
    try {
      const m = tryLoad('../formats/image', 'src/formats/image.ts');
      imageModule = m ? { loaded: true, mod: m.mod } : { loaded: false };
    } catch {
      imageModule = { loaded: false };
    }
  }
  return imageModule.loaded ? imageModule.mod : null;
}

/**
 * 读取任意支持格式的图片（优先复用 src/formats/image.ts，缺失时仅支持 PNG）。
 */
export function readImageAny(file: string): RgbaImage {
  const p = requireExistingFile(resolvePath(file));
  const mod = loadImageModule();
  if (mod) {
    const reader = mod.readImageFile;
    const decoder = mod.decodeImage;
    try {
      let raw: unknown;
      if (typeof reader === 'function') raw = (reader as (path: string) => unknown)(p);
      else if (typeof decoder === 'function') raw = (decoder as (buf: Buffer) => unknown)(readFileSync(p));
      const img = normalizeRgbaImage(raw);
      if (img) return img;
    } catch {
      /* 回退到内置 PNG 解码 */
    }
  }
  if (fileExt(p) !== '.png') {
    throw new Error(`无法读取图片: ${p}（src/formats/image.ts 尚未就绪时只支持 PNG）`);
  }
  return decodePng(readFileSync(p));
}

function normalizeRgbaImage(raw: unknown): RgbaImage | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const width = typeof o.width === 'number' ? o.width : NaN;
  const height = typeof o.height === 'number' ? o.height : NaN;
  const data = o.rgba ?? o.data;
  if (Number.isFinite(width) && Number.isFinite(height) && data instanceof Uint8Array) {
    if (data.length === width * height * 4) return { width, height, rgba: new Uint8Array(data) };
  }
  return null;
}

// ---------------------------------------------------------------------------
// SHP 构造
// ---------------------------------------------------------------------------
/**
 * 把多张 RGBA 图像量化成 SHP 帧。
 * - 画布尺寸取所有帧的最大宽高
 * - 每帧 x/y 为 0，cx/cy 为图像自身尺寸（与真实游戏文件一致的表示方式）
 * - 调色板索引 0 透明
 */
export function buildShpFromImages(images: RgbaImage[], palette: PaletteInfo): { shp: Shp; opaque: number[] } {
  if (images.length === 0) throw new Error('没有可写入 SHP 的图像帧');
  const canvasWidth = Math.max(...images.map((i) => i.width));
  const canvasHeight = Math.max(...images.map((i) => i.height));
  let totalOpaque = 0;
  const opaque: number[] = [];
  const frames: ShpFrame[] = images.map((img) => {
    const pixels = quantizeRgba(img.rgba, palette.lut);
    const n = countOpaque(pixels);
    opaque.push(n);
    totalOpaque += n;
    return {
      header: {
        x: 0,
        y: 0,
        width: img.width,
        height: img.height,
        compression: 3,
        transparent: 0,
        zero: 0,
        dataOffset: 0,
      },
      pixels,
    };
  });
  return {
    shp: { flag: 0, width: canvasWidth, height: canvasHeight, frames },
    opaque,
  };
}

/** 直接从 SHP 文件读帧并渲染为 RGBA（供雪碧图工具复用） */
export function shpFramesToRgba(file: string, palette: PaletteInfo): Array<{ image: RgbaImage; x: number; y: number; canvasWidth: number; canvasHeight: number }> {
  const shp = parseShpFile(requireExistingFile(resolvePath(file)));
  return shp.frames.map((frame) => ({
    image: { width: frame.header.width, height: frame.header.height, rgba: frameToRgba(frame, palette.lut) },
    x: frame.header.x,
    y: frame.header.y,
    canvasWidth: shp.width,
    canvasHeight: shp.height,
  }));
}

/** 写 SHP 文件（默认 RLE-Zero 压缩） */
export function saveShp(file: string, shp: Shp, compression: 0 | 1 | 2 | 3 = 3): number {
  const buf = encodeShp(shp, { compression });
  ensureParentFile(file);
  writeFileSync(file, buf);
  return buf.length;
}

// ---------------------------------------------------------------------------
// 官方引擎适配（可选）
// ---------------------------------------------------------------------------
let spriteModule:
  | { loaded: true; mod: Record<string, unknown> }
  | { loaded: false }
  | undefined;

let shpIoModule:
  | { loaded: true; mod: Record<string, unknown> }
  | { loaded: false }
  | undefined;

function loadSpriteModule(): Record<string, unknown> | null {
  if (spriteModule === undefined) {
    try {
      const m = tryLoad('../engine/sprite', 'src/engine/sprite.ts');
      spriteModule = m ? { loaded: true, mod: m.mod } : { loaded: false };
    } catch {
      spriteModule = { loaded: false };
    }
  }
  return spriteModule.loaded ? spriteModule.mod : null;
}

function loadShpIoModule(): Record<string, unknown> | null {
  if (shpIoModule === undefined) {
    try {
      const m = tryLoad('../engine/shp-io', 'src/engine/shp-io.ts');
      shpIoModule = m ? { loaded: true, mod: m.mod } : { loaded: false };
    } catch {
      shpIoModule = { loaded: false };
    }
  }
  return shpIoModule.loaded ? shpIoModule.mod : null;
}

function isShpLike(value: unknown): value is Shp {
  if (!value || typeof value !== 'object') return false;
  const o = value as Record<string, unknown>;
  return typeof o.width === 'number' && typeof o.height === 'number' && Array.isArray(o.frames);
}

/**
 * 尝试用 src/engine/sprite.ts 的 renderVxlToShp 一步生成 SHP（官方实现）。
 * 返回 null 表示官方接口不可用或失败（调用方回退到内置渲染 + 量化）。
 */
export function tryRenderVxlToShp(
  vxl: Vxl,
  hva: Hva | undefined,
  palette: PaletteInfo,
  options: { frame?: number; scale?: number } = {}
): { shp: Shp; warnings: string[] } | null {
  const mod = loadSpriteModule();
  if (!mod) return null;
  const fn = mod.renderVxlToShp;
  if (typeof fn !== 'function') return null;
  const warnings: string[] = [];
  const hvaArg = hva ?? null;
  const opts = {
    frame: options.frame ?? 0,
    hvaFrame: options.frame ?? 0,
    scale: options.scale ?? 1,
    palette: palette.lut,
    paletteRgba: palette.lut,
  };
  const attempts: Array<() => unknown> = [
    () => (fn as (...a: unknown[]) => unknown)(vxl, hvaArg, palette.lut, opts),
    () => (fn as (...a: unknown[]) => unknown)(vxl, hvaArg, palette.lut),
    () => (fn as (...a: unknown[]) => unknown)(vxl, opts),
  ];
  for (const attempt of attempts) {
    try {
      const raw = attempt();
      if (isShpLike(raw)) return { shp: raw, warnings };
    } catch (e) {
      warnings.push(`官方 renderVxlToShp 调用失败: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return null;
}

/** 项目内默认输出根（供工具提示） */
export const DEFAULT_MCP_OUT = join(PROJECT_ROOT, 'out', 'mcp');

/**
 * 尝试用 src/engine/shp-io.ts 的 importPngAsShp 导入 PNG（官方实现）。
 * 返回 null 表示官方接口不可用或失败（调用方回退到内置量化导入）。
 */
export function tryImportPngAsShp(
  imagePath: string,
  outPath: string,
  palettePath: string | undefined,
  compression: 0 | 1 | 2 | 3
): { shp: Shp; warnings: string[]; palettePath: string | null } | null {
  const mod = loadShpIoModule();
  if (!mod) return null;
  const fn = mod.importPngAsShp;
  if (typeof fn !== 'function') return null;
  const warnings: string[] = [];
  const call = fn as (...args: unknown[]) => unknown;
  const opts: Record<string, unknown> = {
    outPath,
    compression,
    palettePath,
  };
  const attempts: Array<() => unknown> = [
    () => call(imagePath, opts),
    () => call(imagePath, { outPath, compression }),
    () => call(imagePath, outPath),
  ];
  for (const attempt of attempts) {
    try {
      const raw = attempt();
      if (isShpLike(raw)) {
        // 官方实现可能已写盘；统一以返回值为准重写一次，保证路径/压缩参数一致
        saveShp(outPath, raw, compression);
        return { shp: raw, warnings, palettePath: palettePath ?? null };
      }
      if (existsSync(outPath)) {
        return { shp: parseShpFile(outPath), warnings, palettePath: palettePath ?? null };
      }
    } catch (e) {
      warnings.push(`官方 importPngAsShp 调用失败: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return null;
}

/** 检查扩展名（用于读取列表过滤） */
export function isImageFile(file: string): boolean {
  const ext = extname(file).toLowerCase();
  return ['.png', '.bmp', '.tga', '.pcx'].includes(ext);
}

/** 判断路径是否存在且为目录 */
export function isDirectory(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}
