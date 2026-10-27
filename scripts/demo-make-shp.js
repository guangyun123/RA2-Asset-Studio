#!/usr/bin/env node
/**
 * 红警2 SHP 演示：程序化生成「紫色漩涡水波」动画
 *
 * 默认产物（500×500、90 帧）：
 *   out/demo/vortex.shp           90 帧、500×500、RLE-Zero 压缩的调色板索引图
 *   out/demo/vortex-preview.png   90 帧拼成 10×9 网格的预览图（从 SHP 读回后渲染）
 *
 * 也可通过参数生成旧规格（128×128、30 帧）备查：
 *   node scripts/demo-make-shp.js --size 128 --frames 30 \
 *        --shp out/demo/vortex-30f.shp --preview out/demo/vortex-30f-preview.png
 *
 * 颜色说明：
 *   unittem.pal 里没有紫罗兰/品红渐变（索引 0~15 与 204~255 只是 #fc00fc 透明占位色），
 *   真正的冷色渐变只有两条：80~95（淡蓝紫→深蓝紫）与 192~199（亮蓝紫→深蓝紫）。
 *   因此紫色系由「蓝紫族 192~199」+「淡白紫 82/80」+「白色 32」组成，
 *   视觉上是紫罗兰水波，且完全避开品红透明占位色。
 *
 * 算法（纯数学，可复现，无外部网络）：
 *   1. 极坐标 (r, θ)，r 归一化到 0..1；
 *   2. 三层对数螺旋叠加：phase = arms·θ + twist·r + logTwist·ln(r+0.1)，
 *      ln 项让中心天然多绕圈、外围圈距指数放大，即「中心紧密、外围松散」；
 *      线宽按「像素距离」控制（相位差 ÷ 相位梯度），并随画布尺寸等比放大；
 *   3. 加中心亮核，并乘 (1-r/0.96)^0.8 径向衰减，让边缘自然淡出；
 *   4. 确定性值噪声（坐标做种子，时间用 cos/sin 环形插值，保证不闪且首尾相接）；
 *   5. 软阈值 + Bayer 8×8 抖动：带间透明、边缘呈半透明渐隐；
 *   6. 亮度分级映射到 12 级紫色阶梯；
 *   7. 时间项统一用 t = frame/帧数，时间系数均为整数，最后一帧数学上等于第 0 帧。
 *
 * 用法：
 *   node scripts/demo-make-shp.js
 *   node scripts/demo-make-shp.js --size 128 --frames 30 --shp out/demo/vortex-30f.shp
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { saveShpFile, parseShpFile, frameToRgba } = require(path.join(ROOT, 'dist/src/formats/shp.js'));
const { parsePalFile, paletteToRgba, expand6to8 } = require(path.join(ROOT, 'dist/src/formats/pal.js'));
const { encodePngRgba } = require(path.join(ROOT, 'dist/src/mcp/png.js'));

// ---------- 命令行参数 ----------
function readArg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  if (i >= 0 && i + 1 < process.argv.length && !process.argv[i + 1].startsWith('--')) {
    return process.argv[i + 1];
  }
  return fallback;
}

const SIZE = Number(readArg('size', 500));
const FRAME_COUNT = Number(readArg('frames', 90));

if (!Number.isInteger(SIZE) || SIZE < 16 || SIZE > 2048) {
  throw new Error(`尺寸非法: ${SIZE}（应为 16..2048 的整数）`);
}
if (!Number.isInteger(FRAME_COUNT) || FRAME_COUNT < 1 || FRAME_COUNT > 2000) {
  throw new Error(`帧数非法: ${FRAME_COUNT}（应为 1..2000 的整数）`);
}

const PALETTE_PATH = path.join(ROOT, 'test/fixtures/unittem.pal');
const SHP_PATH = path.resolve(ROOT, readArg('shp', 'out/demo/vortex.shp'));
const PREVIEW_PATH = path.resolve(ROOT, readArg('preview', 'out/demo/vortex-preview.png'));
const OUT_DIR = path.dirname(SHP_PATH);
const PREVIEW_DIR = path.dirname(PREVIEW_PATH);
const OUT_SIZE_MB_LIMIT = 8; // 游戏对单个 SHP 的大小参考上限

// ---------- 基本参数 ----------
const CENTER = (SIZE - 1) / 2;             // 几何中心
const RADIUS_MAX = SIZE / 2;               // 归一化半径的上限
const TAU = Math.PI * 2;
const PIXEL_SCALE = SIZE / 128;            // 相对于 128 画布的线宽缩放
const PREVIEW_SCALE = SIZE >= 400 ? 2 : 1; // 预览每格缩小倍数（500→250，128→128）
const PREVIEW_CELL = Math.floor(SIZE / PREVIEW_SCALE);
const FONT_SCALE = PREVIEW_CELL >= 200 ? 3 : 2;

// ---------- 紫色索引阶梯（暗紫 → 亮紫 → 灰紫 → 白紫 → 白） ----------
// 199..192 是 unittem.pal 自带的 8 级蓝紫渐变；82/80 是淡白紫；32 是纯白高光。
const PURPLE_CHAIN = [199, 198, 197, 196, 195, 194, 193, 192, 82, 80, 32];

// ---------- 螺旋带参数 ----------
// 用对数螺旋：phase = arms·θ + twist·r + logTwist·ln(r+0.1)
// 对数项让中心天然多绕几圈、外围圈距指数放大，正好是「中心紧密、外围松散」。
// 线宽按「像素距离」控制（相位差 ÷ 相位梯度），再乘以画布缩放，保证 500 画布下视觉密度与 128 一致。
// arms    : 旋臂数量
// twist   : 线性径向项（小幅修正）
// logTwist: 对数螺旋强度（中心绕圈数的来源）
// widthPx : 128 画布下的线半宽（像素），实际使用时乘 PIXEL_SCALE
// amp     : 叠加权重（递减）
// time    : 每帧相移倍数（必须为整数，保证整段动画循环闭合）
// phase   : 固定相位，让各层错开
const SPIRAL_LAYERS = [
  { arms: 5, twist: 0.6, logTwist: 11.0, widthPx: 3.0, amp: 1.0, time: -5, phase: 0.0 },
  { arms: 4, twist: -0.4, logTwist: -6.0, widthPx: 2.2, amp: 0.4, time: 3, phase: 2.1 },
  { arms: 10, twist: 0.3, logTwist: 14.0, widthPx: 1.2, amp: 0.15, time: -5, phase: 4.0 },
];

// Bayer 8×8 有序抖动矩阵（0..63），用于打散色阶断层、做边缘半透明渐隐
const BAYER8 = [
  [0, 32, 8, 40, 2, 34, 10, 42],
  [48, 16, 56, 24, 50, 18, 58, 26],
  [12, 44, 4, 36, 14, 46, 6, 38],
  [60, 28, 52, 20, 62, 30, 54, 22],
  [3, 35, 11, 43, 1, 33, 9, 41],
  [51, 19, 59, 27, 49, 17, 57, 25],
  [15, 47, 7, 39, 13, 45, 5, 37],
  [63, 31, 55, 23, 61, 29, 53, 21],
];

// ---------- 数学工具 ----------
function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** 平滑阶跃：x 在 [e0, e1] 之间平滑过渡到 0..1 */
function smoothstep(e0, e1, x) {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

/** 32 位整数散列，返回 0..1 的确定性伪随机数（坐标作种子） */
function hash2(ix, iy) {
  let h = Math.imul(ix | 0, 374761393) + Math.imul(iy | 0, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = (h ^ (h >>> 16)) >>> 0;
  return h / 4294967295;
}

/** 二维值噪声：网格散列 + 双线性 + smoothstep 插值，输出 0..1 */
function valueNoise(x, y) {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const a = hash2(x0, y0);
  const b = hash2(x0 + 1, y0);
  const c = hash2(x0, y0 + 1);
  const d = hash2(x0 + 1, y0 + 1);
  const top = a + (b - a) * sx;
  const bottom = c + (d - c) * sx;
  return top + (bottom - top) * sy;
}

// ---------- 每像素几何与噪声预计算（与帧无关，只算一次） ----------
const PIXEL_COUNT = SIZE * SIZE;
const RADII = new Float32Array(PIXEL_COUNT);      // 归一化半径 r
const ANGLES = new Float32Array(PIXEL_COUNT);     // 极角 θ
const LOG_RADII = new Float32Array(PIXEL_COUNT);  // ln(r+0.1)
const NOISE_A = new Float32Array(PIXEL_COUNT);    // 低频值噪声
const NOISE_B = new Float32Array(PIXEL_COUNT);    // 高频值噪声

function prepareGeometry() {
  // 噪声频率随画布缩放，保证 500 画布下的噪声颗粒尺度与 128 一致
  const freqA = 0.075 * (128 / SIZE);
  const freqB = 0.17 * (128 / SIZE);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const i = y * SIZE + x;
      const dx = x - CENTER;
      const dy = y - CENTER;
      const r = Math.sqrt(dx * dx + dy * dy) / RADIUS_MAX;
      RADII[i] = r;
      ANGLES[i] = Math.atan2(dy, dx);
      LOG_RADII[i] = Math.log(r + 0.1);
      NOISE_A[i] = valueNoise(x * freqA + 3.1, y * freqA + 7.7);
      NOISE_B[i] = valueNoise(x * freqB + 13.3, y * freqB + 21.9);
    }
  }
}

