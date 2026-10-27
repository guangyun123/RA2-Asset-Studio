# Palette Studio 分析报告与能力整合

> 对象：`<工具目录>\美工类\其他\Palette Studio`
> 结论日期：2026-10-25
> 交付：本报告 + 已落地的代码（`src/formats/pal-anim.ts`、`src/formats/pal-ops.ts`、4+2 个 API、调色板页两个新面板）+ 35 项单测

---

## 0. 摘要（先看这段）

Palette Studio **不是**调色板动画工具，它是一款纯 `.pal` 编辑器（WinForms / .NET Framework 4.7.2 / v1.0）。它的 `Templates/Animations/AnimTem_Exp*.ini` 也不是动画配置，而是 **10 套「火焰/爆炸色调」的整盘 256 色预设**。

更关键的一条结论：

> **原版 RA2/YR 引擎没有「调色板循环（palette cycling）」的 INI 参数。**
> art.ini 里跟调色板有关、真正被引擎读取的键只有两个：
> `Palette=<文件名>.PAL`（Animation 用）和 `AnimPalette=yes`（Projectile 用）。
> 两者都只决定「用哪张色表」，**没有任何起始索引 / 长度 / 速度 / 方向**。
> 水面与火焰的「动」来自 **SHP 多帧** 或 **TMP 多帧瓦片**，不是调色板旋转。

因此，任务书里「导出 art.ini 配置」这一项不能凭空发明 `Start=` / `Speed=` 之类的键（写了游戏也不认，还会误导使用者）。本项目的处理方式是：

- **动画参数作为本工具的创作元数据**：驱动 Web 端的循环预览、导出时以 `; @palette-animation …` 注释形式写进 art.ini 段（游戏当注释忽略，本工具与协作者可以读回来）；
- **art.ini 段里只写真实键**（`Palette=` / `AnimPalette=` / `Rate=` / 用户额外键）；
- 文件头明确写「想要真正流动请导出多帧 SHP」，避免使用者以为改两行 INI 就能动。

在这个前提下，我们实现了任务书的三项（a 调色板动画、b 批量调色、c 比较/合并），并把 Palette Studio 的 Gradient / Find / Merge 算法也一并做了进去。

---

## 1. 分析方法与证据链

| 来源 | 用途 | 产出 |
|---|---|---|
| `PalStudio.ini`（18,502 B） | UI 字符串 + 语言包，反推全部菜单/对话框 | 功能清单（见 §3） |
| `Templates/**/*.ini`（25 个文件） | 模板树 + 每份 256 色 ARGB 数据 | 颜色格式与色带结构（见 §4） |
| `README.pdf`（138,530 B） | 作者自述功能列表 | 交叉验证；提到 `relert-sharp`、`ImageFormats` |
| `PaletteStudio.exe`（2,173,440 B）字符串 | 类名/控件名/菜单项名 | 确认是 .NET WinForms，无动画模块 |
| ModEnc² 词条 | 校准 art.ini 键的真实语义 | `Palette` / `AnimPalette` / `Tiled` / `PAL` |

`README.pdf` 原文（提取自 FlateDecode 流，逐字符排版已清洗）：

> Palette Studio is a tool used for making RA2/TS Palettes, it is a WinForm application based on .NET Framework 4.7.2.
> The Palette Studio has a lot of convenient features, with the C# library ImageProcesser, it can:
> Select multi colors at one time by using Ctrl/Shift · Copy colors from one palette to another palette ·
> Create a new palette by using a template · Draw a list of colo… · Find the nearest color in your palette ·
> Import an image and convert it into a palette · Merge colors into less colors ·
> Export the current palette as a template.

exe 里提取到的控件与菜单名（节选）进一步印证了功能边界，且**找不到任何与「时间轴 / 帧 / 速度 / 循环区间」相关的控件**：

