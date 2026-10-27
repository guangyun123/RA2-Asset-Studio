# MIX 容器格式 + 文件名→ID 哈希算法（已实证确认）

> 本文给出 MIX 容器的**实测容器布局**与 **ID 哈希算法**，并附真实测试向量。
> 证据等级标注同 `RENDER-ALGO.md`：**【已验证】/【推断】/【待验证】**。
>
> 分析者：reverse-analyst　｜　数据来源：本机 18 个真实 MIX（合计 3,184,389 条索引）+ `gamemd.exe` 内嵌文件名表

---

## 0. 结论速览（TL;DR）

### 0.1 ID 哈希算法【已验证】

```
MIX 条目 ID = IEEE_CRC32( UPPERCASE(name) + 4字节补位 )
```

即**标准 zlib/IEEE CRC-32**：多项式 `0xEDB88320`（反射），`init = 0xFFFFFFFF`，`xorout = 0xFFFFFFFF`；输入是**文件名全大写**的 ASCII 字节（含扩展名、含点），**而且 Westwood 在算 CRC 之前会把名字补到 4 字节的整数倍**。

> ⚠️ **补位这一步不能省**。`len % 4 == 0` 时补位是空操作，两种写法结果相同；`len % 4 != 0` 时**只有补位版能对上真实 MIX ID**（详见 §0.2 的规模复核）。
> 补充说明：`format-mix` 在 `src/formats/mix.ts` 里独立发现了这一点并给出 3 个决定性反例，本文 §0.2 用本机数据独立复核通过。

#### 补位规则（精确）

```
let b = ASCII(name)                    // 已转大写
let n = b.length
let r = n & 3
if r != 0:
    last = n - r                       // 最后一组 4 字节的起点
    b.append( r )                      // 1 字节：值 = 余数
    b.append( b[last] ) 重复 (3 - r) 次 // 用「最后一组 4 字节的首字节」填满
// 之后对 b 做标准 IEEE CRC-32
```

举例：

| 名字 | len | len&3 | 补位后 | 补位字节 |
|---|---|---|---|---|
| `UIMD.INI` | 8 | 0 | 不变 | 无 |
| `RA2TS_L.BIK` | 11 | 3 | `RA2TS_L.BIK` + `03` | `03` |
| `tem.mix` | 7 | 3 | `tem.mix` + `03` | `03` |
| `twinbladeicon.pcx` | 17 | 1 | `twinbladeicon.pcx` + `01 78 78` | `01`,`78`('x'),`78`('x') |

#### TypeScript

```ts
const T = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xEDB88320 : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

/**
 * 文件名 -> MIX ID（Westwood 版）
 * 1) 转大写 ASCII
 * 2) 补到 4 字节整数倍（len%4!=0 时：追加 1 字节余数 + (3-r) 个「最后一组首字节」）
 * 3) 标准 IEEE CRC-32（0xEDB88320 / init FFFFFFFF / xorout FFFFFFFF）
 */
export function mixId(fileName: string): number {
  const src = fileName.toUpperCase();
  const n = src.length;
  const r = n & 3;
  const buf = new Uint8Array(r === 0 ? n : n + 1 + (3 - r));
  for (let i = 0; i < n; i++) buf[i] = src.charCodeAt(i) & 0xFF;
  if (r !== 0) {
    buf[n] = r;
    const lastByte = buf[n - r];
    for (let k = 0; k < 3 - r; k++) buf[n + 1 + k] = lastByte;
  }
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ T[(c ^ buf[i]) & 0xFF];
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/** 对照用：不做补位的纯 IEEE CRC-32（**不要**用它读写真实 MIX） */
export function mixIdIeee(fileName: string): number {
  const s = fileName.toUpperCase();
  let c = 0xFFFFFFFF;
  for (let i = 0; i < s.length; i++) c = (c >>> 8) ^ T[(c ^ s.charCodeAt(i)) & 0xFF];
  return (c ^ 0xFFFFFFFF) >>> 0;
}
```