// ---------- 单帧生成 ----------
/**
 * 生成第 frameIndex 帧的调色板索引像素（SIZE×SIZE）
 * 时间统一用 t = frameIndex / FRAME_COUNT，保证整段动画严格循环。
 */
function buildFramePixels(frameIndex) {
  const t = frameIndex / FRAME_COUNT;
  const phaseT = TAU * t;
  const pixels = new Uint8Array(PIXEL_COUNT);

  // 噪声的时间插值权重：cos/sin 在 t=0 与 t=1 完全一致，且每帧连续变化（不闪烁）
  const noiseTimeA = Math.cos(phaseT);
  const noiseTimeB = Math.sin(phaseT);

  const lastLevel = PURPLE_CHAIN.length - 1;

  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const i = y * SIZE + x;
      const r = RADII[i];

      // 圆外一律透明（漩涡是圆形）
      if (r >= 1) continue;

      const theta = ANGLES[i];
      const logR = LOG_RADII[i];

      // 1) 多层螺旋带：主带 + 反向次带 + 细纹，权重递减
      let field = 0;
      for (let w = 0; w < SPIRAL_LAYERS.length; w++) {
        const layer = SPIRAL_LAYERS[w];
        const phase = layer.arms * theta
          + layer.twist * r
          + layer.logTwist * logR
          + layer.time * phaseT
          + layer.phase;
        // 到最近一条带中心（cos 峰，phase = 2πn）的相位差，归一到 -π..π
        let dphase = phase % TAU;
        if (dphase > Math.PI) dphase -= TAU;
        if (dphase < -Math.PI) dphase += TAU;
        // 相位梯度近似：θ 方向 arms/r，径向 twist + logTwist/(r+0.1)
        // 用梯度把相位差换算成像素距离，中心绕圈密、外围线更细
        const gradTheta = layer.arms / Math.max(r, 0.08);
        const gradR = layer.twist + layer.logTwist / (r + 0.1);
        const grad = Math.min(Math.sqrt(gradTheta * gradTheta + gradR * gradR), 22);
        const distPx = Math.abs(dphase) / grad * RADIUS_MAX;
        // 线宽随画布尺寸等比放大，让 500×500 下的视觉密度与 128×128 接近
        const widthPx = layer.widthPx * PIXEL_SCALE * (1 - 0.15 * r);
        const band = Math.exp(-0.5 * Math.pow(distPx / widthPx, 2)) * layer.amp;
        if (w === 0) {
          field = band;
        } else {
          field = 1 - (1 - field) * (1 - band);
        }
      }

      // 2) 径向水波：沿半径的明暗涟漪，像向外传播的水波
      const ripple = 0.5 + 0.5 * Math.sin(26 * r - phaseT * 2 + 0.7);
      field *= 0.82 + 0.24 * ripple;

      // 3) 确定性噪声：轻微调制亮度，时间上做环形插值（不闪且首尾相接）
      const nA = NOISE_A[i];
      const nB = NOISE_B[i];
      const noise = 0.5 + 0.5 * ((nA - 0.5) * 0.85 * noiseTimeA + (nB - 0.5) * 0.55 * noiseTimeB) * 1.7;
      field *= 0.95 + 0.08 * noise;

      // 4) 中心亮核：漩涡眼更紧凑、更亮
      const core = Math.exp(-Math.pow(r / 0.17, 2)) * 0.3;
      field = Math.min(1, field + core);

      // 5) 软阈值：只保留带脊，带间透明
      let brightness = smoothstep(0.2, 0.85, field);

      // 6) 径向衰减：中心密而亮，外围松而淡；0.96 之外完全淡出，避免硬圆边
      brightness *= Math.pow(Math.max(0, 1 - r / 0.96), 0.8);

      // 7) 用 Bayer 抖动做边缘半透明渐隐：过暗就透明，避免硬切锯齿
      const dither = (BAYER8[y & 7][x & 7] + 0.5) / 64 - 0.5;
      if (brightness < 0.14 + dither * 0.03) continue;

      // 8) 亮度分级（gamma 提亮中间调，让紫色更通透）+ 抖动打散色阶
      const level = Math.pow(brightness, 0.82) * lastLevel;
      let li = Math.round(level + dither * 0.25);
      if (li < 0) li = 0;
      if (li > lastLevel) li = lastLevel;

      pixels[i] = PURPLE_CHAIN[li];
    }
  }

  return pixels;
}

