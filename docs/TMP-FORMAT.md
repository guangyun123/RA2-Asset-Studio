# RA2 / YR TMP 地形格式

> 结论先行：**RA2/YR 的 TMP 像素数据没有压缩，但它是「菱形裁剪」存储的**——
> 60×30 的图块只保存菱形内部的 900 个像素（按行、行宽 4/8/…/60/…/4），
> 而不是 60×30=1800 的矩形。把文件里那 900 字节当成 60×30 矩形直接渲染，
> 前 15 行碰巧还是雪地，后 15 行就会变成彩色条纹——这就是之前卡住的真正原因。
>
> 完整文件布局：`16 字节文件头` + `4×N 字节偏移表` + `每图块 52 字节头` +
> `图像数据(900)` + `Z 数据(900)` [+ `额外图像` + `额外 Z`]。

- 实现：[src/formats/tmp.ts](../src/formats/tmp.ts)
- 验证脚本：[scripts/verify-tmp.js](../scripts/verify-tmp.js)
- 渲染结果：[out/tmp-verify.png](../out/tmp-verify.png)（雪地菱形）
- Z 数据形状图：[out/tmp-verify-z.png](../out/tmp-verify-z.png)

## 1. 文件整体布局

以 `out/clear01.sno`（1872 字节，1×1 雪地图块）为例：

| 偏移 | 长度 | 内容 |
| ---: | ---: | --- |
| 0 | 16 | FileHeader：`1, 1, 60, 30` |
| 16 | 4 | 偏移表：`20`（图块头绝对偏移） |
| 20 | 52 | TileHeader（字段见 §4） |
| 72 | 900 | 图像数据（菱形像素） |
| 972 | 900 | Z 数据（菱形深度值） |
| 1872 | — | 文件结束 |

即：`16 + 4 + 52 + 900 + 900 = 1872`，与文件大小完全吻合。

> 注意：图块头里的 `ZDataOffset` 是**相对该图块头起点**的偏移。
> 样本中 `ZDataOffset = 952` → 绝对位置 `20 + 952 = 972`，正好是 Z 数据起点。

## 2. FileHeader（16 字节）

| 偏移 | 类型 | 字段 | 说明 |
| ---: | --- | --- | --- |
| 0 | u32 | `blockWidth` | 图块列数（1..10） |
| 4 | u32 | `blockHeight` | 图块行数（1..10） |
| 8 | u32 | `imageWidth` | 单个图块宽（像素），RA2 = 60 |
| 12 | u32 | `imageHeight` | 单个图块高（像素），RA2 = 30 |

RA2 的图块是 60×30；TS 是 48×24；RA1（.tem）是 24×24 的旧格式，不适用本文。

## 3. 偏移表

紧跟文件头，共 `blockWidth × blockHeight` 个 **u32**，每项是该图块头的**绝对文件偏移**。

- 偏移为 **0** 表示该格子没有图块（大型 TMP 的空位，例如 `cliff01.sno` 的 2×3 只有 4 个有效图块）。
- 图块头不一定按格子顺序排列，图块的实际位置由 TileHeader 里的 `TileX/TileY` 决定。

## 4. TileHeader（52 字节）

| 偏移 | 类型 | 字段 | 样本值（clear01.sno） | 说明 |
| ---: | --- | --- | --- | --- |
| 0 | s32 | `TileX` | 0 | 图块 X 偏移（像素/格子） |
| 4 | s32 | `TileY` | 0 | 图块 Y 偏移 |
| 8 | u32 | `ExtraDataOffset` | 1852 | 额外图像偏移（相对图块头） |
| 12 | u32 | `ZDataOffset` | 952 | Z 数据偏移（相对图块头） |
| 16 | u32 | `ExtraZDataOffset` | 0xCDCDCDCD | 额外 Z 数据偏移（无额外数据时是填充值） |
| 20 | s32 | `ExtraX` | 0xCDCDCDCD | 额外图像 X 偏移 |
| 24 | s32 | `ExtraY` | 0xCDCDCDCD | 额外图像 Y 偏移 |
| 28 | u32 | `ExtraWidth` | 0xCDCDCDCD | 额外图像宽 |
| 32 | u32 | `ExtraHeight` | 0xCDCDCDCD | 额外图像高 |
| 36 | u8 | `Bitfield` | 0xCA | bit0=有额外图像，bit1=有 Z 数据，bit2=有损坏数据 |
| 37 | u8×3 | padding | CD CD CD | 填充 |
| 40 | u8 | `Height` | 0 | 地形高度等级 |
| 41 | u8 | `LandType` | 13 | 地表类型（9 水、10 沙滩、11/12 道路、13 平地、14 崎岖、15 悬崖） |
| 42 | u8 | `SlopeType` | 0 | 斜坡类型（0 平面） |
| 43 | u8×3 | `RadarTopLeft` | 221,233,237 | 小地图左上雷达色 |
| 46 | u8×3 | `RadarBottomRight` | 222,234,238 | 小地图右下雷达色 |
| 49 | u8×3 | padding2 | CD CD CD | 填充 |

