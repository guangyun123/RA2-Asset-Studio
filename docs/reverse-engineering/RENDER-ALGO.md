# VXL 8 方向渲染算法（逆向 + 实证规格）

> 本文是「红警2素材工坊」VXL→SHP 8 方向渲染的实现规格。
> 每条结论都标注证据等级：
> - **【已验证】** 有二进制/源码/样本字节的直接证据，可直接实现。
> - **【推断】** 由已验证事实推导，逻辑链写清楚，但缺一条直接证据。
> - **【待验证】** 目前没有可信证据，给出实验方案，实现时请做成可调参数。
>
> 分析者：reverse-analyst　｜　最后更新：见 git 记录

---

## 0. 重要前提纠正：VXLSE III 里没有 8 方向渲染

任务书假设「8 方向渲染算法在 `vxlse_III.exe` 里」。**这个前提不成立**，证据：

| 检查项 | 结果 |
|---|---|
| `vxlse_III.exe` 全字符串扫描（30,766 条） | 搜索 `vpl` → **0 命中**；搜索 `sector` → **0 命中** |
| 与方向相关的字符串 | 只有 `Cameo1/Cameo2/Cameo3/Cameo4`、`mnuDirectionPopup`（UI 菜单）、`TNormalsMeshPlugin` |
| 渲染方式 | OpenGL 实时预览（`shaders/phong_*.txt` 是标准固定管线 Phong，见 §8.3），不是 SHP 帧输出 |
| 它的 `TNormals` 单元 | 就是 `reference/globalunits-src/normals.pas` 同一套（字符串 `0x000786c1 NormalsConstants`、`0x00078851 TNormals`） |

**结论**：VXLSE III 是「3D 体素编辑器 + Cameo 预览」，它不含 RA2 那种「正交等轴测 + 8 方位 + VPL 光照」的 SHP 生成路径。
真正的 8 方向渲染只存在于游戏引擎（`gamemd.exe`）与少数做「Voxel→SHP」的第三方工具里。

因此本文的证据来源改为：

1. **Voxel HVA Engine**（Stucuk/Banshee，随 HVA Builder 发行，源码在 `reference/globalunits-src/`）——它是目前唯一一套「读 VXL/HVA + 按 RA2 视角渲染」的完整可读实现。
2. `VXL/3ds2vxl_FE/ra2_normals.txt` —— 244 条法线的文本 dump，用来交叉验证 `normals.pas`。
3. 真实样本 `xv-24.vxl` / `xv-24tur.vxl` / `xv-24.hva` 的**实测字段值**（见 §2、§3）。
4. `gamemd.exe` 的旁证（字符串 `voxels.vpl` @ VA `0x8260ac`，唯一 xref `0x52bd68`，位于游戏初始化函数 `FUN_0052ba60`，体 4333 字节）。

> ⚠️ 因此 §5 的**相机参数**（pitch/yaw 精确值）与 §9 的**像素缩放**仍是【推断/待验证】，需要一帧真实游戏画面来标定。其余部分（坐标、HVA、法线表、VPL 用法、面剔除、深度策略）都是可实现的硬结论。

---

## 1. VXL 体素 → 模型坐标【已验证】

### 1.1 每节（section）的体素世界尺寸

源码 `reference/globalunits-src/VH_Voxel.pas:161-184` `GETMinMaxBounds`：

```pascal
MB.x := (MaxBounds[1] - MinBounds[1]) / xSize;   // 每个体素在 x 方向的模型单位
MB.y := (MaxBounds[2] - MinBounds[2]) / ySize;
MB.z := (MaxBounds[3] - MinBounds[3]) / zSize;
MB2  := MinBounds;                                // 该节的原点偏移
```

`VH_Display.pas:154-155` 把两者拼成世界坐标：

```pascal
glTranslatef(MB2.X*Size*2, MB2.Y*Size*2, MB2.Z*Size*2);   // = + MinBounds * (Size*2)
...
DrawBox(GetPosWithSize(ScaleVector3f(Position, MB), Size), ...)  // = (index+T)*voxelSize*(Size*2)
```

其中 `Size` 只是预览缩放（`VH_Global.pas:275`，`Size := 0.1`）。去掉全局缩放后：

```
world(x,y,z) = MinBounds + (index + Tailer.Transform[1..3][4]) * VoxelSize
```

`xv-24.vxl` / `xv-24tur.vxl` 的 `Transform` 平移列全为 0（实测，见 §2），所以实际就是：

```
world(x,y,z) = MinBounds + (x,y,z) * VoxelSize     ← 实现用这个
```

### 1.2 实测样本参数

| 字段 | `xv-24.vxl` (4 节) | `xv-24tur.vxl` (1 节) |
|---|---|---|
| 节名 | `anim01, anim00, anim02, anim03` | `Body` |
| 尺寸 xSize×ySize×zSize | 180 × 103 × 66 | 186 × 93 × 55 |
| Tailer.Det | 0.833330（`anim00` 节是 0.083333） | 0.083333 |
| Tailer.Unknown | **4** | **4** |
| MinBounds | (-87.2000, -49.9700, 2.1600) | (-51.1400, -45.5700, 31.5500) |
| MaxBounds | ( 89.2000,  49.9700, 66.8400) | (131.1400,  45.5700, 85.4500) |
| 推导 voxelSize | (0.980000, 0.970291, 0.980000) | (0.980000, 0.980000, 0.980000) |
| Tailer 变体 | 92 B（紧凑） | 92 B（紧凑） |
| bodyOfs | 0x392 | 0x33E |
| 调色板重映射 | 16..31 | 16..31 |

> 字节级验证：`xv-24.vxl` 的 `MinBounds + 179*0.98 = 88.2 ≈ MaxBounds.x = 89.2`（这一条是**定义使然**，因为 `voxelSize` 就是用 `(Max-Min)/size` 算的，属于恒等式，不能当作独立证据）。

#### 真实游戏单位（`test/output/ref-units/`，字节实测）

| 文件 | size | Det | Unknown | MinBounds | MaxBounds | voxelSize | min+max（是否居中） |
|---|---|---|---|---|---|---|---|
| `gtnk.vxl` | 41×30×12 | 1/12 | **4** | (-24.938, -15.055, 0.562) | (15.974, 14.769, 12.350) | (0.9979, 0.9941, 0.9823) | **(-8.964, -0.286, 12.912)** ✗ |
| `gtnktur.vxl` | 30×16×7 | 1/12 | 4 | (-16.164, -7.544, 11.571) | (13.719, 7.553, 18.539) | (0.9961, 0.9436, 0.9954) | (-2.445, 0.009, 30.111) ✗ |
| `mtnk.vxl` | 59×32×14 | 1/12 | 4 | (-27.894, -15.768, 0.337) | (30.337, 15.979, 13.893) | (0.9870, 0.9921, 0.9683) | (2.444, 0.212, 14.230) ✗ |
| `htnk.vxl` | 46×34×12 | 1/12 | **2** | (-18.878, -17.079, 0.214) | (26.135, 16.516, 11.428) | (0.9785, 0.9881, 0.9345) | (7.257, -0.563, 11.641) ✗ |

