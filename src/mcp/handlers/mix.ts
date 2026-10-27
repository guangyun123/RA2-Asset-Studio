/**
 * MIX 容器工具：列目录 / 解包。
 */
import { basename } from 'node:path';
import { extractMixEntries, readMixIndex } from '../mix-lite';
import {
  ensureDir,
  fileBaseName,
  fileSize,
  jsonResult,
  optionalBool,
  optionalInt,
  optionalString,
  outputDir,
  requireExistingFile,
  requireString,
  resolvePath,
} from '../util';

export const mixHandlers = {
  /** 列出 MIX 内文件索引 */
  mix_list(args: Record<string, unknown>) {
    const p = requireExistingFile(resolvePath(requireString(args, 'path')));
    const index = readMixIndex(p);
    const limit = optionalInt(args, 'limit', 2000, { min: 1, max: 65535 });
    const entries = index.entries.slice(0, limit).map((e) => ({
      index: e.index,
      id: e.id,
      idHex: e.idHex,
      name: e.name ?? null,
      offset: e.offset,
      size: e.size,
      valid: e.valid !== false,
    }));
    return jsonResult({
      path: p,
      fileName: basename(p),
      size: fileSize(p),
      flags: index.flags,
      flagsHex: `0x${(index.flags >>> 0).toString(16).padStart(8, '0')}`,
      encrypted: index.encrypted,
      simpleHeader: index.simpleHeader,
      headerSize: index.headerSize,
      dataLength: index.dataLength ?? null,
      hasChecksum: index.hasChecksum ?? null,
      fileCount: index.entries.length,
      validCount: index.entries.filter((e) => e.valid !== false).length,
      returned: entries.length,
      truncated: index.entries.length > entries.length,
      source: index.source,
      namesResolved: index.entries.some((e) => !!e.name),
      notes: index.notes,
      entries,
      hint:
        '若 name 为 null，说明文件名哈希尚未解析（MIX 内没有 local mix database）；' +
        '仍可用 idHex 前缀或 #序号 作为 filter 解包：mix_extract({ path, outDir, filter: "#0" })。' +
        'valid=false 的条目是占位或越界数据，解包时会自动跳过。',
    });
  },

  /** 解包 MIX 文件 */
  mix_extract(args: Record<string, unknown>) {
    const p = requireExistingFile(resolvePath(requireString(args, 'path')));
    const index = readMixIndex(p);
    const outDir = outputDir(args.outDir, `${fileBaseName(p)}_extracted`);
    const filter = optionalString(args, 'filter');
    const force = optionalBool(args, 'force', false);
    const maxFiles = optionalInt(args, 'maxFiles', 1000, { min: 1, max: 65535 });
    const maxBytes = optionalInt(args, 'maxBytes', 512 * 1024 * 1024, { min: 1 });
    ensureDir(outDir);
    const result = extractMixEntries(index, outDir, filter, { maxFiles, maxBytes, force });
    return jsonResult({
      path: p,
      outDir: result.outDir,
      extracted: result.extracted,
      fileCount: index.entries.length,
      filter: filter ?? null,
      namesResolved: result.namesResolved,
      files: result.files,
      skipped: result.skipped,
      source: index.source,
      notes: index.notes,
      hint:
        '优先使用 src/formats/mix.ts 的文件名库；没有 local mix database 的 MIX 输出名为 <idHex>_<序号>.bin，' +
        '可用文件头 magic 判断真实类型（VXL/PNG/PCX 等）。',
    });
  },
};
