/**
 * Westwood MIX 归档容器（RA2 / YR / TS / TD / RA1）
 *
 * 本实现由以下**公开实现 + 真实游戏文件**交叉验证（2026-10）：
 *
 *   1. `reference/shpbuilder-src/Mix_File.pas`（XCC 常量 / 头部流程）
 *   2. ccmix（OmniBlade，MIT）`src/mix_header.cpp` / `src/mix_file.cpp` / `src/mixid.cpp`
 *      → 头部布局、加密头解密流程、偏移语义、ID 哈希算法
 *   3. `docs.rs/cnc-formats`（MIT/Apache-2.0）MIX 模块说明（CRC 算法、LMD 格式）
 *   4. 真实样本实测（<游戏目录>3）：
 *      - `ra2.mix` / `ra2md.mix` / `language.mix`：加密 + SHA1 校验（flags = 0x30000），
 *        Blowfish 解密后 21/25/6 个条目 100% 能在 XCC 全局数据库的 RA2 文件名表中命中
 *      - `langmd.mix`：未加密 + 校验（flags = 0x10000，尾部 20 字节 SHA1）
 *      - `expandmo10.mix` / `expandmo11.mix`：旧式"简单头"（u16 文件数 + u32 body 大小）
 *      - `expandmo41/42/43/90/98.mix`：新式头（u32 flags + u16 文件数 + u32 body 大小），
 *        其中 41/42/43/98 同时带 XCC 局部文件名数据库（local mix database）
 *
 * ── 头部两种布局（由首个 u32 的低 16 位判定）─────────────────────────────
 * 旧式（simple / TD、RA1 风格；低 16 位 != 0）：
 *   u16 c_files; u32 body_size; { u32 id; u32 offset; u32 size } × c_files; data
 * 新式（RA2/TS；低 16 位 == 0）：
 *   u32 flags; u16 c_files; u32 body_size; { u32 id; u32 offset; u32 size } × c_files; data
 *   若 flags & 0x00020000（加密）：
 *     u32 flags; u8 key_source[80]; 加密区
 *     加密区 = { u16 c_files; u32 body_size; 索引(c_files*12) } 按 8 字节块加密，
 *     数据起点 = 84 + ceil((c_files*12 + 6) / 8) * 8
 *   若 flags & 0x00010000（校验）：body 之后追加 20 字节 SHA1（对 body 计算）
 *
 * ── 偏移语义 ────────────────────────────────────────────────────────────
 * 索引里的 offset 是**相对数据区起点**（文件头 + 索引之后）的偏移，
 * 不是文件绝对偏移。本模块给每个条目附带 `absoluteOffset` 便于直接切片。
 *
 * ── 文件名 ID 哈希 ──────────────────────────────────────────────────────
 * 基础算法是 **标准 IEEE 802.3 CRC-32**（反射多项式 0xEDB88320、
 * init=0xFFFFFFFF、xorout=0xFFFFFFFF），输入为文件名的全大写形式
 * —— 这一点由 reverse-analyst 从 gamemd.exe 抽名并对真实 MIX 交叉碰撞确认。
 *
 * 但 Westwood 在算 CRC 前还会把文件名**补到 4 字节的倍数**（长度 len % 4 != 0 时）：
 *   先追加一个值为 (len & 3) 的字节，再重复「最后一组 4 字节的首字节」
 *   (3 - (len & 3)) 次。
 * 也就是说：`mixIdFromName = IEEE_CRC32(大写 + Westwood 补位)`。
 * 长度正好是 4 的倍数时与纯 IEEE CRC32 完全相同；否则两者不同。
 *
 * 实测证据：
 *   - `mixIdFromName('local mix database.dat') === 0x366E051F`（RA2 的 LMD ID，
 *     mapsmo03.mix 的唯一条目用的正是这个 ID）
 *   - 真实 `ra2.mix`：21 个条目 21/21 命中（纯 IEEE 0/21）
 *   - `expandmo41.mix` 内部 LMD 的 26 个文件名反算 26/26 命中
 *   - `UIMD.INI`（8 字节，补位无影响）在 expandmo99.mix 中内容确为
 *     "Mental Omega 3.3.6 UI CONTROL FILE"；`MAINBTTN.PAL`（12 字节）在
 *     expandmo96.mix 中正好 768 字节；`RA2TS_L.BIK`（11 字节，**非 4 的倍数**）
 *     在 language.mix / langmd.mix 等中命中且内容以 "BIKi" 开头
 *     —— 这一条直接排除「纯 IEEE 不补位」的说法。
 * TD/RA1 使用另一种 "rotate-left-1 + add" 的经典 Westwood CRC
 * （`mixIdClassicFromName`，同一字符串得 0x54C2D545）。
 * 纯 IEEE（不补位）版本也导出为 `mixIdIeeeFromName`，仅用于对照/校验。
 *
 * ── 加密 ────────────────────────────────────────────────────────────────
 * 80 字节 key_source 是 RSA 公钥加密后的两段 40 字节小端大整数；用公开模数
 * （Base64 "AihRvNoIbTn85FZRYNZRcT+i6KpU+maCsEqr3Q5q+LDB5tH7Tz2qQ38V"，
 * 即 DER INTEGER 0x51bcda…7f15，指数 65537）各做一次模幂，按 XCC 的
 * `(高块 << 312) + 低块` 组合并取低 56 字节即 Blowfish key（小端）。
 * 加密区的每个 8 字节块按大端双字送入标准 Blowfish ECB 解密。
 * 写出加密 MIX 需要 RSA 私钥，暂未实现（TODO）。
 *
 * 本文件不依赖任何第三方库；Blowfish 的 P/S 初值由 π 的十六进制小数位现场
 * 生成（BigInt 整数运算，约 50ms，惰性执行一次），并有标准测试向量自检。
 */
import { closeSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';

// ─────────────────────────────────────────────────────────────────────────────
// 常量
// ─────────────────────────────────────────────────────────────────────────────

/** 新式头：带 20 字节 SHA1 校验 */
export const MIX_FLAG_CHECKSUM = 0x00010000;
/** 新式头：文件名/索引区加密（Blowfish） */
export const MIX_FLAG_ENCRYPTED = 0x00020000;
/** 加密 MIX 的 key_source 长度 */
export const MIX_KEY_SOURCE_SIZE = 80;
/** Blowfish key 长度 */
export const MIX_KEY_SIZE = 56;
/** 索引条目长度 */
export const MIX_INDEX_ENTRY_SIZE = 12;
/** 尾部 SHA1 长度 */
export const MIX_CHECKSUM_SIZE = 20;
/** 索引条目数的安全上限（RA1 的 MAIN.MIX 约 6.4 万条） */
export const MIX_MAX_FILES = 131072;

/** "local mix database.dat" 在 RA2/TS 下的 ID（TS CRC32） */
export const MIX_LMD_ID_RA2 = 0x366e051f;
/** "local mix database.dat" 在 TD/RA1 下的 ID（经典 Westwood CRC） */
export const MIX_LMD_ID_CLASSIC = 0x54c2d545;
/** 局部文件名数据库自身的文件名 */
export const MIX_LMD_NAME = 'local mix database.dat';
/** Renegade MIX 签名 "MIX1"（不支持） */
const REN_SIG = 0x3158494d;

/** 游戏类型（与 XCC / ccmix 的 t_game 一致） */
export type MixGame = 'td' | 'ra' | 'ts' | 'ra2';
const GAME_INDEX: Record<MixGame, number> = { td: 0, ra: 1, ts: 2, ra2: 3 };

// ─────────────────────────────────────────────────────────────────────────────
// 基础读写（统一小端；不用 Buffer，保证 Uint8Array 通用）
// ─────────────────────────────────────────────────────────────────────────────

function readU16(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8);
}

