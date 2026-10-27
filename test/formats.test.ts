import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync, existsSync, mkdirSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { decodeShp, encodeShp, frameToRgba } from '../src/formats/shp';
import { decodePal, paletteToRgba } from '../src/formats/pal';

const FIX = join(__dirname, '..', '..', 'test', 'fixtures');
// 样本随仓库提供（test/fixtures/）；需要额外大样本时设环境变量 RA2_SAMPLES
const SAMPLES: Record<string, string> = {};

function ensureFixture(name: string): string {
  mkdirSync(FIX, { recursive: true });
  const dst = join(FIX, name);
  if (!existsSync(dst)) {
    const src = SAMPLES[name];
    assert.ok(existsSync(src), `找不到样本: ${src}`);
    copyFileSync(src, dst);
  }
  return dst;
}

/** 是否有可用的样本文件（没有时相关测试自动跳过） */
const hasSample = (() => {
  try {
    return require('node:fs').readdirSync(FIX).some((f: string) => /\.(shp|pal|vxl|hva|vpl)$/i.test(f));
  } catch (e) {
    return false;
  }
})();

test('SHP: 解码 ECM.shp（1 帧 42x20, RLE-Zero）', { skip: !hasSample }, () => {
  const shp = decodeShp(readFileSync(ensureFixture('ECM.shp')));
  assert.strictEqual(shp.frames.length, 1);
  assert.strictEqual(shp.width, 42);
  assert.strictEqual(shp.height, 20);
  const f = shp.frames[0];
  assert.strictEqual(f.header.width, 26);
  assert.strictEqual(f.header.height, 9);
  assert.strictEqual(f.header.compression, 3);
  assert.strictEqual(f.header.dataOffset, 32);
  assert.strictEqual(f.pixels.length, 26 * 9);
});

test('SHP: 解码 sqdg_w.shp（30 帧 198x198）', { skip: !hasSample }, () => {
  const shp = decodeShp(readFileSync(ensureFixture('sqdg_w.shp')));
  assert.strictEqual(shp.frames.length, 30);
  assert.strictEqual(shp.width, 198);
  assert.strictEqual(shp.height, 198);
  // 首帧数据偏移应等于帧头区结束
  assert.strictEqual(shp.frames[0].header.dataOffset, 8 + 30 * 24);
  // 每帧像素数一致
  for (const f of shp.frames) {
    assert.strictEqual(f.pixels.length, f.header.width * f.header.height);
  }
  // 非空检查：至少有一帧包含非零像素
  assert.ok(shp.frames.some((f) => f.pixels.some((v) => v !== 0)));
});

test('SHP: 解码未压缩帧（comp=0/1）', { skip: !hasSample }, () => {
  const a = decodeShp(readFileSync(ensureFixture('spldbr.shp')));
  assert.strictEqual(a.frames.length, 1);
  assert.strictEqual(a.frames[0].header.compression, 0);
  assert.strictEqual(a.frames[0].header.width, 456);
  assert.strictEqual(a.frames[0].header.height, 25);

  const b = decodeShp(readFileSync(ensureFixture('result.shp')));
  assert.strictEqual(b.frames.length, 1);
  assert.strictEqual(b.frames[0].header.compression, 1);
  assert.strictEqual(b.frames[0].header.width * b.frames[0].header.height, 19 * 14);
});

test('SHP: RLE-Zero round-trip 无损', { skip: !hasSample }, () => {
  const shp = decodeShp(readFileSync(ensureFixture('sqdg_w.shp')));
  const enc = encodeShp(shp, { compression: 3 });
  const again = decodeShp(enc);
  assert.strictEqual(again.frames.length, shp.frames.length);
  for (let i = 0; i < shp.frames.length; i++) {
    const a = shp.frames[i].pixels;
    const b = again.frames[i].pixels;
    assert.strictEqual(a.length, b.length);
    assert.deepStrictEqual(Buffer.from(a), Buffer.from(b), `帧 ${i} 像素不一致`);
  }
});

test('SHP: 未压缩 round-trip', { skip: !hasSample }, () => {
  const shp = decodeShp(readFileSync(ensureFixture('result.shp')));
  const enc = encodeShp(shp, { compression: 1 });
  const again = decodeShp(enc);
  assert.deepStrictEqual(Buffer.from(again.frames[0].pixels), Buffer.from(shp.frames[0].pixels));
});

test('PAL: 解码 unittem.pal（768B, 6bit）', { skip: !hasSample }, () => {
  const pal = decodePal(readFileSync(ensureFixture('unittem.pal')));
  assert.strictEqual(pal.raw.length, 768);
  const max = Math.max(...pal.raw);
  assert.ok(max <= 63, `分量应 ≤63，实际 ${max}`);
  assert.strictEqual(pal.rgb6.length, 256);
  const rgba = paletteToRgba(pal);
  assert.strictEqual(rgba.length, 1024);
  // 索引 0 为透明
  assert.strictEqual(rgba[3], 0);
});

test('SHP: 帧渲染成 RGBA', { skip: !hasSample }, () => {
  const shp = decodeShp(readFileSync(ensureFixture('ECM.shp')));
  const pal = decodePal(readFileSync(ensureFixture('unittem.pal')));
  const rgba = frameToRgba(shp.frames[0], paletteToRgba(pal));
  assert.strictEqual(rgba.length, 26 * 9 * 4);
});
