/**
 * 调色板动画模型单测
 *
 * 重点验证：
 *   - 区间校验（越界/速度/方向）
 *   - 三种方向的帧数与偏移序列
 *   - 旋转只动区间内、不污染入参
 *   - art.ini 导出的键与元数据往返
 */
import { test } from 'node:test';
import assert from 'node:assert';
import {
  validateAnimation,
  normalizeAnimation,
  frameCount,
  animationOffset,
  applyAnimationFrame,
  applyAnimationFrames,
  animationMeta,
  animationToLine,
  parseAnimationLine,
  buildArtIni,
  parseArtIni,
  serializeAnimationConfig,
  deserializeAnimationConfig,
  DEFAULT_ANIMATION,
  type PaletteAnimation,
  type Rgb6,
} from '../src/formats/pal-anim';

/** 造一个「颜色 = 索引」的调色板，方便验证旋转 */
function rampPalette(): Rgb6[] {
  const out: Rgb6[] = new Array(256);
  for (let i = 0; i < 256; i++) out[i] = [i & 63, (i * 3) & 63, (i * 7) & 63];
  return out;
}

function anim(over: Partial<PaletteAnimation> = {}): PaletteAnimation {
  return normalizeAnimation({ name: 't', start: 10, length: 8, speedMs: 100, direction: 'forward', ...over });
}

test('动画：合法参数通过校验', () => {
  const a = anim();
  assert.deepStrictEqual(validateAnimation(a), []);
});

test('动画：越界、速度、方向都会被拦下', () => {
  assert.match(validateAnimation({ ...anim(), start: 256 })[0], /起始索引/);
  assert.match(validateAnimation({ ...anim(), length: 1 })[0], /长度/);
  // start + length > 256
  const bad = { ...anim(), start: 250, length: 16 };
  assert.ok(validateAnimation(bad).some((e) => /越界/.test(e)));
  assert.ok(validateAnimation({ ...anim(), speedMs: 1 }).some((e) => /速度/.test(e)));
  assert.ok(validateAnimation({ ...anim(), direction: 'sideways' as any }).some((e) => /方向/.test(e)));
  assert.ok(validateAnimation({ ...anim(), name: '  ' }).some((e) => /名称/.test(e)));
});

test('动画：normalize 把越界值夹回合法区间', () => {
  const a = normalizeAnimation({ name: 'x', start: 250, length: 100, speedMs: 1 });
  assert.strictEqual(a.start, 250);
  assert.strictEqual(a.length, 6); // 256 - 250
  assert.strictEqual(a.speedMs, 16);
  assert.strictEqual(a.direction, 'forward');
  assert.strictEqual(a.enabled, true);
});

test('动画：帧数 —— 正/反向 = length，往返 = 2*(length-1)', () => {
  assert.strictEqual(frameCount(anim({ length: 16, direction: 'forward' })), 16);
  assert.strictEqual(frameCount(anim({ length: 16, direction: 'reverse' })), 16);
  assert.strictEqual(frameCount(anim({ length: 16, direction: 'pingpong' })), 30);
});

test('动画：偏移序列符合方向语义', () => {
  const f = anim({ length: 5, direction: 'forward' });
  assert.deepStrictEqual([0, 1, 2, 3, 4, 5, 6].map((s) => animationOffset(f, s)), [0, 1, 2, 3, 4, 0, 1]);

  const r = anim({ length: 5, direction: 'reverse' });
  assert.deepStrictEqual([0, 1, 2, 3, 4, 5].map((s) => animationOffset(r, s)), [0, 4, 3, 2, 1, 0]);

  const p = anim({ length: 5, direction: 'pingpong' });
  assert.deepStrictEqual(
    [0, 1, 2, 3, 4, 5, 6, 7, 8].map((s) => animationOffset(p, s)),
    [0, 1, 2, 3, 4, 3, 2, 1, 0],
  );
  // 负索引也要能归一化
  assert.strictEqual(animationOffset(r, -1), 1);
});

test('动画：旋转只影响区间内，区间外原样，入参不被修改', () => {
  const src = rampPalette();
  const snapshot = JSON.stringify(src);
  const a = anim({ start: 10, length: 8, direction: 'forward' });
  const frame1 = applyAnimationFrame(src, a, 1);

  // 区间外完全一致
  for (const i of [0, 9, 18, 200, 255]) {
    assert.deepStrictEqual(frame1[i], src[i], `索引 ${i} 不应变化`);
  }
  // 区间内：out[start+i] = src[start + (i+1) % len]（颜色向低索引滑动）
  for (let i = 0; i < 8; i++) {
    const expected = src[10 + ((i + 1) % 8)];
    assert.deepStrictEqual(frame1[10 + i], expected, `区间内第 ${i} 项`);
  }
  // 原数组没被改
  assert.strictEqual(JSON.stringify(src), snapshot);
});

test('动画：走满一整圈回到原位', () => {
  const src = rampPalette();
  const a = anim({ start: 10, length: 8, direction: 'forward' });
  const back = applyAnimationFrame(src, a, frameCount(a));
  assert.deepStrictEqual(back[10], src[10]);
  assert.deepStrictEqual(back[17], src[17]);
});

test('动画：多条叠加按顺序作用（后一条在结果上继续旋转）', () => {
  const src = rampPalette();
  const a1 = anim({ name: 'a', start: 10, length: 8 });
  const a2 = anim({ name: 'b', start: 12, length: 4 });
  const merged = applyAnimationFrames(src, [a1, a2], 1);
  const manual = applyAnimationFrame(applyAnimationFrame(src, a1, 1), a2, 1);
  assert.deepStrictEqual(merged, manual);
  // 两条区间之外的索引不受影响
  for (const i of [0, 9, 18, 100, 255]) {
    assert.deepStrictEqual(merged[i], src[i], `索引 ${i} 不应变化`);
  }
});