Node 环境可直接用 `zlib.crc32` 算第 3 步（`zlib.crc32` 就是 IEEE 反射版）：

```ts
// 注意：zlib.crc32 只吃 ASCII 单字节；中文路径必须先按 latin1/ASCII 编码
const id = zlib.crc32(paddedBuffer) >>> 0;
```

### 0.2 验证强度（为什么敢说"已验证"）

| 检验 | 数据 | 结果 |
|---|---|---|
| **补位版 vs 纯 IEEE**，只看 `len%4 != 0` 的名字 | `gamemd.exe` 内嵌的 348 个此类真实文件名 × 18 个真实 MIX 的 3,184,389 个 ID | **补位版命中 113，纯 IEEE 命中 2** |
| 全量 539 个真实文件名 | 同上 | 补位版 **176** 命中；纯 IEEE 只有 65（且**全部是 `len%4==0`**：63 个 len%4==0 + 2 个巧合） |
| 3 个决定性反例（`format-mix` 提供，本机独立复算） | `RA2TS_L.BIK`→`0x33665128`、`tem.mix`→`0x92144015`、`twinbladeicon.pcx`→`0x804E52B4` | 补位版 **3/3 精确复现**；纯 IEEE 三个全错（`0x6A26BD48`/`0xC9A4FEE9`/`0xC798F6AB`） |
| 命中条目的**内容自证** | `UIMD.INI` → 内容首行 `; Mental Omega 3.3.6 UI CONTROL FILE` | 名称与内容语义一致 |
| 命中条目的**尺寸自证** | `MAINBTTN.PAL`/`FSBKGDLG.PAL`/`NEWNICK2.PAL`/`WAITCYLO.PAL`/`SDBTNANM.PAL` 等 → 条目正好 **768 字节** | ✓ |
| 更多尺寸自证 | 30 个 `.PCX`、30+ 个 `.SHP` 条目尺寸与格式相符（如 `STARTBUT.SHP` 362 B、`TTLBR800.SHP` 32032 B） | ✓ |

> 为什么我最初的版本漏了补位：我第一轮只比对了「命中总数」，而命中的 65 个恰好全是 `len%4==0` 的名字（补位在这些名字上是空操作）。**按 `len%4` 分组后**问题立刻暴露 —— 这项工作由 `format-mix` 发现并给出反例，本文已复核并入。

---

## 1. 容器布局【已验证】

### 1.1 标准（非加密、非 checksum）MIX

```
offset 0                    : u32  flags
offset 4                    : u16  c_files          ← 注意：u16，不是 u32
offset 6                    : i32  bodySize         ← 可选/不可靠，见 §1.5
offset 10                   : IndexEntry[c_files]   ← 12 字节/条，紧接、无对齐
offset 10 + 12*c_files      : body                 ← 条目数据区
```

```
IndexEntry (12 B, little-endian):
  u32  id        // = CRC32(uppercase(name))，见 §0
  i32  offset    // 相对 body 起点（不是相对文件头！）
  i32  size      // 字节数
```

**实测校验**（`expandmo41.mix`，26 条）：
`10 + 26*12 = 322`，`bodySize = 1,627,429`，`322 + 1,627,429 = 1,627,751` = **文件长度**，完全吻合。

**`offset` 是 body 相对偏移**（实测 `multimo.mix`）：`flags=0, c_files=1`，索引 `id=0x366E051F, offset=0, size=75`；`body` 起点 = `10+12 = 22`，`22+75 = 97` = 文件长度。若按「绝对偏移」解释则 `0+75=75 ≠ 97`。

> ⚠️ 很多老代码（含 `reference/shpbuilder-src/Mix_File.pas`）把 header 写成 `flags(4)+c_files(2)+size(4)` 的 packed record（10 B），这是对的；但**网上不少资料误以为 c_files 是 u32**，会把 header 读成 12 字节，导致索引全错。本机 18 个 MIX 全部符合 10 字节 header。

