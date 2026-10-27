'use strict';
/**
 * 科幻坦克 VXL 体素模型 —— 程序化生成脚本（v2：蒙古包穹顶造型）
 * ============================================================================
 * 产出：
 *   out/demo/scifi-tank.vxl                体素模型（可被 parseVxlFile 解析）
 *   out/demo/scifi-tank.hva                配套 HVA（1 帧单位矩阵，section 名与 VXL 一致）
 *   out/demo/dir0-S.png … dir7-SE.png      8 方向渲染图（4 倍放大）
 *   out/demo/scifi-tank-preview.png        direction=0 主预览（等同 dir0-S.png）
 *   out/demo/scifi-tank-preview-3q.png     direction=1 的 3/4 视角补充图
 *
 * 造型结构（v2，按用户反馈重做）：
 *   八个大轮（一边 4 个，直径 16）→ 矩形底盘（倾斜侧甲 + 侧裙板 + 尾部散热格栅）
 *   → 蒙古包式圆形穹顶车体 → 前部驾驶舱（红色发光条）
 *   → 穹顶顶部的粗连接杆（带两道法兰盘）→ 圆形头部（发光球 + 机械环 + 腰部红光带）
 *   → 从头部斜向上 26.5° 伸出的炮管（带炮口制退器）
 *
 * 坐标语义（来自 src/mcp/voxel-render.ts 的投影实现）：
 *   X = 车长方向，x 小的那头是车尾，x 大的那头是车头
 *   Y = 车宽方向，y 居中对称
 *   Z = 高度方向，z=0 是地面
 *   网格下标 = (z * ySize + y) * xSize + x
 *   渲染时 x/y 会先减去 (xSize/2, ySize/2) 再居中，z 不做偏移。
 *
 * 法线字节依据：src/engine/render.ts 里的 RA2_NORMALS（来自 normals.pas，
 * 共 245 条，索引即 VXL normal 字节，有效 0..244）。下面六个常量是用「法线向量
 * 与目标轴向点积最大」从那张表里算出来的最近值，dot 均 > 0.99：
 *   +X → 106   [0.995, 0.098, -0.004]
 *   -X →   7   [-0.999, -0.011, 0.045]
 *   +Y → 153   [0.081, 0.997, 0.010]
 *   -Y → 147   [0.081, -0.996, 0.036]
 *   +Z → 232   [0.041, 0.024, 0.999]
 *   -Z →  16   [-0.005, -0.114, -0.993]
 * 注意：任务描述里提到的「12 ≈ 朝上」并不成立 —— 表里索引 12 的向量是
 * [0.147, -0.816, -0.559]，实际朝下偏斜；朝上的正确索引是 232。
 */

const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist', 'src');
const OUT_DIR = path.join(ROOT, 'out', 'demo');
const VXL_PATH = path.join(OUT_DIR, 'scifi-tank.vxl');
const HVA_PATH = path.join(OUT_DIR, 'scifi-tank.hva');
const PREVIEW_PATH = path.join(OUT_DIR, 'scifi-tank-preview.png');
const PREVIEW_3Q_PATH = path.join(OUT_DIR, 'scifi-tank-preview-3q.png');
const PALETTE_PATH = path.join(ROOT, 'test', 'fixtures', 'unittem.pal');
const PORT = Number(process.env.VXL_DEMO_PORT || 7799);
const BASE_URL = `http://127.0.0.1:${PORT}`;

/** 8 方向文件名后缀，顺序与 /api/vxl/render-8 返回一致 */
const DIRECTION_NAMES = ['S', 'SW', 'W', 'NW', 'N', 'NE', 'E', 'SE'];

const {
  createEmptyVxlSection,
  saveVxlFile,
  parseVxlFile,
  voxelCount,
} = require(path.join(DIST, 'formats', 'vxl.js'));
const { parseHvaFile } = require(path.join(DIST, 'formats', 'hva.js'));
const { parsePalFile, expand6to8 } = require(path.join(DIST, 'formats', 'pal.js'));
const { decodePng } = require(path.join(DIST, 'mcp', 'png.js'));

// ---------------------------------------------------------------------------
// 模型尺寸（硬约束 ≤ 96 × 56 × 72）
// ---------------------------------------------------------------------------
const X_SIZE = 88; // 车长：四轮 + 尾部散热区 + 前部驾驶舱
const Y_SIZE = 56; // 车宽：左右各两个大轮 + 中间圆顶车体
const Z_SIZE = 72; // 高度：底盘 + 穹顶 + 连接杆 + 圆形头部 + 上抬炮管
const CX = 44; // 车长中心（x 0..87 → 43.5，取 44 与底盘范围对齐）
const CY = 27.5; // 车宽中心（y 0..55）

// ---------------------------------------------------------------------------
// 关键造型参数（集中放这里，方便后续微调）
// ---------------------------------------------------------------------------
// 八轮布局：一边 4 个轴，左右共 8 轮
const WHEEL_X = [12, 34, 56, 78]; // 四轴心，间距 22
const WHEEL_R = 8; // 轮半径（直径 16，轴间留 6 格间隙）
const WHEEL_CZ = 10; // 轮心高度：轮子 z 0..20
const WHEEL_W = 8; // 轮宽（y 方向层数）

const DOME_Z0 = 26; // 穹顶起始层（扣在底盘顶面）
const DOME_Z1 = 44; // 穹顶收口层
const DOME_RX = 28; // 穹顶 X 向半径
const DOME_RY = 24; // 穹顶 Y 向半径

const NECK_Z0 = 42; // 连接杆起始（插进穹顶尖）
const NECK_Z1 = 56; // 连接杆顶端
const NECK_R = 5; // 连接杆半径（直径 10）
const NECK_TILT = 6; // 杆顶端相对底端前移的格数（略微前倾）