function readU32(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

function writeU16(b: Uint8Array, o: number, v: number): void {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
}

function writeU32(b: Uint8Array, o: number, v: number): void {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
  b[o + 2] = (v >>> 16) & 0xff;
  b[o + 3] = (v >>> 24) & 0xff;
}

function readCString(b: Uint8Array, o: number): { text: string; next: number } | null {
  if (o >= b.length) return null;
  let end = o;
  while (end < b.length && b[end] !== 0) end++;
  if (end >= b.length) return null;
  let text = '';
  for (let i = o; i < end; i++) text += String.fromCharCode(b[i]);
  return { text, next: end + 1 };
}

/** 仅大写 ASCII 字母（Westwood 文件名约定，避免 Unicode 大小写差异） */
function toUpperAscii(name: string): Uint8Array {
  const out = new Uint8Array(name.length);
  for (let i = 0; i < name.length; i++) {
    let c = name.charCodeAt(i) & 0xff;
    if (c >= 0x61 && c <= 0x7a) c -= 0x20;
    out[i] = c;
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// 文件名 ID 哈希
// ─────────────────────────────────────────────────────────────────────────────

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let rv = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) rv = (rv >>> 8) ^ CRC32_TABLE[(rv ^ bytes[i]) & 0xff];
  return (~rv) >>> 0;
}

/**
 * RA2 / TS 的文件名 ID：**IEEE CRC-32（大写文件名）+ Westwood 4 字节补位**。
 *
 * 补位规则（逆向自 ccmix `MixID::idGen`，并由真实 MIX 逐条验证）：文件名先
 * 转大写；若长度不是 4 的倍数，先追加一个值为 `len & 3` 的字节，再重复
 * "最后一组 4 字节里的第一个字节" `3 - (len & 3)` 次，把长度补到 4 的倍数
 * 后计算标准反射 CRC32（多项式 0xEDB88320 / init 0xFFFFFFFF / xorout 0xFFFFFFFF）。
 *
 * 与 reverse-analyst 的结论一致，唯一补充是这条 Westwood 补位：
 * 长度是 4 的倍数时与纯 IEEE CRC-32 完全相同（如 MAINBTTN.PAL / UIMD.INI），
 * 否则必须补位才能命中（如 11 字节的 RA2TS_L.BIK、7 字节的 tem.mix，
 * 纯 IEEE 版本见 `mixIdIeeeFromName`）。
 *
 * 验证：`mixIdFromName('local mix database.dat') === 0x366E051F`；
 * 真实 `ra2.mix` 的 21 个条目、`expandmo41.mix` 局部库的 26 个文件名全部命中。
 */
export function mixIdFromName(name: string): number {
  const upper = toUpperAscii(name);
  const len = upper.length;
  const whole = len >>> 2;
  if ((len & 3) === 0) return crc32(upper);
  const padded = new Uint8Array(len + 1 + (3 - (len & 3)));
  padded.set(upper, 0);
  let pos = len;
  padded[pos++] = len - (whole << 2);
  const firstByteOfLastGroup = upper[whole << 2];
  const repeat = 3 - (len & 3);
  for (let i = 0; i < repeat; i++) padded[pos++] = firstByteOfLastGroup;
  return crc32(padded);
}

/**
 * 纯 IEEE 802.3 CRC-32（文件名转大写、**不做 Westwood 补位**）。
 *
 * 只用于对照与校验：长度是 4 的倍数时与 `mixIdFromName` 相同，
 * 否则一般不同（真实 MIX 用的是补位版本，见模块头注释的实测证据）。
 */
export function mixIdIeeeFromName(name: string): number {
  return crc32(toUpperAscii(name));
}

/** `docs/reverse-engineering/MIX-HASH.md` 的命名兼容：`mixId` = 补位版真实算法 */
export const mixId = mixIdFromName;
/** 文档命名兼容：`mixIdIeee` = 纯 IEEE 对照版 */
export const mixIdIeee = mixIdIeeeFromName;

/**
 * TD / RA1 风格的经典 Westwood CRC（每 4 字节一组：`rotl(id,1) + le32(word)`）。
 *
 * 与 ccmix `MixID::idGen` 中 `game <= game_ra` 分支一致，
 * 即 `docs.rs/cnc-formats` 描述的 "rotate_left(CRC,1) + u32_le(group)"。
 */
export function mixIdClassicFromName(name: string): number {
  const upper = toUpperAscii(name);
  let id = 0;
  for (let i = 0; i < upper.length; i += 4) {
    let word = 0;
    for (let j = 0; j < 4; j++) {
      word >>>= 8;
      if (i + j < upper.length) word += upper[i + j] << 24;
    }
    id = ((id << 1) | (id >>> 31)) + word;
    id >>>= 0;
  }
  return id;
}

/** 按游戏选择文件名哈希：TD/RA1 用经典 CRC，TS/RA2 用 TS CRC32 */
export function mixIdForGame(name: string, game: MixGame): number {
  return GAME_INDEX[game] <= GAME_INDEX.ra ? mixIdClassicFromName(name) : mixIdFromName(name);
}

// ─────────────────────────────────────────────────────────────────────────────
// Blowfish（纯 TS，标准算法；P/S 初值 = π 的十六进制小数位）
// ─────────────────────────────────────────────────────────────────────────────

const BF_P_WORDS = 18;
const BF_S_WORDS = 1024;
let bfInitP: Uint32Array | null = null;
let bfInitS: Uint32Array | null = null;

/**
 * 生成 Blowfish 的 P-array 与 S-box 初值（π 的十六进制小数位）。
 *
 * 采用 Machin 公式 π = 16·atan(1/5) − 4·atan(1/239)，用 BigInt 定点整数运算，
 * 多算 4 个字再截断，保证前 1042 个字精确（截断误差只影响最后的字）。
 * 结果与 egoroof/blowfish.js 内置的常量串逐字一致（测试里有标准向量自检）。
 */
function initBlowfishTables(): void {
  if (bfInitP && bfInitS) return;
  const totalWords = BF_P_WORDS + BF_S_WORDS;
  const extraWords = 4;
  const hexDigits = (totalWords + extraWords) * 8;
  const scale = 1n << BigInt(hexDigits * 4);

  const atanInverse = (q: bigint): bigint => {
    let sum = 0n;
    let term = scale / q;
    const q2 = q * q;
    let k = 0n;
    let sign = 1n;
    while (term !== 0n) {
      sum += (sign * term) / (2n * k + 1n);
      term /= q2;
      k += 1n;
      sign = -sign;
    }
    return sum;
  };

  const pi = 16n * atanInverse(5n) - 4n * atanInverse(239n);
  const frac = pi - 3n * scale; // 去掉整数部分 3
  const words = new Uint32Array(totalWords + extraWords);
  const mask = 0xffffffffn;
  for (let i = 0; i < words.length; i++) {
    const shift = BigInt(hexDigits * 4 - 32 * (i + 1));
    words[i] = Number((frac >> shift) & mask);
  }
  bfInitP = words.slice(0, BF_P_WORDS);
  bfInitS = words.slice(BF_P_WORDS, BF_P_WORDS + BF_S_WORDS);
}

/**
 * 标准 Blowfish（ECB 单块）。
 *
 * 注意：Westwood 的 MIX 加密在喂数据时把 8 字节块按**大端双字**解释，
 * 解密后再按大端写回（与 Crypto++ `ECB_Mode<Blowfish>` 行为一致）。
 * `decryptEcb/encryptEcb` 已按此约定实现，可直接用于 MIX 头部。
 */
export class Blowfish {
  private readonly p: Uint32Array;
  private readonly s: Uint32Array;

  constructor(key: Uint8Array) {
    if (key.length === 0) throw new Error('Blowfish key 不能为空');
    initBlowfishTables();
    this.p = new Uint32Array(bfInitP!);
    this.s = new Uint32Array(bfInitS!);

    // 密钥按字节循环补齐（Crypto++ / egoroof 的实现方式）
    for (let i = 0; i < BF_P_WORDS; i++) {
      const b0 = key[(i * 4) % key.length];
      const b1 = key[(i * 4 + 1) % key.length];
      const b2 = key[(i * 4 + 2) % key.length];
      const b3 = key[(i * 4 + 3) % key.length];
      const word = ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
      this.p[i] = (this.p[i] ^ word) >>> 0;
    }

    let l = 0;
    let r = 0;
    for (let i = 0; i < BF_P_WORDS; i += 2) {
      const out = this.encryptBlock(l, r);
      l = out[0];
      r = out[1];
      this.p[i] = l;
      this.p[i + 1] = r;
    }
    for (let box = 0; box < 4; box++) {
      for (let i = 0; i < 256; i += 2) {
        const out = this.encryptBlock(l, r);
        l = out[0];
        r = out[1];
        this.s[box * 256 + i] = l;
        this.s[box * 256 + i + 1] = r;
      }
    }
  }

  private f(x: number): number {
    const s = this.s;
    return (((s[x >>> 24] + s[256 + ((x >>> 16) & 0xff)]) ^ s[512 + ((x >>> 8) & 0xff)]) +
      s[768 + (x & 0xff)]) >>> 0;
  }

  encryptBlock(l: number, r: number): [number, number] {
    const p = this.p;
    for (let i = 0; i < 16; i++) {
      l = (l ^ p[i]) >>> 0;
      r = (r ^ this.f(l)) >>> 0;
      const t = l;
      l = r;
      r = t;
    }
    const t = l;
    l = r;
    r = t;
    r = (r ^ p[16]) >>> 0;
    l = (l ^ p[17]) >>> 0;
    return [l, r];
  }

  decryptBlock(l: number, r: number): [number, number] {
    const p = this.p;
    for (let i = 17; i >= 2; i--) {
      l = (l ^ p[i]) >>> 0;
      r = (r ^ this.f(l)) >>> 0;
      const t = l;
      l = r;
      r = t;
    }
    const t = l;
    l = r;
    r = t;
    r = (r ^ p[1]) >>> 0;
    l = (l ^ p[0]) >>> 0;
    return [l, r];
  }

  /** 8 字节块 ECB 加密（大端双字），输入长度必须是 8 的倍数 */
  encryptEcb(data: Uint8Array): Uint8Array {
    if (data.length % 8 !== 0) throw new Error(`Blowfish ECB 数据长度必须是 8 的倍数: ${data.length}`);
    const out = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i += 8) {
      const l = readU32BE(data, i);
      const r = readU32BE(data, i + 4);
      const enc = this.encryptBlock(l, r);
      writeU32BE(out, i, enc[0]);
      writeU32BE(out, i + 4, enc[1]);
    }
    return out;
  }

  /** 8 字节块 ECB 解密（大端双字），输入长度必须是 8 的倍数 */
  decryptEcb(data: Uint8Array): Uint8Array {
    if (data.length % 8 !== 0) throw new Error(`Blowfish ECB 数据长度必须是 8 的倍数: ${data.length}`);
    const out = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i += 8) {
      const l = readU32BE(data, i);
      const r = readU32BE(data, i + 4);
      const dec = this.decryptBlock(l, r);
      writeU32BE(out, i, dec[0]);
      writeU32BE(out, i + 4, dec[1]);
    }
    return out;
  }
}

