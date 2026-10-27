/**
 * MIX 容器（Westwood）内置只读解析（兜底实现）
 *
 * 正式实现由 src/formats/mix.ts 负责；MCP 会优先复用该模块。
 * 本文件只在官方模块缺失/接口不匹配时使用，支持「明文索引」的常见 MIX：
 *
 *   u32 flags            // 0 = 普通；低位非 0 = simple header；0x00020000 = 加密
 *   u16 fileCount        // 部分版本为 u32
 *   ...                  // 头部剩余字段（长度/校验等）
 *   entry × fileCount    // { u32 id; u32 offset; u32 size }
 *   body                 // 文件数据（不加密）
 *
 * 加密索引的 MIX（RA2/YR 常见）无法在缺少 Blowfish 密钥时解析，会返回明确错误，
 * 等 src/formats/mix.ts 就绪后由官方实现处理。
 */
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync, writeSync, mkdirSync } from 'node:fs';
import { extname, join } from 'node:path';
import { tryLoad } from './deps';

export interface MixEntry {
  index: number;
  /** Westwood 文件名哈希 ID */
  id: number;
  idHex: string;
  /** 文件内绝对偏移（可直接用于解包） */
  offset: number;
  size: number;
  name?: string;
  /** false = 占位/越界条目（官方解析器标记） */
  valid?: boolean;
}

export interface MixIndex {
  path: string;
  fileSize: number;
  flags: number;
  encrypted: boolean;
  simpleHeader: boolean;
  headerSize: number;
  entries: MixEntry[];
  source: 'formats/mix' | 'builtin';
  notes: string[];
  /** 数据区长度（官方解析器提供） */
  dataLength?: number;
  /** 是否带 20 字节 SHA1 校验（官方解析器提供） */
  hasChecksum?: boolean;
}

export interface MixExtractResult {
  outDir: string;
  extracted: number;
  files: string[];
  skipped: Array<{ index: number; reason: string }>;
  namesResolved: boolean;
}

function readU16(b: Buffer, o: number): number {
  return b[o] | (b[o + 1] << 8);
}

