# 图像 IO 与 SHP 导入导出（实现笔记）

> 模块：`src/formats/image.ts`（PNG/BMP/TGA + 统一入口）、`src/formats/pcx.ts`（PCX）、
> `src/engine/shp-io.ts`（SHP ↔ 图片序列、调色板生成）。
> 测试：`test/image.test.ts`（25 项全部通过）。
> 本文记录实现要点、接口契约与已知限制，供 Web UI / MCP / 渲染器复用。

---

## 1. 统一接口

```ts
export interface RgbaImage { width: number; height: number; rgba: Uint8Array } // rgba 非预乘
export function decodeImage(buf: Uint8Array, options?: { format?: ImageFormat | string; verifyCrc?: boolean }): RgbaImage
export function detectImageFormat(buf: Uint8Array, hint?: string): ImageFormat // 'png' | 'bmp' | 'tga' | 'pcx'
export function encodePng(img: RgbaImage, options?: { filter?: 'auto' | 0|1|2|3|4; level?: number }): Uint8Array
export function encodePngRgba(width: number, height: number, rgba: Uint8Array, options?): Uint8Array
export function decodePng(buf: Uint8Array, options?: { verifyCrc?: boolean }): RgbaImage
export function encodeBmp(img: RgbaImage, options?: { bits?: 24 | 32 }): Uint8Array
export function decodeBmp(buf: Uint8Array): RgbaImage
export function encodeTga(img: RgbaImage, options?: { bits?: 24 | 32; rle?: boolean }): Uint8Array
export function decodeTga(buf: Uint8Array): RgbaImage
export function readImageFile(path: string): RgbaImage
export function createImage(width, height, fill?: [r,g,b,a] | number): RgbaImage
export function blitImage(dst, src, dx, dy, options?: { skipTransparent?: boolean }): void
export function cropImage(img, x, y, width, height): RgbaImage
export function crc32(data: Uint8Array, seed?: number): number
export function normalizePaletteRgba(palette: Uint8Array): Uint8Array // 768 PAL raw 或 1024 LUT → 1024 LUT
```

`RgbaImage.rgba` 恒为 `width * height * 4` 字节，未预乘 alpha。

---

## 2. PNG 实现要点

### 2.1 CRC32（自写）
标准多项式 `0xEDB88320`，初始值/结尾取反：

```
crc = 0xFFFFFFFF
for byte: crc = table[(crc ^ byte) & 0xFF] ^ (crc >>> 8)
return (crc ^ 0xFFFFFFFF) >>> 0
```

自检：`crc32("123456789") === 0xCBF43926`（测试断言）。PNG chunk 的 CRC 覆盖 **chunk type + data**。

### 2.2 编码
- 输出 8 位 RGBA（color type 6），块顺序 IHDR → IDAT → IEND。
- `zlib.deflateSync`，默认 level 9（可配置）。
- 每行过滤器 **自适应**：依次计算 0..4 的过滤结果，取 `sum(abs(signed_byte))` 最小者。
  强制 `options.filter` 可指定单个过滤器（测试覆盖全部 5 种）。

过滤器公式（`bpp` = 每像素字节数；8 位 RGBA 时为 4）：
| 类型 | 名称 | 预测值 |
|---|---|---|
| 0 | None | 0 |
| 1 | Sub | left |
| 2 | Up | up |
| 3 | Average | floor((left + up) / 2) |
| 4 | Paeth | 最接近 `left + up - upLeft` 的邻居 |

Paeth 判定顺序必须是 `pa <= pb && pa <= pc` → left，`pb <= pc` → up，否则 upLeft。

### 2.3 解码
- 支持位深 **1/2/4/8/16** 与颜色类型：
  - 0 灰度（含 1/2/4 位解包与 `v*255/max` 缩放；16 位取高字节）
  - 2 RGB（8/16 位，支持 tRNS 透明色）
  - 3 调色板（PLTE，可选 tRNS 每索引 alpha）
  - 4 灰度 + alpha
  - 6 RGBA
