/**
 * MCP 工具通用工具函数：项目根定位、路径解析、参数校验、结果构造、调色板与量化。
 */
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parsePalFile, paletteToRgba } from '../formats/pal';

// ---------------------------------------------------------------------------
// 项目根 / 默认输出目录
// ---------------------------------------------------------------------------
function findProjectRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 10; i++) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(start, '..', '..', '..');
}

/** 项目根目录（绝对路径） */
export const PROJECT_ROOT = findProjectRoot(__dirname);
/** MCP 默认输出目录（out/mcp） */
export const OUT_DIR = join(PROJECT_ROOT, 'out', 'mcp');
/** 测试样本目录 */
export const FIXTURES_DIR = join(PROJECT_ROOT, 'test', 'fixtures');

// ---------------------------------------------------------------------------
// JSON-RPC / MCP 结果类型
// ---------------------------------------------------------------------------
export interface TextContent {
  type: 'text';
  text: string;
}
export interface ImageContent {
  type: 'image';
  data: string;
  mimeType: string;
}
export type McpContent = TextContent | ImageContent;

export interface ToolResult {
  content: McpContent[];
  isError?: boolean;
}

export type ToolHandler = (args: Record<string, unknown>) => Promise<ToolResult> | ToolResult;

// ---------------------------------------------------------------------------
// 参数读取与校验
// ---------------------------------------------------------------------------
export function requireString(args: Record<string, unknown>, name: string): string {
  const v = args[name];
  if (typeof v !== 'string' || v.trim() === '') throw new Error(`缺少参数 ${name}（需要字符串）`);
  return v;
}

export function optionalString(args: Record<string, unknown>, name: string): string | undefined {
  const v = args[name];
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new Error(`参数 ${name} 必须是字符串`);
  return v;
}

export function requireInt(
  args: Record<string, unknown>,
  name: string,
  opts: { min?: number; max?: number } = {}
): number {
  const v = args[name];
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  if (!Number.isFinite(n) || !Number.isInteger(n)) throw new Error(`缺少参数 ${name}（需要整数）`);
  if (opts.min !== undefined && n < opts.min) throw new Error(`参数 ${name} 必须 >= ${opts.min}（当前 ${n}）`);
  if (opts.max !== undefined && n > opts.max) throw new Error(`参数 ${name} 必须 <= ${opts.max}（当前 ${n}）`);
  return n;
}

export function optionalInt(
  args: Record<string, unknown>,
  name: string,
  def: number,
  opts: { min?: number; max?: number } = {}
): number {
  const v = args[name];
  if (v === undefined || v === null || v === '') {
    if (opts.min !== undefined && def < opts.min) throw new Error(`参数 ${name} 默认值非法`);
    return def;
  }
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  if (!Number.isFinite(n) || !Number.isInteger(n)) throw new Error(`参数 ${name} 必须是整数`);
  if (opts.min !== undefined && n < opts.min) throw new Error(`参数 ${name} 必须 >= ${opts.min}（当前 ${n}）`);
  if (opts.max !== undefined && n > opts.max) throw new Error(`参数 ${name} 必须 <= ${opts.max}（当前 ${n}）`);
  return n;
}

export function optionalBool(args: Record<string, unknown>, name: string, def: boolean): boolean {
  const v = args[name];
  if (v === undefined || v === null) return def;
  if (typeof v === 'boolean') return v;
  if (v === 'true' || v === 1) return true;
  if (v === 'false' || v === 0) return false;
  throw new Error(`参数 ${name} 必须是布尔值`);
}

// ---------------------------------------------------------------------------
// 路径
// ---------------------------------------------------------------------------
/** 把用户传入的路径解析为绝对路径（相对路径基于项目根） */
export function resolvePath(p: string): string {
  const trimmed = p.trim();
  if (trimmed === '~') return PROJECT_ROOT;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return resolve(PROJECT_ROOT, trimmed.slice(2));
  }
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(PROJECT_ROOT, trimmed);
}

export function requireExistingFile(p: string): string {
  if (!existsSync(p) || !statSync(p).isFile()) throw new Error(`文件不存在: ${p}`);
  return p;
}

export function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function ensureParentFile(file: string): string {
  mkdirSync(dirname(file), { recursive: true });
  return file;
}

/** 输出文件路径：未指定时放到 out/mcp/<fallbackName> */
export function outputPath(p: unknown, fallbackName: string): string {
  if (typeof p === 'string' && p.trim() !== '') return resolvePath(p);
  return join(OUT_DIR, fallbackName);
}

/** 输出目录：未指定时放到 out/mcp/<fallbackName> */
export function outputDir(p: unknown, fallbackName: string): string {
  if (typeof p === 'string' && p.trim() !== '') return resolvePath(p);
  return join(OUT_DIR, fallbackName);
}