// ---------- 帧数据构造 ----------
function buildShpFrames() {
  const frames = [];
  for (let f = 0; f < FRAME_COUNT; f++) {
    frames.push({
      header: {
        // 整幅画布即一帧，偏移为 0
        x: 0,
        y: 0,
        width: SIZE,
        height: SIZE,
        compression: 3, // RLE-Zero（saveShpFile 会按实际编码重写该字段）
        transparent: 0, // 与 ECM.shp / sqdg_w.shp 等真实样本一致
        zero: 0,
        dataOffset: 0,
      },
      pixels: buildFramePixels(f),
    });
  }
  return frames;
}

// ---------- 预览图（网格） ----------
const DIGIT_FONT = {
  0: ['111', '101', '101', '101', '111'],
  1: ['010', '110', '010', '010', '111'],
  2: ['111', '001', '111', '100', '111'],
  3: ['111', '001', '111', '001', '111'],
  4: ['101', '101', '111', '001', '001'],
  5: ['111', '100', '111', '001', '111'],
  6: ['111', '100', '111', '101', '111'],
  7: ['111', '001', '010', '010', '010'],
  8: ['111', '101', '111', '101', '111'],
  9: ['111', '101', '111', '001', '111'],
};

/** 在画布上写一个像素（带边界检查） */
function putPixel(canvas, canvasWidth, canvasHeight, x, y, color) {
  if (x < 0 || y < 0 || x >= canvasWidth || y >= canvasHeight) return;
  const off = (y * canvasWidth + x) * 4;
  canvas[off] = color[0];
  canvas[off + 1] = color[1];
  canvas[off + 2] = color[2];
  canvas[off + 3] = color[3] === undefined ? 255 : color[3];
}

