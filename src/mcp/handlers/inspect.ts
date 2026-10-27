/**
 * 只读浏览类工具：样本扫描 / SHP / VXL / HVA / PAL 信息。
 */
import { statSync } from 'node:fs';
import { parseShpFile } from '../../formats/shp';
import { parseVxlFile, voxelCount } from '../../formats/vxl';
import { parseHvaFile } from '../../formats/hva';
import { parsePalFile, expand6to8 } from '../../formats/pal';
import { fileSize, jsonResult, optionalInt, optionalString, requireExistingFile, requireString, resolvePath } from '../util';
import { detectGameDirs, scanSamples } from '../samples';
import { loadHvaCached, loadVxlCached } from '../tool-helpers';
import { getSessionStore } from '../../server/session-singleton';
import { resolve as resolvePath2 } from 'node:path';

export const inspectHandlers = {
  /** 扫描样本文件 */
  list_samples(args: Record<string, unknown>) {
    const dir = optionalString(args, 'dir');
    const kind = optionalString(args, 'kind');
    const limitPerKind = optionalInt(args, 'limitPerKind', 400, { min: 1, max: 2000 });
    const result = scanSamples({ dir, kind, limitPerKind });
    return jsonResult({
      ...result,
      gameDirsDetected: detectGameDirs(),
      hint:
        '路径均为绝对路径；可用 read_shp_info / read_vxl_info / read_hva_info / read_pal_info 查看详情，' +
        '用 render_* 工具预览，用 shp_* / pal_* 工具修改或创作。默认输出目录：out/mcp。',
    });
  },

  /** 列出历史 AI 会话 */
  list_sessions(args: Record<string, unknown>) {
    const limit = optionalInt(args, 'limit', 10, { min: 1, max: 50 });
    const root = resolvePath2(__dirname, '..', '..', '..', '..');
    const store = getSessionStore(root);
    const all = store.list();
    return jsonResult({
      total: all.length,
      sessions: all.slice(0, limit).map((s) => ({
        id: s.id,
        title: s.title,
        updatedAt: s.updatedAt,
        messageCount: s.messageCount,
      })),
      hint: '用 read_session({ id }) 读取某个会话的完整消息；keyword 可只取含关键词的消息。',
    });
  },

  /** 读取某个历史会话 */
  read_session(args: Record<string, unknown>) {
    const id = requireString(args, 'id');
    const keyword = optionalString(args, 'keyword');
    const limit = optionalInt(args, 'limit', 40, { min: 1, max: 200 });
    const root = resolvePath2(__dirname, '..', '..', '..', '..');
    const store = getSessionStore(root);
    const s = store.get(id);
    if (!s) throw new Error('会话不存在: ' + id);
    let msgs = s.messages;
    if (keyword) {
      const kw = String(keyword).toLowerCase();
      msgs = msgs.filter((m) => String(m.content || '').toLowerCase().includes(kw));
    }
    return jsonResult({
      id: s.id,
      title: s.title,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      totalMessages: s.messages.length,
      returned: Math.min(msgs.length, limit),
      messages: msgs.slice(-limit).map((m) => ({
        role: m.role,
        content: String(m.content || '').slice(0, 4000),
        hadImage: m.hadImage === true,
        at: m.at,
      })),
    });
  },

  /** SHP 信息 */
  read_shp_info(args: Record<string, unknown>) {
    const p = requireExistingFile(resolvePath(requireString(args, 'path')));
    const shp = parseShpFile(p);
    return jsonResult({
      path: p,
      size: fileSize(p),
      width: shp.width,
      height: shp.height,
      frameCount: shp.frames.length,
      frames: shp.frames.map((f, i) => ({
        index: i,
        x: f.header.x,
        y: f.header.y,
        width: f.header.width,
        height: f.header.height,
        compression: f.header.compression,
        compressionName:
          f.header.compression === 0 || f.header.compression === 1
            ? 'raw'
            : f.header.compression === 2
              ? 'row-raw'
              : f.header.compression === 3
                ? 'rle-zero'
                : 'unknown',
        transparent: f.header.transparent,
        dataOffset: f.header.dataOffset,
        pixelBytes: f.pixels.length,
      })),
      hint: '用 render_shp_frame 渲染单帧为 PNG；用 shp_export_frames 导出 PNG 序列；用 shp_set_pixels / shp_draw_rect 修改。',
    });
  },

  /** VXL 信息 */
  read_vxl_info(args: Record<string, unknown>) {
    const p = requireExistingFile(resolvePath(requireString(args, 'path')));
    const st = statSync(p);
    const vxl = loadVxlCached(p);
    let totalVoxels = 0;
    const sections = vxl.sections.map((s, i) => {
      const voxels = voxelCount(s.grid);
      totalVoxels += voxels;
      return {
        index: i,
        name: s.header.name,
        xSize: s.tailer.xSize,
        ySize: s.tailer.ySize,
        zSize: s.tailer.zSize,
        voxels,
        bounds: { min: s.tailer.minBounds, max: s.tailer.maxBounds },
        transform: s.tailer.transform,
      };
    });
    return jsonResult({
      path: p,
      size: st.size,
      tailerVariant: vxl.tailerVariant,
      startPaletteRemap: vxl.startPaletteRemap,
      endPaletteRemap: vxl.endPaletteRemap,
      sectionCount: sections.length,
      totalVoxels,
      sections,
      hint: '用 render_vxl_view / render_vxl_8dirs 预览；配合 .hva 可渲染动画帧；用 vxl_to_shp 转成 8 方向 SHP。',
    });
  },

  /** HVA 信息 */
  read_hva_info(args: Record<string, unknown>) {
    const p = requireExistingFile(resolvePath(requireString(args, 'path')));
    const hva = loadHvaCached(p);
    const maxFrames = optionalInt(args, 'maxFrames', 100, { min: 1, max: 1000 });
    const frames = hva.frames.slice(0, maxFrames).map((f, i) => ({ index: i, matrices: f.matrices }));
    return jsonResult({
      path: p,
      size: fileSize(p),
      frameCount: hva.frames.length,
      sectionCount: hva.sectionNames.length,
      sectionNames: hva.sectionNames,
      frames,
      framesTruncated: hva.frames.length > frames.length,
      hint: '渲染时传 hva + hvaFrame 即可应用该帧的骨骼变换（render_vxl_view / render_vxl_8dirs / vxl_to_shp）。',
    });
  },

  /** PAL 信息 */
  read_pal_info(args: Record<string, unknown>) {
    const p = requireExistingFile(resolvePath(requireString(args, 'path')));
    const pal = parsePalFile(p);
    return jsonResult({
      path: p,
      size: fileSize(p),
      colorCount: 256,
      colors: pal.rgb6.map(([r, g, b], i) => ({
        index: i,
        r,
        g,
        b,
        r8: expand6to8(r),
        g8: expand6to8(g),
        b8: expand6to8(b),
      })),
      hint: '用 pal_set_color 修改单个颜色；渲染时传 palette 路径即可用这个调色板。',
    });
  },
};

/** 供 tools.ts 生成定义时复用的类型 */
export type InspectHandlers = typeof inspectHandlers;
