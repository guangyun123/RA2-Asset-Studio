# 任务封面制作器分析 & Cameo（建造栏图标）集成

> 分析对象：`<工具目录>\美工类\其他\任务封面制作器\任务封面制作器`
> 集成目标：在本项目里实现「任意 PNG → 60×48 cameo → SHP / PCX」
> 状态：**已完成并通过验证**（单元测试 13 项、全量 145 项、API 实测、真实浏览器 UI 实测 11 项）

---

## 一、结论摘要

| 问题 | 结论 |
|---|---|
| 这个工具能直接产出 cameo 吗？ | **不能**。它是 **Load Screen Builder 1.11**，做的是**任务载入画面**（800×520 阵营地图 + 目标框 + 单位肖像），导出载入画面 SHP + PAL |
| 它有没有可复用的 cameo 能力？ | **没有代码可复用**。exe 只有 73 KB（.NET + WinForms），逻辑全在载入画面合成上 |
| 它对我们有价值吗？ | **有**：附带 **98 张 76×60 单位肖像**（盟/苏/尤里/事件），可直接当 cameo 源图；`Settings.ini` 的 `[CameosList]` 还给了「阵营 + 中文名 → 文件名」的对照表，可作批量命名参考 |
| 集成方案 | **自研 cameo 管线**（不依赖该工具）：任意图 → 裁透明边 → 最近邻缩放 → 60×48 居中 → 可选底色/边框 → 量化到 `cameo.pal` → SHP 或 8 位 PCX |

---

## 二、工具分析

### 2.1 目录结构

```
任务封面制作器\
├─ 任务封面制作器.exe      73,728 B   .NET/WinForms 主程序（窗口标题 "Load Screen Builder 1.11"）
├─ ImageLib.dll             7,168 B   托管封装：GDI+ 的打开/保存（PDB 路径 c:\CnCTOOLS\Projects\LDRSCRBUILDER）
├─ LDSBLD.chm             166,819 B   帮助（含 Main.htm / Tutorial.htm / Customize.htm）
├─ Settings.ini             4,400 B   GBK 编码，见 2.2
└─ Templates\                        145 张 PNG + readme.txt
```

作者信息：`Settings.ini` 头部写着 `by VK`、`补完 永恒_叶`；`Templates\readme.txt` 说明素材作者是 **Blade**（The Project mod），要求署名、禁止再分发。

### 2.2 `Settings.ini`（GBK / CP936，不是 UTF-8）

两个节，共 127 条：

- **`[SymbolsList]`（29 条）**：任务标记图标。24 个方位箭头（步兵/空投/战斗/海军/坦克 × 6 个方向）+ 5 个盾牌（海军/防御/装甲/重要人物/空盾）。
  格式：`序号 = 中文名[方位],文件名`
- **`[CameosList]`（98 条）**：单位肖像清单。
  格式：`序号 = 阵营 中文名,文件名`，阵营前缀 `A`（盟军 32）/`S`（苏军 32）/`Y`（尤里 30）/`E`（事件 4）。

样例：
```ini
13=A 美国大兵, all_GI.png
54=S 犀牛坦克, sov_rhitnk.png
77=Y 尤里兵营, yur_barks.png
95=E 闪电风暴, else_bolt.png
```

> 注意：这里的 "Cameo" 是该工具作者对「单位图标」的称呼，**不代表它生成 60×48 的建造栏 cameo**。这些 PNG 是给载入画面贴的**剧照**（76×60）。

### 2.3 `Templates\` 素材实测规格

| 类别 | 数量 | 尺寸 | 说明 |
|---|---|---|---|
| 单位肖像 | **98** | **76×60** | 90 张 8 位索引色 + 8 张 24 位 RGB；**全部 alpha=255（不透明）**；2.1–13.6 KB |
| 目标箭头 | 24 | 105×107 | 带透明边 |
| 阵营主画面 | 6 | 800×520 | `all_/sov_/psy_` × `2icomain/3icomain` |
| 世界地图 | 3 / 2 / 1 | 1034×520 / 1534×520 / 2068×1040 | 可拼接的长图 |
| 目标框 | 3 | 234×232 | `com_largetargetbox` 等 |
| 盾牌 | 5 | 25×31 | |
| 其它 | 4 | 294×289、300×301、39×38 等 | |

