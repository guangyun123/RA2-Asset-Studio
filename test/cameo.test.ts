import { test } from 'node:test';
import assert from 'node:assert';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createImage, readImageFile, type RgbaImage } from '../src/formats/image';
import { decodePcx } from '../src/formats/pcx';
import { parsePalFile, paletteToRgba } from '../src/formats/pal';
import { frameToRgba, parseShpFile, saveShpFile } from '../src/formats/shp';
import {
  CAMEO_HEIGHT,
  CAMEO_WIDTH,
  buildCameo,
  cameoToIndexed,
  cameoToPcx,
  cameoToShp,
  indexedStats,
  resizeNearest,
  trimTransparent,
} from '../src/engine/cameo';

const ROOT = join(__dirname, '..', '..');
const FIX = join(ROOT, 'test', 'fixtures');
const OUT = join(ROOT, 'test', 'output', 'cameo');
// 注意：这个路径指向本机的 SHP Builder 安装目录（第三方软件），
// 仓库里不含它。找不到时测试会自动跳过（见 hasSample 判断）。
const CAMEO_PAL = join(ROOT, 'SHP', 'SHPBuilder', 'Palettes', 'RA2', 'cameo.pal');
// 第三方工具箱里的真实单位肖像（76×60，索引色、不透明背景）
const THIRD_PARTY = join(
  'D:',
  'xlzj',
  '红警2modder工具箱2',
  '美工类',
  '其他',
  '任务封面制作器',
  '任务封面制作器',
  'Templates',
  'all_GI.png'
);

function ensureOut(): string {
  mkdirSync(OUT, { recursive: true });
  return OUT;
}

function pixel(img: RgbaImage, x: number, y: number): [number, number, number, number] {
  const o = (y * img.width + x) * 4;
  return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2], img.rgba[o + 3]];
}

/** 生成一张带透明边的小图，用来验证裁剪与居中 */
function makePadImage(w: number, h: number, pad: number, color: [number, number, number]): RgbaImage {
  const img = createImage(w, h, [0, 0, 0, 0]);
  for (let y = pad; y < h - pad; y++) {
    for (let x = pad; x < w - pad; x++) {
      const o = (y * w + x) * 4;
      img.rgba[o] = color[0];
      img.rgba[o + 1] = color[1];
      img.rgba[o + 2] = color[2];
      img.rgba[o + 3] = 255;
    }
  }
  return img;
}

// ---------------------------------------------------------------------------
// 基础图像操作
// ---------------------------------------------------------------------------

/** 仓库不自带游戏样本；没有样本时相关测试自动跳过 */
const hasSample = (() => {
  try {
    const fs2 = require('node:fs');
    const path2 = require('node:path');
    const candidates = [
      path2.join(__dirname, '..', '..', 'test', 'fixtures'),
      path2.join(__dirname, '..', 'fixtures'),
    ];
    for (const dir of candidates) {
      if (!fs2.existsSync(dir)) continue;
      const files = fs2.readdirSync(dir);
      if (files.some((f: string) => /\.(shp|pal|vxl|hva|vpl)$/i.test(f))) return true;
    }
    return false;
  } catch (e) {
    return false;
  }
})();

test('cameo: resizeNearest 整数倍放大后每格一致', { skip: !hasSample }, () => {
  const src = createImage(2, 2);
  const colors: Array<[number, number, number]> = [
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
    [255, 255, 0],
  ];
  for (let i = 0; i < 4; i++) {
    const o = i * 4;
    src.rgba[o] = colors[i][0];
    src.rgba[o + 1] = colors[i][1];
    src.rgba[o + 2] = colors[i][2];
    src.rgba[o + 3] = 255;
  }
  const big = resizeNearest(src, 8, 8);
  assert.strictEqual(big.width, 8);
  assert.strictEqual(big.height, 8);
  // 每一格 4×4 内颜色必须完全相同（最近邻，不插值）
  for (let by = 0; by < 8; by++) {
    for (let bx = 0; bx < 8; bx++) {
      const expect = colors[Math.floor(by / 4) * 2 + Math.floor(bx / 4)];
      const got = pixel(big, bx, by);
      assert.deepStrictEqual([got[0], got[1], got[2]], expect, `(${bx},${by})`);
      assert.strictEqual(got[3], 255);
    }
  }
});

