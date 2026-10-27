/**
 * 素材样本扫描：项目目录 + 红警2/Mental Omega 游戏目录。
 *
 * 只做一次浅层遍历（限制深度与数量），避免在几十 GB 的游戏目录上卡死。
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { PROJECT_ROOT, fileExt, resolvePath } from './util';

export type SampleKind = 'shp' | 'vxl' | 'hva' | 'pal' | 'mix' | 'vpl';

export const SAMPLE_KINDS: SampleKind[] = ['shp', 'vxl', 'hva', 'pal', 'mix', 'vpl'];

const EXT_TO_KIND: Record<string, SampleKind> = {
  '.shp': 'shp',
  '.vxl': 'vxl',
  '.hva': 'hva',
  '.pal': 'pal',
  '.mix': 'mix',
  '.vpl': 'vpl',
};

export interface SampleFile {
  /** 绝对路径 */
  path: string;
  /** 相对项目根或游戏目录的可读路径 */
  relative: string;
  size: number;
}

export interface SampleScan {
  roots: string[];
  files: Record<SampleKind, SampleFile[]>;
  counts: Record<SampleKind, number>;
  total: number;
  truncated: boolean;
  scannedDirs: number;
  warnings: string[];
}

export interface ScanOptions {
  /** 只扫描指定目录（相对项目根或绝对路径） */
  dir?: string;
  /** 只保留某几类，如 "shp,vxl" */
  kind?: string;
  /** 每类最多返回多少条，默认 400 */
  limitPerKind?: number;
  /** 遍历深度，默认 3（游戏目录）/ 4（项目内目录） */
  maxDepth?: number;
}

/** 常见游戏安装目录（与 src/server 中保持一致） */
export function detectGameDirs(): string[] {
  const candidates = [
    'D:\\xlzj\\Mental Omega   3',
    'D:\\xlzj\\Mental Omega   2',
    'C:\\Program Files\\EA Games\\Command and Conquer Red Alert II',
    'C:\\Program Files (x86)\\EA Games\\Command and Conquer Red Alert II',
    'D:\\Games\\Red Alert 2',
    'D:\\Games\\Red Alert 2 Yuris Revenge',
  ];
  return candidates.filter((p) => existsSync(p));
}

function parseKinds(kind?: string): SampleKind[] {
  if (!kind || !kind.trim()) return SAMPLE_KINDS.slice();
  const tokens = kind
    .split(/[,，\s]+/)
    .map((s) => s.trim().toLowerCase().replace(/^\./, ''))
    .filter(Boolean);
  if (tokens.length === 0) return SAMPLE_KINDS.slice();
  const result: SampleKind[] = [];
  for (const t of tokens) {
    if (!SAMPLE_KINDS.includes(t as SampleKind)) {
      throw new Error(`未知的素材类型: ${t}（可选：${SAMPLE_KINDS.join(', ')}）`);
    }
    if (!result.includes(t as SampleKind)) result.push(t as SampleKind);
  }
  return result;
}

function displayPath(p: string, root: string): string {
  // 项目内文件统一显示为项目相对路径；游戏目录文件显示为相对游戏目录路径
  const base =
    p === PROJECT_ROOT || p.startsWith(PROJECT_ROOT + sep) ? PROJECT_ROOT : root;
  try {
    const rel = relative(base, p);
    return rel && !rel.startsWith('..') ? rel.split('\\').join('/') : p;
  } catch {
    return p;
  }
}

interface WalkState {
  visited: number;
  dirs: number;
  truncated: boolean;
  files: Record<SampleKind, SampleFile[]>;
  counts: Record<SampleKind, number>;
  wanted: Set<SampleKind>;
  limitPerKind: number;
  seen: Set<string>;
}

/** 默认扫描项目目录时跳过的大目录 */
const DEFAULT_IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  '.svn',
  'reference',
  'src',
  'web',
  'out',
  'docs',
  'test',
]);

/** 用户显式指定目录时只跳过明显的无关目录 */
const EXPLICIT_IGNORED_DIRS = new Set(['node_modules', 'dist', '.git', '.svn']);