**三条重要结论**：
1. **`voxelSize ≈ 0.98` 是近乎通用的常数**（gtnk/mtnk/htnk/xv-24 全部落在 0.93~0.998），不是从 `Det` 推出来的。
2. **`Det` 与 `voxelSize` 无关**：所有真实 RA2 单位 `Det = 1/12 ≈ 0.0833`，而 `xv-24` 是 0.8333（10 倍）。→ `Voxel.pas:231-236` 里那句 `MaxBounds := (size/2)*Det; MinBounds := -MaxBounds` 只是**新建空 section 的默认值**，**读取真实文件时不成立**（真实文件 `min+max ≠ 0`，模型是偏心的）。
3. **`Tailer.Unknown` 两种档位在真实单位里并存**（htnk=2 → 36 条 TSNormals；gtnk/mtnk=4 → 245 条 RA2Normals），且它是**每节**一个值。

**结论**：模型整体是一个 `[MinBounds, MaxBounds]` 的盒子（**通常不居中**），体素 (x,y,z) 按上式线性映射。**不要**自己再居中（VH 引擎源码里所有「居中」都被注释掉了，见 `VH_Voxel.pas:125-127`、`VH_Voxel.pas:141-143`）。

### 1.3 法线上限按 `Tailer.Unknown` 分支【已验证】

`VH_Display.pas:28-55` `DoNormals`：

```pascal
if VoxelFile.Section[0].Tailer.Unknown = 4 then if N > 243 then N := 243;   // RA2
if VoxelFile.Section[0].Tailer.Unknown = 2 then if N > 35  then N := 35;    // TS
if N < 0 then N := 0;
if Unknown = 2 then glNormal3f(TSNormals[N]) else glNormal3f(RA2Normals[N]);
```

`xv-24.vxl` 的 `Unknown = 4` → 走 **RA2Normals[0..243]**。
另：`reference/globalunits-src/Voxel.pas:525` 有 `if (Normal > MaxNormal) and (Normal <> $FF)` —— `0xFF` 是「无定义法线」，不要拿它去索引表。

---

## 2. 法线表【已验证】

- `reference/globalunits-src/normals.pas`：
  - `RA2Normals : array [0..243] of TVector3f`（244 条，第 8 行开始）
  - `TSNormals  : array [0..35] of TVector3f`（36 条，第 1231 行）
  - `CubeNormals: array [0..25] of TVector3f`（27 组合里除零向量外 26 条，第 1414 行）
- `VXL/3ds2vxl_FE/ra2_normals.txt` = **244 行**，逐条与 `RA2Normals` 数值一致（例：第 0 条 `0.526578 -0.359621 -0.770317` ↔ `X:0.526578009128571, Y:-0.359620988368988, Z:-0.770317018032074`）；`ts_normals.txt` = 36 行，同样对应 `TSNormals`。

语义（`VXL/VXL_Editor/Guide.rtf:1807-1808`，原文）：
> "The normal encodes the direction the voxel is facing, useful for shading. Currently, it is believed that 1 may mean always black, 0 is downward, 17 is sideways and 35 upwards."

即 **normal 是一个「表面朝向」索引**，0/17/35 分别是向下/侧向/向上（TS 的 36 条表）。RA2 的 244 条是同一编码体系的更细划分。

**实现建议**：`N3 = RA2Normals[clamp(normal,0,243)]`，单位化后参与光照；`normal == 0xFF` 时按「无光照/中性」处理。

### 2.1 游戏二进制里的法线表（新增硬证据）

我在 `gamemd.exe` 里按浮点位模式定位到了**这些表的原始字节**（逐条 float 精确匹配）：

| 表 | VA | 文件偏移 | 条数 | 匹配情况 |
|---|---|---|---|---|
| 精度表 #0 | `0x00846a08` | `0x446a08` | **16** | 首条 `(0.5495, -0.0002, -0.8355)`，末条 `(-0.0001, -0.5524, 0.8336)` |
| **TSNormals** | `0x00846ac8` | `0x446ac8` | **36** | 与 `ts_normals.txt` **36/36 逐条一致** |
| 精度表 #2 | `0x00846c78` | `0x446c78` | **64** | 首条 `(0.4565, -0.0740, -0.8866)`，末条 `(0.0868, -0.0593, 0.9945)` |
| **RA2Normals** | `0x00846f78` | `0x446f78` | **245** | 与 `ra2_normals.txt` **244/244 逐条一致**，第 245 条（index 244）与 index 243 同值 |

配套的指针数组与计数表（同一片 .rdata）：

```
0x008469E4: 4 × u32 指针 = [0x846A08, 0x846AC8, 0x846C78, 0x846F78]
0x008469F8: 4 × u32 计数 = [16, 36, 64, 245]
```

**含义【推断，但很可信】**：游戏内部有 **4 套法线精度档**（16 / 36 / 64 / 245 条）。VXL 头里的 `Tailer.Unknown`（`Voxel.pas:53` 注释为 "always 2 (or 4?); possibly normals-encoding scheme selection"）很可能就是**选这 4 档之一**：
- `Unknown == 2` → TSNormals（36 条）✔ 与 `VH_Display.pas:44-46` 的 clamp 逻辑吻合
- `Unknown == 4` → RA2Normals（245 条，实际用 0..243）✔ 与 `VH_Display.pas:40-43` 吻合
- 另外两档（16 / 64）在 `normals.pas` 里**没有对应数组**，是这个二进制新发现的

> 注意：RA2 表实际是 **245 条**（`[0..244]`），而 `normals.pas` 只声明了 `[0..243]`。index 240..244 五条**同值** `(-0.328188, 0.140251, 0.934143)` —— 实现时 `clamp(normal, 0, 244)` 比 `0,243` 更贴近游戏。
>
> `0x846f78` 的唯一 xref 就是 `0x8469f0`（指针数组自身），**没有任何代码直接引用这 4 张表**（我用 `struct.pack('<I')` 全文件扫描了 4 个表地址与 2 个数组地址，除了指针数组自身的 4 条，代码区 0 命中）。说明游戏是通过间接方式选表 —— 这条线索我还没走完，见 §10。

---

## 3. HVA 动画矩阵【已验证】

### 3.1 应用公式

