# VPL 体素光照表格式（已完全解出）

> 结论来自 **.NET 程序 IL 反汇编**（不是猜），并用真实样本 `voxels.vpl` 逐字节验证。
> 分析者：reverse-analyst

---

## 0. 结论速览

```
VPL 文件 = 16 字节头 + 768 字节调色板 + 32×256 字节光照重映射表
        = 16 + 768 + 8192 = 8976 字节（恒定）
```

| 区段 | 偏移 | 长度 | 内容 |
|---|---|---|---|
| Header | 0 | 16 | 4 × `u32`：`16`、`31`、`32`、`0xCDCDCDCD` |
| Palette | 16 | 768 | 256 × RGB，**每分量 8 位**（0..255） |
| Sections | 784 | 8192 | 32 组 × 256 字节 |

**核心语义**（一句话）：

> `Sections[sector][colorIndex]` 存的是 **另一个调色板索引**（不是 RGB、不是亮度）。
> 渲染时：`outColorIndex = Sections[sector][voxelColorIndex]`，再查调色板得 RGB。
> `sector ∈ 0..31` 是光照档位（0 最暗 → 31 最亮，第 8 档 ≈ 不改变）。

---

## 1. 证据：`C&C VPL Editor V1.exe` 的 IL

- 文件：`VXL/vpl editor/C&C VPL Editor V1.exe`，67,584 B，PE32，**IL-only** managed
- SHA-256：`edef0671d7f8212b055b9ff94dbc6fa2b102656d14485efb24b27bfa98da5ce5`
- MVID：`9104c6c0-5c52-4c6c-bd59-0073d30fedef`
- 程序集：`C&C VPL Editor V1` v0.8.5.0，CLR v2.0.50727（VB.NET，`Microsoft.VisualBasic`）
- 关键类型：`VPLEditor10.modOther`（全局状态）、`sSection`、`sBookmark`

`modOther` 的静态字段（来自元数据）：

| 字段 | 类型 | 用途 |
|---|---|---|
| `FS` | `object` (FileStream) | 当前文件 |
| **`Header`** | `Single[]` (`r4[]`) | 4 个 float（作者把它当 float 用，见 §2.1） |
| **`Palette`** | `Byte[]` (`u1[]`) | 768 字节调色板 |
| **`Sections`** | `sSection[]` | 每节一个 |
| `pUNITTEM` | `Color[]` | 解析后的 256 色调色板（UI 显示用） |
| `Bookmarks` | `ArrayList` | 撤销/书签（与格式无关） |

`sSection` 只有一个字段：

| 字段 | 类型 |
|---|---|
| **`Context`** | `Byte[]` (`u1[]`) |

### 1.1 `LoadVPL()` —— MethodDef `0x06000065`，RVA `0x72C8`

IL 原文（摘录，逐条对应）：

```
ldarg.0 / ldfld currentFileName
ldc.i4.3                              // FileMode.Open
newobj .ctor                          // new FileStream(path, 3)
stsfld FS
...
call get_ASCII ; newobj .ctor          // new BinaryReader(fs, Encoding.ASCII)
stloc.0
ldsfld Header ; ldc.i4.0 ; ldloc.0 ; callvirt ReadSingle ; stelem.r4   // Header[0]
ldsfld Header ; ldc.i4.1 ; ...ReadSingle...                            // Header[1]
ldsfld Header ; ldc.i4.2 ; ...ReadSingle...                            // Header[2]
ldsfld Header ; ldc.i4.3 ; ...ReadSingle...                            // Header[3]
ldloc.0 ; ldc.i4 768 (0x300) ; callvirt ReadBytes ; stsfld Palette     // ← 768 字节！
loop i = 0 .. 31:
    ldsfld Sections ; ldloc.2 ; ldelema .sSection
    ldc.i4 256 (0x100) ; newarr System.Byte ; stfld Context             // new byte[256]
    ldsfld Sections ; ldloc.2 ; ldelema .sSection
    ldloc.0 ; ldc.i4 256 (0x100) ; callvirt ReadBytes ; stfld Context   // ReadBytes(256)
    ldstr "Section #" + (i+1) → 加进 lstSection                          // UI
    ...
ldloc.2 ; ldc.i4.s 31 ; ble.s  ← 循环上界 31 → 共 32 次
```

→ **16 + 768 + 32×256 = 8976**，与样本文件长度精确一致。