function walk(
  dir: string,
  depthLeft: number,
  root: string,
  state: WalkState,
  ignored: Set<string>
): void {
  if (state.visited >= 30000) {
    state.truncated = true;
    return;
  }
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  state.dirs++;
  for (const entry of entries) {
    if (state.visited >= 30000) {
      state.truncated = true;
      return;
    }
    state.visited++;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depthLeft <= 0) continue;
      if (ignored.has(entry.name.toLowerCase())) continue;
      walk(full, depthLeft - 1, root, state, ignored);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = fileExt(entry.name);
    const kind = EXT_TO_KIND[ext];
    if (!kind || !state.wanted.has(kind)) continue;
    state.counts[kind]++;
    if (state.files[kind].length >= state.limitPerKind) {
      state.truncated = true;
      continue;
    }
    const key = full.toLowerCase();
    if (state.seen.has(key)) continue;
    state.seen.add(key);
    let size = 0;
    try {
      size = statSync(full).size;
    } catch {
      /* ignore */
    }
    state.files[kind].push({ path: full, relative: displayPath(full, root), size });
  }
}

/**
 * 扫描素材文件。
 * - 不传 dir：扫描 test/fixtures、项目 SHP/VXL 目录、检测到的游戏目录
 * - 传 dir：只扫描该目录
 */
export function scanSamples(options: ScanOptions = {}): SampleScan {
  const wantedList = parseKinds(options.kind);
  const wanted = new Set(wantedList);
  const limitPerKind = Math.max(1, Math.min(2000, options.limitPerKind ?? 400));
  const warnings: string[] = [];

  const files = {} as Record<SampleKind, SampleFile[]>;
  const counts = {} as Record<SampleKind, number>;
  for (const k of SAMPLE_KINDS) {
    files[k] = [];
    counts[k] = 0;
  }

  const roots: string[] = [];
  const rootDepths: number[] = [];
  if (options.dir) {
    const dir = resolvePath(options.dir);
    if (!existsSync(dir)) throw new Error(`目录不存在: ${dir}`);
    if (!statSync(dir).isDirectory()) throw new Error(`不是目录: ${dir}`);
    roots.push(dir);
    rootDepths.push(options.maxDepth ?? 6);
  } else {
    const fixture = join(PROJECT_ROOT, 'test', 'fixtures');
    if (existsSync(fixture)) {
      roots.push(fixture);
      rootDepths.push(2);
    }
    for (const sub of ['SHP', 'VXL']) {
      const dir = join(PROJECT_ROOT, sub);
      if (existsSync(dir)) {
        roots.push(dir);
        rootDepths.push(options.maxDepth ?? 3);
      }
    }
    for (const gameDir of detectGameDirs().slice(0, 1)) {
      roots.push(gameDir);
      rootDepths.push(options.maxDepth ?? 2);
    }
    if (roots.length === 0) warnings.push('未找到任何可扫描目录（项目样本与游戏目录都为空）');
  }

  const state: WalkState = {
    visited: 0,
    dirs: 0,
    truncated: false,
    files,
    counts,
    wanted,
    limitPerKind,
    seen: new Set<string>(),
  };
  const ignored = options.dir ? EXPLICIT_IGNORED_DIRS : DEFAULT_IGNORED_DIRS;
  roots.forEach((root, i) => walk(root, rootDepths[i], root, state, ignored));

  for (const k of SAMPLE_KINDS) {
    files[k].sort((a, b) => a.path.localeCompare(b.path));
  }
  const total = SAMPLE_KINDS.reduce((s, k) => s + files[k].length, 0);
  const outputFiles = {} as Record<SampleKind, SampleFile[]>;
  for (const k of SAMPLE_KINDS) outputFiles[k] = wanted.has(k) ? files[k] : [];

  return {
    roots,
    files: outputFiles,
    counts,
    total,
    truncated: state.truncated,
    scannedDirs: state.dirs,
    warnings,
  };
}
