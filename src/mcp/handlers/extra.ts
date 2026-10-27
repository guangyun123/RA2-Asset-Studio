/**
 * MCP 补齐工具：把 REST API 已有、但 MCP 之前缺失的能力补上。
 *
 * 覆盖：
 *   - hva_save          保存 HVA（改矩阵后写回 / 另存）
 *   - hva_export        从 VXL 生成配套 HVA（section 名自动对齐）
 *   - art_ini           生成 art(md).ini 单位段
 *   - render_vxl_anim   VXL + HVA 每一帧 × 8 方向 → 一个动画 SHP
 *   - mix_create        打包新 MIX（可含 local mix database 名单）
 *   - vxl_save_as       VXL 另存为（复制并转换 tailer 变体）
 *   - read_vpl_info     读取 VPL 光照文件信息
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';

import { createEmptyHva, parseHvaFile, saveHvaFile } from '../../formats/hva';
import { parseVxlFile, saveVxlFile } from '../../formats/vxl';
import { createMix, parseMixFile } from '../../formats/mix';
import { parseVplFile, vplSectorCount, vplRemapStart, vplRemapEnd, paletteColor } from '../../formats/vpl';
import { parsePalFile, paletteToRgba } from '../../formats/pal';
import { parseShpFile, saveShpFile } from '../../formats/shp';
import { readImageFile, encodePng, type RgbaImage } from '../../formats/image';
import { imagesToShp, rgbaToIndexed } from '../../engine/sprite';
import { generateTileset } from '../../engine/tileset';
import { parseTmpFile, decodeTileRgba, encodeTmpFile, encodeTileRgba, diamondRowWidths, type TmpTile } from '../../formats/tmp';
import { buildCameo, cameoToIndexed, cameoToShp, cameoToPcx, indexedStats, resizeNearest } from '../../engine/cameo';
import { adjustPalette } from '../../formats/pal-ops';
import { normalizeAnimation, animationOffset, frameCount } from '../../formats/pal-anim';
import { bakeAnimation, approximate8Directions } from '../../engine/skeleton-bake';
import { analyzeStyle, applyStyle, type StyleProfile } from '../../engine/style';
import { pixelize, PRESET_SMALL_UNIT, PRESET_MEDIUM_UNIT, PRESET_BUILDING, type PixelizeOptions } from '../../engine/pixelize';
import { savePalFile } from '../../formats/pal';
import { renderTilemap } from '../../engine/tilemap';
import { renderVxlAnimationToShp } from '../../engine/sprite';

/** 把 SHP 帧的索引像素转成 RGBA（索引 0 = 透明） */
function frameToRgba(
  frame: { header: { width: number; height: number }; pixels: Uint8Array },
  palette: Uint8Array
): Uint8Array {
  const w = frame.header.width;
  const h = frame.header.height;
  const out = new Uint8Array(w * h * 4);
  for (let i = 0; i < frame.pixels.length; i++) {
    const idx = frame.pixels[i];
    const si = idx * 4;
    const di = i * 4;
    out[di] = palette[si];
    out[di + 1] = palette[si + 1];
    out[di + 2] = palette[si + 2];
    out[di + 3] = idx === 0 ? 0 : 255;
  }
  return out;
}
import {
  ToolResult,
  fail,
  jsonResult,
  optionalBool,
  optionalInt,
  optionalString,
  requireExistingFile,
  requireInt,
  requireString,
  resolvePath,
} from '../util';

const DEFAULT_OUT_DIR = 'out/mcp';

function ensureDir(p: string): void {
  mkdirSync(dirname(p), { recursive: true });
}

function fileSize(p: string): number {
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
}

function stemOf(p: string): string {
  return basename(p, extname(p));
}

/** 输出路径：给了就用，没给写 out/mcp/<stem><ext> */
function resolveOut(raw: unknown, stem: string, ext: string): string {
  const given = optionalString({ v: raw }, 'v');
  const p = given ? resolvePath(given) : resolvePath(join(DEFAULT_OUT_DIR, stem + ext));
  ensureDir(p);
  return p;
}

/** 取数组参数 */
function requireArray(args: Record<string, unknown>, name: string): unknown[] {
  const v = args[name];
  if (!Array.isArray(v)) throw new Error(`参数 ${name} 必须是数组`);
  return v;
}