const HEAD_CX = 54; // 圆形头部球心 X
const HEAD_CY = 28; // 圆形头部球心 Y
const HEAD_CZ = 63; // 圆形头部球心 Z（上移 1 格，让连接杆露出更完整的长度）
const HEAD_R = 8.8; // 头部球半径（直径约 17.6）

const CANNON_X0 = 54; // 炮管轴起点 X（球心下方，穿过球体斜向伸出）
const CANNON_Z0 = 54; // 炮管轴起点 Z
const CANNON_LEN = 30; // 炮管总长（沿倾斜轴，要求 24~32）
const CANNON_R = 3; // 炮管半径（直径 6）

// ---------------------------------------------------------------------------
// 调色板索引（数值由 unittem.pal 实际色值搜索得出，8 位 RGB 见注释）
// 注意：索引 0 在渲染时是透明色，任何部件都不能用 0。
// 索引 16..31 是队伍色重映射区（真实样本 xv-24.vxl 的 startPaletteRemap=16、
// endPaletteRemap=31；art.ini 里 Remapable=yes 会让这一段彻底变成队伍色），
// 所以红色发光条避开这一段，改用索引 200。
// ---------------------------------------------------------------------------
const C = {
  black: 59, //    (28,28,28)   缝隙 / 轮胎 / 栅格暗条
  armour: 53, //   (76,76,76)   主装甲深灰
  armourLit: 49, //(112,112,112) 受光装甲板
  steel: 45, //    (144,144,144) 高光件 / 轮毂 / 栅格亮条
  team: 20, //     阵营色（16-31 是队伍色重映射区，游戏里会替换成玩家颜色）
  red: 200, //     (252,0,0)    红色发光条 / 头部腰部发光带（>31，固定红色不随阵营变）
  glowHi: 182, //  (252,192,88) 核心最亮
  glowMid: 185, // (228,148,48) 核心中亮
  glowLow: 186, // (212,120,16) 核心外圈
  glowDeep: 187, //(196,96,0)   核心内层
};

// ---------------------------------------------------------------------------
// 法线常量（见文件头说明）
// ---------------------------------------------------------------------------
const N = {
  POS_X: 106, // 朝车头
  NEG_X: 7, //   朝车尾
  POS_Y: 153, // 朝右
  NEG_Y: 147, // 朝左
  UP: 232, //    朝上
  DOWN: 16, //   朝下
};

// ---------------------------------------------------------------------------
// 三维体素网格：负责写入 used / colours，法线最后统一计算
// ---------------------------------------------------------------------------
class VoxelGrid {
  constructor(xSize, ySize, zSize) {
    this.xSize = xSize;
    this.ySize = ySize;
    this.zSize = zSize;
    const total = xSize * ySize * zSize;
    this.used = new Uint8Array(total);
    this.colours = new Uint8Array(total);
    this.normals = new Uint8Array(total);
  }

  index(x, y, z) {
    return (z * this.ySize + y) * this.xSize + x;
  }

  inside(x, y, z) {
    return x >= 0 && y >= 0 && z >= 0 && x < this.xSize && y < this.ySize && z < this.zSize;
  }

  has(x, y, z) {
    return this.inside(x, y, z) && this.used[this.index(x, y, z)] !== 0;
  }

  /** 写一个体素；colour 可以是数字，也可以是 (x,y,z,dist)=>数字；越界自动忽略 */
  set(x, y, z, colour) {
    x = Math.round(x);
    y = Math.round(y);
    z = Math.round(z);
    if (!this.inside(x, y, z)) return;
    const o = this.index(x, y, z);
    this.used[o] = 1;
    this.colours[o] = (typeof colour === 'function' ? colour(x, y, z, 0) : colour) & 0xff;
  }

  /** 闭区间长方体 */
  box(x0, x1, y0, y1, z0, z1, colour) {
    for (let z = Math.round(z0); z <= Math.round(z1); z++) {
      for (let y = Math.round(y0); y <= Math.round(y1); y++) {
        for (let x = Math.round(x0); x <= Math.round(x1); x++) {
          this.set(x, y, z, colour);
        }
      }
    }
  }