- 过滤器还原必须使用 **原始上一行**（不是过滤后的行）；`bpp = max(1, ceil(channels*bitDepth/8))`，
  对 1/2/4 位图 `bpp = 1`。
- 行字节数 `stride = ceil(width * channels * bitDepth / 8)`。
- 16 位降 8 位：取高字节（对素材用途足够）。
- `verifyCrc` 默认 **true**；外部工具生成的坏 CRC 可传 `false`。
- 不支持 Adam7 隔行（抛 `暂不支持 Adam7 隔行 PNG`）；不支持未知 critical chunk。
- 位深<8 的样本按 MSB 优先解包（`shift = 8 - bitDepth * ((x % perByte) + 1)`）。

### 2.4 限制
- 只写 8 位 RGBA；不写灰度/调色板 PNG（素材导出统一保留 alpha 最简单）。
- 不处理 gamma/iCCP/EXIF 等辅助块（跳过）。
- 不写 Adam7。

---

## 3. BMP

| 方向 | 支持 |
|---|---|
| 写 | 24 位（丢 alpha）/ 32 位（保留 alpha），BI_RGB，bottom-up，行 4 字节对齐 |
| 读 | 1/4/8 位调色板（BGR0 → RGBA；第 4 字节若全 0 视为不透明）、16 位（BI_RGB 555 / BI_BITFIELDS 掩码）、24/32 位、top-down（负高度） |

- 32 位 BI_RGB 的 alpha 常被旧工具写 0：解码后若**整图 alpha 全 0**，统一改为 255。
- 不支持 RLE4/RLE8/JPEG/PNG 压缩 BMP（抛明确错误）。
- 调色板读取上限为 `min(buf.length, offBits)`，避免把像素数据当调色板。

---

## 4. TGA

| 方向 | 支持 |
|---|---|
| 写 | 24/32 位真彩，未压缩（type 2）或 RLE（type 10），top-down，`imageDescriptor` 带 alpha 位数 |
| 读 | type 1/2/3/9/10/11：调色板（15/16/24/32 项）、真彩（15/16/24/32）、灰度（8/16），未压缩 + RLE |

- 像素字节序为 BGR(A)；origin 位 `0x20`（top-down）、`0x10`（right-to-left）都支持。
- 16 位真彩按 A1R5G5B5 解；15 位无 alpha。
- 16 位灰度 = 高字节灰度 + 低字节 alpha。
- RLE 包：`0x80|(count-1)` 表示重复包，`count-1` 表示原始包；原包/重复包都必须做越界检查。

---

## 5. PCX

- 头 128 字节；图像数据为全文件 RLE 流（跨行/跨平面连续）。
- 支持 8 位调色板（planes=1, bpp=8，文件尾 `0x0C + 768` 字节；无尾表时回退头部 16 色）
  与 24 位真彩（planes=3 bpp=8 平面分离；兼容 planes=1 bpp=24 交错）。
- 编码 8 位时透明像素写 `transparentIndex`（默认 0），颜色量化用 6 位 RGB 缓存 + 最近色搜索。
- 解码结果默认全不透明（PCX 无 alpha）；需要透明底时传 `{ transparentIndex: 0 }`。
- 明确拒绝 1/2/4 位、16 色 EGA、4 平面等旧变体。
- `bytesPerLine` 必须 ≥ width；编码默认向偶数取整。

---

## 6. SHP 导入导出链路

### 6.1 导出

```ts
exportShpFramesToPng(shp: Shp, palette: Uint8Array, outDir: string, options?): {
  files: string[];
  metadataFile?: string;
  metadata: ShpFramesMetadata;
}
```

- `palette`：768 字节 PAL raw（6 位分量，`v << 2` 显示）、1024 字节 RGBA LUT 或 `Palette` 对象。
- 默认每帧输出 `cx×cy` 的 PNG（帧区域，索引 0 透明）；`canvas: true` 输出 `width×height` 整画布。
- 文件名 `frame_0000.png`（`prefix` 可改，序号 4 位）。
- 默认写 `frames.json`：

