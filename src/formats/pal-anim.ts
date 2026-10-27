/**
 * 调色板动画（Palette Animation）数据模型
 *
 * ── 背景（Palette Studio 分析的结论，详见 docs/PALETTE-STUDIO.md）────────────
 * RA2/YR 的 .pal 文件本身**不含**任何动画信息：那 768 字节只有 256 个 RGB 颜色。
 * 原版引擎真正的「动画」有两类，都与 .pal 的动画参数无关：
 *
 *   1. SHP 帧动画：多帧 SHP + art.ini 的 Rate / LoopStart / LoopEnd / PingPong；
 *   2. TMP 地形动画：水面/火焰地表是多帧 ISO 瓦片，由引擎逐帧切换。
 *
 * art.ini 里跟调色板有关的真实键只有两个（均已用 ModEnc 核对）：
 *   - `Palette=<文件名>.PAL`  —— Animation 用（SHP 动画对象换整个调色板）
 *   - `AnimPalette=yes`       —— Projectile 用（弹丸改用 ANIM.PAL）
 * 两者都只换「用哪张色表」，**没有起始索引 / 长度 / 速度 / 方向这些参数**。
 *
 * 所以 Palette Studio 的 `AnimTem_Exp*.ini` 并不是「动画配置」，而是
 * 「火焰/爆炸色调的整盘 256 色预设」（实测：索引 1→223 是一条等距渐变，
 * 索引 0 = 品红占位，224→255 是灰阶，alpha 固定 0xFC）。
 *
 * ── 本模块的定位 ────────────────────────────────────────────────────────────
 * 既然引擎不认动画参数，本工具就把「动画段」当作**创作期的元数据**：
 *   - 在前端做循环预览，让作者看清这条色带转起来是什么样；
 *   - 用同一份数据生成 SHP 帧序列（每帧旋转一次索引），那才是游戏里能动的做法；
 *   - 导出 art.ini 时只写真实有效的键，动画参数以 `; @palette-animation` 注释
 *     形式附在段内（游戏不读，人和本工具能读回来）。
 *
 * 本文件是**纯函数**（无文件 I/O），便于单测与在浏览器端复用同一套语义。
 */

/** 6 位分量颜色（0..63），与 formats/pal.ts 的 rgb6 一致 */
export type Rgb6 = [number, number, number];

/** 调色板动画方向 */
export type PaletteDirection = 'forward' | 'reverse' | 'pingpong';

/** 一条调色板动画（描述「哪段颜色、多快、往哪转」） */
export interface PaletteAnimation {
  /** 名称，用于导出注释与 UI 显示 */
  name: string;
  /** 起始调色板索引（0..255） */
  start: number;
  /** 参与循环的索引个数（≥2，且 start + length ≤ 256） */
  length: number;
  /** 每步时长（毫秒，≥16） */
  speedMs: number;
  /** 方向：正向 / 反向 / 往返 */
  direction: PaletteDirection;
  /** 是否启用（禁用时预览与导出都跳过） */
  enabled: boolean;
  /** 关联的调色板文件名（导出 art.ini 的 `Palette=` 用；可空） */
  paletteFile?: string;
  /** 备注 */
  note?: string;
}

/** 默认动画：RA2 水面常见做法是短区间快速滚动（索引 1 起、16 色、80ms） */
export const DEFAULT_ANIMATION: PaletteAnimation = {
  name: 'water',
  start: 1,
  length: 16,
  speedMs: 80,
  direction: 'forward',
  enabled: true,
};

/** 允许的最短/最长单步时长 */
export const MIN_SPEED_MS = 16;
export const MAX_SPEED_MS = 10000;

function isInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

/**
 * 校验一条动画，返回错误描述数组（空数组 = 合法）。
 * 不抛异常，方便 API 一次性收集所有问题返回给前端。
 */
export function validateAnimation(anim: Partial<PaletteAnimation> | null | undefined): string[] {
  const errors: string[] = [];
  if (!anim || typeof anim !== 'object') return ['动画对象为空'];
  if (!isInt(anim.start) || anim.start < 0 || anim.start > 255) {
    errors.push(`起始索引必须是 0..255 的整数（实际 ${String(anim.start)}）`);
  }
  if (!isInt(anim.length) || anim.length < 2 || anim.length > 256) {
    errors.push(`长度必须是 2..256 的整数（实际 ${String(anim.length)}）`);
  }
  if (
    isInt(anim.start) && isInt(anim.length) &&
    anim.start >= 0 && anim.length >= 2 && anim.start + anim.length > 256
  ) {
    errors.push(`区间越界：${anim.start} + ${anim.length} > 256`);
  }
  if (!isInt(anim.speedMs) || anim.speedMs < MIN_SPEED_MS || anim.speedMs > MAX_SPEED_MS) {
    errors.push(`速度必须是 ${MIN_SPEED_MS}..${MAX_SPEED_MS} 毫秒的整数（实际 ${String(anim.speedMs)}）`);
  }
  if (anim.direction !== 'forward' && anim.direction !== 'reverse' && anim.direction !== 'pingpong') {
    errors.push(`方向只能是 forward / reverse / pingpong（实际 ${String(anim.direction)}）`);
  }
  if (typeof anim.name !== 'string' || !anim.name.trim()) {
    errors.push('名称不能为空');
  }
  return errors;
}

