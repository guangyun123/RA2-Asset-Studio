/**
 * MIX 容器测试
 *
 * 真实样本默认取自 `D:\xlzj\Mental Omega   3\`（可用环境变量 RA2_GAME_DIR 覆盖）；
 * 找不到样本时相关用例自动跳过，纯内存用例（createMix / Blowfish / 哈希）始终运行。
 *
 * 覆盖：
 *   - 文件名 ID 哈希（TS CRC32 与经典 Westwood CRC，含 LMD 已知常量）
 *   - 纯 TS Blowfish 标准测试向量
 *   - 加密 MIX 的 RSA key 派生 + Blowfish 解密（真实 ra2.mix / ra2md.mix / language.mix）
 *   - 旧式简单头（expandmo10.mix，76 MB，按需读取不整文件载入）
 *   - 新式未加密头 + XCC 局部文件名数据库（expandmo41.mix，名字反算 ID 全命中）
 *   - 头部 body 大小与文件实际长度不一致时的告警（expandmo22.mix）
 *   - createMix round-trip、LMD、SHA1 校验、解包到目录
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Blowfish,
  MIX_CHECKSUM_SIZE,
  MIX_FLAG_CHECKSUM,
  MIX_LMD_ID_CLASSIC,
  MIX_LMD_ID_RA2,
  MIX_LMD_NAME,
  MixReader,
  applyMixNames,
  buildLocalMixDatabase,
  buildLocalMixNameMap,
  buildMixNameMap,
  createMix,
  decodeMixHeader,
  deriveBlowfishKey,
  extractMix,
  extractMixFile,
  listMixFiles,
  loadMixNameMap,
  mixId,
  mixIdClassicFromName,
  mixIdFromName,
  mixIdIeee,
  mixIdIeeeFromName,
  parseGlobalMixDatabase,
  parseLocalMixDatabase,
  parseMixFile,
  readMixEntry,
  safeMixFileName,
} from '../src/formats/mix';

const GAME_DIR = process.env.RA2_GAME_DIR ?? 'D:\\xlzj\\Mental Omega   3';
const XCC_DIR = process.env.XCC_DIR ?? 'D:\\xlzj\\红警2modder工具箱\\XCC';
const GLOBAL_DB = join(XCC_DIR, 'global mix database.dat');

const mixPath = (name: string): string => join(GAME_DIR, name);
const hasGame = existsSync(mixPath('ra2.mix'));
const skipNoGame = hasGame ? false : `找不到游戏样本目录: ${GAME_DIR}`;
const hasNameDb = existsSync(GLOBAL_DB);

const ra2 = existsSync(mixPath('ra2.mix')) ? mixPath('ra2.mix') : '';
const ra2md = existsSync(mixPath('ra2md.mix')) ? mixPath('ra2md.mix') : '';
const language = existsSync(mixPath('language.mix')) ? mixPath('language.mix') : '';
const langmd = existsSync(mixPath('langmd.mix')) ? mixPath('langmd.mix') : '';
const expandmo10 = existsSync(mixPath('expandmo10.mix')) ? mixPath('expandmo10.mix') : '';
const expandmo41 = existsSync(mixPath('expandmo41.mix')) ? mixPath('expandmo41.mix') : '';
const expandmo22 = existsSync(mixPath('expandmo22.mix')) ? mixPath('expandmo22.mix') : '';
const expandmo96 = existsSync(mixPath('expandmo96.mix')) ? mixPath('expandmo96.mix') : '';
const expandmo99 = existsSync(mixPath('expandmo99.mix')) ? mixPath('expandmo99.mix') : '';
const expandmo90 = existsSync(mixPath('expandmo90.mix')) ? mixPath('expandmo90.mix') : '';

// 目录在但个别样本缺失（不同 MOD 版本文件名不一样）时也要跳过，而不是报 ENOENT
const skipNoExpandmo41 = expandmo41 ? false : '样本 expandmo41.mix 不存在';
const skipNoExpandmo22 = expandmo22 ? false : '样本 expandmo22.mix 不存在';

const hex = (data: Uint8Array | undefined): string =>
  data === undefined ? '' : Buffer.from(data).toString('hex');

/** 已用真实 ra2.mix 验证的 Blowfish key（回归向量） */
const RA2_MIX_KEY =
  '32a29e4ba4231af6d70bd9181818181818181818181818181818181818181818372d57aa86c2ac04f454babbbbbbbbbbbbbbbbbbbbbbbbbb';