### 1.2 Simple header（`flags & 0xFFFF != 0`）

> ⚠️ **这里的布局和标准头不一样**，而且第一个字段是 **u16 不是 u32**。踩过一次坑，已用两个真实文件精确验证。

```
offset 0 : u16  c_files      ← 第一个字（2 字节）就是文件数
offset 2 : u32  bodySize
offset 6 : IndexEntry[c_files]        ← 12 字节/条
offset 6 + 12*n : body
```

**实测**：

| 文件 | 字节 0..9 | n | bodySize | `6 + 12n + bodySize` | 文件长 |
|---|---|---|---|---|---|
| `expandmo10.mix` | `10 00 \| 00 d4 94 04 \| …` | 16 | 76,862,464 | **76,862,662** | 76,862,662 ✓ |
| `expandmo11.mix` | `0a 00 \| e0 02 cb 02 \| …` | 10 | 46,858,976 | **46,859,102** | 46,859,102 ✓ |

> 如果按「u32 c_files @0」读，`expandmo10` 会得到 `0xD4000010`（= 3.5e9 条）—— 立刻能看出错。

判定依据：`reference/shpbuilder-src/Mix_File.pas:49-55`

```pascal
fs.Read(MixFlags,4);
if not ((MixFlags and $FFFF)=0) then begin
  SimpleHeader := True;
  MixFlags := 0;
  fs.Seek(MixStart, soFromBeginning);   // 退回，把开头当 c_files 读
end else
  SimpleHeader := False;
```

（低 16 位就是 c_files，所以「低 16 位非 0」正好等价于「这是一个 simple header」。）

### 1.3 Checksum MIX（`flags & 0x00010000`）

- 存在额外的 **20 字节校验块**。
- **实测位置：文件末尾**（不是 header 与 index 之间）。

实测 `langmd.mix`：`flags=0x00010000`，`c_files=10`，`bodySize=84,883,360`，文件长 `84,883,510`：
`10 + 10*12 = 130`（body 起点），`130 + 84,883,360 = 84,883,490`，`+20 = 84,883,510` = **文件长度精确吻合**。
且用 `index@10` 解析出的条目内容全部合理（`[Hotkey]`/`[MultiMaps]` INI、`BIKi` 视频、768 字节 PAL），用 `index@30` 则是垃圾 —— 交叉证明「20 字节在末尾」。

```
常量：c_mix_checksum = 0x00010000  (Mix_File.pas:6)
      cb_mix_checksum = 20          (Mix_File.pas:10)
```

### 1.4 加密 MIX（`flags & 0x00020000`）【已验证 —— 与 `format-mix` 交叉确认】

本机 `ra2.mix`（281,888,480 B）、`ra2md.mix`（204,527,696 B）、`language.mix`（53,116,040 B）都是 `flags = 0x00030000`（checksum + encrypted）。

#### 布局

```
offset 0   : u32 flags                       // 0x00020000 | 0x00010000
offset 4   : u8  key_source[80]              // cb_mix_key_source = 80
offset 84  : 加密区（按 8 字节块 Blowfish **ECB** 加密）
               解密后 = u16 c_files
                        u32 bodySize
                        IndexEntry[c_files]   (12 字节/条)
             → 加密区长度 = ceil((12n + 6) / 8) * 8
offset 84 + ceil((12n+6)/8)*8 : body
文件末尾 20 : SHA1 校验（c_mix_checksum / cb_mix_checksum = 20）
```

**数据起点不是 `92 + 12n`**，而是：

```
dataStart = 84 + ceil((12*n + 6) / 8) * 8
```

（因为被加密的是「u16 + u32 + 索引」这一整段连续内存，长度 `12n+6` 不是 8 的倍数，要向上取整到 8 字节块。）

自检方程（三个加密 MIX 全部精确成立）：