  /** 沿 Y 轴的圆柱（车轮等）：圆心 (cx,cz)，半径 radius，y 区间 [y0,y1] */
  cylinderY(cx, cz, radius, y0, y1, colour) {
    const r = Math.ceil(radius) + 1;
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        const dist = Math.hypot(dx, dz);
        if (dist > radius + 0.35) continue;
        for (let y = Math.round(y0); y <= Math.round(y1); y++) {
          this.set(cx + dx, y, cz + dz, (x, yy, zz) =>
            typeof colour === 'function' ? colour(x, yy, zz, dist, dx, dz) : colour
          );
        }
      }
    }
  }

  /** 实心球；回调可拿到到球心的距离 dist */
  sphere(cx, cy, cz, radius, colour) {
    const r = Math.ceil(radius) + 1;
    for (let dz = -r; dz <= r; dz++) {
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          const dist = Math.hypot(dx, dy, dz);
          if (dist > radius + 0.3) continue;
          this.set(cx + dx, cy + dy, cz + dz, (x, y, z) =>
            typeof colour === 'function' ? colour(x, y, z, dist) : colour
          );
        }
      }
    }
  }

  /** 水平圆环（头部机械环）：半径 rIn..rOut，高度 z0..z1 */
  horizontalRing(cx, cy, rIn, rOut, z0, z1, colour) {
    const r = Math.ceil(rOut) + 1;
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        const dist = Math.hypot(dx, dz);
        if (dist < rIn || dist > rOut) continue;
        for (let z = Math.round(z0); z <= Math.round(z1); z++) {
          this.set(cx + dx, cy + dz, z, typeof colour === 'function' ? colour(cx + dx, cy + dz, z, dist) : colour);
        }
      }
    }
  }

  /** 只在已有体素上补色（用于顶面 / 棱线提亮），不新增体素 */
  repaintIfUsed(x, y, z, colour) {
    if (!this.has(x, y, z)) return;
    this.colours[this.index(x, y, z)] = colour & 0xff;
  }

  /**
   * 统一分配法线：按「该体素哪个面暴露在空气里」选最合适的法线方向。
   * 优先级：顶面 > 车头面 > 车尾面 > 右侧面 > 左侧面 > 底面（顶面朝光，视觉最自然）。
   */
  assignNormals() {
    const { xSize, ySize, zSize, used, normals } = this;
    for (let z = 0; z < zSize; z++) {
      for (let y = 0; y < ySize; y++) {
        for (let x = 0; x < xSize; x++) {
          const o = this.index(x, y, z);
          if (!used[o]) continue;
          let n = N.UP;
          if (!this.has(x, y, z + 1)) n = N.UP;
          else if (!this.has(x + 1, y, z)) n = N.POS_X;
          else if (!this.has(x - 1, y, z)) n = N.NEG_X;
          else if (!this.has(x, y + 1, z)) n = N.POS_Y;
          else if (!this.has(x, y - 1, z)) n = N.NEG_Y;
          else if (!this.has(x, y, z - 1)) n = N.DOWN;
          normals[o] = n;
        }
      }
    }
  }

  /** 统计非空体素的包围盒（闭区间），空模型返回 null */
  bounds() {
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let z = 0; z < this.zSize; z++) {
      for (let y = 0; y < this.ySize; y++) {
        for (let x = 0; x < this.xSize; x++) {
          if (!this.used[this.index(x, y, z)]) continue;
          if (x < min[0]) min[0] = x;
          if (y < min[1]) min[1] = y;
          if (z < min[2]) min[2] = z;
          if (x > max[0]) max[0] = x;
          if (y > max[1]) max[1] = y;
          if (z > max[2]) max[2] = z;
        }
      }
    }
    return Number.isFinite(min[0]) ? { min, max } : null;
  }

  /**
   * 挖空内部，只保留最外层 thickness 层。
   * VXL 渲染是「体素遍历 + 深度缓冲」，内部体素永远看不到，
   * 挖空可以在不改变外观的前提下把体素数压进要求区间。
   */
  hollowOut(thickness) {
    const { xSize, ySize, zSize, used } = this;
    const at = (x, y, z) =>
      x >= 0 && y >= 0 && z >= 0 && x < xSize && y < ySize && z < zSize && used[this.index(x, y, z)] !== 0;
    // 第 0 层：本身有面暴露在空气里的体素（即"表面"）
    const keep = new Uint8Array(used.length);
    for (let z = 0; z < zSize; z++) {
      for (let y = 0; y < ySize; y++) {
        for (let x = 0; x < xSize; x++) {
          const o = this.index(x, y, z);
          if (!used[o]) continue;
          if (
            !at(x + 1, y, z) ||
            !at(x - 1, y, z) ||
            !at(x, y + 1, z) ||
            !at(x, y - 1, z) ||
            !at(x, y, z + 1) ||
            !at(x, y, z - 1)
          ) {
            keep[o] = 1;
          }
        }
      }
    }
    // 向内逐层扩散，得到厚度 thickness 的壳
    for (let t = 1; t < thickness; t++) {
      const add = new Uint8Array(used.length);
      for (let z = 0; z < zSize; z++) {
        for (let y = 0; y < ySize; y++) {
          for (let x = 0; x < xSize; x++) {
            const o = this.index(x, y, z);
            if (!used[o] || keep[o]) continue;
            const near =
              keep[this.index(Math.min(xSize - 1, x + 1), y, z)] ||
              keep[this.index(Math.max(0, x - 1), y, z)] ||
              keep[this.index(x, Math.min(ySize - 1, y + 1), z)] ||
              keep[this.index(x, Math.max(0, y - 1), z)] ||
              keep[this.index(x, y, Math.min(zSize - 1, z + 1))] ||
              keep[this.index(x, y, Math.max(0, z - 1))];
            if (near) add[o] = 1;
          }
        }
      }
      for (let i = 0; i < add.length; i++) if (add[i]) keep[i] = 1;
    }
    // 应用：删除不在壳层里的体素
    let removed = 0;
    for (let i = 0; i < used.length; i++) {
      if (used[i] && !keep[i]) {
        used[i] = 0;
        this.colours[i] = 0;
        removed++;
      }
    }
    return removed;
  }
}

// ---------------------------------------------------------------------------
// 分部建模
// ---------------------------------------------------------------------------

/** 四个大轮：左右各 2 个，沿 Y 轴的圆柱，直径 20、宽 8；外侧面带轮毂与 5 根辐条 */
function buildWheels(g) {
  const sides = [
    { y0: 0, y1: WHEEL_W - 1, outerY: 0 }, // 左侧（y 小的一侧）
    { y0: Y_SIZE - WHEEL_W, y1: Y_SIZE - 1, outerY: Y_SIZE - 1 }, // 右侧
  ];

  for (const cx of WHEEL_X) {
    for (const side of sides) {
      g.cylinderY(cx, WHEEL_CZ, WHEEL_R, side.y0, side.y1, (x, y, z, dist, dx, dz) => {
        const onOuterFace = y === side.outerY;
        if (!onOuterFace) return C.black; // 轮胎内侧
        // 外侧面：胎面 → 轮辋 → 辐条 → 轮毂
        if (dist > 8.6) return C.black; // 胎面
        if (dist > 6.2) return C.armour; // 轮辋外圈
        if (dist > 3.2) {
          const angle = Math.atan2(dz, dx);
          const turns = ((angle + Math.PI) / (Math.PI * 2)) * 5;
          const spoke = Math.abs(turns - Math.round(turns));
          return spoke < 0.09 || dist < 1.8 ? C.steel : C.armourLit;
        }
        return C.steel; // 轮毂中心
      });
    }
  }
}