function readU32BE(b: Uint8Array, o: number): number {
  return (
    (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]
  ) >>> 0;
}

function writeU32BE(b: Uint8Array, o: number, v: number): void {
  b[o] = (v >>> 24) & 0xff;
  b[o + 1] = (v >>> 16) & 0xff;
  b[o + 2] = (v >>> 8) & 0xff;
  b[o + 3] = v & 0xff;
}

// ─────────────────────────────────────────────────────────────────────────────
// RSA / MIX 密钥派生
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Westwood MIX 加密用的 RSA 公钥（Base64，无填充）。
 * 解码后为 DER `02 28` + 40 字节大端模数，即
 * 0x51bcda086d39fce4565160d651713fa2e8aa54fa6682b04aabdd0e6af8b0c1e6d1fb4f3daa437f15。
 */
const MIX_PUBLIC_KEY_B64 = 'AihRvNoIbTn85FZRYNZRcT+i6KpU+maCsEqr3Q5q+LDB5tH7Tz2qQ38V';
const MIX_PUBLIC_EXPONENT = 65537n;
let cachedModulus: { modulus: bigint; bits: number; chunkIn: number } | null = null;

function decodeBase64(text: string): Uint8Array {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < text.length; i++) {
    const v = alphabet.indexOf(text[i]);
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    while (bits >= 8) {
      bits -= 8;
      out.push((acc >>> bits) & 0xff);
      acc &= (1 << bits) - 1;
    }
  }
  return Uint8Array.from(out);
}

function bytesToBigIntBE(bytes: Uint8Array): bigint {
  let v = 0n;
  for (let i = 0; i < bytes.length; i++) v = (v << 8n) | BigInt(bytes[i]);
  return v;
}

function bytesToBigIntLE(bytes: Uint8Array): bigint {
  let v = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(bytes[i]);
  return v;
}

function bigIntToBytesLE(value: bigint, length: number): Uint8Array {
  const out = new Uint8Array(length);
  let v = value;
  for (let i = 0; i < length; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let b = base % modulus;
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % modulus;
    b = (b * b) % modulus;
    e >>= 1n;
  }
  return result;
}

function mixPublicKey(): { modulus: bigint; bits: number; chunkIn: number } {
  if (cachedModulus) return cachedModulus;
  const raw = decodeBase64(MIX_PUBLIC_KEY_B64);
  let modulusBytes: Uint8Array;
  if (raw.length >= 2 && raw[0] === 0x02) {
    const len = raw[1];
    modulusBytes = raw.subarray(2, 2 + len);
  } else {
    modulusBytes = raw;
  }
  const modulus = bytesToBigIntBE(modulusBytes);
  const bits = modulus.toString(2).length;
  cachedModulus = { modulus, bits, chunkIn: Math.floor((bits - 1) / 8) + 1 };
  return cachedModulus;
}

/** MIX 公钥模数（测试/调试用） */
export function mixPublicKeyModulus(): bigint {
  return mixPublicKey().modulus;
}

/**
 * 由 80 字节 key_source 派生 56 字节 Blowfish key。
 *
 * 算法（ccmix `MixHeader::setKey`，已用真实 ra2.mix / ra2md.mix / language.mix 验证）：
 *   1. key_source 倒序后切成两段 40 字节 → 各按大端大整数解释，等价于
 *      「原始 key_source[0..40] 按小端」与「原始 key_source[40..80] 按小端」
 *   2. 两段分别做 RSA 公钥变换：`x^65537 mod n`
 *   3. `combined = (高块 << 312) + 低块`，取低 56 字节（小端）即 key
 *
 * 这里的 312 = 8 × 39，其中 39 = (模数位数 − 1) / 8；换模数时按同样公式推导。
 */
export function deriveBlowfishKey(keySource: Uint8Array): Uint8Array {
  if (keySource.length < MIX_KEY_SOURCE_SIZE) {
    throw new Error(`key_source 太短: ${keySource.length}（应为 ${MIX_KEY_SOURCE_SIZE}）`);
  }
  const { modulus, bits, chunkIn } = mixPublicKey();
  const chunkOut = chunkIn - 1; // 39
  const lowChunk = keySource.subarray(0, chunkIn);
  const highChunk = keySource.subarray(chunkIn, chunkIn * 2);
  const low = modPow(bytesToBigIntLE(lowChunk), MIX_PUBLIC_EXPONENT, modulus);
  const high = modPow(bytesToBigIntLE(highChunk), MIX_PUBLIC_EXPONENT, modulus);
  const combined =
    ((high << BigInt(8 * chunkOut)) + low) & ((1n << BigInt(8 * MIX_KEY_SIZE)) - 1n);
  void bits;
  return bigIntToBytesLE(combined, MIX_KEY_SIZE);
}

// ─────────────────────────────────────────────────────────────────────────────
// MIX 解析
// ─────────────────────────────────────────────────────────────────────────────

/** 一个 MIX 索引条目 */
export interface MixFile {
  /** 文件名哈希（见 `mixIdFromName`） */
  id: number;
  /** 相对数据区起点的偏移（索引原值） */
  offset: number;
  /** 文件长度 */
  size: number;
  /** 解析出的文件名（若有局部/全局文件名库） */
  name?: string;
  /** 文件内绝对偏移 = 数据区起点 + offset（解析器自动填好） */
  absoluteOffset?: number;
  /**
   * 条目是否可信：offset/size 不是 0xFFFFFFFF 占位，且落在数据区内。
   * 少数第三方打包器会写全 1 的占位条目（例如 LMD 未写入）。
   */
  valid?: boolean;
}

/** mcp-server 使用的别名 */
export type MixEntry = MixFile;