`reference/globalunits-src/HVA.pas:163-196` `ApplyMatrix3`（`glMultMatrixf` 的列主序填写方式）：

```
Matrix[0][0..2] = HVA[row1][col1..3]      // 3×3 旋转/缩放
Matrix[1][0..2] = HVA[row2][col1..3]
Matrix[2][0..2] = HVA[row3][col1..3]
Matrix[3][0]    = HVA[row1][col4] * Det * V.X * 2     // 平移
Matrix[3][1]    = HVA[row2][col4] * Det * V.Y * 2
Matrix[3][2]    = HVA[row3][col4] * Det * V.Z * 2
Matrix[3][3]    = 1
```

`ApplyMatrix2`（同文件 198-212 行，纯数学版）等价写法：

```
p' = R · p + (t_x*Det, t_y*Det, t_z*Det)
```

其中 `Det = Tailer.Det`，`V = ScaleVector(MB, Size)`（`MB` 是 voxelSize，`Size` 是预览缩放）。
去掉预览缩放后，**模型空间平移 = t * Det**（`ApplyMatrix2` 就是这个形式；`ApplyMatrix3` 里的 `* V.X * 2` 是给 OpenGL 顶点着色器用的等价缩放）。

- `Det` 实测值：`xv-24.vxl` = 0.833330 / 0.083333，`xv-24tur.vxl` = 0.083333。
- `Voxel.pas:315` 新建 section 时 `Det := 1/12`；`Voxel.pas:222` 另一处默认 `0.83333`。→ **必须读文件里的值，不要硬编码。**

### 3.2 全零矩阵 = 隐藏该节【已验证】

`xv-24.hva`（856 B，4 帧 × 4 节）实测：

| frame | anim01 | anim00 | anim02 | anim03 |
|---|---|---|---|---|
| 0 | **全零** | 单位阵 | 全零 | 全零 |
| 1 | 单位阵 | **全零** | 全零 | 全零 |
| 2 | 全零 | 全零 | 单位阵 | 全零 |
| 3 | 全零 | 全零 | 全零 | 单位阵 |

即 4 帧靠「哪一节是单位阵」来切换 4 个体素模型（`anim00..anim03` 是同一台车的 4 个朝向/形态）。
**实现**：`if all(|m[i]|) == 0 → 该节本帧不绘制`。这条与 `VH_Display.pas:133-134` 的可见性判断互补（那里还有 `CurrentSection`/`DrawAllOfVoxel` 的 UI 开关）。

### 3.3 旋转中心【推断】

`ApplyMatrix2/3` 只做 `R·p + t`，**没有内置绕某点旋转**——旋转中心就是该节模型坐标的原点。VXL 的节原点由 `MinBounds` 表达（`xv-24tur.vxl` 的 `MinBounds.x = -51.14` 说明炮塔原点在车体后方 51 单位）。
所以「绕 section 网格中心旋转」是**编辑器侧**为了让炮塔转起来好看而做的选择（HVA Builder 的 `SetHVAPos2` 会写补偿平移）。实现时：
- 若 HVA 来自真实游戏资产 → 直接用 `R·p + t`，不要额外加旋转中心。
- 若自己造 HVA → 旋转中心与补偿平移要自己配对，否则会「公转」。

### 3.4 HVA 平移的缩放因子【已验证 —— 用 VXL tailer 交叉自证】

真实单位（`test/output/ref-units/`，字节实测）：

| 观察 | 值 |
|---|---|
| section 名 | 单节 `DUMMY01` |
| `Det` | **1/12 = 0.083333**（全部真实单位） |
| `Tailer.Unknown` | gtnk/gtnktur/mtnk/mtnktur = **4**；**htnk/htnktur = 2** |
| `gtnk.hva` / `gtnktur.hva` | 1 帧，单位旋转 + 平移 `(4.51913, -0.61967, -6.66531)` |
| `htnk.hva` | 1 帧，**纯单位阵**（平移 0） |
| `voxelSize` | ≈ 0.98（不是 `Det`！`Det = 1/12`，相差 12 倍） |

**关键证据（本次新增，决定性）**：`gtnk.vxl` 的 tailer 变换平移列实测是

```
VXL tailer.Transform[1..3][4] = (0.37660, -0.05164, -0.55544)
```

而 `gtnk.hva` 的平移是 `(4.51913, -0.61967, -6.66531)`。两者之比：

```
4.51913 / 0.37660 = 12.0000
0.61967 / 0.05164 = 12.0000
6.66531 / 0.55544 = 12.0000
```

**即 `VXL tailer 平移 = HVA 平移 × Det`（Det = 1/12）**。VXL tailer 的平移列是**模型单位**（与 `MinBounds/MaxBounds` 同一量纲），所以：

```
model_translation = HVA_t * Det            ← 已验证，两条独立数据源互证
```

由此**排除**了「`t` 是体素单位」的解释：
- ✅ `t * Det` → `(0.377, -0.052, -0.555)` 模型单位 = 约 **0.38 个体素**（voxelSize≈0.98），是「dummy 微调」的量级；
- ❌ `t * voxelSize` → `(4.51, -0.62, -6.65)` 模型单位 = z 方向下沉 6.65，而 gtnk 车体高只有 11.8 → **车体会半埋进地里**，物理上不可能。

> ⚠️ 更正本文上一版：我曾写「对这些文件 `voxelSize == Det`，所以两种解释等价」—— **错**。真实文件 `voxelSize ≈ 0.98` 而 `Det = 1/12`，两者差 12 倍。上一版还引用了 `Voxel.pas:231-236` 的 `MaxBounds=(size/2)*Det`，那是**新建空 section 的默认值**，真实文件的 `min+max ≠ 0`（见 §1.2 表），不能当约束用。
>
> `Det` 的真实物理含义【推断】：它是「模型单位 / HVA 平移单位」的比例（1 模型单位 = 12 HVA 单位），与体素尺寸无关。原版单位统一 1/12，`xv-24` 是 0.8333（可能被 VXLSE III 重存过）。

> ⚠️ 另注：`VH_Voxel.pas:141-143` 把 tailer 平移**加到了体素索引上**（`Position := Transform[1][4] + X`），而该值是模型单位 —— 这是 VH 引擎自身的一处量纲混用，误差约 0.38 体素（亚像素级），预览看不出来，但**实现时不要照抄这一句**。

### 3.5 HVA 与 VXL tailer 的关系：**覆盖，不是叠加**【已验证】

这是实现里最容易造成「双倍偏移」的坑。

**证据 1 —— `SetHVAPos2` 明确除 `Det`**（`HVA.pas:322-333`）：

