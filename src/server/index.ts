// ======================= 活动记录（可观测性） =======================
// 目的：外部 Agent（DSH/MCP）调用工坊 API 时，用户在界面上能看到"AI 到底做了什么"。
// 实现：环形缓冲记录每次调用 + SSE 实时推送。

interface ActivityItem {
  seq: number;
  at: string;
  method: string;
  path: string;
  /** 参数摘要（敏感字段已省略，长值截断） */
  args: string;
  /** ok | error */
  status: 'ok' | 'error';
  /** 耗时（毫秒） */
  ms: number;
  /** 结果摘要或错误信息 */
  result: string;
}

const ACTIVITY_LIMIT = 500;

const activityLog: ActivityItem[] = [];
let activitySeq = 0;
type ActivitySender = (item: ActivityItem) => void;
const activityClients = new Set<ActivitySender>();

/** 把任意值压成一行短摘要 */
function summarize(value: unknown, maxLen = 120): string {
  if (value == null) return '';
  if (typeof value === 'string') {
    const s = value.replace(/\s+/g, ' ');
    return s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return '[' + value.length + ' 项]';
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    // 敏感字段不记录内容
    const masked: Record<string, unknown> = {};
    for (const k of Object.keys(obj)) {
      if (/key|token|secret|password|base64/i.test(k)) {
        masked[k] = '***';
      } else if (typeof obj[k] === 'object' && obj[k] !== null) {
        masked[k] = Array.isArray(obj[k]) ? '[' + (obj[k] as unknown[]).length + ' 项]' : '{…}';
      } else {
        masked[k] = obj[k];
      }
    }
    const text = JSON.stringify(masked);
    return text.length > maxLen ? text.slice(0, maxLen) + '…' : text;
  }
  return String(value);
}

/** 文件变化广播（SSE 的另一类事件，前端据此刷新面板） */
type FileEventSender = (item: { kind: 'file-change'; files: Array<{ path: string; ext: string; action: string; at: string; panel: string }> }) => void;
const fileEventClients = new Set<FileEventSender>();

function broadcastFileChange(events: Array<{ path: string; ext: string; action: string; at: string }>): void {
  if (!events.length) return;
  const payload = {
    kind: 'file-change' as const,
    files: events.map((e) => ({ ...e, panel: classifyPath(e.path) })),
  };
  for (const send of fileEventClients) {
    try {
      send(payload);
    } catch {
      /* 忽略 */
    }
  }
}

function pushActivity(item: Omit<ActivityItem, 'seq' | 'at'>): void {
  const full: ActivityItem = {
    seq: ++activitySeq,
    at: new Date().toISOString(),
    ...item,
  };
  activityLog.push(full);
  if (activityLog.length > ACTIVITY_LIMIT) activityLog.shift();
  for (const send of activityClients) {
    try {
      send(full);
    } catch {
      /* 忽略单个断开的客户端 */
    }
  }
}

/**
 * 红警2素材工坊 - HTTP 服务
 *
 * 提供 Web UI 与 MCP(HTTP 通道) 共用的 REST API。
 * 契约见 docs/API.md。
 */
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import {
  readFileSync, writeFileSync, existsSync, readdirSync, statSync, mkdirSync,
} from 'node:fs';
import { join, resolve, extname, basename, dirname, sep, isAbsolute } from 'node:path';
import { spawn, exec } from 'node:child_process';
import * as zlib from 'node:zlib';
import { decodeShp, encodeShp, frameToRgba, parseShpFile, saveShpFile, Shp, ShpFrame } from '../formats/shp';
import { decodePal, encodePal, paletteToRgba, parsePalFile, Palette } from '../formats/pal';
import {
  adjustPalette,
  mergePalette,
  makeGradient,
  nearestColor,
  detectGradientRanges,
  comparePalettes,
  normalizePalette,
  type AdjustOptions,
  type GradientOptions,
} from '../formats/pal-ops';
import {
  animationOffset,
  animationMeta,
  applyAnimationFrames,
  buildArtIni,
  frameCount,
  normalizeAnimation,
  serializeAnimationConfig,
  validateAnimation,
  type PaletteAnimation,
} from '../formats/pal-anim';
import {
  parseVxlFile,
  decodeVxl,
  voxelCount,
  createEmptyVxlSection,
  saveVxlFile,
  encodeVxl,
  Vxl,
} from '../formats/vxl';
import { parseHvaFile, createEmptyHva, saveHvaFile } from '../formats/hva';
import { encodePng, decodeImage, readImageFile, type RgbaImage } from '../formats/image';
import { renderVxl, renderVxlDirections, DIRECTION_NAMES } from '../engine/render';
import { renderVxlToShp, renderVxlAnimationToShp, imagesToShp, rgbaToIndexed } from '../engine/sprite';
import {
  buildCameo,
  resizeNearest,
  cameoToShp,
  cameoToPcx,
  cameoToIndexed,
  indexedStats,
  CAMEO_WIDTH,
  CAMEO_HEIGHT,
  type CameoFit,
  type CameoBorderStyle,
  type CameoAlign,
  type CameoOptions,
} from '../engine/cameo';
import { generateTileset } from '../engine/tileset';
import { parseTmpFile, encodeTmpFile, encodeTileRgba, decodeTileRgba, diamondRowWidths, type TmpTile } from '../formats/tmp';
import { bakeAnimation, approximate8Directions } from '../engine/skeleton-bake';
import { analyzeStyle, applyStyle, type StyleProfile } from '../engine/style';
import { pixelize, PRESET_SMALL_UNIT, PRESET_MEDIUM_UNIT, PRESET_BUILDING, type PixelizeOptions } from '../engine/pixelize';
import { splitParts } from '../engine/split';
import { matchParts, suggestPivot } from '../engine/part-match';
import { startWatcher, classifyPath, type WatcherHandle, type FileChangeEvent } from './watcher';
import { AiStore, chatCompletion, chatWithTools, testConnection, DEFAULT_SYSTEM_PROMPT, type ChatMessage } from './ai';
import { getSessionStore } from './session-singleton';
import { buildOpenAiTools, runTool } from './ai-tools';
import { validateSkeleton, type Skeleton } from '../engine/skeleton';
import { renderTilemap } from '../engine/tilemap';
import { importPngFramesFromDir, importImagesToShp } from '../engine/shp-io';
import { parseMixFile, extractMix, createMix as createMixArchive , loadMixNameMap } from '../formats/mix';
import {
  parseVplFile,
  encodeVpl,
  createEmptyVpl,
  saveVplFile,
  setPaletteColor,
  setVplRemap,
  vplRemapStart,
  vplRemapEnd,
  vplStartPaletteRemap,
  vplEndPaletteRemap,
  paletteColor,
  applyVpl,
  Vpl,
} from '../formats/vpl';
import {
  csfApplyBatch,
  csfDiff,
  csfFromJson,
  csfGroupOf,
  csfGroups,
  csfHas,
  csfIndexOf,
  csfLanguageName,
  csfMerge,
  csfSet,
  csfStats,
  csfToJson,
  createEmptyCsf,
  parseCsfFile,
  saveCsfFile,
} from '../formats/csf';

/**
 * 项目根目录。
 *
 * 不能写死 resolve(__dirname,'..','..','..')：
 *   开发版  __dirname = <root>/dist/src/server   → 3 个 .. 到 <root>     ✅
 *   打包版  __dirname = <app>/dist/src/server   → 3 个 .. 到 <app>/dist  ❌（out/ 和 web/ 都在 <app>）
 * 改为向上找 package.json：两个环境都能落到真正含 out/ 与 web/ 的那一层。
 */
function findProjectRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 10; i++) {
    try {
      if (existsSync(join(dir, 'package.json'))) return dir;
    } catch {
      /* 忽略 */
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(start, '..', '..', '..');
}
const PROJECT_ROOT = findProjectRoot(__dirname);
/** 静态资源目录：跟着 PROJECT_ROOT 走，避免打包版算到 app/dist/web */
const WEB_ROOT = join(PROJECT_ROOT, 'web');

/** AI 配置存储（Key 只在后端，前端只看脱敏值） */
const aiStore = new AiStore({ filePath: join(PROJECT_ROOT, 'out', 'ai-config.json') });
const sessionStore = getSessionStore(PROJECT_ROOT);

/**
 * 把前端传来的上下文对象拼成给模型看的文本。
 * 目的是让回答"针对当前在看的文件"，而不是泛泛而谈。
 */
function buildContextText(data: Record<string, unknown> | undefined): string {
  if (!data) return '';
  const lines: string[] = [];
  const viewName = typeof data.view === 'string' ? data.view : '';
  const viewLabel: Record<string, string> = {
    'view-dashboard': '总览',
    'view-shp': 'SHP 动画',
    'view-vxl': 'VXL 体素',
    'view-hva': 'HVA 动画',
    'view-pal': '调色板',
    'view-mix': 'MIX 容器',
    'view-render': '渲染出图',
    'view-tmp': 'TMP 地形',
    'view-skel': '骨骼动画',
    'view-style': '风格取样',
  };
  if (viewName && viewLabel[viewName]) {
    lines.push('用户当前打开的面板：' + viewLabel[viewName]);
  }
  if (typeof data.file === 'string' && data.file) {
    lines.push('用户当前打开的文件：' + data.file);
  }
  if (typeof data.fileInfo === 'string' && data.fileInfo) {
    lines.push('文件信息：' + data.fileInfo);
  }
  const params = data.params as Record<string, unknown> | undefined;
  if (params && Object.keys(params).length) {
    const parts = Object.keys(params)
      .slice(0, 12)
      .map((k) => k + '=' + String(params[k]))
      .join(', ');
    lines.push('当前界面参数：' + parts);
  }
  // 当前画布的「结构化图像特征」——模型看图不准时靠这些数字兜底
  const feat = data.canvasFeatures as Record<string, unknown> | undefined;
  if (feat && Object.keys(feat).length) {
    const featLines = Object.keys(feat)
      .map((k) => {
        const v = feat[k];
        if (Array.isArray(v)) return `  ${k}：${v.join('、')}`;
        return `  ${k}：${String(v)}`;
      })
      .join('\n');
    lines.push(
      '【当前画布（已程序化测量，比肉眼估计更准）】\n' +
        featLines +
        '\n（如果用户问颜色/尺寸/透明度/色数，优先用上面的数字回答）'
    );
  }

  const recent = data.recent as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(recent) && recent.length) {
    const items = recent
      .slice(0, 6)
      .map((r) => {
        const t = typeof r.at === 'string' ? r.at.slice(11, 19) : '';
        const p = typeof r.path === 'string' ? r.path : '';
        const s = r.status === 'error' ? '（失败）' : '';
        return `  ${t} ${p}${s}`;
      })
      .join('\n');
    lines.push('最近的操作记录：\n' + items);
  }
  if (!lines.length) return '';
  return '【当前界面上下文】以下是用户此刻正在看的内容，回答时请结合这些信息：\n' + lines.join('\n');
}

// ---------------------------------------------------------------------------
// 工具：PNG 编码（复用 formats/image.ts 的实现）
// ---------------------------------------------------------------------------
export function encodePngRgba(width: number, height: number, rgba: Uint8Array): Buffer {
  return Buffer.from(encodePng({ width, height, rgba }));
}

// ---------------------------------------------------------------------------
// 配置 / 样本路径
// ---------------------------------------------------------------------------
export interface ServerConfig {
  port: number;
  gameDir: string;
  sampleDirs: string[];
  paletteDirs: string[];
  /** XCC 全局文件名库（global mix database.dat）的路径，可留空自动找 */
  globalDb?: string;
  /**
   * 是否把 `.csf` 字符串表也纳入素材扫描。
   *
   * 默认 **关**：CSF 是纯文本表（标签 → 文本），不是美术素材，
   * 混进各面板的素材浏览器只会干扰。需要时在「设置 → 目录」里手动打开。
   * CSF 面板本身不受这个开关影响 —— 直接填路径照样能打开。
   */
  scanCsf?: boolean;
  /** 用户是否已勾选「不再显示使用前说明」（存后端，不依赖 localStorage） */
  noticeDismissed?: boolean;
}

/**
 * 递归找一个叫 `global mix database.dat` 的文件（XCC 自带的全局文件名库）。
 *
 * 为什么要递归：这个文件一般跟着 XCC 装在「红警2modder工具箱」之类的目录里，
 * 不在游戏目录里，只查顶层永远找不到。这里限制深度和数量，避免扫全盘。
 */
function findGlobalMixDatabase(roots: string[], maxDepth = 4): string {
  const target = 'global mix database.dat';
  const queue: Array<{ dir: string; depth: number }> = [];
  for (const r of roots) {
    if (r && existsSync(r)) queue.push({ dir: r, depth: 0 });
  }
  const seen = new Set<string>();
  let budget = 4000; // 最多看 4000 个目录，防止卡死
  while (queue.length && budget-- > 0) {
    const { dir, depth } = queue.shift()!;
    if (seen.has(dir)) continue;
    seen.add(dir);
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isFile() && e.name.toLowerCase() === target) return full;
    }
    if (depth >= maxDepth) continue;
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      // 跳过明显无用的目录
      if (/^(node_modules|\.git|out|dist|release|\$)|\.(cache|tmp)$/i.test(e.name)) continue;
      queue.push({ dir: join(dir, e.name), depth: depth + 1 });
    }
  }
  return '';
}

/** 用户配置文件的落盘位置 */
export const USER_CONFIG_PATH = join(PROJECT_ROOT, 'out', 'config.json');

/**
 * out/ 的功能子目录（按面板分类，和 UI 的十个面板对应）。
 * 启动时预建，这样用户打开 out/ 就能看到结构，而不是等第一次导出才冒出来。
 */
export const OUT_SUBDIRS = [
  'shp', 'shp/export', 'shp/split',
  'pal',
  'mix', 'mix/extract',
  'anim',
  'skel',
  'map',
  'cameo',
  'style',
  'batch',
  'pixel',
  'mcp',
  'tmp',
  'vxl',
  'render',
  'png',
  'user-image',
] as const;

/**
 * 首次启动时在 out/pal 里生成几个基础调色板。
 *
 * 背景：调色板下拉只扫「用户配置的目录 / out/pal / 游戏目录 / 自带样本」，
 * 全新解压的包一个 .pal 都没有 → 下拉显示「（未发现 .pal 文件）」。
 * 这里放 3 个起步用的（灰阶 / 彩虹 / RA2 经典），用户第一眼就有东西可选。
 * 已有文件不覆盖。
 */
export function ensureStarterPalettes(): void {
  const dir = join(PROJECT_ROOT, 'out', 'pal');
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    return;
  }
  const specs: Array<{ name: string; build: () => Uint8Array }> = [
    {
      name: 'starter-grayscale.pal',
      build: () => {
        const raw = new Uint8Array(768);
        for (let i = 0; i < 256; i++) {
          const v = Math.round((i / 255) * 63);
          raw[i * 3] = v; raw[i * 3 + 1] = v; raw[i * 3 + 2] = v;
        }
        return raw;
      },
    },
    {
      name: 'starter-rainbow.pal',
      build: () => {
        const raw = new Uint8Array(768);
        for (let i = 0; i < 256; i++) {
          const h = (i / 256) * 6;
          const c = 63;
          const x = Math.round(c * (1 - Math.abs((h % 2) - 1)));
          let r = 0, g = 0, b = 0;
          if (h < 1) { r = c; g = x; }
          else if (h < 2) { r = x; g = c; }
          else if (h < 3) { g = c; b = x; }
          else if (h < 4) { g = x; b = c; }
          else if (h < 5) { r = x; b = c; }
          else { r = c; b = x; }
          raw[i * 3] = r; raw[i * 3 + 1] = g; raw[i * 3 + 2] = b;
        }
        return raw;
      },
    },
    {
      name: 'starter-ra2.pal',
      build: () => {
        const raw = new Uint8Array(768);
        const common: Array<[number, number, number]> = [
          [0, 0, 0], [63, 63, 63], [63, 0, 0], [0, 63, 0],
          [0, 0, 63], [63, 63, 0], [63, 0, 63], [0, 63, 63],
          [31, 31, 31], [47, 47, 47], [15, 15, 15], [63, 31, 0],
          [31, 63, 0], [0, 31, 63], [47, 0, 31], [31, 15, 0],
        ];
        common.forEach((c, i) => {
          raw[i * 3] = c[0]; raw[i * 3 + 1] = c[1]; raw[i * 3 + 2] = c[2];
        });
        for (let i = 16; i < 256; i++) {
          const v = Math.round(((i - 16) / 239) * 63);
          raw[i * 3] = v; raw[i * 3 + 1] = v; raw[i * 3 + 2] = v;
        }
        return raw;
      },
    },
  ];
  for (const spec of specs) {
    const file = join(dir, spec.name);
    try {
      if (existsSync(file)) continue;
      writeFileSync(file, spec.build());
    } catch {
      /* 忽略 */
    }
  }
}

/** 预建 out/ 的功能子目录（幂等，失败不抛） */
export function ensureOutDirs(): void {
  for (const sub of OUT_SUBDIRS) {
    try {
      mkdirSync(join(PROJECT_ROOT, 'out', sub), { recursive: true });
    } catch {
      /* 忽略：目录不可写时后续写文件会自己报错 */
    }
  }
}

/** 读用户保存的配置（不存在/损坏都返回空对象） */
export function loadUserConfig(): Partial<ServerConfig> {
  try {
    if (!existsSync(USER_CONFIG_PATH)) return {};
    return JSON.parse(readFileSync(USER_CONFIG_PATH, 'utf8')) as Partial<ServerConfig>;
  } catch {
    return {};
  }
}

export function defaultConfig(): ServerConfig {
  const saved = loadUserConfig();
  const gameCandidates = [
    saved.gameDir,
    'D:\\xlzj\\Mental Omega   3',
    'D:\\xlzj\\Mental Omega   2',
    'D:\\xlzj\\1Mental Omega - 地编',
  ].filter((x): x is string => !!x);
  const gameDir = gameCandidates.find((p) => existsSync(p)) ?? '';
  return {
    port: 7799,
    gameDir,
    sampleDirs: [
      join(PROJECT_ROOT, 'test', 'fixtures'),
      gameDir,
    ].filter(Boolean),
    globalDb: saved.globalDb || '',
    scanCsf: saved.scanCsf === true,
    noticeDismissed: saved.noticeDismissed === true,
    paletteDirs: [
      join(PROJECT_ROOT, 'VXL', 'vxlse', 'palettes', 'RA2'),
      join(PROJECT_ROOT, 'VXL', 'HvaBuilder', 'Palettes', 'RA2'),
      join(PROJECT_ROOT, 'SHP', 'SHPBuilder', 'Palettes', 'RA2'),
      join(PROJECT_ROOT, 'VXL', 'vpl editor'),
    ].filter((p) => existsSync(p)),
  };
}

// ---------------------------------------------------------------------------
// HTTP 工具
// ---------------------------------------------------------------------------
interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  body: Buffer;
  json: any;
  config: ServerConfig;
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const buf = Buffer.from(JSON.stringify(data));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolveP, rejectP) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (c: Buffer) => {
      total += c.length;
      if (total > 64 * 1024 * 1024) {
        rejectP(new Error('请求体过大(>64MB)'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolveP(Buffer.concat(chunks)));
    req.on('error', rejectP);
  });
}

/**
 * 解析输入路径（读操作）：
 *  - 相对路径统一基于 PROJECT_ROOT 解析（与写文件的 normalizeOutputPath 一致）
 *  - 打包版里进程 cwd 与 PROJECT_ROOT 可能不同，必须统一，否则读写会指向不同目录
 */
function resolveInputPath(raw: unknown, mustExist = true): string {
  const p = String(raw ?? '').trim();
  if (!p) throw new Error('缺少路径参数');
  const abs = isAbsolute(p) ? p : join(PROJECT_ROOT, p);
  if (mustExist && !existsSync(abs)) throw new Error(`路径不存在: ${abs}`);
  return abs;
}

function mustPath(p: unknown): string {
  return resolveInputPath(p, true);
}
/** 骨架 id：只允许字母数字下划线点和短横线，不能当路径用 */
function skelId(raw: unknown): string {
  const id = String(raw ?? '').trim();
  if (!id) throw new Error('缺少骨架 id');
  if (!/^[\w.-]{1,64}$/.test(id)) throw new Error('骨架 id 只能包含字母数字下划线点和短横线（1-64 字符）');
  return id;
}

/**
 * 规范化输出路径：
 *  - 拒绝空路径与 Windows 非法字符（< > : " | ? *，盘符冒号除外）
 *  - 没有扩展名时自动补默认扩展名（如用户只输入 "2324" → "2324.shp"）
 *  - 扩展名不匹配时纠正为期望扩展名
 *  - 相对路径基于项目根解析
 */