关于 `Bitfield`（0xCA = `1100 1010`）：

- bit0 = `HasExtraData` → 0：没有额外图像
- bit1 = `HasZData` → 1：有 Z 数据
- bit2 = `HasDamagedData` → 0
- 高 5 位无意义（游戏原版常写 0xCD 填充值）

`ExtraX/Y/Width/Height` 在没有额外图像时是填充值 0xCDCDCDCD，**必须先看 `HasExtraData` 再使用**。

## 5. 核心：菱形裁剪（Diamond Crop）

TMP 图块是 60×30 的**等距菱形**，但文件只存菱形内部的像素：

```
row  0 :  4 像素   （顶部平顶，居中）
row  1 :  8 像素
row  2 : 12 像素
...
row 14 : 60 像素   （最宽，铺满 60 列）
row 15 : 56 像素
...
row 28 :  4 像素   （底部平底）
```

- 行数 = `imageHeight - 1` = **29 行**
- 每行像素数从 4 开始，每行 +4；到 `imageWidth` 后改为每行 -4
- 合计 = `4+8+…+60+56+…+4` = **900** = `60×30/2`

**这个行宽序列不是猜的**：样本 972..1872 的 Z 数据「每行同值」，用值变化点直接量出分段长度恰好是
`4,8,12,…,60,56,…,4`（29 段），且图像数据 72..972 也恰好 900 字节，两者完全吻合。

每一行在 60 宽画布中**水平居中**放置：

```text
x0 = (imageWidth - 行宽) / 2
```

> 48×24（TS 图块）同理：`4,8,…,48,44,…,4`，23 行，合计 576 = 48×24/2。

### 为什么之前会「彩色条纹」

把 900 字节直接当 60×30 渲染时：

- 前 15 行（900 像素中的前 900 个位置）恰好落在菱形内部，看起来还是雪地；
- 第 900 字节之后的 Z 数据被当成像素继续画，Z 值是 29,28,…,1 这类小索引，
  在雪地调色板里对应深蓝/青/紫，于是下半屏变成彩虹条纹。

而菱形外的区域（每行两侧、y=29）应当是**透明**的，需要读者自己留空。

## 6. Z 数据

- 长度与图像数据相同（900 字节），形状也是同一个菱形。
- 每个字节是该像素的 Z 值；`clear01.sno` 里它是 `29,28,…,1` 的逐行递减序列（每行同值）。
- 用途：深度排序 / 高度分层。渲染 2D 图块时可以忽略，做 3D 拼接时需要保留。
- 编码器在没有 Z 数据时会写全 0 的 900 字节（表示平地）。

## 7. 额外图像数据（cliff 等立体图块）

带 `HasExtraData` 的图块（如 `cliff01.sno`）在 Z 数据之后还有：

- 额外图像：`ExtraWidth × ExtraHeight` 字节，从 `ExtraDataOffset` 开始；
- 额外 Z 数据：同样长度，从 `ExtraZDataOffset` 开始。

`cliff01.sno` 的 tile 0：`extra=1852, z=952, extraZ=2022, extraW=17, extraH=10`

```
图像   72..972    (900)
Z      972..1872  (900)
额外   1872+?     (170 = 17×10)
额外 Z            (170)
```

即额外图像紧跟在 Z 数据之后，额外 Z 又在它之后。样本已验证 100 个带额外数据的图块。

## 8. 解析器 API

```ts
import {
  parseTmpFile,
  encodeTmpFile,
  decodeTileRgba,
  encodeTileRgba,
  diamondRowWidths,
  tilePixelCount,
} from './src/formats/tmp';

const tmp = parseTmpFile(buf);
// tmp.blockWidth / blockHeight / imageWidth / imageHeight
// tmp.tiles[i].header      → TmpTileHeader（§4 所有字段）
// tmp.tiles[i].pixels      → 900 字节菱形索引
// tmp.tiles[i].zData       → 900 字节 Z（可能为 null）
// tmp.tiles[i].extraPixels → 额外图像（cliff 等，可能为 null）

const rows = diamondRowWidths(60, 30);       // [4,8,...,60,56,...,4]
const count = tilePixelCount(60, 30);        // 900
const rgba = decodeTileRgba(tile.pixels, 60, 30, paletteRgba); // 60×30 RGBA，菱形外透明
const back = encodeTileRgba(indices, 60, 30); // 从 60×30 索引图采回 900 字节
```

`encodeTmpFile` 输出与原始样本逐字节同构（1872 字节），往返测试见验证脚本。