```pascal
Procedure SetHVAPos2(var HVA; const Voxel; Section; Position: TVector3f);
  Det := Voxel.Section[Section].Tailer.Det;
  HVA.TransformMatrixs[HVAD][1][4] := Position.X / Det;   // ← 模型位置 / Det
  HVA.TransformMatrixs[HVAD][2][4] := Position.Y / Det;
  HVA.TransformMatrixs[HVAD][3][4] := Position.Z / Det;
```

`GetHVAPos` 是它的逆运算（`* Det`）。→ 再次确认 `model_t = HVA_t * Det`。

**证据 2 —— `CreateHVA` 初始化成单位阵，不复制 tailer**（`HVA.pas:256-284`）：

```pascal
for i := 0 to Vxl.Header.NumSections-1 do
   HVA.TransformMatrixs[i] := CreateTM;      // 单位阵（CreateTM 只写对角线 1）
```

即「没有 HVA 文件」时合成出来的 HVA 是**纯单位阵**，不会把 tailer 的平移搬进来。

**结论（语义）**：

```
if 该节该帧有 HVA 矩阵:
     model_pos = R_hva · (MinBounds + index*voxelSize) + HVA_t * Det      // HVA 是完整变换
else:
     model_pos = MinBounds + index*voxelSize + tailerT                    // 退回静态 tailer 平移
```

- **绝对不要两者相加**。`gtnk` 的 `HVA_t * Det`（0.377）与 `tailerT`（0.377）**是同一个偏移的两种存放位置**，相加会变成 0.754（两倍）。
- 为什么二者数值相同：`gtnk.hva` 是 Westwood 按同一份节偏移造的，`HVA_t = offset / Det`、`tailerT = offset`，所以天然相等（§3.4 的三项 12.0000）。
- tailer 的**旋转**部分在真实文件里恒为单位阵（gtnk / xv-24 实测），VH 引擎也只取它的平移列；实现按「只用平移列」处理即可。
- `CreateHVA` 的写法也解释了为什么「有 HVA 的静态单位」看起来正常：HVA 里已经带了偏移，不需要再补 tailer。

> 该语义由 `render-engine` 在实现时提出质疑（他发现相加会让 gtnk 变成两倍偏移），本文用 `HVA.pas` 的 `CreateHVA` / `SetHVAPos2` 两条源码确认。

---

## 4. 8 方向相机【推断，需标定】

### 4.1 已验证的间接证据

`reference/globalunits-src/VH_Global.pas:135-205` 的视角预设（`TVH_Views`，被 HVA Builder / VH 引擎共用）：

| Name | XRot | YRot | 备注 |
|---|---|---|---|
| Front | -90 | -90 | |
| Back | -90 | 90 | |
| Left | -90 | -180 | |
| Right | -90 | 0 | |
| Bottom | 180 | 180 | |
| Top | 0 | 180 | |
| Cameo1 | 287 | 225 | `Section = 3` |
| Cameo2 | 287 | 315 | |
| Cameo3 | 287 | 255 | |
| Cameo4 | 287 | 285 | |
| **Game TS/RA2** | **305** | **46** | `Depth = -121.333`，`NotUnitRot = True` |

`VH_Display.pas:169-177` 的变换顺序（`DrawVoxels`）：

```pascal
glLoadIdentity;
glTranslatef(0,0,Depth);
glRotatef(XRot, 1, 0, 0);      // 先绕 X 俯仰
glRotatef(YRot, 0, 0, 1);      // 再绕 Z 偏航
glTranslatef(UnitShift.X, UnitShift.Y, 0);
glRotatef(UnitRot, 0, 0, 1);   // 车体朝向（8 方向就改这一个）
```

- 模型 up = **+Z**（`Y` 是深度轴，`Z` 是高度轴，见 `DrawBox` 的 `Ceil/Floor = Position.Y ± Size`——注意这里 VH 把 `Y` 当竖直，`Z` 当前后，属于引擎内部轴序差异，写实现时别照抄 `DrawBox` 的轴名）。
- `XRot` 是**俯仰**（绕模型 X 轴），`YRot` 是**偏航**（绕模型 Z 轴）。
- 8 方向只需改 `UnitRot`（每 45° 一档）。

### 4.2 等轴测角度的数学推导

RA2 的地面地块是 **60×30 像素的 2:1 菱形**（这是公知的 RA2/TS 地块尺寸，可由任一 RA2 `.tmp`/`.shp` 地块素材量得）。2:1 等轴测对应仰角：

```
θ = atan(0.5) = 26.565°
```

在该 θ 下，世界基向量投影到屏幕（45° 方位角）：

```
X_axis → ( 0.7071,  0.3162)        // 0.3162/0.7071 = 0.4472 = tanθ ✓ 正好 2:1
Y_axis → (-0.7071,  0.3162)
Z_axis → ( 0.0000,  0.8944)        // = cosθ
```

于是正交投影为：

```
screenX = (X - Y) * a
screenY = (X + Y) * a * 0.5 - Z * b
其中真等轴测时 b = a * (cosθ / cos45°) = a * 1.2649
```

**这就是「2:1 等轴测」的完整定义，不是近似。**

### 4.3 为什么「30°」是常见近似

- 30° 是 2:1 等轴测的手写近似（`tan 26.565° = 0.5` vs `tan 30° = 0.577`，差 15%）。
- 部分老教程直接把 `screenY = (X+Y)/2 - Z` 写成「z 不额外拉伸」，这等价于 `b = a`，会让立方体看起来「扁」而不是正方体。
- **建议实现成参数**：`pitchDeg`（默认 26.565）、`zScale`（默认 1.2649）。
- 【待验证】游戏是否真的用「真等轴测」的 z 拉伸，还是用了 RA2 特有的 `HeightFactor`（体素模型在游戏里可能被压扁/拉高）。→ 见 §10 标定方案。

### 4.4 8 方向的朝向约定【待验证 —— 重要】

- VH 引擎的 `Front/Back/Left/Right` 是**预览预设**，不是 SHP 帧序。
- 社区惯例：RA2 的 `DirStruct` 0 = 正北（屏幕上方），SHP 帧号 `= floor(facing / 0x2000)` → **帧 0 ≈ 朝上（北）**，顺时针递增（N→NE→E→SE→S→SW→W→NW）。
- 这与 `render-engine` 目前实现的「帧 0 = S」**冲突**，必须标定。
- 【待验证】最快的标定法：拿一个「一眼能看出朝向」的单位 8 帧 SHP（如带明显炮管的单位），肉眼看帧 0 朝哪，再对上 `DirStruct` 的定义。

---

## 5. 深度与绘制顺序【已验证策略 + 建议】

### 5.1 VH 引擎：Z-Buffer，不是画家算法

`reference/globalunits-src/VH_GL.pas:43-45`：

```pascal
glClearDepth(1.0);
glEnable(GL_DEPTH_TEST);
glDepthFunc(GL_LESS);
```

