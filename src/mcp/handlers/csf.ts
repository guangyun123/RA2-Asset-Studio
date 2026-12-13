/**
 * CSF 字符串表工具：读取 / 查询 / 覆写（添加） / 合并 / 新建 / 导出 JSON。
 *
 * CSF 是 RA2/YR 的全部界面与任务文本表（标签 → UTF-16 文本）。
 * 这几个工具覆盖「打开一张表 → 找到要改的条目 → 覆写或新增 → 存回去」的闭环。
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  csfApplyBatch,
  csfFromJson,
  csfGet,
  csfHas,
  csfIndexOf,
  csfLanguageName,
  csfMerge,
  csfSearch,
  csfSet,
  csfStats,
  csfToJson,
  createEmptyCsf,
  parseCsfFile,
  saveCsfFile,
} from '../../formats/csf';
import {
  OUT_DIR,
  ensureParentFile,
  fileSize,
  jsonResult,
  optionalInt,
  optionalString,
  outputPath,
  requireExistingFile,
  requireString,
  resolvePath,
} from '../util';

/** 就地覆盖前的自动备份目录 */
function backupFile(target: string): string {
  const dir = join(OUT_DIR, 'backup');
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dst = join(dir, `${basename(target)}.${stamp}.bak`);
  copyFileSync(target, dst);
  return dst;
}