export interface Mix {
  /** 头部 flags；旧式简单头按约定视为 0 */
  flags: number;
  encrypted: boolean;
  files: MixFile[];
  /** 是否为旧式简单头（u16 文件数 + u32 body 大小） */
  simpleHeader: boolean;
  hasChecksum: boolean;
  /** 头部声明的 body 字节数（个别第三方打包器会写错，见 warnings） */
  bodySize: number;
  /** 数据区起始偏移（文件头 + 索引 [+ 加密对齐]） */
  headerSize: number;
  /** 数据区实际可用长度（已扣除尾部 20 字节 SHA1） */
  dataLength: number;
  /** 加密 MIX 的 80 字节 key_source */
  keySource?: Uint8Array;
  /** 派生出的 56 字节 Blowfish key */
  key?: Uint8Array;
  /** 解析告警（例如 bodySize 与文件长度不一致、存在无效条目） */
  warnings: string[];
}

type ReadFn = (offset: number, length: number) => Uint8Array;

function readExactly(read: ReadFn, offset: number, length: number, what: string): Uint8Array {
  if (length === 0) return new Uint8Array(0);
  const data = read(offset, length);
  if (data.length !== length) {
    throw new Error(`MIX 读取 ${what} 失败: 需要 ${length} 字节，实际 ${data.length}（偏移 ${offset}）`);
  }
  return data;
}

function createMixFromIndex(
  flags: number,
  encrypted: boolean,
  simpleHeader: boolean,
  hasChecksum: boolean,
  count: number,
  bodySize: number,
  headerSize: number,
  indexBytes: Uint8Array,
  fileLength: number,
  keySource: Uint8Array | undefined,
  key: Uint8Array | undefined
): Mix {
  const warnings: string[] = [];
  if (count > MIX_MAX_FILES) {
    throw new Error(`MIX 文件数异常: ${count}（上限 ${MIX_MAX_FILES}）`);
  }
  if (headerSize > fileLength && count > 0) {
    throw new Error(`MIX 头部越界: 数据起点 ${headerSize} > 文件长度 ${fileLength}`);
  }
  if (indexBytes.length < count * MIX_INDEX_ENTRY_SIZE) {
    throw new Error(
      `MIX 索引不完整: 需要 ${count * MIX_INDEX_ENTRY_SIZE} 字节，实际 ${indexBytes.length}`
    );
  }
  const dataLength = Math.max(0, fileLength - headerSize - (hasChecksum ? MIX_CHECKSUM_SIZE : 0));
  if (bodySize !== dataLength) {
    warnings.push(
      `头部 body 大小 ${bodySize} 与文件实际可用数据 ${dataLength} 不一致（以文件实际长度为准）`
    );
  }

  const files: MixFile[] = [];
  let placeholder = 0;
  let outOfRange = 0;
  for (let i = 0; i < count; i++) {
    const o = i * MIX_INDEX_ENTRY_SIZE;
    const id = readU32(indexBytes, o);
    const offset = readU32(indexBytes, o + 4);
    const size = readU32(indexBytes, o + 8);
    let valid = true;
    if (offset === 0xffffffff || size === 0xffffffff) {
      valid = false;
      placeholder++;
    } else if (offset + size > dataLength) {
      valid = false;
      outOfRange++;
    }
    files.push({
      id,
      offset,
      size,
      absoluteOffset: headerSize + offset,
      valid,
    });
  }
  if (placeholder > 0) {
    warnings.push(`有 ${placeholder} 个索引条目是全 1 占位（没有实际数据）`);
  }
  if (outOfRange > 0) {
    warnings.push(`有 ${outOfRange} 个索引条目超出数据区范围（dataLength=${dataLength}）`);
  }

  return {
    flags,
    encrypted,
    files,
    simpleHeader,
    hasChecksum,
    bodySize,
    headerSize,
    dataLength,
    keySource,
    key,
    warnings,
  };
}

/**
 * 从"按需读取"的函数解析 MIX 头部与索引。
 * @param read    (offset, length) => 字节；允许只读到文件尾部为止
 * @param fileLength 整个 MIX 文件的字节数
 */
function parseMixInternal(read: ReadFn, fileLength: number): Mix {
  if (fileLength < 6) throw new Error(`MIX 文件太小: ${fileLength} 字节`);

  const head = readExactly(read, 0, Math.min(10, fileLength), '头部');
  const firstU32 = readU32(head, 0);
  if (firstU32 === REN_SIG) {
    throw new Error('Renegade MIX（MIX1 签名）暂不支持');
  }

  const simpleHeader = (firstU32 & 0xffff) !== 0;
  if (simpleHeader) {
    const count = readU16(head, 0);
    const bodySize = readU32(head, 2);
    const headerSize = 6 + count * MIX_INDEX_ENTRY_SIZE;
    const index = readExactly(read, 6, count * MIX_INDEX_ENTRY_SIZE, '索引');
    return createMixFromIndex(
      0,
      false,
      true,
      false,
      count,
      bodySize,
      headerSize,
      index,
      fileLength,
      undefined,
      undefined
    );
  }

  const flags = firstU32;
  const encrypted = (flags & MIX_FLAG_ENCRYPTED) !== 0;
  const hasChecksum = (flags & MIX_FLAG_CHECKSUM) !== 0;

  if (encrypted) {
    const base = readExactly(read, 0, 84 + 8, '加密头部');
    const keySource = base.slice(4, 84);
    const key = deriveBlowfishKey(keySource);
    const bf = new Blowfish(key);
    const firstBlock = bf.decryptEcb(base.subarray(84, 92));
    const count = readU16(firstBlock, 0);
    const bodySize = readU32(firstBlock, 2);
    if (count > MIX_MAX_FILES) {
      throw new Error(`MIX 文件数异常: ${count}（上限 ${MIX_MAX_FILES}，解密失败？）`);
    }
    const extraBlocks = count > 0 ? Math.ceil((count * MIX_INDEX_ENTRY_SIZE - 2) / 8) : 0;
    const headerSize = 84 + 8 + extraBlocks * 8;
    const encryptedArea = readExactly(read, 84, 8 + extraBlocks * 8, '加密索引');
    const decrypted = bf.decryptEcb(encryptedArea);
    const index = decrypted.subarray(6, 6 + count * MIX_INDEX_ENTRY_SIZE);
    return createMixFromIndex(
      flags,
      true,
      false,
      hasChecksum,
      count,
      bodySize,
      headerSize,
      index,
      fileLength,
      keySource,
      key
    );
  }

  const count = readU16(head, 4);
  const bodySize = readU32(head, 6);
  const headerSize = 10 + count * MIX_INDEX_ENTRY_SIZE;
  const index = readExactly(read, 10, count * MIX_INDEX_ENTRY_SIZE, '索引');
  return createMixFromIndex(
    flags,
    false,
    false,
    hasChecksum,
    count,
    bodySize,
    headerSize,
    index,
    fileLength,
    undefined,
    undefined
  );
}