## 9. 验证

`node scripts/verify-tmp.js` 覆盖：

1. 解析 `out/clear01.sno`：文件头、图块头、数据区间、雷达色（雪白）全部断言；
2. 用 `ISOSNO.PAL` 渲染 → `out/tmp-verify.png`：雪地菱形，逐像素目视确认；
3. `parse → encode → parse` 往返：像素、Z 数据、头部字段逐字节一致，编码后仍是 1872 字节；
4. `RGBA → 调色板索引 → 菱形采样 → encode → parse`：模拟「PS 画图 → 存 TMP」全链路；
5. 多图块交叉验证（需要 `out/isosnow.mix`）：`water01(2×2)`、`rough01(7×4=28)`、`cliff01(2×3，4 有效 + 4 份额外图像)`。

另外对 `isosnow.mix` 里 139 个 .sno、共 651 个图块做了全量解析：**139/139 通过**，
`LandType` 分布为 9/10/11/12/13/14/15（水/沙滩/道路/平地/崎岖/悬崖），完全符合地形语义。

## 10. 分析过程（为什么能确定这些）

### 10.1 DLL 反编译：确认加壳，走不通

`TMP_IconHandler.dll`（55 KB，2007 年）是资源管理器预览扩展：

- 只导出标准 COM 入口：`DllCanUnloadNow` / `DllGetClassObject` / `DllRegisterServer` / `DllUnregisterServer`；
- 导入只有 `KERNEL32(LoadLibraryA, GetProcAddress, VirtualProtect)`、`ADVAPI32`、`GDI32(GetObjectA)`、`SHELL32`、`SHLWAPI`、`USER32(GetDC)`；
- 段名是 `.vkcode` / `.vkdata` / `.rsrc`（非标准），代码段里 ASCII 字符串全是随机乱码；
- 只有少量明文常量：`IsoTem.pal`、`SNOTEM` 等。

**结论：DLL 被加壳（代码段加密 + 运行时 VirtualProtect 解密），静态反汇编拿不到解析逻辑。**
它的价值仅在于确认「预览扩展内部确实按调色板渲染 TMP」，格式细节只能另找证据。

### 10.2 参考源码：结构方向对了一半

`reference/shpbuilder-src/Tmp_File.pas`（**不在本仓库**，是 OS SHP Builder 的 TMP 读写单元）给出了文件头 +
**偏移表** + 图块头的 Delphi 记录布局。但它只把图像数据当原始字节读入（不解码），
所以只能确认「文件头之后是偏移表」「图块头约 52 字节」这些结构，菱形裁剪仍需从数据反推。

### 10.3 数据试错：菱形行宽的唯一解

1. 从偏移 36/44/68 直渲都得到「上半雪地 + 下半彩虹」；
2. 统计发现 900 字节之后是「每行同值、逐行递减」的数据（Z 数据），不是像素；
3. 对 Z 数据求「值变化点」，分段长度 = `4,8,12,…,60,56,…,4`（29 段，和 900）；
4. 按这个行宽把 72..972 展开到 60×30 → **完美雪地菱形**（`out/tmp-verify.png`）；
5. 再按 TileHeader 的 `LandType=13(平地)`、雷达色 221/233/237（雪白）交叉确认。

> 也试过把数据当 RLE 解压（`count/value`、`0x80` 标志位等变体），全部解码到一半就断，
> 且 139 个样本的图像/Z 数据长度恒等于 900，**证明 RA2 TMP 像素数据不压缩**。

## 11. 未解之谜 / 已知限制

1. **菱形的 Y 放置**：当前按 `y = 0..28`（第 29 行空）渲染。z 值 `29..1` 与
   `z = 29 - y` 自洽，但游戏引擎是否在 60×30 里再偏移 1 行尚未从游戏内验证。
2. **Z 值的语义**：`29..1` 逐行递减更像「行深度」而非高度（雪地平地高度应恒定 4）。
   不影响解析，但做 3D 拼接时需要游戏端验证。
3. **多图块编码**：`encodeTmpFile` 目前要求 `tiles.length === blockWidth*blockHeight`
   （即每个格子都有图块）；带空位/额外图像 TMP 的编码尚未实现（解析已支持）。
4. **旧格式**：RA1/TD 的 `.tem` 是 24×24 矩形、完全不同；本文只覆盖 TS/RA2/YR。
5. **未在游戏内实测**：渲染用 ISOSNO.PAL 逐像素验证过，但没有把生成的 TMP 放进
   isosnow.mix 让 game.exe 实跑。建议下一步用 XCC Mixer 或 MIX 工具回填测试。

## 12. 对「TMP 制作器」的建议