/** 矩形底盘：分层收窄做出倾斜侧甲，侧面装甲按 x 分段交替明暗 */
function buildChassis(g) {
  // 每层给出 y 与 x 的范围：底部收窄、中部最宽、顶部再收，形成倾斜侧甲
  const layers = [
    { z0: 18, z1: 19, y0: 5, y1: 50, x0: 9, x1: 83 },
    { z0: 20, z1: 23, y0: 3, y1: 52, x0: 7, x1: 85 },
    { z0: 24, z1: 25, y0: 5, y1: 50, x0: 9, x1: 83 },
  ];

  for (const layer of layers) {
    for (let z = layer.z0; z <= layer.z1; z++) {
      const isTop = z === layer.z1;
      for (let x = layer.x0; x <= layer.x1; x++) {
        // 每 11 格一段装甲板，交替深灰 / 亮灰
        const seg = Math.floor((x - layer.x0) / 11) % 2 === 0;
        for (let y = layer.y0; y <= layer.y1; y++) {
          const onSide = y === layer.y0 || y === layer.y1 || x === layer.x0 || x === layer.x1;
          let colour;
          if (isTop) colour = seg ? C.armourLit : C.armour; // 顶部平台
          else if (onSide) colour = seg ? C.team : C.armourLit; // 侧甲：隔段阵营色（所属色）
          else colour = C.armour;
          g.set(x, y, z, colour);
        }
      }
    }
  }

  // 车体两侧下方的散热鳍片：几道突出的横向筋，强化硬边几何感
  for (let x = 12; x <= 80; x += 10) {
    for (let z = 19; z <= 21; z++) {
      g.set(x, 2, z, C.steel);
      g.set(x, 53, z, C.steel);
    }
  }
}

/** 侧裙板：底盘外沿再外扩一圈的倾斜装甲板（压在轮子上沿之上） */
function buildSkirt(g) {
  const skirt = [
    { z0: 21, z1: 22, leftY: 2, rightY: 53 },
    { z0: 23, z1: 25, leftY: 4, rightY: 51 },
  ];
  for (const s of skirt) {
    for (let z = s.z0; z <= s.z1; z++) {
      for (let x = 12; x <= 80; x++) {
        const seg = Math.floor((x - 12) / 9) % 2 === 0;
        // 隔段用阵营色：游戏里会随玩家颜色变化，形成所属色装饰带
        const colour = seg ? C.team : C.armourLit;
        g.set(x, s.leftY, z, colour);
        g.set(x, s.rightY, z, colour);
      }
    }
  }
  // 裙板上的红色小灯，呼应头部发光主题
  for (const x of [20, 50]) {
    for (let z = 22; z <= 23; z++) {
      g.set(x, 2, z, C.red);
      g.set(x, 53, z, C.red);
    }
  }
}

/** 尾部散热栅格：车尾端面用深浅交替的横条表示散热片 */
function buildRadiator(g) {
  for (let z = 19; z <= 25; z++) {
    for (let y = 10; y <= 45; y++) {
      const colour = z % 2 === 0 ? C.steel : C.black;
      for (let x = 7; x <= 11; x++) {
        g.set(x, y, z, colour);
      }
    }
  }
  // 格栅上下边框
  for (let y = 10; y <= 45; y++) {
    for (let x = 7; x <= 11; x++) {
      g.set(x, y, 18, C.armourLit);
      g.set(x, y, 26, C.armourLit);
    }
  }
  // 尾部两端的排气口，内部露出橙色余温
  for (const y0 of [11, 42]) {
    g.box(7, 9, y0, y0 + 2, 20, 24, C.black);
    g.box(8, 9, y0 + 1, y0 + 1, 21, 23, C.glowLow);
  }
}

/**
 * 蒙古包式穹顶车体：每一层是一个椭圆截面，半径按半球收缩
 *   f(t) = sqrt(1 - t²)，t = (z - DOME_Z0) / (DOME_Z1 - DOME_Z0)
 * 表面用「亮灰主面 + 4 条深色经线 + 每 5 层一道纬线」做出蒙古包的骨架纹理。
 */