**关键点**：单位肖像是 76×60 的**不透明剧照**（含天空/地面背景），不是建造栏那种「深色底 + 单位俯视 + 边框」的图标。直接缩到 60×48 会是一张带背景的小照片——做 cameo 需要用户自己决定要不要加底色/边框，所以我们的实现把这两项做成可选参数。

### 2.4 程序能力（实机验证）

启动后窗口标题 `Load Screen Builder 1.11`，界面是**世界地图 + 目标框 + 绿色占位区**，状态栏 `Allied - 2` / `Current mode: Move small map`。

菜单实测（UIA 读取）：

| 菜单 | 项目 |
|---|---|
| 文件 | 另存 SHP… / 保存 as… / 退出 |
| 编辑 | （不可用项） |
| 查看 | （不可用项） |
| 工具 | 加载屏幕设定… / 载图设定… |
| 模式 | 缩小 map / 放大 map / 目标移动 |
| 帮助 | — |

可执行文件里的关键字符串（ASCII 提取）：

```
Templates\readme.txt
Settings.ini
Error: Can't find Settings.ini file in application directory!
Error: File Settings.ini invalid!
Templates\%s
Templates\com_largetargetbox.png
Templates\com_smalltargetbox.png
Templates\com_worldmap2x.png
%sTemplates\%s_worldmap.png
%sTemplates\%s_%1dicomain.png
*.shp        *.pal
SHP file open error!        PAL file open error!
Please select screenshot in the load screen settings dialog
CameosList
```

→ **没有任何 cameo / 60×48 相关代码**；`*.shp` `*.pal` 是载入画面的读写。

### 2.5 工作流（`readme.txt` + 程序行为推断）

1. 选阵营与版本（`all/sov/psy` × `2icomain/3icomain`），载入 800×520 模板 + 配套世界地图；
2. `Templates\readme.txt` 说明模板用**颜色编码**占位：**蓝 RGB(0,0,255)=透明**、**绿 RGB(0,255,0)=贴自制截图**、**黄=阵营色**（盟 97,80,255 / 苏 206,0,0 / 尤里 206,30,250）；
3. 用户在「载图设定…」对话框里选地图截图，程序把它贴进绿色区域（换股、拉伸由「模式」菜单操作）；
4. 目标框贴在左上角 (346,52)；可叠加箭头、盾牌、单位肖像（76×60）；
5. 「另存 SHP…」导出载入画面 SHP（+ PAL），在 `mission*.ini` 里引用。

与 cameo 无关，但**这解释了 76×60 这个尺寸的来历**：它是载入画面模板留的图标位尺寸。

### 2.6 可复用性评估

| 能力 | 可复用 | 说明 |
|---|---|---|
| cameo 生成 | ✗ | 完全没有；集成必须自研 |
| 76×60 单位肖像 | ✓ | 可作 cameo 源图（本项目的批量接口直接跑通 36 张） |
| `[CameosList]` 对照表 | ✓ | 「中文名 → 文件名」可作批量命名/清单参考 |
| 目标框 / 箭头 / 盾牌 | △ | 可作 cameo 装饰边框的素材，但尺寸与 60×48 不符，需另裁 |
| 载入画面合成 | ✗（未实现） | 属于另一个功能域，本次不做；见第七节「后续」 |

---

## 三、Cameo 规格与处理方案

### 3.1 规格依据

- 建造栏图标 = **60×48**、调色板 **`cameo.pal`**；
- 原版 `art.ini`：`Cameo=` 指向 SHP；
- Ares / Phobos：额外支持 `CameoPCX=` 指向 **8 位 PCX**；
- 如需 cameo 调色板：从你自己的 **SHP Builder / SHPShellExt** 安装目录里取
  `Palettes\RA2\cameo.pal`（这两个路径是本机工具目录，**不在本仓库**）。

**实测 `cameo.pal` 特征**（768 字节，6 位分量）：

- 索引 **0 = `#0000FC`（蓝）** —— 和 `unittem.pal` 的索引 0 相同，即「索引 0 = 透明色」；
- 前 32 项几乎都是浅色（白/浅灰/浅蓝），是 cameo 的通用高光段；
- 因此：**不透明像素绝不能落在索引 0**，否则图标会被抠掉一块。