export const csfHandlers = {
  /** 读取 CSF 概要：版本 / 语言 / 条目统计 / 前若干条样本 */
  read_csf_info(args: Record<string, unknown>) {
    const path = requireExistingFile(resolvePath(requireString(args, 'path')));
    const sampleSize = optionalInt(args, 'sampleSize', 10, { min: 0, max: 200 });
    const csf = parseCsfFile(path);
    const stats = csfStats(csf);
    return jsonResult({
      path,
      size: fileSize(path),
      version: csf.version,
      language: csf.language,
      languageName: csfLanguageName(csf.language),
      ...stats,
      sample: csf.entries.slice(0, sampleSize).map((e) => ({
        label: e.label,
        text: e.text.length > 120 ? e.text.slice(0, 120) + '…' : e.text,
        hasExtra: e.extra !== null,
      })),
      hint:
        '用 csf_list 分页浏览标签；csf_get 取具体条目；csf_set 覆写单条（不存在则新增）；' +
        'csf_apply 批量改；csf_merge 用另一张表覆盖（汉化的标准做法）；csf_export_json 导出成 JSON 便于整表翻译。',
    });
  },

  /** 分页 / 搜索列出条目 */
  csf_list(args: Record<string, unknown>) {
    const path = requireExistingFile(resolvePath(requireString(args, 'path')));
    const keyword = optionalString(args, 'keyword');
    const offset = optionalInt(args, 'offset', 0, { min: 0, max: 1000000 });
    const limit = optionalInt(args, 'limit', 50, { min: 1, max: 2000 });
    const inLabel = optionalString(args, 'in'); // 'label' | 'text' | 省略=都搜
    const csf = parseCsfFile(path);

    const pool = keyword
      ? csfSearch(csf, keyword, {
          inLabel: inLabel !== 'text',
          inText: inLabel !== 'label',
          limit: 1000000,
        })
      : csf.entries;

    const page = pool.slice(offset, offset + limit).map((e, i) => ({
      index: offset + i,
      label: e.label,
      text: e.text.length > 400 ? e.text.slice(0, 400) + '…' : e.text,
      textLength: e.text.length,
      hasExtra: e.extra !== null,
    }));

    return jsonResult({
      path,
      total: pool.length,
      fileEntries: csf.entries.length,
      offset,
      limit,
      keyword: keyword ?? null,
      entries: page,
      hint: '改文本用 csf_apply / csf_set（传 label 定位）；整表导出用 csf_export_json。',
    });
  },

  /** 按标签取文本（支持一次取多条） */
  csf_get(args: Record<string, unknown>) {
    const path = requireExistingFile(resolvePath(requireString(args, 'path')));
    const csf = parseCsfFile(path);
    const single = optionalString(args, 'label');
    const many = args.labels;
    const labels: string[] = single
      ? [single]
      : Array.isArray(many)
        ? many.map((x) => String(x))
        : [];
    if (labels.length === 0) {
      return jsonResult({ path, found: 0, entries: [], hint: '传 label（单个）或 labels（数组）。' });
    }
    const entries = labels.map((label) => {
      const e = csf.entries.find((x) => x.label === label);
      return e
        ? { label, found: true, text: e.text, extra: e.extra ?? undefined }
        : { label, found: false };
    });
    return jsonResult({ path, found: entries.filter((x) => x.found).length, entries });
  },

  /** 覆写单条（不存在则新增），默认就地保存并自动备份 */
  csf_set(args: Record<string, unknown>) {
    const src = requireExistingFile(resolvePath(requireString(args, 'path')));
    const label = requireString(args, 'label');
    const text = String(args.text ?? '');
    const csf = parseCsfFile(src);
    const r = csfSet(csf, label, text);
    const target = optionalString(args, 'outPath')
      ? outputPath(args.outPath, basename(src))
      : src;
    const backup = target === src ? backupFile(src) : null;
    ensureParentFile(target);
    saveCsfFile(target, csf);
    return jsonResult({
      ok: true,
      path: target,
      wroteInPlace: target === src,
      backupPath: backup ?? undefined,
      action: r.created ? 'created' : 'replaced',
      label,
      previous: r.previous,
      text,
      entries: csf.entries.length,
      hint:
        r.created
          ? '新标签已追加到表尾。'
          : '已有标签已覆写。' + (backup ? `原文件备份: ${backup}` : ''),
    });
  },

  /** 批量覆写 / 新增 / 删除 */
  csf_apply(args: Record<string, unknown>) {
    const src = requireExistingFile(resolvePath(requireString(args, 'path')));
    const raw = args.changes;
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new Error('changes 必须是非空数组：[{ label, text }] 或 [{ label, delete: true }]');
    }
    const changes = raw.map((c) => {
      const o = c as Record<string, unknown>;
      return {
        label: String(o.label ?? ''),
        text: o.text === undefined ? undefined : String(o.text),
        delete: o.delete === true,
        renameFrom: o.renameFrom === undefined || o.renameFrom === null ? undefined : String(o.renameFrom),
      };
    });
    for (const c of changes) {
      if (!c.label) throw new Error('changes 里有条目缺少 label');
      if (!c.delete && c.text === undefined) throw new Error(`标签 ${c.label} 既没 text 也没 delete`);
    }
    const csf = parseCsfFile(src);
    // 先改名（原地换标签），再按新标签覆写文本
    let renamed = 0;
    for (const c of changes) {
      if (!c.renameFrom || c.delete || c.renameFrom === c.label) continue;
      if (csfHas(csf, c.label)) throw new Error(`标签「${c.label}」已存在，不能改名成它`);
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
    const target = optionalString(args, 'outPath') ? outputPath(args.outPath, basename(src)) : src;
    const backup = target === src ? backupFile(src) : null;
    ensureParentFile(target);
    saveCsfFile(target, csf);

    const summary = `新增 ${r.created} / 覆写 ${r.replaced} / 删除 ${r.deleted}` +
      (r.missing ? ` / 未找到 ${r.missing}` : '');
    return jsonResult({
      ok: true,
      path: target,
      wroteInPlace: target === src,
      backupPath: backup ?? undefined,
      created: r.created,
      replaced: r.replaced,
      deleted: r.deleted,
      missing: r.missing,
      entries: csf.entries.length,
      details: r.details,
      hint: summary + (backup ? `；原文件备份: ${backup}` : ''),
    });
  },

  /** 用另一张表覆盖（汉化 / MOD 补丁） */
  csf_merge(args: Record<string, unknown>) {
    const basePath = requireExistingFile(resolvePath(requireString(args, 'basePath')));
    const overlayPath = requireExistingFile(resolvePath(requireString(args, 'overlayPath')));
    const base = parseCsfFile(basePath);
    const overlay = parseCsfFile(overlayPath);
    const r = csfMerge(base, overlay, {
      skipIdentical: args.keepIdentical !== true,
    });
    const target = optionalString(args, 'outPath') ? outputPath(args.outPath, basename(basePath)) : basePath;
    const backup = target === basePath ? backupFile(basePath) : null;
    ensureParentFile(target);
    saveCsfFile(target, base);
    return jsonResult({
      ok: true,
      path: target,
      basePath,
      overlayPath,
      wroteInPlace: target === basePath,
      backupPath: backup ?? undefined,
      added: r.added,
      replaced: r.replaced,
      unchanged: r.unchanged,
      entries: base.entries.length,
      addedLabels: r.addedLabels.slice(0, 200),
      replacedLabels: r.replacedLabels.slice(0, 200),
      hint: `合并完成：新增 ${r.added} 条、覆盖 ${r.replaced} 条、相同跳过 ${r.unchanged} 条。`,
    });
  },

  /** 新建 CSF（空表或带初始条目） */
  csf_create(args: Record<string, unknown>) {
    const language = optionalInt(args, 'language', 0, { min: 0, max: 9 });
    const out = outputPath(args.outPath, 'new.csf');
    const csf = createEmptyCsf(language);
    const raw = args.entries;
    if (Array.isArray(raw)) {
      for (const item of raw) {
        const o = item as Record<string, unknown>;
        csfSet(csf, String(o.label ?? ''), String(o.text ?? ''));
      }
    }
    ensureParentFile(out);
    saveCsfFile(out, csf);
    return jsonResult({
      ok: true,
      path: out,
      language,
      languageName: csfLanguageName(language),
      entries: csf.entries.length,
      hint: '新建完成。用 csf_set / csf_apply 继续加条目，或 csf_export_json 导出成 JSON 翻译。',
    });
  },

  /** 导出 JSON（整表给翻译用） */
  csf_export_json(args: Record<string, unknown>) {
    const path = requireExistingFile(resolvePath(requireString(args, 'path')));
    const csf = parseCsfFile(path);
    const json = csfToJson(csf);
    const out = outputPath(args.outPath, basename(path).replace(/\.csf$/i, '') + '.json');
    ensureParentFile(out);
    writeFileSync(out, JSON.stringify(json, null, 2), 'utf8');
    return jsonResult({
      ok: true,
      path: out,
      count: json.count,
      languageName: json.languageName,
      hint: 'JSON 结构：{ language, entries: [{ label, text, extra? }] }。翻译后可用 csf_set / csf_apply 写回。',
    });
  },

  /** 从 JSON 生成 CSF（csf_export_json 的逆操作） */
  csf_import_json(args: Record<string, unknown>) {
    const jsonPath = requireExistingFile(resolvePath(requireString(args, 'jsonPath')));
    const out = outputPath(args.outPath, basename(jsonPath).replace(/\.json$/i, '') + '.csf');
    const raw = readFileSync(jsonPath, 'utf8');
    const obj = JSON.parse(raw) as Parameters<typeof csfFromJson>[0];
    const csf = csfFromJson(obj);
    ensureParentFile(out);
    saveCsfFile(out, csf);
    return jsonResult({ ok: true, path: out, entries: csf.entries.length, language: csf.language });
  },
};

/** 供 tools.ts 生成定义时复用的类型 */
export type CsfHandlers = typeof csfHandlers;