function normalizeOutputPath(raw: unknown, defaultExt: string): string {
  let p = String(raw ?? '').trim();
  if (!p) throw new Error('输出路径不能为空');
  const noDrive = p.replace(/^[A-Za-z]:/, '');
  if (/[<>:"|?*\x00-\x1f]/.test(noDrive)) {
    throw new Error(`输出路径包含非法字符（< > : " | ? *）: ${p}`);
  }
  const ext = extname(p);
  if (!ext) p = p + defaultExt;
  else if (ext.toLowerCase() !== defaultExt.toLowerCase()) {
    p = p.slice(0, -ext.length) + defaultExt;
  }
  return isAbsolute(p) ? p : join(PROJECT_ROOT, p);
}

/** 写文件前确保父目录存在（打包版工作目录下可能没有 out/） */
function ensureParentDir(filePath: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
}

// ---------------------------------------------------------------------------
// API 路由
// ---------------------------------------------------------------------------
type Handler = (ctx: Ctx) => Promise<void> | void;

  /**
   * 根据 VXL 各 section 的包围盒估算受损火焰位置（DamageFireOffset0~3）。
   * art.ini 里这是建筑 HP<50% 起火动画的屏幕像素偏移（相对模型中心），
   * 规则：把包围盒按 2:1 等轴测投影到屏幕，再在模型范围内取 4 个点作为起始建议值。
   */
  function estimateDamageFireOffsets(vxlPath: string): number[][] {
    const vxl = parseVxlFile(vxlPath);
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (const sec of vxl.sections) {
      const mn = sec.tailer && sec.tailer.minBounds;
      const mx = sec.tailer && sec.tailer.maxBounds;
      if (!mn || !mx) continue;
      minX = Math.min(minX, mn[0]);
      maxX = Math.max(maxX, mx[0]);
      minY = Math.min(minY, mn[1]);
      maxY = Math.max(maxY, mx[1]);
      minZ = Math.min(minZ, mn[2]);
      maxZ = Math.max(maxZ, mx[2]);
    }
    if (!Number.isFinite(minX)) return [];
    // 2:1 等轴测：屏幕 X = x - y，屏幕 Y = (x+y)/2 - z
    const project = (x: number, y: number, z: number): [number, number] => [x - y, (x + y) * 0.5 - z];
    const pts: Array<[number, number]> = [];
    for (const x of [minX, maxX]) {
      for (const y of [minY, maxY]) {
        for (const z of [minZ, maxZ]) pts.push(project(x, y, z));
      }
    }
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const w = Math.max(...xs) - Math.min(...xs);
    const h = Math.max(...ys) - Math.min(...ys);
    const r = (n: number) => Math.round(n);
    return [
      [r(-w * 0.28), r(-h * 0.2)],
      [r(w * 0.28), r(-h * 0.1)],
      [r(-w * 0.12), r(h * 0.15)],
      [r(w * 0.18), r(h * 0.28)],
    ];
  }

// ---------------------------------------------------------------------------
// 调色板工具（Palette Studio 能力整合）
// ---------------------------------------------------------------------------

/**
 * 从请求体里取 256 色调色板：
 *   - 有 `colors` 就用它（前端编辑器里可能还没保存，优先用内存里的）；
 *   - 否则读 `path` 指向的 .pal；
 *   - 都没有就报错。
 */
function paletteFromJson(json: any): Array<[number, number, number]> {
  if (Array.isArray(json?.colors) && json.colors.length) {
    return normalizePalette(json.colors);
  }
  if (json?.path) {
    const pal = parsePalFile(mustPath(json.path));
    return pal.rgb6.map(([r, g, b]) => [r, g, b] as [number, number, number]);
  }
  throw new Error('需要 path（.pal 文件）或 colors（256 项）');
}

/** 把可选数字解析成 number | undefined（空字符串 / NaN / null 都当没给） */
function optNum(v: unknown): number | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** 解析批量调色参数（顺带把 range 规整成对象） */
function readAdjustOptions(json: any): AdjustOptions {
  const src = json?.ops ?? json ?? {};
  const opts: AdjustOptions = {
    brightness: optNum(src.brightness),
    contrast: optNum(src.contrast),
    saturation: optNum(src.saturation),
    hue: optNum(src.hue),
    gamma: optNum(src.gamma),
    skipIndex0: src.skipIndex0 === true,
  };
  if (src.range && typeof src.range === 'object') {
    const start = optNum(src.range.start);
    const end = optNum(src.range.end);
    if (start !== undefined && end !== undefined) opts.range = { start, end };
  }
  return opts;
}

/** 解析渐变参数（对标 Palette Studio 的 Gradient 对话框） */
function readGradientOptions(json: any): GradientOptions {
  const g = json?.gradient ?? json ?? {};
  const rgb = (v: unknown): [number, number, number] => {
    const arr = Array.isArray(v) ? v : [0, 0, 0];
    return [
      Math.max(0, Math.min(63, Math.round(Number(arr[0]) || 0))),
      Math.max(0, Math.min(63, Math.round(Number(arr[1]) || 0))),
      Math.max(0, Math.min(63, Math.round(Number(arr[2]) || 0))),
    ];
  };
  return {
    start: optNum(g.start) ?? 0,
    length: optNum(g.length) ?? 16,
    from: rgb(g.from),
    to: rgb(g.to),
    backToFront: g.backToFront === true,
    cycle: g.cycle === true,
  };
}

/** 校验并规整一组动画；有任何一条不合法就抛错（把全部错误一次列清） */
function readAnimations(input: unknown): PaletteAnimation[] {
  if (!Array.isArray(input)) throw new Error('animations 必须是数组');
  const out: PaletteAnimation[] = [];
  const problems: string[] = [];
  input.forEach((raw, i) => {
    const anim = normalizeAnimation((raw ?? {}) as Partial<PaletteAnimation>);
    const errs = validateAnimation(anim);
    if (errs.length) problems.push(`第 ${i + 1} 条（${anim.name}）：${errs.join('；')}`);
    else out.push(anim);
  });
  if (problems.length) throw new Error('动画参数有误：\n' + problems.join('\n'));
  if (!out.length) throw new Error('至少需要 1 条启用的动画');
  return out;
}

const api: Record<string, Handler> = {
  // ======================= AI 助手 =======================
  /** 读取 AI 配置（Key 脱敏） */
  'GET /api/ai/config': (ctx) => {
    sendJson(ctx.res, 200, { ok: true, ...aiStore.publicView() });
  },
  /** 保存 AI 配置（apiKey 传空字符串 = 不改） */
  'POST /api/ai/config': (ctx) => {
    aiStore.update({
      provider: ctx.json?.provider,
      baseUrl: ctx.json?.baseUrl,
      model: ctx.json?.model,
      apiKey: ctx.json?.apiKey,
      systemPrompt: ctx.json?.systemPrompt,
      enabled: ctx.json?.enabled,
    });
    sendJson(ctx.res, 200, { ok: true, ...aiStore.publicView() });
  },
  /** 清空 API Key */
  'POST /api/ai/clear-key': (ctx) => {
    aiStore.clearKey();
    sendJson(ctx.res, 200, { ok: true, ...aiStore.publicView() });
  },
  /** 测试连通性 */
  'POST /api/ai/test': async (ctx) => {
    // 支持传「临时配置」：用界面上当前填的值测，但不保存
    // （否则用户切换服务商后点测试，测的还是上次保存的配置，会误报"通过"）
    const saved = aiStore.raw();
    const incoming = ctx.json || {};
    const cfg = {
      provider: String(incoming.provider ?? saved.provider),
      baseUrl: String(incoming.baseUrl ?? saved.baseUrl).replace(/\/+$/, ''),
      model: String(incoming.model ?? saved.model),
      // key 传空字符串表示"用已保存的"
      apiKey: incoming.apiKey && String(incoming.apiKey).trim() ? String(incoming.apiKey).trim() : saved.apiKey,
      systemPrompt: String(incoming.systemPrompt ?? saved.systemPrompt),
      enabled: true,
    };
    if (!cfg.apiKey) throw new Error('还没有配置 API Key');
    if (!cfg.baseUrl) throw new Error('还没有配置 Base URL');
    const result = await testConnection(cfg);
    sendJson(ctx.res, 200, {
      ok: result.ok,
      result,
      // 告诉前端这次实际测的是哪套配置，避免"以为测了 A 其实测了 B"
      tested: { provider: cfg.provider, baseUrl: cfg.baseUrl, model: cfg.model },
    });
  },
  /** 对话（后端代理，Key 不出后端） */
  // ---- AI 会话管理（持久化到 out/ai-sessions.json）----
  /** 会话列表（摘要） */
  'GET /api/ai/sessions': (ctx) => {
    sendJson(ctx.res, 200, {
      ok: true,
      sessions: sessionStore.list(),
      activeId: sessionStore.getActive()?.id ?? null,
    });
  },
  /** 取某个会话的完整内容 */
  'GET /api/ai/sessions/get': (ctx) => {
    const id = String(ctx.url.searchParams.get('id') ?? '');
    if (!id) throw new Error('缺少 id');
    const s = sessionStore.get(id);
    if (!s) throw new Error('会话不存在: ' + id);
    sendJson(ctx.res, 200, { ok: true, session: s });
  },
  /** 当前活跃会话 */
  'GET /api/ai/sessions/active': (ctx) => {
    sendJson(ctx.res, 200, { ok: true, session: sessionStore.getActive() });
  },
  /** 新建会话 */
  'POST /api/ai/sessions/new': (ctx) => {
    const s = sessionStore.create(ctx.json?.title);
    sendJson(ctx.res, 200, { ok: true, session: s });
  },
  /** 切换活跃会话 */
  'POST /api/ai/sessions/active': (ctx) => {
    const id = String(ctx.json?.id ?? '');
    if (!sessionStore.setActive(id)) throw new Error('会话不存在: ' + id);
    sendJson(ctx.res, 200, { ok: true });
  },
  /** 追加消息（前端每轮对话后调一次） */
  'POST /api/ai/sessions/append': (ctx) => {
    const id = String(ctx.json?.id ?? '');
    const items = ctx.json?.items;
    if (!Array.isArray(items) || !items.length) throw new Error('items 必须是非空数组');
    const s = sessionStore.append(id, items as Array<{ role: 'user' | 'assistant'; content: string; hadImage?: boolean }>);
    if (!s) throw new Error('会话不存在: ' + id);
    sendJson(ctx.res, 200, { ok: true, title: s.title, messageCount: s.messages.length });
  },
  /** 重命名 */
  'POST /api/ai/sessions/rename': (ctx) => {
    const id = String(ctx.json?.id ?? '');
    const title = String(ctx.json?.title ?? '');
    if (!sessionStore.rename(id, title)) throw new Error('会话不存在: ' + id);
    sendJson(ctx.res, 200, { ok: true });
  },
  /** 删除 */
  'POST /api/ai/sessions/delete': (ctx) => {
    const id = String(ctx.json?.id ?? '');
    if (!sessionStore.remove(id)) throw new Error('会话不存在: ' + id);
    sendJson(ctx.res, 200, { ok: true });
  },
  /** 清空某个会话的消息（保留会话） */
  'POST /api/ai/sessions/clear': (ctx) => {
    const id = String(ctx.json?.id ?? '');
    if (!sessionStore.clear(id)) throw new Error('会话不存在: ' + id);
    sendJson(ctx.res, 200, { ok: true });
  },
  'POST /api/ai/chat': async (ctx) => {
    const cfg = aiStore.raw();
    if (!cfg.apiKey) throw new Error('还没有配置 API Key（去「设置 → AI 助手」填）');
    if (!cfg.enabled) throw new Error('AI 助手未启用（去「设置 → AI 助手」打开）');
    const raw = ctx.json?.messages;
    if (!Array.isArray(raw) || !raw.length) throw new Error('需要 messages 数组');
    const messages = (raw as Array<Record<string, unknown>>)
      .filter((m) => {
        if (!m || (m.role !== 'user' && m.role !== 'assistant')) return false;
        // 支持两种：纯文本 / 多模态片段数组（带图）
        return typeof m.content === 'string' || Array.isArray(m.content);
      })
      .slice(-20) // 只保留最近 20 条，避免上下文过长
      .map((m) => ({
        role: m.role as 'user' | 'assistant',
        content: m.content as ChatMessage['content'],
      }));
    if (!messages.length) throw new Error('messages 里没有有效内容');
    // 【上下文注入】把「当前面板 / 当前文件 / 最近操作」拼成一条补充说明，
    // 让 AI 知道用户正在看什么、刚做了什么，而不是只能泛泛回答。
    const ctxData = ctx.json?.context as Record<string, unknown> | undefined;
    const contextText = buildContextText(ctxData);
    const withContext: ChatMessage[] = contextText
      ? [{ role: 'system', content: contextText }, ...messages]
      : messages;

    const enableTools = ctx.json?.enableTools === true;
    if (enableTools) {
      // 带工具调用：模型可以主动调工坊的 MCP 工具
      const tools = buildOpenAiTools();
      const result = await chatWithTools(cfg, withContext, tools as unknown as Array<Record<string, unknown>>, {
        timeoutMs: Number(ctx.json?.timeoutMs ?? 180000),
        maxRounds: Number(ctx.json?.maxRounds ?? 5),
        executeTool: (name, argsJson) => runTool(name, argsJson),
      });
      sendJson(ctx.res, 200, { ok: result.ok, result, hasContext: !!contextText, toolsEnabled: true, toolCount: tools.length });
      return;
    }
    const result = await chatCompletion(cfg, withContext, {
      timeoutMs: Number(ctx.json?.timeoutMs ?? 120000),
    });
    sendJson(ctx.res, 200, { ok: result.ok, result, hasContext: !!contextText, toolsEnabled: false });
  },
  /** 活动历史（最近 500 条），给前端初始加载用 */
  'GET /api/activity': (ctx) => {
    const limit = Math.max(1, Math.min(ACTIVITY_LIMIT, Number(ctx.url.searchParams.get('limit') ?? 100)));
    const items = activityLog.slice(-limit).reverse();
    sendJson(ctx.res, 200, {
      ok: true,
      total: activitySeq,
      items,
      hint: '外部 Agent 调用工坊 API 时会记录在这里，界面上能看到「AI 做了什么」。',
    });
  },
  /** 活动流（SSE）：连上后实时推送每次 API 调用 */
  'GET /api/events': (ctx) => {
    const res = ctx.res;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    // 先发一条注释，确保浏览器立刻建立连接
    res.write(': connected\n\n');
    const send: ActivitySender = (item) => {
      res.write('data: ' + JSON.stringify(item) + '\n\n');
    };
    activityClients.add(send);
    // 同一路 SSE 也推送「文件变化」事件（前端据此自动刷新面板）
    const sendFile: FileEventSender = (item) => {
      res.write('data: ' + JSON.stringify(item) + '\n\n');
    };
    fileEventClients.add(sendFile);
    // 心跳，防止中间层超时断流
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        /* 忽略 */
      }
    }, 20000);
    const cleanup = () => {
      clearInterval(heartbeat);
      activityClients.delete(send);
      fileEventClients.delete(sendFile);
    };
    ctx.req.on('close', cleanup);
    ctx.req.on('error', cleanup);
    // 不调用 res.end()，保持流打开
  },
  'GET /api/health': (ctx) => {
    sendJson(ctx.res, 200, {
      ok: true,
      name: 'ra2-asset-studio',
      version: '0.3.0',
      formats: ['pal', 'shp', 'vxl', 'hva', 'vpl', 'mix', 'csf', 'tmp', 'png', 'bmp', 'tga', 'pcx'],
    });
  },
  'GET /api/config': (ctx) => {
    sendJson(ctx.res, 200, {
      port: ctx.config.port,
      gameDir: ctx.config.gameDir,
      sampleDirs: ctx.config.sampleDirs,
      paletteDirs: ctx.config.paletteDirs,
      globalDb: ctx.config.globalDb || '',
      scanCsf: ctx.config.scanCsf === true,
      noticeDismissed: ctx.config.noticeDismissed === true,
    });
  },

  /**
   * 保存用户配置（目前主要用来设游戏目录）。
   *
   * 参数：{ gameDir?, sampleDirs?, paletteDirs? }
   * 会写到 out/config.json，重启后仍生效。
   */
  'POST /api/config': (ctx) => {
    const body = (ctx.json ?? {}) as Partial<ServerConfig>;
    const saved = loadUserConfig();

    // 校验 gameDir
    if (body.gameDir !== undefined) {
      const g = String(body.gameDir || '').trim();
      if (g && !existsSync(g)) throw new Error('目录不存在：' + g);
      saved.gameDir = g;
      ctx.config.gameDir = g;
      // 扫描目录跟着走（保持"扫描来源之一"的语义）
      const others = (ctx.config.sampleDirs || []).filter((d) => d !== saved.gameDir);
      const fixtures = join(PROJECT_ROOT, 'test', 'fixtures');
      ctx.config.sampleDirs = g ? [fixtures, g].filter((x) => x && existsSync(x)) : [fixtures].filter((x) => existsSync(x));
    }
    if (body.globalDb !== undefined) {
      const g = String(body.globalDb || '').trim();
      if (g && !existsSync(g)) throw new Error('全局库文件不存在：' + g);
      saved.globalDb = g;
      ctx.config.globalDb = g;
    }
    if (body.noticeDismissed !== undefined) {
      saved.noticeDismissed = body.noticeDismissed === true;
      ctx.config.noticeDismissed = saved.noticeDismissed;
    }
    // CSF 扫描开关：默认关。打开后 /api/scan 才会去收 .csf
    if (body.scanCsf !== undefined) {
      saved.scanCsf = body.scanCsf === true;
      ctx.config.scanCsf = saved.scanCsf;
    }
    if (Array.isArray(body.sampleDirs)) saved.sampleDirs = body.sampleDirs.map(String);
    if (Array.isArray(body.paletteDirs)) saved.paletteDirs = body.paletteDirs.map(String);

    mkdirSync(dirname(USER_CONFIG_PATH), { recursive: true });
    writeFileSync(USER_CONFIG_PATH, JSON.stringify(saved, null, 2), 'utf8');

    sendJson(ctx.res, 200, {
      ok: true,
      path: USER_CONFIG_PATH,
      config: {
        port: ctx.config.port,
        gameDir: ctx.config.gameDir,
        sampleDirs: ctx.config.sampleDirs,
        paletteDirs: ctx.config.paletteDirs,
        globalDb: ctx.config.globalDb || '',
        scanCsf: ctx.config.scanCsf === true,
      },
    });
  },

  // ---- 文件系统 ----
  'GET /api/fs/list': (ctx) => {
    const p = resolveInputPath(ctx.url.searchParams.get('path') || ctx.config.gameDir);
    const st = statSync(p);
    if (!st.isDirectory()) throw new Error(`不是目录: ${p}`);
    const entries = readdirSync(p, { withFileTypes: true }).map((d) => {
      const full = join(p, d.name);
      let size = 0;
      let mtime = 0;
      try {
        const s = statSync(full);
        size = s.size;
        mtime = s.mtimeMs;
      } catch {
        /* ignore */
      }
      return { name: d.name, path: full, isDir: d.isDirectory(), size, mtime };
    });
    sendJson(ctx.res, 200, { path: p, entries });
  },
  'GET /api/fs/file': (ctx) => {
    const p = mustPath(ctx.url.searchParams.get('path'));
    const buf = readFileSync(p);
    const ext = extname(p).toLowerCase();
    const types: Record<string, string> = {
      '.png': 'image/png',
      '.json': 'application/json',
      '.txt': 'text/plain; charset=utf-8',
      '.md': 'text/markdown; charset=utf-8',
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
    };
    ctx.res.writeHead(200, { 'Content-Type': types[ext] ?? 'application/octet-stream', 'Content-Length': buf.length });
    ctx.res.end(buf);
  },

  /** 读文件并返回 base64（前端上传部件图时用：浏览器拿不到绝对路径，就让后端读） */
  'POST /api/fs/read-base64': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const buf = readFileSync(p);
    const maxBytes = 32 * 1024 * 1024;
    if (buf.length > maxBytes) throw new Error('文件过大（上限 32 MB）');
    sendJson(ctx.res, 200, {
      ok: true,
      path: p,
      size: buf.length,
      base64: buf.toString('base64'),
    });
  },
  'POST /api/fs/file': (ctx) => {
    const { path, base64 } = ctx.json ?? {};
    if (typeof path !== 'string') throw new Error('缺少 path');
    if (typeof base64 !== 'string') throw new Error('缺少 base64');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.from(base64, 'base64'));
    sendJson(ctx.res, 200, { ok: true, size: readFileSync(path).length });
  },
  'GET /api/fs/stat': (ctx) => {
    const p = mustPath(ctx.url.searchParams.get('path'));
    const ext = extname(p).toLowerCase();
    const kindMap: Record<string, string> = {
      '.shp': 'shp',
      '.vxl': 'vxl',
      '.hva': 'hva',
      '.pal': 'pal',
      '.mix': 'mix',
      '.vpl': 'vpl',
      '.png': 'png',
      '.bmp': 'bmp',
      '.tga': 'tga',
      '.pcx': 'pcx',
    };
    sendJson(ctx.res, 200, { path: p, size: statSync(p).size, kind: kindMap[ext] ?? 'unknown' });
  },

  // ---- SHP ----
  'POST /api/shp/info': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const shp = decodeShp(readFileSync(p));
    sendJson(ctx.res, 200, {
      width: shp.width,
      height: shp.height,
      frameCount: shp.frames.length,
      frames: shp.frames.map((f) => ({
        x: f.header.x,
        y: f.header.y,
        w: f.header.width,
        h: f.header.height,
        compression: f.header.compression,
        offset: f.header.dataOffset,
        // 空帧标记（w=0/h=0）：前端要跳过 canvas 绘制，否则 new ImageData(0,0) 会抛错
        empty: f.empty === true || f.header.width <= 0 || f.header.height <= 0,
      })),
    });
  },
  'POST /api/shp/frame': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const shp = decodeShp(readFileSync(p));
    const index = Number(ctx.json?.index ?? 0);
    if (index < 0 || index >= shp.frames.length) throw new Error(`帧索引越界: ${index}`);
    let rgbaLut: Uint8Array;
    if (ctx.json?.palette) {
      rgbaLut = paletteToRgba(parsePalFile(ctx.json.palette));
    } else {
      const pal = defaultPalette(ctx.config);
      rgbaLut = paletteToRgba(pal);
    }
    const frame = shp.frames[index];
    // 空帧（w=0/h=0）在真实 SHP 里存在（末尾占位 / 拼接断点）。
    // 直接拿 0 尺寸去 encodePngRgba 会抛"图像尺寸非法"，这里返回 1x1 全透明占位。
    if (!frame.header.width || !frame.header.height) {
      const png = encodePngRgba(1, 1, new Uint8Array([0, 0, 0, 0]));
      ctx.res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': png.length,
        'X-Frame-Empty': '1',
      });
      ctx.res.end(png);
      return;
    }
    const rgba = frameToRgba(frame, rgbaLut);
    const png = encodePngRgba(frame.header.width, frame.header.height, rgba);
    ctx.res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length });
    ctx.res.end(png);
  },
  'POST /api/shp/save-frame': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const shp = decodeShp(readFileSync(p));
    const index = Number(ctx.json?.index ?? 0);
    const pixels = Buffer.from(String(ctx.json?.pixelsBase64 ?? ''), 'base64');
    if (index < 0 || index >= shp.frames.length) throw new Error(`帧索引越界: ${index}`);
    const f = shp.frames[index];
    if (pixels.length !== f.header.width * f.header.height) {
      throw new Error(`像素长度不符: ${pixels.length} != ${f.header.width * f.header.height}`);
    }
    f.pixels = new Uint8Array(pixels);
    ensureParentDir(p);
    writeFileSync(p, encodeShp(shp));
    sendJson(ctx.res, 200, { ok: true });
  },
  /**
   * 保存整份 SHP（所有帧）。
   * 前端把当前编辑中的 shp 对象序列化过来，服务端重编码写盘；
   * outPath 与 path 不同时就是「另存为」。
   */
  'POST /api/shp/save': (ctx) => {
    const srcPath = ctx.json?.path ? mustPath(ctx.json.path) : '';
    const outPath = ctx.json?.outPath
      ? normalizeOutputPath(ctx.json.outPath, '.shp')
      : (srcPath || (() => { throw new Error('需要 path 或 outPath'); })());
    const raw = ctx.json?.shp as Record<string, unknown> | undefined;
    if (!raw || !Array.isArray(raw.frames)) throw new Error('需要 shp 对象（含 frames 数组）');
    const width = Number(raw.width) | 0;
    const height = Number(raw.height) | 0;
    const flag = Number(raw.flag ?? 0) | 0;
    if (!(width > 0 && height > 0)) throw new Error('shp.width / height 必须为正');
    const frames: ShpFrame[] = (raw.frames as Array<Record<string, unknown>>).map((f, i) => {
      const w = Number(f.width) | 0;
      const h = Number(f.height) | 0;
      // 空帧（w/h 为 0）：真实 SHP 里存在（末尾占位 / 拼接断点），照原样写回。
      if (!(w > 0 && h > 0)) {
        return {
          header: {
            x: Number(f.x ?? 0) | 0,
            y: Number(f.y ?? 0) | 0,
            width: 0,
            height: 0,
            compression: 3,
            transparent: 0,
            dataOffset: 0,
          },
          pixels: new Uint8Array(0),
          empty: true,
        } as ShpFrame;
      }
      const pixels = f.pixelsBase64
        ? Buffer.from(String(f.pixelsBase64), 'base64')
        : Buffer.from(String(f.pixels ?? ''), 'binary');
      if (pixels.length !== w * h) {
        throw new Error(`第 ${i} 帧像素长度不符: ${pixels.length} != ${w * h}`);
      }
      return {
        header: {
          x: Number(f.x ?? 0) | 0,
          y: Number(f.y ?? 0) | 0,
          width: w,
          height: h,
          compression: 3,
          transparent: 0,
          zero: 0,
          dataOffset: 0,
        },
        pixels: new Uint8Array(pixels),
      };
    });
    ensureParentDir(outPath);
    const buf = encodeShp({ flag, width, height, frames });
    writeFileSync(outPath, buf);
    sendJson(ctx.res, 200, {
      ok: true,
      path: outPath,
      size: buf.length,
      frameCount: frames.length,
      width,
      height,
      savedAs: srcPath && outPath !== srcPath ? '另存为' : '保存',
      hint: '这是整份 SHP（所有帧）；只想保存当前帧用 /api/shp/save-frame。',
    });
  },
  'POST /api/shp/new': (ctx) => {
    const outPath = normalizeOutputPath(ctx.json?.outPath, '.shp');
    const w = Number(ctx.json?.width ?? 32);
    const h = Number(ctx.json?.height ?? 32);
    const n = Number(ctx.json?.frameCount ?? 1);
    if (!(w > 0 && h > 0 && n > 0)) throw new Error('宽 / 高 / 帧数必须为正整数');
    const frames = [];
    for (let i = 0; i < n; i++) {
      frames.push({
        header: { x: 0, y: 0, width: w, height: h, compression: 3, transparent: 0, zero: 0, dataOffset: 0 },
        pixels: new Uint8Array(w * h),
      });
    }
    ensureParentDir(outPath);
    writeFileSync(outPath, encodeShp({ flag: 0, width: w, height: h, frames }));
    sendJson(ctx.res, 200, { ok: true, path: outPath, frameCount: n });
  },
  /** SHP 批量编辑（原子：全部成功后写回） */
  'POST /api/shp/edit': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const shp: Shp = decodeShp(readFileSync(p));
    const ops: any[] = ctx.json?.ops ?? [];
    if (!Array.isArray(ops)) throw new Error('ops 必须是数组');
    for (const op of ops) {
      switch (op?.op) {
        case 'setPixel': {
          const f = shp.frames[Number(op.frame)] ?? shp.frames[0];
          if (!f) throw new Error('无帧');
          const x = Number(op.x);
          const y = Number(op.y);
          if (x < 0 || y < 0 || x >= f.header.width || y >= f.header.height) throw new Error(`像素越界 ${x},${y}`);
          f.pixels[y * f.header.width + x] = Number(op.index) & 0xff;
          break;
        }
        case 'fillRect': {
          const f = shp.frames[Number(op.frame)] ?? shp.frames[0];
          if (!f) throw new Error('无帧');
          const x0 = Math.max(0, Number(op.x));
          const y0 = Math.max(0, Number(op.y));
          const x1 = Math.min(f.header.width, x0 + Number(op.w));
          const y1 = Math.min(f.header.height, y0 + Number(op.h));
          const idx = Number(op.index) & 0xff;
          for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) f.pixels[y * f.header.width + x] = idx;
          break;
        }
        case 'replaceColor': {
          const from = Number(op.from) & 0xff;
          const to = Number(op.to) & 0xff;
          for (const f of shp.frames) {
            for (let i = 0; i < f.pixels.length; i++) if (f.pixels[i] === from) f.pixels[i] = to;
          }
          break;
        }
        case 'addFrame': {
          const after = Math.min(Number(op.after ?? shp.frames.length - 1), shp.frames.length - 1);
          const src = shp.frames[after];
          if (!src) throw new Error('无帧');
          shp.frames.splice(after + 1, 0, {
            header: { ...src.header },
            pixels: new Uint8Array(src.pixels),
          });
          break;
        }
        case 'deleteFrame': {
          const i = Number(op.index);
          if (i < 0 || i >= shp.frames.length) throw new Error(`帧索引越界 ${i}`);
          if (shp.frames.length <= 1) throw new Error('至少保留 1 帧');
          shp.frames.splice(i, 1);
          break;
        }
        case 'moveFrame': {
          const from = Number(op.from);
          const to = Number(op.to);
          if (from < 0 || from >= shp.frames.length) throw new Error('from 越界');
          const [f] = shp.frames.splice(from, 1);
          const target = Math.max(0, Math.min(shp.frames.length, to));
          shp.frames.splice(target, 0, f);
          break;
        }
        case 'reverseFrames': {
          shp.frames.reverse();
          break;
        }
        case 'setOffset': {
          const f = shp.frames[Number(op.frame)];
          if (!f) throw new Error('无帧');
          f.header.x = (Number(op.x) + 0x10000) & 0xffff;
          f.header.y = (Number(op.y) + 0x10000) & 0xffff;
          break;
        }
        case 'resizeCanvas': {
          const w = Number(op.width);
          const h = Number(op.height);
          if (!(w > 0 && h > 0)) throw new Error('尺寸非法');
          shp.width = w;
          shp.height = h;
          break;
        }
        default:
          throw new Error(`未知 op: ${op?.op}`);
      }
    }
    ensureParentDir(p);
    writeFileSync(p, encodeShp(shp));
    sendJson(ctx.res, 200, { ok: true, frameCount: shp.frames.length });
  },
  /** 保存调色板（colors: [{r,g,b}] × 256，6bit 或 8bit 自动识别） */
  /**
   * 新建调色板（生成一个 768 字节的 PAL 文件）
   *
   * 参数：
   *   path     输出路径（.pal）
   *   preset   blank（全黑）| grayscale（灰阶）| rainbow（彩虹）| ra2（RA2 经典色）| copy（复制现有）
   *   from     preset=copy 时的源文件路径
   *   base     可选：以某个现有 PAL 为底（改几个格子），此时 preset 可省略
   *
   * 说明：PAL 是 256 色 × 6 位的格式（768 字节）。
   * 索引 0 在 SHP 里是透明色，但 PAL 文件本身没有"透明"概念——那是 SHP 帧头决定的。
   */
  'POST /api/pal/new': (ctx) => {
    const outPath = ctx.json?.path
      ? normalizeOutputPath(String(ctx.json.path), '.pal')
      : normalizeOutputPath(join(PROJECT_ROOT, 'out', 'pal', 'new-palette.pal'), '.pal');
    const preset = String(ctx.json?.preset ?? 'grayscale');
    const from = ctx.json?.from ? mustPath(ctx.json.from) : '';

    const raw = new Uint8Array(768);

    if (preset === 'copy') {
      if (!from) throw new Error('preset=copy 时必须给 from（源 PAL 路径）');
      const src = parsePalFile(from);
      raw.set(src.raw.subarray(0, 768));
    } else if (ctx.json?.base) {
      // 以现有调色板为底
      const base = parsePalFile(mustPath(ctx.json.base));
      raw.set(base.raw.subarray(0, 768));
    } else if (preset === 'blank') {
      // 全黑（索引 0 也黑）
    } else if (preset === 'grayscale') {
      for (let i = 0; i < 256; i++) {
        const v = Math.round((i / 255) * 63);
        raw[i * 3] = v;
        raw[i * 3 + 1] = v;
        raw[i * 3 + 2] = v;
      }
    } else if (preset === 'rainbow') {
      // 色相环：0-255 铺满一个 HSV 圆
      for (let i = 0; i < 256; i++) {
        const h = (i / 256) * 6;
        const c = 63;
        const x = Math.round(c * (1 - Math.abs((h % 2) - 1)));
        let r = 0, g = 0, b = 0;
        if (h < 1) { r = c; g = x; }
        else if (h < 2) { r = x; g = c; }
        else if (h < 3) { g = c; b = x; }
        else if (h < 4) { g = x; b = c; }
        else if (h < 5) { r = x; b = c; }
        else { r = c; b = x; }
        raw[i * 3] = r;
        raw[i * 3 + 1] = g;
        raw[i * 3 + 2] = b;
      }
    } else if (preset === 'ra2') {
      // RA2 经典配色：前 16 个常用色 + 后段渐变
      const common: Array<[number, number, number]> = [
        [0, 0, 0],      // 0 黑（SHP 里常作透明）
        [63, 63, 63],   // 1 白
        [63, 0, 0],     // 2 红
        [0, 63, 0],     // 3 绿
        [0, 0, 63],     // 4 蓝
        [63, 63, 0],    // 5 黄
        [63, 0, 63],    // 6 洋红
        [0, 63, 63],    // 7 青
        [31, 31, 31],   // 8 深灰
        [47, 47, 47],   // 9 中灰
        [15, 15, 15],   // 10 暗灰
        [63, 31, 0],    // 11 橙
        [31, 63, 0],    // 12 黄绿
        [0, 31, 63],    // 13 天蓝
        [47, 0, 31],    // 14 深红紫
        [31, 15, 0],    // 15 棕
      ];
      common.forEach((c, i) => {
        raw[i * 3] = c[0];
        raw[i * 3 + 1] = c[1];
        raw[i * 3 + 2] = c[2];
      });
      // 16-255 填灰阶渐变
      for (let i = 16; i < 256; i++) {
        const v = Math.round(((i - 16) / 239) * 63);
        raw[i * 3] = v;
        raw[i * 3 + 1] = v;
        raw[i * 3 + 2] = v;
      }
    } else {
      throw new Error('未知 preset: ' + preset + '（可选 blank / grayscale / rainbow / ra2 / copy）');
    }

    ensureParentDir(outPath);
    writeFileSync(outPath, raw);
    sendJson(ctx.res, 200, {
      ok: true,
      outPath,
      preset,
      size: 768,
      hint: '索引 0 是否为透明由 SHP 帧头决定；要改具体颜色用调色板面板的单色编辑。',
    });
  },
  'POST /api/pal/save': (ctx) => {
    const p = String(ctx.json?.path ?? '');
    if (!p) throw new Error('缺少 path');
    const colors: Array<{ r: number; g: number; b: number }> = ctx.json?.colors;
    if (!Array.isArray(colors) || colors.length !== 256) throw new Error('colors 必须是 256 项');
    const maxV = Math.max(...colors.flatMap((c) => [c.r, c.g, c.b]));
    const conv = (v: number) => (maxV > 63 ? (v >> 2) & 0x3f : v & 0x3f);
    const raw = new Uint8Array(768);
    const rgb6: Array<[number, number, number]> = [];
    for (let i = 0; i < 256; i++) {
      const r = conv(colors[i].r);
      const g = conv(colors[i].g);
      const b = conv(colors[i].b);
      raw[i * 3] = r;
      raw[i * 3 + 1] = g;
      raw[i * 3 + 2] = b;
      rgb6.push([r, g, b]);
    }
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, raw);
    sendJson(ctx.res, 200, { ok: true, path: p });
  },
  'POST /api/shp/export-png': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const outDir = String(ctx.json?.outDir ?? join(PROJECT_ROOT, 'out', 'shp', 'export'));
    const shp = decodeShp(readFileSync(p));
    const palPath = ctx.json?.palette ?? defaultPalettePath(ctx.config);
    const lut = paletteToRgba(parsePalFile(palPath));
    mkdirSync(outDir, { recursive: true });
    const files: string[] = [];
    shp.frames.forEach((f, i) => {
      const rgba = frameToRgba(f, lut);
      const png = encodePngRgba(f.header.width, f.header.height, rgba);
      const out = join(outDir, `${basename(p, extname(p))}_${String(i).padStart(3, '0')}.png`);
      writeFileSync(out, png);
      files.push(out);
    });
    sendJson(ctx.res, 200, { ok: true, files });
  },

  // ---- PAL ----
  'POST /api/pal/info': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const pal = parsePalFile(p);
    sendJson(ctx.res, 200, { path: p, colors: pal.rgb6.map(([r, g, b]) => ({ r, g, b })) });
  },
  'GET /api/pal/builtin': (ctx) => {
    const palettes: Array<{ name: string; path: string; source: string }> = [];
    const seen = new Set<string>();

    const add = (f: string, source: string) => {
      if (!f.toLowerCase().endsWith('.pal')) return;
      const key = f.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      palettes.push({ name: basename(f), path: f, source });
    };

    // 1) 用户配置的调色板目录
    for (const dir of ctx.config.paletteDirs || []) {
      if (!dir || !existsSync(dir)) continue;
      walkFiles(dir, (f) => add(f, 'paletteDirs'), 2);
    }

    // 2) 工具自己的产出目录（out/pal）——用户在这个软件里新建/保存的调色板都在这
    const ownPalDir = join(PROJECT_ROOT, 'out', 'pal');
    if (existsSync(ownPalDir)) {
      walkFiles(ownPalDir, (f) => add(f, 'out'), 2);
    }

    // 3) 游戏目录（红警2 / Mental Omega 根目录下通常有一堆 .pal）
    const gameDir = ctx.config.gameDir;
    if (gameDir && existsSync(gameDir)) {
      walkFiles(gameDir, (f) => add(f, 'gameDir'), 1);
    }

    // 4) 工具自带的样本调色板（test/fixtures/unittem.pal 等）
    const fixtureDir = join(PROJECT_ROOT, 'test', 'fixtures');
    if (existsSync(fixtureDir)) {
      walkFiles(fixtureDir, (f) => add(f, 'builtin'), 0);
    }

    sendJson(ctx.res, 200, { palettes });
  },

  // ---- 调色板工具（Palette Studio 能力整合）----

  /**
   * 自动识别色盘里的「动画色带」：找三通道差分不变号的连续单调段。
   * 用途：拿到一张现成 .pal 时，先看哪段像循环色带，再填进动画参数。
   */
  'POST /api/pal/analyze': (ctx) => {
    const colors = paletteFromJson(ctx.json);
    const ranges = detectGradientRanges(colors, {
      minLength: optNum(ctx.json?.minLength),
      minDelta: optNum(ctx.json?.minDelta),
      minDensity: optNum(ctx.json?.minDensity),
    });
    const distinct = new Set(colors.map((c) => c.join(','))).size;
    sendJson(ctx.res, 200, {
      ok: true,
      ranges,
      stats: {
        distinctColors: distinct,
        rangeCount: ranges.length,
        longest: ranges[0] ?? null,
      },
      hint: '命中区间可直接填进「动画」参数（起始索引 = start，长度 = length）。',
    });
  },

  /**
   * 批量调色：亮度 / 对比度 / 饱和度 / 色相 / 伽马，可限定索引区间。
   * 只返回结果，不落盘；前端确认后再走 /api/pal/save。
   */
  'POST /api/pal/batch': (ctx) => {
    const colors = paletteFromJson(ctx.json);
    const res = adjustPalette(colors, readAdjustOptions(ctx.json));
    sendJson(ctx.res, 200, {
      ok: true,
      colors: res.colors.map(([r, g, b]) => ({ r, g, b })),
      changed: res.changed,
      range: res.range,
      hint: '结果未落盘：确认后点「保存 PAL」，或调用 /api/pal/save。',
    });
  },

  /** 在指定索引区间生成渐变（对应 Palette Studio 的 Tools → Gradient） */
  'POST /api/pal/gradient': (ctx) => {
    const colors = paletteFromJson(ctx.json);
    const g = readGradientOptions(ctx.json);
    const res = makeGradient(colors, g);
    sendJson(ctx.res, 200, {
      ok: true,
      colors: res.colors.map(([r, g, b]) => ({ r, g, b })),
      range: res.range,
      steps: res.steps,
      hint: g.cycle
        ? '已按「允许循环」生成：首尾相接，可直接配合动画参数滚动。'
        : '已生成线性渐变：首项 = 起始色、末项 = 结束色。',
    });
  },

  /** 查找最近色（对应 Tools → Find nearest color） */
  'POST /api/pal/find': (ctx) => {
    const colors = paletteFromJson(ctx.json);
    const raw = Array.isArray(ctx.json?.target) ? ctx.json.target : [0, 0, 0];
    const target: [number, number, number] = [
      Math.max(0, Math.min(63, Math.round(Number(raw[0]) || 0))),
      Math.max(0, Math.min(63, Math.round(Number(raw[1]) || 0))),
      Math.max(0, Math.min(63, Math.round(Number(raw[2]) || 0))),
    ];
    const pool = Array.isArray(ctx.json?.indices)
      ? (ctx.json.indices as unknown[]).map((v) => Number(v)).filter((v) => Number.isInteger(v))
      : undefined;
    const near = nearestColor(colors, target, pool);
    sendJson(ctx.res, 200, {
      ok: true,
      index: near.index,
      color: { r: near.color[0], g: near.color[1], b: near.color[2] },
      distance: near.distance,
      target: { r: target[0], g: target[1], b: target[2] },
    });
  },

  /** 合并颜色（对应 Tools → Merge colors）：中位切分压到 target 种颜色 */
  'POST /api/pal/merge': (ctx) => {
    const colors = paletteFromJson(ctx.json);
    const target = optNum(ctx.json?.target) ?? 32;
    const res = mergePalette(colors, target);
    sendJson(ctx.res, 200, {
      ok: true,
      colors: res.colors.map(([r, g, b]) => ({ r, g, b })),
      mapping: res.mapping,
      palette: res.palette,
      mergedCount: res.mergedCount,
      hint: 'mapping 是「原索引 → 合并后索引」；已画好的 SHP 可用它一起重映射像素。',
    });
  },

  /** 比较两张调色板（返回差异项、差异区间与最大色差） */
  'POST /api/pal/diff': (ctx) => {
    const a = paletteFromJson({ path: ctx.json?.pathA, colors: ctx.json?.colorsA });
    const b = paletteFromJson({ path: ctx.json?.pathB, colors: ctx.json?.colorsB });
    const diff = comparePalettes(a, b);
    sendJson(ctx.res, 200, { ok: true, ...diff });
  },

  /**
   * 动画帧计划：每条动画的帧数与逐帧 offset 表。
   * 前端预览直接用这张表旋转颜色，保证与导出/测试用的是同一套语义。
   */
  'POST /api/pal/anim/plan': (ctx) => {
    const anims = readAnimations(ctx.json?.animations);
    const plan = anims.map((a) => {
      const frames = frameCount(a);
      return {
        name: a.name,
        frames,
        offsets: Array.from({ length: frames }, (_, k) => animationOffset(a, k)),
        meta: animationMeta(a),
      };
    });
    sendJson(ctx.res, 200, { ok: true, plan, animations: anims.map(animationMeta) });
  },

  /**
   * 导出调色板动画配置：art.ini 段 + （可选）JSON 存档。
   *
   * 只写引擎真正认的键（Palette / AnimPalette / Rate / 额外键）；
   * start / length / speed / direction 以 `; @palette-animation` 注释写在段内。
   * 原版 RA2/YR 没有调色板循环 INI 参数，详见 docs/PALETTE-STUDIO.md。
   */
  /**
   * 调色板动画 → SHP 多帧（"烘"进索引）。
   *
   * 原理：原版引擎没有调色板循环，要真正"流动"只能把旋转后的索引烘成多帧。
   * 做法：对输入 SHP 的每一帧，按动画色带把区间内的索引平移 N 次，得到 N 帧。
   *   p' = start + ((p - start + offset) % length)
   * 输出帧序：原帧 0 的 N 个旋转步 → 原帧 1 的 N 个旋转步 → …
   */
  'POST /api/pal/anim/to-shp': (ctx) => {
    const srcPath = mustPath(ctx.json?.path);
    const shp = parseShpFile(srcPath);
    const anims = readAnimations(ctx.json?.animations);
    if (!anims.length) throw new Error('需要 animations 数组');
    const first = anims[0];
    const steps = Math.max(1, Math.min(256, Number(ctx.json?.steps ?? frameCount(first)) | 0));
    const palettePath = ctx.json?.palettePath ?? defaultPalettePath(ctx.config);
    const palette = applyHouseColor(
    paletteToRgba(palettePath ? parsePalFile(resolveInputPath(palettePath, true)) : defaultPalette(ctx.config)),
    ctx.json?.houseColor,
    ctx.json?.customRgb
  );

    const frames: ShpFrame[] = [];
    for (const srcFrame of shp.frames) {
      const w = srcFrame.header.width;
      const h = srcFrame.header.height;
      for (let step = 0; step < steps; step++) {
        const pixels = new Uint8Array(srcFrame.pixels.length);
        for (let i = 0; i < srcFrame.pixels.length; i++) {
          let p = srcFrame.pixels[i];
          for (const a of anims) {
            if (!a.enabled) continue;
            const { start, length } = a;
            if (p < start || p >= start + length) continue;
            const off = animationOffset(a, step);
            const rel = ((p - start + off) % length + length) % length;
            p = start + rel;
          }
          pixels[i] = p;
        }
        frames.push({
          header: { ...srcFrame.header, x: srcFrame.header.x, y: srcFrame.header.y, width: w, height: h },
          pixels,
        });
      }
    }

    const outPath = ctx.json?.outPath
      ? normalizeOutputPath(ctx.json.outPath, '.shp')
      : join(PROJECT_ROOT, 'out', 'anim', `${basename(srcPath, extname(srcPath))}-anim.shp`);
    ensureParentDir(outPath);
    saveShpFile(outPath, { flag: shp.flag ?? 0, width: shp.width, height: shp.height, frames });

    // 顺便导出每帧调色板给用户核对（第 0 帧原始、第 1 帧旋转后）
    const palOut = outPath.replace(/\.shp$/i, '') + '-pal';
    mkdirSync(palOut, { recursive: true });
    for (let step = 0; step < Math.min(steps, 8); step++) {
      const rgb6 = applyAnimationFrames(
        parsePalFile(palettePath ? resolveInputPath(palettePath, true) : resolveInputPath('test/fixtures/unittem.pal', true)).rgb6,
        anims as never,
        step
      );
      const raw = new Uint8Array(768);
      for (let i = 0; i < 256; i++) {
        raw[i * 3] = rgb6[i][0];
        raw[i * 3 + 1] = rgb6[i][1];
        raw[i * 3 + 2] = rgb6[i][2];
      }
      writeFileSync(join(palOut, `frame${step}.pal`), raw);
    }

    sendJson(ctx.res, 200, {
      ok: true,
      outPath,
      size: statSync(outPath).size,
      sourceFrames: shp.frames.length,
      steps,
      totalFrames: frames.length,
      width: shp.width,
      height: shp.height,
      palettePreviewDir: palOut,
      hint: '输出帧序：原帧 0 的 N 个旋转步 → 原帧 1 的 N 个旋转步。art.ini 里 Rate 填动画速度（毫秒/帧）。',
    });
  },
  'POST /api/pal/anim/export': (ctx) => {
    const anims = readAnimations(ctx.json?.animations);
    const section = String(ctx.json?.section ?? '').trim();
    if (!section) throw new Error('缺少 section（art.ini 段名，例如 MYANIM）');
    if (!/^[A-Za-z0-9_\-]+$/.test(section)) {
      throw new Error('section 只能包含字母、数字、下划线、连字符');
    }
    const extra: Record<string, string> = {};
    if (ctx.json?.extra && typeof ctx.json.extra === 'object') {
      for (const [k, v] of Object.entries(ctx.json.extra as Record<string, unknown>)) {
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          extra[k] = String(v);
        }
      }
    }
    const sourcePalette = ctx.json?.sourcePalette ? basename(String(ctx.json.sourcePalette)) : undefined;
    const text = buildArtIni({
      section,
      paletteFile: String(ctx.json?.paletteFile ?? '').trim() || undefined,
      animPalette: ctx.json?.animPalette === true,
      rate: optNum(ctx.json?.rate) ?? 0,
      extra,
      animations: anims,
      sourcePalette,
    });
    const outPath = ctx.json?.outPath
      ? normalizeOutputPath(ctx.json.outPath, '.ini')
      : join(PROJECT_ROOT, 'out', 'anim', `${section.toLowerCase()}-pal-anim.ini`);
    ensureParentDir(outPath);
    writeFileSync(outPath, text, 'utf8');

    let jsonPath: string | undefined;
    if (ctx.json?.outJson) {
      jsonPath = normalizeOutputPath(ctx.json.outJson, '.json');
      ensureParentDir(jsonPath);
      writeFileSync(jsonPath, serializeAnimationConfig(anims, sourcePalette), 'utf8');
    }
    sendJson(ctx.res, 200, {
      ok: true,
      section,
      text,
      path: outPath,
      jsonPath,
      animations: anims.map(animationMeta),
      hint: '把这段追加到 art(md).ini。原版引擎不执行调色板循环；要真「流动」请导出多帧 SHP。',
    });
  },

  // ---- VXL / HVA ----
  'POST /api/vxl/info': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const vxl = parseVxlFile(p);
    sendJson(ctx.res, 200, {
      variant: vxl.tailerVariant,
      startPaletteRemap: vxl.startPaletteRemap,
      endPaletteRemap: vxl.endPaletteRemap,
      sections: vxl.sections.map((s) => ({
        name: s.header.name,
        x: s.tailer.xSize,
        y: s.tailer.ySize,
        z: s.tailer.zSize,
        voxels: voxelCount(s.grid),
        minBounds: s.tailer.minBounds,
        maxBounds: s.tailer.maxBounds,
      })),
    });
  },
  'POST /api/vxl/render': (ctx) => {
    const p = mustPath(ctx.json?.path);
    let vxl = parseVxlFile(p);
    // onlySection：只渲染指定段（3D 预览里"隔离某段"用）。
    // 做法是清空其他段的体素（保留段结构，避免 HVA 按 section 名匹配时错位）。
    if (ctx.json?.onlySection !== undefined && ctx.json.onlySection !== null) {
      const idx = Number(ctx.json.onlySection) | 0;
      if (idx >= 0 && idx < vxl.sections.length) {
        vxl = {
          ...vxl,
          sections: vxl.sections.map((sec, i) =>
            i === idx ? sec : { ...sec, grid: { ...sec.grid, used: new Uint8Array(sec.grid.used.length) } }
          ),
        };
      }
    }
    const hva = ctx.json?.hvaPath ? parseHvaFile(mustPath(ctx.json.hvaPath)) : null;
    const palettePath = ctx.json?.palettePath ?? defaultPalettePath(ctx.config);
    const palette = applyHouseColor(
    paletteToRgba(palettePath ? parsePalFile(resolveInputPath(palettePath, true)) : defaultPalette(ctx.config)),
    ctx.json?.houseColor,
    ctx.json?.customRgb
  );
    const img = renderVxl(vxl, hva, {
      direction: Number(ctx.json?.direction ?? 0),
      palette,
      hvaFrame: ctx.json?.hvaFrame !== undefined ? Number(ctx.json.hvaFrame) : 0,
      scale: ctx.json?.scale !== undefined ? Number(ctx.json.scale) : 1,
      pitch: ctx.json?.pitch !== undefined ? Number(ctx.json.pitch) : undefined,
      shade: ctx.json?.shade !== false,
    });
    const png = encodePng({ width: img.width, height: img.height, rgba: img.rgba });
    ctx.res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length });
    ctx.res.end(Buffer.from(png));
  },
  'POST /api/vxl/render-8': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const vxl = parseVxlFile(p);
    const hva = ctx.json?.hvaPath ? parseHvaFile(mustPath(ctx.json.hvaPath)) : null;
    const palettePath = ctx.json?.palettePath ?? defaultPalettePath(ctx.config);
    const palette = applyHouseColor(
    paletteToRgba(palettePath ? parsePalFile(resolveInputPath(palettePath, true)) : defaultPalette(ctx.config)),
    ctx.json?.houseColor,
    ctx.json?.customRgb
  );
    const images = renderVxlDirections(vxl, {
      hva,
      palette,
      hvaFrame: ctx.json?.hvaFrame !== undefined ? Number(ctx.json.hvaFrame) : 0,
      scale: ctx.json?.scale !== undefined ? Number(ctx.json.scale) : 1,
      shade: ctx.json?.shade !== false,
    });
    const frames = images.map((img, i) => ({
      direction: i,
      name: DIRECTION_NAMES[i] ?? String(i),
      width: img.width,
      height: img.height,
      png: Buffer.from(encodePng({ width: img.width, height: img.height, rgba: img.rgba })).toString('base64'),
    }));
    sendJson(ctx.res, 200, { frames });
  },
  /** 别名：/api/vxl/render-8dirs 等价于 /api/vxl/render-8 */
  'POST /api/vxl/render-8dirs': (ctx) => api['POST /api/vxl/render-8'](ctx),
  'POST /api/vxl/to-shp': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const vxl = parseVxlFile(p);
    const hva = ctx.json?.hvaPath ? parseHvaFile(mustPath(ctx.json.hvaPath)) : null;
    const palettePath = ctx.json?.palettePath ?? defaultPalettePath(ctx.config);
    const palette = applyHouseColor(
    paletteToRgba(palettePath ? parsePalFile(resolveInputPath(palettePath, true)) : defaultPalette(ctx.config)),
    ctx.json?.houseColor,
    ctx.json?.customRgb
  );
    const outPath = ctx.json?.outPath
      ? normalizeOutputPath(ctx.json.outPath, '.shp')
      : join(PROJECT_ROOT, 'out', 'shp', `${basename(p, extname(p))}.shp`);
    const shp = renderVxlToShp(vxl, hva, palette, {
      hvaFrame: ctx.json?.hvaFrame !== undefined ? Number(ctx.json.hvaFrame) : 0,
      scale: ctx.json?.scale !== undefined ? Number(ctx.json.scale) : 1,
    });
    ensureParentDir(outPath);
    saveShpFile(outPath, shp);
    sendJson(ctx.res, 200, {
      ok: true,
      outPath,
      absolutePath: outPath,
      frameCount: shp.frames.length,
      width: shp.width,
      height: shp.height,
      hint: 'SHP 可直接作为游戏素材使用。HVA 是本模型内部动画数据，渲染时已烘进 8 帧，无需随 SHP 输出。',
    });
  },
  /**
   * 渲染整段动画：VXL + HVA 的每一帧 × 8 方向 → 一个 SHP。
   * 帧顺序为「方向优先」（方向 0 的全部帧 → 方向 1 的全部帧 …），对应 art.ini 的 Facings=8 动画。
   */
  'POST /api/vxl/render-anim': (ctx) => {
    const p = mustPath(ctx.json?.path);
    if (!ctx.json?.hvaPath) throw new Error('需要 hvaPath（动画数据）');
    const vxl = parseVxlFile(p);
    const hva = parseHvaFile(mustPath(ctx.json.hvaPath));
    const palettePath = ctx.json?.palettePath ?? defaultPalettePath(ctx.config);
    const palette = applyHouseColor(
    paletteToRgba(palettePath ? parsePalFile(resolveInputPath(palettePath, true)) : defaultPalette(ctx.config)),
    ctx.json?.houseColor,
    ctx.json?.customRgb
  );
    const outPath = ctx.json?.outPath
      ? normalizeOutputPath(ctx.json.outPath, '.shp')
      : join(PROJECT_ROOT, 'out', 'anim', `${basename(p, extname(p))}-anim.shp`);
    const result = renderVxlAnimationToShp(vxl, hva, palette, {
      scale: ctx.json?.scale !== undefined ? Number(ctx.json.scale) : 1,
      frameCount: ctx.json?.frameCount !== undefined ? Number(ctx.json.frameCount) : undefined,
    });
    ensureParentDir(outPath);
    saveShpFile(outPath, result.shp);
    sendJson(ctx.res, 200, {
      ok: true,
      outPath,
      frameCount: result.frameCount,
      directionCount: result.directionCount,
      totalFrames: result.totalFrames,
      width: result.shp.width,
      height: result.shp.height,
      hint: '帧顺序：方向优先（方向0的全部帧 → 方向1…）。art.ini 里按 Facings=8 的动画单位配置。',
    });
  },
  /**
   * 在系统文件管理器中打开路径所在目录。
   * 注意：Windows 下 explorer 的 `/select,<path>` 在路径含空格时会被错误解析
   * （表现为打开「文档」目录），所以统一改为打开目录本身，并用绝对路径 + 存在性校验。
   */
  'POST /api/fs/reveal': (ctx) => {
    const raw = String(ctx.json?.path ?? '').trim();
    if (!raw) throw new Error('缺少路径');
    const abs = isAbsolute(raw) ? raw : join(PROJECT_ROOT, raw);
    const dir = existsSync(abs) && statSync(abs).isDirectory() ? abs : dirname(abs);
    if (!dir || !existsSync(dir)) {
      throw new Error(`目录不存在：${dir || abs}（请先导出文件，或检查输出路径）`);
    }
    if (process.platform === 'win32') {
      // 用 `start` 让资源管理器前台打开目录。
      // 直接 spawn explorer.exe 在 Win11 上可能只把目录加为后台标签页；spawn + detached 也不可靠，
      // 实测 `cmd /c start "目录"` 才稳定弹出资源管理器窗口。
      // open=false 时只解析目录不打开（桌面版由 Electron shell.openPath 打开，最可靠）。
      if (ctx.json?.open !== false) {
        spawn('cmd.exe', ['/c', 'start', '', dir], { stdio: 'ignore', windowsHide: true }).unref();
      }
    } else if (process.platform === 'darwin') {
      if (ctx.json?.open !== false) spawn('open', [dir], { detached: true, stdio: 'ignore' }).unref();
    } else {
      if (ctx.json?.open !== false) spawn('xdg-open', [dir], { detached: true, stdio: 'ignore' }).unref();
    }
    sendJson(ctx.res, 200, { ok: true, dir });
  },
  /**
   * 从 SHP 生成配套的 AlphaImage（灰度透明度蒙版）。
   * 实测 FVORTEX 的 AlphaImage 语义：像素值 = alpha（0 透明，127 半透明上限，可为 255）。
   * 默认逐帧生成；singleFrame=true 时合并成 1 帧（与 FVRTXA1 的整段共用蒙版一致）。
   */
  /**
   * 把 SHP 按 8 方向拆开（每方向一帧 PNG / 或多帧序列）。
   * 帧布局约定为「方向优先」：方向 d 的第 k 帧 = frames[d * perDir + k]。
   * 用于验证 SHP 是否真的是 8 方向素材（比如 8 方向合成器的产物）。
   */
  'POST /api/shp/split-8dir': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const shp = parseShpFile(p);
    const perDirRaw = Number(ctx.json?.perDirection);
    const perDir = perDirRaw > 0 ? perDirRaw : Math.max(1, Math.floor(shp.frames.length / 8));
    if (perDir * 8 !== shp.frames.length) {
      throw new Error(`帧数 ${shp.frames.length} 不是 8 的整数倍（每方向 ${perDir} 帧）`);
    }
    const palettePath = ctx.json?.palettePath ?? defaultPalettePath(ctx.config);
    const palette = applyHouseColor(
    paletteToRgba(palettePath ? parsePalFile(resolveInputPath(palettePath, true)) : defaultPalette(ctx.config)),
    ctx.json?.houseColor,
    ctx.json?.customRgb
  );
    const DIR_NAMES = ['S', 'SW', 'W', 'NW', 'N', 'NE', 'E', 'SE'];
    const outDir = ctx.json?.outDir
      ? normalizeOutputPath(ctx.json.outDir, '')
      : join(PROJECT_ROOT, 'out', 'shp', 'split', basename(p, extname(p)));
    mkdirSync(outDir, { recursive: true });
    const produced: Array<{ dir: string; frames: number; files: string[] }> = [];
    for (let d = 0; d < 8; d++) {
      const files: string[] = [];
      for (let k = 0; k < perDir; k++) {
        const idx = d * perDir + k;
        const fr = shp.frames[idx];
        const rgba = frameToRgba(fr, palette);
        const name = `dir${d}-${DIR_NAMES[d]}-f${String(k).padStart(2, '0')}.png`;
        const target = join(outDir, name);
        writeFileSync(target, encodePng({ width: fr.header.width, height: fr.header.height, rgba }));
        files.push(name);
      }
      produced.push({ dir: DIR_NAMES[d], frames: perDir, files });
    }
    sendJson(ctx.res, 200, {
      ok: true,
      sourcePath: p,
      outDir,
      width: shp.width,
      height: shp.height,
      totalFrames: shp.frames.length,
      perDirection: perDir,
      directions: produced,
      hint: '帧布局按「方向优先」解释（方向 0 的全部帧 → 方向 1 …）。如果你的 SHP 是「帧优先」（每帧含 8 方向），这个拆分会错位。',
    });
  },
  'POST /api/shp/make-alpha': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const shp = parseShpFile(p);
    // 默认二进制蒙版（0=完全透明 / maxAlpha=完全不透明），不做半透明渐变。
    // 原因：半透明中间值在游戏里是逐像素调制，容易在边缘产生"噪点感"；
    // 需要柔和边缘时再显式传 binary:false + feather:true。
    const binary = ctx.json?.binary !== false;
    // 关键：AlphaImage 的像素值会被游戏按「主素材调色板」解释亮度/颜色。
    // unittem.pal 里 255=品红、127=近黑，都会画成错色噪点；真正的「白」是索引 32（rgb 252,252,252）。
    // 所以二进制蒙版默认用 32 作为「不透明」，而不是 255。
    const SOLID_INDEX = 32;
    const maxAlpha = Math.max(1, Math.min(255, Number(ctx.json?.maxAlpha ?? SOLID_INDEX) | 0));
    const feather = ctx.json?.feather === true;
    const radius = Math.max(1, Math.min(6, Number(ctx.json?.featherRadius ?? 2) | 0));
    const singleFrame = ctx.json?.singleFrame !== false;
    const w = shp.width;
    const h = shp.height;

    const featherAlpha = (src: Uint8Array): Uint8Array => {
      const dst = new Uint8Array(src.length);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const o = y * w + x;
          if (src[o] === 0) continue;
          let transparent = 0;
          let total = 0;
          for (let dy = -radius; dy <= radius; dy++) {
            for (let dx = -radius; dx <= radius; dx++) {
              const nx = x + dx;
              const ny = y + dy;
              if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
              total++;
              if (src[ny * w + nx] === 0) transparent++;
            }
          }
          const ratio = total ? transparent / total : 0;
          dst[o] = Math.max(1, Math.round(src[o] * (1 - ratio * 0.85)));
        }
      }
      return dst;
    };

    const makeFrame = (pixels: Uint8Array): ShpFrame => ({
      header: { x: 0, y: 0, width: w, height: h, compression: 3, transparent: 0, zero: 0, dataOffset: 0 },
      pixels,
    });

    // ===== 光照贴图（AlphaImage 的正确语义）=====
    // 127 = 中性（不改变地图亮度）；<127 变暗；>127 变亮。
    // 做法：素材轮廓内 = 127（中性），轮廓边缘外扩 ring 像素 = NEUTRAL + boost（发光）。
    // 注意：AlphaImage 只绘制一帧，且不跟随单位（停在创建位置）——适合建筑护盾/光圈。
    const NEUTRAL = 127;
    const boost = Math.max(1, Math.min(120, Number(ctx.json?.boost ?? 40) | 0));
    const ring = Math.max(1, Math.min(12, Number(ctx.json?.ring ?? 3) | 0));
    const frames: ShpFrame[] = [];
    const merged = new Uint8Array(w * h);
    for (const f of shp.frames) {
      for (let i = 0; i < f.pixels.length && i < merged.length; i++) {
        if (f.pixels[i] !== 0) merged[i] = 1; // 先用 1 标记"素材内容"
      }
    }
    const light = new Uint8Array(w * h).fill(NEUTRAL);
    // 在内容外围扩一圈发光带
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = y * w + x;
        if (merged[o]) continue;
        // 检查 ring 范围内是否有内容
        let near = false;
        for (let dy = -ring; dy <= ring && !near; dy++) {
          for (let dx = -ring; dx <= ring; dx++) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
            if (merged[ny * w + nx]) { near = true; break; }
          }
        }
        if (near) light[o] = NEUTRAL + boost; // 变亮
      }
    }
    frames.push(makeFrame(light));

    const outPath = ctx.json?.outPath
      ? normalizeOutputPath(ctx.json.outPath, '.shp')
      : join(PROJECT_ROOT, 'out', 'shp', `${basename(p, extname(p))}-alpha.shp`);
    ensureParentDir(outPath);
    // 原版 FVRTXA1 用 compression=1（未压缩）：AlphaImage 的压缩方式可能与主素材不同，
    // 用 RLE 会让游戏崩溃（实测），所以默认未压缩。
    const alphaCompression = Number(ctx.json?.compression ?? 1);
    saveShpFile(
      outPath,
      { flag: 0, width: w, height: h, frames },
      { compression: (alphaCompression === 0 ? 0 : 1) as 0 | 1 }
    );
    sendJson(ctx.res, 200, {
      ok: true,
      outPath,
      width: w,
      height: h,
      frameCount: frames.length,
      neutral: 127,
      boost,
      ring,
      hint: 'AlphaImage 是光照贴图（不是透明度）：127=中性、<127 变暗、>127 变亮。只绘制第一帧、不跟随单位，适合建筑护盾/光圈这类静止光效。半透明请直接用 art.ini 的 Translucency=。',
    });
  },
  /**
   * 把 SHP 的每一帧裁剪到内容包围盒（透明边去掉），画布尺寸不变。
   * 原版 RA2/TS 的 SHP 都是这么存的（实测 FVORTEX 的帧只有 20×22，靠帧头 x/y 定位）。
   * 好处：① 文件大幅变小 ② 每行像素数变少，RLE 行长更短，兼容性更好。
   */
  /**
   * 扩大画布（原内容按锚点贴到新画布里）
   *
   * 参数：
   *   path     原 SHP
   *   width    新画布宽
   *   height   新画布高
   *   anchor   center（默认）| topLeft | bottomCenter | {x,y} 指定偏移
   *   outPath  输出路径（留空则覆盖原文件）
   *
   * 帧头 x/y 会同步调整：保持图形在「单位坐标系」中的位置不变
   * （x 是相对单位中心的偏移，画布变大后中心位置变了，所以 em 要跟着改）
   */
  'POST /api/shp/expand': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const shp = parseShpFile(p);
    const newW = Math.round(Number(ctx.json?.width ?? 0));
    const newH = Math.round(Number(ctx.json?.height ?? 0));
    if (!(newW > 0 && newH > 0)) throw new Error('width / height 必须是正整数');
    if (newW > 4096 || newH > 4096) throw new Error('画布尺寸过大（上限 4096×4096）');

    const rawAnchor = ctx.json?.anchor ?? 'center';
    function offsetFor(fw: number, fh: number): { dx: number; dy: number } {
      if (rawAnchor && typeof rawAnchor === 'object') {
        return { dx: Math.round(Number(rawAnchor.x) || 0), dy: Math.round(Number(rawAnchor.y) || 0) };
      }
      switch (String(rawAnchor)) {
        case 'topLeft': return { dx: 0, dy: 0 };
        case 'topCenter': return { dx: Math.floor((newW - fw) / 2), dy: 0 };
        case 'bottomCenter': return { dx: Math.floor((newW - fw) / 2), dy: newH - fh };
        case 'center':
        default: return { dx: Math.floor((newW - fw) / 2), dy: Math.floor((newH - fh) / 2) };
      }
    }

    const frames = shp.frames.map((f) => {
      const fw = f.header.width;
      const fh = f.header.height;
      const { dx, dy } = offsetFor(fw, fh);
      // 新画布默认全透明（索引 0）
      const pixels = new Uint8Array(newW * newH);
      for (let y = 0; y < fh; y++) {
        const ty = dy + y;
        if (ty < 0 || ty >= newH) continue;
        for (let x = 0; x < fw; x++) {
          const tx = dx + x;
          if (tx < 0 || tx >= newW) continue;
          pixels[ty * newW + tx] = f.pixels[y * fw + x];
        }
      }
      // 帧头 x/y 调整：世界坐标 = x + fw/2，扩画布后要满足 x' + newW/2 = x + fw/2
      const newX = Math.round(f.header.x + fw / 2 - newW / 2);
      const newY = Math.round(f.header.y + fh / 2 - newH / 2);
      return {
        header: { ...f.header, x: newX, y: newY, width: newW, height: newH },
        pixels,
      };
    });

    const out = { ...shp, width: newW, height: newH, frames };
    // 默认不覆盖原文件：不传 outPath 时自动生成 xxx-expanded.shp
    let outPath: string;
    if (ctx.json?.outPath) {
      outPath = normalizeOutputPath(String(ctx.json.outPath), '.shp');
    } else if (ctx.json?.overwrite === true) {
      outPath = p;
    } else {
      outPath = normalizeOutputPath(p.replace(/\.shp$/i, '') + '-expanded.shp', '.shp');
    }
    ensureParentDir(outPath);
    writeFileSync(outPath, encodeShp(out));
    sendJson(ctx.res, 200, {
      ok: true,
      outPath,
      from: { width: shp.width, height: shp.height },
      to: { width: newW, height: newH },
      frameCount: frames.length,
      anchor: typeof rawAnchor === 'object' ? 'custom' : String(rawAnchor),
    });
  },
  'POST /api/shp/crop': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const shp = parseShpFile(p);
    const W = shp.width;
    const H = shp.height;
    const frames: ShpFrame[] = shp.frames.map((f) => {
      const fw = f.header.width;
      const fh = f.header.height;
      let minX = fw;
      let minY = fh;
      let maxX = -1;
      let maxY = -1;
      for (let y = 0; y < fh; y++) {
        for (let x = 0; x < fw; x++) {
          if (f.pixels[y * fw + x] === 0) continue;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
      // 整帧全透明：保留 1×1 的空帧（游戏会跳过）
      if (maxX < 0) {
        return {
          header: { x: 0, y: 0, width: 1, height: 1, compression: 3, transparent: 0, zero: 0, dataOffset: 0 },
          pixels: new Uint8Array(1),
        };
      }
      const cw = maxX - minX + 1;
      const ch = maxY - minY + 1;
      const pixels = new Uint8Array(cw * ch);
      for (let y = 0; y < ch; y++) {
        for (let x = 0; x < cw; x++) {
          pixels[y * cw + x] = f.pixels[(minY + y) * fw + (minX + x)];
        }
      }
      return {
        header: { ...f.header, x: f.header.x + minX, y: f.header.y + minY, width: cw, height: ch },
        pixels,
      };
    });

    const outPath = ctx.json?.outPath
      ? normalizeOutputPath(ctx.json.outPath, '.shp')
      : join(PROJECT_ROOT, 'out', 'shp', `${basename(p, extname(p))}-crop.shp`);
    ensureParentDir(outPath);
    const compression = Number(ctx.json?.compression ?? 3);
    saveShpFile(outPath, { flag: shp.flag ?? 0, width: W, height: H, frames }, { compression: compression as 0 | 1 | 2 | 3 });
    const sizes = frames.map((f) => Math.max(f.header.width, f.header.height));
    sendJson(ctx.res, 200, {
      ok: true,
      outPath,
      size: statSync(outPath).size,
      width: W,
      height: H,
      frameCount: frames.length,
      compression,
      maxFrameEdge: Math.max(...sizes),
      hint: '裁剪后帧变小、文件变小，与游戏原版 SHP 的存储方式一致；art.ini 里的引用方式不变。',
    });
  },
  /**
   * 把 8 个方向的图片合成一个游戏可用的 SHP（帧顺序：方向优先）。
   *
   * 输入两种方式：
   *   dir       —— 扫描目录里的图片，按文件名中的方向词分组（s/sw/w/nw/n/ne/e/se，需用 _ . - 分隔）
   *   dirs      —— 直接给 8 个方向的图片路径数组（每方向可多帧 = 每方向动画）
   *
   * 输出：一个 SHP，画布按最大图统一，帧自动裁剪到内容包围盒（与游戏原版存储方式一致）。
   */
  /**
   * 生成等距地块图集（16 种自动连接变体，4×4 排列）。
   * 输出 PNG，可直接当"地块素材图"，或作为 AI 生成地块时的几何模板。
   */
  /**
   * 把地图布局渲染成整张等距地图 PNG。
   * cells[row][col] = 地形类型（grass/water/sand/rock/null），自动连接四邻同类地形。
   */
  /**
   * 编辑 VPL：改调色板颜色（可选改某个 sector 的重映射），另存或覆盖。
   * palette: 768 个 0-255 的 RGB 三元组展开（与 PAL 一致）
   * remaps: [{ sector, colorIndex, paletteIndex }]（可选）
   */
  /**
   * 批量处理：扫描目录里的素材，逐个导出（SHP → PNG 序列 / VXL → 8 方向 PNG）。
   * kind 支持 shp-export / vxl-render8。
   */
  'POST /api/batch/export': (ctx) => {
    const dirPath = mustPath(ctx.json?.dir);
    const kind = String(ctx.json?.kind ?? 'shp-export');
    const outDir = ctx.json?.outDir
      ? resolveInputPath(ctx.json.outDir, false)
      : join(PROJECT_ROOT, 'out', 'batch');
    mkdirSync(outDir, { recursive: true });
    const entries = readdirSync(dirPath, { withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => d.name);
    const results: Array<{ file: string; ok: boolean; out?: string; error?: string }> = [];
    if (kind === 'shp-export') {
      const palettePath = ctx.json?.palettePath ?? defaultPalettePath(ctx.config);
      const palette = applyHouseColor(
    paletteToRgba(palettePath ? parsePalFile(resolveInputPath(palettePath, true)) : defaultPalette(ctx.config)),
    ctx.json?.houseColor,
    ctx.json?.customRgb
  );
      for (const name of entries) {
        if (!/\.shp$/i.test(name)) continue;
        try {
          const shp = parseShpFile(join(dirPath, name));
          const stem = basename(name, extname(name));
          const target = join(outDir, stem);
          mkdirSync(target, { recursive: true });
          for (let i = 0; i < shp.frames.length; i++) {
            const fr = shp.frames[i];
            const rgba = frameToRgba(fr, palette);
            writeFileSync(join(target, `f${String(i).padStart(3, '0')}.png`), encodePng({ width: fr.header.width, height: fr.header.height, rgba }));
          }
          results.push({ file: name, ok: true, out: target });
        } catch (e) {
          results.push({ file: name, ok: false, error: e instanceof Error ? e.message : String(e) });
        }
      }
    } else if (kind === 'vxl-render8') {
      const palettePath = ctx.json?.palettePath ?? defaultPalettePath(ctx.config);
      const palette = applyHouseColor(
    paletteToRgba(palettePath ? parsePalFile(resolveInputPath(palettePath, true)) : defaultPalette(ctx.config)),
    ctx.json?.houseColor,
    ctx.json?.customRgb
  );
      for (const name of entries) {
        if (!/\.vxl$/i.test(name)) continue;
        try {
          const vxl = parseVxlFile(join(dirPath, name));
          const stem = basename(name, extname(name));
          const target = join(outDir, stem);
          mkdirSync(target, { recursive: true });
          for (let d = 0; d < 8; d++) {
            const img = renderVxl(vxl, null, { direction: d, palette, scale: 1 });
            writeFileSync(join(target, `dir${d}.png`), encodePng({ width: img.width, height: img.height, rgba: img.rgba }));
          }
          results.push({ file: name, ok: true, out: target });
        } catch (e) {
          results.push({ file: name, ok: false, error: e instanceof Error ? e.message : String(e) });
        }
      }
    } else {
      throw new Error('kind 只支持 shp-export / vxl-render8');
    }
    sendJson(ctx.res, 200, {
      ok: true,
      dir: dirPath,
      outDir,
      kind,
      total: results.length,
      succeeded: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
    });
  },
  /**
   * 【实验性】TMP 制作器：把一张图片做成 RA2 可用的地形图块（.tem/.sno/...）。
   *
   * 流程：读图 → 缩放到 60×30 → 量化到地形调色板 → 菱形采样（900 像素）→ 写出 TMP。
   * 注意：这是最小实现（1×1 图块、无额外图像、Z 数据按默认斜线），
   *      生成的文件结构已与游戏原版一致（往返逐字节验证过），但尚未在游戏内实测。
   */
  // ======================= 像素化后处理 =======================
  // 把 AI 生成的「照片感」图变成「像素画」：色阶量化 + 抗锯齿消除 + 描边 + 抖动
  'POST /api/pixel/post': (ctx) => {
    const p = mustPath(ctx.json?.imagePath);
    const img = readImageFile(p);
    const preset = String(ctx.json?.preset ?? 'medium');
    const baseOpts =
      preset === 'small' ? PRESET_SMALL_UNIT
        : preset === 'building' ? PRESET_BUILDING
          : PRESET_MEDIUM_UNIT;
    const opts: PixelizeOptions = {
      ...baseOpts,
      ...(ctx.json?.levels != null ? { levels: Number(ctx.json.levels) } : {}),
      ...(ctx.json?.outline != null ? { outline: Boolean(ctx.json.outline) } : {}),
      ...(ctx.json?.outlineWidth != null ? { outlineWidth: Number(ctx.json.outlineWidth) } : {}),
      ...(ctx.json?.dithering != null ? { dithering: Boolean(ctx.json.dithering) } : {}),
      ...(ctx.json?.ditherAmount != null ? { ditherAmount: Number(ctx.json.ditherAmount) } : {}),
      ...(ctx.json?.hardenAlpha != null ? { hardenAlpha: Boolean(ctx.json.hardenAlpha) } : {}),
    };
    // 可选：量化到指定调色板
    if (ctx.json?.palettePath) {
      const pal = parsePalFile(resolveInputPath(String(ctx.json.palettePath), true));
      opts.palette = paletteToRgba(pal);
    }
    const result = pixelize(img, opts);
    const outPath = ctx.json?.outPath
      ? normalizeOutputPath(ctx.json.outPath, '.png')
      : join(PROJECT_ROOT, 'out', 'pixel', `pixeled-${basename(p, extname(p))}.png`);
    ensureParentDir(outPath);
    writeFileSync(outPath, encodePng(result.image));

    let shpPath: string | null = null;
    if (ctx.json?.toShp === true) {
      const palettePath = ctx.json?.palettePath ?? defaultPalettePath(ctx.config);
      const palette = applyHouseColor(
    paletteToRgba(palettePath ? parsePalFile(resolveInputPath(palettePath, true)) : defaultPalette(ctx.config)),
    ctx.json?.houseColor,
    ctx.json?.customRgb
  );
      const shp = imagesToShp([result.image], palette, {});
      shpPath = outPath.replace(/\.png$/i, '.shp');
      saveShpFile(shpPath, shp);
    }
    sendJson(ctx.res, 200, {
      ok: true,
      outPath,
      shpPath,
      preset,
      stats: result.stats,
      hint: '色数应明显下降、半透明应归零（抗锯齿消除）、描边像素 > 0，说明处理生效。',
    });
  },
  // ======================= 部件自动拆分 =======================
  /**
   * 把一张角色图拆成多个部件 PNG。
   * 结果存到 out/skel/<id>/split/，同时返回每个部件的 bbox，供界面预览。
   */
  'POST /api/skel/split-parts': (ctx) => {
    const id = String(ctx.json?.id ?? '').trim();
    if (!/^[\w.-]{1,64}$/.test(id)) throw new Error('id 只能包含字母数字下划线点和短横线（1-64 字符）');
    const imagePath = mustPath(ctx.json?.imagePath);
    const img = readImageFile(imagePath);
    const mode = String(ctx.json?.mode ?? 'connected') === 'grid' ? 'grid' : 'connected';
    const result = splitParts(img, {
      mode,
      minPixels: ctx.json?.minPixels != null ? Number(ctx.json.minPixels) : 9,
      gridCols: ctx.json?.gridCols != null ? Number(ctx.json.gridCols) : 2,
      gridRows: ctx.json?.gridRows != null ? Number(ctx.json.gridRows) : 2,
    });

    const outDir = join(PROJECT_ROOT, 'out', 'skel', id, 'split');
    mkdirSync(outDir, { recursive: true });
    const saved: Array<{ name: string; file: string; width: number; height: number; pixels: number; x: number; y: number }> = [];
    for (const part of result.parts) {
      const file = join(outDir, part.name + '.png');
      writeFileSync(file, encodePng({ width: part.width, height: part.height, rgba: part.rgba }));
      saved.push({
        name: part.name,
        file,
        width: part.width,
        height: part.height,
        pixels: part.pixels,
        x: part.x,
        y: part.y,
      });
    }

    sendJson(ctx.res, 200, {
      ok: true,
      id,
      mode: result.mode,
      sourceWidth: result.sourceWidth,
      sourceHeight: result.sourceHeight,
      outDir,
      parts: saved,
      ignored: result.ignored,
      hint: result.hint,
    });
  },
  /**
   * 一键绑定：拆分 → 匹配 → 把 PNG 落到 parts/ → 更新 skeleton.json 的尺寸。
   * 这是「拆分」和「上传部件图」的合体，省掉手工改名的步骤。
   */
  'POST /api/skel/auto-bind': (ctx) => {
    const id = String(ctx.json?.id ?? '').trim();
    if (!/^[\w.-]{1,64}$/.test(id)) throw new Error('id 只能包含字母数字下划线点和短横线（1-64 字符）');
    const skelFile = join(PROJECT_ROOT, 'out', 'skel', id, 'skeleton.json');
    if (!existsSync(skelFile)) throw new Error(`骨架不存在: ${id}`);
    const data = JSON.parse(readFileSync(skelFile, 'utf8')) as {
      id?: string;
      name?: string;
      skeleton: { bones: Array<Record<string, unknown>>; parts: Array<Record<string, unknown>>; animations: Array<Record<string, unknown>> };
    };
    const sk = data.skeleton;

    // ① 若给了 imagePath 则先拆分；否则读已有的 split 目录
    let splitSource: { parts: Array<{ name: string; file: string; width: number; height: number; pixels: number; x: number; y: number }>; sourceWidth: number; sourceHeight: number };
    const splitDir = join(PROJECT_ROOT, 'out', 'skel', id, 'split');
    if (ctx.json?.imagePath) {
      const img = readImageFile(mustPath(ctx.json.imagePath));
      const mode = String(ctx.json?.mode ?? 'connected') === 'grid' ? 'grid' : 'connected';
      const result = splitParts(img, {
        mode,
        minPixels: ctx.json?.minPixels != null ? Number(ctx.json.minPixels) : 9,
        gridCols: ctx.json?.gridCols != null ? Number(ctx.json.gridCols) : 2,
        gridRows: ctx.json?.gridRows != null ? Number(ctx.json.gridRows) : 2,
      });
      mkdirSync(splitDir, { recursive: true });
      const parts: Array<{ name: string; file: string; width: number; height: number; pixels: number; x: number; y: number }> = [];
      for (const p of result.parts) {
        const file = join(splitDir, p.name + '.png');
        writeFileSync(file, encodePng({ width: p.width, height: p.height, rgba: p.rgba }));
        parts.push({ name: p.name, file, width: p.width, height: p.height, pixels: p.pixels, x: p.x, y: p.y });
      }
      splitSource = { parts, sourceWidth: result.sourceWidth, sourceHeight: result.sourceHeight };
    } else {
      if (!existsSync(splitDir)) throw new Error(`还没有拆分结果：先传 imagePath 拆一次`);
      const files = readdirSync(splitDir).filter((f) => f.toLowerCase().endsWith('.png'));
      if (!files.length) throw new Error('split 目录里没有 PNG');
      const parts = files.map((f) => {
        const full = join(splitDir, f);
        const im = readImageFile(full);
        // 统计非透明像素
        let opaque = 0;
        for (let i = 3; i < im.rgba.length; i += 4) if (im.rgba[i] > 16) opaque++;
        return { name: f.replace(/\.png$/i, ''), file: full, width: im.width, height: im.height, pixels: opaque, x: 0, y: 0 };
      });
      // 没有原图尺寸的话，用一个保守的估计（bbox 未知 → 位置推断失效，退化为按面积/顺序）
      const maxX = Math.max(1, ...parts.map((p) => p.width));
      const maxY = Math.max(1, ...parts.map((p) => p.height));
      splitSource = { parts, sourceWidth: maxX * 3, sourceHeight: maxY * 3 };
    }

    // ② 匹配
    const skelParts = (sk.parts as Array<Record<string, unknown>>).map((p) => {
      const boneName = String(p.bone ?? '');
      const bone = (sk.bones as Array<Record<string, unknown>>).find((b) => b.name === boneName);
      const bind = (bone?.bind ?? {}) as { x?: number; y?: number };
      return {
        name: String(p.name ?? ''),
        width: Number(p.width ?? 0) || undefined,
        height: Number(p.height ?? 0) || undefined,
        boneX: bind.x,
        boneY: bind.y,
      };
    });
    const match = matchParts(
      skelParts,
      splitSource.parts.map((p) => ({ name: p.name, x: p.x, y: p.y, width: p.width, height: p.height, pixels: p.pixels })),
      splitSource.sourceWidth,
      splitSource.sourceHeight
    );

    // ③ 落盘：复制成 <部件名>.png 到 parts/
    const partsDir = join(PROJECT_ROOT, 'out', 'skel', id, 'parts');
    mkdirSync(partsDir, { recursive: true });
    const bound: Array<{ skeletonPart: string; splitPart: string; score: number; reason: string; file: string; width: number; height: number }> = [];
    for (const m of match.matches) {
      const src = splitSource.parts.find((p) => p.name === m.splitPart);
      if (!src) continue;
      const dest = join(partsDir, m.skeletonPart + '.png');
      writeFileSync(dest, readFileSync(src.file));
      bound.push({
        skeletonPart: m.skeletonPart,
        splitPart: m.splitPart,
        score: m.score,
        reason: m.reason,
        file: dest,
        width: src.width,
        height: src.height,
      });
      // ④ 更新骨架部件的宽高：
      //    如果原值是「占位值」（0 或 1×1，模板默认），用图的实际尺寸覆盖；
      //    如果用户已经精心设过尺寸，则保留（除非显式传 overwriteSize=true）。
      const target = (sk.parts as Array<Record<string, unknown>>).find((p) => p.name === m.skeletonPart);
      if (target) {
        const cw = Number(target.width ?? 0);
        const ch = Number(target.height ?? 0);
        const placeholder = cw <= 1 || ch <= 1;
        const overwrite = ctx.json?.overwriteSize === true;
        if (placeholder || overwrite) {
          target.width = src.width;
          target.height = src.height;
        }
        // 顺带给出轴心建议（只在是占位值时覆盖，避免抹掉用户调过的轴心）
        const curPx = Number(target.pivotX ?? 0);
        const curPy = Number(target.pivotY ?? 0);
        if (curPx === 0 && curPy === 0) {
          const pivot = suggestPivot(m.skeletonPart, src.width, src.height);
          target.pivotX = pivot.x;
          target.pivotY = pivot.y;
        }
      }
    }

    // ⑤ 保存骨架
    writeFileSync(skelFile, JSON.stringify({ ...data, skeleton: sk }, null, 2), 'utf8');

    sendJson(ctx.res, 200, {
      ok: true,
      id,
      bound,
      unmatchedSkeleton: match.unmatchedSkeleton,
      unusedSplit: match.unusedSplit,
      hint: match.hint + (bound.length ? ` 已把 ${bound.length} 张图写入 parts/ 并更新骨架尺寸。` : ''),
    });
  },
  // ======================= 风格取样器 =======================
  // 目的：从参考素材提取「画风指纹」，再套到新素材上，让 AI 生成的素材更容易融入目标 MOD。
  /** 分析参考图 → 风格指纹 */
  'POST /api/style/analyze': (ctx) => {
    const p = mustPath(ctx.json?.imagePath);
    const img = readImageFile(p);
    const profile = analyzeStyle(img, String(ctx.json?.name ?? basename(p, extname(p))), p);
    sendJson(ctx.res, 200, { ok: true, profile });
  },
  /** 保存风格指纹到 out/style/<id>.json */
  'POST /api/style/save': (ctx) => {
    const id = String(ctx.json?.id ?? '').trim();
    if (!/^[\w.-]{1,64}$/.test(id)) throw new Error('id 只能包含字母数字下划线点和短横线（1-64 字符）');
    const profile = ctx.json?.profile as StyleProfile | undefined;
    if (!profile || !profile.luminance) throw new Error('需要 profile 对象（先用 /api/style/analyze 生成）');
    const dir = join(PROJECT_ROOT, 'out', 'style');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, id + '.json');
    writeFileSync(file, JSON.stringify({ id, savedAt: new Date().toISOString(), profile }, null, 2), 'utf8');
    sendJson(ctx.res, 200, { ok: true, id, path: file });
  },
  /** 列出已保存的风格 */
  'GET /api/style/list': (ctx) => {
    const dir = join(PROJECT_ROOT, 'out', 'style');
    mkdirSync(dir, { recursive: true });
    const items = readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        try {
          const data = JSON.parse(readFileSync(join(dir, f), 'utf8'));
          const prof = data.profile ?? {};
          return {
            id: f.replace(/\.json$/, ''),
            name: prof.name ?? f.replace(/\.json$/, ''),
            luminance: prof.luminance?.mean ?? 0,
            saturation: prof.saturation?.mean ?? 0,
            colorCount: prof.craft?.colorCount ?? 0,
            savedAt: data.savedAt ?? null,
          };
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    sendJson(ctx.res, 200, { ok: true, dir, items });
  },
  /** 读取某个风格 */
  'GET /api/style/get': (ctx) => {
    const id = mustPath(ctx.url.searchParams.get('id'));
    const file = join(PROJECT_ROOT, 'out', 'style', id + '.json');
    if (!existsSync(file)) throw new Error(`风格不存在: ${id}`);
    const data = JSON.parse(readFileSync(file, 'utf8'));
    sendJson(ctx.res, 200, { ok: true, id, profile: data.profile });
  },
  /** 把风格套到新图上，输出 PNG（可选同时输出 SHP） */
  'POST /api/style/apply': (ctx) => {
    const imagePath = mustPath(ctx.json?.imagePath);
    let profile: StyleProfile;
    if (ctx.json?.styleId) {
      const file = join(PROJECT_ROOT, 'out', 'style', String(ctx.json.styleId) + '.json');
      if (!existsSync(file)) throw new Error(`风格不存在: ${ctx.json.styleId}`);
      profile = JSON.parse(readFileSync(file, 'utf8')).profile;
    } else if (ctx.json?.profile) {
      profile = ctx.json.profile as StyleProfile;
    } else {
      throw new Error('需要 styleId 或 profile');
    }
    const img = readImageFile(imagePath);
    const result = applyStyle(img, profile, {
      matchLuminance: ctx.json?.matchLuminance !== false,
      matchSaturation: ctx.json?.matchSaturation !== false,
      matchHue: ctx.json?.matchHue !== false,
      applyDithering: ctx.json?.applyDithering !== false,
      strength: ctx.json?.strength != null ? Number(ctx.json.strength) : 1,
    });
    // 可选：套完风格后再做像素化（两步合一，AI 图 → 像素画）
    let finalImage = result.image;
    let pixelStats: Record<string, number> | null = null;
    if (ctx.json?.pixelize === true) {
      const preset = String(ctx.json?.pixelPreset ?? 'medium');
      const base = preset === 'small' ? PRESET_SMALL_UNIT : preset === 'building' ? PRESET_BUILDING : PRESET_MEDIUM_UNIT;
      const pr = pixelize(finalImage, base);
      finalImage = pr.image;
      pixelStats = pr.stats as unknown as Record<string, number>;
    }

    const outPath = ctx.json?.outPath
      ? normalizeOutputPath(ctx.json.outPath, '.png')
      : join(PROJECT_ROOT, 'out', 'style', `styled-${basename(imagePath, extname(imagePath))}.png`);
    ensureParentDir(outPath);
    writeFileSync(outPath, encodePng(finalImage));

    let shpPath: string | null = null;
    if (ctx.json?.toShp === true) {
      const palettePath = ctx.json?.palettePath ?? defaultPalettePath(ctx.config);
      const palette = applyHouseColor(
    paletteToRgba(palettePath ? parsePalFile(resolveInputPath(palettePath, true)) : defaultPalette(ctx.config)),
    ctx.json?.houseColor,
    ctx.json?.customRgb
  );
      const shp = imagesToShp([finalImage], palette, {});
      shpPath = outPath.replace(/\.png$/i, '.shp');
      saveShpFile(shpPath, shp);
    }
    sendJson(ctx.res, 200, {
      ok: true,
      outPath,
      shpPath,
      stats: result.stats,
      pixelStats,
      hint: 'stats 是亮度/饱和度的「处理前 → 处理后」；pixelStats 是像素化的色数/描边统计。',
    });
  },
  // ======================= 骨骼动画（实验性） =======================
  // 数据存 out/skel/<id>/skeleton.json + 部件 PNG；烘焙产物写 out/skel/<id>/bake/
  'GET /api/skel/list': (ctx) => {
    const root = join(PROJECT_ROOT, 'out', 'skel');
    mkdirSync(root, { recursive: true });
    const items = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
        // 只有含 skeleton.json 的目录才算骨架
        .filter((d) => existsSync(join(root, d.name, 'skeleton.json')))
      .map((d) => {
        const file = join(root, d.name, 'skeleton.json');
        let meta: Record<string, unknown> = {};
        if (existsSync(file)) {
          try {
            meta = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
          } catch {
            meta = {};
          }
        }
        const sk = (meta.skeleton ?? {}) as { bones?: unknown[]; parts?: unknown[]; animations?: unknown[] };
        return {
          id: d.name,
          name: meta.name ?? d.name,
          bones: sk.bones?.length ?? 0,
          parts: sk.parts?.length ?? 0,
          animations: (sk.animations ?? []).length,
          updatedAt: existsSync(file) ? statSync(file).mtime.toISOString() : null,
        };
      })
      .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
    sendJson(ctx.res, 200, {
      ok: true,
      dir: root,
      items,
      hint: '骨骼动画是实验性功能：部件 + 骨骼 + 关键帧 → 烘成序列帧 → SHP。',
    });
  },
  'GET /api/skel/get': (ctx) => {
    const id = skelId(ctx.url.searchParams.get('id'));
    const dir = join(PROJECT_ROOT, 'out', 'skel', id);
    const file = join(dir, 'skeleton.json');
    if (!existsSync(file)) throw new Error(`骨架不存在: ${id}`);
    const data = JSON.parse(readFileSync(file, 'utf8'));
    // 附上部件图的绝对路径，前端好显示
    const parts = ((data.skeleton?.parts ?? []) as Array<Record<string, unknown>>).map((p) => ({
      ...p,
      filePath: join(dir, 'parts', `${p.name}.png`),
      exists: existsSync(join(dir, 'parts', `${p.name}.png`)),
    }));
    sendJson(ctx.res, 200, { ok: true, id, dir, name: data.name ?? id, skeleton: { ...data.skeleton, parts } });
  },
  /**
   * 骨架模板：给「新建骨架」用。
   * 返回几种常用的基础骨架（只有骨骼与动作，部件图需要用户自己上传）。
   */
  'GET /api/skel/templates': (ctx) => {
    const T = {
      /** 火柴人：最简单，适合验证链路 */
      stick: {
        label: '火柴人（3 骨骼 / 1 动作）',
        skeleton: {
          bones: [
            { name: 'root', parent: '', bind: { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 } },
            { name: 'body', parent: 'root', bind: { x: 0, y: -20, rotation: 0, scaleX: 1, scaleY: 1 } },
            { name: 'arm', parent: 'body', bind: { x: 0, y: -10, rotation: 0, scaleX: 1, scaleY: 1 } },
          ],
          parts: [
            { name: 'torso', bone: 'body', width: 12, height: 24, pivotX: 6, pivotY: 12, offsetX: 0, offsetY: 0, z: 0, visible: true },
            { name: 'arm', bone: 'arm', width: 4, height: 16, pivotX: 2, pivotY: 0, offsetX: 6, offsetY: 0, z: 1, visible: true },
          ],
          animations: [{
            name: 'idle', duration: 600, loop: true,
            tracks: [{ bone: 'arm', keys: [
              { time: 0, transform: { rotation: -30 }, easing: 'easeInOut' },
              { time: 300, transform: { rotation: 30 }, easing: 'easeInOut' },
              { time: 600, transform: { rotation: -30 }, easing: 'easeInOut' },
            ] }],
          }],
        },
      },
      /** 双足小人：头/身/双臂/双腿，走路的雏形 */
      biped: {
        label: '双足小人（7 骨骼 / 2 动作）',
        skeleton: {
          bones: [
            { name: 'root', parent: '', bind: { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 } },
            { name: 'hip', parent: 'root', bind: { x: 0, y: -24, rotation: 0, scaleX: 1, scaleY: 1 } },
            { name: 'torso', parent: 'hip', bind: { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 } },
            { name: 'head', parent: 'torso', bind: { x: 0, y: -16, rotation: 0, scaleX: 1, scaleY: 1 } },
            { name: 'armL', parent: 'torso', bind: { x: -6, y: -10, rotation: 0, scaleX: 1, scaleY: 1 } },
            { name: 'armR', parent: 'torso', bind: { x: 6, y: -10, rotation: 0, scaleX: 1, scaleY: 1 } },
            { name: 'legL', parent: 'hip', bind: { x: -4, y: 0, rotation: 0, scaleX: 1, scaleY: 1 } },
            { name: 'legR', parent: 'hip', bind: { x: 4, y: 0, rotation: 0, scaleX: 1, scaleY: 1 } },
          ],
          parts: [
            { name: 'head', bone: 'head', width: 10, height: 10, pivotX: 5, pivotY: 10, offsetX: 0, offsetY: 0, z: 5, visible: true },
            { name: 'torso', bone: 'torso', width: 14, height: 18, pivotX: 7, pivotY: 0, offsetX: 0, offsetY: 0, z: 3, visible: true },
            { name: 'armL', bone: 'armL', width: 4, height: 14, pivotX: 2, pivotY: 0, offsetX: 0, offsetY: 0, z: 2, visible: true },
            { name: 'armR', bone: 'armR', width: 4, height: 14, pivotX: 2, pivotY: 0, offsetX: 0, offsetY: 0, z: 2, visible: true },
            { name: 'legL', bone: 'legL', width: 5, height: 16, pivotX: 2, pivotY: 0, offsetX: 0, offsetY: 0, z: 1, visible: true },
            { name: 'legR', bone: 'legR', width: 5, height: 16, pivotX: 2, pivotY: 0, offsetX: 0, offsetY: 0, z: 1, visible: true },
          ],
          animations: [
            { name: 'idle', duration: 800, loop: true, tracks: [
              { bone: 'torso', keys: [
                { time: 0, transform: { y: 0 }, easing: 'easeInOut' },
                { time: 400, transform: { y: -1 }, easing: 'easeInOut' },
                { time: 800, transform: { y: 0 }, easing: 'easeInOut' },
              ]},
            ]},
            { name: 'walk', duration: 600, loop: true, tracks: [
              { bone: 'legL', keys: [
                { time: 0, transform: { rotation: -25 }, easing: 'easeInOut' },
                { time: 300, transform: { rotation: 25 }, easing: 'easeInOut' },
                { time: 600, transform: { rotation: -25 }, easing: 'easeInOut' },
              ]},
              { bone: 'legR', keys: [
                { time: 0, transform: { rotation: 25 }, easing: 'easeInOut' },
                { time: 300, transform: { rotation: -25 }, easing: 'easeInOut' },
                { time: 600, transform: { rotation: 25 }, easing: 'easeInOut' },
              ]},
              { bone: 'armL', keys: [
                { time: 0, transform: { rotation: 20 }, easing: 'easeInOut' },
                { time: 300, transform: { rotation: -20 }, easing: 'easeInOut' },
                { time: 600, transform: { rotation: 20 }, easing: 'easeInOut' },
              ]},
              { bone: 'armR', keys: [
                { time: 0, transform: { rotation: -20 }, easing: 'easeInOut' },
                { time: 300, transform: { rotation: 20 }, easing: 'easeInOut' },
                { time: 600, transform: { rotation: -20 }, easing: 'easeInOut' },
              ]},
            ]},
          ],
        },
      },
      /** 单人四向载具：车身 + 炮塔 */
      vehicle: {
        label: '载具（3 骨骼 / 1 动作）',
        skeleton: {
          bones: [
            { name: 'root', parent: '', bind: { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 } },
            { name: 'hull', parent: 'root', bind: { x: 0, y: -8, rotation: 0, scaleX: 1, scaleY: 1 } },
            { name: 'turret', parent: 'hull', bind: { x: 0, y: -6, rotation: 0, scaleX: 1, scaleY: 1 } },
          ],
          parts: [
            { name: 'hull', bone: 'hull', width: 28, height: 14, pivotX: 14, pivotY: 7, offsetX: 0, offsetY: 0, z: 1, visible: true },
            { name: 'turret', bone: 'turret', width: 14, height: 12, pivotX: 7, pivotY: 6, offsetX: 0, offsetY: 0, z: 2, visible: true },
          ],
          animations: [{
            name: 'idle', duration: 1000, loop: true,
            tracks: [{ bone: 'turret', keys: [
              { time: 0, transform: { rotation: 0 }, easing: 'easeInOut' },
              { time: 500, transform: { rotation: 6 }, easing: 'easeInOut' },
              { time: 1000, transform: { rotation: 0 }, easing: 'easeInOut' },
            ]}],
          }],
        },
      },
    };
    sendJson(ctx.res, 200, {
      ok: true,
      templates: Object.entries(T).map(([id, v]) => ({
        id,
        label: v.label,
        bones: v.skeleton.bones.length,
        parts: v.skeleton.parts.length,
        animations: v.skeleton.animations.map((a: { name: string }) => a.name),
      })),
      data: T,
      hint: '选一个模板 → 填 id → 点「创建」；部件图需要你自己上传（names 要对上）。',
    });
  },
  'POST /api/skel/save': (ctx) => {
    const id = String(ctx.json?.id ?? '').trim() || `skel-${Date.now()}`;
    if (!/^[\w.-]+$/.test(id)) throw new Error('id 只能包含字母数字下划线点和短横线');
    const dir = join(PROJECT_ROOT, 'out', 'skel', id);
    mkdirSync(join(dir, 'parts'), { recursive: true });
    const skeleton = ctx.json?.skeleton as Skeleton | undefined;
    if (!skeleton || !Array.isArray(skeleton.bones)) throw new Error('需要 skeleton 对象（含 bones 数组）');
    const errors = validateSkeleton(skeleton);
    if (errors.length) {
      sendJson(ctx.res, 400, { ok: false, error: '骨架校验失败', errors });
      return;
    }
    const payload = { name: ctx.json?.name ?? id, updatedAt: new Date().toISOString(), skeleton };
    writeFileSync(join(dir, 'skeleton.json'), JSON.stringify(payload, null, 2), 'utf8');
    sendJson(ctx.res, 200, {
      ok: true,
      id,
      dir,
      bones: skeleton.bones.length,
      parts: skeleton.parts?.length ?? 0,
      animations: (skeleton.animations ?? []).length,
    });
  },
  'POST /api/skel/upload-part': (ctx) => {
    const id = skelId(ctx.json?.id);
    const name = String(ctx.json?.name ?? '').trim();
    if (!name) throw new Error('缺少部件名');
    const dir = join(PROJECT_ROOT, 'out', 'skel', id, 'parts');
    mkdirSync(dir, { recursive: true });
    const buf = Buffer.from(String(ctx.json?.base64 ?? ''), 'base64');
    if (!buf.length) throw new Error('缺少 base64 数据');
    const target = join(dir, `${name}.png`);
    writeFileSync(target, buf);
    const img = readImageFile(target);
    sendJson(ctx.res, 200, { ok: true, path: target, width: img.width, height: img.height });
  },
  'POST /api/skel/bake': (ctx) => {
    const id = skelId(ctx.json?.id);
    const dir = join(PROJECT_ROOT, 'out', 'skel', id);
    const file = join(dir, 'skeleton.json');
    if (!existsSync(file)) throw new Error(`骨架不存在: ${id}`);
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const skeleton = data.skeleton as Skeleton;
    const animName = String(ctx.json?.animation ?? (skeleton.animations?.[0]?.name ?? ''));
    const animation = (skeleton.animations ?? []).find((a) => a.name === animName) ?? null;
    if (!animation) throw new Error(`找不到动作: ${animName}`);

    // 读部件图（若 skeleton.json 里的 rgba 不是内嵌的，就从 parts/*.png 加载）
    for (const part of skeleton.parts) {
      if (part.rgba && part.rgba.length === part.width * part.height * 4) continue;
      const p = join(dir, 'parts', `${part.name}.png`);
      if (!existsSync(p)) throw new Error(`部件图缺失: ${part.name}.png`);
      const img = readImageFile(p);
      part.width = img.width;
      part.height = img.height;
      part.rgba = img.rgba;
    }

    const fps = Number(ctx.json?.fps ?? 8);
    const result = bakeAnimation(skeleton, animation, {
      fps,
      width: ctx.json?.width ? Number(ctx.json.width) : undefined,
      height: ctx.json?.height ? Number(ctx.json.height) : undefined,
    });

    const outDir = join(dir, 'bake');
    mkdirSync(outDir, { recursive: true });
    const files: string[] = [];
    result.frames.forEach((f, i) => {
      const name = `${animName}-${String(i).padStart(3, '0')}.png`;
      writeFileSync(join(outDir, name), encodePng(f));
      files.push(name);
    });
    sendJson(ctx.res, 200, {
      ok: true,
      id,
      animation: animName,
      fps: result.fps,
      frameCount: result.frames.length,
      width: result.width,
      height: result.height,
      originX: result.originX,
      originY: result.originY,
      bounds: result.bounds,
      outDir,
      files,
      hint: '帧图已写出。要变成游戏可用 SHP，请接着调 /api/skel/to-shp。',
    });
  },
  'POST /api/skel/to-shp': (ctx) => {
    const id = skelId(ctx.json?.id);
    const dir = join(PROJECT_ROOT, 'out', 'skel', id);
    const file = join(dir, 'skeleton.json');
    if (!existsSync(file)) throw new Error(`骨架不存在: ${id}`);
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const skeleton = data.skeleton as Skeleton;
    const animName = String(ctx.json?.animation ?? (skeleton.animations?.[0]?.name ?? ''));
    const animation = (skeleton.animations ?? []).find((a) => a.name === animName) ?? null;
    if (!animation) throw new Error(`找不到动作: ${animName}`);

    for (const part of skeleton.parts) {
      if (part.rgba && part.rgba.length === part.width * part.height * 4) continue;
      const p = join(dir, 'parts', `${part.name}.png`);
      if (!existsSync(p)) throw new Error(`部件图缺失: ${part.name}.png`);
      const img = readImageFile(p);
      part.width = img.width;
      part.height = img.height;
      part.rgba = img.rgba;
    }

    const fps = Number(ctx.json?.fps ?? 8);
    const result = bakeAnimation(skeleton, animation, {
      fps,
      width: ctx.json?.width ? Number(ctx.json.width) : undefined,
      height: ctx.json?.height ? Number(ctx.json.height) : undefined,
    });
    const palettePath = ctx.json?.palettePath ?? defaultPalettePath(ctx.config);
    const palette = applyHouseColor(
    paletteToRgba(palettePath ? parsePalFile(resolveInputPath(palettePath, true)) : defaultPalette(ctx.config)),
    ctx.json?.houseColor,
    ctx.json?.customRgb
  );

    const want8 = ctx.json?.eightDirection === true;
    const outPath = ctx.json?.outPath
      ? normalizeOutputPath(ctx.json.outPath, '.shp')
      : join(PROJECT_ROOT, 'out', 'skel', id, `${id}-${animName}${want8 ? '-8dir' : ''}.shp`);
    ensureParentDir(outPath);

    if (want8) {
      const groups = approximate8Directions(result.frames);
      const allFrames = groups.flatMap((g) =>
        g.frames.map((f) => ({ img: f }))
      );
      const shp = imagesToShp(allFrames.map((x) => x.img), palette, {});
      saveShpFile(outPath, shp);
      sendJson(ctx.res, 200, {
        ok: true,
        outPath,
        size: statSync(outPath).size,
        frameCount: shp.frames.length,
        width: shp.width,
        height: shp.height,
        eightDirection: true,
        hint: '8 方向是近似（水平压缩 + 翻转），远景色小单位可用；讲究的素材仍需逐方向绘制。',
      });
    } else {
      const shp = imagesToShp(result.frames, palette, {});
      saveShpFile(outPath, shp);
      sendJson(ctx.res, 200, {
        ok: true,
        outPath,
        size: statSync(outPath).size,
        frameCount: shp.frames.length,
        width: shp.width,
        height: shp.height,
        eightDirection: false,
      });
    }
  },
  'POST /api/tmp/make': (ctx) => {
    const imgPath = mustPath(ctx.json?.imagePath);
    const src = readImageFile(imgPath);
    const tileW = Math.max(8, Math.min(256, Number(ctx.json?.tileW ?? 60) | 0));
    const tileH = Math.max(4, Math.min(256, Number(ctx.json?.tileH ?? 30) | 0));
    // 地形调色板必须与地图场景（theater）匹配，否则同索引会显示成完全不同颜色。
    const THEATER_PALETTES: Record<string, string> = {
      temperate: 'ISOTEM.PAL',
      snow: 'ISOSNO.PAL',
      desert: 'isodes.pal',
      urban: 'ISOURB.PAL',
      urbannight: 'isoubn.pal',
      lunar: 'isolun.pal',
    };
    const theater = String(ctx.json?.theater ?? 'temperate').toLowerCase();
    const palDir = 'D:\\xlzj\\红警2modder工具箱2\\美工类\\其他\\TMPIconHandler\\PALETTES\\RA2_YR';
    const theaterPal = THEATER_PALETTES[theater] ?? THEATER_PALETTES.temperate;
    const palPath = ctx.json?.palettePath
      ? resolveInputPath(ctx.json.palettePath, true)
      : resolveInputPath(palDir + '\\' + theaterPal, true);
    const palette = parsePalFile(palPath);
    const lut = paletteToRgba(palette);

    // 1) 缩放到 tileW×tileH（最近邻，保持像素风）
    const scaled = resizeNearest(src, tileW, tileH);
    // 2) 量化到调色板（索引 0 = 透明，会被跳过）
    const indices = rgbaToIndexed(scaled, lut, { alphaThreshold: 128 });

    // 3) 组装 TmpTile
    const rows = diamondRowWidths(tileW, tileH);
    const pixelCount = rows.reduce((a, b) => a + b, 0);
    const pixels = encodeTileRgba(indices, tileW, tileH);
    // Z 数据：与像素同长，按行从高到低（模仿原版 29..1 的斜线）
    const z = new Uint8Array(pixelCount);
    {
      let p = 0;
      for (let y = 0; y < rows.length; y++) {
        const v = Math.max(1, rows.length - y);
        for (let k = 0; k < rows[y]; k++) z[p++] = v;
      }
    }
    const height = Math.max(0, Math.min(255, Number(ctx.json?.height ?? 0) | 0));
    const landType = Math.max(0, Math.min(255, Number(ctx.json?.landType ?? 13) | 0));
    const slopeType = Math.max(0, Math.min(255, Number(ctx.json?.slopeType ?? 0) | 0));
    const radarTop = Array.isArray(ctx.json?.radarTop)
      ? (ctx.json.radarTop as [number, number, number])
      : ([176, 176, 176] as [number, number, number]);

    // 计算字节布局：16 文件头 + 4 偏移表 + 52 tile 头 + 图像 + Z
    const headerSize = 16 + 4 + 52;
    const tile: TmpTile = {
      header: {
        tileX: 0,
        tileY: 0,
        extraDataOffset: 0,
        zDataOffset: 52 + pixelCount,
        extraZDataOffset: 52,
        extraX: 0,
        extraY: 0,
        extraWidth: 0,
        extraHeight: 0,
        hasExtraData: false,
        hasZData: true,
        hasDamagedData: false,
        height,
        landType,
        slopeType,
        radarTopLeft: [radarTop[0], radarTop[1], radarTop[2]],
        radarBottomRight: [radarTop[0], radarTop[1], radarTop[2]],
      } as TmpTile['header'],
      imageOffset: headerSize,
      imageLength: pixelCount,
      zOffset: headerSize + pixelCount,
      zLength: pixelCount,
      pixels,
      zData: z,
      extraPixels: null,
      extraZData: null,
    };
    const file = {
      blockWidth: 1,
      blockHeight: 1,
      imageWidth: tileW,
      imageHeight: tileH,
      tiles: [tile],
    } as unknown as Parameters<typeof encodeTmpFile>[0];
    const buf = encodeTmpFile(file);

    const outPath = ctx.json?.outPath
      ? normalizeOutputPath(ctx.json.outPath, '.tem')
      : join(PROJECT_ROOT, 'out', 'tmp', `${basename(imgPath, extname(imgPath))}.tem`);
    ensureParentDir(outPath);
    writeFileSync(outPath, buf);

    // 4) 顺便回渲染一张预览（自检：编码后能读回）
    const back = parseTmpFile(buf);
    const preview = decodeTileRgba(back.tiles[0].pixels, tileW, tileH, lut);
    const previewPath = outPath.replace(/\.(tem|sno|urb|des|lun)$/i, '') + '-preview.png';
    writeFileSync(previewPath, encodePng({ width: tileW, height: tileH, rgba: preview }));

    sendJson(ctx.res, 200, {
      ok: true,
      outPath,
      previewPath,
      size: buf.length,
      tileW,
      tileH,
      pixelCount,
      height,
      landType,
      slopeType,
      usedColors: new Set(pixels).size,
      experimental: true,
      theater,
      paletteFile: theaterPal,
      hint: '【实验性】生成的是 1×1 图块 TMP；调色板必须与地图场景匹配（雪地图用 snow，温带用 temperate），否则颜色会不对。',
    });
  },
  'POST /api/vpl/edit': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const vpl = parseVplFile(p);
    let changed = 0;
    if (Array.isArray(ctx.json?.palette)) {
      const pal = ctx.json.palette as unknown[];
      if (pal.length !== 768) throw new Error('palette 需要 768 个值（256 色 × RGB）');
      for (let i = 0; i < 256; i++) {
        const r = Math.max(0, Math.min(255, Number(pal[i * 3]) | 0));
        const g = Math.max(0, Math.min(255, Number(pal[i * 3 + 1]) | 0));
        const b = Math.max(0, Math.min(255, Number(pal[i * 3 + 2]) | 0));
        setPaletteColor(vpl, i, [r, g, b]);
        changed++;
      }
    }
    if (Array.isArray(ctx.json?.remaps)) {
      for (const raw of ctx.json.remaps as Array<Record<string, unknown>>) {
        const sector = Number(raw.sector ?? 0) | 0;
        const colorIndex = Number(raw.colorIndex ?? 0) | 0;
        const paletteIndex = Number(raw.paletteIndex ?? 0) | 0;
        setVplRemap(vpl, sector, colorIndex, paletteIndex);
        changed++;
      }
    }
    const outPath = ctx.json?.outPath
      ? normalizeOutputPath(ctx.json.outPath, '.vpl')
      : join(PROJECT_ROOT, 'out', 'pal', `${basename(p, extname(p))}-edited.vpl`);
    ensureParentDir(outPath);
    saveVplFile(outPath, vpl);
    sendJson(ctx.res, 200, {
      ok: true,
      outPath,
      size: statSync(outPath).size,
      changed,
      startPaletteRemap: vplRemapStart(vpl),
      endPaletteRemap: vplRemapEnd(vpl),
      hint: 'VPL = 16B 头 + 768B 调色板 + 32×256 重映射；改调色板会直接影响体素渲染配色。',
    });
  },
  'POST /api/map/render': (ctx) => {
    const cells = ctx.json?.cells;
    if (!Array.isArray(cells)) throw new Error('需要 cells（二维数组：cells[row][col]）');
    const map = renderTilemap({
      cells: cells as Array<Array<'grass' | 'water' | 'sand' | 'rock' | null>>,
      tileW: ctx.json?.tileW !== undefined ? Number(ctx.json.tileW) : undefined,
      tileH: ctx.json?.tileH !== undefined ? Number(ctx.json.tileH) : undefined,
      noise: ctx.json?.noise !== undefined ? Number(ctx.json.noise) : undefined,
      background: Array.isArray(ctx.json?.background) ? (ctx.json.background as [number, number, number, number]) : undefined,
    });
    const outPath = ctx.json?.outPath
      ? normalizeOutputPath(ctx.json.outPath, '.png')
      : join(PROJECT_ROOT, 'out', 'map', 'rendered-map.png');
    ensureParentDir(outPath);
    writeFileSync(outPath, encodePng(map));
    sendJson(ctx.res, 200, {
      ok: true,
      outPath,
      size: statSync(outPath).size,
      width: map.width,
      height: map.height,
      rows: cells.length,
      cols: (cells[0] as unknown[]).length,
      hint: '自动连接已按四邻同类地形计算；输出是美术用的地图图，不是游戏 .map。',
    });
  },
  'POST /api/map/gen-tileset': (ctx) => {
    const type = String(ctx.json?.type ?? 'grass').toLowerCase();
    const ts = generateTileset({
      type: type as 'grass' | 'water' | 'sand' | 'rock',
      tileW: ctx.json?.tileW !== undefined ? Number(ctx.json.tileW) : undefined,
      tileH: ctx.json?.tileH !== undefined ? Number(ctx.json.tileH) : undefined,
      padding: ctx.json?.padding !== undefined ? Number(ctx.json.padding) : undefined,
      noise: ctx.json?.noise !== undefined ? Number(ctx.json.noise) : undefined,
    });
    const outPath = ctx.json?.outPath
      ? normalizeOutputPath(ctx.json.outPath, '.png')
      : join(PROJECT_ROOT, 'out', 'map', `tileset-${type}.png`);
    ensureParentDir(outPath);
    writeFileSync(outPath, encodePng(ts.image));
    sendJson(ctx.res, 200, {
      ok: true,
      outPath,
      size: statSync(outPath).size,
      width: ts.image.width,
      height: ts.image.height,
      tileW: ts.tileW,
      tileH: ts.tileH,
      variants: ts.variants,
      rows: 4,
      cols: 4,
      hint: '16 个变体按掩码 0..15 排列（4×4）：掩码位 = 四邻边是否连通（NW=1, NE=2, SE=4, SW=8）。',
    });
  },
  'POST /api/shp/compose-8dir': (ctx) => {
    const DIR_KEYS = ['s', 'sw', 'w', 'nw', 'n', 'ne', 'e', 'se'] as const;
    const palettePath = ctx.json?.palettePath ?? defaultPalettePath(ctx.config);
    const palette = applyHouseColor(
    paletteToRgba(palettePath ? parsePalFile(resolveInputPath(palettePath, true)) : defaultPalette(ctx.config)),
    ctx.json?.houseColor,
    ctx.json?.customRgb
  );

    let grouped: string[][];
    if (Array.isArray(ctx.json?.dirs)) {
      const raw = ctx.json.dirs as unknown[];
      if (raw.length !== 8) throw new Error('dirs 必须是 8 个方向的图片路径数组');
      grouped = raw.map((v) => (Array.isArray(v) ? v.map((x) => resolveInputPath(String(x), true)) : []));
    } else if (ctx.json?.dir) {
      const dirPath = mustPath(ctx.json.dir);
      const entries = readdirSync(dirPath, { withFileTypes: true })
        .filter((d) => d.isFile() && /\.(png|bmp|tga|pcx)$/i.test(d.name))
        .map((d) => d.name)
        .sort();
      grouped = DIR_KEYS.map(() => []);
      for (const name of entries) {
        const lower = name.toLowerCase();
        // 方向词必须是独立片段（用 . _ - 或首尾分隔），先匹配两字母的避免 s 抢走 sw
        let hit = -1;
        for (const key of ['sw', 'nw', 'ne', 'se', 's', 'w', 'n', 'e']) {
          const re = new RegExp('(^|[._-])' + key + '([._-]|$)');
          if (re.test(lower)) {
            hit = DIR_KEYS.indexOf(key as (typeof DIR_KEYS)[number]);
            break;
          }
        }
        if (hit >= 0) grouped[hit].push(join(dirPath, name));
      }
      const missing = DIR_KEYS.filter((_, i) => grouped[i].length === 0);
      if (missing.length) {
        throw new Error('以下方向没找到图片：' + missing.join(', ') + '（文件名需含方向词，如 tank_s_0.png）');
      }
    } else {
      throw new Error('需要 dir（目录）或 dirs（8 个方向的图片路径数组）');
    }

    const empty = DIR_KEYS.filter((_, i) => grouped[i].length === 0);
    if (empty.length) throw new Error('以下方向缺少帧：' + empty.join(', '));

    // 按方向优先展平
    const images: RgbaImage[] = [];
    const perDirCount: number[] = [];
    for (let d = 0; d < 8; d++) {
      perDirCount.push(grouped[d].length);
      for (const f of grouped[d]) images.push(readImageFile(f));
    }
    const outPath = ctx.json?.outPath
      ? normalizeOutputPath(ctx.json.outPath, '.shp')
      : join(PROJECT_ROOT, 'out', 'shp', 'composed-8dir.shp');
    ensureParentDir(outPath);
    const shp = imagesToShp(images, palette, {
      canvasWidth: Number(ctx.json?.canvasWidth) || undefined,
      canvasHeight: Number(ctx.json?.canvasHeight) || undefined,
      alphaThreshold: Number(ctx.json?.alphaThreshold) || undefined,
    });
    saveShpFile(outPath, shp);
    sendJson(ctx.res, 200, {
      ok: true,
      outPath,
      size: statSync(outPath).size,
      totalFrames: images.length,
      perDirection: perDirCount,
      directionCount: 8,
      width: shp.width,
      height: shp.height,
      hint: '帧顺序为「方向优先」：方向 0(S) 的全部帧 → 方向 1(SW) …。art.ini 里按 Facings=8 配置；每方向帧数应一致。',
    });
  },
  'POST /api/shp/import-frames': (ctx) => {
    const outPath = String(ctx.json?.outPath ?? join(PROJECT_ROOT, 'out', 'shp', 'imported.shp'));
    const palettePath = ctx.json?.palettePath ?? defaultPalettePath(ctx.config);
    const palette = applyHouseColor(
    paletteToRgba(palettePath ? parsePalFile(resolveInputPath(palettePath, true)) : defaultPalette(ctx.config)),
    ctx.json?.houseColor,
    ctx.json?.customRgb
  );
    let shp: Shp;
    if (ctx.json?.dir) {
      shp = importPngFramesFromDir(String(ctx.json.dir), { palette });
    } else if (Array.isArray(ctx.json?.files)) {
      const images = (ctx.json.files as string[]).map((f) => decodeImage(readFileSync(mustPath(f))));
      shp = importImagesToShp(images, { palette });
    } else {
      throw new Error('需要 dir 或 files[]');
    }
    mkdirSync(dirname(outPath), { recursive: true });
    saveShpFile(outPath, shp);
    sendJson(ctx.res, 200, {
      ok: true,
      outPath,
      frameCount: shp.frames.length,
      width: shp.width,
      height: shp.height,
    });
  },
  /** 别名：/api/shp/import 等价于 /api/shp/import-frames */
  'POST /api/shp/import': (ctx) => api['POST /api/shp/import-frames'](ctx),
  // ---- Cameo（建造栏图标）----

  /** 供前端初始化：标准尺寸、默认调色板、可选枚举值 */
  'GET /api/cameo/preset': (ctx) => {
    const palettePath = defaultCameoPalettePath();
    sendJson(ctx.res, 200, {
      ok: true,
      width: CAMEO_WIDTH,
      height: CAMEO_HEIGHT,
      palettePath,
      paletteExists: !!palettePath,
      formats: ['shp', 'pcx'],
      fits: ['contain', 'cover', 'stretch'],
      borders: ['none', 'line', 'bevel'],
      aligns: ['center', 'top', 'bottom'],
      hint: 'RA2/YR 建造栏图标 = 60×48 SHP（cameo.pal）；Ares/Phobos 的 CameoPCX= 可用 8 位 PCX',
    });
  },

  /**
   * 任意图片 → 60×48 cameo（SHP 或 PCX）。
   * 主体流程全在 engine/cameo.ts，这里只做参数解析、落盘与预览。
   */
  'POST /api/cameo/make': (ctx) => {
    const imagePath = mustPath(ctx.json?.imagePath);
    const format = normalizeCameoFormat(ctx.json?.format);
    const palettePath = ctx.json?.palettePath
      ? mustPath(ctx.json.palettePath)
      : defaultCameoPalettePath();
    if (!palettePath) {
      throw new Error('找不到 cameo 调色板（SHP/SHPBuilder/Palettes/RA2/cameo.pal），请用 palettePath 指定');
    }
    const palette = parsePalFile(palettePath);
    const src = readImageFile(imagePath);
    const opts = cameoOptionsFromJson(ctx.json);
    const built = buildCameo(src, opts);

    const defaultName = basename(imagePath, extname(imagePath)) + (format === 'pcx' ? '.pcx' : '.shp');
    const outPath = ctx.json?.outPath
      ? normalizeOutputPath(ctx.json.outPath, format === 'pcx' ? '.pcx' : '.shp')
      : join(PROJECT_ROOT, 'out', 'cameo', defaultName);
    ensureParentDir(outPath);

    let bytes: number;
    let frameCount = 1;
    const indices = cameoToIndexed(built.image, palette);
    if (format === 'pcx') {
      const pcx = cameoToPcx(built.image, palette);
      writeFileSync(outPath, pcx);
      bytes = pcx.length;
    } else {
      const shp = cameoToShp(built.image, palette, { compression: cameoCompressionFromJson(ctx.json) });
      saveShpFile(outPath, shp, { compression: cameoCompressionFromJson(ctx.json) });
      frameCount = shp.frames.length;
      bytes = statSync(outPath).size;
    }

    // 预览 PNG：cameo 只有 60×48，直接给原尺寸，前端自己放大。
    // 文件名保留输出扩展名（xxx.shp.preview.png / xxx.pcx.preview.png），
    // 同一张图两种格式都生成时预览不会互相覆盖。
    let previewPath: string | undefined;
    if (ctx.json?.preview !== false) {
      previewPath = ctx.json?.previewPath
        ? normalizeOutputPath(ctx.json.previewPath, '.png')
        : outPath + '.preview.png';
      ensureParentDir(previewPath);
      writeFileSync(previewPath, Buffer.from(encodePng(built.image)));
    }

    const stats = indexedStats(indices);
    sendJson(ctx.res, 200, {
      ok: true,
      outPath,
      previewPath: previewPath ?? null,
      format,
      width: built.image.width,
      height: built.image.height,
      frameCount,
      bytes,
      palettePath,
      scale: built.layout.scale,
      content: built.layout.content,
      source: built.layout.source,
      trimmed: built.layout.trimmed,
      colors: stats.colors,
      transparentPixels: stats.transparent,
      hint:
        format === 'pcx'
          ? 'PCX 用 CameoPCX= 指定（Ares/Phobos）；原版 art.ini 只认 Cameo= 的 SHP'
          : 'SHP 用 art.ini 的 Cameo= 指定；透明索引 0 已在帧头写好',
    });
  },

  /** 批量：目录内所有图片 → cameo，输出到 outDir（默认 out/cameo/<目录名>） */
  'POST /api/cameo/batch': (ctx) => {
    const inputDir = mustPath(ctx.json?.inputDir);
    if (!statSync(inputDir).isDirectory()) throw new Error(`不是目录: ${inputDir}`);
    const format = normalizeCameoFormat(ctx.json?.format);
    const palettePath = ctx.json?.palettePath
      ? mustPath(ctx.json.palettePath)
      : defaultCameoPalettePath();
    if (!palettePath) {
      throw new Error('找不到 cameo 调色板（SHP/SHPBuilder/Palettes/RA2/cameo.pal），请用 palettePath 指定');
    }
    const palette = parsePalFile(palettePath);
    const opts = cameoOptionsFromJson(ctx.json);
    const compression = cameoCompressionFromJson(ctx.json);
    const ext = format === 'pcx' ? '.pcx' : '.shp';
    const outDir = ctx.json?.outDir
      ? resolveInputPath(ctx.json.outDir, false)
      : join(PROJECT_ROOT, 'out', 'cameo', basename(inputDir));
    ensureParentDir(join(outDir, 'x'));
    const preview = ctx.json?.preview !== false;
    const pattern = ctx.json?.pattern ? String(ctx.json.pattern).toLowerCase() : '';

    const imageExts = new Set(['.png', '.bmp', '.tga', '.pcx']);
    const files = readdirSync(inputDir)
      .filter((name) => imageExts.has(extname(name).toLowerCase()))
      .filter((name) => !pattern || name.toLowerCase().includes(pattern))
      .sort();

    const results: Array<Record<string, unknown>> = [];
    let okCount = 0;
    let failCount = 0;
    for (const name of files) {
      const srcPath = join(inputDir, name);
      try {
        const src = readImageFile(srcPath);
        const built = buildCameo(src, opts);
        const outPath = join(outDir, basename(name, extname(name)) + ext);
        if (format === 'pcx') {
          writeFileSync(outPath, cameoToPcx(built.image, palette));
        } else {
          saveShpFile(outPath, cameoToShp(built.image, palette, { compression }), { compression });
        }
        let previewPath: string | null = null;
        if (preview) {
          previewPath = join(outDir, basename(name, extname(name)) + '.preview.png');
          writeFileSync(previewPath, Buffer.from(encodePng(built.image)));
        }
        okCount++;
        results.push({ ok: true, src: srcPath, out: outPath, preview: previewPath, scale: built.layout.scale });
      } catch (e) {
        failCount++;
        results.push({ ok: false, src: srcPath, error: (e as Error).message });
      }
    }

    sendJson(ctx.res, 200, {
      ok: true,
      inputDir,
      outDir,
      format,
      palettePath,
      total: files.length,
      succeeded: okCount,
      failed: failCount,
      results,
    });
  },

  // ---- MIX 容器 ----
  'POST /api/mix/info': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const mix = parseMixFile(p);
    sendJson(ctx.res, 200, {
      path: p,
      flags: mix.flags,
      flagsHex: '0x' + (mix.flags >>> 0).toString(16).padStart(8, '0'),
      encrypted: mix.encrypted,
      simpleHeader: mix.simpleHeader,
      hasChecksum: mix.hasChecksum,
      headerSize: mix.headerSize,
      dataLength: mix.dataLength,
      bodySize: mix.bodySize,
      fileCount: mix.files.length,
      warnings: mix.warnings,
      files: mix.files.slice(0, 5000).map((f) => ({
        id: f.id,
        idHex: '0x' + (f.id >>> 0).toString(16).padStart(8, '0'),
        offset: f.offset,
        size: f.size,
        name: f.name ?? null,
        valid: f.valid ?? true,
      })),
    });
  },
  /** 别名：/api/mix/list 等价于 /api/mix/info（早期文档/脚本用过这个名字） */
  'POST /api/mix/list': (ctx) => api['POST /api/mix/info'](ctx),
  'GET /api/mix/list': (ctx) => api['POST /api/mix/info'](ctx),
  'POST /api/mix/extract': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const outDir = String(
      ctx.json?.outDir ?? join(PROJECT_ROOT, 'out', 'mix', 'extract', basename(p, extname(p)))
    );
    const filter = ctx.json?.filter as string | undefined;
    const result = extractMix(p, outDir, filter);
    sendJson(ctx.res, 200, { ok: true, ...result });
  },
  /**
   * 用全局文件名数据库（global mix database.dat）给 MIX 里只有 ID 的条目补名字。
   *
   * 参数：
   *   path         MIX 文件路径
   *   globalDb     可选：global mix database.dat 的路径
   *                （不给就从游戏目录里自动找；再找不到就报错并说明怎么配）
   *
   * 说明：MIX 只存 32 位哈希 ID，不存文件名。
   * 有 LMD 的包能直接还原；没 LMD 的只能靠全局库反查。
   */
  'POST /api/mix/lookup-names': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const mix = parseMixFile(p);
    const files = mix.files || [];
    const named = files.filter((f) => !!f.name).length;

    // 已经全有名字，直接返回
    if (named === files.length && files.length > 0) {
      sendJson(ctx.res, 200, {
        ok: true,
        alreadyComplete: true,
        total: files.length,
        matched: named,
        files: files.map((f) => ({
          idHex: '0x' + (f.id >>> 0).toString(16).padStart(8, '0'),
          name: f.name,
          source: 'lmd',
        })),
      });
      return;
    }

    // 找全局库
    let dbPath = ctx.json?.globalDb ? mustPath(ctx.json.globalDb) : '';
    if (!dbPath) {
      // 1) 用户配置里记过的
      const saved = loadUserConfig();
      if (saved.globalDb && existsSync(saved.globalDb)) {
        dbPath = saved.globalDb;
      }
    }
    if (!dbPath) {
      // 2) 常见位置直接找（游戏目录 / 项目根 / out / 上一级）
      const cfg = ctx.config;
      const dirs = [cfg?.gameDir, PROJECT_ROOT, join(PROJECT_ROOT, 'out'), join(PROJECT_ROOT, '..')].filter(Boolean);
      for (const d of dirs) {
        const cand = join(String(d), 'global mix database.dat');
        if (existsSync(cand)) { dbPath = cand; break; }
      }
    }
    if (!dbPath) {
      // 3) 递归搜索：用户目录下的工具箱（XCC 之类），限深度 4、限数量
      dbPath = findGlobalMixDatabase([
        String(ctx.config?.gameDir || ''),
        'D:/xlzj',
        'D:/lijia',
        join(PROJECT_ROOT, '..'),
      ].filter(Boolean), 4);
    }
    if (!dbPath) {
      throw new Error(
        '找不到 global mix database.dat。' + '\n' +
        '这个文件是 XCC 自带的全局文件名库（约 400 KB ~ 2 MB），请：' + '\n' +
        '  1) 在「设置 → 目录」里把它配进来（推荐，配一次就行），或' + '\n' +
        '  2) 请求时带 globalDb: "你的路径/global mix database.dat"'
      );
    }

    const nameMap = loadMixNameMap(dbPath, 'ra2');
    let matched = 0;
    const out = files.map((f) => {
      if (f.name) return { idHex: '0x' + (f.id >>> 0).toString(16).padStart(8, '0'), name: f.name, source: 'lmd' };
      const guess = nameMap.get(f.id >>> 0);
      if (guess) { matched++; return { idHex: '0x' + (f.id >>> 0).toString(16).padStart(8, '0'), name: guess, source: 'global' }; }
      return { idHex: '0x' + (f.id >>> 0).toString(16).padStart(8, '0'), name: null, source: 'none' };
    });

    sendJson(ctx.res, 200, {
      ok: true,
      alreadyComplete: false,
      total: files.length,
      matched: named + matched,
      fromLmd: named,
      fromGlobal: matched,
      globalDb: dbPath,
      files: out,
    });
  },
  'POST /api/mix/create': (ctx) => {
    const outPath = String(ctx.json?.outPath ?? join(PROJECT_ROOT, 'out', 'mix', 'created.mix'));
    const files = (ctx.json?.files ?? []) as Array<{ name: string; path: string }>;
    if (!Array.isArray(files) || files.length === 0) throw new Error('需要 files: [{name, path}]');
    const payload = files.map((f) => {
      if (!f.name || !f.path) throw new Error('每个文件需要 name 与 path');
      return { name: f.name, data: readFileSync(mustPath(f.path)) };
    });
    const buf = createMixArchive(payload, {
      includeLmd: ctx.json?.includeLmd !== false,
      checksum: ctx.json?.checksum === true,
    });
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, buf);
    sendJson(ctx.res, 200, { ok: true, outPath, fileCount: payload.length, size: buf.length });
  },

  // ---- 单位配置（art.ini 段） ----

  /**
   * 生成 art.ini 单位段（外观配置）。
   * 依据 OpenTS 文档 + 本地 artmo.ini 实测：Voxel=yes 会加载 <ImageID>.VXL/.HVA，
   * 有炮塔时还要求 <ImageID>TUR 与 <ImageID>BARL 成对存在（缺 HVA 引擎会连主模型一起丢弃）。
   */
  'POST /api/unit/art-ini': (ctx) => {
    const imageId = String(ctx.json?.imageId ?? '').trim();
    if (!imageId) throw new Error('缺少 imageId（单位/图像 ID，例如 MYTANK）');
    if (!/^[A-Za-z0-9_\-]+$/.test(imageId)) {
      throw new Error('imageId 只能包含字母、数字、下划线、连字符');
    }
    const hasTurret = ctx.json?.turret === true;
    const remapable = ctx.json?.remapable !== false;
    const turretOffset = Number(ctx.json?.turretOffset ?? 0) | 0;
    const flhIn = Array.isArray(ctx.json?.primaryFireFLH) ? (ctx.json.primaryFireFLH as unknown[]) : [200, 0, 80];
    const flh = [0, 1, 2].map((i) => {
      const n = Number(flhIn[i] ?? 0);
      return Number.isFinite(n) ? Math.round(n) : 0;
    });
    const cameo = String(ctx.json?.cameoPCX ?? '').trim();
    const cameoAlt = String(ctx.json?.altCameoPCX ?? '').trim();
    // 受损火焰位置：可由用户显式给出，或根据 VXL 包围盒自动估算
    let fireOffsets: number[][] = [];
    if (Array.isArray(ctx.json?.damageFireOffsets)) {
      fireOffsets = (ctx.json.damageFireOffsets as unknown[]).slice(0, 4).map((pair) => {
        const arr = Array.isArray(pair) ? pair : [];
        return [Math.round(Number(arr[0]) || 0), Math.round(Number(arr[1]) || 0)];
      });
    } else if (ctx.json?.autoDamageFire === true && ctx.json?.vxlPath) {
      try {
        fireOffsets = estimateDamageFireOffsets(mustPath(ctx.json.vxlPath));
      } catch {
        fireOffsets = [];
      }
    }

    // 若给了 VXL，用它的 section 名做注释（帮助用户核对 HVA 是否配套）
    let sectionNames: string[] = [];
    if (ctx.json?.vxlPath) {
      try {
        const vxl = parseVxlFile(mustPath(ctx.json.vxlPath));
        sectionNames = vxl.sections.map((sec) => sec.header.name);
      } catch {
        /* VXL 读不到不影响生成 */
      }
    }

    const lines: string[] = [];
    lines.push(`; ===== 红警2素材工坊 生成 =====`);
    lines.push(`; 单位/图像 ID：${imageId}`);

    // ---- 动画段模式（SHP 动画对象：特效、爆炸、能量场等） ----
    const mode = String(ctx.json?.mode ?? 'unit').toLowerCase();
    if (mode === 'anim') {
      const imageBase = String(ctx.json?.imageBase ?? imageId).trim();
      const rate = Number(ctx.json?.rate ?? 0) | 0;
      const translucency = Number(ctx.json?.translucency ?? 0) | 0;
      const translucent = ctx.json?.translucent === true;
      const customPalette = String(ctx.json?.customPalette ?? '').trim();
      const alphaImage = String(ctx.json?.alphaImage ?? '').trim();
      const layer = String(ctx.json?.layer ?? '').trim();
      lines.push('; 动画对象段（需在 art.ini 里，用 Image= 指向实际 SHP 文件名）');
      lines.push('');
      lines.push(`[${imageId}]`);
      if (imageBase) lines.push(`Image=${imageBase}`);
      if (rate > 0) lines.push(`Rate=${rate}`);
      if (layer) lines.push(`Layer=${layer}`);
      if (translucent) lines.push('Translucent=yes');
      if (translucency > 0) lines.push(`Translucency=${translucency}`);
      if (customPalette) lines.push(`CustomPalette=${customPalette}`);
      if (alphaImage) lines.push(`AlphaImage=${alphaImage}`);
      if (ctx.json?.normalized === true) lines.push('Normalized=yes');
      if (ctx.json?.useNormalLight === true) lines.push('UseNormalLight=yes');
      lines.push('');
      lines.push('; 说明：Translucency=25 表示 25% 不透明度；AlphaImage 指向配套的 Alpha SHP（不含扩展名）');
      lines.push(';       CustomPalette 需要 Ares/Phobos 支持；原版游戏请用全局调色板');
      const text = lines.join('\n') + '\n';
      let outPath = '';
      if (ctx.json?.outPath) {
        outPath = normalizeOutputPath(ctx.json.outPath, '.ini');
        ensureParentDir(outPath);
        writeFileSync(outPath, text, 'utf8');
      }
      sendJson(ctx.res, 200, {
        ok: true,
        mode: 'anim',
        text,
        path: outPath || undefined,
        imageId,
        hint: '把这段追加到 art(md).ini；rules(md).ini 里通过武器/弹头/建筑动画引用这个动画。',
      });
      return;
    }

    // ---- 单位段模式（VXL 单位） ----
    lines.push(`; 需要的文件（.vxl 与 .hva 必须成对，缺任意一个模型都不显示）：`);
    lines.push(`;   ${imageId}.vxl + ${imageId}.hva`);
    if (hasTurret) {
      lines.push(`;   ${imageId}TUR.vxl + ${imageId}TUR.hva      （炮塔）`);
      lines.push(`;   ${imageId}BARL.vxl + ${imageId}BARL.hva    （炮管）`);
    }
    if (sectionNames.length) {
      lines.push(`; VXL section（HVA 里必须同名）：${sectionNames.join(', ')}`);
    }
    lines.push('');
    lines.push(`[${imageId}]`);
    lines.push('Voxel=yes');
    if (remapable) lines.push('Remapable=yes');
    if (turretOffset !== 0) lines.push(`TurretOffset=${turretOffset}`);
    if (flh.some((n) => n !== 0)) {
      lines.push(`PrimaryFireFLH=${flh[0]},${flh[1]},${flh[2]}`);
    }
    if (cameo) lines.push(`CameoPCX=${cameo}`);
    if (cameoAlt) lines.push(`AltCameoPCX=${cameoAlt}`);
    if (fireOffsets.length) {
      lines.push('');
      lines.push('; 受损起火位置（建筑 HP<50% 时播放火焰动画的屏幕偏移，像素；按 VXL 包围盒估算，需微调）');
      fireOffsets.forEach((pair, i) => {
        lines.push(`DamageFireOffset${i}=${pair[0]},${pair[1]}`);
      });
    }
    const text = lines.join('\n') + '\n';

    let outPath = '';
    if (ctx.json?.outPath) {
      outPath = normalizeOutputPath(ctx.json.outPath, '.ini');
      ensureParentDir(outPath);
      writeFileSync(outPath, text, 'utf8');
    }
    sendJson(ctx.res, 200, {
      ok: true,
      text,
      path: outPath || undefined,
      imageId,
      turret: hasTurret,
      sectionNames,
      hint: '把这段追加到 art(md).ini 末尾；rules(md).ini 里还需有同名单位定义（Image= 可省略）。',
    });
  },

  // ---- VPL 光照 ----
  'POST /api/vpl/info': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const vpl = parseVplFile(p);
    sendJson(ctx.res, 200, {
      path: p,
      header: Array.from(vpl.header),
      startPaletteRemap: vplStartPaletteRemap(vpl),
      endPaletteRemap: vplEndPaletteRemap(vpl),
      palette: Array.from({ length: 256 }, (_, i) => paletteColor(vpl, i)),
      sectors: 32,
      neutralSector: 8,
      remapSample: Array.from({ length: 4 }, (_, s) => ({
        sector: s * 8,
        mapping: Array.from({ length: 16 }, (_, c) => applyVpl(vpl, s * 8, c)),
      })),
    });
  },
  'POST /api/vpl/save': (ctx) => {
    const p = String(ctx.json?.path ?? '');
    if (!p) throw new Error('缺少 path');
    let vpl: Vpl;
    if (ctx.json?.paletteBase64 && ctx.json?.remapBase64) {
      vpl = createEmptyVpl();
      const pal = Buffer.from(String(ctx.json.paletteBase64), 'base64');
      const remap = Buffer.from(String(ctx.json.remapBase64), 'base64');
      if (pal.length !== 768) throw new Error(`palette 长度应为 768，实际 ${pal.length}`);
      if (remap.length !== 8192) throw new Error(`remap 长度应为 8192，实际 ${remap.length}`);
      vpl.palette = new Uint8Array(pal);
      vpl.remap = new Uint8Array(remap);
    } else if (ctx.json?.header && ctx.json?.palette && ctx.json?.remap) {
      vpl = {
        header: Uint32Array.from(ctx.json.header as number[]),
        palette: Uint8Array.from(ctx.json.palette as number[]),
        remap: Uint8Array.from(ctx.json.remap as number[]),
      } as Vpl;
    } else {
      throw new Error('需要 paletteBase64+remapBase64 或 header+palette+remap');
    }
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, encodeVpl(vpl));
    sendJson(ctx.res, 200, { ok: true, path: p, bytes: 8976 });
  },

  // ---- CSF 字符串表（界面 / 任务文本） ----
  /**
   * 读取 CSF 概要。
   *
   * 参数：path（CSF 路径）、sampleSize（返回几条样本，默认 20）
   * 返回：版本 / 语言 / 条目统计 / 样本条目 + 可用接口提示
   */
  'POST /api/csf/info': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const csf = parseCsfFile(p);
    const stats = csfStats(csf);
    const sampleSize = Math.max(0, Math.min(500, Number(ctx.json?.sampleSize ?? 20)));
    sendJson(ctx.res, 200, {
      path: p,
      size: statSync(p).size,
      version: csf.version,
      language: csf.language,
      languageName: csfLanguageName(csf.language),
      ...stats,
      // 按标签前缀分的「类型」（MSG / NAME / STT …），供界面左侧分类列使用
      groups: csfGroups(csf),
      sample: csf.entries.slice(0, sampleSize).map((e) => ({
        label: e.label,
        text: e.text.length > 200 ? e.text.slice(0, 200) + '…' : e.text,
        textLength: e.text.length,
        hasExtra: e.extra !== null,
      })),
      hint: '用 /api/csf/list 分页浏览（可带 group 只看某一类），/api/csf/apply 覆写或新增，/api/csf/save 整表写回。',
    });
  },
  /** 分页 / 搜索列出条目（可按「类型」过滤） */
  'POST /api/csf/list': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const csf = parseCsfFile(p);
    const keyword = String(ctx.json?.keyword ?? '');
    const inWhat = String(ctx.json?.in ?? '');
    const group = String(ctx.json?.group ?? '').trim().toUpperCase();
    const offset = Math.max(0, Number(ctx.json?.offset ?? 0));
    const limit = Math.max(1, Math.min(5000, Number(ctx.json?.limit ?? 100)));
    const kw = keyword.toLowerCase();
    const pool = csf.entries.filter((e) => {
      if (group && csfGroupOf(e.label) !== group) return false;
      if (!kw) return true;
      const inLabel = inWhat !== 'text' && e.label.toLowerCase().includes(kw);
      const inText = inWhat !== 'label' && e.text.toLowerCase().includes(kw);
      return inLabel || inText;
    });
    sendJson(ctx.res, 200, {
      path: p,
      total: pool.length,
      fileEntries: csf.entries.length,
      offset,
      limit,
      group: group || null,
      entries: pool.slice(offset, offset + limit).map((e, i) => ({
        index: offset + i,
        label: e.label,
        text: e.text,
        textLength: e.text.length,
        group: csfGroupOf(e.label),
        hasExtra: e.extra !== null,
      })),
    });
  },
  /** 按标签取文本（单个或批量；`missing` 会列出来） */
  'POST /api/csf/get': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const csf = parseCsfFile(p);
    const labels: string[] = Array.isArray(ctx.json?.labels)
      ? (ctx.json!.labels as unknown[]).map((x) => String(x))
      : ctx.json?.label !== undefined
        ? [String(ctx.json.label)]
        : [];
    if (labels.length === 0) throw new Error('缺少 label 或 labels');
    const entries = labels.map((label) => {
      const e = csf.entries.find((x) => x.label === label);
      return e ? { label, found: true, text: e.text, extra: e.extra ?? undefined } : { label, found: false };
    });
    sendJson(ctx.res, 200, {
      path: p,
      found: entries.filter((x) => x.found).length,
      missing: entries.filter((x) => !x.found).map((x) => x.label),
      entries,
    });
  },
  /**
   * 批量改写：**有则覆写、无则追加、可删除**，然后落盘。
   *
   * 参数：
   *   path       源 CSF
   *   changes    [{ label, text }] 或 [{ label, delete: true }]
   *   outPath    另存路径；省略则就地覆盖
   *   backup     true = 就地覆盖前把原文件备份到 out/csf-backup/
   *
   * 这是「读取并覆写（添加）」的主入口。
   */
  'POST /api/csf/apply': (ctx) => {
    const src = mustPath(ctx.json?.path);
    const raw = ctx.json?.changes;
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new Error('changes 必须是非空数组：[{ label, text }] 或 [{ label, delete: true }]');
    }
    const changes = (raw as unknown[]).map((item) => {
      const o = item as Record<string, unknown>;
      return {
        label: String(o.label ?? ''),
        text: o.text === undefined ? undefined : String(o.text),
        delete: o.delete === true,
        // 改名：把表里的 renameFrom 改成 label（界面在名称被改动时自动带上）
        renameFrom: o.renameFrom === undefined || o.renameFrom === null ? undefined : String(o.renameFrom),
      };
    });
    for (const c of changes) {
      if (!c.label) throw new Error('changes 里有条目缺少 label');
      if (!c.delete && c.text === undefined) throw new Error(`标签 ${c.label} 既没 text 也没 delete`);
    }
    const csf = parseCsfFile(src);
    // 先处理改名（原地换标签，保持条目位置），再按新标签覆写文本
    let renamed = 0;
    for (const c of changes) {
      if (!c.renameFrom || c.delete || c.renameFrom === c.label) continue;
      if (csfHas(csf, c.label)) {
        throw new Error(`标签「${c.label}」已存在，不能改名成它`);
      }
      const idx = csfIndexOf(csf, c.renameFrom);
      if (idx >= 0) {
        csf.entries[idx].label = c.label;
        renamed++;
      }
    }
    const r = csfApplyBatch(
      csf,
      changes.map((c) => ({ label: c.label, text: c.text, delete: c.delete }))
    );
    const outPath = ctx.json?.outPath ? normalizeOutputPath(ctx.json.outPath, '.csf') : src;
    let backupPath: string | undefined;
    if (outPath === src && ctx.json?.backup === true) {
      const dir = join(PROJECT_ROOT, 'out', 'csf-backup');
      mkdirSync(dir, { recursive: true });
      backupPath = join(dir, basename(src).replace(/\.csf$/i, '') + '.' + Date.now() + '.csf');
      writeFileSync(backupPath, readFileSync(src));
    }
    ensureParentDir(outPath);
    saveCsfFile(outPath, csf);
    sendJson(ctx.res, 200, {
      ok: true,
      path: outPath,
      wroteInPlace: outPath === src,
      backupPath,
      created: r.created,
      replaced: r.replaced,
      deleted: r.deleted,
      missing: r.missing,
      renamed,
      entries: csf.entries.length,
      details: r.details,
      hint: `新增 ${r.created} / 覆写 ${r.replaced} / 删除 ${r.deleted}` +
        (renamed ? ` / 改名 ${renamed}` : '') +
        (r.missing ? ` / 未找到 ${r.missing}` : ''),
    });
  },
  /** 整表覆盖写回（entries 为完整列表，顺序即写入顺序） */
  'POST /api/csf/save': (ctx) => {
    const src = String(ctx.json?.path ?? '');
    if (!src) throw new Error('缺少 path');
    const raw = ctx.json?.entries;
    if (!Array.isArray(raw)) throw new Error('entries 必须是数组：[{ label, text, extra? }]');
    const base = existsSync(src) ? parseCsfFile(mustPath(src)) : createEmptyCsf(Number(ctx.json?.language ?? 0));
    const next = {
      ...base,
      entries: (raw as unknown[]).map((item) => {
        const o = item as Record<string, unknown>;
        return {
          label: String(o.label ?? ''),
          text: String(o.text ?? ''),
          extra: o.extra === undefined || o.extra === null ? null : String(o.extra),
          nullTerminated: o.nullTerminated === true,
        };
      }),
    };
    const outPath = ctx.json?.outPath ? normalizeOutputPath(ctx.json.outPath, '.csf') : mustPath(src);
    ensureParentDir(outPath);
    saveCsfFile(outPath, next);
    sendJson(ctx.res, 200, { ok: true, path: outPath, entries: next.entries.length, bytes: statSync(outPath).size });
  },
  /** 新建空表（或带初始条目） */
  'POST /api/csf/new': (ctx) => {
    const outPath = normalizeOutputPath(ctx.json?.outPath, '.csf');
    const language = Math.max(0, Math.min(9, Number(ctx.json?.language ?? 0)));
    const csf = createEmptyCsf(language);
    const raw = ctx.json?.entries;
    if (Array.isArray(raw)) {
      for (const item of raw as unknown[]) {
        const o = item as Record<string, unknown>;
        csfSet(csf, String(o.label ?? ''), String(o.text ?? ''));
      }
    }
    ensureParentDir(outPath);
    saveCsfFile(outPath, csf);
    sendJson(ctx.res, 200, {
      ok: true,
      path: outPath,
      language,
      languageName: csfLanguageName(language),
      entries: csf.entries.length,
    });
  },
  /** 导出 JSON（整表翻译用） */
  'POST /api/csf/export-json': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const csf = parseCsfFile(p);
    const json = csfToJson(csf);
    const outPath = ctx.json?.outPath
      ? normalizeOutputPath(ctx.json.outPath, '.json')
      : join(PROJECT_ROOT, 'out', 'csf-backup', basename(p).replace(/\.csf$/i, '') + '.json');
    ensureParentDir(outPath);
    writeFileSync(outPath, JSON.stringify(json, null, 2), 'utf8');
    sendJson(ctx.res, 200, { ok: true, path: outPath, count: json.count, languageName: json.languageName });
  },
  /** 从 JSON 生成 CSF（export-json 的逆操作） */
  'POST /api/csf/import-json': (ctx) => {
    const outPath = normalizeOutputPath(ctx.json?.outPath, '.csf');
    const obj = ctx.json?.json ?? (ctx.json?.jsonPath ? JSON.parse(readFileSync(mustPath(ctx.json.jsonPath), 'utf8')) : null);
    if (!obj) throw new Error('需要 json（对象）或 jsonPath（文件路径）');
    const csf = csfFromJson(obj as Parameters<typeof csfFromJson>[0]);
    ensureParentDir(outPath);
    saveCsfFile(outPath, csf);
    sendJson(ctx.res, 200, { ok: true, path: outPath, entries: csf.entries.length, language: csf.language });
  },
  /** 对比两张表 */
  'POST /api/csf/diff': (ctx) => {
    const a = parseCsfFile(mustPath(ctx.json?.pathA));
    const b = parseCsfFile(mustPath(ctx.json?.pathB));
    const d = csfDiff(a, b);
    const limit = Math.max(1, Math.min(2000, Number(ctx.json?.limit ?? 200)));
    sendJson(ctx.res, 200, {
      pathA: mustPath(ctx.json?.pathA),
      pathB: mustPath(ctx.json?.pathB),
      onlyInA: d.onlyInA.length,
      onlyInB: d.onlyInB.length,
      changed: d.changed.length,
      same: d.same,
      onlyInALabels: d.onlyInA.slice(0, limit),
      onlyInBLabels: d.onlyInB.slice(0, limit),
      changedSample: d.changed.slice(0, limit),
    });
  },
  /** 用另一张表覆盖（汉化补丁） */
  'POST /api/csf/merge': (ctx) => {
    const basePath = mustPath(ctx.json?.basePath);
    const overlayPath = mustPath(ctx.json?.overlayPath);
    const base = parseCsfFile(basePath);
    const overlay = parseCsfFile(overlayPath);
    const r = csfMerge(base, overlay, { skipIdentical: ctx.json?.keepIdentical !== true });
    const outPath = ctx.json?.outPath ? normalizeOutputPath(ctx.json.outPath, '.csf') : basePath;
    ensureParentDir(outPath);
    saveCsfFile(outPath, base);
    sendJson(ctx.res, 200, {
      ok: true,
      path: outPath,
      wroteInPlace: outPath === basePath,
      added: r.added,
      replaced: r.replaced,
      unchanged: r.unchanged,
      entries: base.entries.length,
      addedLabels: r.addedLabels.slice(0, 200),
      replacedLabels: r.replacedLabels.slice(0, 200),
    });
  },

  /** 新建空 VXL（默认单 section "Body"） */
  'POST /api/vxl/new': (ctx) => {
    const outPath = normalizeOutputPath(ctx.json?.outPath, '.vxl');
    const w = Number(ctx.json?.width ?? 32);
    const h = Number(ctx.json?.height ?? 32);
    const d = Number(ctx.json?.depth ?? 16);
    if (!(w > 0 && h > 0 && d > 0)) throw new Error('尺寸必须为正整数');
    if (w > 255 || h > 255 || d > 255) throw new Error('VXL 单节尺寸上限 255');
    const name = String(ctx.json?.name ?? 'Body');
    const section = createEmptyVxlSection(name, w, h, d);
    const vxl: Vxl = {
      sections: [section],
      startPaletteRemap: Number(ctx.json?.startPaletteRemap ?? 16),
      endPaletteRemap: Number(ctx.json?.endPaletteRemap ?? 31),
      paletteData: new Uint8Array(768),
      tailerVariant: 'compact',
    };
    ensureParentDir(outPath);
    saveVxlFile(outPath, vxl);
    sendJson(ctx.res, 200, { ok: true, path: outPath, sections: 1, size: { x: w, y: h, z: d } });
  },
  /** 读取某 section 的体素网格（base64，供 UI 编辑） */
  'POST /api/vxl/grid': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const vxl = parseVxlFile(p);
    const si = Number(ctx.json?.section ?? 0);
    const s = vxl.sections[si];
    if (!s) throw new Error(`section 越界: ${si}`);
    sendJson(ctx.res, 200, {
      section: si,
      name: s.header.name,
      xSize: s.grid.xSize,
      ySize: s.grid.ySize,
      zSize: s.grid.zSize,
      used: Buffer.from(s.grid.used).toString('base64'),
      colours: Buffer.from(s.grid.colours).toString('base64'),
      normals: Buffer.from(s.grid.normals).toString('base64'),
    });
  },
  /**
   * 扩大体素网格（原体素按偏移贴到新网格里）
   *
   * 参数：
   *   path       原 VXL
   *   section    段索引（默认 0）
   *   x / y / z  新网格尺寸（不传则保持原值）
   *   offsetX / offsetY / offsetZ  原内容贴到新网格的位置（默认居中）
   *   outPath    输出路径（留空则覆盖原文件）
   *
   * 用途：给模型加「底座/炮管/挂件」时，原来的网格往往刚好贴边，先扩一圈再画
   */
  'POST /api/vxl/expand': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const vxl = parseVxlFile(p);
    const si = Number(ctx.json?.section ?? 0);
    const sec = vxl.sections[si];
    if (!sec) throw new Error(`section 越界: ${si}`);
    const g = sec.grid;

    const newX = Math.max(1, Math.round(Number(ctx.json?.x ?? g.xSize)));
    const newY = Math.max(1, Math.round(Number(ctx.json?.y ?? g.ySize)));
    const newZ = Math.max(1, Math.round(Number(ctx.json?.z ?? g.zSize)));
    if (newX > 512 || newY > 512 || newZ > 512) throw new Error('网格尺寸过大（上限 512）');

    const dx = Math.round(Number(ctx.json?.offsetX ?? Math.floor((newX - g.xSize) / 2)));
    const dy = Math.round(Number(ctx.json?.offsetY ?? Math.floor((newY - g.ySize) / 2)));
    const dz = Math.round(Number(ctx.json?.offsetZ ?? Math.floor((newZ - g.zSize) / 2)));

    const total = newX * newY * newZ;
    const used = new Uint8Array(total);
    const colours = new Uint8Array(total);
    const normals = new Uint8Array(total);
    let moved = 0;

    for (let z = 0; z < g.zSize; z++) {
      for (let y = 0; y < g.ySize; y++) {
        for (let x = 0; x < g.xSize; x++) {
          const oi = (z * g.ySize + y) * g.xSize + x;
          if (!g.used[oi]) continue;
          const nx = x + dx;
          const ny = y + dy;
          const nz = z + dz;
          if (nx < 0 || nx >= newX || ny < 0 || ny >= newY || nz < 0 || nz >= newZ) continue;
          const ni = (nz * newY + ny) * newX + nx;
          used[ni] = 1;
          colours[ni] = g.colours[oi];
          normals[ni] = g.normals[oi];
          moved++;
        }
      }
    }

    const newGrid = { xSize: newX, ySize: newY, zSize: newZ, used, colours, normals };
    // tailer 里也存了 xSize/ySize/zSize（encodeVxl 从 tailer 读），必须一起改
    const newTailer = { ...sec.tailer, xSize: newX, ySize: newY, zSize: newZ };
    const sections = vxl.sections.map((s, i) => (i === si ? { ...s, grid: newGrid, tailer: newTailer } : s));
    // 默认不覆盖原文件
    let outPath: string;
    if (ctx.json?.outPath) {
      outPath = normalizeOutputPath(String(ctx.json.outPath), '.vxl');
    } else if (ctx.json?.overwrite === true) {
      outPath = p;
    } else {
      outPath = normalizeOutputPath(p.replace(/\.vxl$/i, '') + '-expanded.vxl', '.vxl');
    }
    ensureParentDir(outPath);
    writeFileSync(outPath, encodeVxl({ ...vxl, sections }));
    sendJson(ctx.res, 200, {
      ok: true,
      outPath,
      section: si,
      name: sec.header.name,
      from: { x: g.xSize, y: g.ySize, z: g.zSize },
      to: { x: newX, y: newY, z: newZ },
      offset: { x: dx, y: dy, z: dz },
      voxelsMoved: moved,
    });
  },
  /** 体素编辑（批量、原子；成功后写回文件） */
  'POST /api/vxl/edit': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const vxl = parseVxlFile(p);
    const ops = ctx.json?.ops;
    if (!Array.isArray(ops) || ops.length === 0) throw new Error('ops 必须是非空数组');
    const sectionAt = (i: unknown) => {
      const idx = Number(i ?? 0);
      const s = vxl.sections[idx];
      if (!s) throw new Error(`section 越界: ${idx}`);
      return s;
    };
    const check = (v: unknown, max: number, what: string) => {
      const n = Number(v);
      if (!(Number.isInteger(n) && n >= 0 && n < max)) throw new Error(`${what} 越界: ${v}（范围 0..${max - 1}）`);
      return n;
    };
    for (const op of ops) {
      switch (op?.op) {
        case 'setVoxel': {
          const s = sectionAt(op.section);
          const x = check(op.x, s.grid.xSize, 'x');
          const y = check(op.y, s.grid.ySize, 'y');
          const z = check(op.z, s.grid.zSize, 'z');
          const o = (z * s.grid.ySize + y) * s.grid.xSize + x;
          s.grid.colours[o] = Number(op.colour ?? 0) & 0xff;
          s.grid.normals[o] = Number(op.normal ?? 0) & 0xff;
          s.grid.used[o] = 1;
          break;
        }
        case 'clearVoxel': {
          const s = sectionAt(op.section);
          const x = check(op.x, s.grid.xSize, 'x');
          const y = check(op.y, s.grid.ySize, 'y');
          const z = check(op.z, s.grid.zSize, 'z');
          s.grid.used[(z * s.grid.ySize + y) * s.grid.xSize + x] = 0;
          break;
        }
        case 'fillBox': {
          const s = sectionAt(op.section);
          const x0 = check(op.x0, s.grid.xSize, 'x0');
          const x1 = check(op.x1, s.grid.xSize, 'x1');
          const y0 = check(op.y0, s.grid.ySize, 'y0');
          const y1 = check(op.y1, s.grid.ySize, 'y1');
          const z0 = check(op.z0, s.grid.zSize, 'z0');
          const z1 = check(op.z1, s.grid.zSize, 'z1');
          const colour = Number(op.colour ?? 0) & 0xff;
          const normal = Number(op.normal ?? 0) & 0xff;
          for (let z = Math.min(z0, z1); z <= Math.max(z0, z1); z++) {
            for (let y = Math.min(y0, y1); y <= Math.max(y0, y1); y++) {
              for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x++) {
                const o = (z * s.grid.ySize + y) * s.grid.xSize + x;
                s.grid.colours[o] = colour;
                s.grid.normals[o] = normal;
                s.grid.used[o] = 1;
              }
            }
          }
          break;
        }
        case 'addSection': {
          const sec = createEmptyVxlSection(
            String(op.name ?? 'Section'),
            Number(op.x ?? 32),
            Number(op.y ?? 32),
            Number(op.z ?? 16)
          );
          sec.header.number = vxl.sections.length;
          vxl.sections.push(sec);
          break;
        }
        case 'deleteSection': {
          if (vxl.sections.length <= 1) throw new Error('至少保留 1 个 section');
          vxl.sections.splice(check(op.section, vxl.sections.length, 'section'), 1);
          break;
        }
        case 'renameSection': {
          sectionAt(op.section).header.name = String(op.name ?? '').slice(0, 15);
          break;
        }
        case 'setPaletteRemap': {
          vxl.startPaletteRemap = Number(op.start ?? 16) & 0xff;
          vxl.endPaletteRemap = Number(op.end ?? 31) & 0xff;
          break;
        }
        default:
          throw new Error(`未知 op: ${op?.op}`);
      }
    }
    ensureParentDir(p);
    saveVxlFile(p, vxl);
    sendJson(ctx.res, 200, { ok: true, sections: vxl.sections.length });
  },
  /** 另存为：把当前 VXL 复制到新路径（不改变原文件） */
  'POST /api/vxl/save-as': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const outPath = normalizeOutputPath(ctx.json?.outPath, '.vxl');
    const vxl = parseVxlFile(p);
    ensureParentDir(outPath);
    saveVxlFile(outPath, vxl);
    sendJson(ctx.res, 200, {
      ok: true,
      path: outPath,
      sections: vxl.sections.length,
      bytes: readFileSync(outPath).length,
    });
  },
  'POST /api/hva/info': (ctx) => {
    const p = mustPath(ctx.json?.path);
    const hva = parseHvaFile(p);
    sendJson(ctx.res, 200, {
      frameCount: hva.frames.length,
      sectionNames: hva.sectionNames,
      frames: hva.frames.map((f) => f.matrices),
    });
  },

  // ---- 样本扫描（给 UI 用）----

  /** 保存 HVA（整体覆盖写入：sectionNames + 所有帧的 12 元素矩阵） */
  'POST /api/hva/save': (ctx) => {
    const raw = String(ctx.json?.path ?? '').trim();
    if (!raw) throw new Error('缺少 path');
    const target = normalizeOutputPath(raw, '.hva');
    const sectionNames = Array.isArray(ctx.json?.sectionNames) ? (ctx.json.sectionNames as unknown[]).map(String) : [];
    const framesIn = Array.isArray(ctx.json?.frames) ? (ctx.json.frames as unknown[]) : [];
    if (!sectionNames.length) throw new Error('sectionNames 不能为空');
    if (!framesIn.length) throw new Error('frames 不能为空');
    const frames = framesIn.map((f) => {
      const fr = f as { matrices?: unknown };
      const mats = Array.isArray(fr?.matrices) ? (fr.matrices as unknown[]) : [];
      if (mats.length !== sectionNames.length) {
        throw new Error(`每帧需要 ${sectionNames.length} 个矩阵，实际 ${mats.length}`);
      }
      return {
        matrices: mats.map((m) => {
          const arr = Array.isArray(m) ? (m as unknown[]).map(Number) : [];
          if (arr.length !== 12) throw new Error(`每个矩阵需要 12 个数字，实际 ${arr.length}`);
          if (arr.some((n) => !Number.isFinite(n))) throw new Error('矩阵值必须是数字');
          return arr;
        }),
      };
    });
    const hva = { sectionNames, frames };
    ensureParentDir(target);
    saveHvaFile(target, hva);
    sendJson(ctx.res, 200, {
      ok: true,
      path: target,
      frames: frames.length,
      sections: sectionNames.length,
      bytes: statSync(target).size,
    });
  },
  /** HVA 另存为 */
  'POST /api/hva/save-as': (ctx) => {
    const raw = String(ctx.json?.path ?? '').trim();
    if (!raw) throw new Error('缺少 path');
    const src = mustPath(raw);
    const outPath = normalizeOutputPath(ctx.json?.outPath, '.hva');
    const hva = parseHvaFile(src);
    ensureParentDir(outPath);
    saveHvaFile(outPath, hva);
    sendJson(ctx.res, 200, { ok: true, path: outPath, bytes: statSync(outPath).size });
  },
  /**
   * 导出 HVA：默认基于 VXL 的 section 名生成「1 帧单位矩阵」的 HVA。
   * 游戏里 3D 单位需要 VXL + HVA 配套（HVA 定义每个 section 的位移/旋转），
   * 两个文件同名并一起放入游戏目录（或打进 MIX）。
   */
  'POST /api/hva/export': (ctx) => {
    const outPath = normalizeOutputPath(ctx.json?.outPath, '.hva');
    let names: string[] = [];
    if (ctx.json?.vxlPath) {
      const vxl = parseVxlFile(mustPath(ctx.json.vxlPath));
      names = vxl.sections.map((s) => s.header.name);
    } else if (Array.isArray(ctx.json?.sectionNames) && ctx.json.sectionNames.length) {
      names = ctx.json.sectionNames.map((n: unknown) => String(n));
    }
    if (!names.length) throw new Error('缺少 section 名（请指定 vxlPath 或 sectionNames）');
    const frameCount = Math.max(1, Math.min(4096, Number(ctx.json?.frameCount ?? 1)));
    const hva = createEmptyHva(names, frameCount);
    ensureParentDir(outPath);
    saveHvaFile(outPath, hva);
    sendJson(ctx.res, 200, {
      ok: true,
      path: outPath,
      sectionNames: names,
      frameCount,
      hint: 'HVA 与同名 VXL 配套：两个文件一起放进游戏目录（或打进 MIX），游戏用它们渲染 3D 单位。',
    });
  },
  'POST /api/scan': (ctx) => {
    const kinds: Record<string, string[]> = { shp: [], vxl: [], hva: [], pal: [], mix: [], vpl: [] };
    // CSF 默认不扫（纯文本表不算美术素材）；开启后仅用于 CSF 面板的文件浏览
    const withCsf = ctx.config.scanCsf === true;
    if (withCsf) kinds.csf = [];
    const seen = new Set<string>();

    const collect = (dir: string, depth: number) => {
      if (!dir || !existsSync(dir)) return;
      walkFiles(dir, (f) => {
        const ext = extname(f).toLowerCase().slice(1);
        if (!kinds[ext]) return;
        const key = f.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        kinds[ext].push(f);
      }, depth);
    };

    // 1) 用户配置的素材目录
    for (const dir of ctx.config.sampleDirs || []) collect(dir, 3);

    // 2) 工具自己的产出目录（out/ 下按功能分的子目录）——用户导出的 SHP/VXL 都在这
    const outRoot = join(PROJECT_ROOT, 'out');
    if (existsSync(outRoot)) collect(outRoot, 2);

    // 3) 游戏目录（红警2 / Mental Omega 根目录）
    collect(ctx.config.gameDir || '', 1);

    // 4) 自带样本（开发版有 test/fixtures，打包版没有）
    collect(join(PROJECT_ROOT, 'test', 'fixtures'), 1);

    for (const k of Object.keys(kinds)) kinds[k] = kinds[k].slice(0, 200);
    sendJson(ctx.res, 200, { samples: kinds });
  },
};

