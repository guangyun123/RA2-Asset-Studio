# API 参考

> **自动生成**：本文件由 `scripts/gen-api-doc.js` 从 `src/server/index.ts` 的路由定义扫描生成。
> 共 **110** 个路由。修改路由后请重新生成，避免文档与实现脱节。

## 通用约定

| 项 | 说明 |
| --- | --- |
| 服务地址 | 默认 `http://127.0.0.1:7799`（端口占用会自动 +1，以界面右上角为准） |
| 请求体 | POST 用 JSON；`Content-Type: application/json` |
| 成功响应 | 大多数返回 `{ ok: true, ...数据 }`；**部分接口只返回数据本身（无 ok 字段）** |
| 失败响应 | HTTP 500 + `{ error: "中文错误信息" }` |
| 路径参数 | 相对路径基于项目根目录；也接受绝对路径 |
| 输出路径 | 建议传 `outPath` 显式指定，否则落在 `out/` 下的默认位置 |

### ⚠️ 返回二进制的接口

以下接口**返回原始字节**（不是 JSON），前端必须用 `arrayBuffer()` 接、不能 `.json()`：

| 接口 | 返回 |
| --- | --- |
| `GET /api/fs/file` | PNG 图片（`image/png`） |
| `POST /api/shp/frame` | PNG 图片（`image/png`） |
| `POST /api/vxl/render` | PNG 图片（`image/png`） |

### ⚠️ 易混淆的命名

| 容易搞错 | 正确的是 | 说明 |
| --- | --- | --- |
| `/api/mix/list` | **`/api/mix/info`** | 没有 `list`，只有 `info` |
| `/api/vxl/render` | 单方向 → **返回 PNG 二进制** | 8 方向请用 `/api/vxl/render-8`（返回 JSON 帧数组） |
| `/api/vxl/render-8` | 返回 `{ frames: [{ name, width, height, png(base64) }] }` | 不是图片二进制 |
| `/api/shp/frame` | 返回 **PNG 二进制** | 参数里**没有 `outPath`**（不写文件，只回字节） |
| `/api/tmp/make` | 需要 `imagePath` | 是「图片 → 地形」，不是「凭空生成」 |

---

## activity — 活动日志

### `GET /api/activity`

**参数**：`limit（query）`

**返回**：JSON


## ai — AI 助手

### `GET /api/ai/config`

**参数**：无

**返回**：JSON

### `POST /api/ai/config`

**参数**：`apiKey`、`baseUrl`、`enabled`、`model`、`provider`、`systemPrompt`

**返回**：JSON

### `POST /api/ai/clear-key`

**参数**：无

**返回**：JSON

### `POST /api/ai/test`

**参数**：无

**返回**：JSON

### `POST /api/ai/chat`

**参数**：`context`、`enableTools`、`maxRounds`、`messages`、`timeoutMs`

**返回**：JSON


## batch — 批量操作

### `POST /api/batch/export`

**参数**：`dir`、`kind`、`outDir`、`palettePath`

**返回**：JSON


## cameo — Cameo 建造栏图标

### `GET /api/cameo/preset`

**参数**：无

**返回**：JSON

### `POST /api/cameo/make`

**参数**：`format`、`imagePath`、`outPath`、`palettePath`、`preview`、`previewPath`

**返回**：JSON

### `POST /api/cameo/batch`

**参数**：`format`、`inputDir`、`outDir`、`palettePath`、`pattern`、`preview`

**返回**：JSON


## config — 配置

### `GET /api/config`

**参数**：无

**返回**：JSON


## csf — CSF 字符串表（界面 / 任务文本）

> 值是按位取反的 UTF-16LE；`apply` 是「有则覆写、无则追加、可删除」的主入口。

### `POST /api/csf/info`

**参数**：`path`、`sampleSize`

**返回**：JSON（版本 / 语言 / 条目统计 / 样本条目）

### `POST /api/csf/list`

**参数**：`path`、`keyword`、`in`（label|text）、`offset`、`limit`

**返回**：JSON（分页条目）

### `POST /api/csf/get`

**参数**：`path`、`label` 或 `labels[]`

**返回**：JSON（含 `found` / `missing`）

### `POST /api/csf/apply`

**参数**：`path`、`changes`（`[{label,text}]` 或 `[{label,delete:true}]`）、`outPath`、`backup`

**返回**：JSON（created / replaced / deleted / missing）

### `POST /api/csf/save`

**参数**：`path`、`entries`（整表）、`outPath`、`language`

**返回**：JSON

### `POST /api/csf/new`

**参数**：`outPath`、`language`、`entries`

**返回**：JSON

### `POST /api/csf/export-json`

**参数**：`path`、`outPath`

**返回**：JSON

### `POST /api/csf/import-json`

**参数**：`json`（对象）或 `jsonPath`、`outPath`

**返回**：JSON

### `POST /api/csf/diff`

**参数**：`pathA`、`pathB`、`limit`

**返回**：JSON（onlyInA / onlyInB / changed / same）

### `POST /api/csf/merge`

**参数**：`basePath`、`overlayPath`、`outPath`、`keepIdentical`

