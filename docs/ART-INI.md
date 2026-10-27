# art(md).ini 规格（VXL 单位配置）

> 结论来源：
> 1. **OpenTS 官方文档**（TS/RA2 共用同一套 Westwood 3D 引擎 INI 语义）
>    <https://opents-developers.github.io/OpenTS/keys/voxel/>、<https://opents-developers.github.io/OpenTS/keys/turretoffset/>、<https://opents-developers.github.io/OpenTS/keys/primaryfireflh/>
> 2. **本地真实游戏文件 `artmo.ini`**（MO 3.3，4644 段 / 498 个 Voxel 单位，字段频率统计）
> 3. **中文 art 词典 2019**（用户提供，720 行 / 227 个标签；与 OpenTS 交叉验证一致）

---

## 1. 两个 INI 各管什么

| 文件 | 管什么 |
|---|---|
| `rules(md).ini` | 游戏逻辑：血量、速度、武器、造价、AI、是否可造 |
| `art(md).ini` | **外观**：用哪个模型、开火点、炮塔偏移、影子、图标、调色板 |

一个单位想正常显示，**两个文件都要有对应段**：
- `rules.ini` 里的 `[单位ID]` 段：`Image=XXX`（可选；不写则模型名 = 单位 ID）
- `art.ini` 里的 `[Image ID]` 段：`Voxel=yes` 等

> 本工具的「单位配置生成」只生成 **art.ini 段**（外观部分），rules 段涉及数值平衡，留给用户自己写。

## 2. Voxel=yes 的模型加载规则（最容易踩的坑）

```ini
[MYTANK] ; Image ID
Voxel=yes ; 加载 MYTANK.VXL + MYTANK.HVA
```

| 对象类型 | 会加载哪些模型（都要求 **.VXL 和 .HVA 成对存在**） |
|---|---|
| 普通车（无炮塔） | `<ImageID>.vxl` + `<ImageID>.hva` |
| 有炮塔的车（`Turret=yes`） | 主模型对 + `<ImageID>TUR.vxl/.hva`（炮塔）+ `<ImageID>BARL.vxl/.hva`（炮管） |
| 两栖运输车（rules 段名恰为 `APC`） | 主模型对 + `<ImageID>W.vxl/.hva` |
| 飞机 / 弹丸 / 步兵 / 建筑 | 主模型对（+ 尝试 TUR/BARL 对，缺失不影响） |

**致命规则**：
- companion（TUR/BARL/W）的 `.vxl` 存在但缺 `.hva` → **引擎连主模型一起丢弃，车不显示**
- 主 `.vxl` 缺 `.hva` → 同样不画

> 所以工坊里导出 VXL 后**必须**同时导出配套 HVA（VXL 页「导出 HVA」按钮就是干这个的）。

Voxel 模型**没有 theater 变体**：`Theater=yes` / `NewTheater=yes` 对 VXL/HVA 无效。

## 3. 坐标与单位

**单位：leptons（256 leptons = 1 格）**

### TurretOffset

| 项目 | 说明 |
|---|---|
| 值 | 整数，正数向前、负数向后 |
| 作用 | 炮塔沿**车体朝向**前移这么多；同时加到**每个武器槽的 X 分量**（开火点也一起走） |
| 省略 | `0` |

```ini
[MYTANK]
TurretOffset=-40 ; 炮塔在车体中后部
```

> 注意：开火点沿**炮塔朝向**偏移，炮塔绘制沿**车体朝向**偏移；炮塔转开时会分离。

### FLH（Fire Offset：前 / 左 / 上）

| 键 | 说明 |
|---|---|
| `PrimaryFireFLH=X,Y,Z` | 主武器开火点 |
| `SecondaryFireFLH=X,Y,Z` | 副武器开火点 |
| `WeaponNFLH=X,Y,Z` | MO 等 mod 的多武器扩展（第 N 个武器槽）；实测 MO 里 `Weapon1FLH` ~ `Weapon56FLH` 都有 |

- `X` 向前（枪口方向）、`Y` 向左为正、`Z` 向上
- 三个整数，单位 leptons
- 省略 = `0,0,0`
- `Y` 在连发武器（`Burst`）的第二发会取反 → 左右交替开火

```ini
[GTNK]
TurretOffset=5
PrimaryFireFLH=250,0,95     ; 向前 250 leptons（约 1 格）、不偏左、高 95
Weapon1FLH=250,0,95
```

## 4. 常用 art.ini 键（按真实文件出现频率）