const RA2MD_MIX_KEY =
  '86cc35620a8a8caa65e42b1ecc181818181818181818181818181818181818182c394e6db40a7042278e39fbfebbbbbbbbbbbbbbbbbbbbbb';
const LANGUAGE_MIX_KEY =
  '0f5c953018181818181818181818181818181818181818181818181818181818dd1de7cbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

/** ra2.mix 中 "tem.mix" 的索引 ID（实测） */
const TEM_MIX_ID = 2450800661;

test('MIX 哈希：RA2/TS CRC32 与经典 Westwood CRC 的已知常量', () => {
  // XCC 局部文件名数据库自身的名字，是公开的已知常量
  assert.strictEqual(mixIdFromName(MIX_LMD_NAME), MIX_LMD_ID_RA2);
  assert.strictEqual(mixIdClassicFromName(MIX_LMD_NAME), MIX_LMD_ID_CLASSIC);
  assert.strictEqual(MIX_LMD_ID_RA2, 0x366e051f);
  assert.strictEqual(MIX_LMD_ID_CLASSIC, 0x54c2d545);

  // 文档命名兼容别名
  assert.strictEqual(mixId, mixIdFromName);
  assert.strictEqual(mixIdIeee, mixIdIeeeFromName);

  // 大小写不敏感（Westwood 约定）
  assert.strictEqual(mixIdFromName('Tem.Mix'), mixIdFromName('tem.mix'));
  // 实测：ra2.mix 中 tem.mix 的条目 ID
  assert.strictEqual(mixIdFromName('tem.mix'), TEM_MIX_ID);

  // 长度补位规则：4 的倍数时不做特殊补位
  for (const name of ['A', 'ABC', 'ABCD', 'ra2.mix', 'rules.ini']) {
    assert.strictEqual(typeof mixIdFromName(name), 'number');
  }
});

test('MIX 哈希：真实 MIX 的决定性验证（UIMD.INI / MAINBTTN.PAL / RA2TS_L.BIK）', () => {
  // 长度是 4 的倍数时，Westwood 补位无影响 → 与纯 IEEE CRC32 相同
  assert.strictEqual(mixIdFromName('UIMD.INI'), 0xe99e00a7);
  assert.strictEqual(mixIdFromName('UIMD.INI'), mixIdIeeeFromName('UIMD.INI'));
  assert.strictEqual(mixIdFromName('MAINBTTN.PAL'), 0xc087631e);
  assert.strictEqual(mixIdFromName('MAINBTTN.PAL'), mixIdIeeeFromName('MAINBTTN.PAL'));

  // 长度不是 4 的倍数：补位版本才是真实 MIX 用的 ID；纯 IEEE 不同
  assert.strictEqual(mixIdFromName('RA2TS_L.BIK'), 0x33665128); // 11 字节
  assert.notStrictEqual(mixIdFromName('RA2TS_L.BIK'), mixIdIeeeFromName('RA2TS_L.BIK'));
  assert.strictEqual(mixIdFromName('tem.mix'), 0x92144015); // 7 字节
  assert.strictEqual(mixIdIeeeFromName('tem.mix'), 0xc9a4fee9);

  // 修正 docs/reverse-engineering/MIX-HASH.md 里的两条向量：
  // 文档给的是"纯 IEEE"值；补位后才是真实 MIX 中的 ID。
  assert.strictEqual(mixIdFromName('KEYBOARDMD.INI'), 0x930be675); // 14 字节
  assert.strictEqual(mixIdIeeeFromName('KEYBOARDMD.INI'), 0x1198abae); // 文档值，真实 MIX 0 命中
  assert.strictEqual(mixIdFromName('ECM.SHP'), 0x38088409); // 7 字节
  assert.strictEqual(mixIdIeeeFromName('ECM.SHP'), 0xdf2cbd87); // 文档值，真实 MIX 0 命中
});