### 1.2 `SaveVPL()` —— MethodDef `0x06000066`，RVA `0x7424`

```
ldc.i4.2                              // FileMode.Create
newobj .ctor                          // new FileStream(path, 2)
... new BinaryWriter(fs, Encoding.ASCII)
ldc.i4.s 16 ; newarr System.Byte ; stloc.2          // byte[16] 局部头
ldloc.2[0]  = 16        (0x10)
ldloc.2[4]  = 31        (0x1F)
ldloc.2[8]  = 32        (0x20)
ldloc.2[12] = 205 ; [13] = 205 ; [14] = 205 ; [15] = 205     // 0xCDCDCDCD
callvirt Write(hdr)                    // 16 B
callvirt Write(Palette)                // 768 B
foreach section in Sections: callvirt Write(section.Context)   // 256 B × N
Close(); Close();
```

**重要**：写盘时头是**硬编码常量**（16 / 31 / 32 / 0xCDCDCDCD），并不回写 `Header[]` 的内容 —— 也就是说用这个编辑器保存，头永远是这 4 个值。

### 1.3 取色函数（证明 `Context[i]` 是"调色板索引"）

```
GetColorFromIndex(section: i2, index: i2) : Color          // MethodDef 0x0600008C
   color = pUNITTEM[ Sections[section].Context[index] ]

GetColorIndexFormIndex(section: i2, index: i2) : u1        // MethodDef 0x0600008D
   return Sections[section].Context[index]                  // 原样返回那个字节
```

两条 IL 都只有「取 `Sections[section].Context[index]` → 再拿它当索引去 `pUNITTEM`」。
**这是"值是调色板索引"的直接证据**（若它是 RGB/亮度，就不会再拿去索引调色板）。

### 1.4 UI 的旁证

- `lstSection` 里每项文字是 `"Section #" + (i+1)` → 32 行。
- `lstSColor` / `lstColor2` / `txtHex` + `ConvertTextToByte()`（MethodDef `0x0600008B`）：
  该函数把字符串按空格切开、给每段加 `"&H"` 前缀再 `ToByte`（VB 十六进制字面量），
  → 说明 UI 把 256 个字节以**十六进制字节序列**呈现与编辑（`CD 01 02 03 ...`）。

---

## 2. 字段详解

### 2.1 Header（16 B）

| 偏移 | 类型 | 实测值 | 含义 |
|---|---|---|---|
| 0 | u32 | **16** | 调色板重映射**起点**（与 VXL 头的 `startPaletteRemap` 同值同义） |
| 4 | u32 | **31** | 调色板重映射**终点**（与 VXL `endPaletteRemap` 同义） |
| 8 | u32 | **32** | 光照**档位数**（= Sections 数量）【推断：编辑器两处都硬编码 32，未从该字段读取】 |
| 12 | u32 | **0xCDCDCDCD** | 未初始化内存填充（MSVC/`new` 填充字节）。**无意义，读写时忽略** |

- 【已验证】样本第 1、2 个值与 VXL 的 `PaletteRemap = 16/31` 完全一致（见 `docs/FORMATS.md` §3）。
- 【已验证】编辑器把 4 个字段读成 **float32**（`ReadSingle`）。对这 4 个具体位模式，float32 读入再写出是**逐位往返**的（都落在次正规数区间，IEEE 往返无损），所以存的是整数还是 float 无法从这次往返里区分。**实现按 u32 读**（16/31/32/0xCDCDCDCD 作为 u32 才是自然值）。

### 2.2 Palette（768 B）

- **256 × RGB，每分量 8 位（0..255）**。实测最大分量 = 255。
- 与 `unittem.pal`（每分量 6 位，最大 63）**不是**逐字节相同，但换算关系是**精确**的（不是四舍五入）：

```
// 只对色号 2..239 成立（逐字节 714/714 全等）
VPL8[c] = ( PAL6[c] << 2 ) | 3            // 例：63→255, 59→239, 55→223, 52→211, 48→195, 44→179
```

验证（`unittem.pal` 16..31 = `63,59,55,52,48,44,41,37,33,30,26,22,19,15,11,8`）：