```
dataStart + bodySize + 20 == 文件长度
```

#### key 派生

```
1. 取 key_source[0..79]，拆成两段各 40 字节
2. 每段按小端解释成一个大整数
3. 用 RSA 公钥（模数 modulus, e = 65537）分别做模幂：
       low  = pow(lowBlock , 65537, modulus)
       high = pow(highBlock, 65537, modulus)
4. combined = (high << 312) + low          // 拼成一个大整数
5. Blowfish key = combined 的低 56 字节（小端序写出）
```

- 模数（Base64，`format-mix` 从实现中取得）：`AihRvNo…7f15`，十六进制前缀 `0x51bcda…7f15`
- **【本文未独立复现】** 本机没有 `pycryptodome`，我没有在本会话里跑通解密；上表布局与公式来自 `format-mix` 的实测（3 个加密 MIX 的 21/25/6 个条目**全部解出并命名**，且 `dataStart+bodySize+20` 与文件长精确吻合）。**回归可用下面这 3 个 key 直接对拍。**

#### 回归 key（56 字节，hex）

```
ra2.mix      32a29e4ba4231af6d70bd9181818181818181818181818181818181818181818372d57aa86c2ac04f454babbbbbbbbbbbbbbbbbbbbbbbbbb
ra2md.mix    86cc35620a8a8caa65e42b1ecc181818181818181818181818181818181818182c394e6db40a7042278e39fbfebbbbbbbbbbbbbbbbbbbbbb
language.mix 0f5c953018181818181818181818181818181818181818181818181818181818dd1de7cbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
```

用对应 key 对 `data[84..84+8]` 做 Blowfish-ECB 解密，应得：

| 文件 | 解密后 c_files | 说明 |
|---|---|---|
| `ra2.mix` | **21** | master MIX，条目全是子 MIX（`cache.mix`/`conquer.mix`/`temperat.mix`/`key.ini`…） |
| `ra2md.mix` | **25** | |
| `language.mix` | **6** | |

> ⚠️ 更正本文早期版本的一个错误推断：我曾按「`flags` 后 u16 即 c_files」写「ra2.mix 有 5 万量级条目」—— **错**。`ra2.mix` 只有 21 条，全是子 MIX；5 万量级的条目在**子 MIX**（`conquer.mix` 等）里。
> 另：从 `ra2.mix` 里解出的 `cache.mix` 本身**仍是加密 MIX**（42 条）—— 嵌套加密是常态。

### 1.5 `bodySize` 字段不可靠【已验证】

第三个 dword 在部分文件里等于 body 长度（`expandmo41.mix` 精确吻合），但在另一些文件里**完全不对**：

| 文件 | size 字段 | 实际 body 长度 |
|---|---|---|
| `expandmo41.mix` | 1,627,429 | 1,627,429 ✓ |
| `expandmo99.mix` | 25,903 | ≈ 11,003,645 ✗ |
| `thememo.mix` | 13,477 | ≈ 790,672,083 ✗ |

**实现建议**：**不要**用该字段定位/校验，用 `文件长度 - (header + index)` 得到 body 长度，或按每条 `offset+size` 求最大值。

### 1.6 空条目 / 占位条目【已验证】

**判据**：`offset = -1, size = -1` 才是占位（`0xFFFFFFFF, 0xFFFFFFFF`）。实现里应标 `valid=false` 并给 warning，不要当成真实数据。

| 文件 | 情况 |
|---|---|
| `expandmo99.mix` | entry[13]（id `0xEC15E331`）、entry[21]（id `0x366E051F`）都是 `-1/-1` 占位 |
| `expandmo94/95/96/97/98`、`thememo.mix` | 多为 2 条占位（LMD 等） |
| **`expandmo41.mix`** | ⚠️ **没有占位**。它的 `0x366E051F` 条目是**真实数据**：`offset=1,626,928, size=413`，内容是 `XCC by Olaf van der Spek…` 的 LMD 清单（26 个文件名） |
| `multimo.mix` / `mapsmo03.mix` / `movmo03.mix` | 各 97 B，1 条**有效**条目（`offset=0, size=75`），内容同样以 `XCC by Olaf van der Spek` 开头 |