| 键 | 频率（MO） | 说明 |
|---|---|---|
| `Voxel=yes` | 515 | 用 VXL 模型（见 §2 的加载规则） |
| `Remapable=yes` | 1042 | 允许玩家颜色重映射：模型/图中使用**调色板索引 16–31** 的特殊红像素会被替换成玩家阵营色（`unittem.pal` / `unitsno.pal` / `uniturb.pal`） |
| `TurretOffset=` | — | 炮塔前移（leptons），见 §3 |
| `PrimaryFireFLH=` | 430 | 主武器开火点（leptons），见 §3 |
| `Cameo=` / `AltCameo=` | — | **原版**建造栏图标：SHP 格式、60×48 像素、`cameo.pal`；Alt 为升级版（间谍渗透后） |
| `CameoPCX=` / `AltCameoPCX=` | 484 | **Ares/Phobos 扩展**（MO 等 mod 使用）：PCX 格式图标，原版游戏不认 |
| `CustomPalette=` | 548 | 自定义调色板文件名（Ares 扩展，让 VXL/SHP 用独立调色板） |
| `Shadow=yes` | 842 | 画影子 |
| `CanBeHidden=yes` | 1023 | 可被遮挡/隐藏 |
| `Translucent=yes` | 475 | 半透明 |
| `ZAdjust=` | 377 | Z 层微调（屏幕像素） |
| `UseNormalLight=yes` | 1445 | 动画/单位**恒定 100% 亮度**，不受闪电风暴等全局变暗影响 |
| `Normalized=` | 1834 | 动画播放速度是否随游戏速度缩放（yes = 按游戏速度重新计算每帧时长；默认 no） |
| `NewTheater=` / `Theater=` | 1975 | 按地形切换 SHP（**对 VXL 无效**） |

### 4.1 动画控制标签（SHP 动画对象常用）

| 键 | 说明 |
|---|---|
| `Rate=` / `RandomRate=` | 每帧毫秒数 / 随机范围 |
| `Start=` / `LoopStart=` / `LoopEnd=` | 起始帧、循环区间 |
| `LoopCount=` | 循环次数（-1 = 无限） |
| `Next=` | 播完接着播哪个动画 |
| `PingPong=yes` | 正放 + 倒放 |
| `Reverse=yes` | 倒放 |
| `Layer=` | 绘制层（如 ground / top） |

### 4.2 步兵动画标签

`WalkFrames=`、`StandingFrames=`、`FiringFrames=`、`StartWalkFrame=`、`StartStandFrame=`、`StartFiringFrame=`、`FireUp=`、`Prone=`、`Die1~Die5=`、`Cheer=`、`Crawl=` 等——
步兵的单位外观是一组 SHP 序列，这些键指定各动作的帧区间。

### 4.3 建筑动画标签（VXL 建筑常用）

`ActiveAnim=`（待机动画）、`ActiveAnimDamaged=`（受损版）、`ActiveAnimPowered=`（断电版）、`SpecialAnim=`、`SuperAnim=`、`ProductionAnim=`、`PowerUp1~3Anim=`、`Buildup=`（建造动画）、`DemandLoad=`、`QueueingCell=`——建筑的外观由"主模型 + 若干独立动画 SHP"组合。

### 4.4 受损火焰与开火位置

| 键 | 说明 |
|---|---|
| `DamageFireOffset0~3=` | 受损起火点（屏幕偏移） |
| `PrimaryFirePixelOffset=` | 建筑用：把开火点固定到屏幕像素偏移 |
| `ElitePrimaryFireFLH=` / `EliteSecondaryFireFLH=` | 精英武器开火点（无此键时复用 Primary） |
| `AlternateFLH0~4=` | 备用开火点（多炮塔/多朝向） |
| `PrimaryFireDualOffset=` | 左右交替开火偏移 |

## 5. 真实样本（来自本地 `artmo.ini`）

### 简单单位（超时空矿车）

```ini
[CMIN] ; Chrono Miner
CameoPCX=ahrvicon.pcx
Voxel=yes
Remapable=yes
UseLineTrail=yes
LineTrailColor=200,200,255
LineTrailColorDecrement=32
```

### 带炮塔战车（灰熊坦克）

```ini
[GTNK] ; Cavalier Medium Tank
Voxel=yes
Remapable=yes
CameoPCX=gtnkicon.pcx
AltCameoPCX=gtnkuico.pcx
TurretOffset=5
PrimaryFireFLH=250,0,95
Weapon1FLH=250,0,95
Weapon2FLH=250,0,95
Weapon3FLH=250,0,95
Weapon4FLH=250,0,95
```

### 多武器机甲（TENGU，56 个武器槽）