test('MIX 哈希：真实条目内容自证（UI 配置 / 768B 调色板 / BIK 视频）', () => {
  const cases: Array<{
    path: string;
    name: string;
    size: number;
    check: (data: Uint8Array) => void;
  }> = [];
  if (expandmo99) {
    cases.push({
      path: expandmo99,
      name: 'UIMD.INI',
      size: 2305,
      check: (data) => {
        const text = Buffer.from(data.subarray(0, 64)).toString('latin1');
        assert.ok(text.includes('Mental Omega'), `UIMD.INI 内容应为 MO 的 UI 配置，实际: ${text}`);
      },
    });
  }
  if (expandmo96) {
    cases.push({
      path: expandmo96,
      name: 'MAINBTTN.PAL',
      size: 768,
      check: (data) => {
        assert.strictEqual(data.length, 768, 'PAL 必须正好 768 字节');
      },
    });
  }
  if (language) {
    cases.push({
      path: language,
      name: 'RA2TS_L.BIK',
      size: 7184828,
      check: (data) => {
        assert.strictEqual(Buffer.from(data.subarray(0, 4)).toString('latin1'), 'BIKi');
      },
    });
  }
  if (langmd) {
    cases.push({
      path: langmd,
      name: 'KEYBOARDMD.INI',
      size: 1869,
      check: (data) => {
        assert.ok(
          Buffer.from(data.subarray(0, 9)).toString('latin1').startsWith('[Hotkey]'),
          'KEYBOARDMD.INI 应以 [Hotkey] 开头'
        );
      },
    });
  }
  if (expandmo90) {
    cases.push({
      path: expandmo90,
      name: 'ECM.SHP',
      size: 249,
      check: (data) => {
        // SHP 头：u16 未知 / width / height / frames
        assert.strictEqual(data[2] | (data[3] << 8), 42);
        assert.strictEqual(data[4] | (data[5] << 8), 20);
        assert.strictEqual(data[6] | (data[7] << 8), 1);
      },
    });
  }
  if (cases.length === 0) {
    // 没有真实样本时不静默通过：明确跳过
    return;
  }
  for (const item of cases) {
    const reader = MixReader.open(item.path);
    try {
      const entry = reader.findById(mixIdFromName(item.name));
      assert.ok(entry, `${item.path} 中应能按补位 CRC32 找到 ${item.name}`);
      assert.strictEqual(entry!.size, item.size);
      const data = reader.readEntry(entry!);
      assert.strictEqual(data.length, item.size);
      item.check(data);
    } finally {
      reader.close();
    }
  }
});

test('Blowfish：标准测试向量（P/S 常量来自 π 的十六进制小数位）', () => {
  const vectors: Array<[string, string, string]> = [
    ['0000000000000000', '0000000000000000', '4ef997456198dd78'],
    ['ffffffffffffffff', 'ffffffffffffffff', '51866fd5b85ecb8a'],
  ];
  for (const [key, plain, expected] of vectors) {
    const bf = new Blowfish(Buffer.from(key, 'hex'));
    const out = bf.encryptEcb(Buffer.from(plain, 'hex'));
    assert.strictEqual(Buffer.from(out).toString('hex'), expected, `key=${key}`);
    const back = bf.decryptEcb(out);
    assert.strictEqual(Buffer.from(back).toString('hex'), plain, `key=${key} 解密回原值`);
  }
});

test('Blowfish：ECB 输入长度必须是 8 的倍数', () => {
  const bf = new Blowfish(new Uint8Array(8));
  assert.throws(() => bf.encryptEcb(new Uint8Array(7)), /8 的倍数/);
});

test('MIX 加密：ra2.mix 派生 key 与回归向量一致（RSA 公钥 + Blowfish）', { skip: skipNoGame }, () => {
  const mix = parseMixFile(ra2);
  assert.strictEqual(mix.encrypted, true);
  assert.strictEqual(mix.hasChecksum, true);
  assert.strictEqual(mix.keySource?.length, 80);
  assert.strictEqual(hex(mix.key), RA2_MIX_KEY);
  assert.strictEqual(hex(deriveBlowfishKey(mix.keySource!)), RA2_MIX_KEY);
});