function buildDome(g) {
  for (let z = DOME_Z0; z <= DOME_Z1; z++) {
    const t = (z - DOME_Z0) / (DOME_Z1 - DOME_Z0);
    // 最外层保底 0.2，让穹顶顶端留出足够面积接住连接杆
    const f = Math.max(0.2, Math.sqrt(Math.max(0, 1 - t * t)));
    const rx = DOME_RX * f;
    const ry = DOME_RY * f;
    const x0 = Math.floor(CX - rx - 0.5);
    const x1 = Math.ceil(CX + rx);
    const y0 = Math.floor(CY - ry - 0.5);
    const y1 = Math.ceil(CY + ry);
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const dx = (x + 0.5 - CX) / rx;
        const dy = (y + 0.5 - CY) / ry;
        if (dx * dx + dy * dy > 1) continue;
        // 4 条经线：把圆周按 π/2 分成 4 份，靠近分界线的位置用深色，形成骨架
        const ang = Math.atan2(dy, dx);
        const k = Math.round((ang + Math.PI) / (Math.PI / 2));
        const off = Math.abs(ang + Math.PI - k * (Math.PI / 2));
        let colour = off < 0.13 ? C.armour : C.armourLit;
        if ((z - DOME_Z0) % 5 === 0) colour = C.steel; // 纬线
        g.set(x, y, z, colour);
      }
    }
  }

  // 穹顶底沿的一圈外扩压边，强调"穹顶扣在底盘上"
  const rimR = 1.03;
  for (let x = Math.floor(CX - DOME_RX * rimR); x <= Math.ceil(CX + DOME_RX * rimR); x++) {
    for (let y = Math.floor(CY - DOME_RY * rimR); y <= Math.ceil(CY + DOME_RY * rimR); y++) {
      const dx = (x + 0.5 - CX) / (DOME_RX * rimR);
      const dy = (y + 0.5 - CY) / (DOME_RY * rimR);
      const d2 = dx * dx + dy * dy;
      if (d2 > 1 || d2 < 0.86) continue;
      g.set(x, y, DOME_Z0, C.armour);
      g.set(x, y, DOME_Z0 - 1, C.armourLit);
    }
  }
}

/** 前部驾驶舱：梯形座舱（嵌在穹顶前下方）+ 顶部红色发光条 + 分格前窗 */
function buildCockpit(g) {
  // 舱体分三段收窄，形成梯形
  const levels = [
    { z0: 20, z1: 24, halfWidth: 11 },
    { z0: 25, z1: 28, halfWidth: 9 },
    { z0: 29, z1: 32, halfWidth: 7 },
  ];
  for (const level of levels) {
    for (let z = level.z0; z <= level.z1; z++) {
      for (let x = 72; x <= 86; x++) {
        for (let y = 28 - level.halfWidth; y <= 27 + level.halfWidth; y++) {
          const onSide = y === 28 - level.halfWidth || y === 27 + level.halfWidth;
          const isTop = z === 32;
          let colour = C.armour;
          if (isTop) colour = C.armourLit;
          else if (onSide) colour = C.armourLit;
          g.set(x, y, z, colour);
        }
      }
    }
  }

  // 驾驶舱顶部红色发光条（正面视角里最醒目的特征）
  for (let x = 75; x <= 85; x++) {
    for (let y = 23; y <= 32; y++) {
      g.set(x, y, 32, C.red);
    }
  }
  for (let x = 74; x <= 86; x++) {
    g.set(x, 22, 32, C.black);
    g.set(x, 33, 32, C.black);
  }

  // 前挡风：分左右两扇的深色观察窗，中间留一道窗框
  for (let z = 23; z <= 29; z++) {
    for (let y = 20; y <= 35; y++) {
      const isWindow = (z === 25 || z === 26) && y !== 27 && y !== 28;
      g.set(86, y, z, isWindow ? C.black : C.armourLit);
      g.set(85, y, z, isWindow ? C.black : C.armour);
    }
  }
  // 前窗中间的红色指示灯
  for (let y = 26; y <= 29; y++) {
    g.set(86, y, 26, C.red);
  }

  // 驾驶舱两侧的橙色探照灯
  for (const y of [19, 36]) {
    for (let x = 82; x <= 84; x++) {
      g.set(x, y, 27, C.glowHi);
      g.set(x, y, 28, C.glowMid);
    }
  }
}

/** 连接杆：从穹顶顶部向上（略前倾）的粗圆柱 + 两道法兰盘 + 根部加强锥 */
function buildNeck(g) {
  for (let z = NECK_Z0; z <= NECK_Z1; z++) {
    const t = (z - NECK_Z0) / (NECK_Z1 - NECK_Z0);
    const cx = Math.round(CX + t * NECK_TILT); // 略微前倾
    const cy = HEAD_CY;
    const lim = Math.ceil(NECK_R);
    for (let dy = -lim; dy <= lim; dy++) {
      for (let dx = -lim; dx <= lim; dx++) {
        const d = Math.hypot(dx, dy);
        if (d > NECK_R + 0.3) continue;
        g.set(cx + dx, cy + dy, z, d > NECK_R - 1.2 ? C.steel : C.armourLit);
      }
    }
  }

  // 两道法兰盘（加强环），让连接杆有机械感
  for (const fz of [47, 53]) {
    const t = (fz - NECK_Z0) / (NECK_Z1 - NECK_Z0);
    const cx = Math.round(CX + t * NECK_TILT);
    for (let dy = -7; dy <= 7; dy++) {
      for (let dx = -7; dx <= 7; dx++) {
        const d = Math.hypot(dx, dy);
        if (d < 4.6 || d > 6.8) continue;
        g.set(cx + dx, HEAD_CY + dy, fz, d > 6.0 ? C.steel : C.armour);
        g.set(cx + dx, HEAD_CY + dy, fz + 1, d > 6.0 ? C.armourLit : C.armour);
      }
    }
  }

  // 杆根部的加强锥，接住穹顶尖
  for (let z = NECK_Z0 - 2; z <= NECK_Z0; z++) {
    const r = 7 - (z - (NECK_Z0 - 2)) * 1.2;
    const lim = Math.ceil(r);
    for (let dy = -lim; dy <= lim; dy++) {
      for (let dx = -lim; dx <= lim; dx++) {
        if (Math.hypot(dx, dy) > r) continue;
        g.set(CX + dx, HEAD_CY + dy, z, C.armour);
      }
    }
  }
}

