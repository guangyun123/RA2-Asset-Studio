/**
 * 渲染 / 预览 / 批量生成类工具。
 */
import { readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { frameToRgba, parseShpFile, Shp } from '../../formats/shp';
import { encodePngRgba, RgbaImage } from '../png';
import {
  DIRECTION_NAMES,
  buildShpFromImages,
  isDirectory,
  isImageFile,
  loadOptionalHva,
  loadVxlCached,
  readImageAny,
  saveShp,
  shpFramesToRgba,
  tryRenderVxlToShp,
} from '../tool-helpers';
import { renderDirections, renderTurntable, renderView } from '../render-adapter';
import {
  McpContent,
  ToolResult,
  ensureDir,
  ensureParentFile,
  fileBaseName,
  jsonResult,
  loadPalette,
  optionalBool,
  optionalInt,
  optionalString,
  outputDir,
  outputPath,
  requireExistingFile,
  requireString,
  resolvePath,
} from '../util';

function writeImagePng(outPath: string, img: RgbaImage): { path: string; bytes: number; png: Buffer } {
  const png = encodePngRgba(img.width, img.height, img.rgba);
  ensureParentFile(outPath);
  writeFileSync(outPath, png);
  return { path: outPath, bytes: png.length, png };
}

function resultWithImage(data: unknown, png: Buffer): ToolResult {
  const content: McpContent[] = [{ type: 'text', text: JSON.stringify(data, null, 2) }];
  content.push({ type: 'image', data: png.toString('base64'), mimeType: 'image/png' });
  return { content };
}

/** HVA 参数名兼容：schema 统一用 hvaPath，同时接受旧写法 hva */
function readHvaPathArg(args: Record<string, unknown>): string | undefined {
  return optionalString(args, 'hvaPath') ?? optionalString(args, 'hva');
}

/** 调色板参数名兼容：schema 用 palette（vxl_to_shp 用 palettePath），两者都接受 */
function readPalettePathArg(args: Record<string, unknown>): string | undefined {
  return optionalString(args, 'palette') ?? optionalString(args, 'palettePath');
}

export const renderHandlers = {
  /** SHP 单帧 → PNG */
  render_shp_frame(args: Record<string, unknown>) {
    const p = requireExistingFile(resolvePath(requireString(args, 'path')));
    const shp: Shp = parseShpFile(p);
    const index = optionalInt(args, 'index', 0, { min: 0, max: Math.max(0, shp.frames.length - 1) });
    const frame = shp.frames[index];
    if (!frame) throw new Error(`帧索引越界: ${index}（共 ${shp.frames.length} 帧）`);
    const palette = loadPalette(readPalettePathArg(args));
    const rgba = frameToRgba(frame, palette.lut);
    const img: RgbaImage = { width: frame.header.width, height: frame.header.height, rgba };
    const outPath = outputPath(args.outPath, `${fileBaseName(p)}_f${String(index).padStart(3, '0')}.png`);
    const written = writeImagePng(outPath, img);
    const data = {
      path: written.path,
      width: img.width,
      height: img.height,
      bytes: written.bytes,
      index,
      frameCount: shp.frames.length,
      sourceFrame: { x: frame.header.x, y: frame.header.y, width: frame.header.width, height: frame.header.height },
      palette: { path: palette.path, source: palette.source },
      hint: '已渲染为 PNG（索引 0 为透明）。可用 shp_export_frames 批量导出，或 sprite_sheet 拼图。',
    };
    if (optionalBool(args, 'inline', true)) return resultWithImage(data, written.png);
    return jsonResult(data);
  },

  /** SHP 全部帧 → PNG 序列 */
  shp_export_frames(args: Record<string, unknown>) {
    const p = requireExistingFile(resolvePath(requireString(args, 'path')));
    const palette = loadPalette(readPalettePathArg(args));
    const outDir = outputDir(args.outDir, `${fileBaseName(p)}_frames`);
    ensureDir(outDir);
    const frames = shpFramesToRgba(p, palette);
    const files = frames.map((f, i) => {
      const outPath = join(outDir, `${fileBaseName(p)}_f${String(i).padStart(3, '0')}.png`);
      const written = writeImagePng(outPath, f.image);
      return { index: i, path: written.path, width: f.image.width, height: f.image.height, bytes: written.bytes };
    });
    return jsonResult({
      path: p,
      outDir,
      frameCount: files.length,
      palette: { path: palette.path, source: palette.source },
      files,
    });
  },

  /** VXL 单方向 → PNG */
  render_vxl_view(args: Record<string, unknown>) {
    const vxlPath = requireExistingFile(resolvePath(requireString(args, 'path')));
    const direction = optionalInt(args, 'direction', 0, { min: 0, max: 7 });
    const hvaPathRaw = readHvaPathArg(args);
    const hva = loadOptionalHva(hvaPathRaw);
    const hvaFrame = optionalInt(args, 'hvaFrame', 0, { min: 0 });
    if (hva && hvaFrame >= hva.frames.length) {
      throw new Error(`hvaFrame 越界: ${hvaFrame}（共 ${hva.frames.length} 帧）`);
    }
    const palette = loadPalette(readPalettePathArg(args));
    const vxl = loadVxlCached(vxlPath);
    const scale = optionalInt(args, 'scale', 1, { min: 1, max: 8 });
    const outcome = renderView({ vxl, hva, hvaFrame, palette: palette.lut, scale, direction });
    const outPath = outputPath(
      args.outPath,
      `${fileBaseName(vxlPath)}_${DIRECTION_NAMES[direction].toLowerCase()}.png`
    );
    const written = writeImagePng(outPath, outcome.image);
    const data = {
      path: written.path,
      width: outcome.image.width,
      height: outcome.image.height,
      bytes: written.bytes,
      direction,
      directionName: DIRECTION_NAMES[direction],
      hvaPath: hvaPathRaw ? resolvePath(hvaPathRaw) : null,
      hvaFrame: hva ? hvaFrame : null,
      scale,
      renderer: outcome.source,
      warnings: outcome.warnings,
      palette: { path: palette.path, source: palette.source },
      sectionCount: vxl.sections.length,
    };
    if (optionalBool(args, 'inline', true)) return resultWithImage(data, written.png);
    return jsonResult(data);
  },

  /** VXL 8 方向 → PNG */
  render_vxl_8dirs(args: Record<string, unknown>) {
    const vxlPath = requireExistingFile(resolvePath(requireString(args, 'path')));
    const hvaPathRaw = readHvaPathArg(args);
    const hva = loadOptionalHva(hvaPathRaw);
    const hvaFrame = optionalInt(args, 'hvaFrame', 0, { min: 0 });
    const palette = loadPalette(readPalettePathArg(args));
    const vxl = loadVxlCached(vxlPath);
    const scale = optionalInt(args, 'scale', 1, { min: 1, max: 8 });
    const outcome = renderDirections({ vxl, hva, hvaFrame, palette: palette.lut, scale });
    const outDir = outputDir(args.outDir, `${fileBaseName(vxlPath)}_8dirs`);
    ensureDir(outDir);
    const files = outcome.images.map((img, i) => {
      const outPath = join(
        outDir,
        `${fileBaseName(vxlPath)}_${String(i)}_${DIRECTION_NAMES[i].toLowerCase()}.png`
      );
      const written = writeImagePng(outPath, img);
      return {
        direction: i,
        directionName: DIRECTION_NAMES[i],
        path: written.path,
        width: img.width,
        height: img.height,
        bytes: written.bytes,
      };
    });
    const sharedCanvas = files.every((f) => f.width === files[0].width && f.height === files[0].height);
    const data = {
      vxlPath,
      hvaPath: hvaPathRaw ? resolvePath(hvaPathRaw) : null,
      hvaFrame: hva ? hvaFrame : null,
      outDir,
      frameCount: files.length,
      sharedCanvas,
      renderer: outcome.source,
      warnings: outcome.warnings,
      palette: { path: palette.path, source: palette.source },
      files,
    };
    if (optionalBool(args, 'inline', false)) {
      const content: McpContent[] = [{ type: 'text', text: JSON.stringify(data, null, 2) }];
      for (const img of outcome.images) {
        content.push({
          type: 'image',
          data: encodePngRgba(img.width, img.height, img.rgba).toString('base64'),
          mimeType: 'image/png',
        });
      }
      return { content };
    }
    return jsonResult(data);
  },

  /** 转台：多角度 PNG */
  render_turntable(args: Record<string, unknown>) {
    const vxlPath = requireExistingFile(resolvePath(requireString(args, 'vxlPath')));
    const hvaPathRaw = readHvaPathArg(args);
    const hva = loadOptionalHva(hvaPathRaw);
    const hvaFrame = optionalInt(args, 'hvaFrame', 0, { min: 0 });
    const palette = loadPalette(readPalettePathArg(args));
    const vxl = loadVxlCached(vxlPath);
    const frames = optionalInt(args, 'frames', 8, { min: 1, max: 64 });
    const scale = optionalInt(args, 'scale', 1, { min: 1, max: 8 });
    const outcome = renderTurntable({ vxl, hva, hvaFrame, palette: palette.lut, scale, frames });
    const outDir = outputDir(args.outDir, `${fileBaseName(vxlPath)}_turntable`);
    ensureDir(outDir);
    const files = outcome.images.map((img, i) => {
      const deg = Math.round(outcome.angles[i] * 45);
      const outPath = join(
        outDir,
        `${fileBaseName(vxlPath)}_turn_${String(i).padStart(3, '0')}_${String(deg).padStart(3, '0')}deg.png`
      );
      const written = writeImagePng(outPath, img);
      return {
        index: i,
        angleDeg: deg,
        directionFloat: outcome.angles[i],
        path: written.path,
        width: img.width,
        height: img.height,
        bytes: written.bytes,
      };
    });
    return jsonResult({
      vxlPath,
      hvaPath: hvaPathRaw ? resolvePath(hvaPathRaw) : null,
      hvaFrame: hva ? hvaFrame : null,
      outDir,
      frames: files.length,
      renderer: outcome.source,
      warnings: outcome.warnings,
      palette: { path: palette.path, source: palette.source },
      files,
      hint: '角度按 45° 方向单位换算；可用于检查模型各角度轮廓，再挑方向转 SHP。',
    });
  },

  /** VXL(+HVA) → 8 方向 SHP */
  vxl_to_shp(args: Record<string, unknown>) {
    const vxlPath = requireExistingFile(resolvePath(requireString(args, 'vxlPath')));
    const hvaPathRaw = readHvaPathArg(args);
    const hva = loadOptionalHva(hvaPathRaw);
    const palette = loadPalette(readPalettePathArg(args));
    const vxl = loadVxlCached(vxlPath);
    const frame = optionalInt(args, 'frame', 0, { min: 0 });
    const scale = optionalInt(args, 'scale', 1, { min: 1, max: 8 });
    const outPath = outputPath(args.outPath, `${fileBaseName(vxlPath)}_8dirs.shp`);
    const warnings: string[] = [];

    // 优先用官方 engine/sprite.ts 的一步转换（保证与 Web UI 输出一致）
    const official = tryRenderVxlToShp(vxl, hva, palette, { frame, scale });
    if (official) {
      warnings.push(...official.warnings);
      const bytes = saveShp(outPath, official.shp);
      return jsonResult({
        path: outPath,
        bytes,
        width: official.shp.width,
        height: official.shp.height,
        frameCount: official.shp.frames.length,
        hvaPath: hvaPathRaw ? resolvePath(hvaPathRaw) : null,
        frame: hva ? frame : null,
        scale,
        renderer: 'engine/sprite',
        warnings,
        palette: { path: palette.path, source: palette.source },
      });
    }

    // 回退：内置适配层渲染 8 方向 + 量化
    const outcome = renderDirections({ vxl, hva, hvaFrame: hva ? frame : undefined, palette: palette.lut, scale });
    warnings.push(...outcome.warnings);
    const { shp, opaque } = buildShpFromImages(outcome.images, palette);
    const bytes = saveShp(outPath, shp);
    return jsonResult({
      path: outPath,
      bytes,
      width: shp.width,
      height: shp.height,
      frameCount: shp.frames.length,
      hvaPath: hvaPathRaw ? resolvePath(hvaPathRaw) : null,
      frame: hva ? frame : null,
      scale,
      renderer: 'builtin',
      warnings,
      palette: { path: palette.path, source: palette.source },
      opaquePixelsPerFrame: opaque,
      hint: 'SHP 已按 8 方向写入（帧序 S, SW, W, NW, N, NE, E, SE），可直接用 render_shp_frame 检查。',
    });
  },

  /** 雪碧图：PNG 目录或 SHP → 单张 PNG */
  sprite_sheet(args: Record<string, unknown>) {
    const pngDirRaw = optionalString(args, 'pngDir');
    const shpPathRaw = optionalString(args, 'shpPath');
    if (!pngDirRaw && !shpPathRaw) throw new Error('需要 pngDir 或 shpPath 之一');
    if (pngDirRaw && shpPathRaw) throw new Error('pngDir 与 shpPath 只能二选一');
    const images: RgbaImage[] = [];
    const sources: string[] = [];
    let baseName = 'sheet';
    if (shpPathRaw) {
      const shpPath = requireExistingFile(resolvePath(shpPathRaw));
      baseName = fileBaseName(shpPath);
      const palette = loadPalette(readPalettePathArg(args));
      for (const f of shpFramesToRgba(shpPath, palette)) images.push(f.image);
    } else {
      const dir = resolvePath(pngDirRaw as string);
      if (!isDirectory(dir)) throw new Error(`目录不存在: ${dir}`);
      const files = readdirSync(dir)
        .filter((name) => isImageFile(name))
        .sort((a, b) => a.localeCompare(b))
        .map((name) => join(dir, name))
        .filter((p) => {
          try {
            return statSync(p).isFile();
          } catch {
            return false;
          }
        });
      if (files.length === 0) throw new Error(`目录内没有 PNG/BMP/TGA/PCX 图片: ${dir}`);
      if (files.length > 400) throw new Error(`图片数量 ${files.length} 过多（上限 400），请先分批`);
      for (const f of files) {
        images.push(readImageAny(f));
        sources.push(f);
      }
      baseName = 'sheet';
    }
    if (images.length === 0) throw new Error('没有可用于拼图的帧');
    const cols = optionalInt(args, 'cols', Math.ceil(Math.sqrt(images.length)), { min: 1, max: 64 });
    const rows = Math.ceil(images.length / cols);
    const cellWidth = Math.max(...images.map((i) => i.width));
    const cellHeight = Math.max(...images.map((i) => i.height));
    const sheet: RgbaImage = {
      width: cols * cellWidth,
      height: rows * cellHeight,
      rgba: new Uint8Array(cols * cellWidth * rows * cellHeight * 4),
    };
    images.forEach((img, i) => {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const offsetX = col * cellWidth;
      const offsetY = row * cellHeight;
      for (let y = 0; y < img.height; y++) {
        for (let x = 0; x < img.width; x++) {
          const s = (y * img.width + x) * 4;
          const d = ((offsetY + y) * sheet.width + offsetX + x) * 4;
          sheet.rgba[d] = img.rgba[s];
          sheet.rgba[d + 1] = img.rgba[s + 1];
          sheet.rgba[d + 2] = img.rgba[s + 2];
          sheet.rgba[d + 3] = img.rgba[s + 3];
        }
      }
    });
    const outPath = outputPath(args.outPath, `${baseName}_sheet.png`);
    const written = writeImagePng(outPath, sheet);
    return jsonResult({
      path: written.path,
      bytes: written.bytes,
      width: sheet.width,
      height: sheet.height,
      count: images.length,
      cols,
      rows,
      cellWidth,
      cellHeight,
      source: shpPathRaw ? { kind: 'shp', path: resolvePath(shpPathRaw) } : { kind: 'dir', files: sources },
      hint: '透明背景；单格大小取所有帧的最大宽高，按行优先排列。',
    });
  },
};

