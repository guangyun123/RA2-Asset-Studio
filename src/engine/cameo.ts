/**
 * Cameo（建造栏图标）制作
 *
 * RA2/YR 的建造栏图标规格（已验证）：
 *   - 画布 60×48，调色板 cameo.pal（SHPBuilder / SHPShellExt 里都有同一份）
 *   - art.ini 的 `Cameo=` 指向 SHP；Ares / Phobos 额外支持 `CameoPCX=` 指向 8 位 PCX
 *   - 透明只用「调色板索引 0」表达（cameo.pal 索引 0 = #0000FC 蓝色），
 *     SHP 帧头 transparent = 0；不透明像素不会落到索引 0，否则图标会被掏空
 *
 * 本模块把任意输入图整理成该规格：
 *
 *   裁掉透明边 → 等比缩放（最近邻，保住像素风）→ 60×48 居中
 *   → 可选底色 / 描边 → 量化到 cameo.pal → 输出 SHP 或 8 位 PCX
 *
 * 之所以自己构造 SHP 帧（而不是走 imagesToShp）：cameo 是固定尺寸的 UI 元素，
 * 帧必须是完整的 60×48（x=0,y=0,cx=60,cy=48）；imagesToShp 会按内容包围盒裁帧，
 * 一旦图标四周是透明，帧头偏移就会让图标在建造栏里错位。
 */
import { createImage, type RgbaImage } from '../formats/image';
import { encodePcx } from '../formats/pcx';
import type { Shp, ShpFrame } from '../formats/shp';
import type { Palette } from '../formats/pal';
import { rgbaToIndexed } from './sprite';
import { ensureRgbaPalette } from './render';

/** RA2/YR 建造栏图标的标准尺寸 */
export const CAMEO_WIDTH = 60;
export const CAMEO_HEIGHT = 48;

/** 缩放方式：contain=完整放进去（留边）、cover=填满（裁边）、stretch=拉伸变形 */
export type CameoFit = 'contain' | 'cover' | 'stretch';
/** 边框样式：none=无、line=1 像素实线、bevel=左上亮右下暗的斜面 */
export type CameoBorderStyle = 'none' | 'line' | 'bevel';
/** 垂直对齐（水平始终居中） */
export type CameoAlign = 'center' | 'top' | 'bottom';

export type Rgb = [number, number, number];

export interface CameoOptions {
  /** 画布宽，默认 60 */
  width?: number;
  /** 画布高，默认 48 */
  height?: number;
  /** 缩放方式，默认 contain */
  fit?: CameoFit;
  /** 内容四周留白（像素），默认 1；设为 0 时内容贴满画布 */
  padding?: number;
  /** 底色；null/省略 = 透明背景（只有主体） */
  bgColor?: Rgb | null;
  /** 边框样式，默认 none */
  border?: CameoBorderStyle;
  /** 边框基准色，默认 [0,0,0]；bevel 会用它派生亮/暗边 */
  borderColor?: Rgb;
  /** 垂直对齐，默认 center */
  align?: CameoAlign;
  /** 是否先裁掉透明边再缩放（默认 true，图标能放得更大） */
  trim?: boolean;
  /** alpha 低于该值视为透明，默认 128 */
  alphaThreshold?: number;
}

export interface CameoRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CameoLayout {
  /** 内容在画布中的位置与尺寸 */
  content: CameoRect;
  /** 内容相对原始输入的缩放倍数 */
  scale: number;
  /** 原始输入图尺寸 */
  source: { width: number; height: number };
  /** 裁掉透明边后的尺寸（未裁剪时等于原始尺寸） */
  trimmed: { width: number; height: number; x: number; y: number };
}

export interface CameoBuild {
  /** 成品画布（RGBA，宽高 = width/height） */
  image: RgbaImage;
  layout: CameoLayout;
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

function assertSize(w: number, h: number, what: string): void {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    throw new Error(`${what}尺寸非法: ${w}×${h}`);
  }
}

// ---------------------------------------------------------------------------
// 基础图像操作
// ---------------------------------------------------------------------------

/**
 * 最近邻缩放。
 *
 * 用像素中心采样（(dst + 0.5) * src / dst 取整），保证整数倍放大时每格完全一致，
 * 不会像双线性那样把像素风糊掉。
 */