/**
 * 从完整缓冲区解析 MIX 头部与索引。
 *
 * 注意：大文件（几十~几百 MB）请改用 `parseMixFile` / `MixReader`，
 * 它们用 `openSync/readSync` 只读头部与索引，不会把整个文件读进内存。
 */
export function decodeMixHeader(buf: Uint8Array): Mix {
  return parseMixInternal(
    (offset, length) => buf.subarray(offset, Math.min(offset + length, buf.length)),
    buf.length
  );
}

/** `decodeMixHeader` 的别名（便于调用方按语义命名） */
export const decodeMix = decodeMixHeader;

/**
 * 从完整缓冲区中取出一个 MIX 条目的数据。
 *
 * 需要条目带有 `absoluteOffset`（`decodeMixHeader` / `parseMixFile` 都会填）。
 * 若手工构造条目，请显式给出 `absoluteOffset`。
 */
export function extractMixFile(buf: Uint8Array, file: MixFile): Uint8Array {
  if (file.valid === false) {
    throw new Error(`MIX 条目无效（id=0x${file.id.toString(16)}，可能是占位或越界）`);
  }
  const absolute = file.absoluteOffset;
  if (absolute === undefined) {
    throw new Error('条目缺少 absoluteOffset，无法独立切片；请使用解析器返回的条目');
  }
  if (absolute < 0 || absolute + file.size > buf.length) {
    throw new Error(
      `MIX 条目越界: absoluteOffset=${absolute} size=${file.size} 文件长=${buf.length}`
    );
  }
  return buf.subarray(absolute, absolute + file.size);
}

// ─────────────────────────────────────────────────────────────────────────────
// 文件名数据库（XCC 局部 / 全局）
// ─────────────────────────────────────────────────────────────────────────────

/** XCC 局部文件名数据库（MIX 内部 "local mix database.dat"） */
export interface LocalMixDatabase {
  /** 数据库总字节数（头部里的 size 字段） */
  declaredSize: number;
  /** 游戏类型：0=TD 1=RA 2=TS 3=RA2 */
  gameType: number;
  /** 文件名列表 */
  names: string[];
}

const XCC_LMD_MARKER = 'XCC by Olaf van der Spek';
const XCC_LMD_MARKER_TAIL = [0x1a, 0x04, 0x17, 0x27, 0x10, 0x19, 0x80];

/**
 * 解析 XCC 局部文件名数据库（LMD）。
 *
 * 布局（ccmix `MixLMD` + 真实 mapsmo03.mix 验证）：
 *   u8  marker[32]        "XCC by Olaf van der Spek" + 7 字节版本标记 + NUL
 *   u32 declaredSize      整个 LMD 文件的字节数
 *   u32 xccType           0
 *   u32 xccVersion        0
 *   u32 gameType          0=TD 1=RA 2=TS 3=RA2
 *   u32 count
 *   cstring names[count]  （只有文件名，没有描述）
 */
export function parseLocalMixDatabase(data: Uint8Array): LocalMixDatabase | null {
  if (data.length < 52) return null;
  for (let i = 0; i < XCC_LMD_MARKER.length; i++) {
    if (data[i] !== XCC_LMD_MARKER.charCodeAt(i)) return null;
  }
  for (let i = 0; i < XCC_LMD_MARKER_TAIL.length; i++) {
    if (data[XCC_LMD_MARKER.length + i] !== XCC_LMD_MARKER_TAIL[i]) return null;
  }
  const declaredSize = readU32(data, 32);
  const gameType = readU32(data, 44);
  const count = readU32(data, 48);
  if (count > MIX_MAX_FILES) return null;
  const names: string[] = [];
  let pos = 52;
  for (let i = 0; i < count; i++) {
    const item = readCString(data, pos);
    if (!item) break;
    names.push(item.text);
    pos = item.next;
  }
  return { declaredSize, gameType, names };
}

/** 构造一个 XCC 局部文件名数据库（供 `createMix` 使用） */
export function buildLocalMixDatabase(names: string[], gameType = GAME_INDEX.ra2): Uint8Array {
  const marker = new Uint8Array(32);
  for (let i = 0; i < XCC_LMD_MARKER.length; i++) marker[i] = XCC_LMD_MARKER.charCodeAt(i);
  marker.set(XCC_LMD_MARKER_TAIL, XCC_LMD_MARKER.length);
  marker[31] = 0;

  const encoder = (text: string): Uint8Array => {
    const out = new Uint8Array(text.length + 1);
    for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
    return out;
  };
  const nameBytes = names.map(encoder);
  const total =
    52 + nameBytes.reduce((acc, item) => acc + item.length, 0);
  const out = new Uint8Array(total);
  out.set(marker, 0);
  writeU32(out, 32, total);
  writeU32(out, 36, 0);
  writeU32(out, 40, 0);
  writeU32(out, 44, gameType);
  writeU32(out, 48, names.length);
  let pos = 52;
  for (const bytes of nameBytes) {
    out.set(bytes, pos);
    pos += bytes.length;
  }
  return out;
}

/** XCC 全局文件名数据库（`global mix database.dat`，四段顺序：TD / RA / TS / RA2） */
export interface GlobalMixDatabase {
  td: string[];
  ra: string[];
  ts: string[];
  ra2: string[];
}

/**
 * 解析 XCC 全局文件名数据库。
 *
 * 布局：4 个连续子库，每个 = u32 count + count × (cstring 文件名, cstring 描述)。
 * 真实文件 `<工具目录>\XCC\global mix database.dat`（408,131 字节）
 * 实测：TD 2070 / RA 2356 / TS 5208 / RA2 14386 条，正好把文件读到末尾。
 * （注意：这是"全局"库，条目带描述；MIX 内部的局部库 LMD 只有文件名。）
 */