| pal6 | 63 | 59 | 55 | 52 | 48 | 44 | 41 | 37 | 33 | 30 | 26 | 22 | 19 | 15 | 11 | 8 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `(v<<2)|3` | 255 | 239 | 223 | 211 | 195 | 179 | 167 | 151 | 135 | 123 | 107 | 91 | 79 | 63 | 47 | 35 |
| VPL 实测 | 255 | 239 | 223 | 211 | 195 | 179 | 167 | 151 | 135 | 123 | 107 | 91 | 79 | 63 | 47 | 35 |

#### 哪些色号**不**来自 `.pal`

逐字节比对（`voxels.vpl` 自带调色板 vs `unittem.pal` 按 `(v<<2)|3` 展开）：

| 色号 | 情况 |
|---|---|
| **2..239** | `(v<<2)|3` **714/714 字节全等** |
| 0 | VPL = `(0,0,0)` 纯黑（`.pal` 值被丢弃） |
| 1 | VPL = `(171,0,171)` |
| **240..254** | VPL = **`(255,0,255)` 纯品红**（15 个色号全部被强制成品红 —— RA2 的「无效/越界色」约定） |
| 255 | VPL = `(255,255,255)` 纯白（`.pal[255]=(63,63,63)`，`(63<<2)|3=255` 恰好也成立） |

> `(v<<2)|3` 的来历：6 位分量左移 2 位后**低两位补 1**（不是位复制 `(v<<2)|(v>>4)`，后者实测只有 253/714）。
> ⚠️ 本文 v1 曾写 `round(v*255/63)`，**是错的**：该式在 2..239 只有 **224/714** 吻合（`52 → 210` 而 VPL 是 211、`30 → 121` 而 VPL 是 123）。修正由 `format-mix` 用逐字节对撞发现，我已独立复算确认（脚本 `%TEMP%\re-work\palcheck.py`）。

- 索引 0..15 实测：`(0,0,0) (171,0,171) (0,171,171) (0,171,0) (87,255,87) (255,255,87) (255,87,87) (171,87,0) (171,0,0) (87,255,255) (83,83,255) (0,0,171) (0,0,0) (87,87,87) (171,171,171) (255,255,255)` —— 标准 RA2 前 16 色。
- 16..31 是**阵营重映射色阶**（这里是红色系），对应 Header 的 16/31。

> ⚠️ 因此 VPL **自带**调色板，可以不依赖外部 `.pal` 独立解出 RGB。若要由 `.pal` 生成 VPL 调色板：**色号 2..239 用 `(v<<2)|3`，0/1/240..254 必须按上表写入特殊色**（不要把 `.pal` 的值套进去）。

### 2.3 Sections（32 × 256 B）

`Sections[s][c]`（`s` = 光照档位，`c` = 源调色板索引）→ **输出调色板索引**。

#### 实测统计（`voxels.vpl`）

以 VPL 自带调色板计算亮度，按 `Σ outLum / Σ inLum` 得到每档的"整体亮度比"：

| sector | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | **8** | 9 | 10 | … | 30 | 31 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 亮度比 | 0.619 | 0.660 | 0.703 | 0.739 | 0.783 | 0.889 | 0.926 | 0.973 | **1.004** | 1.031 | 1.067 | … | 1.665 | 1.681 |

- **单调递增** → 32 档就是「由暗到亮」的 32 个亮度级。
- **第 8 档 ≈ 中性**：`199/256` 项满足 `outIdx == inIdx`，亮度比 1.004。其余的例外项：
  `idx 0 → 205(0xCD)`、`idx 32 → 15`、`42 → 14`、`52 → 13`、`63 → 12`、`142 → 118`、`idx ≥ 205 → 204(0xCC)`。
- 32 档两两不同（无重复组）。
- 每档内都是「把每个源色换成该亮度下最接近的调色板色」的量化结果（例：源索引 40 在 0..31 档的映射为 `31 30 2F 2E 2D 2C 0E 29 | 28 | 27 26 24 23 22 21 0F 0F …`，第 8 档正好回到 `0x28 = 40`）。
- 极暗色会退化到固定索引 `0x0F`（15），极亮/特殊索引会退化到 `0xCC/0xCD` —— 说明生成算法里带「找不到合适色时的兜底」。

---

## 3. TS 实现