/** 用 3×5 点阵绘制数字（放大 FONT_SCALE 倍） */
function drawNumber(canvas, canvasWidth, canvasHeight, x, y, value, color) {
  const text = String(value);
  let cursor = x;
  for (let i = 0; i < text.length; i++) {
    const glyph = DIGIT_FONT[text[i]];
    for (let gy = 0; gy < 5; gy++) {
      for (let gx = 0; gx < 3; gx++) {
        if (glyph[gy][gx] !== '1') continue;
        for (let sy = 0; sy < FONT_SCALE; sy++) {
          for (let sx = 0; sx < FONT_SCALE; sx++) {
            putPixel(canvas, canvasWidth, canvasHeight,
              cursor + gx * FONT_SCALE + sx, y + gy * FONT_SCALE + sy, color);
          }
        }
      }
    }
    cursor += 3 * FONT_SCALE + 2;
  }
}

/**
 * 把一帧缩小到预览尺寸（盒式平均，透明度按覆盖率判定）
 * 返回 { width, height, rgba }
 */
function downscaleFrame(frame, paletteRgba, scale) {
  const srcW = frame.header.width;
  const srcH = frame.header.height;
  const dstW = Math.floor(srcW / scale);
  const dstH = Math.floor(srcH / scale);
  const src = frameToRgba(frame, paletteRgba);
  const dst = new Uint8Array(dstW * dstH * 4);
  const area = scale * scale;
  const need = Math.ceil(area / 2); // 覆盖率 ≥50% 才画
  for (let y = 0; y < dstH; y++) {
    for (let x = 0; x < dstW; x++) {
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let count = 0;
      for (let sy = 0; sy < scale; sy++) {
        for (let sx = 0; sx < scale; sx++) {
          const off = ((y * scale + sy) * srcW + (x * scale + sx)) * 4;
          if (src[off + 3] === 0) continue;
          rSum += src[off];
          gSum += src[off + 1];
          bSum += src[off + 2];
          count++;
        }
      }
      if (count < need) continue;
      const off = (y * dstW + x) * 4;
      dst[off] = Math.round(rSum / count);
      dst[off + 1] = Math.round(gSum / count);
      dst[off + 2] = Math.round(bSum / count);
      dst[off + 3] = 255;
    }
  }
  return { width: dstW, height: dstH, rgba: dst };
}