// ---------------------------------------------------------------------------
// Cameo 参数解析
// ---------------------------------------------------------------------------

/** cameo 专用调色板：优先 RA2 的 cameo.pal，其次史前/内核目录，最后退到 unittem.pal */
function defaultCameoPalettePath(): string {
  const candidates = [
    join(PROJECT_ROOT, 'SHP', 'SHPBuilder', 'Palettes', 'RA2', 'cameo.pal'),
    join(PROJECT_ROOT, 'SHP', 'SHPShellExt', 'Palettes', 'RA2', 'cameo.pal'),
    join(PROJECT_ROOT, 'SHP', 'SHPBuilder', 'Palettes', 'TS', 'cameo.pal'),
    join(PROJECT_ROOT, 'VXL', 'vxlse', 'palettes', 'RA2', 'unittem.pal'),
  ];
  for (const p of candidates) if (existsSync(p)) return p;
  return '';
}

function normalizeCameoFormat(raw: unknown): 'shp' | 'pcx' {
  const s = String(raw ?? 'shp').trim().toLowerCase();
  if (s === '' || s === 'shp') return 'shp';
  if (s === 'pcx') return 'pcx';
  throw new Error(`不支持的 cameo 输出格式: ${s}（可选 shp / pcx）`);
}

function cameoCompressionFromJson(json: any): 0 | 1 | 2 | 3 {
  const n = Number(json?.compression ?? 3);
  if (n !== 0 && n !== 1 && n !== 2 && n !== 3) {
    throw new Error(`compression 只能是 0/1/2/3，实际 ${json?.compression}`);
  }
  // 原版 cameo 用 RLE-Zero；强制 3 以外的方式仅为兼容老工具
  return n as 0 | 1 | 2 | 3;
}