```ts
export interface Vpl {
  remapStart: number;        // header[0]，通常 16
  remapEnd: number;          // header[1]，通常 31
  sectorCount: number;       // header[2]，通常 32
  header3: number;           // header[3]，通常 0xCDCDCDCD（忽略）
  /** 256 项 8 位 RGB，已展开成 [r,g,b][] */
  palette: Uint8Array;       // length = 768
  /** 32 张 256 字节表：sections[sector][colorIndex] = 输出调色板索引 */
  sections: Uint8Array[];    // length = 32，每张 256
}

export function parseVpl(buf: Uint8Array): Vpl {
  if (buf.length < 16 + 768) throw new Error('VPL too small');
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const remapStart   = dv.getUint32(0,  true);
  const remapEnd     = dv.getUint32(4,  true);
  const sectorCount  = dv.getUint32(8,  true);
  const header3      = dv.getUint32(12, true);

  const palette = buf.subarray(16, 16 + 768);

  // 用文件长度反推真实档位数：8192/256 = 32，不要盲信 header[2]
  const bodyLen = buf.length - (16 + 768);
  const n = Math.min(sectorCount || 32, Math.floor(bodyLen / 256));
  const sections: Uint8Array[] = [];
  for (let s = 0; s < n; s++) {
    sections.push(buf.subarray(16 + 768 + s * 256, 16 + 768 + (s + 1) * 256));
  }
  return { remapStart, remapEnd, sectorCount: n, header3, palette, sections };
}

export function encodeVpl(vpl: Vpl): Uint8Array {
  const n = vpl.sections.length;                  // 应为 32
  const out = new Uint8Array(16 + 768 + n * 256);
  const dv = new DataView(out.buffer);
  dv.setUint32(0,  vpl.remapStart, true);
  dv.setUint32(4,  vpl.remapEnd,   true);
  dv.setUint32(8,  n,              true);         // 写实际档位数
  dv.setUint32(12, 0xCDCDCDCD,     true);         // 与原版一致（可写 0，见 §6）
  out.set(vpl.palette.subarray(0, 768), 16);
  for (let s = 0; s < n; s++) out.set(vpl.sections[s].subarray(0, 256), 16 + 768 + s * 256);
  return out;
}

/** 查表：源色索引 + 光照档位 → 输出 RGB（8 位） */
export function vplColor(vpl: Vpl, colorIndex: number, sector: number): [number, number, number] {
  const s = Math.max(0, Math.min(vpl.sections.length - 1, sector | 0));
  const outIdx = vpl.sections[s][colorIndex & 0xFF];
  return [vpl.palette[outIdx * 3], vpl.palette[outIdx * 3 + 1], vpl.palette[outIdx * 3 + 2]];
}
```

### 3.1 渲染侧接入

```ts
// sector 由法线决定（映射公式待验证，见 RENDER-ALGO.md §7）
const sector = clamp(Math.round(dot(Nworld, Lworld) * k + 8), 0, 31);
const [r, g, b] = vplColor(vpl, voxel.color, sector);
```

若不想接 VPL，退化方案：`lum = ambient + diffuse * lambert` 后对调色板做**最近色查找**（VPL 每档本质就是一张预计算的最接近色表）。

---

## 4. 生成一张 VPL（给"素材制作工具"用）【推断】

样本显然是自动生成的，行为可复现如下（**推断**，因为生成器代码不在这个 exe 里 —— 编辑器只做读写/手改）：

```
输入：pal6（768 B，6 位分量）、remapStart=16、remapEnd=31、N=32
1. 调色板展开（**精确，不是四舍五入**）：
     对色号 2..239：  pal8[i][ch] = (pal6[i][ch] << 2) | 3
     色号 0   ：      (0,0,0)
     色号 1   ：      (171,0,171)
     色号 240..254：  (255,0,255)          // RA2 的「无效色」品红
     色号 255 ：      (255,255,255)
2. 对每个档位 s ∈ [0, N-1] 计算亮度因子 f(s)：
     实测 f(0)=0.619 … f(8)=1.004 … f(31)=1.681
     （≈ 0.62 + s * 0.0343 的线性，但两端有偏移；建议直接拟合实测曲线）
3. 对每个源色 c ∈ [0, 255]：
     target = clamp(pal8[c] * f(s))
     outIdx[c] = argmin_{k} 距离(pal8[k], target)     // 最近色
     若 target 极暗（如 < 8）→ 兜底 0x0F；特殊索引 → 0xCC/0xCD
4. 重映射区间 [16..31] 建议**保持恒等**（阵营色不应被光照改动）
```

> 第 4 条是常见做法，但**样本里并没有保持恒等**（`remap-identity` 只有 1~16 项）。若要接游戏，这一块需要按实际观感调。