export function parseGlobalMixDatabase(data: Uint8Array): GlobalMixDatabase {
  const result: GlobalMixDatabase = { td: [], ra: [], ts: [], ra2: [] };
  const keys: Array<keyof GlobalMixDatabase> = ['td', 'ra', 'ts', 'ra2'];
  let pos = 0;
  for (const key of keys) {
    if (pos + 4 > data.length) break;
    const count = readU32(data, pos);
    pos += 4;
    if (count > MIX_MAX_FILES * 8) break;
    const names: string[] = [];
    for (let i = 0; i < count; i++) {
      const name = readCString(data, pos);
      if (!name) break;
      names.push(name.text);
      pos = name.next;
      const desc = readCString(data, pos);
      if (!desc) break;
      pos = desc.next;
    }
    result[key] = names;
  }
  return result;
}

/** 从全局数据库为指定游戏建立 ID → 文件名映射 */
export function buildMixNameMap(
  db: GlobalMixDatabase,
  game: MixGame = 'ra2'
): Map<number, string> {
  const map = new Map<number, string>();
  for (const name of db[game]) map.set(mixIdForGame(name, game), name);
  return map;
}

/** 解析局部库：把 names 按 LMD 自带的 gameType 折算成 ID */
export function buildLocalMixNameMap(lmd: LocalMixDatabase): Map<number, string> {
  const game: MixGame =
    lmd.gameType === 0 ? 'td' : lmd.gameType === 1 ? 'ra' : lmd.gameType === 2 ? 'ts' : 'ra2';
  const map = new Map<number, string>();
  for (const name of lmd.names) map.set(mixIdForGame(name, game), name);
  return map;
}

/** 给 MIX 条目补上文件名（原地修改并返回） */
export function applyMixNames(mix: Mix, names: Map<number, string>): Mix {
  for (const file of mix.files) {
    const name = names.get(file.id);
    if (name !== undefined) file.name = name;
  }
  return mix;
}

// ─────────────────────────────────────────────────────────────────────────────
// 文件系统 API（大文件按需读取）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * MIX 文件读取器：用 `openSync/readSync` 按需读取头部、索引与单个条目，
 * 不会把整个（可能几百 MB 的）MIX 读进内存。
 */
export class MixReader {
  readonly path: string;
  readonly mix: Mix;
  private readonly fd: number;

  private constructor(path: string, fd: number, mix: Mix) {
    this.path = path;
    this.fd = fd;
    this.mix = mix;
  }

  /** 打开 MIX：只读取头部与索引（加密时含解密），并尝试解析局部文件名库 */
  static open(path: string): MixReader {
    const fd = openSync(path, 'r');
    try {
      const size = statSync(path).size;
      const mix = parseMixInternal((offset, length) => {
        const expected = Math.max(0, Math.min(length, size - offset));
        const buf = new Uint8Array(expected);
        const got = readSync(fd, buf, 0, expected, offset);
        return got === expected ? buf : buf.subarray(0, got);
      }, size);

      // 尝试用 MIX 内部的局部文件名数据库补名字（LMD 一般很小，直接读）
      const lmdEntry = mix.files.find(
        (f) => f.valid !== false && (f.id === MIX_LMD_ID_RA2 || f.id === MIX_LMD_ID_CLASSIC)
      );
      if (lmdEntry) {
        try {
          const data = readSyncEntry(fd, size, lmdEntry);
          const lmd = parseLocalMixDatabase(data);
          if (lmd) applyMixNames(mix, buildLocalMixNameMap(lmd));
        } catch {
          // 局部库损坏不影响主流程
        }
      }
      return new MixReader(path, fd, mix);
    } catch (err) {
      closeSync(fd);
      throw err;
    }
  }

  /** 读取一个条目的内容 */
  readEntry(file: MixFile): Uint8Array {
    return readSyncEntry(this.fd, statSync(this.path).size, file);
  }

  /** 按 ID 查找条目（同名 ID 冲突时取第一个） */
  findById(id: number): MixFile | undefined {
    return this.mix.files.find((f) => f.id === id);
  }

  /** 按文件名查找条目（需要局部库或外部名字库先补好名字） */
  findByName(name: string): MixFile | undefined {
    const upper = name.toUpperCase();
    return this.mix.files.find((f) => (f.name ?? '').toUpperCase() === upper);
  }

  /** 解出全部（或筛选后的）条目到目录 */
  extractTo(
    outDir: string,
    filter?: string | ((file: MixFile) => boolean)
  ): { files: string[]; extracted: number; skipped: number; outDir: string } {
    mkdirSync(outDir, { recursive: true });
    const predicate = makeFilter(filter);
    const written: string[] = [];
    let skipped = 0;
    for (const file of this.mix.files) {
      if (!predicate(file)) {
        skipped++;
        continue;
      }
      const data = this.readEntry(file);
      const outPath = join(outDir, safeMixFileName(file));
      writeFileSync(outPath, data);
      written.push(outPath);
    }
    return { files: written, extracted: written.length, skipped, outDir };
  }

  close(): void {
    closeSync(this.fd);
  }
}

function readSyncEntry(fd: number, fileLength: number, file: MixFile): Uint8Array {
  if (file.valid === false) {
    throw new Error(`MIX 条目无效（id=0x${file.id.toString(16)}），无法读取`);
  }
  const absolute = file.absoluteOffset ?? file.offset;
  if (absolute + file.size > fileLength) {
    throw new Error(
      `MIX 条目越界: absoluteOffset=${absolute} size=${file.size} 文件长=${fileLength}`
    );
  }
  const buf = new Uint8Array(file.size);
  let readTotal = 0;
  while (readTotal < file.size) {
    const got = readSync(fd, buf, readTotal, file.size - readTotal, absolute + readTotal);
    if (got <= 0) throw new Error(`MIX 条目读取中断（已读 ${readTotal}/${file.size}）`);
    readTotal += got;
  }
  return buf;
}

function makeFilter(
  filter?: string | ((file: MixFile) => boolean)
): (file: MixFile) => boolean {
  if (typeof filter === 'function') return filter;
  if (filter === undefined) return (file) => file.valid !== false;
  const needle = filter.toUpperCase();
  const idHex = /^0X[0-9A-F]{1,8}$/.test(needle) ? parseInt(needle.slice(2), 16) : undefined;
  const idDec = /^[0-9]{1,10}$/.test(needle) ? Number(needle) : undefined;
  return (file) => {
    if (file.valid === false) return false;
    if (idHex !== undefined && file.id === idHex) return true;
    if (idDec !== undefined && file.id === idDec) return true;
    const name = (file.name ?? '').toUpperCase();
    return name !== '' && (name === needle || name.includes(needle));
  };
}

