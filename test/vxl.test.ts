import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync, existsSync, mkdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeVxl, encodeVxl, voxelCount } from '../src/formats/vxl';
import { decodeHva, encodeHva, identityMatrix } from '../src/formats/hva';

const FIX = join(__dirname, '..', '..', 'test', 'fixtures');
// 样本随仓库提供（test/fixtures/）；需要额外大样本时设环境变量 RA2_SAMPLES
const SAMPLES: Record<string, string> = {};

function ensureFixture(name: string): string | null {
  mkdirSync(FIX, { recursive: true });
  const dst = join(FIX, name);
  if (existsSync(dst)) return dst;
  const src = SAMPLES[name];
  if (src && existsSync(src)) {
    copyFileSync(src, dst);
    return dst;
  }
  return null;
}

/** 大样本是否可用（不可用时相关测试自动跳过） */
const hasVxl = ensureFixture('xv-24.vxl') !== null;

test('VXL: 解码 xv-24.vxl（4 节 180x103x66, 92B tailer）', { skip: !hasVxl }, () => {
  const vxl = decodeVxl(readFileSync(ensureFixture('xv-24.vxl')!));
  assert.strictEqual(vxl.tailerVariant, 'compact');
  assert.strictEqual(vxl.sections.length, 4);
  assert.strictEqual(vxl.startPaletteRemap, 16);
  assert.strictEqual(vxl.endPaletteRemap, 31);
  const names = vxl.sections.map((s) => s.header.name);
  assert.deepStrictEqual(names, ['anim01', 'anim00', 'anim02', 'anim03']);
  for (const s of vxl.sections) {
    assert.strictEqual(s.grid.xSize, 180);
    assert.strictEqual(s.grid.ySize, 103);
    assert.strictEqual(s.grid.zSize, 66);
    assert.ok(voxelCount(s.grid) > 10000, `体素太少: ${voxelCount(s.grid)}`);
    // 变换矩阵应为单位阵
    assert.deepStrictEqual(s.tailer.transform, identityMatrix());
  }
});

test('VXL: 解码 xv-24tur.vxl（1 节 186x93x55）', { skip: !hasVxl }, () => {
  const vxl = decodeVxl(readFileSync(ensureFixture('xv-24tur.vxl')!));
  assert.strictEqual(vxl.sections.length, 1);
  assert.strictEqual(vxl.sections[0].header.name, 'Body');
  assert.strictEqual(vxl.sections[0].grid.xSize, 186);
  assert.strictEqual(vxl.sections[0].grid.ySize, 93);
  assert.strictEqual(vxl.sections[0].grid.zSize, 55);
  assert.ok(voxelCount(vxl.sections[0].grid) > 5000);
});

test('VXL: round-trip 网格数据一致（compact 变体）', { skip: !hasVxl }, () => {
  const vxl = decodeVxl(readFileSync(ensureFixture('xv-24tur.vxl')!));
  const enc = encodeVxl(vxl, { tailerVariant: 'compact' });
  const again = decodeVxl(enc);
  assert.strictEqual(again.sections.length, vxl.sections.length);
  for (let i = 0; i < vxl.sections.length; i++) {
    const a = vxl.sections[i].grid;
    const b = again.sections[i].grid;
    assert.strictEqual(a.xSize, b.xSize);
    assert.deepStrictEqual(Buffer.from(a.used), Buffer.from(b.used), `节 ${i} used 不一致`);
    assert.deepStrictEqual(Buffer.from(a.colours), Buffer.from(b.colours), `节 ${i} 颜色不一致`);
    assert.deepStrictEqual(Buffer.from(a.normals), Buffer.from(b.normals), `节 ${i} 法线不一致`);
  }
});

test('VXL: 标准 104B tailer 写出可被重新读取', { skip: !hasVxl }, () => {
  const vxl = decodeVxl(readFileSync(ensureFixture('xv-24tur.vxl')!));
  const enc = encodeVxl(vxl, { tailerVariant: 'standard' });
  const again = decodeVxl(enc);
  assert.strictEqual(again.tailerVariant, 'standard');
  assert.deepStrictEqual(
    Buffer.from(again.sections[0].grid.colours),
    Buffer.from(vxl.sections[0].grid.colours)
  );
});

test('HVA: 解码 xv-24.hva（4 帧 4 节）', { skip: !hasVxl }, () => {
  const hva = decodeHva(readFileSync(ensureFixture('xv-24.hva')!));
  assert.strictEqual(hva.frames.length, 4);
  assert.deepStrictEqual(hva.sectionNames, ['anim01', 'anim00', 'anim02', 'anim03']);
  for (const f of hva.frames) {
    assert.strictEqual(f.matrices.length, 4);
    for (const m of f.matrices) assert.strictEqual(m.length, 12);
  }
});

test('HVA: 解码 xv-24tur.hva（1 帧 1 节, 单位矩阵）', { skip: !hasVxl }, () => {
  const hva = decodeHva(readFileSync(ensureFixture('xv-24tur.hva')!));
  assert.strictEqual(hva.frames.length, 1);
  assert.deepStrictEqual(hva.sectionNames, ['Body']);
  assert.deepStrictEqual(hva.frames[0].matrices[0], identityMatrix());
});

test('HVA: round-trip 无损', { skip: !hasVxl }, () => {
  const hva = decodeHva(readFileSync(ensureFixture('xv-24.hva')!));
  const enc = encodeHva(hva);
  const again = decodeHva(enc);
  assert.deepStrictEqual(again.sectionNames, hva.sectionNames);
  assert.strictEqual(again.frames.length, hva.frames.length);
  for (let f = 0; f < hva.frames.length; f++) {
    for (let s = 0; s < hva.frames[f].matrices.length; s++) {
      for (let k = 0; k < 12; k++) {
        assert.strictEqual(again.frames[f].matrices[s][k], hva.frames[f].matrices[s][k]);
      }
    }
  }
});