`0x366E051F` 这个 ID 在不同 MIX 里既可能是「413 字节的真实 LMD」，也可能是「-1/-1 的占位」—— **必须看 offset/size，不能只看 ID**。

`0x366E051F` 对应的名字本文未确认（它是 XCC Mixer 打进去的占位清单，名字不在游戏文件名表里）。

---

## 2. 测试向量【已验证】

> 全部按 §0.1 的**补位版**计算。`len%4` 列标出补位是否生效 —— **只有 `len%4 != 0` 的行才能区分补位版与纯 IEEE**，建议这一组必须进单元测试。

### 2.1 能区分补位版的向量（`len%4 != 0`，**必测**）

| 文件名 | len | len%4 | 补位版 ID | 纯 IEEE（错） | 命中位置 / 自证 |
|---|---|---|---|---|---|
| **`ECM.SHP`** | 7 | 3 | `0x38088409` | `0xDF2CBD87` | expandmo90.mix[45]，**249 B**，SHP 头 `A=0, W=42, H=20, Frames=1`（`00 00 2a 00 14 00 01 00`）—— 与散装 `ECM.shp` 内容字节相同 |
| **`KEYBOARDMD.INI`** | 14 | 2 | `0x930BE675` | `0x1198ABAE` | langmd.mix[0]，**1,869 B**，内容 `[Hotkey]\r\nCenterView=12\r\nOpt…` |
| `RA2TS_L.BIK` | 11 | 3 | `0x33665128` | `0x6A26BD48` | expandmo96.mix[5526] 9,404,288 B；expandmo97.mix[5301]；langmd.mix[5]（内容以 `BIKi` 开头） |
| `tem.mix` | 7 | 3 | `0x92144015` | `0xC9A4FEE9` | ra2.mix（加密索引；`format-mix` 已解出并确认） |
| `twinbladeicon.pcx` | 17 | 1 | `0x804E52B4` | `0xC798F6AB` | expandmo41.mix[0]、expandmo90.mix[0]，均 4,130 B，**首字节 `0x0A` = PCX 魔数** |
| `WODACT.PCX` | 10 | 2 | `0x6BEE710F` | `0x2028A93F` | expandmo96.mix[7206]，1,367 B |
| `AUTOLOGINQUERY.SHP` | 18 | 2 | `0x02A7BD34` | `0xF11F639C` | expandmo95.mix[1232]，345,275 B |
| `DIALOG.PAL` | 10 | 2 | `0xB10A9944` | `0xCEF21E2C` | expandmo96.mix[1495]，**768 B** |
| `MULTIPLAYSELECTION.PAL` | 22 | 2 | `0x88D82BD9` | `0x74CA0C88` | expandmo96.mix[278]，**768 B** |

### 2.2 常规向量（`len%4 == 0`，补位不生效，两版结果相同）

