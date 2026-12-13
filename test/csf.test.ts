/**
 * CSF 字符串表测试
 *
 * 格式（逐字节实测 14 个真实样本确认）：
 *   24B 头部 + (label 块 + value 块) × N
 *   - 头部：signature " FSC" / version / labelCount / stringCount / unused / language
 *   - label 块：" LBL" + numValues + nameLen + ASCII 名字（不含 null）
 *   - value 块：" RTS"（或 "WRTS"）+ charCount + charCount 个 u16
 *     **每个 u16 按位取反**，UTF-16LE
 *   - WRTS 额外带 extraLen + ASCII 附加串
 *
 * 合成样本用来保证开源包（没有游戏文件）也能跑完核心断言；
 * 真实样本用 CANDIDATES 探测，找不到就自动 skip。
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  CSF_HEADER_SIZE,
  CSF_LABEL_MAX_LENGTH,
  CSF_LABEL_SIGNATURE,
  CSF_LANGUAGES,
  CSF_SIGNATURE,
  CSF_VALUE_SIGNATURE,
  CSF_EXTRA_VALUE_SIGNATURE,
  CSF_VERSION_RA2,
  csfApplyBatch,
  csfDelete,
  csfDiff,
  csfFromJson,
  csfGet,
  csfGroupOf,
  csfGroups,
  csfJoinLabel,
  csfSplitLabel,
  csfHas,
  csfIndexOf,
  csfLabels,
  csfLanguageName,
  csfMerge,
  csfRename,
  csfSearch,
  csfSet,
  csfStats,
  csfToJson,
  createEmptyCsf,
  decodeCsf,
  encodeCsf,
  isValidCsfLabel,
  parseCsfFile,
  saveCsfFile,
} from '../src/formats/csf';

// 编译产物位于 dist/test/，仓库根目录是上两级
const ROOT = join(__dirname, '..', '..');

/**
 * 真实样本来源：优先 `test/fixtures/`，其次环境变量 `RA2_GAME_DIR`（游戏根目录）。
 * 都没有就自动 skip —— 开源包不带游戏原版文件。
 */
/**
 * 真实样本只从 `test/fixtures/` 或环境变量取 —— 仓库里不放任何游戏 / MOD 的样本。
 * `RA2_GAME_DIR` 指向游戏目录（会自动取其中的 `ra2md.csf`）；`RA2_CN_CSF` 直接给中文样本路径。
 * 都没有就自动 skip，纯内存用例（编解码 / 分组 / 改名）始终运行。
 */
const GAME_DIR = process.env.RA2_GAME_DIR || '';
const CN_FILE = process.env.RA2_CN_CSF || '';

/** 真实样本候选路径 */
const SAMPLE_CANDIDATES: string[] = [
  join(ROOT, 'test', 'fixtures', 'ra2md-sample.csf'),
  ...(GAME_DIR ? [join(GAME_DIR, 'ra2md.csf')] : []),
];
const SAMPLE_PATH = SAMPLE_CANDIDATES.find((p) => existsSync(p));

const CN_CANDIDATES: string[] = [
  join(ROOT, 'test', 'fixtures', 'cn-sample.csf'),
  ...(CN_FILE ? [CN_FILE] : []),
];
const CN_PATH = CN_CANDIDATES.find((p) => existsSync(p));

const skipNoSample = SAMPLE_PATH ? false : '找不到 ra2md.csf 样本';
const skipNoCn = CN_PATH ? false : '找不到中文 CSF 样本';

// ─────────────────────────────────────────────────────────────────────────────
// 合成表：不依赖任何游戏文件，开源包也能跑
// ─────────────────────────────────────────────────────────────────────────────

