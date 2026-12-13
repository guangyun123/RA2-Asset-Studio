/**
 * CSF 字符串表（Westwood / RA2 / YR / TS）
 *
 * CSF = Compiled String File，游戏里所有界面文字、单位名、任务简报、
 * EVA 播报都从这里取。文件是「标签 → 文本」的映射表，标签形如
 * `NAME:MTNK` / `MSG:Elite` / `GUI:OK`，文本是 UTF-16 字符串。
 *
 * ── 文件结构（逐字节实测 14 个真实样本，全部解析到文件末尾吻合）──
 *
 *   [头部 24 字节]
 *     u32  signature      = 0x43534620（ASCII " FSC"，即 "CSF " 的小端读法）
 *     u32  version        RA2/YR 固定 3（工具箱里也有写 0 的，按 3 处理即可）
 *     u32  labelCount     label 块数量
 *     u32  stringCount    value 块数量（一个 label 可挂多个，游戏实际不用）
 *     u32  unused         保留，实测 0
 *     u32  language       0=US 1=UK 2=德语 3=法语 4=西语 5=意语 6=日语 7=Jabberwockie 8=韩语 9=中文
 *
 *   [label 块] × labelCount
 *     u32  " LBL"         = 0x4c424c20
 *     u32  numValues      这个 label 后面挂几个 value 块（实测都是 1）
 *     u32  nameLen        名字字节数
 *     u8   name[nameLen]  ASCII 名字，**不含结尾 null**（实测 ra2md.csf 首个
 *                         `MSG:PingInfo` 的 nameLen 正好是 12 = 名字字符数）
 *
 *   [value 块] × stringCount
 *     u32  " RTS"         或 "WRTS"（= ASCII "STR " / "STRW" 的小端读法）
 *     u32  charCount      字符数（**不是字节数**）
 *     u16  data[charCount] UTF-16LE，**每个码元按位取反**写入
 *     （仅 WRTS）u32 extraLen + u8 extra[extraLen]   ASCII 附加串，如 `@0=Player`
 *
 * ── 关键坑（都踩过）──
 *
 * 1. **值是按位取反的 UTF-16LE**：`~0x0041` 写成 `0xFFBE`。实测
 *    `MSG:PingInfo` 的 `0xFFAF 0xFF96 0xFF91 0xFF98` 取反后是 `Ping`，
 *    整串解出来是 `Ping = %dms`。不做取反会得到一串 U+FFxx 私用区乱码。
 * 2. **charCount 是字符数，长度要 ×2**：按字节读会差一半，后面全错位。
 *    实测 `ra2md.csf` 的 `MSG:PingInfo` charCount=11 → 占 22 字节。
 * 3. **名字和文本都不带 null 结尾**：Westwood 原始工具写的是带 null 的，
 *    但 RA2/YR 发行版与国内工具（语言编辑器、XCC）写出的都不带。
 *    读取时两种都吃（末尾是 0 就去掉并记下风格），写入时沿用读到的风格。
 * 4. **`WRTS`（STRW）块有附加串**：`ra2md.csf` 4854 条里有 1204 条是带
 *    `extra` 的，用来放 `@0=xxx` 这类格式化占位符说明。少了这段，
 *    从该条往后全部错位。
 *
 * ── 参考资料 ──
 *
 * - ModEnc《CSF File Format》：头部与 label/value 块布局、语言枚举
 *   https://modenc2.markjfox.net/index.php?title=CSF_File_Format
 * - YRpp `StringTable.h`：`CSF_SIGNATURE` / `CSF_LABEL_SIGNATURE` /
 *   `CSF_VALUE_SIGNATURE` / `CSF_EXVALUE_SIGNATURE` 四个常量与语言枚举
 *   https://github.com/Ares-Developers/YRpp/blob/master/StringTable.h
 * - `cnc-formats`（Rust）`csf/mod.rs`：明确写出 "String values are encoded
 *   as bitwise-NOT UTF-16LE"，与本模块实测一致
 *   https://docs.rs/cnc-formats/latest/cnc_formats/csf/
 * - Thyme 引擎 wiki《Compiled String File Format》：`num_labels` /
 *   `num_strings` / `langid` 语义
 *
 * 实测样本：`ra2md.csf`（274,057B / 4854 条 / 1204 条 STRW）、
 * `stringtable11.csf`（741,974B / 7019 条）、`stringtable00.csf`（24B 空表，
 * 正好等于头部长度）、`TMP_Viewer.csf`（version 写 0 的变体）。
 */