| 文件名 | len | MIX ID | 命中位置 / 自证 |
|---|---|---|---|
| `UIMD.INI` | 8 | `0xE99E00A7` | expandmo99.mix entry[12]，2305 B，内容 = `; Mental Omega 3.3.6 UI CONTROL FILE` |
| `MAINBTTN.PAL` | 12 | `0xC087631E` | expandmo96.mix entry[1976]，**768 B** |
| `FSBKGDLG.PAL` | 12 | `0x3853748F` | expandmo96.mix entry[5678]，768 B |
| `NEWNICK2.PAL` | 12 | `0x0F1670A1` | expandmo96.mix entry[4412]，768 B |
| `WAITCYLO.PAL` | 12 | `0x60DE6674` | expandmo96.mix entry[6889]，768 B |
| `SDBTNANM.PAL` | 12 | `0x12533FAD` | expandmo96.mix entry[4529]，768 B |
| `STARTBUT.SHP` | 12 | `0x3B7F5065` | expandmo95.mix entry[1791]，362 B |
| `TTLBR800.SHP` | 12 | `0xAC25B9AD` | expandmo95.mix entry[412]，32032 B |
| `SDTP.SHP` | 8 | `0xDC1F2311` | expandmo95.mix entry[880]，67716 B |
| `POWEROFF.SHP` | 12 | `0x1BFDC39D` | expandmo95.mix entry[1502]，3418 B |
| `BOMBCURS.SHP` | 12 | `0xECCB665C` | expandmo95.mix entry[1034]，5566 B（另 expandmo97 entry[3220]） |
| `PIPS.SHP` | 8 | `0xEF767DF4` | expandmo95.mix entry[1062]，1965 B |
| `TALKBUBL.SHP` | 12 | `0x3335DA75` | expandmo95.mix entry[1713]，1280 B |
| `CHRONOSK.SHP` | 12 | `0xBAD8DB35` | expandmo97.mix entry[1737]，2832 B |
| `GERI.PCX` | 8 | `0xD659EE3A` | expandmo96.mix entry[2649]，939 B |
| `ARROW_UD.PCX` | 12 | `0xA5F0F447` | expandmo96.mix entry[1150]，1420 B |
| `UPARROWR.PCX` | 12 | `0xEEC2554B` | expandmo96.mix entry[3414]，1278 B |

### 2.3 否定测试（必须有一条）

```ts
// 同一名字、大小写不同的输入 → 转大写后相同
expect(mixId('ecm.shp')).toBe(mixId('ECM.SHP'));
// 补位版与纯 IEEE 在 len%4!=0 时必须不同（防止以后有人把补位删掉）
expect(mixId('RA2TS_L.BIK')).not.toBe(mixIdIeee('RA2TS_L.BIK'));
expect(mixId('RA2TS_L.BIK')).toBe(0x33665128);
```

> 更正：本文早期版本曾说「MO 打包时用了不同的内部名，所以 `ECM.shp` 对不上 ID」—— **错**。真实原因是我当时漏了 4 字节补位；加上补位后 `ECM.SHP → 0x38088409` 精确命中 expandmo90.mix[45]，且条目内容与散装 `ECM.shp` 字节相同、SHP 头 42×20×1。
> `xv-24tur.hva` 那一组（4 个 88 字节条目同内容不同 ID）仍是**真的同名多份**（不同 HVA 内容恰好等长），不能用来做向量。

---

## 3. 其它已确认的 MIX 事实

| 事实 | 证据 |
|---|---|
| ID 只与**文件名**有关，与目录/路径无关（游戏内 MIX 都是扁平的） | 索引里只有 4 字节 ID，没有名字表 |
| **MIX 里不存文件名** —— 名字是外部已知的（引擎硬编码 / 工具字典） | 索引结构只有 id/offset/size；`gamemd.exe` 里带大量 `.SHP/.PAL/.INI` 字面量 |
| 索引**不排序**（实测 `expandmo41` 的 id 递增、但 `expandmo99` 明显乱序） | 见各文件的 id dump |
| 子 MIX（MIX 里套 MIX）很常见 | `ra2.mix` 的条目就是 `CONQUER.MIX` 等；`expandmo*.mix` 内容含 `*.shp/*.pal/*.vxl/*.ini/*.map` |
| 大小写：**必须转大写再哈希** | 65 vs 36 的命中比，且命中条目全部是大写形式 |
| **必须做 4 字节补位** | `len%4 != 0` 的 348 个真实文件名：补位版 113 命中、纯 IEEE 2 命中；3 个决定性反例全部只有补位版能复现 |

---

## 4. TS 实现骨架