### 3.2 处理流程

```
输入图（PNG/BMP/TGA/PCX）
   │
   ├─① 裁掉透明边（trim，默认开；整幅不透明则跳过）
   │      —— 让主体尽量大，避免图本身留白把 unit 缩成一小块
   ├─② 按 fit 计算缩放（contain 完整放入 / cover 填满裁边 / stretch 拉伸）
   │      —— 缩放一律用**最近邻**，保住像素风，不产生插值混色
   ├─③ 贴到 60×48 画布，水平居中，垂直 center/top/bottom
   ├─④ 可选：铺底色（bgColor）、画边框（line 黑描边 / bevel 斜面）
   ├─⑤ 量化到 cameo.pal（跳过索引 0，透明像素才写 0）
   └─⑥ 输出：SHP（单帧 60×48，压缩方式 3）/ 8 位 PCX + 预览 PNG
```

**为什么自己构造 SHP 帧，而不复用 `imagesToShp`**：
`imagesToShp` 会按内容包围盒裁帧（`cx/cy` 变小、`x/y` 偏移），那是给游戏内单位用的；cameo 是固定尺寸 UI 元素，帧必须是**完整 60×48、x=y=0**，否则在建造栏里会错位。所以 `cameoToShp` 直接构造帧。

**SHP / PCX 同源一致**：先量化成索引，SHP 直接用；PCX 把索引还原成调色板自身的颜色再交给编码器，因此两条路线的像素完全一致（测试里逐像素比对 2880/2880 通过）。

### 3.3 参数

| 参数 | 取值 | 默认 | 说明 |
|---|---|---|---|
| `width` / `height` | 8–256 | 60 / 48 | 其它规格（如 TS）可改 |
| `fit` | `contain` / `cover` / `stretch` | `contain` | 完整放入 / 填满裁边 / 拉伸 |
| `padding` | 0–32 | 1 | 内容四周留白 |
| `bgColor` | `#RRGGBB` 或 `[r,g,b]` | 无（透明） | 填了就是整幅不透明 |
| `border` | `none` / `line` / `bevel` | `none` | `line` 默认 1px 纯黑；`bevel` 由底色（无底色则画面平均色）派生上亮下暗 |
| `borderColor` | 同上 | 自动 | 显式指定边框色 |
| `align` | `center` / `top` / `bottom` | `center` | 垂直对齐（水平恒居中） |
| `trim` | 布尔 | `true` | 先裁透明边 |
| `alphaThreshold` | 1–255 | 128 | 低于此值算透明 |
| `compression` | 0/1/2/3 | 3 | SHP 压缩方式，RLE-Zero 与原版一致 |

### 3.4 76×60 素材的推荐参数

`all_GI.png` 这类肖像（76×60、不透明）：

```jsonc
{ "fit": "contain", "padding": 1, "bgColor": "#10141c", "border": "bevel" }
// → 内容 58×46，缩放 0.763，SHP 3008 字节
```

想要"贴满"用 `{"fit":"cover","padding":0}`（缩放 0.8，填满 60×48）；
想要像素硬边不要留白用 `{"border":"line"}`。

---

## 四、实现

### 4.1 后端模块 `src/engine/cameo.ts`

| 导出 | 作用 |
|---|---|
| `CAMEO_WIDTH` / `CAMEO_HEIGHT` | 60 / 48 常量 |
| `resizeNearest(img, w, h)` | 最近邻缩放（像素中心采样，整数倍放大每格一致） |
| `trimTransparent(img, thr)` | 裁透明边；返回裁剪框与是否改动 |
| `buildCameo(src, opts)` | 主流程，返回 `{ image, layout }`（layout 含 content/scale/source/trimmed） |
| `cameoToIndexed(img, pal, thr)` | 量化成调色板索引（不透明像素不落索引 0） |
| `cameoToShp(img, pal, opts)` | 单帧 60×48 SHP（x=y=0，默认压缩 3） |
| `cameoToPcx(img, pal)` | 8 位调色板 PCX（带 769 字节尾部调色板） |
| `indexedStats(indices)` | 用色数 / 透明像素数（日志与校验用） |