/** 从磁盘读回的 SHP 渲染成网格预览 PNG */
function renderPreview(shp, paletteRgba) {
  const COLS = Math.ceil(Math.sqrt(FRAME_COUNT));
  const ROWS = Math.ceil(FRAME_COUNT / COLS);
  const GAP = PREVIEW_CELL >= 200 ? 6 : 4;
  const MARGIN = PREVIEW_CELL >= 200 ? 10 : 8;
  const W = COLS * PREVIEW_CELL + (COLS - 1) * GAP + MARGIN * 2;
  const H = ROWS * PREVIEW_CELL + (ROWS - 1) * GAP + MARGIN * 2;
  const canvas = new Uint8Array(W * H * 4);

  // 整体背景（深色，衬托紫色）
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      putPixel(canvas, W, H, x, y, [14, 14, 22, 255]);
    }
  }

  for (let i = 0; i < shp.frames.length; i++) {
    const col = i % COLS;
    const row = Math.floor(i / COLS);
    const ox = MARGIN + col * (PREVIEW_CELL + GAP);
    const oy = MARGIN + row * (PREVIEW_CELL + GAP);

    // 格子内先铺淡棋盘，代表透明区域
    for (let y = 0; y < PREVIEW_CELL; y++) {
      for (let x = 0; x < PREVIEW_CELL; x++) {
        const light = ((x >> 4) + (y >> 4)) & 1;
        putPixel(canvas, W, H, ox + x, oy + y, light ? [30, 30, 30, 255] : [25, 25, 25, 255]);
      }
    }

    // 缩小后的帧像素（盒式平均，保留透明度信息）
    const cell = downscaleFrame(shp.frames[i], paletteRgba, PREVIEW_SCALE);
    for (let y = 0; y < cell.height; y++) {
      for (let x = 0; x < cell.width; x++) {
        const off = (y * cell.width + x) * 4;
        if (cell.rgba[off + 3] === 0) continue; // 透明像素保留棋盘
        putPixel(canvas, W, H, ox + x, oy + y,
          [cell.rgba[off], cell.rgba[off + 1], cell.rgba[off + 2], 255]);
      }
    }

    // 帧号（左上角）
    drawNumber(canvas, W, H, ox + 4, oy + 4, i, [214, 214, 236, 255]);
  }

  fs.writeFileSync(PREVIEW_PATH, encodePngRgba(W, H, canvas));
  return { width: W, height: H, cols: COLS, rows: ROWS, cell: PREVIEW_CELL };
}

// ---------- 调色板紫色索引检查 ----------
function describeIndex(pal, index) {
  const [r, g, b] = pal.rgb6[index];
  const R = expand6to8(r);
  const G = expand6to8(g);
  const B = expand6to8(b);
  const hex = '#' + [R, G, B].map((v) => v.toString(16).padStart(2, '0')).join('');
  return { index, R, G, B, hex };
}