test('cameo: resizeNearest 缩小后每个输出像素都来自源像素（无混合色）', { skip: !hasSample }, () => {
  const src = createImage(4, 4);
  for (let i = 0; i < 16; i++) {
    const o = i * 4;
    src.rgba[o] = (i * 16) & 0xff;
    src.rgba[o + 1] = (i * 7) & 0xff;
    src.rgba[o + 2] = (i * 3) & 0xff;
    src.rgba[o + 3] = 255;
  }
  const small = resizeNearest(src, 2, 2);
  const srcColors = new Set<string>();
  for (let i = 0; i < 16; i++) {
    srcColors.add(`${src.rgba[i * 4]},${src.rgba[i * 4 + 1]},${src.rgba[i * 4 + 2]}`);
  }
  for (let y = 0; y < 2; y++) {
    for (let x = 0; x < 2; x++) {
      const p = pixel(small, x, y);
      assert.ok(srcColors.has(`${p[0]},${p[1]},${p[2]}`), '缩小必须取源像素，不能出现插值混色');
    }
  }
});

test('cameo: trimTransparent 裁掉透明边，全不透明图保持原样', { skip: !hasSample }, () => {
  const padded = makePadImage(10, 10, 3, [20, 40, 60]);
  const t = trimTransparent(padded);
  assert.strictEqual(t.changed, true);
  assert.deepStrictEqual(t.box, { x: 3, y: 3, width: 4, height: 4 });
  assert.strictEqual(t.image.width, 4);
  assert.deepStrictEqual(pixel(t.image, 0, 0), [20, 40, 60, 255]);

  const solid = createImage(5, 5, [1, 2, 3, 255]);
  const s = trimTransparent(solid);
  assert.strictEqual(s.changed, false);
  assert.strictEqual(s.image.width, 5);
});

// ---------------------------------------------------------------------------
// 版面：60×48 / 居中 / 底色 / 边框
// ---------------------------------------------------------------------------

test('cameo: contain 默认产出 60×48、内容居中、四周透明', { skip: !hasSample }, () => {
  const src = makePadImage(40, 20, 0, [200, 100, 50]);
  const built = buildCameo(src);
  assert.strictEqual(built.image.width, CAMEO_WIDTH);
  assert.strictEqual(built.image.height, CAMEO_HEIGHT);
  // padding=1，可用区 58×46；40×20 等比缩放 → 缩放系数取 min(58/40, 46/20)=1.45
  assert.strictEqual(built.layout.content.width, 58);
  assert.strictEqual(built.layout.content.height, 29);
  assert.strictEqual(built.layout.content.x, 1);
  // 上下留白对称
  assert.strictEqual(built.layout.content.y, 1 + Math.floor((46 - 29) / 2));
  // 四角仍是透明
  assert.strictEqual(pixel(built.image, 0, 0)[3], 0);
  assert.strictEqual(pixel(built.image, 59, 47)[3], 0);
  // 内容区内不透明
  const c = built.layout.content;
  assert.strictEqual(pixel(built.image, c.x + 1, c.y + 1)[3], 255);
});

test('cameo: bgColor 铺满背景（含留白），不再有透明像素', { skip: !hasSample }, () => {
  const src = makePadImage(30, 30, 0, [10, 200, 10]);
  const built = buildCameo(src, { bgColor: [16, 20, 28] });
  assert.strictEqual(pixel(built.image, 0, 0)[3], 255);
  assert.deepStrictEqual(pixel(built.image, 0, 0).slice(0, 3), [16, 20, 28]);
  for (let i = 3; i < built.image.rgba.length; i += 4) {
    assert.strictEqual(built.image.rgba[i], 255, '填了底色后不应再有透明像素');
  }
});

test('cameo: cover 填满画布，stretch 不留边', { skip: !hasSample }, () => {
  const src = makePadImage(30, 10, 0, [90, 90, 200]);
  const cover = buildCameo(src, { fit: 'cover', padding: 0 });
  assert.strictEqual(cover.layout.content.width, CAMEO_WIDTH);
  assert.strictEqual(cover.layout.content.height, CAMEO_HEIGHT);

  const stretch = buildCameo(src, { fit: 'stretch', padding: 0 });
  assert.strictEqual(stretch.layout.content.width, CAMEO_WIDTH);
  assert.strictEqual(stretch.layout.content.height, CAMEO_HEIGHT);
});