```
newToolStripMenuItem / openToolStripMenuItem / saveToolStripMenuItem / saveAsToolStripMenuItem
importToolStripMenuItem / undoRedo / selectAllToolStripMenuItem / cutToolStripMenuItem
copyToolStripMenuItem / pasteToolStripMenuItem / sortToolStripMenuItem
gradientToolStripMenuItem / findToolStripMenuItem / mainmenuMergeToolStripMenuItem
nudStartingIdx / nudSteps / ckbAllowCycle / ckbBack2Front / rbtnJumpToStart / rbtnPaste2End
palPanel1.Selections / ColorPreview / FindColorPreview / MergeTitle / SortTitle
```

---

## 2. Palette Studio 是什么

- **定位**：RA2/TS `.pal` 单文件编辑器（不是动画工具、不是 SHP 工具）。
- **技术栈**：C# / .NET Framework 4.7.2 / WinForms；依赖 `ImageProcessor.dll`（图片导入）与 `System.ValueTuple.dll`。
- **界面结构**（由控件名还原）：
  - `palPanel1`（256 色面板，支持 Ctrl/Shift 多选）＋ 当前色 R/G/B 三滑块 ＋ 背景色对照
  - 顶部菜单：文件 / 编辑 / 工具 / 设置 / 关于
  - 工具：Gradient（梯度）、Find（找最近色）、Export template（导出模板）、Merge（合并颜色）、Sort（排序）
- **新建流程**：`New` → 从 `Templates/Template.ini` 的树里挑一个模板 → 生成 256 色初始盘。

### 2.1 模板树

```
Template.ini
├─ Animations  → AnimTem_Exp1 … AnimTem_Exp10   （火焰/爆炸色调，10 套）
├─ Colors      → Color_Red/Green/Blue/Yellow/Cyan/Purple/Mix1/Mix2（8 套色系）
└─ Units       → Unit_Remap_Red/Red2/Green/Green2/Blue（5 套阵营重映射色）
```

每个 `AnimTem_Exp*.ini` / `Color_*.ini` / `Unit_*.ini` 都是 3.8 KB（= 256 行颜色 + 头部），
都是**完整的一盘 256 色**，不是「在原盘上改一段」。

---

## 3. 功能清单（Palette Studio → 本工具）

| 能力 | Palette Studio | 对本项目价值 | 本次处理 |
|---|---|---|---|
| 打开/保存 `.pal` | ✅ 主功能 | 已有（`pal.ts` + `/api/pal/*`） | 保持 |
| 单色编辑（R/G/B 滑块） | ✅ | 已有（调色板页右栏） | 保持 |
| 多选（Ctrl/Shift） | ✅ | 中（批量调色的作用域） | 用「索引区间」替代，未做框选 |
| 片段复制/粘贴（跨盘） | ✅ | 低 | 未做 |
| **Gradient 梯度生成** | ✅ 起始索引 / 长度 / 起止色 / 从后向前 / 允许循环 | **高**：这是构造循环色带的唯一正确姿势 | 后端 `makeGradient` + `/api/pal/gradient` 已实现；UI 暂未开 |
| **Merge colors 合并颜色** | ✅ 「压到 N 色」 | 中高：做 PCX/小图时有用 | 后端 `mergePalette` + `/api/pal/merge` 已实现；UI 暂未开 |
| **Find nearest 最近色** | ✅ 加权距离 | 中：调色助手 | 后端 `nearestColor` + `/api/pal/find` 已实现 |
| Import 图片→调色板 | ✅ 可设最大色数 | 中 | 已有 `paletteFromRgba`（SHP 导入路径），未做独立入口 |
| Export template（导出为 ini 模板） | ✅ | 低（本工具直接存 `.pal` 更通用） | 不做 |
| Sort（按 R/G/B/H/S/B/灰/ARGB/综合 排序） | ✅ | 低 | 不做 |
| Undo/Redo（多步） | ✅ | 中 | 仅批量调色提供单步撤销（沿用现有 `撤销本索引修改` 风格） |
| 模板库内置 | ✅ 23 套 | 中：少了「起点」 | 不做内置库，改为「从现有 `.pal` 自动识别色带」（见 §5.4） |
| 模板导出 | ✅ | 低 | 不做 |
| 调色板动画（时间轴/帧/速度） | ❌ **不存在** | — | 见 §5 |