/** 校验所选索引确实属于蓝紫/白紫，且没有误用纯品红透明占位色 */
function validatePurpleChain(pal) {
  const magenta = (c) => c.R >= 240 && c.G <= 16 && c.B >= 240;
  const purpleOk = (c) => {
    const blueViolet = c.B - Math.max(c.R, c.G) >= 20 && Math.abs(c.R - c.G) <= 8;
    const nearWhite = Math.min(c.R, c.G, c.B) >= 180 && Math.max(c.R, c.G, c.B) - Math.min(c.R, c.G, c.B) <= 44;
    return blueViolet || nearWhite;
  };
  for (const idx of PURPLE_CHAIN) {
    const c = describeIndex(pal, idx);
    if (magenta(c)) throw new Error(`索引 ${idx} 是纯品红透明占位色，不能用于绘制`);
    if (!purpleOk(c)) throw new Error(`索引 ${idx} (${c.hex}) 不属于紫色/白紫范围`);
  }
}

/** 扫描调色板，列出所有可用的蓝紫/白紫候选，供报告与调参 */
function findPurpleCandidates(pal) {
  const list = [];
  for (let i = 1; i < 256; i++) {
    const c = describeIndex(pal, i);
    if (c.R >= 240 && c.G <= 16 && c.B >= 240) continue; // 品红透明占位
    if (c.R >= 150 && c.G <= 32 && c.B <= 32) continue;  // 纯红
    const blueViolet = c.B - Math.max(c.R, c.G) >= 20 && Math.abs(c.R - c.G) <= 8;
    const nearWhite = Math.min(c.R, c.G, c.B) >= 180 && Math.max(c.R, c.G, c.B) - Math.min(c.R, c.G, c.B) <= 44;
    if (!blueViolet && !nearWhite) continue;
    list.push({ ...c, lum: 0.299 * c.R + 0.587 * c.G + 0.114 * c.B });
  }
  list.sort((a, b) => a.lum - b.lum);
  return list;
}