**返回**：JSON（added / replaced / unchanged）

## events — 事件流（SSE）

### `GET /api/events`

**参数**：无

**返回**：见实现


## fs — 文件系统

### `GET /api/fs/list`

**参数**：`path（query）`

**返回**：JSON

### `GET /api/fs/file`

**参数**：`path（query）`

**返回**：二进制（PNG）

### `POST /api/fs/read-base64`

**参数**：`path`

**返回**：JSON

### `POST /api/fs/file`

**参数**：无

**返回**：JSON

### `GET /api/fs/stat`

**参数**：`path（query）`

**返回**：JSON

### `POST /api/fs/reveal`

**参数**：`open`、`path`

**返回**：JSON


## health — 健康检查

### `GET /api/health`

**参数**：无

**返回**：JSON


## hva — HVA 层级动画

### `POST /api/hva/info`

**参数**：`path`

**返回**：JSON

### `POST /api/hva/save`

**参数**：`frames`、`path`、`sectionNames`

**返回**：JSON

### `POST /api/hva/save-as`

**参数**：`outPath`、`path`

**返回**：JSON

### `POST /api/hva/export`

**参数**：`frameCount`、`outPath`、`sectionNames`、`vxlPath`

**返回**：JSON


## map — 地图相关

### `POST /api/map/render`

**参数**：`background`、`cells`、`noise`、`outPath`、`tileH`、`tileW`

**返回**：JSON

### `POST /api/map/gen-tileset`

**参数**：`noise`、`outPath`、`padding`、`tileH`、`tileW`、`type`

**返回**：JSON


## mix — MIX 归档容器

### `POST /api/mix/info`

**参数**：`path`

**返回**：JSON

### `POST /api/mix/extract`

**参数**：`filter`、`outDir`、`path`

**返回**：JSON

### `POST /api/mix/create`

**参数**：`checksum`、`files`、`includeLmd`、`outPath`

**返回**：JSON


## pal — 调色板（PAL）

### `POST /api/pal/save`

**参数**：`colors`、`path`

**返回**：JSON

### `POST /api/pal/info`

**参数**：`path`

**返回**：JSON

### `GET /api/pal/builtin`

**参数**：无

**返回**：JSON

### `POST /api/pal/analyze`

**参数**：`minDelta`、`minDensity`、`minLength`

**返回**：JSON

### `POST /api/pal/batch`

**参数**：无

**返回**：JSON

### `POST /api/pal/gradient`

**参数**：无

**返回**：JSON

### `POST /api/pal/find`

**参数**：`indices`、`target`

**返回**：JSON

### `POST /api/pal/merge`

**参数**：`target`

**返回**：JSON

### `POST /api/pal/diff`

**参数**：`colorsA`、`colorsB`、`pathA`、`pathB`

**返回**：JSON

### `POST /api/pal/anim/plan`

**参数**：`animations`

**返回**：JSON

### `POST /api/pal/anim/to-shp`

**参数**：`animations`、`outPath`、`palettePath`、`path`、`steps`

**返回**：JSON

### `POST /api/pal/anim/export`

**参数**：`animPalette`、`animations`、`extra`、`outJson`、`outPath`、`paletteFile`、`rate`、`section`、`sourcePalette`

**返回**：JSON


## pixel — 像素化后处理

### `POST /api/pixel/post`

**参数**：`ditherAmount`、`dithering`、`hardenAlpha`、`imagePath`、`levels`、`outPath`、`outline`、`outlineWidth`、`palettePath`、`preset`、`toShp`

**返回**：JSON


## scan — 素材扫描

### `POST /api/scan`

**参数**：无

**返回**：JSON


## shp — SHP 帧动画（序列帧位图）

### `POST /api/shp/info`

**参数**：`path`

**返回**：JSON

### `POST /api/shp/frame`

**参数**：`index`、`palette`、`path`

**返回**：二进制（PNG）

### `POST /api/shp/save-frame`

**参数**：`index`、`path`、`pixelsBase64`

**返回**：JSON

### `POST /api/shp/save`

**参数**：`outPath`、`path`、`shp`

**返回**：JSON

### `POST /api/shp/new`

**参数**：`frameCount`、`height`、`outPath`、`width`

**返回**：JSON

### `POST /api/shp/edit`

**参数**：`ops`、`path`

**返回**：JSON

### `POST /api/shp/export-png`

**参数**：`outDir`、`palette`、`path`

**返回**：JSON

### `POST /api/shp/split-8dir`

**参数**：`outDir`、`palettePath`、`path`、`perDirection`

**返回**：JSON

### `POST /api/shp/make-alpha`

**参数**：`binary`、`boost`、`compression`、`feather`、`featherRadius`、`maxAlpha`、`outPath`、`path`、`ring`、`singleFrame`

**返回**：JSON

### `POST /api/shp/crop`

**参数**：`compression`、`outPath`、`path`

**返回**：JSON

### `POST /api/shp/compose-8dir`

**参数**：`alphaThreshold`、`canvasHeight`、`canvasWidth`、`dir`、`dirs`、`outPath`、`palettePath`

