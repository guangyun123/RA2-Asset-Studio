/**
 * 调色板批量运算单测
 *
 * 样本说明：`test/fixtures/palette-studio-exp.json` 是 Palette Studio
 * `Templates/Animations/AnimTem_Exp1.ini` / `Exp2.ini` 的 256 色，已按
 * 8 位 → 6 位（v >> 2）换算成 RA2 PAL 的色深，用于验证「渐变段识别」在
 * 真实第三方模板上的效果。
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import {
  normalizePalette,
  clonePalette,
  adjustPalette,
  makeGradient,
  nearestColor,
  colorDistance,
  mergePalette,
  detectGradientRanges,
  comparePalettes,
} from '../src/formats/pal-ops';
import { parsePalFile } from '../src/formats/pal';
import type { Rgb6 } from '../src/formats/pal-anim';

const FIX = join(__dirname, '..', '..', 'test', 'fixtures', 'palette-studio-exp.json');

/** 仓库不自带 unittem.pal；没有样本时相关测试自动跳过 */
const hasPalSample = (() => {
  try {
    return existsSync(join(__dirname, '..', '..', 'test', 'fixtures', 'unittem.pal'));
  } catch (e) {
    return false;
  }
})();

interface ExpFixture {
  exp1: number[][];
  exp2: number[][];
}

function loadExp(): { exp1: Rgb6[]; exp2: Rgb6[] } {
  const doc = JSON.parse(readFileSync(FIX, 'utf8')) as ExpFixture;
  return {
    exp1: normalizePalette(doc.exp1),
    exp2: normalizePalette(doc.exp2),
  };
}

function flat(): Rgb6[] {
  const out: Rgb6[] = new Array(256);
  for (let i = 0; i < 256; i++) out[i] = [32, 32, 32];
  return out;
}

test('调色板：normalizePalette 容忍短数组与越界值', () => {
  const p = normalizePalette([[100, -5, 63], { r: 12.7, g: 3, b: 2 }]);
  assert.strictEqual(p.length, 256);
  assert.deepStrictEqual(p[0], [63, 0, 63]);
  assert.deepStrictEqual(p[1], [13, 3, 2]);
  assert.deepStrictEqual(p[255], [0, 0, 0]);
});

test('批量调色：亮度 +50 让所有索引变亮，-50 变暗', () => {
  const src = flat();
  const up = adjustPalette(src, { brightness: 50 });
  assert.deepStrictEqual(up.colors[0], [63, 63, 63], '中灰提亮应到顶');
  const down = adjustPalette(src, { brightness: -50 });
  assert.ok(down.colors[0][0] < 32, `应更暗，实际 ${down.colors[0][0]}`);
  assert.strictEqual(up.changed, 256);
});

test('批量调色：range 只作用于区间，skipIndex0 保留透明色', () => {
  const src = flat();
  src[0] = [0, 0, 0];
  const r = adjustPalette(src, { brightness: 30, range: { start: 10, end: 20 }, skipIndex0: true });
  assert.deepStrictEqual(r.colors[0], [0, 0, 0], '索引 0 应跳过');
  assert.deepStrictEqual(r.colors[9], [32, 32, 32], '区间外不变');
  assert.ok(r.colors[10][0] > 32, '区间内变亮');
  assert.ok(r.colors[20][0] > 32);
  assert.deepStrictEqual(r.colors[21], [32, 32, 32]);
  assert.strictEqual(r.range.start, 10);
  assert.strictEqual(r.range.end, 20);
});

test('批量调色：饱和度 -100 得到灰阶（R=G=B）', () => {
  const src: Rgb6[] = new Array(256).fill([63, 20, 5] as Rgb6);
  const r = adjustPalette(src, { saturation: -100 });
  for (const c of [r.colors[0], r.colors[128], r.colors[255]]) {
    assert.strictEqual(c[0], c[1], `R 应等于 G: ${c}`);
    assert.strictEqual(c[1], c[2], `G 应等于 B: ${c}`);
  }
});

test('批量调色：色相 +120 后主色通道改变', () => {
  const red: Rgb6[] = new Array(256).fill([63, 0, 0] as Rgb6);
  const r = adjustPalette(red, { hue: 120 });
  const c = r.colors[0];
  // 红 +120° → 绿主导
  assert.ok(c[1] > c[0] && c[1] > c[2], `应变为绿色主导，实际 ${c}`);
});

test('批量调色：gamma>1 变暗，gamma<1 变亮', () => {
  const src = flat();
  const darker = adjustPalette(src, { gamma: 2.2 });
  const brighter = adjustPalette(src, { gamma: 0.45 });
  assert.ok(darker.colors[0][0] < 32, `gamma 2.2 应更暗，实际 ${darker.colors[0][0]}`);
  assert.ok(brighter.colors[0][0] > 32, `gamma 0.45 应更亮，实际 ${brighter.colors[0][0]}`);
});

test('批量调色：无参数时原样返回且 changed=0', () => {
  const src = loadExp().exp1;
  const r = adjustPalette(src, {});
  assert.strictEqual(r.changed, 0);
  assert.deepStrictEqual(r.colors, src);
  assert.notStrictEqual(r.colors, src, '应返回新数组');
});

test('渐变：端点与长度正确', () => {
  const src = flat();
  const g = makeGradient(src, { start: 10, length: 5, from: [0, 0, 0], to: [60, 30, 0] });
  assert.deepStrictEqual(g.colors[10], [0, 0, 0]);
  assert.deepStrictEqual(g.colors[14], [60, 30, 0]);
  assert.deepStrictEqual(g.colors[9], [32, 32, 32], '区间外不变');
  assert.deepStrictEqual(g.colors[15], [32, 32, 32]);
  assert.strictEqual(g.steps.length, 5);
  assert.deepStrictEqual(g.steps[2], [30, 15, 0], '中点应为一半');
});