export function resizeNearest(src: RgbaImage, width: number, height: number): RgbaImage {
  assertSize(width, height, '缩放');
  if (src.width === width && src.height === height) {
    return { width, height, rgba: src.rgba.slice() };
  }
  const out = new Uint8Array(width * height * 4);
  const xMap = new Int32Array(width);
  for (let x = 0; x < width; x++) {
    xMap[x] = Math.min(src.width - 1, Math.floor(((x + 0.5) * src.width) / width));
  }
  for (let y = 0; y < height; y++) {
    const sy = Math.min(src.height - 1, Math.floor(((y + 0.5) * src.height) / height));
    const srcRow = sy * src.width;
    const dstRow = y * width;
    for (let x = 0; x < width; x++) {
      const si = (srcRow + xMap[x]) * 4;
      const di = (dstRow + x) * 4;
      out[di] = src.rgba[si];
      out[di + 1] = src.rgba[si + 1];
      out[di + 2] = src.rgba[si + 2];
      out[di + 3] = src.rgba[si + 3];
    }
  }
  return { width, height, rgba: out };
}

/**
 * 裁掉四周的透明边（alpha < threshold 视为透明）。
 *
 * 只有四边真的存在透明像素时才裁剪；整幅不透明的图（比如第三方工具箱里的
 * 76×60 单位肖像）原样返回，避免把带背景的照片裁坏。
 */
