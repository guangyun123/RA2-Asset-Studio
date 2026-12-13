# 红警2素材格式规格（逆向确认版）

> 本文件由 Team Lead 基于 **SHP Builder 3.3.6 / HVA Builder / vcf VoxelViewer 源码** + **真实游戏文件**交叉验证得出。
> 每一项都标注了验证来源。队友实现时以本文件为准，遇到不确定处先用真实样本做 round-trip 验证。

---

## 通用约定

- 所有多字节整数为 **little-endian**。
- 枚举/索引：调色板索引 0 通常为透明。
- 真实样本目录：`<游戏目录>3\`（RA2/YR + Mental Omega 3 游戏本体）
- 测试 fixture 已复制到 `test/fixtures/`（如果不存在，运行测试会自动复制）。

---

## 1. PAL 调色板（已实现：`src/formats/pal.ts`）

- 固定 **768 字节**，每项 3 字节 **R,G,B**。
- 每个分量 **6 位（0..63）**，显示时左移 2 位扩展为 8 位（`v << 2`）。
- 验证：`VXL\vxlse\palettes\RA2\unittem.pal`（max=63，总长 768）。
- 透明色约定：索引 0。

---

## 2. SHP 精灵动画（已实现：`src/formats/shp.ts`）

### 头部（8 字节）
| 偏移 | 类型 | 字段 | 说明 |
|---|---|---|---|
| 0 | u16 | A | 未知，通常 0 |
| 2 | u16 | Width | 画布宽 |
| 4 | u16 | Height | 画布高 |
| 6 | u16 | NumImages | 帧数 |

### 帧头（24 字节 × NumImages，紧接头部）
| 偏移 | 类型 | 字段 | 说明 |
|---|---|---|---|
| 0 | u16 | x | 帧在画布中的偏移 |
| 2 | u16 | y | 同上 |
| 4 | u16 | cx | 帧实际宽 |
| 6 | u16 | cy | 帧实际高 |
| 8 | u8 | compression | 0/1=未压缩；2=行头+原始；3=行头+RLE-Zero |
| 9 | u8[3] | align | 填充 |
| 12 | u32 | transparent | 透明色（TColor） |
| 16 | u32 | zero | 未知，通常 0 |
| 20 | u32 | offset | **帧数据在文件中的绝对偏移** |

### 帧数据
- `compression = 0 或 1`：连续 `cx*cy` 字节调色板索引（无行头）。
- `compression = 2`：每行 `u16 行长`（含 2 字节头）+ `行长-2` 字节原始像素。
- `compression = 3`（RLE-Zero）：每行 `u16 行长`（含头）+ 数据流：
  - `0x00 + count` → count 个零（透明）像素
  - 其它字节 → 一个像素
  - 行内像素总数 = cx。

### 验证样本
| 文件 | 帧数 | 尺寸 | 压缩 | 结论 |
|---|---|---|---|---|
| `test/fixtures/ECM.shp` | 1 | 42×20 | 3 | offset=32 |
| `test/fixtures/sqdg_w.shp` | 30 | 198×198 | 3 | 帧头区 8+30×24=728 后紧跟数据 |
| `test/fixtures/spldbr.shp` | 1 | 456×25 | 0 | 原始像素 |
| `test/fixtures/result.shp` | 1 | 19×14 | 1 | 原始像素 |

### 逆向来源
- **说明**：以下 `reference/shpbuilder-src/*.pas` 是逆向时参考的 **OS SHP Builder 源码**（作者 **Boll**，Mozilla Public License）。
  **这些文件不在本仓库**，仅列出文件名以说明格式知识的来源。

- `reference/shpbuilder-src/Shp_File.pas`（THeader/THeader_Image 定义、Decode3/Encode3/get_run_length）
- `reference/shpbuilder-src/Shp_Engine.pas`（LoadSHP/SaveSHP 流程，`F.Seek(offset, soFromBeginning)`）
- `reference/shpbuilder-src/SHP_RA_File.pas`（RA1/TD 旧格式变体：`TSHPTDHeader` 带 NumImages/A/B/Width/Height/C+Offset）
- `reference/shpbuilder-src/Mix_File.pas`（MIX 常量）

---

## 3. VXL 体素模型（已实现：`src/formats/vxl.ts`）

### 头部（802 字节）
| 偏移 | 类型 | 字段 | 说明 |
|---|---|---|---|
| 0 | char[16] | magic | `"Voxel Animation\0"` |
| 16 | u32 | unknown | = 1 |
| 20 | u32 | numSections | |
| 24 | u32 | numSections2 | 同上 |
| 28 | u32 | bodySize | BodyOfs → Tailers 的字节数 |
| 32 | u8 | startPaletteRemap | 通常 16 |
| 33 | u8 | endPaletteRemap | 通常 31 |
| 34 | u8[768] | paletteData | 几乎永远全 0（"never used"） |

### Section 头（28 字节 × N）
`char name[16]`（ASCIIZ，如 `Body`/`Turret`/`anim01`）+ `i32 number` + `i32 unknown1(=1)` + `i32 unknown2(=2)`

### Body
各 section 的 span 数据。每节的 `SpanStart` 数组、`SpanEnd` 数组、span 数据依次紧排：

```
bodyOfs + spanStartOfs: i32 × (xSize*ySize)   // -1 = 空列
bodyOfs + spanEndOfs:   i32 × (xSize*ySize)   // inclusive 结束字节偏移
bodyOfs + spanDataOfs:  span 数据
```

### Tailer（每节一个，**两个变体**）
| 偏移 | 标准版 (104B) | 紧凑版 (92B) | 说明 |
|---|---|---|---|
| 0 | i32 | i32 | spanStartOfs（相对 BodyOfs） |
| 4 | i32 | i32 | spanEndOfs |
| 8 | i32 | i32 | spanDataOfs |
| 12 | f32 | f32 | det（单位缩放，真实单位 = 1/12） |
| 16 | f32[12] | f32[12] | 3×4 变换矩阵 |
| 64 | f32[3] | f32[3] | minBounds |
| 76 | f32[3] | f32[3] | maxBounds |
| 88 | i32 XSize, i32 YSize, i32 ZSize, i32 Unknown | **u8 XSize, u8 YSize, u8 ZSize, u8 Unknown** | 尺寸 |

> **注意（真实文件实测）**：`det` 与 `voxelSize=(maxBounds-minBounds)/size` **不相等**（真实单位 det=1/12≈0.0833，voxelSize≈0.98，差 12 倍）；`minBounds + maxBounds ≠ 0`（模型偏心，`Voxel.pas` 里的对称 bounds 只是新建空 section 的默认值）。不要把 det 当体素尺寸用。

- 判定方法：`fileLen - (bodyOfs + bodySize) === numSections * 92` → 紧凑版；`=== numSections * 104` → 标准版。
- 本机两个真实样本（xv-24.vxl / xv-24tur.vxl）都是 **92B 紧凑版**。
- 写出时默认沿用读取到的变体；`encodeVxl(vxl, {tailerVariant})` 可强制。

### Span 数据（每列 (x,y) 的 z 方向段序列）
```
loop:
  u8 skip        // 跳过 skip 个空 z
  u8 count       // 连续体素数
  (u8 colour, u8 normal) × count
  u8 count2      // 必须 == count
```
- `count == 0` 表示尾部哑段（剩余 z 全空），结束该列。
- `spanEnd` 为 **inclusive**（`SaveToFileBody` 中 `SpanEnd := FilePos - SpanDataOfs - 1`）。
- 单列数据可能以哑段 `/` 0,0` 收尾；`skip` 为单字节，zSize>255 时会被截断（目前按常识限制）。

### 法线表选择（重要）
`tailer.unknown` 决定该 section 用哪套法线表（**每节独立**，真实单位里两种并存）：
- `unknown == 2` → **TSNormals（36 条）**
- `unknown == 4` → **RA2Normals（245 条，index 0..244）**
- 实测：htnk 是 2（TS 表），gtnk/mtnk 是 4（RA2 表）；`xv-24` 是 4
- 读取方按 section 取表；0xFF 按无定义法线（中性）处理

### 验证样本
| 文件 | 节数 | 尺寸 | 变体 | 体素数 |
|---|---|---|---|---|
| `xv-24.vxl` | 4（anim01/anim00/anim02/anim03） | 180×103×66 | 92B | 285417/节 |
| `xv-24tur.vxl` | 1（Body） | 186×93×55 | 92B | 见测试 |

### 逆向来源
- `VXL/vcf/voxelview/Voxel.pas`：`TVoxelHeader` / `TVoxelSectionHeader` / `TVoxelSectionTailer` / `LoadFromFile` / `SaveToFileBody`
- 关键 packed 布局：`colour = (v & 0x0000FF00) >> 8`，`normal = v & 0xFF`，`used = v & 0x00010000`

---

## 4. HVA 动画（已实现：`src/formats/hva.ts`）

```
u8  reserved[16]           // 全 0
u32 frameCount
u32 sectionCount
char sectionName[16] × sectionCount      // ASCIIZ
for each frame:
  for each section:
    f32 transform[12]      // 3×4 矩阵（行优先）
```

- 验证：`xv-24tur.hva` (88B) = 16+4+4+1×16+1帧×1节×48
- `xv-24.hva` (856B) = 16+4+4+4×16+4帧×4节×48
- 矩阵为单位阵时表示该 section 无动画。

### 平移列的单位换算（已验证）
HVA 矩阵的平移列 `t` 需要乘以该 section 的 `tailer.det` 才是模型单位：

```
model_t = HVA_t * tailer.det        // 真实 RA2 单位 det = 1/12
```

- 证据：`gtnk.vxl` 的 tailer 平移列 `(0.37660, -0.05164, -0.55544)` 与 `gtnk.hva` 的平移 `(4.51913, -0.61967, -6.66531)` 三项比值**精确为 12.0000**（= 1/det）；两条独立数据源互证
- 排除 `t * voxelSize`：那样 gtnk 车体 z 会下沉 6.7，而车体高仅 11.8，会半埋
- 注意：真实单位 `det`（=1/12）与 `voxelSize`（≈0.98）**不相等**（差 12 倍）；`det` 是「单位缩放」，`voxelSize` 是「bounds 跨度/网格数」

---

## 5. MIX 容器（已实现：`src/formats/mix.ts`）

### 结构（经 18 个真实 MIX 验证）
```
header（10 字节，注意非对齐）:
  u32 flags
  u16 cFiles      // 文件数
  u32 size        // 头部声明的数据区大小（不可靠，见下）
index: { u32 id; i32 offset; i32 size } × cFiles   // 12 字节/条
body
```
- **`offset` 是相对 body 起点的偏移**，不是相对文件头（`multimo.mix` 可证：offset=0, size=75, body@22, 22+75=97=文件长）。
- 旧式简单头（实测 expandmo10/11）：`u16 count@0 + u32 bodySize@2 + index@6`（**不是** u32 flags；按 u32 读会得到 0xd4000010）。
- `flags & 0x00010000` = 带校验：文件末尾追加 **20 字节 SHA1**（`langmd.mix` 实测：10+120+84,883,360+20 = 文件长）。
- `flags & 0x00020000` = 加密：布局 `flags(4) + key_source[80] + e[8] + 加密索引`，数据起点 = `84 + ceil((12n+6)/8)*8`。
  - 派生：对 XCC 内置 RSA 公钥模数（Base64 `AihRvNo…`，e=65537）做模幂 `key_source` → 56 字节 Blowfish key（XCC 的 `(高块<<312)+低块` 组合）
  - 解密：Blowfish ECB 解 `e[8]` 得 `cFiles = e[0] | e[1]<<8`，再解索引区
  - 已在 `ra2.mix`(21)、`ra2md.mix`(25)、`language.mix`(6) 上全部验证成功
- **`size` 字段不可靠**（expandmo41.mix 精确、expandmo99/thememo 完全不对），解析时按文件实际长度计算并给 warning。
- 部分第三方打包器写全 1 占位条目（expandmo94~99 / thememo），标记 `valid=false`。

### 文件名 → ID 哈希（已实证）
**标准 IEEE/zlib CRC-32（反射，poly 0xEDB88320，init/xorout=0xFFFFFFFF）对全大写文件名，再加 Westwood 4 字节补位**：
- 长度是 4 的倍数时 = 纯 IEEE CRC-32（`zlib.crc32(Buffer.from(name.toUpperCase()))`）
- 非 4 倍数时要把剩余字节按补位规则参与（`mixIdFromName` 已实现；`mixIdIeeeFromName` 保留纯 IEEE 对照）
- 验证：`ra2.mix` 21/21 命名、`expandmo41.mix` LMD 26/26、`RA2TS_L.BIK`（长度 11 补位）在 language/langmd/expandmo96/97 命中且内容为 "BIKi"
- 可测向量：
  - 4 倍数长度（两种算法相同）：`UIMD.INI`→`0xE99E00A7`、`MAINBTTN.PAL`→`0xC087631E`、`STARTBUT.SHP`→`0x3B7F5065`
  - 非 4 倍数（**必须补位**）：`KEYBOARDMD.INI`→`0x930BE675`（langmd.mix 命中，1869B）、`ECM.SHP`→`0x38088409`（expandmo90.mix 命中，249B，42×20）——纯 IEEE 版本 0 命中

### 文件名库
- 局部 LMD：`local mix database.dat`（ID `0x366e051f`，RA2 版）
- 全局：XCC 的 `global mix database.dat`（`loadMixNameMap` + `applyMixNames`，可把真实条目 100% 对回名字）

### 已知限制
- **写出加密 MIX 需要 RSA 私钥，未实现**（`createMix({encrypted:true})` 明确抛错）。
- 从 ra2.mix 取出的子 MIX（如 cache.mix）仍是加密的，可继续递归解析。

---

## 6. VPL 体素光照（已实现：`src/formats/vpl.ts`）

### 结构（完全解出，非推断）
```
头 16 字节:  u32[4] = [16, 31, 32, 0xCDCDCDCD]
  16  = 重映射起始色索引（与 VXL 的 StartPaletteRemap 同值同义）
  31  = 重映射结束色索引
  32  = 档位数（sector 数）
  0xCDCDCDCD = 未初始化垃圾（MSVC debug 填充，忽略）
调色板 768 字节: 256 × RGB，**8 位分量**。与 .pal 的 6 位换算（经 714 字节逐项验证）：
- 色号 **2..239**：`(v << 2) | 3`（不是 round(v*255/63)；52→211、41→167、30→123 均吻合，714/714 全等）
- 色号 **0 / 1 / 240..254 / 255** 是 RA2 特殊色，**不从 .pal 推算**：0=(0,0,0)、1=(171,0,171)、240..254=(255,0,255) 纯品红（越界占位约定）、255=(255,255,255)
重映射表 8192 字节: 32 sector × 256 colorIndex
```
### 语义（来自 .NET IL 反汇编 + 样本验证）
- `outPaletteIndex = remap[sector * 256 + colorIndex]`，结果再查 VPL 自带调色板得 RGB：
  `vplPalette[(remap[sector*256 + colorIndex]) * 3 + 0..2]`
- **表项是调色板索引**，不是 RGB/亮度（IL 铁证：`GetColorFromIndex` 里 `color = pUNITTEM[Sections[s].Context[i]]`）。
- 32 档 = 由暗到亮的亮度级（实测亮度比 0.619 → 1.681 单调递增），**第 8 档≈中性**（199/256 与恒等映射相同，亮度比 1.004）。
- 样本实测：`applyVpl(8, 1) = 1`、`applyVpl(0, 4) = 172`、`applyVpl(31, 255) = 15`。

### 待验证
- `normal → sector` 的映射规则（在 gamemd.exe 内，尚未挖出；目前渲染器按"光照强度决定 sector"近似）。

## 7. CSF 字符串表（已实现：`src/formats/csf.ts`）

游戏里所有界面文字、单位名、任务简报、EVA 播报都在这里。`.csf` = Compiled String File。

### 结构（十几份真实样本全部解析到文件末尾精确吻合）

```
头部 24 字节:
  u32 signature    = 0x43534620   ASCII " FSC"（即 "CSF " 的小端读法）
  u32 version      RA2/YR = 3（工具箱里也有写 0 的变体，按 3 处理）
  u32 labelCount   label 块数量
  u32 stringCount  value 块数量（一个 label 可挂多个，游戏实际不用）
  u32 unused       保留，实测 0
  u32 language     0=US 1=UK 2=德语 3=法语 4=西语 5=意语 6=日语 7=Jabberwockie 8=韩语 9=中文

label 块 × labelCount:
  u32 " LBL"       = 0x4c424c20
  u32 numValues    这个 label 后面挂几个 value 块（实测都是 1）
  u32 nameLen      名字字节数
  u8  name[nameLen] ASCII，**不含结尾 null**

value 块 × stringCount:
  u32 " RTS"       或 "WRTS"（= ASCII "STR " / "STRW" 的小端读法）
  u32 charCount    字符数（**不是字节数**，长度要 ×2）
  u16 data[charCount]  UTF-16LE，**每个码元按位取反**（char = ~u16 & 0xFFFF）
  （仅 WRTS）u32 extraLen + u8 extra[extraLen]   ASCII 附加串，如 `@0=Player`
```

### 关键坑（都实测踩过）

| 坑 | 说明 |
|---|---|
| **值是 `~c` UTF-16LE** | `~0x0041` 写成 `0xFFBE`。`MSG:PingInfo` 的 `0xFFAF 0xFF96 0xFF91 0xFF98` 取反后是 `Ping`，整串是 `Ping = %dms`。不取反会得到一串 U+FFxx 私用区乱码 |
| **charCount 是字符数** | 按字节读会差一半，后面全部错位。`ra2md.csf` 的 `MSG:PingInfo` charCount=11 → 占 22 字节 |
| **`WRTS` 块带附加串** | `ra2md.csf` 4854 条里 1204 条是 STRW，用来放 `@0=xxx` 格式化占位符说明。漏了这段会从该条往后全部错位 |
| **null 结尾不统一** | Westwood 原始工具写带 null 的，RA2/YR 发行版与国内工具（语言编辑器 / XCC）写的不带。本实现两种都吃，写回时沿用读到的风格，**未改动的条目字节级还原** |
| **label 名不是 null 结尾** | `ra2md.csf` 首个 `MSG:PingInfo` 的 nameLen 正好 12 = 名字字符数，紧跟 `" RTS"` |

### 验证样本

样本来自本机安装的游戏 / MOD（**不随仓库分发**，版权属于各自作者），所以这里只记特征，不列文件名：

| 特征 | 规模 | 用途 |
|---|---|---|
| 主字符串表（普通表） | 约 270 KB / 4000+ 条，其中上千条为 STRW | 验证主流程与 `extra` 字段 |
| 最大的一张表 | 约 740 KB / 7000 条 | 验证大表解析与性能 |
| 地图编辑器专用表 | 约 570 KB / 5000+ 条 | 验证不同来源的同一格式 |
| 中文表 | 约 2 KB / 20 条 | 验证 UTF-16（`~c`）不是 GBK |
| **空表** | **24 B / 0 条** | 长度正好等于头部，反证头部是 24 字节 |
| version 写 0 的变体 | 约 2 KB / 30 条 | 验证不依赖 version 字段 |

复现方式：把自己的 `.csf` 放进 `test/fixtures/`，或设环境变量：
`RA2_GAME_DIR`（游戏目录，脚本会自动取其中的 `ra2md.csf`）、`RA2_CN_CSF`（中文样本路径）。
找不到样本时相关用例自动跳过，纯内存用例（编解码 / 分组 / 改名）始终运行。

## 逆向来源

- ModEnc《CSF File Format》：头部与 label/value 块布局、语言枚举 —— <https://modenc2.markjfox.net/index.php?title=CSF_File_Format>
- YRpp `StringTable.h`：`CSF_SIGNATURE` / `CSF_LABEL_SIGNATURE` / `CSF_VALUE_SIGNATURE` / `CSF_EXVALUE_SIGNATURE` 四个常量与语言枚举 —— <https://github.com/Ares-Developers/YRpp/blob/master/StringTable.h>
- `cnc-formats`（Rust）`csf/mod.rs`：明确写出 "String values are encoded as bitwise-NOT UTF-16LE"，与本项目实测一致 —— <https://docs.rs/cnc-formats/latest/cnc_formats/csf/>
- Thyme 引擎 wiki《Compiled String File Format》：`num_labels` / `num_strings` / `langid` 语义