test('渐变：cycle 模式末项不到终点（为闭环留一格）', () => {
  const src = flat();
  const g = makeGradient(src, { start: 0, length: 4, from: [0, 0, 0], to: [40, 40, 40], cycle: true });
  assert.deepStrictEqual(g.colors[0], [0, 0, 0]);
  assert.deepStrictEqual(g.colors[3], [30, 30, 30], 'cycle 下第 4 项应为 3/4');
});

test('渐变：backToFront 反向填充', () => {
  const src = flat();
  const g = makeGradient(src, { start: 0, length: 3, from: [0, 0, 0], to: [50, 50, 50], backToFront: true });
  assert.deepStrictEqual(g.colors[0], [50, 50, 50]);
  assert.deepStrictEqual(g.colors[2], [0, 0, 0]);
});

test('最近色：精确命中与加权距离对称', () => {
  const src = flat();
  src[77] = [1, 2, 3];
  const near = nearestColor(src, [1, 2, 3]);
  assert.strictEqual(near.index, 77);
  assert.strictEqual(near.distance, 0);
  // 限定搜索范围时只在范围内找
  const limited = nearestColor(src, [1, 2, 3], [0, 1, 2]);
  assert.ok(limited.index <= 2);
  assert.strictEqual(colorDistance([0, 0, 0], [0, 0, 0]), 0);
  assert.ok(colorDistance([0, 0, 0], [10, 0, 0]) > 0);
});

test('合并颜色：目标 8 色时不同色数 ≤ 8，mapping 自洽', () => {
  const { exp1 } = loadExp();
  const m = mergePalette(exp1, 8);
  assert.strictEqual(m.colors.length, 256);
  assert.strictEqual(m.mapping.length, 256);
  assert.ok(m.palette.length <= 8, `保留色数应 ≤8，实际 ${m.palette.length}`);
  const uniq = new Set(m.colors.map((c) => c.join(',')));
  assert.ok(uniq.size <= 8, `合并后不同色 ${uniq.size} 应 ≤8`);
  for (let i = 0; i < 256; i++) {
    assert.deepStrictEqual(m.colors[i], m.palette[m.mapping[i]], `索引 ${i} 映射不一致`);
  }
});

test('合并颜色：目标 ≥256 时是恒等映射', () => {
  const { exp1 } = loadExp();
  const m = mergePalette(exp1, 256);
  assert.strictEqual(m.mergedCount, 0);
  assert.deepStrictEqual(m.mapping.slice(0, 16), Array.from({ length: 16 }, (_, i) => i));
  assert.deepStrictEqual(m.colors, exp1);
});

test('动画段识别：能在 Palette Studio 的火焰模板上找到长渐变', () => {
  const { exp1 } = loadExp();
  const ranges = detectGradientRanges(exp1, { minLength: 8, minDelta: 12 });
  assert.ok(ranges.length > 0, '应至少识别出一段');
  const hit = ranges.find((r) => r.start <= 2 && r.end >= 200);
  assert.ok(hit, `应覆盖 1..223 的火焰渐变，实际 ${JSON.stringify(ranges)}`);
  assert.ok(hit!.length >= 150, `长度应 ≥150，实际 ${hit!.length}`);
  assert.ok(hit!.totalDelta > 60);
});

test('动画段识别：纯色盘没有明显渐变段', () => {
  const src = flat();
  assert.deepStrictEqual(detectGradientRanges(src), []);
});

test('动画段识别：长平台夹两次陡跳不算渐变', () => {
  // 0 处跳到 10，1..58 一片恒定，59 处再跳一次 —— 变化密度极低，应被过滤
  const src = flat();
  for (let i = 0; i < 60; i++) src[i] = [10, 10, 10];
  src[0] = [40, 40, 40];
  src[59] = [5, 5, 5];
  assert.deepStrictEqual(detectGradientRanges(src), []);
});

test('动画段识别：真实 unittem.pal 的命中项变化密度都达标', { skip: !hasPalSample }, () => {
  const pal = parsePalFile(join(__dirname, '..', '..', 'test', 'fixtures', 'unittem.pal'));
  const ranges = detectGradientRanges(pal.rgb6);
  for (const r of ranges) {
    assert.ok(r.density >= 0.2, `区间 ${r.start}-${r.end} 密度 ${r.density} 不应低于阈值`);
    assert.ok(r.length >= 6);
  }
});

test('调色板比较：同一份无色差，改动一项能定位', () => {
  const { exp1 } = loadExp();
  const same = comparePalettes(exp1, exp1);
  assert.strictEqual(same.changedCount, 0);
  assert.strictEqual(same.maxDistance, null);
  assert.deepStrictEqual(same.ranges, []);

  const changed = clonePalette(exp1);
  changed[100] = [63, 63, 63];
  const diff = comparePalettes(exp1, changed);
  assert.strictEqual(diff.changedCount, 1);
  assert.strictEqual(diff.maxDistance?.index, 100);
  assert.deepStrictEqual(diff.ranges, [{ start: 100, end: 100 }]);
  assert.strictEqual(diff.entries[0].index, 100);
});

test('调色板比较：两套火焰模板几乎全盘不同', () => {
  const { exp1, exp2 } = loadExp();
  const diff = comparePalettes(exp1, exp2);
  assert.ok(diff.changedCount >= 250, `Exp1 与 Exp2 应几乎全不同，实际 ${diff.changedCount}`);
  assert.ok(diff.meanDistance > 1);
});