export function trimTransparent(
  src: RgbaImage,
  alphaThreshold = 128
): { image: RgbaImage; box: CameoRect; changed: boolean } {
  const { width, height, rgba } = src;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (rgba[(y * width + x) * 4 + 3] >= alphaThreshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  // 整幅透明：保持原样，交给后续流程（量化后是空图标，但不会崩）
  if (maxX < 0) {
    return { image: { width, height, rgba: rgba.slice() }, box: { x: 0, y: 0, width, height }, changed: false };
  }
  const box: CameoRect = { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
  const full = box.x === 0 && box.y === 0 && box.width === width && box.height === height;
  if (full) {
    return { image: { width, height, rgba: rgba.slice() }, box, changed: false };
  }
  const out = new Uint8Array(box.width * box.height * 4);
  for (let y = 0; y < box.height; y++) {
    const srcOff = ((box.y + y) * width + box.x) * 4;
    out.set(rgba.subarray(srcOff, srcOff + box.width * 4), y * box.width * 4);
  }
  return { image: { width: box.width, height: box.height, rgba: out }, box, changed: true };
}

/** 不透明地铺一层底色（alpha 强制 255） */
function fillOpaque(dst: RgbaImage, color: Rgb): void {
  const [r, g, b] = color;
  for (let i = 0; i < dst.rgba.length; i += 4) {
    dst.rgba[i] = clampByte(r);
    dst.rgba[i + 1] = clampByte(g);
    dst.rgba[i + 2] = clampByte(b);
    dst.rgba[i + 3] = 255;
  }
}

/** 把 src 贴到 dst 的 (dx,dy)，跳过透明像素 */
function blit(dst: RgbaImage, src: RgbaImage, dx: number, dy: number, alphaThreshold: number): void {
  for (let y = 0; y < src.height; y++) {
    const ty = dy + y;
    if (ty < 0 || ty >= dst.height) continue;
    for (let x = 0; x < src.width; x++) {
      const tx = dx + x;
      if (tx < 0 || tx >= dst.width) continue;
      const si = (y * src.width + x) * 4;
      if (src.rgba[si + 3] < alphaThreshold) continue;
      const di = (ty * dst.width + tx) * 4;
      dst.rgba[di] = src.rgba[si];
      dst.rgba[di + 1] = src.rgba[si + 1];
      dst.rgba[di + 2] = src.rgba[si + 2];
      dst.rgba[di + 3] = src.rgba[si + 3];
    }
  }
}

/** 画边框（覆盖最外一圈像素，画在内容之上） */
function drawBorder(dst: RgbaImage, style: CameoBorderStyle, base: Rgb): void {
  if (style === 'none') return;
  const { width: w, height: h, rgba } = dst;
  const put = (x: number, y: number, r: number, g: number, b: number): void => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const o = (y * w + x) * 4;
    rgba[o] = clampByte(r);
    rgba[o + 1] = clampByte(g);
    rgba[o + 2] = clampByte(b);
    rgba[o + 3] = 255;
  };

  if (style === 'line') {
    for (let x = 0; x < w; x++) {
      put(x, 0, base[0], base[1], base[2]);
      put(x, h - 1, base[0], base[1], base[2]);
    }
    for (let y = 0; y < h; y++) {
      put(0, y, base[0], base[1], base[2]);
      put(w - 1, y, base[0], base[1], base[2]);
    }
    return;
  }

  // bevel：左上受光、右下背光，做出内凹/凸起的手感
  const light: Rgb = [base[0] + 70, base[1] + 70, base[2] + 70];
  const dark: Rgb = [base[0] - 40, base[1] - 40, base[2] - 40];
  for (let x = 0; x < w; x++) {
    put(x, 0, light[0], light[1], light[2]);
    put(x, h - 1, dark[0], dark[1], dark[2]);
  }
  for (let y = 0; y < h; y++) {
    put(0, y, light[0], light[1], light[2]);
    put(w - 1, y, dark[0], dark[1], dark[2]);
  }
  // 四角用折中色，避免出现突兀的两点高光/暗点
  const mid: Rgb = [base[0] + 15, base[1] + 15, base[2] + 15];
  put(0, 0, mid[0], mid[1], mid[2]);
  put(w - 1, 0, mid[0], mid[1], mid[2]);
  put(w - 1, h - 1, dark[0], dark[1], dark[2]);
  put(0, h - 1, dark[0], dark[1], dark[2]);
}

/**
 * 画面平均色（只统计不透明像素）。
 *
 * 用作 bevel 边框的基准色：单点取色会被高光/天空这类极端像素带偏，
 * 平均色在不同内容上都更稳，斜面也不会突兀。
 */
function averageColor(img: RgbaImage, alphaThreshold = 128): Rgb {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let i = 0; i < img.rgba.length; i += 4) {
    if (img.rgba[i + 3] < alphaThreshold) continue;
    r += img.rgba[i];
    g += img.rgba[i + 1];
    b += img.rgba[i + 2];
    n++;
  }
  if (n === 0) return [0, 0, 0];
  return [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
}

// ---------------------------------------------------------------------------
// 主流程：任意图 → cameo 画布
// ---------------------------------------------------------------------------

/**
 * 把输入图整理成 cameo 画布（只做几何与配色，不做量化）。
 *
 * 流程：裁透明边 → 按 fit 计算缩放 → 最近邻缩放 → 居中贴到 width×height 画布 → 底色 / 边框。
 */
export function buildCameo(src: RgbaImage, opts: CameoOptions = {}): CameoBuild {
  const width = Math.floor(opts.width ?? CAMEO_WIDTH);
  const height = Math.floor(opts.height ?? CAMEO_HEIGHT);
  assertSize(width, height, 'cameo 画布');
  const fit: CameoFit = opts.fit ?? 'contain';
  const alphaThreshold = opts.alphaThreshold ?? 128;
  const padding = Math.max(0, Math.min(Math.floor((Math.min(width, height) - 1) / 2), Math.floor(opts.padding ?? 1)));
  const align: CameoAlign = opts.align ?? 'center';

  const source = { width: src.width, height: src.height };
  let work: RgbaImage = src;
  let trimmedBox: CameoRect = { x: 0, y: 0, width: src.width, height: src.height };
  if (opts.trim !== false) {
    const t = trimTransparent(src, alphaThreshold);
    work = t.image;
    trimmedBox = t.box;
  }

  const availW = Math.max(1, width - padding * 2);
  const availH = Math.max(1, height - padding * 2);
  const srcW = Math.max(1, work.width);
  const srcH = Math.max(1, work.height);

  // 计算目标内容尺寸
  let contentW: number;
  let contentH: number;
  let scale: number;
  if (fit === 'stretch') {
    contentW = availW;
    contentH = availH;
    scale = Math.min(availW / srcW, availH / srcH);
  } else {
    const sx = availW / srcW;
    const sy = availH / srcH;
    scale = fit === 'cover' ? Math.max(sx, sy) : Math.min(sx, sy);
    // 至少保留 1 像素，避免极扁的图被压成 0
    contentW = Math.max(1, Math.min(availW, Math.round(srcW * scale)));
    contentH = Math.max(1, Math.min(availH, Math.round(srcH * scale)));
  }

  const scaled = resizeNearest(work, contentW, contentH);

  // cover：内容可能超出留白区，从中心裁一块 avail 大小的区域
  let cropped = scaled;
  if (fit === 'cover' && (scaled.width > availW || scaled.height > availH)) {
    const cw = Math.min(availW, scaled.width);
    const ch = Math.min(availH, scaled.height);
    const cx = Math.floor((scaled.width - cw) / 2);
    const cy = Math.floor((scaled.height - ch) / 2);
    const out = new Uint8Array(cw * ch * 4);
    for (let y = 0; y < ch; y++) {
      const off = ((cy + y) * scaled.width + cx) * 4;
      out.set(scaled.rgba.subarray(off, off + cw * 4), y * cw * 4);
    }
    cropped = { width: cw, height: ch, rgba: out };
  }

  // 居中 / 顶 / 底 对齐
  const dx = padding + Math.floor((availW - cropped.width) / 2);
  let dy: number;
  if (align === 'top') dy = padding;
  else if (align === 'bottom') dy = height - padding - cropped.height;
  else dy = padding + Math.floor((availH - cropped.height) / 2);

  const canvas = createImage(width, height, [0, 0, 0, 0]);
  const bg = opts.bgColor;
  if (bg) fillOpaque(canvas, bg);
  blit(canvas, cropped, dx, dy, alphaThreshold);

  const border = opts.border ?? 'none';
  if (border !== 'none') {
    // 边框基准色的取值优先级：
    //   line  → 指定色 ?? 纯黑（RA2 最常见的一圈黑描边，任何内容上都能分清边界）
    //   bevel → 指定色 ?? 底色 ?? 画面平均色（斜面从内容色调派生，不会出现死白/死黑）
    let base = opts.borderColor;
    if (!base) {
      base = border === 'line' ? [0, 0, 0] : bg ?? averageColor(canvas, alphaThreshold);
    }
    drawBorder(canvas, border, base);
  }

  return {
    image: canvas,
    layout: {
      content: { x: dx, y: dy, width: cropped.width, height: cropped.height },
      scale: Math.round(scale * 1000) / 1000,
      source,
      trimmed: { x: trimmedBox.x, y: trimmedBox.y, width: trimmedBox.width, height: trimmedBox.height },
    },
  };
}

// ---------------------------------------------------------------------------
// 量化与导出
// ---------------------------------------------------------------------------

function paletteBytes(palette: Uint8Array | Palette): Uint8Array {
  if (palette instanceof Uint8Array) return palette;
  return palette.raw;
}

/**
 * cameo 画布 → 调色板索引。
 *
 * 复用 sprite.rgbaToIndexed：它会跳过索引 0（透明色）参与最近色匹配，
 * 所以不透明像素不会误落到透明索引上。
 */
export function cameoToIndexed(img: RgbaImage, palette: Uint8Array | Palette, alphaThreshold = 128): Uint8Array {
  const lut = ensureRgbaPalette(paletteBytes(palette));
  return rgbaToIndexed(img, lut, { alphaThreshold });
}

export interface CameoShpOptions {
  /** SHP 压缩方式，默认 3（RLE-Zero，和原版 cameo 一致） */
  compression?: 0 | 1 | 2 | 3;
  /** 帧头透明索引，默认 0 */
  transparent?: number;
  alphaThreshold?: number;
}

/**
 * cameo 画布 → SHP（单帧，帧尺寸恒等于画布尺寸，x/y = 0）。
 *
 * 注意：不做包围盒裁剪。cameo 是固定尺寸 UI 元素，帧必须铺满 60×48。
 */
export function cameoToShp(
  img: RgbaImage,
  palette: Uint8Array | Palette,
  opts: CameoShpOptions = {}
): Shp {
  const compression = (opts.compression ?? 3) as 0 | 1 | 2 | 3;
  const pixels = cameoToIndexed(img, palette, opts.alphaThreshold ?? 128);
  const frame: ShpFrame = {
    header: {
      x: 0,
      y: 0,
      width: img.width,
      height: img.height,
      compression,
      transparent: opts.transparent ?? 0,
      zero: 0,
      dataOffset: 0,
    },
    pixels,
  };
  return { flag: 0, width: img.width, height: img.height, frames: [frame] };
}

/**
 * cameo 画布 → 8 位调色板 PCX（Ares/Phobos 的 CameoPCX= 用这个）。
 *
 * 先量化成索引，再把索引还原成调色板自身的颜色喂给 encodePcx：
 * 颜色与调色板项完全相等，PCX 内部再做最近色匹配必然命中同一个索引，
 * 这样 SHP 与 PCX 两条路线的像素保持一致。
 */
export function cameoToPcx(img: RgbaImage, palette: Uint8Array | Palette, alphaThreshold = 128): Uint8Array {
  const raw = paletteBytes(palette);
  const lut = ensureRgbaPalette(raw);
  const indices = rgbaToIndexed(img, lut, { alphaThreshold });
  const exact: RgbaImage = { width: img.width, height: img.height, rgba: new Uint8Array(img.width * img.height * 4) };
  for (let i = 0; i < indices.length; i++) {
    const idx = indices[i];
    const o = i * 4;
    exact.rgba[o] = lut[idx * 4];
    exact.rgba[o + 1] = lut[idx * 4 + 1];
    exact.rgba[o + 2] = lut[idx * 4 + 2];
    exact.rgba[o + 3] = idx === 0 ? 0 : 255;
  }
  return encodePcx(exact, { mode: 'palette', palette: raw, transparentIndex: 0 });
}

/** 统计一幅索引图用到的索引数与是否存在透明像素（用于日志/校验） */
export function indexedStats(indices: Uint8Array): { colors: number; transparent: number } {
  const used = new Uint8Array(256);
  let transparent = 0;
  for (let i = 0; i < indices.length; i++) {
    used[indices[i]] = 1;
    if (indices[i] === 0) transparent++;
  }
  let colors = 0;
  for (let i = 1; i < 256; i++) if (used[i]) colors++;
  return { colors, transparent };
}