/** 归一化：把可选字段补全、把数值夹到合法范围（调用前最好先 validate） */
export function normalizeAnimation(anim: Partial<PaletteAnimation>): PaletteAnimation {
  const start = Math.max(0, Math.min(255, isInt(anim.start) ? anim.start : 0));
  const maxLen = 256 - start;
  const length = Math.max(2, Math.min(maxLen, isInt(anim.length) ? anim.length : 16));
  const speedMs = Math.max(
    MIN_SPEED_MS,
    Math.min(MAX_SPEED_MS, isInt(anim.speedMs) ? anim.speedMs : 80),
  );
  const direction: PaletteDirection =
    anim.direction === 'reverse' || anim.direction === 'pingpong' ? anim.direction : 'forward';
  return {
    name: (typeof anim.name === 'string' && anim.name.trim()) || 'anim',
    start,
    length,
    speedMs,
    direction,
    enabled: anim.enabled !== false,
    paletteFile: typeof anim.paletteFile === 'string' ? anim.paletteFile : undefined,
    note: typeof anim.note === 'string' ? anim.note : undefined,
  };
}

/**
 * 一整轮循环的帧数（不含「回到起点」的重复帧）。
 *   forward / reverse：length 帧（走 length 步正好回到原位）
 *   pingpong：2 × (length - 1) 帧（首尾各只出现一次，避免停两拍）
 */
export function frameCount(anim: PaletteAnimation): number {
  if (anim.direction === 'pingpong') return Math.max(2, 2 * (anim.length - 1));
  return Math.max(2, anim.length);
}

/**
 * 第 step 帧对应的索引偏移量（相对原始色带的旋转步数）。
 *
 * 语义约定：offset = +1 时，`out[start + i] = src[start + ((i + 1) % length)]`，
 * 即**颜色整体向低索引方向滑动一格**（观感上色带向左流）。
 */
export function animationOffset(anim: PaletteAnimation, step: number): number {
  const n = frameCount(anim);
  const len = anim.length;
  if (n <= 0 || len <= 0) return 0;
  const k = ((Math.trunc(step) % n) + n) % n;
  if (anim.direction === 'reverse') return (n - k) % n;
  if (anim.direction === 'pingpong') {
    // 0,1,…,len-1, len-2,…,1 —— 三角形波
    return k <= len - 1 ? k : 2 * (len - 1) - k;
  }
  return k;
}

/**
 * 把调色板按动画旋转到某一帧，返回**新的**颜色数组（不修改入参）。
 * 区间外的颜色原样保留。
 */
export function applyAnimationFrame(
  rgb6: ReadonlyArray<Rgb6>,
  anim: PaletteAnimation,
  step: number,
): Rgb6[] {
  const out: Rgb6[] = new Array(256);
  for (let i = 0; i < 256; i++) {
    const c = rgb6[i] ?? [0, 0, 0];
    out[i] = [c[0], c[1], c[2]];
  }
  const off = animationOffset(anim, step);
  const { start, length } = anim;
  for (let i = 0; i < length; i++) {
    const src = start + ((i + off) % length);
    const c = rgb6[src] ?? [0, 0, 0];
    out[start + i] = [c[0], c[1], c[2]];
  }
  return out;
}

/** 若干条动画叠加后的某一帧（后一条覆盖前一条的重叠区间） */
export function applyAnimationFrames(
  rgb6: ReadonlyArray<Rgb6>,
  anims: ReadonlyArray<PaletteAnimation>,
  step: number,
): Rgb6[] {
  let cur: Rgb6[] = rgb6.map((c) => [c[0], c[1], c[2]] as Rgb6);
  for (const a of anims) {
    if (!a.enabled) continue;
    if (validateAnimation(a).length) continue;
    cur = applyAnimationFrame(cur, a, step);
  }
  return cur;
}

/** 动画的展示元信息（给 API / UI 用） */
export interface AnimationMeta {
  name: string;
  start: number;
  /** 结束索引（含） */
  end: number;
  length: number;
  speedMs: number;
  /** 每秒步数 */
  stepsPerSecond: number;
  /** 一整轮循环的帧数 */
  frames: number;
  /** 一整轮循环的时长（毫秒） */
  cycleMs: number;
  direction: PaletteDirection;
  enabled: boolean;
  paletteFile?: string;
  note?: string;
}