/** 把 JSON 里的颜色（#RGB / #RRGGBB / "r,g,b" / [r,g,b]）解析成 0..255 三元组 */
function parseColorArg(raw: unknown, field: string): [number, number, number] | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const clamp = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));
  if (Array.isArray(raw)) {
    if (raw.length < 3) throw new Error(`${field} 需要 3 个分量，实际 ${raw.length}`);
    const rgb = raw.slice(0, 3).map((v) => Number(v));
    if (!rgb.every((v) => Number.isFinite(v))) throw new Error(`${field} 含非数字分量`);
    return [clamp(rgb[0]), clamp(rgb[1]), clamp(rgb[2])];
  }
  const s = String(raw).trim();
  const hex = s.replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(hex)) {
    return [
      parseInt(hex[0] + hex[0], 16),
      parseInt(hex[1] + hex[1], 16),
      parseInt(hex[2] + hex[2], 16),
    ];
  }
  if (/^[0-9a-f]{6}$/i.test(hex)) {
    return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
  }
  const parts = s.split(',').map((x) => Number(x.trim()));
  if (parts.length === 3 && parts.every((v) => Number.isFinite(v))) {
    return [clamp(parts[0]), clamp(parts[1]), clamp(parts[2])];
  }
  throw new Error(`无法解析 ${field}: ${s}（用 #RRGGBB 或 [r,g,b]）`);
}

