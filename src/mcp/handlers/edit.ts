/**
 * 编辑 / 创作类工具：新建 SHP、写像素、画矩形、PNG→SHP、改调色板。
 */
import { existsSync, writeFileSync } from 'node:fs';
import { parseShpFile, Shp, ShpFrame } from '../../formats/shp';
import { encodePal, parsePalFile, shrink8to6 } from '../../formats/pal';
import {
  createEmptyVxlSection,
  parseVxlFile,
  saveVxlFile,
  voxelCount,
  Vxl,
} from '../../formats/vxl';
import { RgbaImage } from '../png';
import { readImageAny, saveShp, tryImportPngAsShp } from '../tool-helpers';
import {
  PaletteInfo,
  countOpaque,
  ensureParentFile,
  fileBaseName,
  fileSize,
  jsonResult,
  loadPalette,
  optionalInt,
  optionalString,
  outputPath,
  quantizeRgba,
  requireExistingFile,
  requireInt,
  requireString,
  resolvePath,
} from '../util';

function decodeBase64ImageData(raw: string): Buffer {
  let text = raw.trim();
  if (text.startsWith('data:')) {
    const comma = text.indexOf(',');
    if (comma >= 0) text = text.slice(comma + 1);
  }
  text = text.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=_-]+$/.test(text)) throw new Error('pixelsBase64 不是合法的 Base64 文本');
  return Buffer.from(text, 'base64');
}

function makeEmptyFrame(width: number, height: number, compression: number): ShpFrame {
  return {
    header: {
      x: 0,
      y: 0,
      width,
      height,
      compression,
      transparent: 0,
      zero: 0,
      dataOffset: 0,
    },
    pixels: new Uint8Array(width * height),
  };
}

/** 强制文件扩展名（用户只给 "2324" 时补成 "2324.vxl"） */
function forceExt(p: string, ext: string): string {
  const lower = p.toLowerCase();
  if (lower.endsWith(ext)) return p;
  const sepIdx = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
  const dot = p.lastIndexOf('.');
  if (dot > sepIdx) return p.slice(0, dot) + ext;
  return p + ext;
}