function readU32(b: Buffer, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

function u32hex(v: number): string {
  return (v >>> 0).toString(16).padStart(8, '0');
}

interface Candidate {
  headerSize: number;
  count: number;
  simpleHeader: boolean;
  flags: number;
}

function validateCandidate(fileSize: number, candidate: Candidate): boolean {
  const { headerSize, count } = candidate;
  if (count <= 0 || count > 65535) return false;
  const indexEnd = headerSize + count * 12;
  if (indexEnd > fileSize) return false;
  return true;
}

function readEntries(path: string, candidate: Candidate): MixEntry[] | null {
  const fd = openSync(path, 'r');
  try {
    const fileSize = fstatSync(fd).size;
    const { headerSize, count } = candidate;
    const indexEnd = headerSize + count * 12;
    const indexBuf = Buffer.alloc(count * 12);
    const read = readSync(fd, indexBuf, 0, indexBuf.length, headerSize);
    if (read !== indexBuf.length) return null;
    const entries: MixEntry[] = [];
    let prevOffset = -1;
    let ascending = 0;
    for (let i = 0; i < count; i++) {
      const o = i * 12;
      const id = readU32(indexBuf, o);
      const offset = readU32(indexBuf, o + 4);
      const size = readU32(indexBuf, o + 8);
      // 数据必须落在索引区之后、文件之内
      if (offset < indexEnd) return null;
      if (offset + size > fileSize) return null;
      if (prevOffset >= 0 && offset >= prevOffset) ascending++;
      prevOffset = offset;
      entries.push({ index: i, id, idHex: u32hex(id), offset, size, valid: true });
    }
    // 真实 MIX 的数据区基本按索引顺序递增；随机密文很难满足
    if (count >= 4 && ascending < count * 0.7) return null;
    return entries;
  } finally {
    closeSync(fd);
  }
}

/** 尝试两种常见头部布局，返回最像真的一个 */
function parseBuiltin(path: string): MixIndex | null {
  const fd = openSync(path, 'r');
  let head: Buffer;
  let fileSize: number;
  try {
    fileSize = fstatSync(fd).size;
    head = Buffer.alloc(Math.min(32, fileSize));
    readSync(fd, head, 0, head.length, 0);
  } finally {
    closeSync(fd);
  }
  if (fileSize < 16) return null;
  const flags = readU32(head, 0);
  const candidates: Candidate[] = [
    // 标准：u32 flags + u32 count(u16) ... 索引在 8 或 12
    { headerSize: 12, count: readU16(head, 4), simpleHeader: false, flags },
    { headerSize: 8, count: readU16(head, 4), simpleHeader: false, flags },
    // simple header：u16 count 开头，索引在 8 或 4
    { headerSize: 8, count: readU16(head, 0), simpleHeader: true, flags: 0 },
    { headerSize: 4, count: readU16(head, 0), simpleHeader: true, flags: 0 },
    // 无 flags：u32 count 开头
    { headerSize: 4, count: readU32(head, 0), simpleHeader: true, flags: 0 },
  ];
  for (const candidate of candidates) {
    if (!validateCandidate(fileSize, candidate)) continue;
    const entries = readEntries(path, candidate);
    if (!entries) continue;
    // 额外约束：文件名 ID 不应全为 0，数据起点应基本合理
    if (entries.every((e) => e.id === 0)) continue;
    const encrypted = (candidate.flags & 0x00020000) !== 0;
    if (encrypted) continue;
    return {
      path,
      fileSize,
      flags: candidate.flags,
      encrypted: false,
      simpleHeader: candidate.simpleHeader,
      headerSize: candidate.headerSize,
      entries,
      source: 'builtin',
      notes: ['使用内置 MIX 解析（官方解析器不可用或未识别该文件）'],
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// 官方模块适配
// ---------------------------------------------------------------------------
function normalizeOfficialEntry(raw: unknown, index: number, fileSize: number): MixEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const idRaw = o.id ?? o.ID ?? o.fileId ?? o.fileID ?? o.hash ?? o.nameHash ?? o.Id;
  const absoluteRaw = o.absoluteOffset ?? o.absolute ?? o.fileOffset;
  const relativeRaw = o.offset ?? o.Offset ?? o.dataOffset ?? o.start ?? o.startOffset;
  const sizeRaw = o.size ?? o.Size ?? o.length ?? o.fileSize;
  const id = typeof idRaw === 'number' ? idRaw >>> 0 : 0;
  const offset =
    typeof absoluteRaw === 'number'
      ? absoluteRaw
      : typeof relativeRaw === 'number'
        ? relativeRaw
        : -1;
  const size = typeof sizeRaw === 'number' ? sizeRaw : -1;
  if (offset < 0 || size < 0) return null;
  const name =
    typeof o.name === 'string' ? o.name : typeof o.fileName === 'string' ? o.fileName : undefined;
  const declaredValid = typeof o.valid === 'boolean' ? o.valid : undefined;
  const valid = declaredValid !== false && offset + size <= fileSize;
  return { index, id, idHex: u32hex(id), offset, size, name, valid };
}

/** 把官方解析结果规范化为 MCP 的 MixIndex */
function mixFromOfficial(
  raw: Record<string, unknown>,
  path: string,
  fileSize: number,
  notes: string[]
): MixIndex | null {
  const list = raw.files ?? raw.entries;
  if (!Array.isArray(list)) return null;
  const entries = list
    .map((r, i) => normalizeOfficialEntry(r, i, fileSize))
    .filter((e): e is MixEntry => !!e);
  if (entries.length !== list.length) return null;
  if (entries.length > 0 && entries.every((e) => e.valid === false)) {
    notes.push('官方解析器返回的条目全部无效（可能不是 MIX 文件）');
    return null;
  }
  const flags = typeof raw.flags === 'number' ? raw.flags >>> 0 : 0;
  const officialWarnings = Array.isArray(raw.warnings)
    ? (raw.warnings as unknown[]).filter((w): w is string => typeof w === 'string')
    : [];
  const notesAll = notes.concat(officialWarnings);
  return {
    path,
    fileSize,
    flags,
    encrypted: raw.encrypted === true || (flags & 0x00020000) !== 0,
    simpleHeader: raw.simpleHeader === true,
    headerSize: typeof raw.headerSize === 'number' ? raw.headerSize : 0,
    entries,
    source: 'formats/mix',
    notes: notesAll,
    dataLength: typeof raw.dataLength === 'number' ? raw.dataLength : undefined,
    hasChecksum: raw.hasChecksum === true,
  };
}

/** 尝试用 src/formats/mix.ts 列出文件；失败返回 null 并收集原因 */
export function listMixWithOfficial(path: string): { index: MixIndex } | { index: null; reason: string } {
  let mod: Record<string, unknown>;
  try {
    const loaded = tryLoad('../formats/mix', 'src/formats/mix.ts');
    if (!loaded) return { index: null, reason: 'missing' };
    mod = loaded.mod;
  } catch (e) {
    return { index: null, reason: e instanceof Error ? e.message : String(e) };
  }
  const fileSize = statSync(path).size;
  const notes: string[] = ['使用 src/formats/mix.ts'];

  // 首选 parseMixFile：能拿到 flags/加密标志/数据区长度/文件名等完整信息
  const parseFn = mod.parseMixFile ?? mod.readMixFile ?? mod.parseMix;
  if (typeof parseFn === 'function') {
    try {
      const raw = (parseFn as (p: string) => unknown)(path);
      if (raw && typeof raw === 'object') {
        const index = mixFromOfficial(raw as Record<string, unknown>, path, fileSize, notes.slice());
        if (index) return { index };
      }
    } catch (e) {
      notes.push(`parseMixFile 调用失败: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 次选 listMixFiles（只有条目数组）
  const listFn = mod.listMixFiles ?? mod.listMixFile ?? mod.mixList;
  if (typeof listFn === 'function') {
    try {
      const raw = (listFn as (p: string) => unknown)(path);
      const arr = Array.isArray(raw)
        ? raw
        : Array.isArray((raw as Record<string, unknown> | null)?.files)
          ? ((raw as Record<string, unknown>).files as unknown[])
          : Array.isArray((raw as Record<string, unknown> | null)?.entries)
            ? ((raw as Record<string, unknown>).entries as unknown[])
            : null;
      if (arr) {
        const index = mixFromOfficial({ files: arr }, path, fileSize, notes.slice());
        if (index) return { index };
      }
    } catch (e) {
      notes.push(`listMixFiles 调用失败: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 最后尝试 decodeMix(buf)（只对较小的文件，避免把超大 MIX 整个读入内存）
  const decodeFn = mod.decodeMix ?? mod.decodeMixFile ?? mod.readMix;
  if (typeof decodeFn === 'function' && fileSize <= 64 * 1024 * 1024) {
    try {
      const raw = (decodeFn as (b: Buffer) => unknown)(readFileSync(path));
      if (raw && typeof raw === 'object') {
        const index = mixFromOfficial(raw as Record<string, unknown>, path, fileSize, notes.slice());
        if (index) return { index };
      }
    } catch (e) {
      notes.push(`decodeMix 调用失败: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return { index: null, reason: notes.join('；') };
}

/** 读取 MIX 索引：优先官方模块，其次内置解析 */
export function readMixIndex(path: string): MixIndex {
  if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`文件不存在: ${path}`);
  const official = listMixWithOfficial(path);
  if (official.index) return official.index;
  const builtin = parseBuiltin(path);
  if (builtin) return builtin;
  const encryptedNote = (() => {
    try {
      const fd = openSync(path, 'r');
      try {
        const head = Buffer.alloc(4);
        readSync(fd, head, 0, 4, 0);
        const flags = readU32(head, 0);
        if ((flags & 0x00020000) !== 0) return '该 MIX 标记为加密索引（0x00020000）。';
        if ((flags & 0xFFFF) === 0 && flags !== 0) return `头部 flags=0x${u32hex(flags)}，索引可能经过加密/校验处理。`;
      } finally {
        closeSync(fd);
      }
    } catch {
      /* ignore */
    }
    return '无法识别该 MIX 的索引布局（可能是加密 MIX 或特殊版本）。';
  })();
  throw new Error(
    `MIX 解析失败：${encryptedNote}` +
      (official.reason === 'missing'
        ? ' 官方 MIX 模块尚未就绪（src/formats/mix.ts）。'
        : ` 官方解析器：${official.reason}。`)
  );
}

// ---------------------------------------------------------------------------
// 过滤与解包
// ---------------------------------------------------------------------------
function parseFilter(filter?: string): Array<string | number> {
  if (!filter || !filter.trim()) return [];
  return filter
    .split(/[,，\s]+/)
    .map((s) => s.trim().toLowerCase().replace(/^0x/, ''))
    .filter(Boolean)
    .map((s) => (s.startsWith('#') ? Number(s.slice(1)) : s));
}

function entryMatches(entry: MixEntry, tokens: Array<string | number>): boolean {
  if (tokens.length === 0) return true;
  for (const t of tokens) {
    if (typeof t === 'number') {
      if (entry.index === t) return true;
      continue;
    }
    if (entry.idHex === t || entry.idHex.includes(t)) return true;
    if (entry.name && entry.name.toLowerCase().includes(t)) return true;
  }
  return false;
}

function safeName(entry: MixEntry): string {
  if (entry.name && entry.name.trim()) {
    const cleaned = entry.name.replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '_');
    return cleaned || `${entry.idHex}_${entry.index}.bin`;
  }
  const ext = extname(entry.name ?? '') || '';
  return `${entry.idHex}_${String(entry.index).padStart(4, '0')}${ext || '.bin'}`;
}

/** 只读取某个文件区间到磁盘（分块，避免大文件一次性进内存） */
function extractRange(path: string, offset: number, size: number, outPath: string): void {
  const inFd = openSync(path, 'r');
  const outFd = openSync(outPath, 'w');
  try {
    const chunk = Buffer.alloc(Math.min(1024 * 1024, Math.max(1, size)));
    let remain = size;
    let pos = offset;
    while (remain > 0) {
      const want = Math.min(chunk.length, remain);
      const n = readSync(inFd, chunk, 0, want, pos);
      if (n <= 0) throw new Error(`读取 MIX 数据失败（offset=${offset}, size=${size}）`);
      writeSync(outFd, chunk, 0, n);
      pos += n;
      remain -= n;
    }
  } finally {
    closeSync(inFd);
    closeSync(outFd);
  }
}

export interface ExtractOptions {
  /** 最多解包多少个，默认 1000 */
  maxFiles?: number;
  /** 解包总字节上限，默认 512MB */
  maxBytes?: number;
  /** true = 忽略上限 */
  force?: boolean;
}

function uniqueOutputName(entry: MixEntry, used: Set<string>): string {
  const base = safeName(entry);
  if (!used.has(base.toLowerCase())) {
    used.add(base.toLowerCase());
    return base;
  }
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : '';
  const name = `${stem}_${entry.index}${ext}`;
  used.add(name.toLowerCase());
  return name;
}

export function extractMixEntries(
  index: MixIndex,
  outDir: string,
  filter?: string,
  options: ExtractOptions = {}
): MixExtractResult {
  const tokens = parseFilter(filter);
  const skipped: Array<{ index: number; reason: string }> = [];
  for (const entry of index.entries) {
    if (entry.valid === false) skipped.push({ index: entry.index, reason: '无效条目（占位或越界）' });
  }
  const selected = index.entries.filter((e) => e.valid !== false && entryMatches(e, tokens));
  if (tokens.length > 0 && selected.length === 0) {
    throw new Error(`没有匹配 filter="${filter}" 的有效条目（可用 id 前缀或 #序号，例如 #0、3f2a）`);
  }
  const maxFiles = options.maxFiles ?? 1000;
  const maxBytes = options.maxBytes ?? 512 * 1024 * 1024;
  const totalBytes = selected.reduce((s, e) => s + e.size, 0);
  if (!options.force) {
    if (selected.length > maxFiles) {
      throw new Error(`待解包文件数 ${selected.length} 超过上限 ${maxFiles}；请用 filter 缩小范围，或传 force:true 强制解包`);
    }
    if (totalBytes > maxBytes) {
      throw new Error(
        `待解包总大小 ${(totalBytes / 1024 / 1024).toFixed(1)}MB 超过上限 ${(maxBytes / 1024 / 1024).toFixed(0)}MB；` +
          `请用 filter 缩小范围，或传 force:true 强制解包`
      );
    }
  }
  mkdirSync(outDir, { recursive: true });
  const files: string[] = [];
  const usedNames = new Set<string>();
  for (const entry of selected) {
    if (entry.size === 0) {
      skipped.push({ index: entry.index, reason: '空文件（size=0）' });
      continue;
    }
    const outPath = join(outDir, uniqueOutputName(entry, usedNames));
    try {
      extractRange(index.path, entry.offset, entry.size, outPath);
      files.push(outPath);
    } catch (e) {
      skipped.push({ index: entry.index, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return {
    outDir,
    extracted: files.length,
    files,
    skipped,
    namesResolved: selected.some((e) => !!e.name),
  };
}