---

## 4. 数据格式（逐字节确认）

### 4.1 `PalStudio.ini` —— 不是配置，是语言包

```
[Settings]
CurrentLanguage=zh-cn            ; 只有这一项是真配置

[Language]
en-us=English / zh-cn=简体中文 / zh-tw=繁體中文

[RootNodes]
Nodes=Templates\Template.ini     ; 模板树入口
```

其余 600+ 行全是 `MainmenuXxx` / `MsglblXxx` / `StslblXxx` 三语 UI 字符串。**没有任何动画相关字段**。

### 4.2 `Templates/Template.ini` —— 目录树

```ini
[Node]
IsBody=false
DisplayName=Templates
HasChild=true
Children=Animations,Units,Colors

[Animations]
Path=Templates\Animations\Animation.ini
```

`Animation.ini` / `Color.ini` / `Unit.ini` 是二级目录，同样只有 `Children` + 每项 `Path`。

### 4.3 调色板模板格式（`AnimTem_Exp1.ini`）

```ini
[Node]
IsBody=true
DisplayName=AnimTem_Exp1
HasChild=false

[Body]
GlobalMode=ARGB
0=-50396929
1=-50406880
...
255=-56910949
```

- `GlobalMode=ARGB`：颜色以**有符号 32 位整数**存储，按 `0xAARRGGBB` 解释；
  取 `u = v & 0xFFFFFFFF` 后 `A=(u>>24)&0xFF, R=(u>>16)&0xFF, G=(u>>8)&0xFF, B=u&0xFF`。
- 全部 256 项都有值（缺项应为 0）。
- **实测 alpha 恒为 `0xFC`（252）**，不是常见的不透明 `0xFF`。推断是作者沿用了
  `Color.FromArgb(252, r, g, b)` 之类的固定值；导出到 `.pal` 时应丢弃 alpha。
- **这些是 8 位分量（0–255）**，而 RA2 `.pal` 是 6 位分量（0–63）。
  换算用 `v >> 2`（与游戏 `v << 2` 显示路径对齐）。

### 4.4 `AnimTem_Exp1` 的实际结构（实测）

把 256 项转成 RGB 后（下面用 8 位原值展示）：

| 索引 | 颜色 | 说明 |
|---|---|---|
| 0 | `#FF00FF` | 品红占位 / 真透明色 |
| 1 | `#FEDA20` | 亮黄（火焰最亮） |
| 1 → 223 | 每步约 −1～−2 | **一条等距、单调的火焰渐变**，终点 `#0A0501` |
| 224 → 255 | `#291405` → `#9B9B9B` | 灰阶（另一条单调渐变） |

- 相邻色距离（6 位域）：索引 1–223 段平均 **1.5**，非常均匀 → 这是「预烘好的色带」。
- 与 `Exp2` 比较：**255/256 项不同**（整盘换配色，不是局部改）。
- 10 套 Exp 的差别就是「渐变的起止色与分段位置」，例如 `Exp2` 的渐变被切成
  `1..47` 与 `51..236` 两段（不同火焰配色）。

> 这条观察很重要：模板 = **整盘成品**，所以它无法直接告诉我们「哪一段是动画区间」——
> 那需要我们自己从色盘里推断。这正是本项目 `detectGradientRanges` 的由来。

### 4.5 Gradient 对话框的参数（从语言资源还原）