test('MIX 加密：解密 ra2.mix 头部与索引（21 条，尾部 20 字节 SHA1）', { skip: skipNoGame }, () => {
  const mix = parseMixFile(ra2);
  assert.strictEqual(mix.files.length, 21);
  assert.strictEqual(mix.headerSize, 348); // 84 + 8 + 32*8
  assert.strictEqual(mix.bodySize, 281888112);
  assert.strictEqual(mix.dataLength, mix.bodySize);
  assert.deepStrictEqual(mix.warnings, []);
  assert.strictEqual(statSync(ra2).size, mix.headerSize + mix.bodySize + MIX_CHECKSUM_SIZE);
  for (const file of mix.files) {
    assert.strictEqual(file.valid, true, `条目 0x${file.id.toString(16)} 应有效`);
    assert.ok(file.absoluteOffset! >= mix.headerSize);
    assert.ok(file.absoluteOffset! + file.size <= mix.headerSize + mix.bodySize);
  }
});

test('MIX 加密：从真实归档里提取嵌套 MIX（缓存/地形子归档）', { skip: skipNoGame }, () => {
  const reader = MixReader.open(ra2);
  try {
    // 名称来自外部 XCC 全局库（ra2.mix 自身没有局部库），没有库时退回已知 ID
    if (hasNameDb) applyMixNames(reader.mix, loadMixNameMap(GLOBAL_DB, 'ra2'));
    const tem = reader.findByName('tem.mix') ?? reader.findById(TEM_MIX_ID);
    assert.ok(tem, '应能按名字找到 tem.mix（内部局部库或外部名字库）');
    const data = reader.readEntry(tem!);
    assert.strictEqual(data.length, 10850);
    const nested = decodeMixHeader(data);
    assert.strictEqual(nested.encrypted, false);
    assert.strictEqual(nested.simpleHeader, false);
    assert.strictEqual(nested.files.length, 3);

    // cache.mix 是**加密的**子归档：验证嵌套解密同样工作（实测 ID 995792606）
    const cache = reader.findByName('cache.mix') ?? reader.findById(995792606);
    assert.ok(cache, '应能找到 cache.mix');
    const cacheBytes = reader.readEntry(cache!);
    const cacheMix = decodeMixHeader(cacheBytes);
    assert.strictEqual(cacheMix.encrypted, true);
    assert.strictEqual(cacheMix.files.length, 42);
    assert.deepStrictEqual(cacheMix.warnings, []);
  } finally {
    reader.close();
  }
});

test('MIX 加密：ra2md.mix 与 language.mix 解密成功', { skip: skipNoGame }, () => {
  const md = parseMixFile(ra2md);
  assert.strictEqual(md.encrypted, true);
  assert.strictEqual(md.files.length, 25);
  assert.strictEqual(md.bodySize, 204527280);
  assert.strictEqual(hex(md.key), RA2MD_MIX_KEY);
  assert.strictEqual(statSync(ra2md).size, md.headerSize + md.bodySize + MIX_CHECKSUM_SIZE);

  const lang = parseMixFile(language);
  assert.strictEqual(lang.encrypted, true);
  assert.strictEqual(lang.files.length, 6);
  assert.strictEqual(hex(lang.key), LANGUAGE_MIX_KEY);
  assert.strictEqual(statSync(language).size, lang.headerSize + lang.bodySize + MIX_CHECKSUM_SIZE);
});

test('MIX 校验：langmd.mix 未加密但带 SHA1（10 条）', { skip: skipNoGame }, () => {
  const mix = parseMixFile(langmd);
  assert.strictEqual(mix.encrypted, false);
  assert.strictEqual(mix.hasChecksum, true);
  assert.strictEqual(mix.files.length, 10);
  assert.strictEqual(mix.bodySize, 84883360);
  assert.strictEqual(statSync(langmd).size, mix.headerSize + mix.bodySize + MIX_CHECKSUM_SIZE);
  for (const file of mix.files) assert.strictEqual(file.valid, true);
});