即 **逐像素深度测试**，与绘制顺序无关。

### 5.2 面剔除：只画「暴露面」

`VH_Voxel.pas:135-140`：

```pascal
VoxelBoxes...Boxs[num].Faces[1] := CheckFace(Vxl.Section[i], x, y+1, z);
... Faces[2] := (x,y-1,z)   Faces[3] := (x,y,z+1)
... Faces[4] := (x,y,z-1)   Faces[5] := (x-1,y,z)  Faces[6] := (x+1,y,z)
```

`VH_Voxel.pas:22-41` `CheckFace` = 邻居不存在或 `Used = False` 时返回 True。
**每个体素只输出「相邻格为空」的那几个面**（最多 3 个朝向观察者的面），这是体素模型看起来干净、且性能可接受的关键。

### 5.3 给软件光栅器的建议（artist 侧）

`render-engine` 现在用逐像素 DDA（等价于自带 z-buffer 的体素投射），**比画家算法正确**，建议保留。若将来改多边形路径：

1. 按视线方向做**列（column）从远到近**的遍历：正交等轴测下，屏幕列对应世界平面上一条 45° 斜线；远→近 = 按 `(X + Y)` 递减（对 2:1 等轴测，屏幕 y 越小越远）。
2. 同一条屏幕列内，按 **Z 从低到高或从高到低**——只要与列顺序一致就不会重叠（同一列内体素在屏幕上是垂直堆叠，用 z-buffer 最稳妥）。
3. **不要**按体素索引 `(x,y,z)` 的三重循环顺序画（会穿插）。

---

## 6. 光照【已验证：法线表 + 参考系数；待验证：游戏精确系数】

### 6.1 VH 引擎的定点光照参数

`VH_Global.pas:207-210`：

```pascal
light0_position : TGLArrayf4 = (5.0, 0.0, 10.0, 0.0);   // w=0 → 定向光
ambient         : TGLArrayf4 = (0.5, 0.5, 0.5, 1);
Light0_Light    : TGLArrayf4 = (1, 1, 1, 1);            // diffuse
Light0_Spec     : TGLArrayf4 = (1, 0.5, 0, 0);
...
LightAmb := SetVector4f(0.75, 0.75, 0.75, 1.0);         // 实际生效的环境光
LightDif := SetVector4f(0.5, 0.5, 0.5, 1.0);            // 实际生效的漫反射
```

`VH_Display.pas:202-227` `DrawWorld` 实际用的是 `LightAmb`/`LightDif` + `glColorMaterial`：

```
color = albedo * (0.75 + 0.5 * max(dot(N_eye, L_eye), 0))
```

### 6.2 最关键的一点：光在**相机空间**

`glLightfv(GL_LIGHT0, GL_POSITION, ...)` 在 `glLoadIdentity` 之后、模型旋转之前调用，且 `DoNormals` 传入的是 `gl_NormalMatrix * gl_Normal`（见 `shaders/phong_1tex_vertexshader.txt:9`）——两者都在 **eye space**。

含义：**同一个世界法线，单位转到不同方位时明暗会变**（因为相机相对固定、光源相对屏幕固定）。这正是 RA2 的观感——8 个方向的帧，亮面永远在屏幕同一侧。

实现建议（正交渲染可直接用）：

```
N_cam = R_camera · N_world               // 用 §4 的相机矩阵
L     = normalize(lightDir_cam)          // 相机空间固定，例如屏幕上前上方
d     = max(dot(N_cam, L), 0)
lum   = ambient + diffuse * d            // ambient+diffuse 总和 ≤ 1，避免削顶
rgb   = palette[colorIndex] * lum
```

### 6.3 Phong shader 的存在只为预览

`VXL/vxlse/shaders/phong_1tex_fragmentshader.txt`（908 B）就是标准固定管线 Phong：`color * (Idiff + Iamb + Ispec)`，**没有任何 RA2 特有参数**；`phong_2tex_*` / `phong_dot3tex_*` 是法线贴图变体，与 VXL 无关。**不要**从这些 shader 里找投影矩阵——它们不含投影信息（投影来自 `gl_ModelViewProjectionMatrix`，由宿主代码设置）。

`VH_Display.pas:52-54` 的注释掉的 `{*1.2}` 说明作者试过放大法线，无效（法线会被归一化）。

---

## 7. VPL 光照表怎么用【已验证格式；索引映射待验证】

完整格式见 `VPL-FORMAT.md`。这里只给渲染侧用法：

```
sector : 0..31                      // 光照档位，0 最暗，31 最亮，第 8 档≈中性
outIdx = vpl[16 + 768 + sector*256 + colorIndex]     // 结果是「调色板索引」（不是 RGB！）
r,g,b  = vplPal[outIdx*3 + 0..2]                     // 每分量 8 位（0..255），直接用
```

- `vpl` 前 16 字节 = 4 个 u32：`16`（重映射起点）、`31`（终点）、`32`（档位数）、`0xCDCDCDCD`（未初始化垃圾）。
- 接下来 768 字节是 VPL **自带的调色板**（256×RGB，**8 位分量**）。它由 `.pal`（6 位分量）按下式**精确**展开：色号 2..239 用 `(v<<2)|3`（逐字节 714/714 全等）；色号 0 / 1 / 240..254 / 255 是 RA2 特殊色（黑 / `(171,0,171)` / 品红 `(255,0,255)` / 白），**不来自 `.pal`**。实测 `voxels.vpl` 的 16..31 段是一条红色阵营色阶（`(255,0,0)…(35,0,0)`）。详见 `VPL-FORMAT.md` §2.2。
- 之后 32×256 字节是主表。
- 实测统计（`voxels.vpl`，32 档）：以「输出色亮度/输入色亮度」计的均值比从 **0.619（第 0 档）单调升到 1.681（第 31 档）**，第 8 档 = **1.004** 且 199/256 项满足 `outIdx == inIdx` → **第 8 档就是「不改变」**。

**【待验证】** `normal(0..243) → sector(0..31)` 的映射。VPL 文件本身只是 32 条查找表，索引公式在 `gamemd.exe` 里。在拿到证据前，建议：

```
sector = clamp(round(dot(N, L) * k + 8), 0, 31)
```

`k` 先取 16~23 之间试（让 8 档≈中性、31 档≈最亮）。**做成可调参数，别硬编码。**

⚠️ 这里有个**必须先定下来**的选择：`N`/`L` 用**世界（模型）空间**还是**相机空间**？