/** 圆形头部：发光球核心 + 腰部红色发光带 + 一圈机械环 */
function buildHead(g) {
  // 水平机械环（套在球赤道下方）
  g.horizontalRing(HEAD_CX, HEAD_CY, 9.4, 11.5, HEAD_CZ - 2, HEAD_CZ - 1, (x, y, z, dist) =>
    dist > 10.6 ? C.steel : C.armour
  );
  // 环与球之间的四根短撑
  for (const [dx, dy] of [
    [10, 0],
    [-10, 0],
    [0, 10],
    [0, -10],
  ]) {
    for (let z = HEAD_CZ - 4; z <= HEAD_CZ - 1; z++) {
      g.set(HEAD_CX + dx, HEAD_CY + dy, z, C.steel);
    }
  }

  // 发光球：外层按高度分色，腰部一圈红光；内层压暗（会被完全遮挡）
  g.sphere(HEAD_CX, HEAD_CY, HEAD_CZ, HEAD_R, (x, y, z, dist) => {
    if (dist < HEAD_R - 2.6) return C.glowDeep; // 内层
    if (Math.abs(z - HEAD_CZ) <= 1) return C.red; // 腰部红色发光带
    if (z >= HEAD_CZ + 4) return C.glowHi; // 上部最亮
    if (z >= HEAD_CZ) return C.glowMid; // 赤道偏上
    return C.glowLow; // 下半球偏暗
  });
}

/**
 * 倾斜炮管：从头部球体内部沿 (2,0,1)/√5（≈26.5° 仰角）斜向上伸出。
 * 用「点到中心轴的垂直距离」直接构造圆柱，比球串更干净；
 * 末端 5 格半径加粗成炮口制退器，最前端挖出暗色管口。
 */