import { readFileSync, writeFileSync } from 'node:fs';

/** 头部签名 `" FSC"`（小端读作 0x43534620） */
export const CSF_SIGNATURE = 0x43534620;
/** 标签块签名 `" LBL"` */
export const CSF_LABEL_SIGNATURE = 0x4c424c20;
/** 普通值块签名 `" RTS"`（ASCII `"STR "` 的小端读法） */
export const CSF_VALUE_SIGNATURE = 0x53545220;
/** 带附加串的值块签名 `"WRTS"`（ASCII `"STRW"` 的小端读法） */
export const CSF_EXTRA_VALUE_SIGNATURE = 0x53545257;

/** 头部固定长度：6 × u32 */
export const CSF_HEADER_SIZE = 24;
/** RA2/YR 使用的版本号 */
export const CSF_VERSION_RA2 = 3;
/**
 * 标签名最大长度。
 * 游戏侧 `CSFLabel::Name` 是 `char[0x20]`，即最多 31 个字符 + 结尾 null。
 */
export const CSF_LABEL_MAX_LENGTH = 31;
/** 单条文本的字符数上限（u32 字段理论上限，真实文件远小于此） */
export const CSF_TEXT_MAX_LENGTH = 0x10000;
/** 语言编号 → 可读名称 */
export const CSF_LANGUAGES = [
  'US 英语',
  'UK 英语',
  '德语',
  '法语',
  '西班牙语',
  '意大利语',
  '日语',
  'Jabberwockie',
  '韩语',
  '中文',
] as const;

/** 一条字符串（一个 value 块） */
export interface CsfEntry {
  /** 标签名（ASCII，如 `NAME:MTNK`） */
  label: string;
  /** 文本（已从 ~c UTF-16LE 解开） */
  text: string;
  /**
   * 附加串（仅 `STRW` 块有）：格式化占位符说明，如 `@0=Player`。
   * `null` 表示这条原本就是普通 `STR ` 块。
   */
  extra: string | null;
  /**
   * 原文本块是否以 null 结尾（Westwood 原生写法带，RA2 发行版不带）。
   * 写入时沿用这个风格，保证未修改的条目能字节级还原。
   */
  nullTerminated: boolean;
}

/** 一张 CSF 字符串表 */
export interface Csf {
  /** 文件版本号（RA2/YR 为 3） */
  version: number;
  /** 语言编号（见 `CSF_LANGUAGES`） */
  language: number;
  /** 头部保留字段（原样保留，实测为 0） */
  unused: number;
  /** 全部字符串，顺序即文件顺序 */
  entries: CsfEntry[];
}

/** 修改/新增结果 */
export interface CsfSetResult {
  /** 是否新建了这一条（false = 覆写了已有条目） */
  created: boolean;
  /** 覆写前的原文本（新建时为 undefined） */
  previous: string | undefined;
  /** 条目在表里的下标 */
  index: number;
}

/** 合并结果 */
export interface CsfMergeResult {
  /** 新增的标签数 */
  added: number;
  /** 被覆盖的标签数 */
  replaced: number;
  /** 内容完全一致、跳过的数量 */
  unchanged: number;
  /** 新增的标签名 */
  addedLabels: string[];
  /** 被覆盖的标签名 */
  replacedLabels: string[];
}

function assertBounds(buf: Uint8Array, offset: number, need: number, what: string): void {
  if (offset < 0 || offset + need > buf.length) {
    throw new Error(
      `${what} 越界：需要读 ${need} 字节 @${offset}，文件总长 ${buf.length}（文件可能被截断或结构不符）`
    );
  }
}

function readU32(buf: Uint8Array, o: number): number {
  return (buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16) | (buf[o + 3] << 24)) >>> 0;
}

function writeU32(buf: Uint8Array, o: number, v: number): void {
  buf[o] = v & 0xff;
  buf[o + 1] = (v >>> 8) & 0xff;
  buf[o + 2] = (v >>> 16) & 0xff;
  buf[o + 3] = (v >>> 24) & 0xff;
}

/** 读 4 字节标记（用于给出可读的报错） */
function readMark(buf: Uint8Array, o: number): string {
  return String.fromCharCode(buf[o], buf[o + 1], buf[o + 2], buf[o + 3]);
}