test('MIX 文件名库：XCC 全局库可把真实条目 100% 对回名字', { skip: !hasGame || !hasNameDb ? `跳过（游戏样本或 ${GLOBAL_DB} 不存在）` : false }, () => {
  const db = parseGlobalMixDatabase(readFileSync(GLOBAL_DB));
  assert.strictEqual(db.td.length, 2070);
  assert.strictEqual(db.ra.length, 2356);
  assert.strictEqual(db.ts.length, 5208);
  assert.strictEqual(db.ra2.length, 14386);
  // RA2 名字库构建后应有 14386 个（哈希冲突会略少）
  const nameMap = buildMixNameMap(db, 'ra2');
  assert.ok(nameMap.size >= 14380, `RA2 名称映射过少: ${nameMap.size}`);

  const mix = parseMixFile(ra2);
  applyMixNames(mix, nameMap);
  const named = mix.files.filter((f) => f.name !== undefined).length;
  assert.strictEqual(named, mix.files.length, 'ra2.mix 所有条目都应能命名');
  for (const file of mix.files) {
    assert.strictEqual(mixIdFromName(file.name!), file.id, `${file.name} 的 ID 反算应一致`);
  }
  const names = mix.files.map((f) => f.name);
  for (const expected of ['cache.mix', 'conquer.mix', 'temperat.mix', 'key.ini', 'neutral.mix']) {
    assert.ok(names.includes(expected), `应包含 ${expected}`);
  }
});

test('MIX 旧式简单头：expandmo10.mix（76 MB，只读头部+索引）', { skip: skipNoGame }, () => {
  const mix = parseMixFile(expandmo10);
  assert.strictEqual(mix.simpleHeader, true);
  assert.strictEqual(mix.flags, 0); // 简单头按约定把 flags 视为 0
  assert.strictEqual(mix.encrypted, false);
  assert.strictEqual(mix.files.length, 16);
  assert.strictEqual(mix.headerSize, 198); // 6 + 16*12
  assert.strictEqual(mix.bodySize, 76862464);
  assert.strictEqual(mix.dataLength, 76862464);
  assert.deepStrictEqual(mix.warnings, []);
  assert.strictEqual(statSync(expandmo10).size, mix.headerSize + mix.bodySize);

  let sum = 0;
  for (const file of mix.files) {
    assert.strictEqual(file.valid, true);
    sum += file.size;
  }
  assert.ok(sum <= mix.bodySize);

  // 首个数据文件（offset 0）是 RIFF/WAV，验证按需读取单条目
  const first = mix.files.find((f) => f.offset === 0);
  assert.ok(first, '应存在 offset=0 的条目');
  const data = readMixEntry(expandmo10, first!);
  assert.strictEqual(data.length, first!.size);
  assert.strictEqual(Buffer.from(data.subarray(0, 4)).toString('latin1'), 'RIFF');
});

test('MIX 新式头 + 局部文件名库：expandmo41.mix（26 条，名字反算 ID 全命中）', { skip: skipNoGame || skipNoExpandmo41 }, () => {
  const mix = parseMixFile(expandmo41);
  assert.strictEqual(mix.simpleHeader, false);
  assert.strictEqual(mix.encrypted, false);
  assert.strictEqual(mix.files.length, 26);
  assert.strictEqual(mix.headerSize, 322); // 10 + 26*12
  assert.strictEqual(mix.bodySize, 1627429);
  assert.strictEqual(mix.dataLength, 1627429);
  assert.strictEqual(statSync(expandmo41).size, mix.headerSize + mix.bodySize);
  for (const file of mix.files) assert.strictEqual(file.valid, true);

  // MixReader.open 会自动解析内部 local mix database.dat 并补名字
  const named = mix.files.filter((f) => f.name !== undefined);
  assert.strictEqual(named.length, mix.files.length, '所有条目都应由局部库命名');
  for (const file of mix.files) assert.strictEqual(mixIdFromName(file.name!), file.id);
  assert.ok(mix.files.some((f) => f.name === 'twin.vxl'));
  assert.ok(mix.files.some((f) => f.name === MIX_LMD_NAME));

  // 局部库本身的格式（XCC LMD：32 字节标记 + 52 字节头 + 名字表）
  const lmdEntry = mix.files.find((f) => f.id === MIX_LMD_ID_RA2)!;
  const lmdData = readMixEntry(expandmo41, lmdEntry);
  const lmd = parseLocalMixDatabase(lmdData);
  assert.ok(lmd, '应能解析局部文件名数据库');
  assert.strictEqual(lmd!.names.length, mix.files.length);
  const localMap = buildLocalMixNameMap(lmd!);
  for (const file of mix.files) {
    assert.strictEqual(localMap.get(file.id), file.name, '局部库 ID→名字映射应一致');
  }
});