test('动画：元信息（帧数 / 周期 / 每秒步数）', () => {
  const m = animationMeta(anim({ name: 'water', start: 1, length: 16, speedMs: 80, direction: 'pingpong' }));
  assert.strictEqual(m.start, 1);
  assert.strictEqual(m.end, 16);
  assert.strictEqual(m.frames, 30);
  assert.strictEqual(m.cycleMs, 2400);
  assert.strictEqual(m.stepsPerSecond, 12.5);
});

test('动画：元数据行可往返解析', () => {
  const a = anim({ name: 'fire', start: 100, length: 40, speedMs: 60, direction: 'pingpong' });
  a.paletteFile = 'anim.pal';
  a.note = '爆炸';
  const line = animationToLine(a);
  assert.match(line, /^; @palette-animation /);
  const parsed = parseAnimationLine(line);
  assert.ok(parsed);
  assert.strictEqual(parsed.name, 'fire');
  assert.strictEqual(parsed.start, 100);
  assert.strictEqual(parsed.length, 40);
  assert.strictEqual(parsed.speedMs, 60);
  assert.strictEqual(parsed.direction, 'pingpong');
  assert.strictEqual(parsed.paletteFile, 'anim.pal');
  assert.strictEqual(parsed.note, '爆炸');
  assert.strictEqual(parseAnimationLine('; 普通注释'), null);
});

test('动画：art.ini 导出含真实键，且不虚构引擎参数', () => {
  const text = buildArtIni({
    section: 'MYANIM',
    paletteFile: 'MYANIM.PAL',
    rate: 120,
    extra: { Layer: 'ground', Translucent: 'yes' },
    animations: [anim({ name: 'water', start: 1, length: 16, speedMs: 80 })],
    sourcePalette: 'unittem.pal',
    generatedAt: '2026-10-25 12:00:00',
  });
  assert.match(text, /\[MYANIM\]/);
  assert.match(text, /^Palette=MYANIM\.PAL$/m);
  assert.match(text, /^Rate=120$/m);
  assert.match(text, /^Layer=ground$/m);
  assert.match(text, /^Translucent=yes$/m);
  // 真实键不能出现 start/length 之类引擎不认的行
  assert.ok(!/^Start=/m.test(text));
  assert.ok(!/^Speed=/m.test(text));
  // 元数据以注释形式存在
  assert.match(text, /; @palette-animation name=water start=1 length=16 speed=80/);
  // 文档里要说清原版不执行循环
  assert.match(text, /没有\*\*调色板循环/);
});

test('动画：art.ini 里 AnimPalette 只由调用方决定，禁用项不导出', () => {
  const text = buildArtIni({
    section: 'PROJ',
    animPalette: true,
    animations: [
      anim({ name: 'on', start: 1, length: 8 }),
      { ...anim({ name: 'off', start: 20, length: 8 }), enabled: false },
    ],
    generatedAt: '2026-10-25 12:00:00',
  });
  assert.match(text, /^AnimPalette=yes$/m);
  assert.match(text, /name=on/);
  assert.ok(!/name=off/.test(text), '禁用的动画不应出现在导出里');
});

test('动画：art.ini 缺少段名时抛错', () => {
  assert.throws(() => buildArtIni({ section: '  ', animations: [] }), /缺少段名/);
});

test('动画：从 art.ini 文本回读动画', () => {
  const text = buildArtIni({
    section: 'X',
    animations: [
      anim({ name: 'a', start: 4, length: 12, speedMs: 90, direction: 'reverse' }),
      anim({ name: 'b', start: 30, length: 6, speedMs: 120, direction: 'pingpong' }),
    ],
    generatedAt: '2026-10-25 12:00:00',
  });
  const back = parseArtIni(text);
  assert.strictEqual(back.length, 2);
  assert.strictEqual(back[0].name, 'a');
  assert.strictEqual(back[0].start, 4);
  assert.strictEqual(back[0].direction, 'reverse');
  assert.strictEqual(back[1].speedMs, 120);
});

test('动画：JSON 配置存档往返', () => {
  const list = [
    anim({ name: 'water', start: 1, length: 16 }),
    anim({ name: 'fire', start: 100, length: 30, direction: 'pingpong' }),
  ];
  const json = serializeAnimationConfig(list, 'unittem.pal');
  const back = deserializeAnimationConfig(json);
  assert.strictEqual(back.version, 1);
  assert.strictEqual(back.palette, 'unittem.pal');
  assert.strictEqual(back.animations.length, 2);
  assert.deepStrictEqual(back.animations[0], normalizeAnimation(list[0]));
  assert.strictEqual(back.animations[1].direction, 'pingpong');
  assert.throws(() => deserializeAnimationConfig('{"version":2}'), /版本/);
  assert.throws(() => deserializeAnimationConfig('{}'), /不支持|缺少/);
});

test('动画：默认值适合水面（短区间、80ms、正向）', () => {
  assert.deepStrictEqual(validateAnimation(DEFAULT_ANIMATION), []);
  assert.strictEqual(DEFAULT_ANIMATION.start, 1);
  assert.strictEqual(DEFAULT_ANIMATION.length, 16);
  assert.strictEqual(DEFAULT_ANIMATION.direction, 'forward');
});