---

## 5. 其它已确认的事实

| 事实 | 证据 |
|---|---|
| 文件长度恒定 8976 B | `16 + 768 + 32*256`，编辑器写死 32 节 |
| 32 是硬编码 | `LoadVPL` 的 `ldc.i4.s 31 / ble`；`SaveVPL` 写 32 |
| 头字段 1、2 与 VXL 的 PaletteRemap 同义同值 | 都是 `16 / 31` |
| 头字段 4 是垃圾填充 | `0xCDCDCDCD` 是 Windows Debug heap 的 `0xCD` 填充；编辑器保存时也照写 |
| 调色板是 8 位分量 | 实测最大 255；色号 2..239 与 `.pal` 的 `(v<<2)|3` 换算 **714/714 字节全等** |
| 表项是调色板索引 | `GetColorFromIndex` / `GetColorIndexFormIndex` 的 IL |
| 第 8 档 ≈ 中性 | 199/256 恒等 + 亮度比 1.004 |

---

## 6. 待验证

| # | 未知 | 说明 / 方案 |
|---|---|---|
| 1 | **游戏是否真的按 32 档 + 本表查色** | 需反汇编 `gamemd.exe` 里引用 VPL 数据的代码。已知锚点：字符串 `voxels.vpl` @ VA `0x8260ac`，唯一 xref `0x52bd68`（在初始化函数 `FUN_0052ba60` 内，该函数把文件读入后给某个全局） |
| 2 | **`normal(0..243) → sector(0..31)`** | VPL 文件本身不含此信息。拿到后 `sector` 公式才能定下来 |
| 3 | 真实游戏 `voxels.vpl` 的 header[3] 是 `0` 还是 `0xCDCDCDCD` | 本机没有游戏原版 VPL（只有编辑器自带的 `voxels.vpl`）。建议从 `ra2.mix` 里取（未加密的 `expandmo*.mix` 里可能有） |
| 4 | 头字段 3 是否被游戏读取 | 编辑器从 `Header[2]` 读但不用于循环；游戏侧未知 |
| 5 | 是否支持非 32 档 | 编辑器不支持；若游戏侧按 `header[2]` 读，则理论上可扩展 |

---

## 7. 证据索引

| 结论 | 证据 |
|---|---|
| 16 B 头 + 768 B 调色板 + 32×256 | `C&C VPL Editor V1.exe` `LoadVPL` (MethodDef `0x06000065`, RVA `0x72C8`) IL |
| 写盘顺序与硬编码头 | 同 exe `SaveVPL` (MethodDef `0x06000066`, RVA `0x7424`) IL |
| 表项 = 调色板索引 | `GetColorFromIndex` (`0x0600008C`)、`GetColorIndexFormIndex` (`0x0600008D`) IL |
| 类型：`Header:Single[]` / `Palette:Byte[]` / `Sections:sSection[]` / `sSection.Context:Byte[]` | PE/CLI 元数据 Field 表（tokens `0x0400002F`、`0x04000030`、`0x04000031`、`0x04000034`） |
| 样本长度与分布 | `VXL/vpl editor/voxels.vpl`：8976 B；32 档亮度比 0.619→1.681；第 8 档 199/256 恒等 |
| 调色板 `(v<<2)|3` 换算 | `unittem.pal` 16..31 = `63,59,55,52,48,44,41,37,33,30,26,22,19,15,11,8` ↔ VPL 16..31 = `255,239,223,211,195,179,167,151,135,123,107,91,79,63,47,35`；色号 2..239 共 714 字节全等 |
| 特殊色（0/1/240..254/255） | VPL = `(0,0,0)` / `(171,0,171)` / `(255,0,255)`×15 / `(255,255,255)`，不来自 `.pal` |

---

## 8. 修订记录

| 版本 | 变更 |
|---|---|
| v1 | 初版（格式、头、表项语义、32 档统计） |
| **v2** | 修正 §2.2 调色板换算式：`round(v*255/63)`（2..239 仅 224/714 吻合）→ **`(v<<2)|3`**（714/714 吻合）；补充「17 个特殊色号不来自 .pal」表；§4 生成伪代码与 §7 证据索引同步。修正由 `format-mix` 逐字节对撞发现，已独立复算确认（`%TEMP%\re-work\palcheck.py`） |