/** 把 MIX 条目变成安全的文件名（无名字时用 [id]XXXXXXXX） */
export function safeMixFileName(file: MixFile): string {
  let name = file.name;
  if (!name) return `[id]${file.id.toString(16).padStart(8, '0')}`;
  name = basename(name.replace(/\\/g, '/'));
  name = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
  if (name === '' || name === '.' || name === '..') {
    return `[id]${file.id.toString(16).padStart(8, '0')}`;
  }
  return name;
}

/** 解析 MIX 文件（只读头部与索引；不会整文件读入内存） */
export function parseMixFile(path: string): Mix {
  const reader = MixReader.open(path);
  try {
    return reader.mix;
  } finally {
    reader.close();
  }
}

/** 列出 MIX 内条目（已尽可能补上文件名） */
export function listMixFiles(path: string): MixFile[] {
  return parseMixFile(path).files;
}

/** 读取 MIX 内单个条目（按需读文件，不会整文件载入） */
export function readMixEntry(path: string, file: MixFile): Uint8Array {
  const reader = MixReader.open(path);
  try {
    const entry =
      reader.mix.files.find((f) => f.id === file.id) ??
      (file as MixFile);
    return reader.readEntry(entry);
  } finally {
    reader.close();
  }
}

/**
 * 解包 MIX 到目录。
 *
 * @param filter 字符串（文件名/子串、ID 的十六进制 `0x...` 或十进制）或谓词
 */
export function extractMix(
  path: string,
  outDir: string,
  filter?: string | ((file: MixFile) => boolean)
): { files: string[]; extracted: number; skipped: number; outDir: string } {
  const reader = MixReader.open(path);
  try {
    return reader.extractTo(outDir, filter);
  } finally {
    reader.close();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 创建 MIX
// ─────────────────────────────────────────────────────────────────────────────

export interface CreateMixOptions {
  /** 是否写入 XCC 局部文件名数据库（默认 false） */
  includeLmd?: boolean;
  /** 是否追加 20 字节 SHA1 校验（flags |= 0x00010000，默认 false） */
  checksum?: boolean;
  /** LMD 里记录的游戏类型（默认 RA2 = 3） */
  game?: MixGame;
  /** 暂不支持：写出加密 MIX 需要 RSA 私钥（TODO，见文件头说明） */
  encrypted?: boolean;
}

/**
 * 创建一个未加密的新式 MIX（u32 flags + u16 文件数 + u32 body 大小）。
 *
 * - 文件名 ID 使用 `mixIdFromName`（TS/RA2 CRC32）
 * - 索引按 **有符号 32 位** ID 升序写出（与 XCC 的 std::map<int32_t> 一致）
 * - 数据按传入顺序拼接，offset 相对数据区起点
 * - 可选写入 XCC 局部文件名数据库、可选 SHA1 校验
 */
export function createMix(
  files: Array<{ name: string; data: Uint8Array }>,
  options: CreateMixOptions = {}
): Uint8Array {
  if (options.encrypted) {
    throw new Error('暂不支持写出加密 MIX（需要 RSA 私钥，TODO）');
  }
  if (files.length > 0xffff) throw new Error(`MIX 文件数超过 u16 上限: ${files.length}`);

  const entries: Array<{ id: number; name: string; data: Uint8Array; offset: number }> = [];
  const seen = new Map<number, string>();
  for (const file of files) {
    const id = mixIdFromName(file.name);
    const previous = seen.get(id);
    if (previous !== undefined) {
      throw new Error(`文件名 ID 冲突: "${previous}" 与 "${file.name}" 都哈希为 0x${id.toString(16)}`);
    }
    seen.set(id, file.name);
    entries.push({ id, name: file.name, data: file.data, offset: 0 });
  }

  const game = options.game ?? 'ra2';
  let lmd: Uint8Array | undefined;
  if (options.includeLmd) {
    const names = [...entries.map((e) => e.name), MIX_LMD_NAME].sort((a, b) => {
      const ia = mixIdForGame(a, game) | 0;
      const ib = mixIdForGame(b, game) | 0;
      return ia - ib;
    });
    lmd = buildLocalMixDatabase(names, GAME_INDEX[game]);
  }

  // 先排数据区（传入顺序 + 末尾 LMD），再按有符号 ID 排索引
  let offset = 0;
  for (const entry of entries) {
    entry.offset = offset;
    offset += entry.data.length;
  }
  let lmdEntry: { id: number; name: string; data: Uint8Array; offset: number } | undefined;
  if (lmd) {
    lmdEntry = { id: mixIdForGame(MIX_LMD_NAME, game), name: MIX_LMD_NAME, data: lmd, offset };
    offset += lmd.length;
  }

  const bodySize = offset;
  const allEntries = [...entries];
  if (lmdEntry) allEntries.push(lmdEntry);
  const sorted = [...allEntries].sort((a, b) => (a.id | 0) - (b.id | 0));

  const flags = options.checksum ? MIX_FLAG_CHECKSUM : 0;
  const headerSize = 10 + sorted.length * MIX_INDEX_ENTRY_SIZE;
  const checksumSize = options.checksum ? MIX_CHECKSUM_SIZE : 0;
  const out = new Uint8Array(headerSize + bodySize + checksumSize);

  writeU32(out, 0, flags);
  writeU16(out, 4, sorted.length);
  writeU32(out, 6, bodySize);
  let pos = 10;
  for (const entry of sorted) {
    writeU32(out, pos, entry.id);
    writeU32(out, pos + 4, entry.offset);
    writeU32(out, pos + 8, entry.data.length);
    pos += MIX_INDEX_ENTRY_SIZE;
  }
  for (const entry of allEntries) out.set(entry.data, headerSize + entry.offset);

  if (options.checksum) {
    const digest = createHash('sha1').update(out.subarray(headerSize, headerSize + bodySize)).digest();
    out.set(digest, headerSize + bodySize);
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// 便捷：MIX 名字数据库加载
// ─────────────────────────────────────────────────────────────────────────────

/** 从 XCC 全局数据库文件加载名字映射（默认 RA2） */
export function loadMixNameMap(path: string, game: MixGame = 'ra2'): Map<number, string> {
  return buildMixNameMap(parseGlobalMixDatabase(readFileSync(path)), game);
}