/** 构造 buildCameo 的选项，并校验枚举值 */
function cameoOptionsFromJson(json: any): CameoOptions {
  const pick = <T extends string>(raw: unknown, allowed: readonly T[], field: string, def: T): T => {
    if (raw === undefined || raw === null || raw === '') return def;
    const s = String(raw).trim().toLowerCase();
    if (!(allowed as readonly string[]).includes(s)) {
      throw new Error(`${field} 只能是 ${allowed.join(' / ')}，实际 ${s}`);
    }
    return s as T;
  };
  const num = (raw: unknown, field: string, def: number, min: number, max: number): number => {
    if (raw === undefined || raw === null || raw === '') return def;
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(`${field} 不是数字: ${raw}`);
    const v = Math.round(n);
    if (v < min || v > max) throw new Error(`${field} 超出范围 ${min}..${max}: ${v}`);
    return v;
  };

  const bgColor = parseColorArg(json?.bgColor, 'bgColor');
  const borderColor = parseColorArg(json?.borderColor, 'borderColor') ?? undefined;
  return {
    width: num(json?.width, 'width', CAMEO_WIDTH, 8, 256),
    height: num(json?.height, 'height', CAMEO_HEIGHT, 8, 256),
    fit: pick<CameoFit>(json?.fit, ['contain', 'cover', 'stretch'], 'fit', 'contain'),
    padding: num(json?.padding, 'padding', 1, 0, 32),
    bgColor,
    border: pick<CameoBorderStyle>(json?.border, ['none', 'line', 'bevel'], 'border', 'none'),
    borderColor,
    align: pick<CameoAlign>(json?.align, ['center', 'top', 'bottom'], 'align', 'center'),
    trim: json?.trim !== false,
    alphaThreshold: num(json?.alphaThreshold, 'alphaThreshold', 128, 1, 255),
  };
}