| 控件 | 文案（zh-cn） | 语义 |
|---|---|---|
| `nudStartingIdx` | 起始颜色编号 | 渐变写入的起始索引 |
| `nudSteps` | 长度 | 参与填充的索引个数 |
| 起始色 / 结束色 | 红/绿/蓝 各一组 | 0–255 的 RGB 输入 |
| `ckbBack2Front` | 从后向前 | 反向填充 |
| `ckbAllowCycle` | 允许循环 | 首尾相接，让色带能无缝滚动 |

`Paste` 对话框（`PasteckbIgnoreSpaces` 忽视空缺 / `PasteckbReserved` 逆向填充 /
`rbtnJumpToStart` 遇到结尾跳转至开头）说明它还支持「循环粘贴颜色序列」——
本质仍然是**手工构造循环色带**，不是时间轴动画。

### 4.6 最近色算法

README 脚注提到：*"Now the program using quadratic probing to find the color. The formula is …"*，
并出现 `AdobeUCS` 字样（Adobe 通用颜色度量）。我们没能从 PDF 里完整取出公式（字体子集编码），
因此本项目改用**加权欧氏距离（redmean 近似）**，在 6 位域内计算，行为可预测、可测试。

---

## 5. 关键结论：RA2 里「调色板动画」到底是什么

### 5.1 art.ini 里真正存在的调色板键