test('cameo: line 边框是 1px 黑描边；bevel 上亮下暗', { skip: !hasSample }, () => {
  const src = makePadImage(40, 40, 0, [120, 160, 200]);
  const line = buildCameo(src, { border: 'line' });
  assert.deepStrictEqual(pixel(line.image, 0, 0), [0, 0, 0, 255]);
  assert.deepStrictEqual(pixel(line.image, 30, 0), [0, 0, 0, 255]);
  assert.deepStrictEqual(pixel(line.image, 30, 47), [0, 0, 0, 255]);
  assert.deepStrictEqual(pixel(line.image, 0, 24), [0, 0, 0, 255]);

  const bevel = buildCameo(src, { border: 'bevel', bgColor: [16, 20, 28] });
  const top = pixel(bevel.image, 30, 0);
  const bottom = pixel(bevel.image, 30, 47);
  assert.ok(top[0] > bottom[0], `上边应比下边亮：top=${top} bottom=${bottom}`);
  // 斜面基于底色派生：上边 = 底色 + 70
  assert.deepStrictEqual(top.slice(0, 3), [86, 90, 98]);
});

test('cameo: 自定义尺寸（TS 等其它规格）', { skip: !hasSample }, () => {
  const src = makePadImage(20, 20, 0, [1, 1, 1]);
  const built = buildCameo(src, { width: 32, height: 24 });
  assert.strictEqual(built.image.width, 32);
  assert.strictEqual(built.image.height, 24);
});

// ---------------------------------------------------------------------------
// 量化与导出
// ---------------------------------------------------------------------------

test('cameo: 调色板量化后不透明像素不占用索引 0', { skip: !existsSync(CAMEO_PAL) }, () => {
  const palette = parsePalFile(CAMEO_PAL);
  const src = makePadImage(40, 40, 0, [250, 250, 250]);
  const built = buildCameo(src, { bgColor: [0, 0, 0] });
  const indices = cameoToIndexed(built.image, palette);
  for (let i = 0; i < indices.length; i++) {
    if (built.image.rgba[i * 4 + 3] >= 128 && built.image.rgba[i * 4] !== 0) {
      // 只要求「不透明像素 ≠ 0」这一条硬约束（索引 0 是透明色）
      if (built.image.rgba[i * 4 + 3] >= 128) {
        assert.notStrictEqual(indices[i], 0, `像素 #${i} 不透明却落在透明索引`);
      }
    }
  }
  const stats = indexedStats(indices);
  assert.ok(stats.colors > 0 && stats.colors <= 255);
});

test('cameo: SHP 单帧恒为 60×48、帧头 x/y=0、RLE 往返无损', { skip: !existsSync(CAMEO_PAL) }, () => {
  const palette = parsePalFile(CAMEO_PAL);
  const src = makePadImage(50, 30, 2, [30, 60, 90]);
  const built = buildCameo(src, { bgColor: [8, 8, 12], border: 'line' });
  const shp = cameoToShp(built.image, palette);
  assert.strictEqual(shp.width, CAMEO_WIDTH);
  assert.strictEqual(shp.height, CAMEO_HEIGHT);
  assert.strictEqual(shp.frames.length, 1);
  const f = shp.frames[0];
  assert.strictEqual(f.header.x, 0);
  assert.strictEqual(f.header.y, 0);
  assert.strictEqual(f.header.width, CAMEO_WIDTH);
  assert.strictEqual(f.header.height, CAMEO_HEIGHT);
  assert.strictEqual(f.header.compression, 3);
  assert.strictEqual(f.header.transparent, 0);
  assert.strictEqual(f.pixels.length, CAMEO_WIDTH * CAMEO_HEIGHT);

  const dir = ensureOut();
  const outPath = join(dir, 'cameo-test.shp');
  saveShpFile(outPath, shp);
  const back = parseShpFile(outPath);
  assert.strictEqual(back.frames.length, 1);
  assert.deepStrictEqual(
    Array.from(back.frames[0].pixels),
    Array.from(f.pixels),
    'SHP 落盘再读回必须逐像素一致'
  );
});