复用了既有能力：`formats/image.ts`（`readImageFile`/`createImage`/`encodePng`）、`formats/pcx.ts`（`encodePcx`）、`formats/shp.ts`（`saveShpFile`）、`formats/pal.ts`（`parsePalFile`/`paletteToRgba`）、`engine/sprite.ts`（`rgbaToIndexed`）。

### 4.2 API（`src/server/index.ts`）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/cameo/preset` | 标准尺寸、默认调色板路径、可选枚举值 |
| POST | `/api/cameo/make` | 单张：`{ imagePath, outPath?, format:'shp'|'pcx', palettePath?, fit?, padding?, bgColor?, border?, borderColor?, align?, trim?, width?, height?, compression?, preview? }` |
| POST | `/api/cameo/batch` | 批量：`{ inputDir, outDir?, pattern?, ...同上 }` |

`/api/cameo/make` 响应示例：

```jsonc
{
  "ok": true,
  "outPath": "...\\out\\cameo\\all_GI.shp",
  "previewPath": "...\\out\\cameo\\all_GI.shp.preview.png",
  "format": "shp", "width": 60, "height": 48, "frameCount": 1, "bytes": 3008,
  "scale": 0.763,
  "content": { "x": 1, "y": 1, "width": 58, "height": 46 },
  "source":  { "width": 76, "height": 60 },
  "trimmed": { "x": 0, "y": 0, "width": 76, "height": 60 },
  "colors": 124, "transparentPixels": 0
}
```

预览文件名特意保留输出扩展名（`xxx.shp.preview.png` / `xxx.pcx.preview.png`），同一张图两种格式都生成时不会互相覆盖。

### 4.3 前端入口

- 页面：**SHP 动画 → 右侧栏「Cameo 制作」**（`web/index.html`）
- 脚本：`web/js/cameo-maker.js`（新增）、`web/js/api.js`（加 `cameoPreset/cameoMake/cameoBatch`）
- 样式：`web/style.css` 的 `.cameo-form` / `.cameo-preview`
- 版本号：`?v=51` → **`?v=52`**（全站脚本一起 bump）

功能：源图路径 + 「浏览」（复用 `FileBrowser`，只列 PNG/BMP/TGA/PCX）、输出路径、格式、缩放方式、边框、留白、底色（勾选才生效）、调色板下拉（默认 `cameo.pal`）、「制作 Cameo」/「批量…」、60×48 预览、日志。

### 4.4 测试

`test/cameo.test.ts`（13 项，全部通过）：

- 最近邻：整数倍放大每格一致；缩小不产生插值混色
- 裁透明边：裁到内容框；整幅不透明图保持原样
- 版面：contain 60×48 / 居中 / 四周透明；bgColor 后无透明像素；cover 填满；stretch 无留边
- 边框：line 四边纯黑；bevel 上边比下边亮且等于「底色 + 70」
- 量化：不透明像素不占用索引 0
- SHP：单帧 60×48、x=y=0、压缩 3、落盘回读逐像素一致
- PCX：60×48、透明像素数与 SHP 索引 0 数量一致、颜色偏差 ≤4
- 真实素材：`test/fixtures/ECM.shp` 的帧 → cameo；`all_GI.png`（76×60）→ 60×48 并写出 SHP/PCX

---

## 五、验证记录

| 项目 | 结果 |
|---|---|
| `npx tsc -p tsconfig.json` | 通过（0 错误） |
| `node scripts/run-tests.js`（全量） | **145/145 通过**，无回归 |
| `GET /api/cameo/preset` | 返回 60×48、`cameo.pal` 绝对路径、枚举值 |
| `POST /api/cameo/make`（SHP） | 成功，3008 字节，用色 124，预览已生成 |
| `POST /api/cameo/make`（PCX） | 成功，3680 字节，预览与 SHP 不冲突 |
| 错误路径 | 文件不存在 / 非法格式 / 非法颜色 均返回明确中文错误 |
| `POST /api/cameo/batch` | `Templates\all_*` **36/36 成功**，输出 36 个 SHP（105.8 KB） |
| 真实浏览器 UI（独立 Chromium + CDP） | **11/11 通过**：面板元素齐全、SHP 页切换、调色板 22 项且默认 `cameo.pal`、尺寸标签 60×48、浏览选择器（PNG/BMP/TGA/PCX）、底色启用、制作成功、日志正确、预览 60×48 显示、无未捕获 JS 错误 |
| 视觉检查 | 放大 6×/8× 对比原图与 4 种参数产物：像素清晰无糊、边框正确、无错位 |