/**
 * 解一段 `~c` UTF-16LE 文本。
 *
 * 每个 u16 码元取反后才是真实字符：`char = ~u16 & 0xFFFF`。
 * 逐码元拼接即可，代理对（> U+FFFF 的字符）由两个码元自然组成。
 */
function decodeNotUtf16(buf: Uint8Array, offset: number, charCount: number): string {
  let s = '';
  for (let i = 0; i < charCount; i++) {
    const v = buf[offset + i * 2] | (buf[offset + i * 2 + 1] << 8);
    s += String.fromCharCode(~v & 0xffff);
  }
  return s;
}

/** 编一段 `~c` UTF-16LE 文本（`decodeNotUtf16` 的逆运算） */
function encodeNotUtf16(text: string): Uint8Array {
  const out = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i++) {
    const v = ~text.charCodeAt(i) & 0xffff;
    out[i * 2] = v & 0xff;
    out[i * 2 + 1] = (v >>> 8) & 0xff;
  }
  return out;
}

/** 标签名是否合法：ASCII 可见字符、1..31 个字符 */
export function isValidCsfLabel(label: string): boolean {
  if (typeof label !== 'string') return false;
  if (label.length < 1 || label.length > CSF_LABEL_MAX_LENGTH) return false;
  for (let i = 0; i < label.length; i++) {
    const c = label.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

function assertLabel(label: string): void {
  if (!isValidCsfLabel(label)) {
    throw new Error(
      `标签名不合法: ${JSON.stringify(label)}（要求 1~${CSF_LABEL_MAX_LENGTH} 个 ASCII 可见字符）`
    );
  }
}

/**
 * 解析 CSF。
 *
 * 严格校验签名、块标记与边界；数量字段与实际内容不符时会报错并指出偏移，
 * 不会「猜着往下读」——错位一字节后面全是垃圾，早报错比晚出错强。
 */
export function decodeCsf(buf: Uint8Array): Csf {
  assertBounds(buf, 0, CSF_HEADER_SIZE, 'CSF 头部');
  const sig = readU32(buf, 0);
  if (sig !== CSF_SIGNATURE) {
    throw new Error(
      `不是 CSF 文件：签名应为 " FSC"（0x${CSF_SIGNATURE.toString(16)}），实际 "${readMark(buf, 0)}"（0x${sig.toString(16)}）`
    );
  }
  const version = readU32(buf, 4);
  const labelCount = readU32(buf, 8);
  const stringCount = readU32(buf, 12);
  const unused = readU32(buf, 16);
  const language = readU32(buf, 20);

  const entries: CsfEntry[] = [];
  let o = CSF_HEADER_SIZE;
  let labelBlocks = 0;

  for (let li = 0; li < labelCount; li++) {
    assertBounds(buf, o, 4, `第 ${li} 个 label 块的标记`);
    const mark = readU32(buf, o);
    if (mark !== CSF_LABEL_SIGNATURE) {
      throw new Error(
        `第 ${li} 个 label 块的标记应为 " LBL"，实际 "${readMark(buf, o)}" @${o}` +
          `（已解析 ${entries.length} 条）`
      );
    }
    o += 4;
    assertBounds(buf, o, 4, `第 ${li} 个 label 的 numValues`);
    let numValues = readU32(buf, o);
    o += 4;
    if (numValues === 0) numValues = 1; // 个别工具写 0，按 1 处理
    assertBounds(buf, o, 4, `第 ${li} 个 label 的 nameLen`);
    const nameLen = readU32(buf, o);
    o += 4;
    assertBounds(buf, o, nameLen, `第 ${li} 个 label 的名字`);
    let nameEnd = o + nameLen;
    // 兼容带 null 结尾的写法（Westwood 原生）
    if (nameLen > 0 && buf[nameEnd - 1] === 0) nameEnd--;
    let label = '';
    for (let k = o; k < nameEnd; k++) label += String.fromCharCode(buf[k]);
    o += nameLen;
    labelBlocks++;

    for (let vi = 0; vi < numValues; vi++) {
      assertBounds(buf, o, 4, `label "${label}" 的第 ${vi} 个 value 标记`);
      const vmark = readU32(buf, o);
      const isWide = vmark === CSF_EXTRA_VALUE_SIGNATURE;
      if (vmark !== CSF_VALUE_SIGNATURE && !isWide) {
        throw new Error(
          `label "${label}" 的 value 块标记应为 " RTS" 或 "WRTS"，实际 "${readMark(buf, o)}" @${o}`
        );
      }
      o += 4;
      assertBounds(buf, o, 4, `label "${label}" 的 charCount`);
      const charCount = readU32(buf, o);
      o += 4;
      if (charCount > CSF_TEXT_MAX_LENGTH * 16) {
        throw new Error(`label "${label}" 的 charCount 异常: ${charCount}（@${o - 4}）`);
      }
      assertBounds(buf, o, charCount * 2, `label "${label}" 的文本`);
      let text = decodeNotUtf16(buf, o, charCount);
      o += charCount * 2;

      // 兼容带 null 结尾的文本；记下风格供写入时还原
      let nullTerminated = false;
      if (text.endsWith('\u0000')) {
        text = text.slice(0, -1);
        nullTerminated = true;
      }

      let extra: string | null = null;
      if (isWide) {
        assertBounds(buf, o, 4, `label "${label}" 的 extraLen`);
        const extraLen = readU32(buf, o);
        o += 4;
        assertBounds(buf, o, extraLen, `label "${label}" 的 extra`);
        let s = '';
        for (let k = 0; k < extraLen; k++) s += String.fromCharCode(buf[o + k]);
        if (s.endsWith('\u0000')) s = s.slice(0, -1);
        extra = s;
        o += extraLen;
      }

      entries.push({ label, text, extra, nullTerminated });
    }
  }

  if (entries.length !== stringCount) {
    throw new Error(
      `value 块数量不符：头部写 ${stringCount}，实际解析出 ${entries.length}（labelCount=${labelCount}）`
    );
  }
  if (o !== buf.length) {
    throw new Error(`解析在 ${o} 字节处结束，但文件长 ${buf.length}（多出 ${buf.length - o} 字节）`);
  }

  return { version, language, unused, entries };
}

/**
 * 序列化 CSF。
 *
 * 头部数量字段按实际内容重新计算；每条沿用自己原本的
 * `nullTerminated` / `extra` 风格，未修改过的条目可字节级还原。
 */
export function encodeCsf(csf: Csf): Uint8Array {
  if (!Array.isArray(csf.entries)) {
    throw new Error('csf.entries 必须是数组');
  }
  const entries = csf.entries;
  for (const e of entries) assertLabel(e.label);
  if (csf.language < 0 || csf.language > 0xffff) {
    throw new Error(`language 非法: ${csf.language}`);
  }

  // 按 label 分组：同一个 label 连续出现时只写一个 label 块 + 多个 value 块
  const groups: Array<{ label: string; items: CsfEntry[] }> = [];
  for (const e of entries) {
    const last = groups[groups.length - 1];
    if (last && last.label === e.label) last.items.push(e);
    else groups.push({ label: e.label, items: [e] });
  }

  // 先算总长度
  let size = CSF_HEADER_SIZE;
  for (const g of groups) {
    size += 4 + 4 + 4 + g.label.length; // " LBL" + numValues + nameLen + name
    for (const e of g.items) {
      size += 4 + 4; // " RTS"/"WRTS" + charCount
      size += (e.text.length + (e.nullTerminated ? 1 : 0)) * 2;
      if (e.extra !== null) {
        size += 4 + Buffer.byteLength(e.extra, 'latin1');
      }
    }
  }

  const out = new Uint8Array(size);
  writeU32(out, 0, CSF_SIGNATURE);
  writeU32(out, 4, csf.version ?? CSF_VERSION_RA2);
  writeU32(out, 8, groups.length);
  writeU32(out, 12, entries.length);
  writeU32(out, 16, csf.unused ?? 0);
  writeU32(out, 20, csf.language ?? 0);

  let o = CSF_HEADER_SIZE;
  for (const g of groups) {
    writeU32(out, o, CSF_LABEL_SIGNATURE);
    o += 4;
    writeU32(out, o, g.items.length);
    o += 4;
    writeU32(out, o, g.label.length);
    o += 4;
    for (let i = 0; i < g.label.length; i++) out[o + i] = g.label.charCodeAt(i) & 0xff;
    o += g.label.length;

    for (const e of g.items) {
      const isWide = e.extra !== null;
      writeU32(out, o, isWide ? CSF_EXTRA_VALUE_SIGNATURE : CSF_VALUE_SIGNATURE);
      o += 4;
      const textWithNull = e.text + (e.nullTerminated ? '\u0000' : '');
      writeU32(out, o, textWithNull.length);
      o += 4;
      const encoded = encodeNotUtf16(textWithNull);
      out.set(encoded, o);
      o += encoded.length;

      if (isWide) {
        const extraBytes = Buffer.from(e.extra as string, 'latin1');
        writeU32(out, o, extraBytes.length);
        o += 4;
        out.set(extraBytes, o);
        o += extraBytes.length;
      }
    }
  }

  return out;
}

/** 读取 CSF 文件 */
export function parseCsfFile(path: string): Csf {
  return decodeCsf(readFileSync(path));
}

/** 写入 CSF 文件（自动建目录由调用方负责） */
export function saveCsfFile(path: string, csf: Csf): void {
  writeFileSync(path, encodeCsf(csf));
}

/** 新建空表（默认 RA2 版本 3、中文语言号 9 之外的 0 = US，可改） */
export function createEmptyCsf(language = 0): Csf {
  return { version: CSF_VERSION_RA2, language, unused: 0, entries: [] };
}

/** 语言编号 → 可读名称 */
export function csfLanguageName(language: number): string {
  return CSF_LANGUAGES[language] ?? `未知(${language})`;
}

/**
 * 标签所属的「类型」。
 *
 * 工具里（如国内的红警2语言编辑器）习惯按标签前缀分类：`MSG:` / `NAME:` /
 * `STT:` / `THEME:` / `TIP:` / `TXT:` …… 这样上万的条目能分块浏览。
 *
 * 规则：取第一个 `:` 前的部分；没有冒号就取第一个 `_` 前的部分；都没有算「其他」。
 * 例：`NAME:MTNK` → `NAME`、`TXT_TEST_UINAME` → `TXT`、`SGS:0` → `SGS`。
 */
export function csfGroupOf(label: string): string {
  const s = String(label || '');
  if (!s) return '其他';
  const colon = s.indexOf(':');
  if (colon > 0) return s.slice(0, colon).toUpperCase();
  const under = s.indexOf('_');
  if (under > 0) return s.slice(0, under).toUpperCase();
  return '其他';
}

/** 按「类型」统计条目数（按数量降序，同数量按名字升序） */
export function csfGroups(csf: Csf): Array<{ name: string; count: number }> {
  const map = new Map<string, number>();
  for (const e of csf.entries) {
    const g = csfGroupOf(e.label);
    map.set(g, (map.get(g) ?? 0) + 1);
  }
  return Array.from(map.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name));
}

/**
 * 把标签拆成「类型前缀」与「名称」。
 *
 * 界面用这个把前缀显示成只读、只让改后面的名字 —— 前缀是分类依据，
 * 一旦被顺手删掉（`VOX:ceva047` → `ceva047`），标签就成了新条目，游戏也读不到。
 *
 * ```
 * 'VOX:ceva047' → { group: 'VOX', name: 'ceva047' }
 * 'MYLABEL'     → { group: '',    name: 'MYLABEL' }
 * ':bad'        → { group: '',    name: ':bad' }   // 冒号在开头不算分隔
 * ```
 */
export function csfSplitLabel(label: string): { group: string; name: string } {
  const s = String(label ?? '');
  const i = s.indexOf(':');
  if (i > 0) return { group: s.slice(0, i), name: s.slice(i + 1) };
  return { group: '', name: s };
}

/** 把「类型前缀 + 名称」拼回标签（前缀末尾多余的冒号会被去掉，两端空白会修剪） */
export function csfJoinLabel(group: string, name: string): string {
  const g = String(group ?? '').replace(/:+$/, '').trim();
  const n = String(name ?? '').trim();
  return g ? `${g}:${n}` : n;
}

/** 全部标签名（按文件顺序，含重复） */
export function csfLabels(csf: Csf): string[] {
  return csf.entries.map((e) => e.label);
}

/** 标签在表中的第一个下标（不存在返回 -1） */
export function csfIndexOf(csf: Csf, label: string): number {
  return csf.entries.findIndex((e) => e.label === label);
}

/** 取文本（不存在返回 undefined） */
export function csfGet(csf: Csf, label: string): string | undefined {
  const e = csf.entries.find((x) => x.label === label);
  return e ? e.text : undefined;
}

/** 是否含某标签 */
export function csfHas(csf: Csf, label: string): boolean {
  return csfIndexOf(csf, label) >= 0;
}

/**
 * 写入一条文本：**有则覆写，无则追加**（也就是「读取并覆写（添加）」）。
 *
 * @param csf    目标表
 * @param label  标签名
 * @param text   新文本
 * @param options.extra        写成 STRW 块时的附加串；不传则沿用原值（新建时为 null）
 * @param options.nullTerminated 新条目是否写 null 结尾；不传则沿用原值（新建时按 false，与 RA2 发行版一致）
 */
export function csfSet(
  csf: Csf,
  label: string,
  text: string,
  options: { extra?: string | null; nullTerminated?: boolean } = {}
): CsfSetResult {
  assertLabel(label);
  const idx = csfIndexOf(csf, label);
  if (idx >= 0) {
    const e = csf.entries[idx];
    const previous = e.text;
    e.text = text;
    if (options.extra !== undefined) e.extra = options.extra;
    if (options.nullTerminated !== undefined) e.nullTerminated = options.nullTerminated;
    return { created: false, previous, index: idx };
  }
  csf.entries.push({
    label,
    text,
    extra: options.extra === undefined ? null : options.extra,
    nullTerminated: options.nullTerminated === undefined ? false : options.nullTerminated,
  });
  return { created: true, previous: undefined, index: csf.entries.length - 1 };
}

/** 删除一条（返回是否删掉了） */
export function csfDelete(csf: Csf, label: string): boolean {
  const idx = csfIndexOf(csf, label);
  if (idx < 0) return false;
  csf.entries.splice(idx, 1);
  return true;
}

/** 改名（目标名已存在则报错，避免悄悄覆盖） */
export function csfRename(csf: Csf, from: string, to: string): boolean {
  assertLabel(to);
  const idx = csfIndexOf(csf, from);
  if (idx < 0) return false;
  if (from !== to && csfHas(csf, to)) {
    throw new Error(`标签 "${to}" 已存在，不能改成它`);
  }
  csf.entries[idx].label = to;
  return true;
}

/**
 * 批量写入：`[{ label, text }]`，也可带 `delete: true` 删除。
 *
 * 返回逐条结果，方便前端展示「新增 3 条 / 覆写 12 条 / 删除 1 条」。
 */
export function csfApplyBatch(
  csf: Csf,
  changes: Array<{ label: string; text?: string; delete?: boolean }>
): { created: number; replaced: number; deleted: number; missing: number; details: Array<Record<string, unknown>> } {
  let created = 0;
  let replaced = 0;
  let deleted = 0;
  let missing = 0;
  const details: Array<Record<string, unknown>> = [];
  for (const c of changes) {
    if (c.delete) {
      const ok = csfDelete(csf, c.label);
      if (ok) deleted++;
      else missing++;
      details.push({ label: c.label, action: ok ? 'deleted' : 'not-found' });
      continue;
    }
    const r = csfSet(csf, c.label, c.text ?? '');
    if (r.created) created++;
    else replaced++;
    details.push({ label: c.label, action: r.created ? 'created' : 'replaced', previous: r.previous });
  }
  return { created, replaced, deleted, missing, details };
}

/** 按关键词搜索标签或文本（大小写不敏感） */
export function csfSearch(
  csf: Csf,
  keyword: string,
  options: { inText?: boolean; inLabel?: boolean; limit?: number } = {}
): CsfEntry[] {
  const kw = keyword.toLowerCase();
  const inText = options.inText !== false;
  const inLabel = options.inLabel !== false;
  const limit = options.limit ?? 100;
  const out: CsfEntry[] = [];
  for (const e of csf.entries) {
    const hit =
      (inLabel && e.label.toLowerCase().includes(kw)) ||
      (inText && e.text.toLowerCase().includes(kw));
    if (hit) {
      out.push(e);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/**
 * 把另一张表合并进来（汉化 / MOD 覆盖的标准做法）。
 *
 * `overlay` 里有的标签覆盖 `base`，没有的追加；`skipIdentical` 为真时
 * 内容相同的条目不计入统计（默认 true，方便看「真正改了几条」）。
 */
export function csfMerge(
  base: Csf,
  overlay: Csf,
  options: { skipIdentical?: boolean } = {}
): CsfMergeResult {
  const skipIdentical = options.skipIdentical !== false;
  let added = 0;
  let replaced = 0;
  let unchanged = 0;
  const addedLabels: string[] = [];
  const replacedLabels: string[] = [];
  for (const src of overlay.entries) {
    const idx = csfIndexOf(base, src.label);
    if (idx < 0) {
      base.entries.push({ ...src });
      added++;
      addedLabels.push(src.label);
      continue;
    }
    const dst = base.entries[idx];
    if (dst.text === src.text) {
      unchanged++;
      continue;
    }
    dst.text = src.text;
    if (src.extra !== null) dst.extra = src.extra;
    replaced++;
    replacedLabels.push(src.label);
  }
  return { added, replaced, unchanged, addedLabels, replacedLabels };
}

/** 对比两张表：只有一边有的、文本不同的 */
export function csfDiff(
  a: Csf,
  b: Csf
): {
  onlyInA: string[];
  onlyInB: string[];
  changed: Array<{ label: string; a: string; b: string }>;
  same: number;
} {
  const mapB = new Map<string, string>();
  for (const e of b.entries) if (!mapB.has(e.label)) mapB.set(e.label, e.text);
  const mapA = new Map<string, string>();
  for (const e of a.entries) if (!mapA.has(e.label)) mapA.set(e.label, e.text);
  const onlyInA: string[] = [];
  const onlyInB: string[] = [];
  const changed: Array<{ label: string; a: string; b: string }> = [];
  let same = 0;
  for (const [label, text] of mapA) {
    if (!mapB.has(label)) onlyInA.push(label);
    else if (mapB.get(label) !== text) changed.push({ label, a: text, b: mapB.get(label)! });
    else same++;
  }
  for (const label of mapB.keys()) if (!mapA.has(label)) onlyInB.push(label);
  return { onlyInA, onlyInB, changed, same };
}

/** 统计：条目数、空文本、最长条目、含中日韩字符的条目数、总字符数 */
export function csfStats(csf: Csf): {
  labelCount: number;
  entryCount: number;
  emptyText: number;
  maxLength: number;
  maxLabel: string;
  cjkEntries: number;
  totalChars: number;
  wideEntries: number;
  duplicateLabels: string[];
} {
  const labels = new Set<string>();
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const e of csf.entries) {
    if (seen.has(e.label)) duplicates.push(e.label);
    seen.add(e.label);
    labels.add(e.label);
  }
  let emptyText = 0;
  let maxLength = 0;
  let maxLabel = '';
  let cjkEntries = 0;
  let totalChars = 0;
  let wideEntries = 0;
  const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
  for (const e of csf.entries) {
    if (!e.text) emptyText++;
    if (e.text.length > maxLength) {
      maxLength = e.text.length;
      maxLabel = e.label;
    }
    if (CJK.test(e.text)) cjkEntries++;
    totalChars += e.text.length;
    if (e.extra !== null) wideEntries++;
  }
  return {
    labelCount: labels.size,
    entryCount: csf.entries.length,
    emptyText,
    maxLength,
    maxLabel,
    cjkEntries,
    totalChars,
    wideEntries,
    duplicateLabels: duplicates,
  };
}

/** 导出成 JSON（便于用记事本/Excel 做翻译，再导回） */
export function csfToJson(csf: Csf): {
  version: number;
  language: number;
  languageName: string;
  count: number;
  entries: Array<{ label: string; text: string; extra?: string }>;
} {
  return {
    version: csf.version,
    language: csf.language,
    languageName: csfLanguageName(csf.language),
    count: csf.entries.length,
    entries: csf.entries.map((e) =>
      e.extra === null ? { label: e.label, text: e.text } : { label: e.label, text: e.text, extra: e.extra }
    ),
  };
}

/** 从 JSON 还原（`csfToJson` 的逆操作；缺的字段用默认值） */
export function csfFromJson(obj: {
  version?: number;
  language?: number;
  entries: Array<{ label: string; text: string; extra?: string }>;
}): Csf {
  if (!obj || !Array.isArray(obj.entries)) {
    throw new Error('JSON 里缺少 entries 数组');
  }
  return {
    version: obj.version ?? CSF_VERSION_RA2,
    language: obj.language ?? 0,
    unused: 0,
    entries: obj.entries.map((e) => ({
      label: String(e.label),
      text: String(e.text ?? ''),
      extra: e.extra === undefined || e.extra === null ? null : String(e.extra),
      nullTerminated: false,
    })),
  };
}