| 键 | 适用对象 | 语义 | 出处 |
|---|---|---|---|
| `Palette=<file>.PAL` | **Animation** | 该动画改用指定调色板。带扩展名精确匹配；不带扩展名时引擎会拼剧场后缀（`temperat/snow/urban/…`）。文件名限 31 字符。不能与 `AltPalette` 同用 | [ModEnc² · Palette](https://modenc2.markjfox.net/Palette_(INI_flag)) |
| `AnimPalette=yes` | **Projectile** | 弹丸改用 `ANIM.PAL`（动画调色板），而不是单位调色板。默认 no | [ModEnc² · AnimPalette](https://modenc2.markjfox.net/AnimPalette) |

> 注意 `Tiled=yes` 词条里还有一条历史 bug：*Animations are hardcoded to use the AnimPalette=yes palette always*，
> Phobos Build 33 才修好。说明原版对「哪张色表」都管得很死，更不会暴露循环参数
> （[ModEnc² · Tiled](https://modenc2.markjfox.net/index.php?title=Tiled)）。

### 5.2 `.pal` 文件本身只有颜色

ModEnc² 的 PAL 词条把格式说得很死：`struct PAL { u8 red, green, blue } colours[256];`，
每分量 6 bit。文件中**没有任何时间、帧数、循环区间字段**
（[ModEnc² · PAL](https://modenc2.markjfox.net/index.php?title=PAL)）。

### 5.3 那水面/火焰为什么会动？

- **TMP 地形**：水面、岩浆地表是多帧 ISO 瓦片，由引擎逐帧切换（与调色板无关）。
- **SHP 动画**：多帧图像 + art.ini 的 `Rate=` / `LoopStart=` / `LoopEnd=` / `PingPong=` / `Reverse=`。

所以「调色板动画」在 RA2 语境下，**只能是创作辅助**：

1. 用一段循环色带 + 多帧 SHP（每帧把索引整体旋转一次）来伪装成流动；
2. 或者干脆用调色板自带的重映射色（16–31）做静态区分。

本项目两条都支持：动画元数据可预览、可导出，并明确告诉用户「要动就导出多帧 SHP」。

### 5.4 从「现有色盘」反推动画色带

既然模板是整盘成品，我们提供 `detectGradientRanges()`：
扫描 256 色，找**三通道差分各自不变号**的连续单调段，并过滤掉
「一大片近似色 + 首尾两次陡跳」的假渐变（变化密度阈值）。

实测（6 位域）：

| 色盘 | 识别结果 |
|---|---|
| `AnimTem_Exp1` | `[2..224]` 长度 223，总色差 109，密度 0.42 |
| `AnimTem_Exp2` | `[51..236]` 长度 186 密度 0.43；`[1..47]` 长度 47 密度 0.98；`[236..255]` 长度 20 密度 1.0 |
| `unittem.pal` | 8 段（最长 `0..31`，另含 `32..63`、`64..79` … 每 16 色一组） |

在真实第三方模板上能命中主动画色带，说明算法可用；UI 的「自动识别」按钮会优先选
**不包含索引 0**（SHP 透明色）的最长段。

---

## 6. 集成实现

### 6.1 模块划分

| 文件 | 职责 |
|---|---|
| `src/formats/pal-anim.ts` | 动画数据模型、帧数/偏移、逐帧旋转、art.ini 生成与回读、JSON 存档 |
| `src/formats/pal-ops.ts` | 批量调色、渐变生成、最近色、合并颜色、动画段识别、调色板比较 |
| `src/server/index.ts` | 新增 8 个路由（见 §6.3） |
| `web/js/pal-anim.js` | 前端「调色板动画」+「批量调色」面板 |
| `web/js/pal-editor.js` | 新增 `applyColors()`（整盘替换 + 重绘 + 广播 + 标 dirty） |
| `test/pal-anim.test.ts` / `test/pal-ops.test.ts` | 35 项单测（含真实模板 fixture） |

### 6.2 数据模型

```ts
type PaletteDirection = 'forward' | 'reverse' | 'pingpong';

interface PaletteAnimation {
  name: string;            // 名称（导出注释与 UI）
  start: number;           // 起始索引 0..255
  length: number;          // 参与循环的索引个数 2..(256-start)
  speedMs: number;         // 每步毫秒 16..10000
  direction: PaletteDirection;
  enabled: boolean;
  paletteFile?: string;    // art.ini 的 Palette= 值
  note?: string;
}
```

帧数与偏移（与后端、前端、测试三处同构）：

```
frames(forward/reverse) = length
frames(pingpong)        = 2 × (length − 1)
offset(k) = forward  : k mod frames
            reverse  : (frames − k) mod frames
            pingpong : k ≤ length−1 ? k : 2(length−1) − k
旋转语义  : out[start + i] = src[start + ((i + offset) % length)]
```

### 6.3 API

| 路由 | 请求 | 返回 | 说明 |
|---|---|---|---|
| `POST /api/pal/analyze` | `{ path? \| colors?, minLength?, minDelta?, minDensity? }` | `{ ranges[], stats }` | 自动识别动画色带 |
| `POST /api/pal/batch` | `{ path? \| colors?, ops:{brightness,contrast,saturation,hue,gamma,range,skipIndex0} }` | `{ colors, changed, range }` | 批量调色（不落盘） |
| `POST /api/pal/gradient` | `{ path? \| colors?, gradient:{start,length,from,to,backToFront,cycle} }` | `{ colors, steps, range }` | 对标 Gradient 对话框 |
| `POST /api/pal/find` | `{ path? \| colors?, target:[r,g,b], indices? }` | `{ index, color, distance }` | 最近色 |
| `POST /api/pal/merge` | `{ path? \| colors?, target }` | `{ colors, mapping, palette, mergedCount }` | 中位切分合并 |
| `POST /api/pal/diff` | `{ pathA \| colorsA, pathB \| colorsB }` | `{ changedCount, diff… }` | 两盘比较 |
| `POST /api/pal/anim/plan` | `{ animations[] }` | `{ plan:[{name,frames,offsets[],meta}] }` | 帧计划（前端预览用） |
| `POST /api/pal/anim/export` | `{ section, paletteFile?, animPalette?, rate?, extra?, animations[], sourcePalette?, outPath?, outJson? }` | `{ text, path, jsonPath?, animations[] }` | 写 art.ini + 可选 JSON |

### 6.4 art.ini 导出示例（真实产物）

```ini
; ===== 红警2素材工坊 · 调色板段（Palette Studio 能力整合） =====
; 生成时间：2026-10-25 16:09:31
; 源调色板：unittem.pal
;
; 说明：原版 RA2/YR 引擎**没有**调色板循环（palette cycling）INI 参数。
;       本段只包含引擎真正识别的键；下面的 @palette-animation 是给本工具/
;       协作者读的元数据（游戏会当注释忽略）。
;       想要「流动的水/火焰」，请用本工具按这些参数导出多帧 SHP（每帧旋转一次索引），
;       再配合 Rate / LoopStart / LoopEnd / PingPong 让它循环。

[MYWATER]
Palette=MYWATER.PAL
Rate=80
Layer=ground

; ---- 调色板动画元数据（本工具专用，游戏忽略）----
; @palette-animation name=water start=1 length=16 speed=80 dir=forward frames=16 enabled=yes
; @palette-animation name=glow start=100 length=24 speed=120 dir=pingpong frames=46 enabled=yes note=水面高光
```

同时可选写一份 JSON 存档（可回读）：

```json
{ "version": 1, "tool": "ra2-asset-studio", "palette": "unittem.pal",
  "animations": [{ "name": "water", "start": 1, "length": 16, "speedMs": 80,
                   "direction": "forward", "enabled": true }] }
```

### 6.5 UI

调色板页新增两块（顶部有「调色板动画 ↓ / 批量调色 ↓」锚点条，因为 16×16 色格很高、新面板在下方）：

**① 调色板动画**：起始索引 / 长度 / 速度 / 方向 / 帧进度 → 循环预览条（暖色描边标出参与循环的区间）
→ art.ini 段名 + `Palette=` + 导出按钮 + 说明 + 日志。

**② 批量调色**：亮度 / 对比度 / 饱和度 / 色相 / 伽马 五个滑块 + 索引区间 + 跳过索引 0 + 应用/撤销 + 日志。

预览的旋转完全用服务端下发的 `offsets[]` 表实现，保证「预览所见 = 导出/测试所算」；
服务端不可用时退化为本地同一套公式（仍可预览）。

---

## 7. 取舍

**做了**（都有测试或实测）：

- 动画数据模型 + 帧计划 + 逐帧旋转（`pal-anim.ts`）
- 循环预览 UI（真实浏览器验证：帧号推进、颜色变化、暂停、区间高亮）
- art.ini 导出（真实键 + 可回读元数据 + JSON 存档）
- 批量调色（5 个参数 + 区间 + 跳过透明色 + 撤销）
- 动画段自动识别（在 Palette Studio 真实模板上验证）
- 渐变 / 最近色 / 合并 / 比较（后端 + API，未开 UI）

**没做（及原因）**：

| 项 | 原因 |
|---|---|
| 多选（Ctrl/Shift） | 现有 UI 是单色选择 + 索引区间；引入框选要重写色格交互，收益不抵风险 |
| 色盘片段复制/粘贴 | 用「导出 `.pal` + 另存为」即可覆盖主场景 |
| Sort 排序 | 会打乱索引与 SHP 像素的对应关系，实战价值低、误操作代价高 |
| Export template | 本项目直接存 `.pal`（游戏直接用），模板 ini 只是它的内部格式 |
| 内置 23 套模板库 | 换了个更实用的入口：从现有色盘**自动识别**色带；需要预设时可直接打开 `anim.pal` 等现成文件 |
| 「调色板循环」作为游戏功能 | 引擎不支持，做了等于骗人；改为导出多帧 SHP 的元数据 |

---

## 8. 验证记录

### 8.1 编译与单测

```
node node_modules/typescript/bin/tsc -p tsconfig.json   → exit 0
node scripts/run-tests.js pal                            → tests 35, pass 35, fail 0
```

覆盖点（摘要）：

- 动画：参数校验、越界/速度/方向拦截、三种方向的帧数与偏移序列、旋转不污染入参、走满一圈回原位、多条叠加顺序、元数据行往返、art.ini 真实键断言（**确认没有虚构 `Start=`/`Speed=`**）、禁用项不导出、缺段名抛错、JSON 存档往返。
- 调色：亮度/对比度/饱和/色相/伽马的方向正确性、区间与 `skipIndex0`、渐变端点/循环/反向、最近色精确命中、合并后不同色 ≤ 目标且 mapping 自洽、**真实模板上识别出 `1..223` 火焰渐变**、平台段不被误判、`unittem.pal` 命中项密度达标、调色板比较定位单点差异。

### 8.2 API 实测（本地服务，`test/fixtures/unittem.pal`）

```
analyze  → 8 段，最长 0..31（长度 32，密度 0.52）
batch    → brightness+15: changed=255，索引 16 (63,0,0)→(63,10,10)
          hue+90 区间 16..31: changed=16，索引 16 → (32,63,0)，索引 0 未动
merge    → target=12：palette 12 色，mergedCount=255，mapping 256 项
find     → 最接近 (0,0,63) = 索引 196 (21,21,39)，距离 69.912
diff     → 自身比较 changedCount=0
plan     → water: frames=16, offsets=0,1,2,3,4,5；fire(pingpong,len40): frames=78
export   → 写入 out/pal-anim-test/mine.ini + mine.json（内容见 §6.4）
```

### 8.3 界面实测（headless Edge + CDP，`out/ui/result.json`，16 项全绿）

| 验证项 | 结果 |
|---|---|
| 打开工坊 / 切到调色板页 | ✅ |
| 顶部锚点条定位面板 | ✅ top=443 |
| 两个面板渲染 + 色带 256 格 + 网格 256 格 | ✅ |
| 区间高亮（长度 16，起点 1 个粗框） | ✅ |
| 服务端帧计划下发（frames/offsets 一致） | ✅ |
| 播放中帧号推进（6 → 11） | ✅ |
| 播放中色带颜色变化（`rgb(236,236,236)` → `rgb(184,184,184)`） | ✅ |
| 暂停生效 | ✅ |
| 自动识别填入区间（32..63，密度 1.0） | ✅ |
| 批量调色生效（索引 40：46→63）+ 标记未保存 | ✅ |
| 撤销恢复原色 | ✅ |
| 导出 art.ini 成功（含 `@palette-animation`） | ✅ |
| 原有选色功能（索引 33、HEX、R 滑块） | ✅ |
| 保存按钮可用 | ✅ |
| 页面无未捕获异常 | ✅ |

截图：`out/ui/01-overview.png`、`02-palette.png`、`02b-pal-anim-panel.png`、
`02b1-anim-strip-zoom.png`（放大核对高亮）、`02c-pal-ops-panel.png`、
`03-anim-playing.png`、`04-batch-ops.png`、`05-export.png`、`06-legacy-select.png`。

> 说明：本会话权限档位禁止鼠标类工具，因此界面验证改为「CDP 驱动独立浏览器实例 + DOM 事件」，
> 每一步都读回真实 DOM/应用状态并截图，而不是只发请求。

---

## 9. 后续可做（按优先级）

1. **`/api/pal/anim/to-shp`：把动画段真正变成能动的 SHP**（把源 SHP 每帧的像素索引按 offset 表旋转，输出 N 帧 + 附一段 art.ini）。这是把「调色板动画」落进游戏的唯一正确路径。
2. Gradient / Merge / Find 的 UI 入口（后端已就绪，缺面板；可挂在「工具」下拉里）。
3. 多选与「把选中项作为动画区间」联动（选中若干索引 → 一键填入 start/length）。
4. 内置模板导入器：把 Palette Studio 的 `AnimTem_Exp*.ini` 读进来转 `.pal`（作者是第三方，需注意授权；仅作个人使用可加 `--import-template`）。
5. 撤销栈：把批量调色纳入全局 undo，而不是只保留一步。