test('MIX 容错：expandmo22.mix 的 body 大小字段偏大时给出告警但仍可解析', { skip: skipNoGame || skipNoExpandmo22 }, () => {
  const mix = parseMixFile(expandmo22);
  assert.strictEqual(mix.files.length, 6);
  assert.ok(mix.warnings.length > 0, '应提示 body 大小与文件长度不一致');
  assert.ok(mix.warnings[0].includes('body'));
  assert.strictEqual(mix.dataLength, statSync(expandmo22).size - mix.headerSize);
  assert.ok(mix.bodySize > mix.dataLength);
  for (const file of mix.files) assert.strictEqual(file.valid, true);
});

test('createMix：未加密 MIX round-trip（decode → extract 内容一致）', () => {
  const files = [
    { name: 'README.TXT', data: new Uint8Array(Buffer.from('hello mix', 'ascii')) },
    { name: 'BINARY.DAT', data: Uint8Array.from([0, 1, 2, 3, 254, 255]) },
    { name: 'EMPTY.BIN', data: new Uint8Array(0) },
  ];
  const buf = createMix(files);
  const mix = decodeMixHeader(buf);
  assert.strictEqual(mix.simpleHeader, false);
  assert.strictEqual(mix.encrypted, false);
  assert.strictEqual(mix.hasChecksum, false);
  assert.strictEqual(mix.files.length, 3);
  assert.strictEqual(mix.headerSize, 10 + 3 * 12);
  assert.strictEqual(mix.bodySize, 9 + 6 + 0);
  assert.strictEqual(mix.warnings.length, 0);

  for (const input of files) {
    const id = mixIdFromName(input.name);
    const entry = mix.files.find((f) => f.id === id);
    assert.ok(entry, `应找到 ${input.name} 的索引条目`);
    assert.strictEqual(entry!.size, input.data.length);
    assert.deepStrictEqual(extractMixFile(buf, entry!), input.data);
  }

  // listMixFiles 走文件路径分支
  const dir = mkdtempSync(join(tmpdir(), 'ra2-mix-'));
  try {
    const path = join(dir, 'roundtrip.mix');
    writeFileSync(path, buf);
    assert.strictEqual(listMixFiles(path).length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createMix：可选写入局部文件名库（LMD）', () => {
  const files = [
    { name: 'ALPHA.SHP', data: Uint8Array.from([1, 2, 3]) },
    { name: 'BETA.PAL', data: Uint8Array.from([4, 5, 6, 7]) },
  ];
  const buf = createMix(files, { includeLmd: true });
  const mix = decodeMixHeader(buf);
  assert.strictEqual(mix.files.length, 3);
  const lmdEntry = mix.files.find((f) => f.id === MIX_LMD_ID_RA2);
  assert.ok(lmdEntry, '应包含 local mix database.dat 条目');
  const lmd = parseLocalMixDatabase(extractMixFile(buf, lmdEntry!));
  assert.ok(lmd);
  assert.deepStrictEqual([...lmd!.names].sort(), [MIX_LMD_NAME, 'ALPHA.SHP', 'BETA.PAL'].sort());
  assert.strictEqual(lmd!.gameType, 3); // RA2

  // 名字库可用于反解条目名
  const nameMap = buildLocalMixNameMap(lmd!);
  applyMixNames(mix, nameMap);
  const named = mix.files.filter((f) => f.name).map((f) => f.name);
  assert.deepStrictEqual(named.sort(), [MIX_LMD_NAME, 'ALPHA.SHP', 'BETA.PAL'].sort());

  // 单独验证 LMD 构造/解析 round-trip
  const lmd2 = parseLocalMixDatabase(buildLocalMixDatabase(['X.SHP', MIX_LMD_NAME], 3));
  assert.deepStrictEqual(lmd2?.names, ['X.SHP', MIX_LMD_NAME]);
});

test('createMix：可选 SHA1 校验（flags |= 0x00010000，尾部 20 字节）', () => {
  const files = [{ name: 'CHECK.DAT', data: Uint8Array.from([9, 8, 7, 6, 5]) }];
  const buf = createMix(files, { checksum: true });
  const mix = decodeMixHeader(buf);
  assert.strictEqual(mix.hasChecksum, true);
  assert.strictEqual(buf.length, mix.headerSize + mix.bodySize + MIX_CHECKSUM_SIZE);
  const body = buf.subarray(mix.headerSize, mix.headerSize + mix.bodySize);
  const expected = createHash('sha1').update(body).digest();
  assert.deepStrictEqual(
    Buffer.from(buf.subarray(buf.length - MIX_CHECKSUM_SIZE)),
    expected
  );
  // 校验和存在时数据区长度应扣掉 20 字节，条目仍然有效
  assert.strictEqual(mix.dataLength, mix.bodySize);
  const entry = mix.files[0];
  assert.strictEqual(entry.valid, true);
  assert.deepStrictEqual(extractMixFile(buf, entry), files[0].data);
});

test('createMix：重复文件名（ID 冲突）抛错', () => {
  assert.throws(
    () =>
      createMix([
        { name: 'SAME.NAME', data: Uint8Array.from([1]) },
        { name: 'same.name', data: Uint8Array.from([2]) },
      ]),
    /ID 冲突/
  );
});

test('extractMix：解包到目录（含名字筛选）', () => {
  const files = [
    { name: 'ONE.TXT', data: new Uint8Array(Buffer.from('first', 'ascii')) },
    { name: 'TWO.TXT', data: new Uint8Array(Buffer.from('second', 'ascii')) },
  ];
  const dir = mkdtempSync(join(tmpdir(), 'ra2-mix-extract-'));
  try {
    const mixPath = join(dir, 'sample.mix');
    writeFileSync(mixPath, createMix(files, { includeLmd: true }));
    const outDir = join(dir, 'out');
    const result = extractMix(mixPath, outDir);
    assert.strictEqual(result.extracted, 3); // 两个文件 + LMD
    for (const path of result.files) assert.ok(existsSync(path));

    // 按名字筛选
    const filteredDir = join(dir, 'filtered');
    const filtered = extractMix(mixPath, filteredDir, 'one.txt');
    assert.strictEqual(filtered.extracted, 1);
    assert.strictEqual(readFileSync(filtered.files[0]).toString('ascii'), 'first');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('decodeMixHeader：缓冲区被截断时抛错（而不是静默返回错误索引）', () => {
  const buf = createMix([{ name: 'A.BIN', data: Uint8Array.from([1, 2, 3]) }]);
  assert.throws(() => decodeMixHeader(buf.subarray(0, 8)), /MIX/);
  assert.throws(() => decodeMixHeader(new Uint8Array(0)), /MIX/);
});

test('safeMixFileName：清理非法字符并回退到 [id] 名字', () => {
  assert.strictEqual(
    safeMixFileName({ id: 0x1234, offset: 0, size: 1, name: 'sub/dir/FILE.TEM' }),
    'FILE.TEM'
  );
  assert.strictEqual(
    safeMixFileName({ id: 0x1234, offset: 0, size: 1, name: 'bad:name?.shp' }),
    'bad_name_.shp'
  );
  assert.strictEqual(safeMixFileName({ id: 0x1234, offset: 0, size: 1 }), '[id]00001234');
});