function buildCannon(g) {
  const A = { x: CANNON_X0, y: HEAD_CY, z: CANNON_Z0 }; // 轴线起点（球体内部）
  const dirLen = Math.hypot(2, 0, 1); // √5
  const dir = { x: 2 / dirLen, z: 1 / dirLen };
  const L = CANNON_LEN;
  const R = CANNON_R;
  const BRAKE_LEN = 5; // 炮口制退器长度
  const BRAKE_R = 4.2; // 制退器半径
  const yc = HEAD_CY + 0.5; // 体素中心

  const xEnd = Math.ceil(A.x + L * dir.x + BRAKE_R + 1);
  const zEnd = Math.ceil(A.z + L * dir.z + BRAKE_R + 1);
  const maxR = Math.ceil(BRAKE_R);

  for (let x = A.x - 2; x <= xEnd; x++) {
    for (let y = HEAD_CY - maxR; y <= HEAD_CY + maxR; y++) {
      for (let z = A.z - 2; z <= zEnd; z++) {
        const px = x + 0.5 - A.x;
        const py = y + 0.5 - yc;
        const pz = z + 0.5 - A.z;
        const t = px * dir.x + pz * dir.z; // 沿轴的投影长度
        if (t < 0 || t > L) continue;
        // 到中心轴的垂直距离
        const perpX = px - t * dir.x;
        const perpZ = pz - t * dir.z;
        const dist = Math.hypot(perpX, py, perpZ);
        const isBrake = t > L - BRAKE_LEN;
        const r = isBrake ? BRAKE_R : R;
        if (dist > r) continue;
        let colour;
        if (t > L - 1.6 && dist < 1.7) colour = C.black; // 管口内壁
        else if (isBrake) colour = dist > r - 1.1 ? C.steel : C.armourLit; // 制退器
        else if (Math.floor(t / 6) !== Math.floor((t + 1) / 6)) colour = C.steel; // 每 6 格一道加强环
        else colour = C.armourLit;
        g.set(x, y, z, colour);
      }
    }
  }

  // 炮盾：套在球体前部的一个方形座，把炮管根部与球体过渡起来
  for (let x = HEAD_CX + 1; x <= HEAD_CX + 3; x++) {
    for (let y = HEAD_CY - 4; y <= HEAD_CY + 4; y++) {
      for (let z = CANNON_Z0 - 1; z <= CANNON_Z0 + 6; z++) {
        const onEdge = y === HEAD_CY - 4 || y === HEAD_CY + 4 || z === CANNON_Z0 - 1 || z === CANNON_Z0 + 6;
        if (!g.has(x, y, z)) g.set(x, y, z, onEdge ? C.armourLit : C.armour);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 组装模型
// ---------------------------------------------------------------------------
function buildTankGrid() {
  const g = new VoxelGrid(X_SIZE, Y_SIZE, Z_SIZE);
  // 顺序很重要：后画的会覆盖先画的颜色
  buildWheels(g);
  buildChassis(g);
  buildSkirt(g);
  buildRadiator(g);
  buildDome(g); // 穹顶扣在底盘之上
  buildCockpit(g); // 驾驶舱压在穹顶前下方
  buildNeck(g); // 连接杆插进穹顶尖
  buildHead(g); // 圆形头部
  buildCannon(g); // 斜向上的炮管
  g.assignNormals();
  return g;
}

/** 把网格包装成 VXL section，并按真实样本的写法补齐 tailer 字段 */
function makeSection(name, grid) {
  const section = createEmptyVxlSection(name, grid.xSize, grid.ySize, grid.zSize);
  section.grid.used = grid.used;
  section.grid.colours = grid.colours;
  section.grid.normals = grid.normals;

  const bounds = grid.bounds();
  const halfX = grid.xSize / 2;
  const halfY = grid.ySize / 2;
  // 与真实样本一致：bounds 以 (xSize/2, ySize/2, 0) 为原点的浮点坐标
  section.tailer.minBounds = bounds ? [bounds.min[0] - halfX, bounds.min[1] - halfY, bounds.min[2]] : [0, 0, 0];
  section.tailer.maxBounds = bounds
    ? [bounds.max[0] + 1 - halfX, bounds.max[1] + 1 - halfY, bounds.max[2] + 1]
    : [grid.xSize, grid.ySize, grid.zSize];
  section.tailer.det = 0.83333; // 与 xv-24.vxl 实测值一致（5/6）
  section.tailer.unknown = 4; // 与 xv-24.vxl 实测值一致
  return section;
}

function buildVxlFile() {
  const grid = buildTankGrid();
  const section = makeSection('Body', grid);
  return {
    sections: [section],
    // 与真实样本一致：16..31 是队伍色重映射区
    startPaletteRemap: 16,
    endPaletteRemap: 31,
    paletteData: new Uint8Array(768), // 真实文件的调色板区几乎永远全 0
    tailerVariant: 'compact', // 92 字节 tailer —— 实测原版 184 个 VXL 全是 compact，游戏只认这个
  };
}

// ---------------------------------------------------------------------------
// 本地服务：HVA 导出与渲染都走 src/server/index.ts 的 REST 接口
// ---------------------------------------------------------------------------
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 探测端口是否已有服务在监听 */
function probePort(port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/** 确保服务可用；返回自己启动的子进程（若不是自己启动的则为 null） */
async function ensureServer() {
  if (await probePort(PORT)) {
    console.log(`[服务] 端口 ${PORT} 已有服务，直接复用`);
    return null;
  }
  console.log(`[服务] 启动 node dist/src/cli.js web --no-open --port ${PORT} ...`);
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'dist', 'src', 'cli.js'), 'web', '--no-open', '--port', String(PORT)],
    { cwd: ROOT, stdio: 'ignore', windowsHide: true }
  );
  child.on('error', (err) => console.error('[服务] 子进程错误：', err.message));
  for (let i = 0; i < 100; i++) {
    await sleep(150);
    if (await probePort(PORT)) {
      console.log('[服务] 已就绪');
      return child;
    }
  }
  child.kill();
  throw new Error('本地服务启动超时（15 秒）');
}

/** POST JSON，返回原始响应缓冲区；非 200 抛错并带上服务端错误文本 */
function postJson(routePath, body) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request(
      `${BASE_URL}${routePath}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': payload.length,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          if (res.statusCode !== 200) {
            reject(new Error(`${routePath} 返回 HTTP ${res.statusCode}: ${buffer.toString('utf8').slice(0, 600)}`));
            return;
          }
          resolve({ buffer, contentType: String(res.headers['content-type'] || '') });
        });
      }
    );
    req.on('error', reject);
    req.end(payload);
  });
}

/** 数 PNG 里 alpha > 0 的像素个数 */
function countOpaquePixels(pngBuffer) {
  const img = decodePng(pngBuffer);
  let count = 0;
  for (let i = 3; i < img.rgba.length; i += 4) {
    if (img.rgba[i] > 0) count++;
  }
  return { width: img.width, height: img.height, opaque: count };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  // 0. 先自检调色板：确认要用的索引确实是预期的颜色，避免"颜色选错但不报错"
  const pal = parsePalFile(PALETTE_PATH);
  console.log('[调色板] 关键索引实际颜色（8 位 RGB）：');
  for (const [name, idx] of Object.entries(C)) {
    const [r, g, b] = pal.rgb6[idx];
    console.log(`  ${name.padEnd(10)} #${String(idx).padStart(3)} → rgb(${expand6to8(r)},${expand6to8(g)},${expand6to8(b)})`);
  }
  // 硬约束：0（透明）绝对不能用；
  // 16..31 是队伍色重映射区——普通部件必须避开（否则会意外变色），
  // 但「所属色」部件可以且应该用这个区间（游戏会把它替换成玩家阵营色）。
  const TEAM_MIN = 16;
  const TEAM_MAX = 31;
  const teamIdx = C.team;
  if (!(teamIdx >= TEAM_MIN && teamIdx <= TEAM_MAX)) {
    throw new Error(`C.team 必须落在队伍色重映射区 ${TEAM_MIN}..${TEAM_MAX}（当前 ${teamIdx}）`);
  }
  for (const [name, idx] of Object.entries(C)) {
    if (idx === 0) throw new Error('调色板索引 0 是透明色，不能用于模型');
    if (name !== 'team' && idx >= TEAM_MIN && idx <= TEAM_MAX) {
      throw new Error(`部件 ${name} 用了队伍色区索引 ${idx}；只有 C.team 允许使用 16..31`);
    }
  }

  // 1. 生成体素网格
  const vxl = buildVxlFile();
  const grid = vxl.sections[0].grid;
  let totalVoxels = voxelCount(grid);
  console.log(`\n[建模] 实心生成：${grid.xSize}×${grid.ySize}×${grid.zSize}，体素数 ${totalVoxels}`);

  // 体素数超出上限时挖空内部（渲染完全等价，只是省空间）
  if (totalVoxels > 88000) {
    const removed = grid.hollowOut(2);
    totalVoxels = voxelCount(grid);
    console.log(`[建模] 体素数超 88000，已挖空内部 ${removed} 个 → ${totalVoxels}`);
  }
  if (totalVoxels < 40000 || totalVoxels > 90000) {
    throw new Error(`体素数 ${totalVoxels} 不在要求的 40000~90000 区间`);
  }
  if (grid.xSize > 96 || grid.ySize > 56 || grid.zSize > 72) {
    throw new Error(`尺寸 ${grid.xSize}×${grid.ySize}×${grid.zSize} 超出 96×56×72`);
  }

  // 法线分布自检
  const normalStat = new Map();
  for (let i = 0; i < grid.used.length; i++) {
    if (!grid.used[i]) continue;
    normalStat.set(grid.normals[i], (normalStat.get(grid.normals[i]) || 0) + 1);
  }
  console.log(
    '[建模] 法线分布：',
    [...normalStat.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k}=${v}`)
      .join(' ')
  );

  saveVxlFile(VXL_PATH, vxl);
  console.log(`[写盘] ${VXL_PATH}（${fs.statSync(VXL_PATH).size} 字节）`);

  // 2. 立刻用 parseVxlFile 回读，确认格式闭环
  const reread = parseVxlFile(VXL_PATH);
  const rereadCount = voxelCount(reread.sections[0].grid);
  if (rereadCount !== totalVoxels) {
    throw new Error(`回读体素数不一致：写入 ${totalVoxels}，读回 ${rereadCount}`);
  }
  console.log(
    `[校验] parseVxlFile 回读成功：section="${reread.sections[0].header.name}"，体素 ${rereadCount}，tailer=${reread.tailerVariant}`
  );

  // 3. 起服务 → 导出 HVA → 渲染 8 方向 + 预览
  const server = await ensureServer();
  const directions = [];
  let preview1x = null;
  try {
    // 3.1 HVA：section 名由服务端从 VXL 里读，保证两边一致
    const hvaRes = await postJson('/api/hva/export', { vxlPath: VXL_PATH, outPath: HVA_PATH });
    const hvaInfo = JSON.parse(hvaRes.buffer.toString('utf8'));
    console.log(
      `[HVA] 导出完成：${hvaInfo.path}（${fs.statSync(HVA_PATH).size} 字节，${hvaInfo.frameCount} 帧 / ` +
        `${hvaInfo.sectionNames.length} 节：[${hvaInfo.sectionNames.join(', ')}]）`
    );

    // 3.2 HVA 回读校验：section 名必须与 VXL 完全一致
    const hva = parseHvaFile(HVA_PATH);
    const vxlNames = reread.sections.map((s) => s.header.name);
    const sameNames = hva.sectionNames.length === vxlNames.length && hva.sectionNames.every((n, i) => n === vxlNames[i]);
    if (!sameNames) throw new Error(`HVA section 名与 VXL 不一致：HVA=[${hva.sectionNames}] VXL=[${vxlNames}]`);
    console.log(`[校验] parseHvaFile 回读成功：section=[${hva.sectionNames.join(', ')}]，帧数 ${hva.frames.length}，与 VXL 一致 ✓`);

    // 3.3 一次调用渲染 8 个方向（4 倍放大），逐个存盘
    console.log('\n[渲染] 调用 /api/vxl/render-8 ...');
    const eightRes = await postJson('/api/vxl/render-8', {
      path: VXL_PATH,
      scale: 4,
      palettePath: PALETTE_PATH,
    });
    const eight = JSON.parse(eightRes.buffer.toString('utf8'));
    if (!Array.isArray(eight.frames) || eight.frames.length !== 8) {
      throw new Error(`render-8 返回的帧数异常：${eight.frames ? eight.frames.length : 'null'}`);
    }
    for (let d = 0; d < 8; d++) {
      const frame = eight.frames[d];
      const png = Buffer.from(frame.png, 'base64');
      const file = path.join(OUT_DIR, `dir${d}-${DIRECTION_NAMES[d]}.png`);
      fs.writeFileSync(file, png);
      const info = countOpaquePixels(png);
      directions.push({
        dir: d,
        name: DIRECTION_NAMES[d],
        width: info.width,
        height: info.height,
        opaque: info.opaque,
        file,
      });
      console.log(
        `  dir${d}-${DIRECTION_NAMES[d]}.png  ${info.width}×${info.height}  非透明像素 ${info.opaque}  ${
          info.opaque > 0 ? 'OK' : '空图！'
        }`
      );
      if (info.opaque <= 0) throw new Error(`方向 ${d} 渲染结果为空`);
      // 主预览与 3/4 视角直接从这 8 张里挑，保证与方向图完全一致
      if (d === 0) fs.writeFileSync(PREVIEW_PATH, png);
      if (d === 1) fs.writeFileSync(PREVIEW_3Q_PATH, png);
    }

    // 3.4 再渲染一张 scale=1 的 dir0，统计原始分辨率的覆盖像素数
    const rawRes = await postJson('/api/vxl/render', {
      path: VXL_PATH,
      direction: 0,
      scale: 1,
      palettePath: PALETTE_PATH,
    });
    preview1x = countOpaquePixels(rawRes.buffer);
    console.log(`[渲染] direction=0 scale=1：${preview1x.width}×${preview1x.height}，非透明像素 ${preview1x.opaque}`);
  } finally {
    if (server) {
      server.kill();
      console.log('[服务] 已关闭本次启动的服务进程');
    }
  }

  // 4. 汇总
  const result = {
    vxl: VXL_PATH,
    hva: HVA_PATH,
    preview: PREVIEW_PATH,
    preview3q: PREVIEW_3Q_PATH,
    gridSize: { x: reread.sections[0].grid.xSize, y: reread.sections[0].grid.ySize, z: reread.sections[0].grid.zSize },
    voxels: totalVoxels,
    directions: directions.map((d) => ({
      file: `dir${d.dir}-${d.name}.png`,
      size: `${d.width}x${d.height}`,
      opaquePixels: d.opaque,
    })),
    renderScale1: { width: preview1x.width, height: preview1x.height, opaquePixels: preview1x.opaque },
    hvaSectionNames: parseHvaFile(HVA_PATH).sectionNames,
  };
  console.log('\n================ 结果汇总（JSON）================');
  console.log(JSON.stringify(result, null, 2));
  return result;
}

main().catch((err) => {
  console.error('\n[失败]', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