function defaultPalettePath(config: ServerConfig): string {
  // 候选顺序：工具自带 → 项目 fixtures → 游戏目录
  // （之前只找 VXL/vxlse 一处，打包版里那个目录不存在 → 回退全黑 → 渲染出来一片黑）
  const candidates = [
    join(PROJECT_ROOT, 'VXL', 'vxlse', 'palettes', 'RA2', 'unittem.pal'),
    join(PROJECT_ROOT, 'test', 'fixtures', 'unittem.pal'),
    join(PROJECT_ROOT, 'resources', 'app', 'test', 'fixtures', 'unittem.pal'),
    config.gameDir ? join(config.gameDir, 'unittem.pal') : '',
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return '';
}
/** RA2 玩家色表（与前端 web/js/codec.js 的 HOUSE_COLORS 保持一致） */
const HOUSE_COLOR_TABLE: Record<string, [number, number, number]> = {
  gold: [255, 215, 0], red: [255, 30, 30], blue: [40, 90, 255], green: [40, 200, 60],
  orange: [255, 140, 0], purple: [160, 60, 220], pink: [255, 120, 190], teal: [0, 200, 200],
  white: [245, 245, 245], gray: [150, 150, 150], black: [45, 45, 45], brown: [140, 90, 40],
  lime: [150, 255, 60], cyan: [0, 255, 255], magenta: [255, 0, 255], darkred: [140, 0, 0],
  darkblue: [0, 0, 150], olive: [120, 120, 0], navy: [0, 45, 95], maroon: [110, 30, 30],
};

/**
 * 把 RGBA 调色板的索引 16..31 替换成玩家色（RA2 的阵营重映射区间）。
 * 纯显示层：不改任何文件。
 */
function applyHouseColor(rgba: Uint8Array, colorKey: string | undefined, customRgb?: number[]): Uint8Array {
  if (!colorKey || colorKey === 'none') return rgba;
  let rgb: [number, number, number] | null = null;
  if (colorKey === 'custom') {
    if (Array.isArray(customRgb) && customRgb.length === 3) {
      rgb = [Number(customRgb[0]) | 0, Number(customRgb[1]) | 0, Number(customRgb[2]) | 0];
    }
  } else {
    rgb = HOUSE_COLOR_TABLE[colorKey] || null;
  }
  if (!rgb) return rgba;
  const out = new Uint8Array(rgba);
  for (let i = 0; i < 16; i++) {
    const t = i / 15;
    const l = 0.30 + t * 0.70;                    // 亮度 0.30 → 1.00
    const w = Math.max(0, (t - 0.75) / 0.25) * 0.15; // 最后几档往白偏
    const idx = 16 + i;
    const q = idx * 4;
    out[q] = Math.round(rgb[0] * l + 255 * w * (1 - l));
    out[q + 1] = Math.round(rgb[1] * l + 255 * w * (1 - l));
    out[q + 2] = Math.round(rgb[2] * l + 255 * w * (1 - l));
  }
  return out;
}

function defaultPalette(config: ServerConfig): Palette {
  const p = defaultPalettePath(config);
  if (p) return parsePalFile(p);
  // 全黑兜底
  const rgb6: Array<[number, number, number]> = [];
  for (let i = 0; i < 256; i++) rgb6.push([0, 0, 0]);
  return { raw: new Uint8Array(768), rgb6 };
}

function walkFiles(dir: string, cb: (f: string) => void, maxDepth = 2): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (maxDepth > 0) walkFiles(full, cb, maxDepth - 1);
    } else {
      cb(full);
    }
  }
}