- PS 里画 **60×30 的菱形**（或整张 60×30，导出时按 `diamondRowWidths` 采样）；
- 导出时把画布量化到对应 theater 的 256 色调色板（ISOSNO/ISOTEM/ISOURB/isodes/isolun/isoubn）；
- 用 `encodeTmpFile` 生成 1872 字节的 1×1 TMP，必要时再写 Z 数据；
- 回填 MIX 前先用本仓库的 `src/formats/mix.ts` 打包，或用游戏原版文件覆盖测试。

---

*本文的格式结论全部由 `out/clear01.sno` + `isosnow.mix` 内 139 个样本交叉验证，
未依赖任何未公开/未验证的第三方文档。*

---

## 游戏内实测记录（2026-10-26，Mental Omega）

### 结论：TMP 制作器链路已验证可用 ✅

用 `all_GI.png` 生成 60×30 地形图块，打包进 `expandmo99.mix`，进游戏雪地地图**成功显示**。

### 四条关键经验（血泪换来的）

#### 1. MO 的补丁包是 `expandmo*.mix`，不是原版的 `expandmd*.mix`

`debug.log` 第 47 行会列出实际加载顺序：

```
EXPANDMO99.MIX EXPANDMO86.MIX ... EXPANDMO10.MIX CACHE.MIX CACHE.MIX CACHE.MIX LOCAL.MIX
```

**越靠后优先级越高**（后加载覆盖先加载）。99 排最前 = 最低优先级，但**只要没有更高优先级的包包含同名文件，仍然有效**。

#### 2. 散装文件优先级 **高于** 任何 MIX 包 ← 最容易踩的坑

游戏目录下直接放 `clear01.sno` / `isosnow.mix` 这类散装文件时，它们会**盖住 MIX 里的同名文件**。

排查"改了没生效"时，**第一件事是确认游戏目录里没有散装同名文件**（实测：改名成 `1clear01.sno` 后 MIX 立刻生效）。

#### 3. 地形图块必须用**目标场景**的调色板

| 场景 | 调色板 | 实测后果 |
| --- | --- | --- |
| 温带 | `ISOTEM.PAL` | 在雪地地图显示成青绿色（颜色怪但可见） |
| 雪地 | `ISOSNO.PAL` | 颜色正确，但浅色图会**融进雪地背景** |

两个调色板有 **234/256 色不同**（例如索引 42：温带 `[57,47,27]` 棕色 / 雪地 `[58,60,60]` 灰白）。

#### 4. 图案必须与背景有**对比度**，否则看起来像"没生效"

第一次用雪地调色板渲染浅灰的步兵图标 → 整块和雪地同色 → 误判为"没渲染"。

实际检查：900 个像素、**0% 透明**、结构完全合法——只是视觉上融进去了。

**验证方法**：用深色（雪地调色板索引 254 = 纯黑）画棋盘格，一眼就能确认是否生效。

### 踩过的坑（不要再犯）

| 尝试 | 结果 | 原因 |
| --- | --- | --- |
| 替换 `ra2.mix` 里 `isosnow.mix` 的 **192 个** 1872B 图块 | **游戏崩溃** | 1872 字节只是尺寸相同，其中有些不是 TMP 结构，被覆盖后成了非法数据 |
| 只替换 `clear01` / `pave01` / `pave02` 三个 | 没看到变化 | 地图用的可能是另外 189 个图块之一 |
| 用 `expandmd99.mix`（原版命名） | 不确定是否加载 | MO 用 `expandmo*`；但实测 `expandmo99.mix` 确实生效 |
| 放散装 `isosnow.mix` / `clear01.sno` | 覆盖了 MIX，看起来"没生效" | 散装优先级最高 |

### 正确的测试流程

1. **确认游戏目录没有散装同名文件**（`clear01.sno` / `isosnow.mix` 等）——有就改名或删除
2. 把包命名为 `expandmo99.mix` 放进游戏根目录
3. 进目标场景（雪地用 Snow theater）的地图
4. 看地面

### 恢复原版

删除 `expandmo99.mix` 即可（MO 原本没有 99 号包）。

### 补充：地图「全局光照」会影响观感，不是调色板问题

实测发现：同一张 TMP 图块，在不同地图上颜色差异很大。

- **图 1**：整片地面偏青绿 —— 这是该地图的**全局光照**（ambient tint），不是调色板错误
- **图 2**：换一张光照正常的地图 → 同样的图块显示为**清晰的黑白棋盘格**

**结论**：评估 TMP 颜色时，必须先排除地图光照干扰。判断方法：同场景换一张光照正常的地图对比，或者直接看 TMP 的离屏渲染预览（`/api/tmp/make` 返回的 `previewPath`，不经过任何光照）。

RA2/YR 地图可以在 `[Lighting]` 段设置环境光与 RGB 分量，会整体染色整个场景。