```ts
export interface MixEntry { id: number; offset: number; size: number; }

export interface MixFile {
  flags: number;
  simpleHeader: boolean;
  encrypted: boolean;
  hasChecksum: boolean;
  entries: MixEntry[];
  bodyOffset: number;      // = headerLen + 12*c_files
  data: Uint8Array;        // 整个文件
}

export function parseMix(data: Uint8Array): MixFile {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const dword0 = dv.getUint32(0, true);
  const simpleHeader = (dword0 & 0xFFFF) !== 0;
  let flags: number, count: number, indexOff: number, bodySize: number;
  if (simpleHeader) {
    // ⚠️ simple header: u16 count @0, u32 bodySize @2, index @6
    flags = 0;
    count = dv.getUint16(0, true);
    bodySize = dv.getUint32(2, true);
    indexOff = 6;
  } else {
    flags = dword0;
    count = dv.getUint16(4, true);
    bodySize = dv.getInt32(6, true);   // 不一定可靠，仅作参考
    indexOff = 10;
  }
  const encrypted = (flags & 0x00020000) !== 0;
  const hasChecksum = (flags & 0x00010000) !== 0;
  if (encrypted) {
    // 见 §1.4：key_source[80] @4，加密区 @84，dataStart = 84 + ceil((12n+6)/8)*8
    throw new Error('encrypted MIX: see §1.4 for the Blowfish key derivation');
  }

  const bodyOffset = indexOff + count * 12;
  const entries: MixEntry[] = [];
  for (let i = 0; i < count; i++) {
    const o = indexOff + i * 12;
    entries.push({
      id:     dv.getUint32(o + 0, true),
      offset: dv.getInt32 (o + 4, true),
      size:   dv.getInt32 (o + 8, true),
    });
  }
  return { flags, simpleHeader, encrypted, hasChecksum, entries, bodyOffset, data };
}

/** 取某个条目的字节。offset 是相对 body 起点 */
export function readEntry(mix: MixFile, e: MixEntry): Uint8Array | null {
  if (e.offset < 0 || e.size <= 0) return null;         // 空条目
  const start = mix.bodyOffset + e.offset;
  if (start + e.size > mix.data.length) return null;     // 越界保护
  return mix.data.subarray(start, start + e.size);
}

/** 按文件名查条目 */
export function findByName(mix: MixFile, name: string): MixEntry | undefined {
  const id = mixId(name);
  return mix.entries.find(e => e.id === id);
}
```

### 4.1 写 MIX（打包）

```
1. 每个文件算 id = mixId(name)，按 id 升序排列（推荐，便于二分查找）
2. header: flags = 0（或 0x00010000 若要做 checksum），c_files = u16，size = body 总长
3. index: 每条 { id, offset, size }，offset 累加、从 0 开始（body 相对）
4. body: 依次拼接文件内容（不必对齐）
```

> 注意 `c_files` 是 **u16**，所以单个 MIX 最多 65535 条。真实 `ra2.mix` 有 53882 条，接近上限。

---

## 5. 与 `docs/FORMATS.md` §5 的差异（请 Lead 更新）

`docs/FORMATS.md` 第 5 节目前写的是：

```
header:  i32 flags;  i16 c_files;  i32 size
```

**建议修正为**（并补上本条）：

1. `header` 是 **10 字节且非对齐**（`flags u32` + `c_files u16` + `size i32`，`c_files` 在 offset 4、`size` 在 offset 6）。用 packed record 读没问题，但按「u32+u32」读会错。
2. **`offset` 是相对 body 起点**，不是相对文件头 —— 这条最容易踩坑（`docs/FORMATS.md` 里没写）。
3. `size` 字段**不可靠**，别用它做校验。
4. checksum MIX 的 20 字节在**文件末尾**。
5. **ID 算法已确认**：`crc32_ieee(uppercase(name))`（zlib 兼容），见 §0.1，可直接实现。

---

## 6. 证据索引