export const editHandlers = {
  /** 新建空 VXL（默认单 section "Body"） */
  vxl_create(args: Record<string, unknown>) {
    const outPath = forceExt(outputPath(args.outPath, 'new-model.vxl'), '.vxl');
    const width = requireInt(args, 'width', { min: 1, max: 255 });
    const height = requireInt(args, 'height', { min: 1, max: 255 });
    const depth = requireInt(args, 'depth', { min: 1, max: 255 });
    const name = optionalString(args, 'name') || 'Body';
    const section = createEmptyVxlSection(name, width, height, depth);
    const vxl: Vxl = {
      sections: [section],
      startPaletteRemap: 16,
      endPaletteRemap: 31,
      paletteData: new Uint8Array(768),
      tailerVariant: 'compact',
    };
    ensureParentFile(outPath);
    saveVxlFile(outPath, vxl);
    return jsonResult({
      ok: true,
      path: outPath,
      width,
      height,
      depth,
      section: name,
      hint: '空 VXL 已创建。用 vxl_edit(setVoxel/fillBox) 写体素，vxl_grid 读取网格，render_vxl_8dirs 预览。',
    });
  },

  /** 读取某 section 的体素网格（base64，供 AI/UI 编辑） */
  vxl_grid(args: Record<string, unknown>) {
    const p = requireExistingFile(resolvePath(requireString(args, 'path')));
    const vxl = parseVxlFile(p);
    const si = optionalInt(args, 'section', 0, { min: 0 });
    const s = vxl.sections[si];
    if (!s) throw new Error(`section 越界: ${si}（共 ${vxl.sections.length} 个）`);
    return jsonResult({
      section: si,
      name: s.header.name,
      xSize: s.grid.xSize,
      ySize: s.grid.ySize,
      zSize: s.grid.zSize,
      voxels: voxelCount(s.grid),
      used: Buffer.from(s.grid.used).toString('base64'),
      colours: Buffer.from(s.grid.colours).toString('base64'),
      normals: Buffer.from(s.grid.normals).toString('base64'),
    });
  },

  /** 体素批量编辑（原子；成功后写回文件） */
  vxl_edit(args: Record<string, unknown>) {
    const p = requireExistingFile(resolvePath(requireString(args, 'path')));
    const vxl = parseVxlFile(p);
    const ops = args.ops;
    if (!Array.isArray(ops) || ops.length === 0) throw new Error('ops 必须是非空数组');
    const sectionAt = (i: unknown) => {
      const idx = Number(i ?? 0);
      const s = vxl.sections[idx];
      if (!s) throw new Error(`section 越界: ${idx}`);
      return s;
    };
    const check = (v: unknown, max: number, what: string) => {
      const n = Number(v);
      if (!(Number.isInteger(n) && n >= 0 && n < max)) {
        throw new Error(`${what} 越界: ${v}（范围 0..${max - 1}）`);
      }
      return n;
    };
    for (const op of ops as Array<Record<string, unknown>>) {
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
          const xa = check(op.x0, s.grid.xSize, 'x0');
          const xb = check(op.x1, s.grid.xSize, 'x1');
          const ya = check(op.y0, s.grid.ySize, 'y0');
          const yb = check(op.y1, s.grid.ySize, 'y1');
          const za = check(op.z0, s.grid.zSize, 'z0');
          const zb = check(op.z1, s.grid.zSize, 'z1');
          const colour = Number(op.colour ?? 0) & 0xff;
          const normal = Number(op.normal ?? 0) & 0xff;
          for (let z = Math.min(za, zb); z <= Math.max(za, zb); z++) {
            for (let y = Math.min(ya, yb); y <= Math.max(ya, yb); y++) {
              for (let x = Math.min(xa, xb); x <= Math.max(xa, xb); x++) {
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
    saveVxlFile(p, vxl);
    return jsonResult({
      ok: true,
      path: p,
      sections: vxl.sections.length,
      hint: '编辑已保存。用 render_vxl_8dirs 预览或 vxl_to_shp 转成 SHP。',
    });
  },

  /** 新建空 SHP */
  shp_create(args: Record<string, unknown>) {
    const outPath = forceExt(outputPath(args.outPath, 'new.shp'), '.shp');
    ensureParentFile(outPath);
    const width = requireInt(args, 'width', { min: 1, max: 4096 });
    const height = requireInt(args, 'height', { min: 1, max: 4096 });
    const frameCount = optionalInt(args, 'frameCount', 1, { min: 1, max: 1000 });
    const compression = optionalInt(args, 'compression', 3, { min: 0, max: 3 });
    const frames: ShpFrame[] = [];
    for (let i = 0; i < frameCount; i++) frames.push(makeEmptyFrame(width, height, compression));
    const shp: Shp = { flag: 0, width, height, frames };
    const bytes = saveShp(outPath, shp, compression as 0 | 1 | 2 | 3);
    return jsonResult({
      ok: true,
      path: outPath,
      width,
      height,
      frameCount,
      bytes,
      hint: '空 SHP 已创建（索引 0 透明）。用 shp_set_pixels 写整帧像素，或 shp_draw_rect 画形状，或 shp_import_png 从 PNG 转换。',
    });
  },

  /** 直接写入某帧的调色板索引像素 */
  shp_set_pixels(args: Record<string, unknown>) {
    const p = requireExistingFile(resolvePath(requireString(args, 'path')));
    const shp = parseShpFile(p);
    const index = optionalInt(args, 'index', 0, { min: 0, max: Math.max(0, shp.frames.length - 1) });
    const frame = shp.frames[index];
    if (!frame) throw new Error(`帧索引越界: ${index}（共 ${shp.frames.length} 帧）`);
    const pixels = decodeBase64ImageData(requireString(args, 'pixelsBase64'));
    const expected = frame.header.width * frame.header.height;
    if (pixels.length !== expected) {
      throw new Error(`像素长度不符: 收到 ${pixels.length} 字节，帧 ${frame.header.width}x${frame.header.height} 需要 ${expected} 字节`);
    }
    frame.pixels = new Uint8Array(pixels);
    const bytes = saveShp(p, shp);
    return jsonResult({
      ok: true,
      path: p,
      index,
      width: frame.header.width,
      height: frame.header.height,
      nonTransparentPixels: countOpaque(frame.pixels),
      bytes,
    });
  },

  /** 在某帧画矩形 */
  shp_draw_rect(args: Record<string, unknown>) {
    const p = requireExistingFile(resolvePath(requireString(args, 'path')));
    const shp = parseShpFile(p);
    const frameIndex = optionalInt(args, 'frame', 0, { min: 0, max: Math.max(0, shp.frames.length - 1) });
    const frame = shp.frames[frameIndex];
    if (!frame) throw new Error(`帧索引越界: ${frameIndex}（共 ${shp.frames.length} 帧）`);
    const x = requireInt(args, 'x', { min: 0 });
    const y = requireInt(args, 'y', { min: 0 });
    const w = requireInt(args, 'w', { min: 1 });
    const h = requireInt(args, 'h', { min: 1 });
    const colorIndex = requireInt(args, 'colorIndex', { min: 0, max: 255 });
    const x1 = Math.min(frame.header.width, x + w);
    const y1 = Math.min(frame.header.height, y + h);
    if (x >= frame.header.width || y >= frame.header.height) {
      throw new Error(`矩形起点超出帧范围: (${x},${y}) 帧尺寸 ${frame.header.width}x${frame.header.height}`);
    }
    let modified = 0;
    for (let py = y; py < y1; py++) {
      const base = py * frame.header.width;
      for (let px = x; px < x1; px++) {
        frame.pixels[base + px] = colorIndex;
        modified++;
      }
    }
    const bytes = saveShp(p, shp);
    return jsonResult({
      ok: true,
      path: p,
      frame: frameIndex,
      rect: { x, y, width: x1 - x, height: y1 - y, requestedWidth: w, requestedHeight: h },
      colorIndex,
      modifiedPixels: modified,
      clipped: x1 - x !== w || y1 - y !== h,
      bytes,
    });
  },

  /** PNG → SHP（优先官方 shp-io，缺失时内置调色板量化） */
  shp_import_png(args: Record<string, unknown>) {
    const imagePath = requireExistingFile(resolvePath(requireString(args, 'imagePath')));
    const palettePathRaw = optionalString(args, 'palettePath') ?? optionalString(args, 'palette');
    const outPath = outputPath(args.outPath, `${fileBaseName(imagePath)}.shp`);
    const compression = optionalInt(args, 'compression', 3, { min: 0, max: 3 }) as 0 | 1 | 2 | 3;
    const warnings: string[] = [];

    const palettePath = palettePathRaw ? resolvePath(palettePathRaw) : undefined;
    if (palettePath) requireExistingFile(palettePath);

    // 官方 shp-io（若已就绪）
    const official = tryImportPngAsShp(imagePath, outPath, palettePath, compression);
    if (official) {
      warnings.push(...official.warnings);
      const shp = official.shp;
      return jsonResult({
        ok: true,
        path: outPath,
        bytes: fileSize(outPath),
        width: shp.width,
        height: shp.height,
        frameCount: shp.frames.length,
        compression,
        palette: palettePath ? { path: palettePath, source: 'file' } : { path: null, source: 'image-derived' },
        renderer: 'engine/shp-io',
        warnings,
      });
    }

    // 内置：任意图片 → RGBA → 最近色量化 → SHP
    const img: RgbaImage = readImageAny(imagePath);
    const palette: PaletteInfo = loadPalette(palettePath);
    const pixels = quantizeRgba(img.rgba, palette.lut);
    const frame: ShpFrame = {
      header: {
        x: 0,
        y: 0,
        width: img.width,
        height: img.height,
        compression,
        transparent: 0,
        zero: 0,
        dataOffset: 0,
      },
      pixels,
    };
    const shp: Shp = { flag: 0, width: img.width, height: img.height, frames: [frame] };
    const bytes = saveShp(outPath, shp, compression);
    return jsonResult({
      ok: true,
      path: outPath,
      bytes,
      width: img.width,
      height: img.height,
      frameCount: 1,
      compression,
      nonTransparentPixels: countOpaque(pixels),
      palette: { path: palette.path, source: palette.source },
      renderer: 'builtin-quantizer',
      warnings,
      hint: '内置量化使用「最近色」映射（索引 0 透明）；若需更高质量，等 src/engine/shp-io.ts 就绪后会自动优先使用官方导入。',
    });
  },

  /** 修改调色板单个颜色 */
  pal_set_color(args: Record<string, unknown>) {
    const p = resolvePath(requireString(args, 'path'));
    const index = requireInt(args, 'index', { min: 0, max: 255 });
    const r = requireInt(args, 'r', { min: 0, max: 255 });
    const g = requireInt(args, 'g', { min: 0, max: 255 });
    const b = requireInt(args, 'b', { min: 0, max: 255 });
    const range = optionalString(args, 'range') ?? 'auto';
    if (!['auto', '6bit', '8bit'].includes(range)) throw new Error(`range 必须是 auto/6bit/8bit（当前 ${range}）`);
    const convert = (v: number): number => {
      if (range === '6bit') return v & 0x3f;
      if (range === '8bit') return shrink8to6(v);
      const max = Math.max(r, g, b);
      return max > 63 ? shrink8to6(v) : v & 0x3f;
    };
    const created = !existsSync(p);
    const pal = created
      ? (() => {
          const raw = new Uint8Array(768);
          const rgb6: Array<[number, number, number]> = [];
          for (let i = 0; i < 256; i++) rgb6.push([0, 0, 0]);
          return { raw, rgb6 };
        })()
      : parsePalFile(p);
    const before = pal.rgb6[index];
    const nr = convert(r);
    const ng = convert(g);
    const nb = convert(b);
    pal.rgb6[index] = [nr, ng, nb];
    pal.raw[index * 3] = nr;
    pal.raw[index * 3 + 1] = ng;
    pal.raw[index * 3 + 2] = nb;
    ensureParentFile(p);
    writeFileSync(p, encodePal(pal));
    const expand = (v: number): number => (v & 0x3f) << 2;
    return jsonResult({
      ok: true,
      path: p,
      created,
      index,
      range: range === 'auto' ? (Math.max(r, g, b) > 63 ? '8bit' : '6bit') : range,
      before: { r: before?.[0] ?? 0, g: before?.[1] ?? 0, b: before?.[2] ?? 0 },
      after: { r: nr, g: ng, b: nb, r8: expand(nr), g8: expand(ng), b8: expand(nb) },
      bytes: fileSize(p),
    });
  },
};