/**
 * 按 VXL 包围盒估算受损火焰位置（DamageFireOffset0~3）。
 * 与 REST /api/unit/art-ini 的 autoDamageFire 逻辑一致。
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

export const extraHandlers = {
  /** 保存 HVA：完整给出 sectionNames + frames（每帧每个 section 12 个数） */
  hva_save(args: Record<string, unknown>): ToolResult {
    if (typeof args.path !== 'string' || !args.path.trim()) {
      return fail('缺少 path（要写的 .hva 路径）');
    }
    const path = resolvePath(args.path);
    const sectionNames = requireArray(args, 'sectionNames').map((s) => String(s));
    if (!sectionNames.length) return fail('sectionNames 不能为空');

    const framesRaw = requireArray(args, 'frames');
    const frames = framesRaw.map((f, fi) => {
      const obj = f as { matrices?: unknown };
      const mats = Array.isArray(obj.matrices) ? obj.matrices : null;
      if (!mats) throw new Error(`frames[${fi}] 缺少 matrices 数组`);
      if (mats.length !== sectionNames.length) {
        throw new Error(`frames[${fi}] 的 matrices 数量 ${mats.length} 与 sectionNames ${sectionNames.length} 不一致`);
      }
      return {
        matrices: mats.map((m, si) => {
          if (!Array.isArray(m) || m.length !== 12) {
            throw new Error(`frames[${fi}].matrices[${si}] 必须是 12 个数字`);
          }
          const nums = m.map((v) => {
            const n = Number(v);
            if (!Number.isFinite(n)) throw new Error(`frames[${fi}].matrices[${si}] 含非法数字`);
            return n;
          });
          return nums;
        }),
      };
    });

    ensureDir(path);
    saveHvaFile(path, { sectionNames, frames });
    return jsonResult({
      ok: true,
      path,
      size: fileSize(path),
      sectionNames,
      frameCount: frames.length,
      hint: 'HVA 的 section 名必须与 VXL 完全一致，帧数可任意；全零矩阵表示该 section 在该帧隐藏。',
    });
  },

  /** 从 VXL 导出配套 HVA（1 帧单位矩阵，section 名取自 VXL） */
  hva_export(args: Record<string, unknown>): ToolResult {
    const vxlPath = requireExistingFile(resolvePath(requireString(args, 'vxlPath')));
    const vxl = parseVxlFile(vxlPath);
    if (!vxl.sections.length) return fail('VXL 没有任何 section');
    const names = vxl.sections.map((s) => s.header.name);
    const frameCount = optionalInt(args, 'frameCount', 1) ?? 1;
    const frameN = Math.max(1, Math.min(512, frameCount));
    const hva = createEmptyHva(names, frameN);
    const outPath = resolveOut(args.outPath, stemOf(vxlPath), '.hva');
    saveHvaFile(outPath, hva);
    return jsonResult({
      ok: true,
      path: outPath,
      size: fileSize(outPath),
      sectionNames: names,
      frameCount: frameN,
      hint: '这是「1 帧单位矩阵」的基础 HVA：游戏要求 .vxl 与 .hva 成对存在，缺 HVA 模型不显示。',
    });
  },

  /** 生成 art(md).ini 单位段 */
  art_ini(args: Record<string, unknown>): ToolResult {
    const imageId = requireString(args, 'imageId').trim();
    if (!/^[A-Za-z0-9_-]+$/.test(imageId)) {
      return fail('imageId 只能包含字母、数字、下划线、连字符');
    }
    const hasTurret = optionalBool(args, 'turret', false);
    const remapable = args.remapable !== false;
    const turretOffset = optionalInt(args, 'turretOffset', 0) ?? 0;
    const flhRaw = Array.isArray(args.primaryFireFLH) ? (args.primaryFireFLH as unknown[]) : [200, 0, 80];
    const flh = [0, 1, 2].map((i) => {
      const n = Number(flhRaw[i] ?? 0);
      return Number.isFinite(n) ? Math.round(n) : 0;
    });
    const cameo = optionalString(args, 'cameoPCX') ?? '';
    const cameoAlt = optionalString(args, 'altCameoPCX') ?? '';

    let sectionNames: string[] = [];
    if (typeof args.vxlPath === 'string' && args.vxlPath.trim()) {
      try {
        sectionNames = parseVxlFile(resolvePath(args.vxlPath)).sections.map((s) => s.header.name);
      } catch {
        /* 读不到不影响生成 */
      }
    }

    let fireOffsets: number[][] = [];
    if (Array.isArray(args.damageFireOffsets)) {
      fireOffsets = (args.damageFireOffsets as unknown[]).slice(0, 4).map((pair) => {
        const arr = Array.isArray(pair) ? pair : [];
        return [Math.round(Number(arr[0]) || 0), Math.round(Number(arr[1]) || 0)];
      });
    } else if (args.autoDamageFire === true && typeof args.vxlPath === 'string' && args.vxlPath.trim()) {
      try {
        fireOffsets = estimateDamageFireOffsets(resolvePath(args.vxlPath));
      } catch {
        fireOffsets = [];
      }
    }

    const mode = String(args.mode ?? 'unit').toLowerCase();

    // ---- 动画段模式（SHP 特效：Translucency / AlphaImage / CustomPalette） ----
    if (mode === 'anim') {
      const imageBase = optionalString(args, 'imageBase') ?? imageId;
      const rate = optionalInt(args, 'rate', 0) ?? 0;
      const translucency = optionalInt(args, 'translucency', 0) ?? 0;
      const translucent = args.translucent === true;
      const customPalette = optionalString(args, 'customPalette') ?? '';
      const alphaImage = optionalString(args, 'alphaImage') ?? '';
      const layer = optionalString(args, 'layer') ?? '';
      const animLines: string[] = [];
      animLines.push('; ===== 红警2素材工坊 生成 =====');
      animLines.push(`; 动画 ID：${imageId}`);
      animLines.push('; 动画对象段（Image= 指向实际 SHP 文件名）');
      animLines.push('');
      animLines.push(`[${imageId}]`);
      if (imageBase) animLines.push(`Image=${imageBase}`);
      if (rate > 0) animLines.push(`Rate=${rate}`);
      if (layer) animLines.push(`Layer=${layer}`);
      if (translucent) animLines.push('Translucent=yes');
      if (translucency > 0) animLines.push(`Translucency=${translucency}`);
      if (customPalette) animLines.push(`CustomPalette=${customPalette}`);
      if (alphaImage) animLines.push(`AlphaImage=${alphaImage}`);
      if (args.normalized === true) animLines.push('Normalized=yes');
      if (args.useNormalLight === true) animLines.push('UseNormalLight=yes');
      animLines.push('');
      animLines.push('; Translucency=25 表示 25% 不透明度；AlphaImage 指向配套 Alpha SHP（不含扩展名）');
      animLines.push('; CustomPalette 需要 Ares/Phobos 支持；原版游戏请用全局调色板');
      const animText = animLines.join('\n') + '\n';
      const animOut = optionalString(args, 'outPath')
        ? resolveOut(args.outPath, imageId.toLowerCase() + '-anim', '.ini')
        : '';
      if (animOut) writeFileSync(animOut, animText, 'utf8');
      return jsonResult({
        ok: true,
        mode: 'anim',
        text: animText,
        path: animOut || undefined,
        imageId,
        hint: '把 text 追加到 art(md).ini；rules(md).ini 里通过武器/弹头/建筑动画引用这个动画。',
      });
    }

    const lines: string[] = [];
    lines.push('; ===== 红警2素材工坊 生成 =====');
    lines.push(`; 单位/图像 ID：${imageId}`);
    lines.push('; 需要的文件（.vxl 与 .hva 必须成对，缺任意一个模型都不显示）：');
    lines.push(`;   ${imageId}.vxl + ${imageId}.hva`);
    if (hasTurret) {
      lines.push(`;   ${imageId}TUR.vxl + ${imageId}TUR.hva      （炮塔）`);
      lines.push(`;   ${imageId}BARL.vxl + ${imageId}BARL.hva    （炮管）`);
    }
    if (sectionNames.length) lines.push(`; VXL section（HVA 里必须同名）：${sectionNames.join(', ')}`);
    lines.push('');
    lines.push(`[${imageId}]`);
    lines.push('Voxel=yes');
    if (remapable) lines.push('Remapable=yes');
    if (turretOffset !== 0) lines.push(`TurretOffset=${turretOffset}`);
    if (flh.some((n) => n !== 0)) lines.push(`PrimaryFireFLH=${flh[0]},${flh[1]},${flh[2]}`);
    if (cameo) lines.push(`CameoPCX=${cameo}`);
    if (cameoAlt) lines.push(`AltCameoPCX=${cameoAlt}`);
    if (fireOffsets.length) {
      lines.push('');
      lines.push('; 受损起火位置（建筑 HP<50% 时播放火焰动画的屏幕偏移，像素；按 VXL 包围盒估算，需微调）');
      fireOffsets.forEach((pair, i) => lines.push(`DamageFireOffset${i}=${pair[0]},${pair[1]}`));
    }
    const text = lines.join('\n') + '\n';
    const outPath = optionalString(args, 'outPath')
      ? resolveOut(args.outPath, imageId.toLowerCase() + '-art', '.ini')
      : '';
    if (outPath) writeFileSync(outPath, text, 'utf8');
    return jsonResult({
      ok: true,
      text,
      path: outPath || undefined,
      imageId,
      turret: hasTurret,
      sectionNames,
      hint: '把 text 追加到 art(md).ini 末尾即可；rules(md).ini 里仍需有同名单位段（Image= 可省略）。',
    });
  },

  /** VXL + HVA → 每帧 × 8 方向 → 动画 SHP */
  render_vxl_anim(args: Record<string, unknown>): ToolResult {
    const vxlPath = requireExistingFile(resolvePath(requireString(args, 'path')));
    const hvaPath = requireExistingFile(resolvePath(requireString(args, 'hvaPath')));
    const vxl = parseVxlFile(vxlPath);
    const hva = parseHvaFile(hvaPath);
    const palettePath = optionalString(args, 'palettePath');
    const palette = palettePath ? paletteToRgba(parsePalFile(requireExistingFile(resolvePath(palettePath)))) : null;
    const scale = optionalInt(args, 'scale', 1) ?? 1;
    const frameCount = optionalInt(args, 'frameCount', 0) || undefined;
    const result = renderVxlAnimationToShp(vxl, hva, palette, { scale: Math.max(1, scale), frameCount });
    const outPath = resolveOut(args.outPath, stemOf(vxlPath) + '-anim', '.shp');
    saveShpFile(outPath, result.shp);
    return jsonResult({
      ok: true,
      path: outPath,
      size: fileSize(outPath),
      frameCount: result.frameCount,
      directionCount: result.directionCount,
      totalFrames: result.totalFrames,
      width: result.shp.width,
      height: result.shp.height,
      hint: '帧顺序为「方向优先」：方向 0 的全部动画帧 → 方向 1 …；art.ini 里对应 Facings=8 的动画单位。',
    });
  },

  /** 打包新 MIX */
  mix_create(args: Record<string, unknown>): ToolResult {
    const files = requireArray(args, 'files').map((f, i) => {
      const obj = f as { name?: unknown; path?: unknown };
      const name = String(obj.name ?? '');
      const p = String(obj.path ?? '');
      if (!name || !p) throw new Error(`files[${i}] 需要 name 与 path`);
      const abs = requireExistingFile(resolvePath(p));
      return { name, data: readFileSync(abs) };
    });
    if (!files.length) return fail('files 不能为空');
    const outPath = resolveOut(args.outPath, 'packed', '.mix');
    const buf = createMix(files, {
      includeLmd: args.includeLmd !== false,
      checksum: args.checksum === true,
    });
    writeFileSync(outPath, buf);
    return jsonResult({
      ok: true,
      path: outPath,
      size: buf.length,
      fileCount: files.length,
      hint: 'MIX 用文件名哈希做索引；includeLmd=true 时会写入 local mix database 名单，方便游戏与解包工具识别原名。',
    });
  },

  /** 【实验性】图片 → TMP 地形图块 */
  tmp_make(args: Record<string, unknown>): ToolResult {
    const imgPath = requireExistingFile(resolvePath(requireString(args, 'imagePath')));
    const THEATER: Record<string, string> = {
      temperate: 'ISOTEM.PAL', snow: 'ISOSNO.PAL', desert: 'isodes.pal',
      urban: 'ISOURB.PAL', urbannight: 'isoubn.pal', lunar: 'isolun.pal',
    };
    const theater = String(args.theater ?? 'temperate').toLowerCase();
    const palDir = 'D:\\xlzj\\红警2modder工具箱2\\美工类\\其他\\TMPIconHandler\\PALETTES\\RA2_YR';
    const palPath = args.palettePath
      ? requireExistingFile(resolvePath(String(args.palettePath)))
      : requireExistingFile(palDir + '\\' + (THEATER[theater] ?? THEATER.temperate));
    const palette = parsePalFile(palPath);
    const lut = paletteToRgba(palette);
    const src = readImageFile(imgPath);
    const W = 60, H = 30;
    const scaled = resizeNearest(src, W, H);
    const indices = rgbaToIndexed(scaled, lut, { alphaThreshold: 128 });
    const rows = diamondRowWidths(W, H);
    const pixelCount = rows.reduce((a, b) => a + b, 0);
    const pixels = encodeTileRgba(indices, W, H);
    const z = new Uint8Array(pixelCount);
    let p = 0;
    for (let y = 0; y < rows.length; y++) {
      const v = Math.max(1, rows.length - y);
      for (let k = 0; k < rows[y]; k++) z[p++] = v;
    }
    const head = 16 + 4 + 52;
    const tile: TmpTile = {
      header: {
        tileX: 0, tileY: 0, extraDataOffset: head + pixelCount, zDataOffset: 52 + pixelCount,
        extraZDataOffset: 0, extraX: 0, extraY: 0, extraWidth: 0, extraHeight: 0,
        hasExtraData: false, hasZData: true, hasDamagedData: false,
        height: Number(args.height ?? 0) | 0, landType: Number(args.landType ?? 13) | 0,
        slopeType: Number(args.slopeType ?? 0) | 0,
        radarTopLeft: [220, 232, 236], radarBottomRight: [220, 232, 236],
      },
      imageOffset: head, imageLength: pixelCount, zOffset: head + pixelCount, zLength: pixelCount,
      pixels, zData: z, extraPixels: null, extraZData: null,
    } as TmpTile;
    const buf = encodeTmpFile({ blockWidth: 1, blockHeight: 1, imageWidth: W, imageHeight: H, tiles: [tile] } as never);
    const outPath = resolveOut(args.outPath, 'tmp-make', '.tem');
    writeFileSync(outPath, buf);
    return jsonResult({
      ok: true, path: outPath, size: buf.length, theater,
      paletteFile: basename(palPath), pixelCount,
      hint: '【实验性，已游戏内实测】测试方法见 docs/TMP-FORMAT.md；调色板必须与地图场景匹配。',
    });
  },

  /** 调色板动画 → SHP 多帧 */
  pal_anim_to_shp(args: Record<string, unknown>): ToolResult {
    const srcPath = requireExistingFile(resolvePath(requireString(args, 'path')));
    const shp = parseShpFile(srcPath);
    const anims = requireArray(args, 'animations') as Array<Record<string, unknown>>;
    if (!anims.length) return fail('animations 不能为空');
    const norm = anims.map((a) => normalizeAnimation(a as never));
    const steps = Math.max(1, Math.min(256, Number(args.steps ?? frameCount(norm[0])) | 0));
    const frames = [];
    for (const src of shp.frames) {
      const w = src.header.width, h = src.header.height;
      for (let step = 0; step < steps; step++) {
        const pixels = new Uint8Array(src.pixels.length);
        for (let i = 0; i < src.pixels.length; i++) {
          let v = src.pixels[i];
          for (const a of norm) {
            if (!a.enabled) continue;
            const { start, length } = a;
            if (v < start || v >= start + length) continue;
            const off = animationOffset(a, step);
            v = start + (((v - start + off) % length) + length) % length;
          }
          pixels[i] = v;
        }
        frames.push({ header: { ...src.header }, pixels });
      }
    }
    const outPath = resolveOut(args.outPath, 'pal-anim', '.shp');
    saveShpFile(outPath, { flag: shp.flag ?? 0, width: shp.width, height: shp.height, frames });
    return jsonResult({
      ok: true, path: outPath, size: statSync(outPath).size,
      sourceFrames: shp.frames.length, steps, totalFrames: frames.length,
      hint: '输出帧序：原帧 0 的 N 个旋转步 → 原帧 1 的 N 个步。art.ini 里 Rate 填毫秒/帧。',
    });
  },

  /** SHP 按 8 方向拆分 */
  shp_split_8dir(args: Record<string, unknown>): ToolResult {
    const p = requireExistingFile(resolvePath(requireString(args, 'path')));
    const shp = parseShpFile(p);
    const perDir = args.perDirection ? Number(args.perDirection) | 0 : Math.max(1, Math.floor(shp.frames.length / 8));
    if (perDir * 8 !== shp.frames.length) return fail(`帧数 ${shp.frames.length} 不是 8 的整数倍（每方向 ${perDir}）`);
    const palettePath = args.palettePath ? requireExistingFile(resolvePath(String(args.palettePath))) : null;
    const palette = paletteToRgba(palettePath ? parsePalFile(palettePath) : parsePalFile('test/fixtures/unittem.pal'));
    const DIRS = ['S', 'SW', 'W', 'NW', 'N', 'NE', 'E', 'SE'];
    const outDir = args.outDir ? resolvePath(String(args.outDir)) : resolveOut(null, 'shp-split-' + basename(p, extname(p)), '');
    mkdirSync(outDir, { recursive: true });
    const produced: Array<{ dir: string; frames: number; files: string[] }> = [];
    for (let d = 0; d < 8; d++) {
      const files: string[] = [];
      for (let k = 0; k < perDir; k++) {
        const fr = shp.frames[d * perDir + k];
        const rgba = frameToRgba(fr, palette);
        const name = `dir${d}-${DIRS[d]}-f${String(k).padStart(2, '0')}.png`;
        writeFileSync(join(outDir, name), encodePng({ width: fr.header.width, height: fr.header.height, rgba }));
        files.push(name);
      }
      produced.push({ dir: DIRS[d], frames: perDir, files });
    }
    return jsonResult({ ok: true, outDir, totalFrames: shp.frames.length, perDirection: perDir, directions: produced });
  },

  /** 骨骼动画：列表 */
  skel_list(_args: Record<string, unknown>): ToolResult {
    const root = join(process.cwd(), 'out', 'skel');
    if (!existsSync(root)) return jsonResult({ ok: true, items: [], dir: root });
    const items = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => {
        const file = join(root, d.name, 'skeleton.json');
        if (!existsSync(file)) return null;
        const data = JSON.parse(readFileSync(file, 'utf8'));
        return {
          id: d.name, name: data.name ?? d.name,
          bones: data.skeleton?.bones?.length ?? 0,
          parts: data.skeleton?.parts?.length ?? 0,
          animations: (data.skeleton?.animations ?? []).map((a: { name: string }) => a.name),
        };
      })
      .filter(Boolean);
    return jsonResult({ ok: true, dir: root, items });
  },

  /** 骨骼动画：烘焙序列帧 */
  skel_bake(args: Record<string, unknown>): ToolResult {
    const id = String(args.id ?? '');
    if (!/^[\w.-]{1,64}$/.test(id)) return fail('id 非法');
    const dir = join(process.cwd(), 'out', 'skel', id);
    const file = join(dir, 'skeleton.json');
    if (!existsSync(file)) return fail(`骨架不存在: ${id}`);
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const skeleton = data.skeleton;
    const animName = String(args.animation ?? skeleton.animations?.[0]?.name ?? '');
    const anim = (skeleton.animations ?? []).find((a: { name: string }) => a.name === animName);
    if (!anim) return fail(`找不到动作: ${animName}`);
    for (const part of skeleton.parts) {
      const pf = join(dir, 'parts', `${part.name}.png`);
      if (!existsSync(pf)) return fail(`部件图缺失: ${part.name}.png`);
      const img = readImageFile(pf);
      part.width = img.width; part.height = img.height; part.rgba = img.rgba;
    }
    const res = bakeAnimation(skeleton, anim, { fps: Number(args.fps ?? 8) });
    const outDir = join(dir, 'bake');
    mkdirSync(outDir, { recursive: true });
    const files: string[] = [];
    res.frames.forEach((f: RgbaImage, i: number) => {
      const name = `${animName}-${String(i).padStart(3, '0')}.png`;
      writeFileSync(join(outDir, name), encodePng(f));
      files.push(name);
    });
    return jsonResult({ ok: true, id, animation: animName, frameCount: res.frames.length, width: res.width, height: res.height, outDir, files });
  },

  /** 骨骼动画：直接烘成 SHP */
  skel_to_shp(args: Record<string, unknown>): ToolResult {
    const id = String(args.id ?? '');
    if (!/^[\w.-]{1,64}$/.test(id)) return fail('id 非法');
    const dir = join(process.cwd(), 'out', 'skel', id);
    const file = join(dir, 'skeleton.json');
    if (!existsSync(file)) return fail(`骨架不存在: ${id}`);
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const skeleton = data.skeleton;
    const animName = String(args.animation ?? skeleton.animations?.[0]?.name ?? '');
    const anim = (skeleton.animations ?? []).find((a: { name: string }) => a.name === animName);
    if (!anim) return fail(`找不到动作: ${animName}`);
    for (const part of skeleton.parts) {
      const pf = join(dir, 'parts', `${part.name}.png`);
      if (!existsSync(pf)) return fail(`部件图缺失: ${part.name}.png`);
      const img = readImageFile(pf);
      part.width = img.width; part.height = img.height; part.rgba = img.rgba;
    }
    const res = bakeAnimation(skeleton, anim, { fps: Number(args.fps ?? 8) });
    const palettePath = args.palettePath ? requireExistingFile(resolvePath(String(args.palettePath))) : null;
    const palette = paletteToRgba(palettePath ? parsePalFile(palettePath) : parsePalFile('test/fixtures/unittem.pal'));
    const want8 = args.eightDirection === true;
    let images = res.frames;
    if (want8) {
      images = approximate8Directions(res.frames).flatMap((g) => g.frames);
    }
    const shp = imagesToShp(images, palette, {});
    const outPath = resolveOut(args.outPath, 'skel-' + id + (want8 ? '-8dir' : ''), '.shp');
    saveShpFile(outPath, shp);
    return jsonResult({
      ok: true, path: outPath, size: statSync(outPath).size,
      frameCount: shp.frames.length, width: shp.width, height: shp.height, eightDirection: want8,
      hint: want8 ? '8 方向是水平压缩+翻转的近似版。' : '单方向序列帧。',
    });
  },

  /** 像素化后处理 */
  pixel_post(args: Record<string, unknown>): ToolResult {
    const p = requireExistingFile(resolvePath(requireString(args, 'imagePath')));
    const img = readImageFile(p);
    const preset = String(args.preset ?? 'medium');
    const base = preset === 'small' ? PRESET_SMALL_UNIT : preset === 'building' ? PRESET_BUILDING : PRESET_MEDIUM_UNIT;
    const opts: PixelizeOptions = {
      ...base,
      ...(args.levels != null ? { levels: Number(args.levels) } : {}),
      ...(args.outline != null ? { outline: Boolean(args.outline) } : {}),
      ...(args.dithering != null ? { dithering: Boolean(args.dithering) } : {}),
      ...(args.ditherAmount != null ? { ditherAmount: Number(args.ditherAmount) } : {}),
    };
    const result = pixelize(img, opts);
    const outPath = resolveOut(args.outPath, 'pixeled', '.png');
    writeFileSync(outPath, encodePng(result.image));
    let shpPath: string | null = null;
    if (args.toShp === true) {
      const palettePath = args.palettePath ? requireExistingFile(resolvePath(String(args.palettePath))) : null;
      const palette = paletteToRgba(palettePath ? parsePalFile(palettePath) : parsePalFile('test/fixtures/unittem.pal'));
      const shp = imagesToShp([result.image], palette, {});
      shpPath = outPath.replace(/\.png$/i, '.shp');
      saveShpFile(shpPath, shp);
    }
    return jsonResult({ ok: true, path: outPath, shpPath, preset, stats: result.stats });
  },

  /** 分析参考图 → 风格指纹 */
  style_analyze(args: Record<string, unknown>): ToolResult {
    const p = requireExistingFile(resolvePath(requireString(args, 'imagePath')));
    const img = readImageFile(p);
    const profile = analyzeStyle(img, String(args.name ?? basename(p, extname(p))), p);
    return jsonResult({ ok: true, profile });
  },

  /** 把风格指纹套到新素材 */
  style_apply(args: Record<string, unknown>): ToolResult {
    const p = requireExistingFile(resolvePath(requireString(args, 'imagePath')));
    let profile: StyleProfile;
    if (args.styleId) {
      const file = join(process.cwd(), 'out', 'style', String(args.styleId) + '.json');
      if (!existsSync(file)) return fail(`风格不存在: ${args.styleId}`);
      profile = JSON.parse(readFileSync(file, 'utf8')).profile;
    } else if (args.profile) {
      profile = args.profile as StyleProfile;
    } else {
      return fail('需要 styleId 或 profile（先用 style_analyze 生成）');
    }
    const img = readImageFile(p);
    const result = applyStyle(img, profile, {
      strength: args.strength != null ? Number(args.strength) : 1,
    });
    const outPath = resolveOut(args.outPath, 'styled', '.png');
    writeFileSync(outPath, encodePng(result.image));
    let shpPath: string | null = null;
    if (args.toShp === true) {
      const palettePath = args.palettePath ? requireExistingFile(resolvePath(String(args.palettePath))) : null;
      const palette = paletteToRgba(palettePath ? parsePalFile(palettePath) : parsePalFile('test/fixtures/unittem.pal'));
      const shp = imagesToShp([result.image], palette, {});
      shpPath = outPath.replace(/\.png$/i, '.shp');
      saveShpFile(shpPath, shp);
    }
    return jsonResult({ ok: true, path: outPath, shpPath, stats: result.stats });
  },

  /** VXL 另存为（可顺带转换 tailer 变体） */
  vxl_save_as(args: Record<string, unknown>): ToolResult {
    const srcPath = requireExistingFile(resolvePath(requireString(args, 'path')));
    const vxl = parseVxlFile(srcPath);
    const variantRaw = optionalString(args, 'tailerVariant');
    if (variantRaw && variantRaw !== 'compact' && variantRaw !== 'standard') {
      return fail('tailerVariant 只能是 compact 或 standard');
    }
    const outPath = resolveOut(args.outPath, stemOf(srcPath), '.vxl');
    saveVxlFile(outPath, vxl, variantRaw ? { tailerVariant: variantRaw as 'compact' | 'standard' } : undefined);
    const reread = parseVxlFile(outPath);
    return jsonResult({
      ok: true,
      path: outPath,
      size: fileSize(outPath),
      tailerVariant: reread.tailerVariant,
      sectionNames: reread.sections.map((s) => s.header.name),
      hint: '原版游戏 VXL 全部是 compact（92 字节 tailer）；standard 变体未经游戏验证，导出给游戏用请保持 compact。',
    });
  },

  /** 解析 TMP 地形文件并渲染成 PNG */
  tmp_render(args: Record<string, unknown>): ToolResult {
    const p = requireExistingFile(resolvePath(requireString(args, 'path')));
    const buf = readFileSync(p);
    const tmp = parseTmpFile(buf);
    const palettePath = optionalString(args, 'palettePath');
    const palPath = palettePath
      ? requireExistingFile(resolvePath(palettePath))
      : resolvePath('test/fixtures/unittem.pal');
    const palette = paletteToRgba(parsePalFile(palPath));
    const tileIndex = optionalInt(args, 'tile', 0) || 0;
    if (tileIndex >= tmp.tiles.length) throw new Error('tile 索引越界（共 ' + tmp.tiles.length + ' 块）');
    const rgba = decodeTileRgba(tmp.tiles[tileIndex].pixels, tmp.imageWidth, tmp.imageHeight, palette);
    const img = { width: tmp.imageWidth, height: tmp.imageHeight, rgba };
    const outPath = resolveOut(args.outPath, stemOf(p) + '-tile' + tileIndex, '.png');
    writeFileSync(outPath, encodePng(img));
    return jsonResult({
      ok: true,
      path: outPath,
      size: fileSize(outPath),
      blockWidth: tmp.blockWidth,
      blockHeight: tmp.blockHeight,
      imageWidth: tmp.imageWidth,
      imageHeight: tmp.imageHeight,
      tiles: tmp.tiles.length,
      tile: tileIndex,
      landType: tmp.tiles[tileIndex].header.landType,
      height: tmp.tiles[tileIndex].header.height,
      hint: 'TMP 像素是菱形裁剪（60×30 只存 900 像素）；渲染需要地形调色板（ISOTEM.PAL / ISOSNO.PAL 等）。',
    });
  },

  /** 生成 cameo（建造栏图标）：任意图 → 60×48 SHP/PCX */
  cameo_make(args: Record<string, unknown>): ToolResult {
    const imgPath = requireExistingFile(resolvePath(requireString(args, 'imagePath')));
    const src = readImageFile(imgPath);
    const palPath = optionalString(args, 'palettePath')
      ? requireExistingFile(resolvePath(args.palettePath as string))
      : resolvePath('SHP/SHPBuilder/Palettes/RA2/cameo.pal');
    const paletteObj = parsePalFile(palPath);
    const format = String(args.format ?? 'shp').toLowerCase() === 'pcx' ? 'pcx' : 'shp';
    const built = buildCameo(src, {
      width: optionalInt(args, 'width', 0) || 60,
      height: optionalInt(args, 'height', 0) || 48,
      fit: (optionalString(args, 'fit') as 'contain' | 'cover' | 'stretch' | undefined) ?? 'contain',
      padding: optionalInt(args, 'padding', 0) ?? 0,
      bgColor: Array.isArray(args.bgColor) ? (args.bgColor as [number, number, number]) : undefined,
      border: (optionalString(args, 'border') as 'none' | 'line' | 'bevel' | undefined) ?? 'none',
      borderColor: Array.isArray(args.borderColor) ? (args.borderColor as [number, number, number]) : undefined,
    });
    const indexed = cameoToIndexed(built.image, paletteObj);
    const outPath = resolveOut(args.outPath, stemOf(imgPath), '.' + format);
    if (format === 'pcx') {
      writeFileSync(outPath, cameoToPcx(built.image, paletteObj, 128));
    } else {
      saveShpFile(outPath, cameoToShp(built.image, paletteObj));
    }
    return jsonResult({
      ok: true,
      path: outPath,
      size: fileSize(outPath),
      format,
      width: built.image.width,
      height: built.image.height,
      usedColors: indexedStats(indexed).colors,
      palettePath: palPath,
      hint: 'art.ini 里用 Cameo=（SHP）或 CameoPCX=（PCX）引用；cameo 帧必须是完整 60×48，不裁剪。',
    });
  },

  /** 批量调色（亮度/对比度/饱和度/色相/gamma） */
  pal_batch(args: Record<string, unknown>): ToolResult {
    const p = requireExistingFile(resolvePath(requireString(args, 'path')));
    const pal = parsePalFile(p);
    const colors = pal.rgb6.map(([r, g, b]) => [r, g, b] as [number, number, number]);
    const ops = Array.isArray(args.ops) ? (args.ops as Array<Record<string, unknown>>) : [];
    if (!ops.length) throw new Error('需要 ops 数组（如 [{type:"brightness",amount:10}]）');
    const first = ops[0] as Record<string, unknown>;
    const result = adjustPalette(colors as never, {
      brightness: Number(first?.amount ?? 0),
      range: { start: Number(first?.start ?? 0), end: Number(first?.end ?? 255) },
    } as never);
    const outPath = resolveOut(args.outPath, stemOf(p) + '-batch', '.pal');
    const rgb6 = (result.colors as Array<[number, number, number]>).map(([r, g, b]) => [r, g, b] as [number, number, number]);
    const raw = new Uint8Array(768);
    for (let i = 0; i < 256; i++) {
      raw[i * 3] = rgb6[i][0];
      raw[i * 3 + 1] = rgb6[i][1];
      raw[i * 3 + 2] = rgb6[i][2];
    }
    savePalFile(outPath, { rgb6, raw } as never);
    return jsonResult({
      ok: true,
      path: outPath,
      size: fileSize(outPath),
      ops: ops.length,
      hint: '批量调色只改调色板文件；已画好的 SHP 需要重新量化才能反映新色。',
    });
  },

  /** 生成等距地块图集（16 变体） */
  map_gen_tileset(args: Record<string, unknown>): ToolResult {
    const type = String(args.type ?? 'grass').toLowerCase();
    if (!['grass', 'water', 'sand', 'rock'].includes(type)) {
      throw new Error('type 只能是 grass / water / sand / rock');
    }
    const ts = generateTileset({
      type: type as 'grass' | 'water' | 'sand' | 'rock',
      tileW: optionalInt(args, 'tileW', 0) || undefined,
      tileH: optionalInt(args, 'tileH', 0) || undefined,
    });
    const outPath = resolveOut(args.outPath, 'tileset-' + type, '.png');
    writeFileSync(outPath, encodePng(ts.image));
    return jsonResult({
      ok: true,
      path: outPath,
      size: fileSize(outPath),
      width: ts.image.width,
      height: ts.image.height,
      tileW: ts.tileW,
      tileH: ts.tileH,
      variants: ts.variants,
      hint: '16 个变体按掩码 0..15 排列（4×4）：掩码位 = 四邻边是否连通（NW=1, NE=2, SE=4, SW=8）。',
    });
  },

  /** 地图布局 → 整张等距地图 PNG（自动连接） */
  map_render(args: Record<string, unknown>): ToolResult {
    if (!Array.isArray(args.cells)) throw new Error('需要 cells（二维数组：cells[row][col]）');
    const map = renderTilemap({
      cells: args.cells as Array<Array<'grass' | 'water' | 'sand' | 'rock' | null>>,
      tileW: optionalInt(args, 'tileW', 0) || undefined,
      tileH: optionalInt(args, 'tileH', 0) || undefined,
    });
    const outPath = resolveOut(args.outPath, 'rendered-map', '.png');
    writeFileSync(outPath, encodePng(map));
    return jsonResult({
      ok: true,
      path: outPath,
      size: fileSize(outPath),
      width: map.width,
      height: map.height,
      rows: (args.cells as unknown[]).length,
      cols: ((args.cells as unknown[])[0] as unknown[]).length,
      hint: '自动连接已按四邻同类地形计算；输出是美术用的地图图，不是游戏 .map。',
    });
  },

  /** 8 个方向的图片 → 一个游戏可用的 8 方向 SHP */
  compose_8dir(args: Record<string, unknown>): ToolResult {
    const DIR_KEYS = ['s', 'sw', 'w', 'nw', 'n', 'ne', 'e', 'se'];
    const palettePath = optionalString(args, 'palettePath');
    const palette = paletteToRgba(
      parsePalFile(palettePath ? requireExistingFile(resolvePath(palettePath)) : resolvePath('test/fixtures/unittem.pal'))
    );
    let grouped: string[][];
    if (Array.isArray(args.dirs)) {
      const raw = args.dirs as unknown[];
      if (raw.length !== 8) throw new Error('dirs 必须是 8 个方向的图片路径数组');
      grouped = raw.map((v) => (Array.isArray(v) ? v.map((x) => requireExistingFile(resolvePath(String(x)))) : []));
    } else if (typeof args.dir === 'string' && args.dir.trim()) {
      const dirPath = resolvePath(args.dir);
      if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) {
        throw new Error('目录不存在: ' + dirPath);
      }
      const entries = readdirSync(dirPath, { withFileTypes: true })
        .filter((d) => d.isFile() && /\.(png|bmp|tga|pcx)$/i.test(d.name))
        .map((d) => d.name)
        .sort();
      grouped = DIR_KEYS.map(() => []);
      for (const name of entries) {
        const lower = name.toLowerCase();
        let hit = -1;
        for (const key of ['sw', 'nw', 'ne', 'se', 's', 'w', 'n', 'e']) {
          if (new RegExp('(^|[._-])' + key + '([._-]|$)').test(lower)) {
            hit = DIR_KEYS.indexOf(key);
            break;
          }
        }
        if (hit >= 0) grouped[hit].push(join(dirPath, name));
      }
      const missing = DIR_KEYS.filter((_, i) => grouped[i].length === 0);
      if (missing.length) throw new Error('以下方向没找到图片：' + missing.join(', '));
    } else {
      throw new Error('需要 dir（目录）或 dirs（8 个方向的图片路径数组）');
    }
    const empty = DIR_KEYS.filter((_, i) => grouped[i].length === 0);
    if (empty.length) throw new Error('以下方向缺少帧：' + empty.join(', '));
    const images: RgbaImage[] = [];
    const perDir: number[] = [];
    for (let d = 0; d < 8; d++) {
      perDir.push(grouped[d].length);
      for (const p of grouped[d]) images.push(readImageFile(p));
    }
    const outPath = resolveOut(args.outPath, 'composed-8dir', '.shp');
    const shp = imagesToShp(images, palette, {
      canvasWidth: optionalInt(args, 'canvasWidth', 0) || undefined,
      canvasHeight: optionalInt(args, 'canvasHeight', 0) || undefined,
    });
    saveShpFile(outPath, shp);
    return jsonResult({
      ok: true,
      path: outPath,
      size: fileSize(outPath),
      totalFrames: images.length,
      perDirection: perDir,
      width: shp.width,
      height: shp.height,
      hint: '帧顺序为「方向优先」：方向 0(S) 全部帧 → 方向 1(SW) …。每方向帧数应一致。',
    });
  },

  /** 从 SHP 生成 AlphaImage（半透明蒙版） */
  shp_make_alpha(args: Record<string, unknown>): ToolResult {
    const p = requireExistingFile(resolvePath(requireString(args, 'path')));
    const shp = parseShpFile(p);
    const maxAlpha = Math.max(1, Math.min(255, optionalInt(args, 'maxAlpha', 127) ?? 127));
    const feather = args.feather !== false;
    const radius = Math.max(1, Math.min(6, optionalInt(args, 'featherRadius', 2) ?? 2));
    const singleFrame = args.singleFrame === true;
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

    const makeFrame = (pixels: Uint8Array) => ({
      header: { x: 0, y: 0, width: w, height: h, compression: 3, transparent: 0, zero: 0, dataOffset: 0 },
      pixels,
    });

    const frames: Array<ReturnType<typeof makeFrame>> = [];
    if (singleFrame) {
      const merged = new Uint8Array(w * h);
      for (const f of shp.frames) {
        for (let i = 0; i < f.pixels.length && i < merged.length; i++) {
          if (f.pixels[i] !== 0) merged[i] = maxAlpha;
        }
      }
      frames.push(makeFrame(feather ? featherAlpha(merged) : merged));
    } else {
      for (const f of shp.frames) {
        const alpha = new Uint8Array(w * h);
        for (let i = 0; i < f.pixels.length && i < alpha.length; i++) {
          alpha[i] = f.pixels[i] === 0 ? 0 : maxAlpha;
        }
        frames.push(makeFrame(feather ? featherAlpha(alpha) : alpha));
      }
    }

    const outPath = resolveOut(args.outPath, stemOf(p) + '-alpha', '.shp');
    saveShpFile(outPath, { flag: 0, width: w, height: h, frames: frames as never });
    return jsonResult({
      ok: true,
      path: outPath,
      size: fileSize(outPath),
      width: w,
      height: h,
      frameCount: frames.length,
      maxAlpha,
      feather,
      hint: 'art.ini 里用 AlphaImage=文件名（不含扩展名）引用；配合 Translucency=25 或 Translucent=yes 得到半透明效果。',
    });
  },

  /** 读取 VPL 光照信息 */
  read_vpl_info(args: Record<string, unknown>): ToolResult {
    const p = requireExistingFile(resolvePath(requireString(args, 'vplPath')));
    const vpl = parseVplFile(p);
    const sectors = vplSectorCount(vpl);
    return jsonResult({
      path: p,
      size: fileSize(p),
      sectorCount: sectors,
      neutralSector: 8,
      startPaletteRemap: vplRemapStart(vpl),
      endPaletteRemap: vplRemapEnd(vpl),
      paletteSample: [0, 16, 32, 128, 200, 255].map((i) => ({ index: i, rgb: paletteColor(vpl, i) })),
      hint: 'VPL = 16 字节头 + 768 字节调色板 + 32×256 重映射表；sector≈normal 方向的光照档位，8 为中性。',
    });
  },
};