test('CSF：空表编码出来正好是 24 字节头部', () => {
  const csf = createEmptyCsf(0);
  assert.strictEqual(csf.version, CSF_VERSION_RA2);
  assert.deepStrictEqual(csf.entries, []);

  const buf = encodeCsf(csf);
  assert.strictEqual(buf.length, CSF_HEADER_SIZE);
  assert.strictEqual(buf.length, 24);
  // " FSC" + version 3 + 0 个 label + 0 个 value + unused + language
  assert.deepStrictEqual(
    Array.from(buf),
    [0x20, 0x46, 0x53, 0x43, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
  );

  const back = decodeCsf(buf);
  assert.strictEqual(back.entries.length, 0);
  assert.strictEqual(back.version, 3);
  assert.strictEqual(back.language, 0);
});

test('CSF：单条表的字节布局（含 ~c 编码）逐字节核对', () => {
  const csf = createEmptyCsf(0);
  csfSet(csf, 'TST', 'AB');
  const buf = encodeCsf(csf);

  // 24 头 + LBL(4)+numValues(4)+nameLen(4)+"TST"(3) + RTS(4)+charCount(4)+4 字节文本
  assert.strictEqual(buf.length, 24 + 4 + 4 + 4 + 3 + 4 + 4 + 4);
  assert.strictEqual(buf.length, 51);

  const expected = [
    // 头部
    ...' FSC'.split('').map((c) => c.charCodeAt(0)),
    0x03, 0, 0, 0, // version
    0x01, 0, 0, 0, // labelCount
    0x01, 0, 0, 0, // stringCount
    0x00, 0, 0, 0, // unused
    0x00, 0, 0, 0, // language
    // label 块
    ...' LBL'.split('').map((c) => c.charCodeAt(0)),
    0x01, 0, 0, 0, // numValues
    0x03, 0, 0, 0, // nameLen = 3（不含 null）
    ...'TST'.split('').map((c) => c.charCodeAt(0)),
    // value 块
    ...' RTS'.split('').map((c) => c.charCodeAt(0)),
    0x02, 0, 0, 0, // charCount = 2
    0xbe, 0xff, // ~0x0041 ('A') = 0xffbe
    0xbd, 0xff, // ~0x0042 ('B') = 0xffbd
  ];
  assert.deepStrictEqual(Array.from(buf), expected);

  // 常量与文件里读到的标记一致
  assert.strictEqual(CSF_SIGNATURE, 0x43534620);
  assert.strictEqual(CSF_LABEL_SIGNATURE, 0x4c424c20);
  assert.strictEqual(CSF_VALUE_SIGNATURE, 0x53545220);
  assert.strictEqual(CSF_EXTRA_VALUE_SIGNATURE, 0x53545257);
});

test('CSF：合成表 round-trip 与文本还原', () => {
  // 全部用自造文本，不引用任何游戏 / MOD 的实际内容
  const csf = createEmptyCsf(9);
  csfSet(csf, 'GROUP:UNIT', '示例单位甲');
  csfSet(csf, 'GUI:OK', '示例按钮');
  csfSet(csf, 'MSG:SAMPLE', 'Sample %d');
  csfSet(csf, 'TXT:EMPTY', '');

  const buf = encodeCsf(csf);
  const back = decodeCsf(buf);
  assert.strictEqual(back.language, 9);
  assert.strictEqual(back.entries.length, 4);
  assert.strictEqual(csfGet(back, 'GROUP:UNIT'), '示例单位甲');
  assert.strictEqual(csfGet(back, 'GUI:OK'), '示例按钮');
  assert.strictEqual(csfGet(back, 'MSG:SAMPLE'), 'Sample %d');
  assert.strictEqual(csfGet(back, 'TXT:EMPTY'), '');

  // 再编一次字节完全一致（幂等）
  assert.strictEqual(Buffer.compare(Buffer.from(encodeCsf(back)), Buffer.from(buf)), 0);
});

test('CSF：csfSet 有则覆写、无则追加', () => {
  const csf = createEmptyCsf();
  const r1 = csfSet(csf, 'GUI:OK', '好');
  assert.strictEqual(r1.created, true);
  assert.strictEqual(r1.previous, undefined);
  assert.strictEqual(r1.index, 0);

  const r2 = csfSet(csf, 'GUI:OK', '确定');
  assert.strictEqual(r2.created, false);
  assert.strictEqual(r2.previous, '好');
  assert.strictEqual(csfGet(csf, 'GUI:OK'), '确定');
  assert.strictEqual(csf.entries.length, 1);
  assert.strictEqual(csfHas(csf, 'GUI:OK'), true);
  assert.strictEqual(csfHas(csf, 'GUI:CANCEL'), false);
  assert.strictEqual(csfGet(csf, 'GUI:CANCEL'), undefined);
  assert.strictEqual(csfIndexOf(csf, 'GUI:CANCEL'), -1);
});

test('CSF：STRW（带附加串）能写出并读回', () => {
  const csf = createEmptyCsf();
  csfSet(csf, 'MSG:HELLO', 'Hello %s', { extra: '@0=Player' });
  const back = decodeCsf(encodeCsf(csf));
  assert.strictEqual(back.entries.length, 1);
  assert.strictEqual(back.entries[0].extra, '@0=Player');
  assert.strictEqual(back.entries[0].text, 'Hello %s');
  assert.strictEqual(csfStats(back).wideEntries, 1);
});

test('CSF：nullTerminated 风格会被保留并参与字节布局', () => {
  const plain = createEmptyCsf();
  csfSet(plain, 'A', 'x');
  const plainBytes = encodeCsf(plain);

  const nulled = createEmptyCsf();
  csfSet(nulled, 'A', 'x', { nullTerminated: true });
  const nulledBytes = encodeCsf(nulled);

  assert.strictEqual(nulledBytes.length, plainBytes.length + 2);
  const back = decodeCsf(nulledBytes);
  assert.strictEqual(back.entries[0].text, 'x');
  assert.strictEqual(back.entries[0].nullTerminated, true);
  // 再写一次仍是带 null 的写法
  assert.strictEqual(encodeCsf(back).length, nulledBytes.length);

  // 不带 null 写出的表读回来标志是 false
  assert.strictEqual(decodeCsf(plainBytes).entries[0].nullTerminated, false);
});

test('CSF：批量写入与删除统计正确', () => {
  const csf = createEmptyCsf();
  csfSet(csf, 'A', '1');
  csfSet(csf, 'B', '2');
  const r = csfApplyBatch(csf, [
    { label: 'A', text: '11' },
    { label: 'C', text: '3' },
    { label: 'B', delete: true },
    { label: 'ZZZ', delete: true },
  ]);
  assert.strictEqual(r.created, 1);
  assert.strictEqual(r.replaced, 1);
  assert.strictEqual(r.deleted, 1);
  assert.strictEqual(r.missing, 1);
  assert.deepStrictEqual(csfLabels(csf), ['A', 'C']);
  assert.strictEqual(csfGet(csf, 'A'), '11');
});

test('CSF：删除 / 改名 / 搜索', () => {
  const csf = createEmptyCsf();
  csfSet(csf, 'GROUP:ITEM_A', '示例文本甲');
  csfSet(csf, 'GROUP:ITEM_B', '示例文本乙');
  csfSet(csf, 'MSG:GREETING', 'Hello');

  assert.strictEqual(csfDelete(csf, 'GROUP:ITEM_B'), true);
  assert.strictEqual(csfDelete(csf, 'GROUP:ITEM_B'), false);
  assert.strictEqual(csf.entries.length, 2);

  assert.strictEqual(csfRename(csf, 'GROUP:ITEM_A', 'GROUP:ITEM_C'), true);
  assert.strictEqual(csfGet(csf, 'GROUP:ITEM_C'), '示例文本甲');
  assert.throws(() => csfRename(csf, 'GROUP:ITEM_C', 'MSG:GREETING'), /已存在/);

  // 文本命中
  assert.strictEqual(csfSearch(csf, '示例文本甲').length, 1);
  assert.strictEqual(csfSearch(csf, '示例文本甲', { inText: false }).length, 0, '关掉文本搜索就不该命中');
  // 标签命中
  assert.strictEqual(csfSearch(csf, 'greeting').length, 1);
  assert.strictEqual(csfSearch(csf, 'greeting', { inLabel: false }).length, 0, '关掉标签搜索就不该命中');
  // 文本（大小写不敏感）
  assert.strictEqual(csfSearch(csf, 'hello').length, 1);
  assert.strictEqual(csfSearch(csf, 'hello', { inText: false }).length, 0);
  assert.strictEqual(csfSearch(csf, 'zzz').length, 0);
});

test('CSF：合并 / 对比 / 统计', () => {
  const base = createEmptyCsf();
  csfSet(base, 'A', '1');
  csfSet(base, 'B', '2');
  const overlay = createEmptyCsf();
  csfSet(overlay, 'B', '22');
  csfSet(overlay, 'C', '3');
  csfSet(overlay, 'A', '1'); // 一致，应算 unchanged

  const m = csfMerge(base, overlay);
  assert.strictEqual(m.added, 1);
  assert.strictEqual(m.replaced, 1);
  assert.strictEqual(m.unchanged, 1);
  assert.deepStrictEqual(m.addedLabels, ['C']);
  assert.deepStrictEqual(m.replacedLabels, ['B']);
  assert.strictEqual(csfGet(base, 'B'), '22');

  const d = csfDiff(base, overlay);
  // base 合并后：A=1, B=22, C=3；overlay：B=22, C=3, A=1 → 两边完全一致
  assert.deepStrictEqual(d.onlyInA, []);
  assert.deepStrictEqual(d.onlyInB, []);
  assert.strictEqual(d.changed.length, 0);
  assert.strictEqual(d.same, 3);

  // 单独造两份有差异的表来验证 only/changed
  const left = createEmptyCsf();
  csfSet(left, 'A', '1');
  csfSet(left, 'B', '2');
  csfSet(left, 'D', '4');
  const right = createEmptyCsf();
  csfSet(right, 'A', '1');
  csfSet(right, 'B', '22');
  csfSet(right, 'C', '3');
  const d2 = csfDiff(left, right);
  assert.deepStrictEqual(d2.onlyInA, ['D']);
  assert.deepStrictEqual(d2.onlyInB, ['C']);
  assert.strictEqual(d2.changed.length, 1);
  assert.deepStrictEqual(d2.changed[0], { label: 'B', a: '2', b: '22' });
  assert.strictEqual(d2.same, 1);

  const s = csfStats(base);
  assert.strictEqual(s.entryCount, 3);
  assert.strictEqual(s.labelCount, 3);
  assert.strictEqual(s.emptyText, 0);
  assert.deepStrictEqual(s.duplicateLabels, []);
});

test('CSF：JSON 往返', () => {
  const csf = createEmptyCsf(9);
  csfSet(csf, 'A', '中文');
  csfSet(csf, 'B', 'two', { extra: '@0=X' });
  const json = csfToJson(csf);
  assert.strictEqual(json.count, 2);
  assert.strictEqual(json.language, 9);
  assert.strictEqual(json.languageName, '中文');
  assert.deepStrictEqual(json.entries[1], { label: 'B', text: 'two', extra: '@0=X' });

  const back = csfFromJson(json);
  assert.strictEqual(back.language, 9);
  assert.strictEqual(csfGet(back, 'A'), '中文');
  assert.strictEqual(back.entries[1].extra, '@0=X');
  assert.throws(() => csfFromJson({} as never), /entries/);
});

test('CSF：标签名校验与序列化报错', () => {
  assert.strictEqual(isValidCsfLabel('GROUP:ITEM_B'), true);
  assert.strictEqual(isValidCsfLabel('a'), true);
  assert.strictEqual(isValidCsfLabel(''), false);
  assert.strictEqual(isValidCsfLabel('中文标签'), false);
  assert.strictEqual(isValidCsfLabel('x'.repeat(CSF_LABEL_MAX_LENGTH)), true);
  assert.strictEqual(isValidCsfLabel('x'.repeat(CSF_LABEL_MAX_LENGTH + 1)), false);
  assert.throws(() => csfSet(createEmptyCsf(), 'A\tB', 'x'), /标签名不合法/);
  assert.throws(() => encodeCsf({ version: 3, language: 0, unused: 0, entries: 'x' as never }), /entries/);
});

test('CSF：语言表', () => {
  assert.strictEqual(CSF_LANGUAGES.length, 10);
  assert.strictEqual(csfLanguageName(0), 'US 英语');
  assert.strictEqual(csfLanguageName(9), '中文');
  assert.match(csfLanguageName(42), /未知/);
});

test('CSF：标签分类型（冒号优先，其次下划线）', () => {
  assert.strictEqual(csfGroupOf('GROUP:ITEM_B'), 'GROUP');
  assert.strictEqual(csfGroupOf('MSG:SAMPLE'), 'MSG');
  assert.strictEqual(csfGroupOf('STT:Player'), 'STT');
  assert.strictEqual(csfGroupOf('TXT_TEST_UINAME'), 'TXT');
  assert.strictEqual(csfGroupOf('ABC:0'), 'ABC');
  assert.strictEqual(csfGroupOf('plainlabel'), '其他');
  assert.strictEqual(csfGroupOf(''), '其他');
  assert.strictEqual(csfGroupOf(':bad'), '其他');

  const csf = createEmptyCsf();
  csfSet(csf, 'NAME:A', '1');
  csfSet(csf, 'NAME:B', '2');
  csfSet(csf, 'MSG:C', '3');
  csfSet(csf, 'TXT_D_E', '4');
  const g = csfGroups(csf);
  assert.strictEqual(g.length, 3);
  assert.deepStrictEqual(g[0], { name: 'NAME', count: 2 });
  assert.deepStrictEqual(g.map((x) => x.name).sort(), ['MSG', 'NAME', 'TXT']);
  assert.strictEqual(g.reduce((a, b) => a + b.count, 0), csf.entries.length);
});

test('CSF：标签拆成「类型 + 名称」（界面保护前缀用）', () => {
  assert.deepStrictEqual(csfSplitLabel('ABC:item1'), { group: 'ABC', name: 'item1' });
  assert.deepStrictEqual(csfSplitLabel('GROUP:ITEM_B'), { group: 'GROUP', name: 'ITEM_B' });
  assert.deepStrictEqual(csfSplitLabel('MYLABEL'), { group: '', name: 'MYLABEL' });
  assert.deepStrictEqual(csfSplitLabel(':bad'), { group: '', name: ':bad' });
  assert.deepStrictEqual(csfSplitLabel(''), { group: '', name: '' });

  // 拆了再拼必须还原
  for (const l of ['ABC:item1', 'GROUP:ITEM_B', 'MYLABEL', 'TXT_A_B', 'a:b:c']) {
    const s = csfSplitLabel(l);
    assert.strictEqual(csfJoinLabel(s.group, s.name), l, `往返失败: ${l}`);
  }
  // 拼接的容错
  assert.strictEqual(csfJoinLabel('ABC:', 'item1'), 'ABC:item1');
  assert.strictEqual(csfJoinLabel(' ABC ', ' item1 '), 'ABC:item1');
  assert.strictEqual(csfJoinLabel('', 'plain'), 'plain');
  assert.strictEqual(csfJoinLabel('', ''), '');
});

test('CSF：真实样本的类型分组数量与合计', { skip: skipNoSample }, () => {
  const csf = parseCsfFile(SAMPLE_PATH!);
  const g = csfGroups(csf);
  assert.ok(g.length > 8, `类型数应多于 8，实际 ${g.length}`);
  // 具体分布随样本而定，这里只验证结构性质
  const name = g[0];
  assert.ok(name && name.count > 100, `最大分组应有上百条，实际 ${name ? name.count : 0}`);
  const msg = g.find((x) => x.name === 'MSG');
  assert.ok(msg && msg.count >= 50, `MSG 类型应至少 50 条，实际 ${msg ? msg.count : 0}`);
  assert.strictEqual(g.reduce((a, b) => a + b.count, 0), csf.entries.length, '分组计数合计应等于总条目数');
  // 数量降序
  for (let i = 1; i < g.length; i++) assert.ok(g[i - 1].count >= g[i].count, '分组应按数量降序');
});

// ─────────────────────────────────────────────────────────────────────────────
// 真实样本
// ─────────────────────────────────────────────────────────────────────────────

test('CSF：真实样本 ra2md.csf 能完整解析到文件末尾', { skip: skipNoSample }, () => {
  const raw = readFileSync(SAMPLE_PATH!);
  const csf = decodeCsf(raw);
  assert.ok(csf.entries.length > 1000, `条目数应上千，实际 ${csf.entries.length}`);
  assert.strictEqual(csf.version, 3);

  // decodeCsf 内部已校验「解析结束偏移 == 文件长度」，能走到这里就说明完全吻合
  const stats = csfStats(csf);
  assert.ok(stats.wideEntries > 0, '真实样本应含 STRW 条目（额外附加串）');
  assert.strictEqual(stats.entryCount, csf.entries.length);
});

test('CSF：真实样本 round-trip 字节完全一致', { skip: skipNoSample }, () => {
  const raw = readFileSync(SAMPLE_PATH!);
  const csf = decodeCsf(raw);
  const encoded = encodeCsf(csf);
  assert.strictEqual(encoded.length, raw.length);
  assert.strictEqual(Buffer.compare(Buffer.from(encoded), Buffer.from(raw)), 0);
});

test('CSF：真实样本的文本解码正确（不依赖具体内容）', { skip: skipNoSample }, () => {
  const csf = parseCsfFile(SAMPLE_PATH!);
  // 不断言任何具体文本 —— 样本来自游戏 / MOD，内容不该进仓库。
  // 只验证「解码是可读文本」这一特征：
  // 1) 漏了 ~c 取反时，ASCII 会变成 U+FFxx（如 'A' 0x41 → 0xFFBE），整条会退化成怪字符
  // 2) 正常解码下绝大多数条目应有非空文本
  const nonEmpty = csf.entries.filter((e) => e.text.length > 0).length;
  const ratio = nonEmpty / csf.entries.length;
  assert.ok(ratio > 0.9, `非空文本只占 ${(ratio * 100).toFixed(1)}%，解码可能不对`);
  assert.ok(
    csf.entries.slice(0, 300).every((e) => /^[\x20-\x7e]+$/.test(e.label)),
    '标签应全为 ASCII 可见字符'
  );
  // 3) 未取反的特征：ASCII（0x20~0x7E）取反后会落在 U+FF81~U+FFDF。
  //    注意不能把范围放宽到 U+FF00 起 —— 中文全角标点（！，（）等）本来就在那一区，会误判。
  const garbled = csf.entries.filter(
    (e) => e.text.length > 0 && /^[\uFF81-\uFFDF]+$/.test(e.text)
  ).length;
  assert.strictEqual(garbled, 0, `有 ${garbled} 条疑似未取反（全是 U+FF81~U+FFDF）`);
});

test('CSF：中文样本确实是 UTF-16（~c）而不是 GBK', { skip: skipNoCn }, () => {
  const csf = parseCsfFile(CN_PATH!);
  const stats = csfStats(csf);
  assert.ok(stats.entryCount > 0, '样本应有条目');
  // 若按 GBK 误解码，中文不会落进「中日韩」判断区间，这里会为 0
  assert.ok(stats.cjkEntries > 0, '中文样本里应能识别出中日韩字符');
  // 结构层面仍然字节级可还原
  assert.strictEqual(
    Buffer.compare(Buffer.from(encodeCsf(csf)), Buffer.from(readFileSync(CN_PATH!))),
    0
  );
});

test('CSF：真实样本改一条后写回，能再读出来（覆写已实测）', { skip: skipNoSample }, () => {
  const raw = readFileSync(SAMPLE_PATH!);
  const csf = decodeCsf(raw);
  // 用样本里的第一条做靶子（不硬编码任何标签名与文本）
  const target = csf.entries[0].label;
  const original = csfGet(csf, target);
  const r = csfSet(csf, target, '测试覆写');
  assert.strictEqual(r.created, false);
  assert.strictEqual(r.previous, original);

  const bytes = encodeCsf(csf);
  // 只改了一条文本：长度变化 = 新文本与旧文本的字符数差 × 2
  const delta = ('测试覆写'.length - (original ?? '').length) * 2;
  assert.strictEqual(bytes.length, raw.length + delta);

  const back = decodeCsf(bytes);
  assert.strictEqual(csfGet(back, target), '测试覆写');
  assert.strictEqual(back.entries.length, csf.entries.length);
});

test('CSF：真实样本新增一条（追加）后仍能完整解析', { skip: skipNoSample }, () => {
  const csf = parseCsfFile(SAMPLE_PATH!);
  const before = csf.entries.length;
  const r = csfSet(csf, 'ZZZ:MY_NEW_LABEL', '新增的中文文本');
  assert.strictEqual(r.created, true);
  assert.strictEqual(csf.entries.length, before + 1);

  const back = decodeCsf(encodeCsf(csf));
  assert.strictEqual(back.entries.length, before + 1);
  assert.strictEqual(csfGet(back, 'ZZZ:MY_NEW_LABEL'), '新增的中文文本');
  // 原有条目一条不少（只比数量，不引用任何原有文本）
  assert.strictEqual(back.entries.filter((e) => e.label !== 'ZZZ:MY_NEW_LABEL').length, before);
});

test('CSF：损坏文件给出明确报错', () => {
  // 签名不对
  const bad = new Uint8Array(24);
  bad.set([0x41, 0x42, 0x43, 0x44], 0);
  assert.throws(() => decodeCsf(bad), /不是 CSF 文件/);

  // 太短
  assert.throws(() => decodeCsf(new Uint8Array(20)), /越界/);
  assert.throws(() => decodeCsf(new Uint8Array(0)), /越界/);

  // 头部正常但 label 块标记坏了
  const csf = createEmptyCsf();
  csfSet(csf, 'A', '1');
  const good = encodeCsf(csf);
  const broken = Uint8Array.from(good);
  broken[24] = 0x58; // " LBL" → "XBL"
  assert.throws(() => decodeCsf(broken), /LBL/);

  // 被截断
  const truncated = good.subarray(0, good.length - 2);
  assert.throws(() => decodeCsf(truncated), /越界|结束|不符/);

  // 尾部多出字节
  const extra = new Uint8Array(good.length + 1);
  extra.set(good, 0);
  assert.throws(() => decodeCsf(extra), /多出/);
});

test('CSF：文件读写（parseCsfFile / saveCsfFile）', () => {
  const dir = join(ROOT, 'test', 'output');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'csf-roundtrip.csf');
  const csf = createEmptyCsf(9);
  csfSet(csf, 'GUI:OK', '确定');
  csfSet(csf, 'GUI:CANCEL', '取消');
  saveCsfFile(path, csf);
  assert.ok(existsSync(path));
  const back = parseCsfFile(path);
  assert.strictEqual(back.entries.length, 2);
  assert.strictEqual(csfGet(back, 'GUI:OK'), '确定');
  assert.strictEqual(csfGet(back, 'GUI:CANCEL'), '取消');

  // 覆写同一条再存盘
  csfSet(back, 'GUI:OK', '好的');
  saveCsfFile(path, back);
  assert.strictEqual(csfGet(parseCsfFile(path), 'GUI:OK'), '好的');
});

test('CSF：大表性能（构建 2000 条并往返）', () => {
  const csf = createEmptyCsf();
  for (let i = 0; i < 2000; i++) csfSet(csf, `BULK:${i}`, `第 ${i} 条`);
  const t0 = Date.now();
  const bytes = encodeCsf(csf);
  const back = decodeCsf(bytes);
  const ms = Date.now() - t0;
  assert.strictEqual(back.entries.length, 2000);
  assert.strictEqual(csfGet(back, 'BULK:1999'), '第 1999 条');
  assert.ok(ms < 2000, `2000 条往返应远快于 2 秒，实际 ${ms}ms`);
});