```ini
[TENGU] ; Tsurugi Powersuit
Voxel=yes
CameoPCX=tsuricon.pcx
AltCameoPCX=tsuruico.pcx
Remapable=yes
Weapon1FLH=110,-70,195  ; Standard Missile
Weapon2FLH=110,-70,195  ; Repair Bullet
...
Weapon54FLH=-125,0,-25  ; Nanothreads
```

## 6. 工坊的生成策略

「单位配置生成」会输出：

```ini
; === 由 红警2素材工坊 生成 ===
[<ImageID>] ; <备注>
Voxel=yes
Remapable=yes
TurretOffset=<0 或用户填写>
PrimaryFireFLH=<默认 200,0,80，可改>
CameoPCX=<可选>
; 提示：本段依赖以下文件成对存在
;   <ImageID>.vxl + <ImageID>.hva
;   若有炮塔还需 <ImageID>TUR / <ImageID>BARL 各一对
```

**只生成 art.ini 段**，rules.ini 段（血量/武器/造价）由用户按自己 mod 的平衡填写。

## 7. 待补充（未来）

- `ShadowIndex=` / `ShadowIndex=` 影子贴图索引
- `VoxelBarrelOffsetToBarrelEnd`（建筑炮管变形动画）
- `PBarrelLength` / `PBarrelThickness`（炮管长度/粗细，影响开火点和炮管绘制）
- 缺陷帧（`DamageFireOffset0~N`）自动计算

---

## 8. AlphaImage 的真实语义（2026-10 实测 + 权威资料确认）

> ⚠️ 很多中文教程把 `AlphaImage` 说成"半透明/透明度蒙版"，**这是错的**。
> 用户提供的知乎文章（zhuanlan.zhihu.com/p/636090558）写到"锁色盘、只有部分动画生效"，
> 但没讲清机制；以下结论来自三处互相印证的原始资料：
>
> 1. [OpenTS 官方文档](https://opents-developers.github.io/OpenTS/keys/alphaimage/)
> 2. [红警DIY论坛 · AlphaImage简述（2014）](https://bbs.ra2diy.com/archiver/?tid-11432.html)
> 3. [Ares 蓝图 · Animated Alpha Images](https://launchpad.net/ares/+spec/alphaimage)

### 8.1 它是什么

**AlphaImage 是一张「光照贴图」——在物体周围加亮或压暗地图**，不是透明度通道。

| 像素值 | 效果 |
|---|---|
| **127** | **中性，不改变亮度** |
| 1–126 | 使地图**变暗**（值越小越暗） |
| 128–255 | 使地图**变亮**（值越大越亮） |
| 0 | 会被当作"极暗"，**不要用** |

OpenTS 原文：*"Each pixel's palette index sets the change at that spot: 127 leaves the brightness as it is, higher indexes brighten and lower ones darken."*

### 8.2 三个致命限制

| 限制 | 说明 |
|---|---|
| **只支持单帧** | 多帧 SHP 只绘制第一帧（Ares 蓝图明确：*"Alpha Images can only have one frame"*；多帧要靠链式动画 `Next=` 变通） |
| **不跟随单位** | 光斑停在物体**创建时**的位置；单位开走了，光还留在原地 |
| **无法擦除** | 物体消失后光斑仍驻留（OpenTS：*"Ending the animation does not remove its light"*），数量多了会卡 |

### 8.3 正确用途

- 建筑护盾光晕、维修圈、心灵信标罩子这类**静止光效**
- 原版例子：`AlphaImage=ODINSH`（巨兽天启）、`AlphaImage=CONSHIELD`（心灵信标护盾）、`AlphaImage=REPRING`（维修圈）

### 8.4 想要半透明怎么办

**用 `Translucency=` / `Translucent=yes`**（RA2 原生机制，稳定可靠）：

```ini
[MYEFFECT]
Image=MYEFFECT
Rate=150
Layer=top
Translucency=25        ; 25% 不透明度
```

工具里：`AlphaImage` 相关功能已改为**生成光照贴图**（SHP 面板 →「生成光效」），
参数是「边缘加亮强度」+「发光带宽度」，生成 127 中性的图 + 轮廓外发光带。

### 8.5 排错记录（我们踩过的坑）

| 现象 | 原因 |
|---|---|
| 游戏里满屏黑点/灰点 | 把 AlphaImage 当透明度用，像素值 0/32 全都 <127 → **整片地图被压暗** |
| 游戏弹窗崩溃 | 同上（数值语义完全错误）+ 最初还用了 RLE 压缩（原版 AlphaImage 是未压缩 `compression=1`） |
| 用 127/255 做"透明度" | unittem.pal 里 127 = rgb(24,24,12) 近黑、255 = 品红；**真正的灰阶是索引 32(白)~57(深灰)** |