export function fileBaseName(p: string): string {
  const base = p.split(/[\\/]/).pop() ?? 'file';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

export function fileExt(p: string): string {
  const base = p.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? base.slice(dot).toLowerCase() : '';
}

export function fileSize(p: string): number {
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// 结果构造
// ---------------------------------------------------------------------------
export function textResult(text: string): ToolResult {
  return { content: [{ type: 'text', text }] };
}

export function jsonResult(data: unknown): ToolResult {
  return textResult(JSON.stringify(data, null, 2));
}

export function fail(message: string): ToolResult {
  const msg = message.startsWith('错误:') ? message : `错误: ${message}`;
  return { content: [{ type: 'text', text: msg }], isError: true };
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// ---------------------------------------------------------------------------
// 调色板
// ---------------------------------------------------------------------------
export interface PaletteInfo {
  /** 1024 字节 RGBA 查找表（索引 0 透明） */
  lut: Uint8Array;
  /** 实际使用的 .pal 路径（内置兜底时为 null） */
  path: string | null;
  source: 'pal' | 'builtin';
}

let cachedDefaultPalette: PaletteInfo | null = null;

function defaultPaletteCandidates(): string[] {
  return [
    join(PROJECT_ROOT, 'VXL', 'vxlse', 'palettes', 'RA2', 'unittem.pal'),
    join(PROJECT_ROOT, 'VXL', 'HvaBuilder', 'Palettes', 'RA2', 'unittem.pal'),
    join(PROJECT_ROOT, 'SHP', 'SHPBuilder', 'Palettes', 'RA2', 'unittem.pal'),
    join(FIXTURES_DIR, 'unittem.pal'),
  ];
}

/** 内置灰度兜底调色板（索引 0 透明） */
function builtinPalette(): PaletteInfo {
  const lut = new Uint8Array(1024);
  for (let i = 0; i < 256; i++) {
    lut[i * 4] = i;
    lut[i * 4 + 1] = i;
    lut[i * 4 + 2] = i;
    lut[i * 4 + 3] = i === 0 ? 0 : 255;
  }
  return { lut, path: null, source: 'builtin' };
}

/** 默认调色板（优先项目内 unittem.pal，缺失则内置灰度） */
export function defaultPalette(): PaletteInfo {
  if (cachedDefaultPalette) return cachedDefaultPalette;
  for (const cand of defaultPaletteCandidates()) {
    if (existsSync(cand)) {
      cachedDefaultPalette = {
        lut: paletteToRgba(parsePalFile(cand)),
        path: cand,
        source: 'pal',
      };
      return cachedDefaultPalette;
    }
  }
  cachedDefaultPalette = builtinPalette();
  return cachedDefaultPalette;
}

/** 读取指定 .pal；未指定则用默认调色板 */
export function loadPalette(palettePath?: string): PaletteInfo {
  if (!palettePath) return defaultPalette();
  const p = resolvePath(palettePath);
  requireExistingFile(p);
  if (fileExt(p) !== '.pal') throw new Error(`调色板文件必须是 .pal: ${p}`);
  return { lut: paletteToRgba(parsePalFile(p)), path: p, source: 'pal' };
}

/** 从文件读取 PAL 原始 768 字节（供官方 shp-io 使用） */
export function readPalRaw(palettePath?: string): { raw: Uint8Array; path: string | null } {
  if (palettePath) {
    const p = resolvePath(palettePath);
    requireExistingFile(p);
    const pal = parsePalFile(p);
    return { raw: pal.raw, path: p };
  }
  const def = defaultPalette();
  if (def.path) {
    const pal = parsePalFile(def.path);
    return { raw: pal.raw, path: def.path };
  }
  // 内置灰度：换算为 6 位
  const raw = new Uint8Array(768);
  for (let i = 0; i < 256; i++) {
    const v = i >> 2;
    raw[i * 3] = v;
    raw[i * 3 + 1] = v;
    raw[i * 3 + 2] = v;
  }
  return { raw, path: null };
}

// ---------------------------------------------------------------------------
// RGBA → 调色板索引（最近色量化，带 15 位缓存；缓存按调色板隔离）
// ---------------------------------------------------------------------------
const PALETTE_CACHES = new WeakMap<Uint8Array, Int16Array>();

function paletteCache(lut: Uint8Array): Int16Array {
  let cache = PALETTE_CACHES.get(lut);
  if (!cache) {
    cache = new Int16Array(32768);
    cache.fill(-1); // 必须显式填充 -1：TypedArray 默认 0 会被误当成“已缓存索引 0”
    PALETTE_CACHES.set(lut, cache);
  }
  return cache;
}

function nearestPaletteIndex(r: number, g: number, b: number, lut: Uint8Array): number {
  let best = 1;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 1; i < 256; i++) {
    const dr = r - lut[i * 4];
    const dg = g - lut[i * 4 + 1];
    const db = b - lut[i * 4 + 2];
    const dist = dr * dr + dg * dg + db * db;
    if (dist < bestDist) {
      bestDist = dist;
      best = i;
      if (dist === 0) break;
    }
  }
  return best;
}

/**
 * 把 RGBA 图像量化成调色板索引。
 * - Alpha < 128 的像素 → 索引 0（透明）
 * - 其余像素找最近色（跳过索引 0，避免黑色内容被当成透明）
 */
export function quantizeRgba(rgba: Uint8Array, lut: Uint8Array): Uint8Array {
  const count = Math.floor(rgba.length / 4);
  const out = new Uint8Array(count);
  const cache = paletteCache(lut);
  for (let i = 0; i < count; i++) {
    const a = rgba[i * 4 + 3];
    if (a < 128) {
      out[i] = 0;
      continue;
    }
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let idx = cache[key];
    if (idx < 0) {
      idx = nearestPaletteIndex(r, g, b, lut);
      cache[key] = idx;
    }
    out[i] = idx;
  }
  return out;
}

/** 统计索引像素中非 0 的数量 */
export function countOpaque(indices: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < indices.length; i++) if (indices[i] !== 0) n++;
  return n;
}