export function animationMeta(anim: PaletteAnimation): AnimationMeta {
  const frames = frameCount(anim);
  return {
    name: anim.name,
    start: anim.start,
    end: anim.start + anim.length - 1,
    length: anim.length,
    speedMs: anim.speedMs,
    stepsPerSecond: Math.round((1000 / anim.speedMs) * 100) / 100,
    frames,
    cycleMs: frames * anim.speedMs,
    direction: anim.direction,
    enabled: anim.enabled,
    paletteFile: anim.paletteFile,
    note: anim.note,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// art.ini 导出
// ─────────────────────────────────────────────────────────────────────────────

/** art.ini 导出选项 */
export interface ArtIniOptions {
  /** art.ini 段名（SHP 图像 ID 或弹丸 ID） */
  section: string;
  /** `Palette=` 的值（不含路径；带 .PAL 会原样用，不带则由剧场后缀决定） */
  paletteFile?: string;
  /** 是否写 `AnimPalette=yes`（仅弹丸有效） */
  animPalette?: boolean;
  /** `Rate=` 帧时长（毫秒，仅动画对象有意义；0 = 不写） */
  rate?: number;
  /** 其他要原样附加的键（如 Layer / Translucent） */
  extra?: Record<string, string>;
  /** 动画列表 */
  animations: PaletteAnimation[];
  /** 源调色板文件名（写进注释） */
  sourcePalette?: string;
  /** 生成时间（写进注释；不传则用当前时间） */
  generatedAt?: string;
}

/** 把一条动画压成可解析的一行注释 */
export function animationToLine(anim: PaletteAnimation): string {
  const parts = [
    `name=${anim.name}`,
    `start=${anim.start}`,
    `length=${anim.length}`,
    `speed=${anim.speedMs}`,
    `dir=${anim.direction}`,
    `frames=${frameCount(anim)}`,
    `enabled=${anim.enabled ? 'yes' : 'no'}`,
  ];
  if (anim.paletteFile) parts.push(`palette=${anim.paletteFile}`);
  if (anim.note) parts.push(`note=${anim.note.replace(/[\r\n;]/g, ' ')}`);
  return `; @palette-animation ${parts.join(' ')}`;
}

/**
 * 解析一行 `; @palette-animation ...`，不是该格式则返回 null。
 *
 * 必须同时满足：行首（允许缩进）就是 `;`、`@palette-animation` 紧跟其后、
 * 且带 `name=`。这条约束是为了不把 art.ini 里「正文提到 @palette-animation」
 * 的说明行误当成数据（buildArtIni 自己就会写这样的说明）。
 */
export function parseAnimationLine(line: string): PaletteAnimation | null {
  const m = /^\s*;\s*@palette-animation\s+(\S.*)$/.exec(line);
  if (!m) return null;
  const kv: Record<string, string> = {};
  for (const token of m[1].trim().split(/\s+/)) {
    const eq = token.indexOf('=');
    if (eq <= 0) continue;
    kv[token.slice(0, eq)] = token.slice(eq + 1);
  }
  if (!kv.name) return null;
  const num = (v: string | undefined, dflt: number): number => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n) : dflt;
  };
  const dir = kv.dir;
  const anim: PaletteAnimation = {
    name: kv.name || 'anim',
    start: num(kv.start, 0),
    length: num(kv.length, 16),
    speedMs: num(kv.speed, 80),
    direction: dir === 'reverse' || dir === 'pingpong' ? dir : 'forward',
    enabled: kv.enabled !== 'no',
  };
  if (kv.palette) anim.paletteFile = kv.palette;
  if (kv.note) anim.note = kv.note;
  return normalizeAnimation(anim);
}

/**
 * 生成 art.ini 文本。
 *
 * 只写引擎真正认的键：
 *   - `Palette=`（Animation）
 *   - `AnimPalette=yes`（Projectile）
 *   - `Rate=` 等用户额外指定的键
 * 动画的 start/length/speed/direction 以 `; @palette-animation` 注释形式写在段内，
 * 游戏不读，但本工具与协作者能读回来（parseAnimationLine）。
 *
 * 同时在文件头写清楚「原版引擎不执行调色板循环」，避免使用者误以为改这几行就能动。
 */