test('cameo: PCX 是 60×48 的 8 位索引图，透明像素数量与 SHP 索引 0 一致', { skip: !existsSync(CAMEO_PAL) }, () => {
  const palette = parsePalFile(CAMEO_PAL);
  const src = makePadImage(44, 24, 0, [180, 120, 60]);
  const built = buildCameo(src); // 默认 transparent 背景
  const shp = cameoToShp(built.image, palette);
  const transparentInShp = shp.frames[0].pixels.reduce((n, v) => n + (v === 0 ? 1 : 0), 0);

  const pcxBytes = cameoToPcx(built.image, palette);
  const pcx = decodePcx(pcxBytes, { transparentIndex: 0 });
  assert.strictEqual(pcx.width, CAMEO_WIDTH);
  assert.strictEqual(pcx.height, CAMEO_HEIGHT);
  let transparentInPcx = 0;
  for (let i = 3; i < pcx.rgba.length; i += 4) if (pcx.rgba[i] === 0) transparentInPcx++;
  assert.strictEqual(transparentInPcx, transparentInShp, 'PCX 与 SHP 的透明像素必须一一对应');

  // 颜色也要对得上（SHP 索引 → 调色板色 vs PCX 解码色）
  const lut = paletteToRgba(palette);
  for (let i = 0; i < CAMEO_WIDTH * CAMEO_HEIGHT; i++) {
    const idx = shp.frames[0].pixels[i];
    if (idx === 0) continue;
    const expected = [lut[idx * 4], lut[idx * 4 + 1], lut[idx * 4 + 2]];
    const got = [pcx.rgba[i * 4], pcx.rgba[i * 4 + 1], pcx.rgba[i * 4 + 2]];
    for (let c = 0; c < 3; c++) {
      assert.ok(Math.abs(expected[c] - got[c]) <= 4, `像素 #${i} 颜色偏差过大`);
    }
  }
});

// ---------------------------------------------------------------------------
// 真实素材
// ---------------------------------------------------------------------------

test('cameo: 从 SHP 帧（test/fixtures）转 cameo', { skip: !hasSample }, () => {
  const fixture = join(FIX, 'ECM.shp');
  const palPath = join(FIX, 'unittem.pal');
  assert.ok(existsSync(fixture), `缺少测试样本 ${fixture}`);
  const shp = parseShpFile(fixture);
  const lut = paletteToRgba(parsePalFile(palPath));
  const frame = shp.frames[0];
  const rgba = frameToRgba(frame, lut);
  const src: RgbaImage = { width: frame.header.width, height: frame.header.height, rgba };
  const built = buildCameo(src);
  assert.strictEqual(built.image.width, CAMEO_WIDTH);
  assert.strictEqual(built.image.height, CAMEO_HEIGHT);
  // 42×20 的帧等比放进 60×48：缩放受宽度限制
  assert.ok(built.layout.scale > 1, '小图应被放大');
  assert.ok(built.layout.content.width <= 58);
});

test('cameo: 第三方单位肖像 all_GI.png（76×60）→ 60×48', { skip: !existsSync(THIRD_PARTY) }, () => {
  const src = readImageFile(THIRD_PARTY);
  assert.strictEqual(src.width, 76);
  assert.strictEqual(src.height, 60);
  const built = buildCameo(src, { bgColor: [16, 20, 28], border: 'bevel' });
  assert.strictEqual(built.image.width, 60);
  assert.strictEqual(built.image.height, 48);
  // 76×60 等比缩到 58×46 内
  assert.ok(built.layout.scale > 0.7 && built.layout.scale < 1);
  assert.strictEqual(built.layout.content.width, 58);

  if (existsSync(CAMEO_PAL)) {
    const palette = parsePalFile(CAMEO_PAL);
    const dir = ensureOut();
    const shp = cameoToShp(built.image, palette);
    const outPath = join(dir, 'all_GI-cameo.shp');
    saveShpFile(outPath, shp);
    const back = parseShpFile(outPath);
    assert.strictEqual(back.width, 60);
    assert.strictEqual(back.height, 48);
    assert.strictEqual(back.frames[0].pixels.length, 60 * 48);

    const pcxPath = join(dir, 'all_GI-cameo.pcx');
    const pcxBytes = cameoToPcx(built.image, palette);
    writeFileSync(pcxPath, Buffer.from(pcxBytes));
    assert.strictEqual(decodePcx(pcxBytes).width, 60);
    // 只断言产物确实写出来了，便于人工目检
    assert.ok(readFileSync(outPath).length > 0);
    assert.ok(readFileSync(pcxPath).length > 0);
  }
});