| 方案 | 效果 | 备注 |
|---|---|---|
| 世界空间 `dot(N_world, L_world)` | 光源固定在世界里（如太阳）；单位转 8 个方向时，同一个面亮度**不变**，只是露出不同的面 | 32 档静态表的自然读法 |
| 相机空间 `dot(N_cam, L_cam)` | 亮面永远在屏幕同一侧；单位转向时同一个面的亮度**会变** | 与 §6.2 的 VH 引擎光照一致；美术上更接近 RA2 观感 |

两种都可能，取决于游戏用的是「VPL 32 档」还是「运行时 Lambert」。**建议先按世界空间实现（32 档静态表就是这么设计的），再拿真实截图对比一次**；若明暗随朝向变化明显，改相机空间。`sectorSpace: 'world' | 'camera'` 做成参数。

---

## 8. 画布尺寸 / 偏移 / 缩放【推断 + 标定方案】

### 8.1 结构

模型世界包围盒（§1）：`W = MaxBounds - MinBounds`（单位：模型单位）。
正交投影后的屏幕包围盒：

```
halfX = (W.x + W.y) * a / 2
halfY = (W.x + W.y) * a / 4 + W.z * b / 2      // 用 §4.2 公式展开
canvasW = ceil(2*halfX) + 2*margin
canvasH = ceil(2*halfY) + 2*margin
```

居中偏移：把模型盒中心 `C = (MinBounds+MaxBounds)/2` 投到屏幕中心。

### 8.2 标定 `a`（每模型单位多少像素）

模型单位与屏幕像素的比值 `a` 我**没有**从二进制里取到硬证据。已知约束：

- 若 RA2 世界 1 格 = 256 单位、屏幕上菱形宽 60 px：`a = 30/256 = 0.11719` px/单位。
- `xv-24.vxl` 的 `W.x = 176.4, W.y = 99.94` → 屏幕宽 `(176.4+99.94)*0.11719 ≈ 32.4 px`。这明显偏小（Apocalypse 在游戏里远不止 32 px 宽），说明 **VXL 的模型单位 ≠ 1/256 格**，或游戏渲染时另有放大系数。

#### 已有的原始数据（`render-engine` 实测，`test/output/ref-units/MEASUREMENTS.md`）

用 `scale=1`（1 模型单位 = 1 px）渲染真实单位得到的**不透明包围盒**：

| 单位 | 画布 | `W.x+W.y` | 各方向 bbox 宽×高 | 对角方向 `w/(W.x+W.y)` |
|---|---|---|---|---|
| gtnk body | 55×40 | 70.74 | S 29×26, SW 48×30, W 41×24, NW 48×28, N 29×26, NE 48×28, E 41×24, SE 48×30 | 0.6786 |
| gtnk turret | 36×26 | 44.98 | S 16×17, SW 25×15, W 30×10, NW 26×15, N 16×17, NE 25×16, E 30×11, SE 26×14 | 0.5558 / 0.5780 |

> ⚠️ **这组数据不能用来解 `a`**，原因有两个：
> ① 它是 `scale=1` 下的结果，只证明「当前实现是 1 模型单位 = 1 px」，不含游戏的真实比例；
> ② 不同实现的**方向定义与旋转顺序不同**，同一个方向的 bbox 宽度不能直接套 §4.2 的 `(W.x+W.y)*a`（理论对角宽应是 `0.7071*(W.x+W.y)`，而实测 0.679 —— 差异来自「方向命名约定不同」和「体素实际占用形状不是满盒」）。
> 它的价值是**反向校验渲染器自洽性**（8 方向 bbox 应两两成对：S==N、SW==SE、W==E、NW==NE —— 上表确实如此，说明投影与朝向逻辑没有算错）。

**标定方案（必须有一张游戏内截图）**：
1. 在游戏里让一台已知 VXL 的单位以**正对着相机**的朝向出现，截图（或用录像抽帧）；
2. 量出它的实际占屏宽 `P`（像素）；
3. 解 `a = P / (W.x + W.y)`（**注意**：这个式子只在「相机方位角 45°」时严格成立；若截图是正交方向，用 `P / max(W.x, W.y)` 再换算）；
4. 反算 `b = a * 1.2649`，验证高度方向 `W.z*b + (W.x+W.y)*a/4` 是否与截图高度吻合。

**验证顺序建议**：先标 `a`，再回头校验 §4.3 的 pitch（26.565 vs 30）—— 因为 `a` 只影响整体大小，pitch 影响「正方形看起来是不是正方形」，两者可以分开调。在这之前 **`a` 取 1.0** 是省事且量级正确的起点。

在这之前 **`a` 取 1.0（1 模型单位 = 1 像素）是最省事的起点**：`xv-24` 会得到 `(176.4+99.94) ≈ 276 px` 宽——量级上和真实单位贴图接近，但偏大，先当可调参数。

### 8.3 SHP 帧头的坐标

RA2 SHP 帧头是 `x, y, cx, cy`（见 `docs/FORMATS.md` §2）。生成时：

- `cx, cy` = 该方向 actual 渲染的包围盒尺寸；
- `x, y` = 该帧左上角在画布中的位置；8 个方向共用同一画布尺寸，各单位用同一「脚底锚点」对齐（建议把模型包围盒底面中心投到画布的固定点）。

---

## 9. 可落地伪代码（TS）