| 结论 | 证据 |
|---|---|
| header 10 字节 / c_files 为 u16 | `expandmo41.mix` 字节 0..9 = `00 00 00 00 1A 00 25 D5 18 00`；`1A 00`=26 条，`25 D5 18 00`=1,627,429；`10+26*12+1627429 = 1627751` = 文件长 |
| offset 相对 body | `multimo.mix`：id 0x366E051F, offset 0, size 75，body@22 → 22+75=97 = 文件长 |
| checksum 20B 在末尾 | `langmd.mix`：10+120+84,883,360+20 = 84,883,510 = 文件长 |
| 加密布局 | `reference/shpbuilder-src/Mix_File.pas:5-11, 48-78`（常量 + 解密流程） |
| ID = IEEE CRC32(大写) | 539 个 `gamemd.exe` 文件名 × 3,184,389 个真实 ID：大写变体 65 命中，其它变体 ≤36 |
| **ID 需 4 字节补位** | 348 个 `len%4 != 0` 文件名：补位 113 命中 / 纯 IEEE 2 命中；`RA2TS_L.BIK`、`twinbladeicon.pcx` 反例逐位复现（本机独立复算 + `format-mix` 交叉确认） |
| `twinbladeicon.pcx` 命中条目是 PCX | expandmo41.mix[0] 首字节 `0x0A` = PCX 魔数，4,130 B |
| 语义自证 | `UIMD.INI` 条目内容 = `; Mental Omega 3.3.6 UI CONTROL FILE`；`.PAL` 条目恒 768 B |
| XCC Mixer 内含 CRC 表 | `XCC Mixer.exe` VA `0x006433a8`（MSB 0x04C11DB7 表）、VA `0x0062f850`（LSB 0xEDB88320 表） |
| 游戏内含 CRC 表 | `gamemd.exe` VA `0x0081f7b4`（LSB / 反射表） |
| simple header = u16@0 + u32@2 + index@6 | `expandmo10.mix`：16 条，`6+192+76,862,464 = 76,862,662` = 文件长；`expandmo11.mix`：10 条，`6+120+46,858,976 = 46,859,102` = 文件长 |
| 补位版命中 `ECM.SHP` | expandmo90.mix[45]，249 B，SHP 头 `00 00 2a 00 14 00 01 00`（42×20×1） |
| 补位版命中 `KEYBOARDMD.INI` | langmd.mix[0]，1,869 B，内容 `[Hotkey]\r\nCenterView=12…` |
| expandmo41 的 `0x366E051F` 是有效条目 | `offset=1,626,928 size=413`，内容 `XCC by Olaf van der Spek…` |
| expandmo99 有 2 条 `-1/-1` 占位 | entry[13] `0xEC15E331`、entry[21] `0x366E051F` |
| 加密 MIX 布局 & 回归 key | `format-mix` 实测（3 个加密 MIX 的 21/25/6 条目全部解出并命名）；本文未独立复现解密，仅收录公式与 key 供对拍 |

---

## 7. 修订记录

| 版本 | 变更 |
|---|---|
| v1 | 初版：`ID = IEEE CRC32(uppercase(name))`；simple header 误写成 `u32 c_files @0`；加密 MIX 标为待验证；误判 expandmo41 的 `0x366E051F` 为占位 |
| **v2** | ① 补上 **Westwood 4 字节补位**（决定性：`len%4!=0` 的 348 个名字，补位 113 命中 vs 纯 IEEE 2 命中）② 修正 **simple header 布局**（u16@0 + u32@2 + index@6，两个文件精确验证）③ 加密 MIX 转为已验证并收录 key/公式 ④ 修正 expandmo41 占位判断（它是有效 413 B 条目）⑤ 更正「MO 用了不同内部名」的错误结论（真实原因是漏了补位） |

> v2 的 ①②④ 由 `format-mix` 提出、本文用本机真实 MIX 独立复核后并入（复核脚本：`%TEMP%\re-work\verify4.py`、`crcpad.py`）。