// ---------- 主流程 ----------
function main() {
  const startedAt = Date.now();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.mkdirSync(PREVIEW_DIR, { recursive: true });

  // 1) 读取调色板并校验紫色索引
  const pal = parsePalFile(PALETTE_PATH);
  validatePurpleChain(pal);
  const purpleInfo = PURPLE_CHAIN.map((idx) => describeIndex(pal, idx));
  const candidates = findPurpleCandidates(pal);

  // 2) 预计算每像素几何与噪声
  const geomStart = Date.now();
  prepareGeometry();
  const geomMs = Date.now() - geomStart;

  // 3) 生成所有帧并写盘
  const genStart = Date.now();
  const frames = buildShpFrames();
  const genMs = Date.now() - genStart;

  const saveStart = Date.now();
  saveShpFile(SHP_PATH, { flag: 0, width: SIZE, height: SIZE, frames }, { compression: 3 });
  const saveMs = Date.now() - saveStart;
  const fileSize = fs.statSync(SHP_PATH).size;
  const fileSizeMB = fileSize / (1024 * 1024);

  // 4) 从磁盘读回校验（这是交付门槛）
  const shp = parseShpFile(SHP_PATH);
  if (shp.width !== SIZE || shp.height !== SIZE) {
    throw new Error(`尺寸错误：${shp.width}x${shp.height}，应为 ${SIZE}x${SIZE}`);
  }
  if (shp.frames.length !== FRAME_COUNT) {
    throw new Error(`帧数错误：${shp.frames.length}，应为 ${FRAME_COUNT}`);
  }

  const opaqueCounts = [];
  const histogram = new Map();
  const allowed = new Set(PURPLE_CHAIN);
  for (let i = 0; i < shp.frames.length; i++) {
    const frame = shp.frames[i];
    if (frame.header.width !== SIZE || frame.header.height !== SIZE) {
      throw new Error(`第 ${i} 帧尺寸错误：${frame.header.width}x${frame.header.height}`);
    }
    let opaque = 0;
    for (let k = 0; k < frame.pixels.length; k++) {
      const idx = frame.pixels[k];
      if (idx === 0) continue;
      opaque++;
      histogram.set(idx, (histogram.get(idx) || 0) + 1);
      if (!allowed.has(idx)) throw new Error(`第 ${i} 帧出现非紫色索引 ${idx}`);
    }
    opaqueCounts.push(opaque);
    if (opaque <= 500) throw new Error(`第 ${i} 帧非透明像素只有 ${opaque}，要求 > 500`);
  }

  // 5) 平滑循环校验：最后一帧→第 0 帧的差异应与其他相邻帧差异同量级
  const diffs = [];
  for (let i = 0; i < shp.frames.length; i++) {
    const a = shp.frames[i].pixels;
    const b = shp.frames[(i + 1) % shp.frames.length].pixels;
    let changed = 0;
    for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) changed++;
    diffs.push(changed);
  }
  const seam = diffs[diffs.length - 1];           // 末帧 → 第 0 帧
  const innerDiffs = diffs.slice(0, -1);          // 其余相邻差
  const innerAvg = innerDiffs.reduce((s, v) => s + v, 0) / innerDiffs.length;
  const innerMax = Math.max(...innerDiffs);
  const innerMin = Math.min(...innerDiffs);
  if (seam > innerMax * 1.6 + 50) {
    throw new Error(`循环不闭合：接缝差异 ${seam} 远大于相邻帧最大差异 ${innerMax}`);
  }

  // 6) 生成预览图（从刚读回的 shp 渲染，验证所见即所得）
  const previewStart = Date.now();
  const preview = renderPreview(shp, paletteToRgba(pal));
  const previewMs = Date.now() - previewStart;
  const previewBytes = fs.statSync(PREVIEW_PATH).size;

  // 7) 输出报告
  const minOpaque = Math.min(...opaqueCounts);
  const maxOpaque = Math.max(...opaqueCounts);
  const avgOpaque = opaqueCounts.reduce((s, v) => s + v, 0) / opaqueCounts.length;
  const totalPixels = SIZE * SIZE;

  console.log('========== 紫色漩涡 SHP 生成完成 ==========');
  console.log(`SHP 文件      : ${SHP_PATH}`);
  console.log(`文件大小      : ${(fileSize / 1024).toFixed(1)} KB（${fileSizeMB.toFixed(2)} MB）`);
  if (fileSizeMB > OUT_SIZE_MB_LIMIT) {
    console.log(`⚠ 警告：文件超过 ${OUT_SIZE_MB_LIMIT} MB（游戏对 SHP 大小有上限）`);
  }
  console.log(`画布/帧尺寸   : ${shp.width} × ${shp.height}`);
  console.log(`帧数          : ${shp.frames.length}`);
  console.log(`压缩方式      : ${shp.frames[0].header.compression}（RLE-Zero）`);
  console.log(`透明色字段    : 0x${shp.frames[0].header.transparent.toString(16).padStart(8, '0')}`);
  console.log(`每帧非透明像素: 最少 ${minOpaque}，最多 ${maxOpaque}，平均 ${avgOpaque.toFixed(1)}`
    + `（占 ${(avgOpaque / totalPixels * 100).toFixed(1)}%）`);
  console.log(`紫色索引阶梯  : ${purpleInfo.map((c) => `${c.index}(${c.hex})`).join(' → ')}`);
  console.log(`候选紫色索引  : 共 ${candidates.length} 个（蓝紫 + 白紫，已排除纯品红占位区）`);
  console.log(`循环校验      : 末帧→0 差异 ${seam}；普通相邻帧差异 最小 ${innerMin} / 平均 ${innerAvg.toFixed(1)} / 最大 ${innerMax}`);
  console.log('索引使用量    :');
  for (const idx of PURPLE_CHAIN) {
    const count = histogram.get(idx) || 0;
    const info = purpleInfo.find((c) => c.index === idx);
    console.log(`  ${String(idx).padStart(3)} ${info.hex}  占比 ${(count / (totalPixels * FRAME_COUNT) * 100).toFixed(2)}%`);
  }
  console.log(`预览图        : ${PREVIEW_PATH}`);
  console.log(`                ${preview.width}×${preview.height}，${preview.cols}×${preview.rows} 网格，每格 ${preview.cell}px，${(previewBytes / 1024).toFixed(1)} KB`);
  console.log(`耗时          : 总 ${Date.now() - startedAt} ms（预计算 ${geomMs} / 生成 ${genMs} / 写盘 ${saveMs} / 预览 ${previewMs}）`);
  console.log('===========================================');
}

main();