export function buildArtIni(opts: ArtIniOptions): string {
  const lines: string[] = [];
  const at = opts.generatedAt ?? new Date().toISOString().replace('T', ' ').slice(0, 19);

  lines.push('; ===== 红警2素材工坊 · 调色板段（Palette Studio 能力整合） =====');
  lines.push(`; 生成时间：${at}`);
  if (opts.sourcePalette) lines.push(`; 源调色板：${opts.sourcePalette}`);
  lines.push(';');
  lines.push('; 说明：原版 RA2/YR 引擎**没有**调色板循环（palette cycling）INI 参数。');
  lines.push(';       本段只包含引擎真正识别的键；下面的 @palette-animation 是给本工具/');
  lines.push(';       协作者读的元数据（游戏会当注释忽略）。');
  lines.push(';       想要「流动的水/火焰」，请用本工具按这些参数导出多帧 SHP（每帧旋转一次索引），');
  lines.push(';       再配合 Rate / LoopStart / LoopEnd / PingPong 让它循环。');
  lines.push('');

  const section = (opts.section || '').trim();
  if (!section) throw new Error('缺少段名（section）');
  lines.push(`[${section}]`);

  const paletteFile = (opts.paletteFile || '').trim();
  if (paletteFile) {
    // 带扩展名 = 精确文件名；不带扩展名 = 引擎按剧场拼后缀（temperat/snow/urban…）
    lines.push(`Palette=${paletteFile}`);
  }
  if (opts.animPalette) {
    lines.push('AnimPalette=yes');
  }
  const rate = Number(opts.rate ?? 0);
  if (Number.isFinite(rate) && rate > 0) {
    lines.push(`Rate=${Math.round(rate)}`);
  }
  for (const [k, v] of Object.entries(opts.extra || {})) {
    const key = k.trim();
    if (!key || /[\r\n;=]/.test(key)) continue;
    const val = String(v).replace(/[\r\n]/g, ' ').trim();
    if (!val) continue;
    lines.push(`${key}=${val}`);
  }

  const anims = (opts.animations || []).filter((a) => a && a.enabled);
  if (anims.length) {
    // 同一段里多条动画都用同一张调色板：`Palette=` 只能写一次，冲突时提示
    const files = new Set(anims.map((a) => (a.paletteFile || '').trim()).filter(Boolean));
    if (files.size > 1) {
      lines.push('; ⚠ 多条动画指定了不同的 palette 文件；art.ini 的 Palette= 每段只有一个，');
      lines.push(';   请拆成多个段或统一文件名。');
    }
    lines.push('');
    lines.push('; ---- 调色板动画元数据（本工具专用，游戏忽略）----');
    for (const a of anims) lines.push(animationToLine(a));
  }

  lines.push('');
  lines.push('; 引用提示：');
  lines.push(`;   - SHP 动画对象：在 art.ini 里用 Image=${section} 引用同名 SHP 文件。`);
  lines.push(';   - Palette 值不带扩展名时，引擎会拼上剧场后缀（如 myanim → myanimtem.pal）；');
  lines.push(';     带 .PAL 则精确使用该文件（限 31 字符）。');
  lines.push(';   - AnimPalette=yes 仅对弹丸（Projectile）生效，让它用 ANIM.PAL 而不是单位调色板。');
  return lines.join('\n') + '\n';
}

/** 从 art.ini 文本里把动画元数据读回来 */
export function parseArtIni(text: string): PaletteAnimation[] {
  const out: PaletteAnimation[] = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const a = parseAnimationLine(raw);
    if (a) out.push(a);
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// JSON 配置存档（本工具自有格式，可回读）
// ─────────────────────────────────────────────────────────────────────────────

/** 动画配置存档结构 */
export interface AnimationConfigFile {
  /** 格式版本，当前恒为 1 */
  version: 1;
  /** 生成工具 */
  tool: string;
  /** 源调色板文件名 */
  palette?: string;
  /** 动画列表 */
  animations: PaletteAnimation[];
}

export function serializeAnimationConfig(
  anims: PaletteAnimation[],
  palette?: string,
): string {
  const doc: AnimationConfigFile = {
    version: 1,
    tool: 'ra2-asset-studio',
    palette,
    animations: anims.map((a) => normalizeAnimation(a)),
  };
  return JSON.stringify(doc, null, 2) + '\n';
}

/** 解析存档；格式不对时抛错（调用方自行 catch） */
export function deserializeAnimationConfig(text: string): AnimationConfigFile {
  const doc = JSON.parse(String(text || '{}')) as Partial<AnimationConfigFile>;
  if (doc.version !== 1) throw new Error(`不支持的动画配置版本: ${String(doc.version)}`);
  if (!Array.isArray(doc.animations)) throw new Error('配置里缺少 animations 数组');
  const animations = doc.animations
    .map((a) => normalizeAnimation(a as Partial<PaletteAnimation>))
    .filter((a) => validateAnimation(a).length === 0);
  return {
    version: 1,
    tool: String(doc.tool || 'unknown'),
    palette: typeof doc.palette === 'string' ? doc.palette : undefined,
    animations,
  };
}