---

## 六、使用说明

### 6.1 界面操作（推荐）

1. 启动：`node dist/src/cli.js web`，浏览器打开提示的地址；
2. 切到「SHP 动画」→ 右栏「Cameo 制作」；
3. 点「浏览」选源图（或直接粘贴路径）；
4. 选格式（SHP / PCX）、缩放方式、边框、留白；需要深色底就勾「底色」并选色；
5. 点「制作 Cameo」，预览与日志会显示结果；产物在 `out/cameo/`（或你填的输出路径）。

### 6.2 命令行/接口

```powershell
# 单张 → SHP
$body = @{ imagePath='D:\素材\units\MYUNIT.png'; format='shp'; bgColor='#10141c'; border='bevel' } | ConvertTo-Json
Invoke-RestMethod -Uri 'http://127.0.0.1:7799/api/cameo/make' -Method Post `
  -ContentType 'application/json; charset=utf-8' `
  -Body ([System.Text.Encoding]::UTF8.GetBytes($body))

# 批量（整个目录）
$body = @{ inputDir='D:\素材\units'; pattern='my_'; format='shp'; bgColor='#10141c' } | ConvertTo-Json
Invoke-RestMethod -Uri 'http://127.0.0.1:7799/api/cameo/batch' -Method Post `
  -ContentType 'application/json; charset=utf-8' `
  -Body ([System.Text.Encoding]::UTF8.GetBytes($body))
```

### 6.3 在游戏里用

`art(md).ini`（原版路线，SHP）：

```ini
[MYUNIT]
Cameo=MYUNITICON.SHP
```

Ares / Phobos（PCX 路线）：

```ini
[MYUNIT]
CameoPCX=MYUNITICON.PCX
; 或同时保留 SHP 作为回退
Cameo=MYUNITICON.SHP
```

> 用本项目「渲染出图 → 生成 art.ini」也能顺带产出 `CameoPCX=` 段。

---

## 七、局限与后续

**已知局限**

1. **名字条不在 cameo 里**：RA2 的建造栏文字由 sidebar 文本绘制，cameo SHP 只放图；不要在 60×48 里画文字。
2. **批量不筛内容**：`/api/cameo/batch` 会处理目录里所有 PNG/BMP/TGA/PCX，包括 800×520 的主画面（会缩成一张小图）。建议用 `pattern` 过滤，或只指向单位图目录。
3. **不透明素材需要人工选底色**：`all_*.png` 这类剧照没有透明边，加不加底色/边框是审美选择，工具不替你决定。
4. **量化误差**：`cameo.pal` 是 6 位色，8 位输入最多有 ±3/通道 的量化误差（游戏内正常，肉眼看不出）。
5. **未实现载入画面功能**：该工具的主业务（800×520 载入画面合成、目标框/箭头/盾牌叠加、导出 SHP+PAL）本次没有做。

**既有问题（非本次改动引入，建议另行修复）**

- `web/js/dashboard.js` 第 28 行调用了 `renderRecent()`，但全项目**没有该函数定义**（全局搜索仅此一处调用）→ 首页「总览」初始化抛 `renderRecent is not defined`，导致「最近打开的文件」「素材样本」区块卡在「加载中…」。修复方式：补上该函数或删除该行调用。

**后续可做**

- 把「载入画面合成」做成独立功能：绿色占位区自动贴地图截图 + 目标框 + 阵营色重映射 + 输出 SHP/PAL（工作量中等，但和 cameo 是两条线）；
- cameo 的「原版边框素材」：可从 `com_target_*` / 盾牌图裁 60×48 边框模板，做成 `border: 'ra2frame'` 预设；
- 批量时自动读取 `[CameosList]` 中文名生成清单（CSV），方便对着 `art.ini` 核对。
