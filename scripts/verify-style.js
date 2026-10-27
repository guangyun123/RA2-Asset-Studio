#!/usr/bin/env node
/**
 * 风格取样器验证脚本
 *
 * 验证链：分析 → 指纹合理性 → 应用 → 变化方向正确 → SHP 输出 → 边界情况
 *
 * 用法：node scripts/verify-style.js
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist', 'src');
const OUT = path.join(ROOT, 'out', 'style-verify');

const { analyzeStyle, applyStyle } = require(path.join(DIST, 'engine', 'style.js'));
const { readImageFile, encodePng } = require(path.join(DIST, 'formats', 'image.js'));

let pass = 0;
let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (detail ? '  ' + String(detail).slice(0, 140) : ''));
  if (ok) pass++;
  else fail++;
};

/** 生成测试图 */
function makeImage(w, h, fn) {
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = fn(x, y, w, h);
      const i = (y * w + x) * 4;
      rgba[i] = r;
      rgba[i + 1] = g;
      rgba[i + 2] = b;
      rgba[i + 3] = a === undefined ? 255 : a;
    }
  }
  return { width: w, height: h, rgba };
}

console.log('=== 风格取样器验证 ===\n');
fs.mkdirSync(OUT, { recursive: true });

// ---------- 1) 三种风格迥异的样本 ----------
const darkMilitary = makeImage(64, 64, (x, y) => {
  const t = (x + y) / 128;
  if (t < 0.3) return [20, 30, 18];
  if (t < 0.6) return [45, 55, 35];
  return [80, 70, 45];
});
const brightCartoon = makeImage(64, 64, (x, y) => {
  const t = (x * y) / 4096;
  return [255, Math.round(180 + t * 60), Math.round(60 + t * 80)];
});
const grayPixel = makeImage(64, 64, (x, y) => {
  const v = (x % 8) * 32;
  return [v, v, v];
});

const pDark = analyzeStyle(darkMilitary, '暗色军事', 'test');
const pBright = analyzeStyle(brightCartoon, '明亮卡通', 'test');
const pGray = analyzeStyle(grayPixel, '黑白像素', 'test');

// ---------- 2) 指纹合理性 ----------
check('暗色风格亮度低', pDark.luminance.mean < 80, pDark.luminance.mean.toFixed(1));
check('明亮风格亮度高', pBright.luminance.mean > 150, pBright.luminance.mean.toFixed(1));
check('暗色风格饱和度低', pDark.saturation.mean < pBright.saturation.mean,
  pDark.saturation.mean.toFixed(2) + ' < ' + pBright.saturation.mean.toFixed(2));
check('黑白图饱和度为 0', pGray.saturation.mean < 0.02, pGray.saturation.mean.toFixed(3));
check('暗色风格暗部占比高', pDark.craft.darkRatio > pBright.craft.darkRatio,
  (pDark.craft.darkRatio * 100).toFixed(0) + '% > ' + (pBright.craft.darkRatio * 100).toFixed(0) + '%');
check('直方图 32 桶归一化', pDark.luminance.histogram.length === 32
  && Math.abs(pDark.luminance.histogram.reduce((a, b) => a + b, 0) - 1) < 0.01,
  'sum=' + pDark.luminance.histogram.reduce((a, b) => a + b, 0).toFixed(3));
check('色相主导值合理', pBright.hue.dominant.length > 0 && pBright.hue.dominant.every((h) => h >= 0 && h < 360),
  pBright.hue.dominant.join(', '));

// ---------- 3) 应用：方向正确 ----------
const toBright = applyStyle(darkMilitary, pBright, { strength: 1 });
check('亮度向目标靠拢',
  Math.abs(toBright.stats.luminanceAfter - pBright.luminance.mean) <
  Math.abs(toBright.stats.luminanceBefore - pBright.luminance.mean),
  toBright.stats.luminanceBefore.toFixed(1) + ' → ' + toBright.stats.luminanceAfter.toFixed(1) +
  '（目标 ' + pBright.luminance.mean.toFixed(1) + '）');
check('饱和度向目标靠拢',
  Math.abs(toBright.stats.saturationAfter - pBright.saturation.mean) <
  Math.abs(toBright.stats.saturationBefore - pBright.saturation.mean),
  toBright.stats.saturationBefore.toFixed(2) + ' → ' + toBright.stats.saturationAfter.toFixed(2) +
  '（目标 ' + pBright.saturation.mean.toFixed(2) + '）');