// ---------------------------------------------------------------------------
// 静态文件
// ---------------------------------------------------------------------------
function serveStatic(req: IncomingMessage, res: ServerResponse): boolean {
  if (req.method !== 'GET') return false;
  let pathname = decodeURIComponent((req.url ?? '/').split('?')[0]);
  if (pathname === '/') pathname = '/index.html';
  const full = resolve(WEB_ROOT, '.' + pathname);
  if (!full.startsWith(WEB_ROOT)) return false;
  if (!existsSync(full) || !statSync(full).isFile()) return false;
  const ext = extname(full).toLowerCase();
  const types: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.png': 'image/png',
    '.json': 'application/json',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
  };
  const buf = readFileSync(full);
  res.writeHead(200, { 'Content-Type': types[ext] ?? 'application/octet-stream', 'Content-Length': buf.length });
  res.end(buf);
  return true;
}

// ---------------------------------------------------------------------------
// 服务启动
// ---------------------------------------------------------------------------
export function startServer(port: number, config: ServerConfig): Promise<{ port: number }> {
  // 启动即建好 out/ 的分类子目录，并放几个起步调色板
  ensureOutDirs();
  ensureStarterPalettes();
  const server = createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    try {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      const routeKey = `${req.method} ${url.pathname}`;
      const handler = api[routeKey];
      if (handler) {
        const body = req.method === 'POST' ? await readBody(req) : Buffer.alloc(0);
        let json: any = {};
        if (body.length > 0) {
          try {
            json = JSON.parse(body.toString('utf8'));
          } catch {
            json = {};
          }
        }
        const ctx: Ctx = { req, res, url, body, json, config };
        const startedAt = Date.now();
        let activityStatus: 'ok' | 'error' = 'ok';
        let activityResult = '';
        try {
          await handler(ctx);
          // 从响应里抓一句提示（sendJson 已经写过 res，这里只做粗略摘要）
          activityResult = '完成';
        } catch (err) {
          activityStatus = 'error';
          activityResult = err instanceof Error ? err.message : String(err);
          throw err;
        } finally {
          // /api/events 是活动流本身、/api/activity 是查询接口，记录它们只会刷屏
          const skip = url.pathname === '/api/events' || url.pathname === '/api/activity';
          if (!skip) {
            pushActivity({
              method: req.method ?? 'GET',
              path: url.pathname,
              args: req.method === 'POST' ? summarize(json) : summarize(url.searchParams.toString(), 80),
              status: activityStatus,
              ms: Date.now() - startedAt,
              result: activityResult.slice(0, 200),
            });
          }
        }
        return;
      }
      if (serveStatic(req, res)) return;
      // 未知 API
      if (url.pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: `未知 API: ${routeKey}` });
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      try {
        sendJson(res, 500, { error: msg });
      } catch {
        /* ignore */
      }
    }
  });
  // 启动文件监视：out/ 变化 → 推送到 SSE → 前端自动刷新
  let watcherHandle: WatcherHandle | null = null;
  try {
    watcherHandle = startWatcher({
      root: join(PROJECT_ROOT, 'out'),
      debounceMs: 600,
      onChange: (events: FileChangeEvent[]) => broadcastFileChange(events),
    });
  } catch {
    watcherHandle = null;
  }
  void watcherHandle;

  return new Promise((resolveP, rejectP) => {
    server.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'EADDRINUSE') {
        // 端口被占用则自动 +1
        server.close();
        startServer(port + 1, config).then(resolveP, rejectP);
        return;
      }
      rejectP(e);
    });
    server.listen(port, '127.0.0.1', () => {
      // port=0 时由系统分配随机端口，必须回读实际端口（Electron 桌面模式依赖）
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      resolveP({ port: actualPort });
    });
  });
}