```ts
const DEG = Math.PI / 180;

interface RenderOpts {
  pitchDeg: number;      // 【推断】默认 26.565（2:1 等轴测）；30 是常见近似
  zScale: number;        // 【推断】默认 1.2649 = cos(pitch)/cos45
  pxPerUnit: number;     // 【待验证】默认 1.0，用 §8.2 标定
  yawStepDeg: number;    // 8 方向 → 45
  yaw0Deg: number;       // 【待验证】方向 0 的方位角，见 §4.4
  ambient: number;       // 【推测】0.75（VH 引擎值）
  diffuse: number;       // 【推测】0.5
  lightCam: Vec3;        // 【推测】相机空间光源方向，屏幕右上前：normalize(5,0,10)
  useVpl: boolean;       // sector 映射未定时先关掉
}

// 1) 收集体素：对每个 section，按 HVA 当前帧组装
interface Voxel { p: Vec3; color: number; normal: number; visible: boolean; }

function buildModel(vxl: Vxl, hva: Hva, frame: number, opts): Voxel[] {
  const out: Voxel[] = [];
  for (let s = 0; s < vxl.sections.length; s++) {
    const sec = vxl.sections[s];
    const hasHva = !!hva && hva.hasSection(sec.name);
    const m = hasHva ? hva.matrix(frame, sec.name) : IDENTITY;
    if (hasHva && isAllZero(m)) continue;                 // 【已验证】全零 = 隐藏本节
    const [vx, vy, vz] = [
      (sec.max[0] - sec.min[0]) / sec.xSize,
      (sec.max[1] - sec.min[1]) / sec.ySize,
      (sec.max[2] - sec.min[2]) / sec.zSize,
    ];
    const R = mat3(m), t = [m[3]*sec.det, m[7]*sec.det, m[11]*sec.det];  // 【已验证】HVA.pas:198-212
    // 【已验证】§3.5：HVA 覆盖 tailer，二者只能选其一，不能相加
    const tvc = hasHva ? [0, 0, 0] : [sec.tm[3], sec.tm[7], sec.tm[11]];
    for (let x = 0; x < sec.xSize; x++)
    for (let y = 0; y < sec.ySize; y++)
    for (let z = 0; z < sec.zSize; z++) {
      const v = sec.getVoxel(x, y, z);
      if (!v.used) continue;
      // hasHva: p_local 只含 MinBounds + index*voxelSize，偏移在 HVA_t 里
      // 无 HVA : p_local 再加 tailerT（模型单位）
      const p0 = [sec.min[0] + x*vx + tvc[0],
                  sec.min[1] + y*vy + tvc[1],
                  sec.min[2] + z*vz + tvc[2]];
      const p  = add(mat3Apply(R, p0), t);
      // 法线：按 sec.unknown 选表（2→36 条 TSNormals，4→245 条 RA2Normals）；0xFF 视为无
      const tbl = sec.unknown === 2 ? TS_NORMALS : RA2_NORMALS;
      let n = v.normal === 0xFF ? [0,0,0] : tbl[Math.min(v.normal, tbl.length - 1)];
      n = mat3Apply(R, n);
      out.push({ p, color: v.color, normal: n, visible: true });
    }
  }
  return out;
}

// 2) 单个方向渲染
function renderDirection(voxels: Voxel[], yawDeg: number, opts): Frame {
  const yaw = yawDeg * DEG;

  // 2.1 模型 -> 相机：绕 Z 轴偏航（模型 up = +Z，见 §4.1）
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const toCam = (p: Vec3): Vec3 => [ p[0]*cy - p[1]*sy, p[0]*sy + p[1]*cy, p[2] ];

  // 2.2 相机空间 -> 屏幕（2:1 等轴测，§4.2）
  const a = opts.pxPerUnit, b = a * opts.zScale;
  const toScreen = (c: Vec3): [number, number] => [
    (c[0] - c[1]) * a,
    (c[0] + c[1]) * a * 0.5 - c[2] * b,
  ];

  // 2.3 画布：先投一遍求 bbox（或按 §8.1 公式预估）
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const proj: {sp:[number,number]; z:number; v:Voxel}[] = [];
  for (const v of voxels) {
    const c  = toCam(v.p);
    const sp = toScreen(c);
    // 正交：深度 = 相机视线方向上的分量。视线看向 -(X+Y) 方向：
    const depth = (c[0] + c[1]) * 0.7071 - c[2] * 0.0;   // 越大越远，见 §5.3
    proj.push({ sp, z: depth, v });
    minX = Math.min(minX, sp[0]); maxX = Math.max(maxX, sp[0]);
    minY = Math.min(minY, sp[1]); maxY = Math.max(maxY, sp[1]);
  }

  // 2.4 光栅化：逐像素深度缓冲（等价于 render-engine 的 DDA，正确）
  const W = Math.ceil(maxX - minX) + 1, H = Math.ceil(maxY - minY) + 1;
  const zbuf = new Float32Array(W * H).fill(Infinity);
  const idx  = new Uint8Array(W * H);           // 调色板索引，0 = 透明
  const light = normalize(opts.lightCam);

  for (const { sp, v } of proj) {
    // 每个体素投影成一个「2×2 棱形」小方块（1 体素 ≈ 1 屏幕像素，多体素再叠加）
    const px = Math.round(sp[0] - minX), py = Math.round(sp[1] - minY);
    if (px < 0 || py < 0 || px >= W || py >= H) continue;
    const d = (v.p[2]);                        // 用世界 Z 当深度即可（等轴测下与视线同序）
    const k = py * W + px;
    if (d >= zbuf[k]) continue;
    zbuf[k] = d;

    // 2.5 光照（相机空间）
    const nCam = toCam(v.normal);
    const lam  = Math.max(dot(normalize(nCam), light), 0);
    const lum  = opts.ambient + opts.diffuse * lam;
    idx[k] = shadePalette(v.color, lum);       // 最近色查找（见 §6 / VPL-FORMAT.md）
  }
  return { w: W, h: H, x: 0, y: 0, pixels: idx, bbox: { minX, minY, maxX, maxY } };
}

// 3) 8 方向
function render8dir(vxl, hva, frame, opts): Frame[] {
  const out: Frame[] = [];
  for (let d = 0; d < 8; d++) out.push(renderDirection(buildModel(vxl, hva, frame, opts),
                                                      opts.yaw0Deg + d * opts.yawStepDeg, opts));
  return out;
}
```

> 上面第 2.4 步「1 体素 = 1 像素」是简化；`render-engine` 的逐像素 DDA（在屏幕空间对每条射线求最近的体素）更准确，建议保留它，只把 §4.2 的投影与 §6.2 的相机空间光照替换进去。

---

## 10. 待验证清单（按优先级）

| # | 未知项 | 影响 | 实验方案 |
|---|---|---|---|
| 1 | `pxPerUnit`（§8.2） | 画布尺寸/单位大小 | **必须有一张游戏内截图**：量单位实际占屏宽 `P` → `a = P/(W.x+W.y)`。render-engine 提供的 `scale=1` bbox 只能验证渲染器自洽性，不能解 `a` |
| 2 | 方向 0 的朝向（§4.4） | 8 帧顺序错 = 单位「倒着走」 | 拿带炮管的单位 SHP 肉眼看帧 0；或让单位在游戏里朝正北/正南各截一帧对比 |
| 3 | pitch 是否 26.565 还是游戏特有值 | 立方体看起来「正不正」 | 用同一 VXL 渲 8 方向，与游戏截图逐帧叠图 |
| 4 | z 是否真按 cosθ 拉伸（§4.3） | 模型高矮失真 | 同上，比较高度像素 |
| 5 | `sector = f(normal)`（§7） | VPL 光照正确性 | 反汇编 `gamemd.exe` 里引用 VPL 数据的代码（字符串 `voxels.vpl` @ `0x8260ac`，xref `0x52bd68`）；法线表已定位（§2.1：`0x846a08/0x846ac8/0x846c78/0x846f78`），下一步找「选表 + 用表」的代码 |
| 6 | 游戏的实际 ambient/diffuse | 明暗对比 | 同上，或统计真实 SHP 的亮度直方图反推 |
| 7 | **`sector` 用世界空间还是相机空间** | 转向时明暗是否变化 | 渲同一单位 8 方向，看某个固定面（如炮塔正面）的亮度是否随朝向变化 |