const toDark = applyStyle(brightCartoon, pDark, { strength: 1 });
check('反向也成立（亮→暗）', toDark.stats.luminanceAfter < toDark.stats.luminanceBefore,
  toDark.stats.luminanceBefore.toFixed(1) + ' → ' + toDark.stats.luminanceAfter.toFixed(1));

// ---------- 4) strength 参数 ----------
const s0 = applyStyle(darkMilitary, pBright, { strength: 0 });
check('strength=0 时基本不变', Math.abs(s0.stats.luminanceAfter - s0.stats.luminanceBefore) < 2,
  s0.stats.luminanceBefore.toFixed(1) + ' → ' + s0.stats.luminanceAfter.toFixed(1));
const s50 = applyStyle(darkMilitary, pBright, { strength: 0.5 });
const s100 = applyStyle(darkMilitary, pBright, { strength: 1 });
check('strength 单调（50% 在 0% 与 100% 之间）',
  s50.stats.luminanceAfter > s0.stats.luminanceAfter && s50.stats.luminanceAfter < s100.stats.luminanceAfter,
  s0.stats.luminanceAfter.toFixed(0) + ' < ' + s50.stats.luminanceAfter.toFixed(0) + ' < ' + s100.stats.luminanceAfter.toFixed(0));

// ---------- 5) 边界情况 ----------
const empty = makeImage(8, 8, () => [0, 0, 0, 0]); // 全透明
const pEmpty = analyzeStyle(empty, '全透明', 'test');
check('全透明图不崩溃', pEmpty.sampledPixels === 0, 'sampled=' + pEmpty.sampledPixels);
const appliedEmpty = applyStyle(empty, pBright, {});
check('对全透明图应用不崩溃', appliedEmpty.image.rgba.length === empty.rgba.length, '');

const tiny = makeImage(1, 1, () => [128, 128, 128]);
const pTiny = analyzeStyle(tiny, '单像素', 'test');
check('1x1 图可分析', pTiny.sampledPixels === 1, 'sampled=' + pTiny.sampledPixels);

// 透明像素应保持透明
const halfTransparent = makeImage(16, 16, (x) => (x < 8 ? [200, 100, 50] : [0, 0, 0, 0]));
const appliedHalf = applyStyle(halfTransparent, pDark, {});
let alphaPreserved = true;
for (let x = 8; x < 16; x++) {
  const di = (0 * 16 + x) * 4;
  if (appliedHalf.image.rgba[di + 3] !== 0) {
    alphaPreserved = false;
    break;
  }
}
check('透明区域保持透明', alphaPreserved, '');

// ---------- 6) 输出对比图 ----------
fs.writeFileSync(path.join(OUT, 'dark-military.png'), encodePng(darkMilitary));
fs.writeFileSync(path.join(OUT, 'bright-cartoon.png'), encodePng(brightCartoon));
fs.writeFileSync(path.join(OUT, 'dark-to-bright.png'), encodePng(toBright.image));
fs.writeFileSync(path.join(OUT, 'bright-to-dark.png'), encodePng(toDark.image));

// 拼一张对比图：原图 / 处理后（各放大 3 倍）
function pasteInto(target, src, ox, oy, scale) {
  for (let y = 0; y < src.height * scale; y++) {
    for (let x = 0; x < src.width * scale; x++) {
      const si = ((Math.floor(y / scale)) * src.width + Math.floor(x / scale)) * 4;
      const di = ((oy + y) * target.width + (ox + x)) * 4;
      target.rgba[di] = src.rgba[si];
      target.rgba[di + 1] = src.rgba[si + 1];
      target.rgba[di + 2] = src.rgba[si + 2];
      target.rgba[di + 3] = 255;
    }
  }
}
const SCALE = 3;
const cell = 64 * SCALE;
const grid = {
  width: cell * 2,
  height: cell * 2,
  rgba: new Uint8Array(cell * 2 * cell * 2 * 4).fill(0),
};
pasteInto(grid, darkMilitary, 0, 0, SCALE);
pasteInto(grid, toBright.image, cell, 0, SCALE);
pasteInto(grid, brightCartoon, 0, cell, SCALE);
pasteInto(grid, toDark.image, cell, cell, SCALE);
fs.writeFileSync(path.join(OUT, 'compare-grid.png'), encodePng(grid));

console.log('\n对比图：');
console.log('  左上 = 暗色原图      右上 = 套用明亮风格后');
console.log('  左下 = 明亮原图      右下 = 套用暗色风格后');
console.log('  位置：' + path.join(OUT, 'compare-grid.png'));

console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail > 0 ? 1 : 0);