**返回**：JSON

### `POST /api/shp/import-frames`

**参数**：`dir`、`files`、`outPath`、`palettePath`

**返回**：JSON


## skel — 骨骼动画（实验性）

### `POST /api/skel/split-parts`

**参数**：`gridCols`、`gridRows`、`id`、`imagePath`、`minPixels`、`mode`

**返回**：JSON

### `POST /api/skel/auto-bind`

**参数**：`gridCols`、`gridRows`、`id`、`imagePath`、`minPixels`、`mode`、`overwriteSize`

**返回**：JSON

### `GET /api/skel/list`

**参数**：无

**返回**：JSON

### `GET /api/skel/get`

**参数**：`id（query）`

**返回**：JSON

### `GET /api/skel/templates`

**参数**：无

**返回**：JSON

### `POST /api/skel/save`

**参数**：`id`、`name`、`skeleton`

**返回**：JSON

### `POST /api/skel/upload-part`

**参数**：`base64`、`id`、`name`

**返回**：JSON

### `POST /api/skel/bake`

**参数**：`animation`、`fps`、`height`、`id`、`width`

**返回**：JSON

### `POST /api/skel/to-shp`

**参数**：`animation`、`eightDirection`、`fps`、`height`、`id`、`outPath`、`palettePath`、`width`

**返回**：JSON


## style — 风格取样器（实验性）

### `POST /api/style/analyze`

**参数**：`imagePath`、`name`

**返回**：JSON

### `POST /api/style/save`

**参数**：`id`、`profile`

**返回**：JSON

### `GET /api/style/list`

**参数**：无

**返回**：JSON

### `GET /api/style/get`

**参数**：`id（query）`

**返回**：JSON

### `POST /api/style/apply`

**参数**：`applyDithering`、`imagePath`、`matchHue`、`matchLuminance`、`matchSaturation`、`outPath`、`palettePath`、`pixelPreset`、`pixelize`、`profile`、`strength`、`styleId`、`toShp`

**返回**：JSON


## tmp — TMP 等距地形

### `POST /api/tmp/make`

**参数**：`height`、`imagePath`、`landType`、`outPath`、`palettePath`、`radarTop`、`slopeType`、`theater`、`tileH`、`tileW`

**返回**：JSON


## unit

### `POST /api/unit/art-ini`

**参数**：`alphaImage`、`altCameoPCX`、`autoDamageFire`、`cameoPCX`、`customPalette`、`damageFireOffsets`、`imageBase`、`imageId`、`layer`、`mode`、`normalized`、`outPath`、`primaryFireFLH`、`rate`、`remapable`、`translucency`、`translucent`、`turret`、`turretOffset`、`useNormalLight`、`vxlPath`

**返回**：JSON


## vpl — VPL 光照

### `POST /api/vpl/edit`

**参数**：`outPath`、`palette`、`path`、`remaps`

**返回**：JSON

### `POST /api/vpl/info`

**参数**：`path`

**返回**：JSON

### `POST /api/vpl/save`

**参数**：`header`、`palette`、`paletteBase64`、`path`、`remap`、`remapBase64`

**返回**：JSON


## vxl — VXL 体素模型

### `POST /api/vxl/info`

**参数**：`path`

**返回**：JSON

### `POST /api/vxl/render`

**参数**：`direction`、`hvaFrame`、`hvaPath`、`onlySection`、`palettePath`、`path`、`pitch`、`scale`、`shade`

**返回**：二进制（PNG）

### `POST /api/vxl/render-8`

**参数**：`hvaFrame`、`hvaPath`、`palettePath`、`path`、`scale`、`shade`

**返回**：JSON

### `POST /api/vxl/to-shp`

**参数**：`hvaFrame`、`hvaPath`、`outPath`、`palettePath`、`path`、`scale`

**返回**：JSON

### `POST /api/vxl/render-anim`

**参数**：`frameCount`、`hvaPath`、`outPath`、`palettePath`、`path`、`scale`

**返回**：JSON

### `POST /api/vxl/new`

**参数**：`depth`、`endPaletteRemap`、`height`、`name`、`outPath`、`startPaletteRemap`、`width`

**返回**：JSON

### `POST /api/vxl/grid`

**参数**：`path`、`section`

**返回**：JSON

### `POST /api/vxl/edit`

**参数**：`ops`、`path`

**返回**：JSON

### `POST /api/vxl/save-as`

**参数**：`outPath`、`path`

**返回**：JSON


---

## 与 MCP 工具的关系

工坊的 **56 个 MCP 工具**（`src/mcp/tools.ts`）和这里 **110 个 HTTP 路由**是**两套独立接口**：

- **MCP 工具**：给外部 AI（DSH / Claude Desktop / Cursor）调用，参数经过 schema 校验、返回结构化文本
- **HTTP 路由**：给界面和脚本调用，更贴近实现、参数更自由

两者**不是一一对应**（有些 MCP 工具在内部组合了多个 HTTP 调用，有些 HTTP 路由没有对应 MCP 工具）。

## 重新生成

```bash
node scripts/gen-api-doc.js
```