### 已解决（从待验证移出）

| 原未知项 | 结论 | 证据 |
|---|---|---|
| HVA 平移是否乘 `Det` | ✅ **乘 `Det`**，`model_t = HVA_t * Det` | `gtnk.vxl` tailer 平移 `(0.37660,-0.05164,-0.55544)` = `gtnk.hva` 平移 `(4.51913,-0.61967,-6.66531) / 12`，三项比值精确为 12.0000（§3.4） |
| `Tailer.Unknown` 与法线档的对应 | ✅ **2 → 36 条（TSNormals）、4 → 245 条（RA2Normals）**，每节独立 | 真实单位字节实测：gtnk/gtnktur/mtnk/mtnktur = 4，htnk/htnktur = 2（§1.2、§3.4） |
| `MaxBounds = -MinBounds = (size/2)*Det` 是否成立 | ❌ **不成立**（那是新建 section 的默认值） | 真实文件 `min+max` 分别为 (-8.96,…)、(-2.45,…)、(2.44,…)、(7.26,…)（§1.2） |
| `voxelSize` 是否等于 `Det` | ❌ **不相等**：`voxelSize ≈ 0.98` 恒定，`Det` = 1/12 或 0.8333 | §1.2 表 |

---

## 附录 A：证据索引

| 结论 | 文件 / 地址 | 位置 |
|---|---|---|
| 体素世界尺寸 = (Max-Min)/Size | `reference/globalunits-src/VH_Voxel.pas` | 161-184 |
| world = MinBounds + index*voxelSize | `reference/globalunits-src/VH_Display.pas` | 146, 154-155 |
| 法线表选择（unknown==2/4） | `reference/globalunits-src/VH_Display.pas` | 28-55 |
| RA2Normals[244] | `reference/globalunits-src/normals.pas` | 8 起 |
| RA2 normals 文本交叉验证 | `VXL/3ds2vxl_FE/ra2_normals.txt` | 244 行 |
| HVA 矩阵应用（含 Det） | `reference/globalunits-src/HVA.pas` | 163-212 |
| 视角预设表 | `reference/globalunits-src/VH_Global.pas` | 135-205 |
| 光照常量 | `reference/globalunits-src/VH_Global.pas` | 207-210, 290-291 |
| 变换顺序（俯仰→偏航） | `reference/globalunits-src/VH_Display.pas` | 169-177 |
| 深度测试 GL_LESS | `reference/globalunits-src/VH_GL.pas` | 43-45 |
| 透视参数 FOV=45/near=4/far=4000 | `reference/globalunits-src/VH_GL.pas` | 81 |
| 面剔除 CheckFace | `reference/globalunits-src/VH_Voxel.pas` | 22-41, 135-140 |
| 0xFF 法线不算 MaxNormal | `reference/globalunits-src/Voxel.pas` | 525 |
| VXLSE III 无 VPL/sector | `VXL/vxlse/vxlse_III.exe` 字符串扫描 | 0 命中 |
| 游戏加载 `voxels.vpl` | `gamemd.exe` VA 0x8260ac ← xref 0x52bd68（`FUN_0052ba60`） | Ghidra |
| **RA2 法线表在游戏里** | `gamemd.exe` VA `0x00846f78`（245 条，244/244 逐条匹配 `ra2_normals.txt`） | 浮点位模式扫描 |
| **TS 法线表在游戏里** | `gamemd.exe` VA `0x00846ac8`（36 条，36/36 匹配 `ts_normals.txt`） | 同上 |
| **4 套法线精度档 {16,36,64,245}** | 指针数组 `0x008469E4`、计数表 `0x008469F8` | 同上 |
| **真实单位 tailer（voxelSize/Det/Unknown/MinMax）** | `test/output/ref-units/{gtnk,gtnktur,mtnk,htnk}.vxl` 字节 | §1.2 表 |
| **`HVA_t * Det` == VXL tailer 平移** | `gtnk.vxl` tailer `(0.37660,-0.05164,-0.55544)` ÷ `gtnk.hva` `(4.51913,-0.61967,-6.66531)` = 12.0000 ×3 | §3.4 |
| **HVA 覆盖 tailer（不相加）** | `HVA.pas:256-284` `CreateHVA` 初始化 `CreateTM`（单位阵，不复制 tailer）；`HVA.pas:322-333` `SetHVAPos2` 把模型位置**除以 `Det`** 写进 HVA | §3.5 |
| **真实单位 Unknown 混用** | gtnk/gtnktur/mtnk/mtnktur = 4；htnk/htnktur = 2 | §1.2、§3.4 |
| 8 方向 bbox（用于自洽性校验） | `test/output/ref-units/MEASUREMENTS.md` | §8.2 |

---

## 附录 B：修订记录

| 版本 | 变更 |
|---|---|
| v1 | 初版（推翻「vxlse 有 8 方向渲染」前提；坐标链、HVA、等轴测、光照、VPL 用法） |
| v2 | 新增 §2.1「游戏二进制里的法线表」（RA2 `0x846f78` 245 条 / TS `0x846ac8` 36 条 / 4 套精度档） |
| **v3** | ① 修正 §3.4：`voxelSize == Det` 的假设**错误**（真实单位 `voxelSize≈0.98`、`Det=1/12`），改用 **VXL tailer 平移 = HVA 平移 × Det** 的三项精确比值 12.0000 作为交叉自证，`t*Det` 升为【已验证】② §1.2 增补 4 个真实单位实测表，明确 `MaxBounds=-MinBounds` **只是新建默认值、真实文件不成立** ③ §8.2 收录 render-engine 的 8 方向 bbox，并说明它**不能**解 `pxPerUnit`（只能反向校验自洽） ④ §9 伪代码补 `tailerT` 与按 `section.unknown` 选法线表 ⑤ §10 重排：4 项从「待验证」移入「已解决」 |
| **v4** | 新增 §3.5「HVA 与 VXL tailer 是**覆盖**关系、不是叠加」：用 `HVA.pas` 的 `CreateHVA`（初始化单位阵、不复制 tailer）与 `SetHVAPos2`（模型位置 ÷ `Det` 后写入）两条源码确认；§9 伪代码改为 `hasHva ? 只用 HVA_t : 用 tailerT`，修掉会让 gtnk 双倍偏移（0.754 而非 0.377）的写法。该问题由 `render-engine` 在实现时发现 |
| RA2 地块 60×30 → 2:1 等轴测 | RA2 `.tmp` 地块素材 / 公知 | 外部 |
| xv-24 实测 tailer | `<游戏目录>3\xv-24.vxl` tailer @ 0x33e65a | §1.2 表 |