```jsonc
{
  "version": 1,
  "canvas": false,          // PNG 是帧图还是整画布
  "width": 42, "height": 20, // 原 SHP 画布
  "flag": 0,
  "frameCount": 1,
  "frames": [{ "file": "frame_0000.png", "x": 0, "y": 0, "width": 26, "height": 9, "compression": 3 }]
}
```

### 6.2 导入

```ts
importImagesToShp(images: RgbaImage[], options?): Shp
```

- 逐帧求 `alpha >= alphaThreshold`（默认 128）的包围盒 → `cx/cy`；包围盒在输入图中的位置 → `x/y`；
  `trim: false` 时整图作为帧（`x/y = 0`）。
- 颜色量化到调色板最近色；透明像素写索引 0（SHP 约定）。
- 未提供 `palette` 时用 `buildPaletteFromImages` 生成；`buildPalette: false` 则报错。
- 画布尺寸 = `max(显式 width/height, 所有帧 x+cx / y+cy, 1)`，保证帧不越界。
- 全透明帧退化成 1×1 全零帧（避免 0 尺寸帧）。
- 所有 `x/y/cx/cy/width/height` 都会做 u16 范围检查。

`importPngFramesFromDir(dir, options?)` 会读取 `frames.json`：
- `canvas: false`：按元数据回填 `x/y`，`trim=false` 保持 `cx/cy` → 与源 SHP 完全一致；
- `canvas: true`：从整画布 PNG 自动裁剪包围盒；
- 无元数据时按文件名排序，逐张导入。

`frames.json` 是“导出→导入无损往返”的关键：帧图本身不包含画布位置信息。

### 6.3 调色板生成

```ts
buildPaletteFromImages(images, { maxColors?, reserved?, alphaThreshold? }): Palette
```

- 索引 0 透明；前 `reserved`（默认 16）槽保留为黑色，不参与量化。
- 可用槽位 `min(240, maxColors - reserved)`；唯一色不超过可用槽时**精确收录**（按出现次数降序）。
- 超过则中位切分：
  - 每次选“通道范围 × 像素数”最大的盒子，沿范围最大的通道排序，按累计权重中位切分；
  - 最终取每个盒子加权平均，按像素数降序分配索引；
  - 颜色写回 6 位（`v >> 2`）。
- 全透明图得到全黑调色板（不崩溃）。
- `createDefaultPalette()` 提供 256 级灰度兜底（无 PAL 时导出用）。

### 6.4 读盘封装

```ts
shpToPngFiles(shpPath, outDir, palettePath?, options?): ShpExportResult
importPngAsShp(imagePath, { palettePath?, outPath?, ... }): Shp
```

---

## 7. 真实样本验证结果（test/image.test.ts）

| 样本 | 帧数/尺寸 | 验证 |
|---|---|---|
| `ECM.shp` | 1 帧 42×20（帧 26×9） | 导出→导入：x/y/cx/cy、画布、渲染像素完全一致 |
| `sqdg_w.shp` | 30 帧 198×198 | 同上；30 张 PNG 往返，渲染像素完全一致 |
| `unittem.pal` | 768B 6 位 | 前 16 色均为 `(63,0,63)` 洋红（索引 0 透明，1..15 为不透明洋红，属游戏调色板约定） |

自动调色板（不传 PAL）：二者唯一色分别 6 / 18 种，全部落入保留槽之外的精确色，平均通道误差 0.00。

---

## 8. 已知限制

- **JPEG 不支持**（`normalizeFormatHint` 遇到 jpg/jpeg 直接抛清晰错误）。
- PNG 不支持 Adam7、位深<8 的编码（解码支持）。
- BMP 不支持 RLE4/RLE8/JPEG/PNG 压缩变体；16 位 BI_RGB 按 555 解释。
- TGA 编码不写 id 字段、不写 15 位/灰度/调色板（解码支持）。
- PCX 编码只写 8 位调色板/24 位；1/2/4 位与 EGA 变体不支持。
- SHP 帧的 `transparent` 字段固定写 0（索引 0 透明），未针对逐帧 TColor 做特殊处理。
- `frames.json` 依赖文件顺序；手工改名后需同步修改元数据。
