/**
 * VXL 体素模型 → 8 方向 RA2 风格 2D 精灵（纯软件光栅化）
 *
 * 设计要点（与 docs/FORMATS.md、VXL/vxlse shader、reference/globalunits-src 交叉验证）：
 *
 *  1. 坐标：VXL 体素网格 (x,y,z)，x/y 水平、z 向上；体素 (x,y,z) 占据
 *     [x,x+1) × [y,y+1) × [z,z+1) 的空间。网格坐标 → 世界坐标使用 section tailer 的
 *     minBounds/maxBounds 线性映射（与 VH_Voxel.pas 的 GETMinMaxBounds 一致）：
 *         world = minBounds + grid * (maxBounds - minBounds) / size
 *  2. HVA：12 float 的 3×4 行优先矩阵，按 section 名称匹配。按 docs/reverse-engineering/
 *     RENDER-ALGO.md §3：p' = R·p + t*det，其中 p 是 “MinBounds + grid*voxelSize” 的模型
 *     坐标（旋转中心=模型坐标原点，不额外加网格中心枢轴）；det 取 tailer.det。
 *     注意：xv-24.vxl 这类多 section 动画模型用 **全零矩阵表示该 section 在当前帧隐藏**，
 *     因此 HVA 帧里 3×3 行列式为 0 的 section 默认跳过（可用 hideSingularSections:false 关闭）。
 *  3. 相机：正交投影，仰角默认 30°（2:1 等轴测：sin30°=0.5；RENDER-ALGO.md §4.2 的
 *     26.565° 存在“地面 2:1 vs atan(0.5)”的表述矛盾，这里取符合 2:1 地砖的 30°，
 *     可用 pitch 参数切换）。VXL 模型正面约定为 **+X**（与 xv-24tur 的包围盒
 *     前长后短一致）。方向索引 0..7 = S,SW,W,NW,N,NE,E,SE（docs/API.md），
 *     第 d 帧把相机方位从东（+X 正对模型正面）开始，每帧顺时针绕 Z 转 45°：
 *         cameraAzimuth = 90° - d*45° （相机位于该方位，看向模型中心）
 *  4. 光栅化：逐像素沿视线方向做体素 DDA（Amanatides & Woo），取最近命中体素。
 *     与画家算法相比没有排序误差、没有缝隙，且天然处理多 section 互相遮挡；
 *     多个 section 的命中深度用同一世界参数 t 比较。
 *  5. 光照：VXL 体素自带 normal 字节（RA2Normals 0..244 / TSNormals 0..35，表来自
 *     reference/globalunits-src/normals.pas + gamemd.exe 245 条表；法线精度档
 *     由 normalScheme 或 tailer.unknown 选择）。把法线经 HVA 旋转后投影到相机空间，
 *     与固定的“屏幕左上/上前方”平行光做 Lambert 漫反射 + 环境光，再乘调色板 RGB。
 *     若提供 VPL（16B 头 + 768B 调色板 + 32×256 重映射表），则改为
 *     normal → sector(0..31) → remap[sector][colour] → VPL 调色板取色。
 *     VPL 的 normal→sector 精确映射在 gamemd.exe 里，尚未逆向出来，暂时用
 *     sector = clamp(round(8 + 8*dot(N_eye,L)), 0, 31) 近似（可调参数）。
 *  6. 输出：RGBA，透明背景 alpha=0；方向渲染共用同一画布尺寸与中心，便于直接拼 SHP。
 *
 * 已知偏差 / 待接入：
 *  - VPL 的 normal→sector 映射是经验公式（见 vplSectorBias/vplSectorScale），
 *    待 RENDER-ALGO.md 给出 gamemd.exe 的精确表后替换。
 *  - normalScheme=16/64 的完整法线表尚未从 gamemd.exe 导出，暂回退到 245。
 *  - section tailer.transform（12 float）在真实样本里是单位阵，且 VoxelViewer/HVA Builder
 *    的渲染路径都没有叠加它（源码中相关行被注释），因此这里只使用 HVA 矩阵。
 *  - HVA 旋转按 RENDER-ALGO.md §3.3 的 p' = R·p + t（旋转中心=模型坐标原点）。
 *    这条在文档中标注为【推断】（VH 源码的 glMultMatrixf 顺序支持它），
 *    与“绕 section 网格中心旋转”不同；若后续标定推翻，只需改 buildScene 里的一处公式。
 *  - 全零 HVA 矩阵 = 该帧隐藏 section：xv-24.vxl 的 4 个 animXX 节正是靠零矩阵切换
 *    显示颜色相位；可用 hideSingularSections:false 关掉这一行为。
 *  - 方向 0=S 的约定来自 docs/API.md 的输出顺序；社区 DirStruct 0=正北 的差异
 *    尚未定论（见 reverse-analyst 说明），如需要可后续加方向偏移参数。
 *
 * 性能：对 xv-24（180×103×66，28.5 万体素/节）单方向 30 万级 DDA 步，远低于 2 秒目标。
 */

import type { Hva } from '../formats/hva';
import type { Vxl, VxlSection, VxlVoxelGrid } from '../formats/vxl';

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

/** 8 方向名称，索引与 RA2 的 S,SW,W,NW,N,NE,E,SE 顺序一致（docs/API.md） */
export const DIRECTION_NAMES = ['S', 'SW', 'W', 'NW', 'N', 'NE', 'E', 'SE'] as const;
export type DirectionName = (typeof DIRECTION_NAMES)[number];

/** RGBA 图像（非预乘 alpha） */
export interface RgbaImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

/** 带方向元数据的渲染帧 */
export interface RgbaDirectionFrame extends RgbaImage {
  direction: number;
  name: DirectionName;
}

/** 带光照扇区元数据的 VPL 预览帧 */
export interface RgbaSectorFrame extends RgbaImage {
  direction: number;
  sector: number;
}

/**
 * 解析后的 VPL 光照表（格式来自 reverse-analyst 对 .NET VPL Editor 的 IL 逆向）：
 *   文件 = 16B 头 + 768B 调色板(256×RGB, 8bit) + 32 × 256B 重映射表
 *   outIdx = remap[sector*256 + colour]（outIdx 是调色板索引）
 *   rgb    = palette[outIdx*3 .. +2]
 * sector 0 最暗、31 最亮，第 8 组≈中性（该组 199/256 项 outIdx==inIdx）。
 */
export interface VplLighting {
  palette: Uint8Array;
  remap: Uint8Array;
}

/** 可接受的 VPL 输入：原始文件字节（8976B）/ 容器 body（8960B）/ 已解析对象 */
export type VplInput = Uint8Array | VplLighting | { body: Uint8Array } | null;

/** 法线精度档：36=TS 表、245=RA2 表；16/64 的完整表尚未收录（暂回退到 RA2 并 warning） */
export type NormalScheme = 16 | 36 | 64 | 245;

/** 所有渲染入口共用的可调参数 */
export interface RenderTuningOptions {
  /** 每体素在屏幕上的像素数，默认 1（正交投影 30° 时横向约 0.9 像素/体素） */
  scale?: number;
  /** 相机仰角（度），默认 30（2:1 等轴测；VH 预览预设可作方向参考） */
  pitch?: number;
  /** 相机空间平行光方向：[右, 上, 朝相机]，默认 [-0.45, 0.7, 0.55] */
  light?: [number, number, number];
  /** 环境光，默认 0.5 */
  ambient?: number;
  /** 漫反射强度，默认 0.7 */
  diffuse?: number;
  /** 光照量化档数（0 = 连续）。用于模拟调色板色阶，默认 0 */
  shadeLevels?: number;
  /** 画布四周留白像素，默认 2 */
  padding?: number;
  /** 背景色，null = 透明（默认） */
  background?: [number, number, number] | null;
  /** HVA 奇异矩阵 section 是否跳过（xv-24 用零矩阵隐藏 section），默认 true */
  hideSingularSections?: boolean;
  /** 只渲染指定名称的 section（null = 全部） */
  sectionFilter?: string[] | null;
  /**
   * 法线精度档（gamemd.exe 里有 4 档 {16,36,64,245}）：
   * 36 = TSNormals[0..35]，245 = RA2Normals[0..244]。
   * 16/64 的完整法线表尚未收录，暂回退到 245 并 console.warn 一次。
   * 默认按 section tailer.unknown 推断（2 → 36，4/其它 → 245）。
   */
  normalScheme?: NormalScheme;
  /** 8 方向共用同一画布（默认 true）。false 时每方向单独紧贴包围盒 */
  sharedLayout?: boolean;
  /**
   * VPL 体素光照表。提供后，每个像素按法线落到的 sector 查表得到调色板索引，
   * 再用 VPL 自带调色板取色（不再乘 Lambert 系数）。
   */
  vpl?: VplInput;
  /** 固定使用某个 VPL sector（0..31）；null/省略时按法线计算 */
  vplSector?: number | null;
  /**
   * 法线 → VPL sector 的经验映射：
   *   sector = clamp(round(vplSectorBias + vplSectorScale * dot(N_eye, L)), 0, 31)
   * 官方 gamemd.exe 的精确 normal→sector 表尚未逆向出来，先留成可调参数。
   * 默认 bias=8（中性组）、scale=8（可见面大多落在 8..16，避免过曝）。
   */
  vplSectorBias?: number;
  vplSectorScale?: number;
}

/** renderVxl / renderVxlView 的选项 */
export interface RenderOptions extends RenderTuningOptions {
  /** 方向索引 0..7 = S,SW,W,NW,N,NE,E,SE（支持任意整数，按 8 取模） */
  direction: number;
  /**
   * 调色板：1024 字节 RGBA LUT（src/formats/pal.ts 的 paletteToRgba 产物），
   * 也兼容 768 字节 6bit PAL 原始数据；省略时使用灰度默认调色板。
   */
  palette?: Uint8Array | null;
  /** HVA（可选） */
  hva?: Hva | null;
  /**
   * HVA 帧：number = 帧索引；number[][] = 直接给出的每 section 12 float 矩阵。
   * 二者都可用 frame 作为帧索引的别名（hvaFrame 优先）。
   */
  hvaFrame?: number | number[][] | null;
  /** HVA 帧索引别名，默认 0 */
  frame?: number;
  /** 是否启用光照，默认 true；false 时忽略 VPL，直接用调色板原色 */
  shade?: boolean;
}

/** renderVxlView 选项（direction 必填，palette 可省略） */
export type RenderViewOptions = RenderOptions;

/** renderVxlDirections 选项（不带 direction，内部遍历 0..7） */
export type RenderDirectionsOptions = Omit<RenderOptions, 'direction'>;

// ---------------------------------------------------------------------------
// 法线表（reference/globalunits-src/normals.pas）
// 索引即 VXL normal 字节；RA2 有效 0..243，TS 有效 0..35。
// ---------------------------------------------------------------------------

const RA2_NORMALS = new Float32Array([
  0.52658, -0.35962, -0.77032, 0.15048, 0.43598, 0.88728, 0.41419, 0.73825, -0.53237, 0.07515, 0.91625, -0.3935,
  -0.31615, 0.93074, -0.18379, -0.77382, 0.62333, -0.11251, -0.90084, 0.42854, -0.06957, -0.99894, -0.01097, 0.04467,
  -0.97976, -0.15767, -0.12332, -0.91127, -0.36237, -0.19562, -0.62407, -0.72094, -0.3013, -0.31017, -0.80934, -0.49875,
  0.14661, -0.81582, -0.55941, -0.71652, -0.69436, -0.06689, 0.50397, -0.1142, -0.85614, 0.45549, 0.87263, -0.17621,
  -0.00501, -0.11437, -0.99343, -0.10468, -0.3277, -0.93897, 0.56041, 0.75259, -0.34576, -0.06058, 0.82163, -0.5668,
  -0.30234, 0.79701, -0.52285, -0.67154, 0.67074, -0.31486, -0.7784, -0.12836, 0.6145, -0.92405, 0.27838, -0.26199,
  -0.69977, -0.55049, -0.45528, -0.56825, -0.51719, -0.64001, 0.0541, -0.93286, -0.35614, 0.75838, 0.57289, -0.31089,
  0.00362, 0.30503, -0.95234, -0.06085, -0.98689, -0.14951, 0.63523, 0.04548, -0.77098, 0.5217, 0.24131, -0.81829,
  0.2694, 0.63543, -0.72364, 0.04568, 0.67275, -0.73845, -0.18051, 0.67466, -0.71572, -0.39713, 0.63664, -0.66104,
  -0.552, 0.47252, -0.68704, -0.77217, 0.08309, -0.62996, -0.66982, -0.11953, -0.73284, -0.54046, -0.31844, -0.77878,
  -0.38614, -0.52279, -0.75999, -0.26147, -0.68857, -0.67639, -0.01941, -0.6961, -0.71768, 0.30357, -0.48184, -0.82199,
  0.68194, -0.19513, -0.7049, -0.24489, -0.11656, -0.96252, 0.80076, -0.02298, -0.59855, -0.37028, 0.09558, -0.92399,
  -0.33067, -0.32658, -0.88544, -0.16322, -0.52758, -0.83368, 0.12639, -0.31315, -0.94126, 0.34955, -0.27223, -0.8965,
  0.23992, -0.08582, -0.96699, 0.39084, 0.08154, -0.91684, 0.25527, 0.2687, -0.92878, 0.14625, 0.48044, -0.86475,
  -0.32602, 0.47846, -0.81535, -0.46968, -0.11252, -0.87564, 0.81844, -0.25852, -0.51315, -0.47432, 0.29224, -0.83043,
  0.77894, 0.39584, -0.48637, 0.62409, 0.39377, -0.67487, 0.74089, 0.20383, -0.63995, 0.48022, 0.56577, -0.6703,
  0.38093, 0.42453, -0.82138, -0.09342, 0.50112, -0.86032, -0.23649, 0.2962, -0.92539, -0.13153, 0.09396, -0.98685,
  -0.82356, 0.29578, -0.48401, 0.61107, -0.6243, -0.48666, 0.0695, -0.52033, -0.85113, 0.22652, -0.66488, -0.71178,
  0.47131, -0.5689, -0.67396, 0.38843, -0.74262, -0.54556, 0.78368, -0.48073, -0.39338, 0.96239, 0.13568, -0.23535,
  0.87661, 0.17203, -0.44941, 0.6334, 0.58979, -0.50094, 0.18228, 0.80066, -0.57072, 0.177, 0.76413, 0.6203,
  -0.54402, 0.67551, -0.49772, -0.6793, 0.28647, -0.67564, -0.59039, 0.09137, -0.80193, -0.82436, -0.13312, -0.55019,
  -0.71579, -0.33454, -0.61296, 0.17429, -0.89248, 0.41605, -0.08253, -0.83712, -0.54075, 0.28333, -0.88087, -0.37919,
  0.67513, -0.42663, -0.60182, 0.84372, -0.51233, -0.16016, 0.9773, -0.09856, -0.18752, 0.8463, 0.52267, -0.10295,
  0.67714, 0.72132, -0.1455, 0.32097, 0.87089, -0.37219, -0.17898, 0.91153, -0.37024, -0.44717, 0.8267, -0.34147,
  -0.7032, 0.49633, -0.50908, -0.97718, 0.06356, -0.20267, -0.87817, -0.41294, 0.24146, -0.83583, -0.35855, -0.41573,
  -0.49917, -0.69343, -0.51959, -0.18879, -0.92375, -0.33322, 0.19225, -0.96936, -0.1529, 0.51594, -0.78391, -0.34539,
  0.90592, -0.30095, -0.29787, 0.99111, -0.12775, 0.03711, 0.99513, 0.09842, -0.00438, 0.76012, 0.64628, 0.06737,
  0.20522, 0.95958, -0.19259, -0.04275, 0.97951, -0.19679, -0.43802, 0.89893, 0.00849, -0.82199, 0.48079, -0.30524,
  -0.89992, 0.08171, -0.42834, -0.92661, -0.14462, -0.3471, -0.79366, -0.55779, -0.24284, -0.43135, -0.84778, -0.30856,
  -0.00549, -0.965, 0.26219, 0.58791, -0.80403, -0.08894, 0.69949, -0.66769, -0.25477, 0.8893, 0.35979, -0.28229,
  0.78097, 0.19704, 0.59267, 0.52012, 0.5067, 0.68756, 0.4039, 0.69396, 0.59606, -0.15498, 0.89924, 0.40909,
  -0.65734, 0.53717, 0.52854, -0.7462, 0.33409, 0.57583, -0.62495, -0.04914, 0.77912, 0.31814, -0.25472, 0.91319,
  -0.5559, 0.40529, 0.72575, -0.79443, 0.09941, 0.59916, -0.64036, -0.68946, 0.33849, -0.12671, -0.7341, 0.66712,
  0.10546, -0.78082, 0.61579, 0.40799, -0.48092, 0.77606, 0.69514, -0.54512, 0.46865, 0.97319, -0.00649, 0.22991,
  0.94689, 0.31751, -0.0508, 0.56358, 0.82561, 0.02718, 0.32577, 0.94542, 0.00695, -0.17182, 0.9851, -0.00782,
  -0.67044, 0.73994, 0.05477, -0.82298, 0.55496, 0.12132, -0.96619, 0.11786, 0.22931, -0.95377, -0.2947, 0.05894,
  -0.86439, -0.50273, -0.01001, -0.53061, -0.84201, -0.09737, -0.16262, -0.98408, 0.07177, 0.08145, -0.99601, 0.03644,
  0.74598, -0.66596, 0.00076, 0.94206, -0.32927, -0.06411, 0.9397, -0.28109, 0.1948, 0.77121, 0.55067, 0.31936,
  0.64135, 0.73069, 0.23402, 0.08068, 0.99669, 0.00988, -0.04673, 0.97664, 0.20972, -0.53108, 0.821, 0.20956,
  -0.69581, 0.65599, 0.29244, -0.97612, 0.21671, -0.01491, -0.96166, -0.14413, 0.23331, -0.77208, -0.61365, 0.1653,
  -0.4496, -0.83606, 0.31443, -0.3927, -0.91462, 0.09625, 0.39059, -0.91947, 0.04489, 0.58253, -0.7992, 0.14813,
  0.86643, -0.48981, 0.09686, 0.90459, 0.1115, 0.41145, 0.95354, 0.23233, 0.19181, 0.49731, 0.7708, 0.39818,
  0.19407, 0.95632, 0.21861, 0.42288, 0.88228, 0.2068, -0.3738, 0.84957, 0.37217, -0.5345, 0.71402, 0.4522,
  -0.88183, 0.23716, 0.4076, -0.90495, -0.01407, 0.42529, -0.75183, -0.51282, 0.41446, -0.50101, -0.69792, 0.51176,
  -0.23519, -0.92592, 0.29556, 0.22898, -0.95394, 0.19382, 0.73403, -0.6349, 0.24106, 0.91375, -0.06325, -0.40132,
  0.90573, -0.16149, 0.39187, 0.85893, 0.34245, 0.38075, 0.62449, 0.60758, 0.49078, 0.28926, 0.85748, 0.42551,
  0.06997, 0.90217, 0.42567, -0.28618, 0.9407, 0.18216, -0.57401, 0.80512, -0.14931, 0.11126, 0.09972, -0.98878,
  -0.30539, -0.94423, -0.12316, -0.60117, -0.78958, 0.12316, -0.29064, -0.81214, 0.50592, -0.06492, -0.87716, 0.47579,
  0.4083, -0.86222, 0.29979, 0.5661, -0.72557, 0.39126, 0.83936, -0.42739, 0.33587, 0.8189, -0.04131, 0.57245,
  0.71978, 0.415, 0.5565, 0.88174, 0.45027, 0.14066, 0.40182, -0.89822, -0.17815, -0.05402, 0.79134, 0.60898,
  -0.29377, 0.76399, 0.57447, -0.4508, 0.61035, 0.65135, -0.63822, 0.18669, 0.74687, -0.87287, -0.25713, 0.41471,
  -0.58726, -0.52171, 0.61883, -0.35366, -0.64197, 0.68029, 0.04165, -0.61127, 0.79032, 0.34834, -0.77918, 0.52109,
  0.49917, -0.62244, 0.60283, 0.79002, -0.30383, 0.5325, 0.66012, 0.06073, 0.7487, 0.60492, 0.29416, 0.73996,
  0.3857, 0.37935, 0.84103, 0.23969, 0.20788, 0.94833, 0.01262, 0.25853, 0.96592, -0.10056, 0.45715, 0.88369,
  0.04697, 0.62859, 0.77632, -0.43039, -0.4454, 0.7851, -0.43429, -0.19623, 0.87914, -0.25664, -0.33687, 0.9059,
  -0.13137, -0.15891, 0.97851, 0.10238, -0.20877, 0.97259, 0.19569, -0.45013, 0.87126, 0.62732, -0.42315, 0.65377,
  0.68744, -0.17158, 0.70568, 0.27592, -0.02125, 0.96095, 0.45937, 0.15747, 0.87418, 0.2854, 0.58318, 0.76056,
  -0.81217, 0.4603, 0.35846, -0.18907, 0.64122, 0.7437, -0.33887, 0.47648, 0.81125, -0.92099, 0.34719, 0.17673,
  0.04064, 0.02447, 0.99887, -0.73913, -0.35375, 0.57319, -0.60351, -0.28662, 0.74406, -0.18868, -0.54706, 0.81555,
  -0.02604, -0.39782, 0.91709, 0.2679, -0.64904, 0.71202, 0.51825, -0.28489, 0.80639, 0.49345, -0.06653, 0.86723,
  -0.32819, 0.14025, 0.93414, -0.32819, 0.14025, 0.93414, -0.32819, 0.14025, 0.93414, -0.32819, 0.14025, 0.93414, -0.32819, 0.14025, 0.93414,
]);

const TS_NORMALS = new Float32Array([
  0.67121, 0.19849, -0.71419, 0.26964, 0.58439, -0.76536, -0.04055, 0.09699, -0.99446, -0.57243, -0.09191, -0.81479,
  -0.1714, -0.57271, -0.80164, 0.36256, -0.303, -0.88133, 0.81035, -0.34897, -0.4707, 0.10396, 0.93867, -0.32877,
  -0.32405, 0.58767, -0.74138, -0.80087, 0.34046, -0.49265, -0.6655, -0.59015, -0.45699, 0.31477, -0.803, -0.50607,
  0.97263, 0.15108, -0.17655, 0.68029, 0.68424, -0.26273, -0.52008, 0.82778, -0.21048, -0.96164, -0.179, -0.20785,
  -0.26271, -0.93745, -0.2284, 0.21971, -0.9713, 0.09112, 0.92381, -0.22998, 0.30609, -0.08249, 0.97066, 0.22587,
  -0.5918, 0.69679, 0.40529, -0.9253, 0.3666, 0.09711, -0.70505, -0.68778, 0.17283, 0.7324, -0.68037, -0.0263,
  0.85516, 0.37458, 0.35831, 0.47301, 0.83648, 0.2767, -0.09762, 0.65411, 0.75007, -0.90412, -0.15373, 0.39866,
  -0.21192, -0.85809, 0.46773, 0.50023, -0.67441, 0.54309, 0.58454, -0.11025, 0.80384, 0.43737, 0.45464, 0.77589,
  -0.04244, 0.08332, 0.99562, -0.59625, 0.22013, 0.77203, -0.50645, -0.39698, 0.76545, 0.07057, -0.47847, 0.87526,
]);

const IDENTITY12 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];

// ---------------------------------------------------------------------------
// 通用数学
// ---------------------------------------------------------------------------

const DEG = Math.PI / 180;

/** 取有限数值，否则回退（API 层可能传入 NaN/Infinity） */
function finiteOr(v: number | undefined | null, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function normalize3(x: number, y: number, z: number): [number, number, number] {
  const len = Math.hypot(x, y, z);
  if (len < 1e-12) return [0, 0, 1];
  return [x / len, y / len, z / len];
}

function determinant3(m: ArrayLike<number>): number {
  return (
    m[0] * (m[4] * m[8] - m[5] * m[7]) -
    m[1] * (m[3] * m[8] - m[5] * m[6]) +
    m[2] * (m[3] * m[7] - m[4] * m[6])
  );
}

/** 3×3 逆矩阵（行优先），奇异返回 null */
function invert3(m: ArrayLike<number>): Float64Array | null {
  const det = determinant3(m);
  if (Math.abs(det) < 1e-12) return null;
  const inv = new Float64Array(9);
  const id = 1 / det;
  inv[0] = (m[4] * m[8] - m[5] * m[7]) * id;
  inv[1] = (m[2] * m[7] - m[1] * m[8]) * id;
  inv[2] = (m[1] * m[5] - m[2] * m[4]) * id;
  inv[3] = (m[5] * m[6] - m[3] * m[8]) * id;
  inv[4] = (m[0] * m[8] - m[2] * m[6]) * id;
  inv[5] = (m[2] * m[3] - m[0] * m[5]) * id;
  inv[6] = (m[3] * m[7] - m[4] * m[6]) * id;
  inv[7] = (m[1] * m[6] - m[0] * m[7]) * id;
  inv[8] = (m[0] * m[4] - m[1] * m[3]) * id;
  return inv;
}

function apply3(m: ArrayLike<number>, x: number, y: number, z: number): [number, number, number] {
  return [
    m[0] * x + m[1] * y + m[2] * z,
    m[3] * x + m[4] * y + m[5] * z,
    m[6] * x + m[7] * y + m[8] * z,
  ];
}

// ---------------------------------------------------------------------------
// 调色板
// ---------------------------------------------------------------------------

/** 默认灰度调色板（无外部调色板时的兜底，索引 0 透明） */
let defaultPaletteLut: Uint8Array | null = null;
function getDefaultPaletteLut(): Uint8Array {
  if (defaultPaletteLut) return defaultPaletteLut;
  const lut = new Uint8Array(1024);
  for (let i = 0; i < 256; i++) {
    lut[i * 4] = i;
    lut[i * 4 + 1] = i;
    lut[i * 4 + 2] = i;
    lut[i * 4 + 3] = i === 0 ? 0 : 255;
  }
  defaultPaletteLut = lut;
  return lut;
}

/**
 * 规范化调色板：
 *  - 1024 字节：直接当作 RGBA LUT
 *  - 768 字节：Westwood 6bit PAL，扩展为 RGBA LUT（v << 2，索引 0 透明）
 *  - 省略：灰度默认调色板
 */
export function ensureRgbaPalette(palette?: Uint8Array | null): Uint8Array {
  if (!palette || palette.length === 0) return getDefaultPaletteLut();
  if (palette.length === 1024) return palette;
  if (palette.length === 768) {
    const lut = new Uint8Array(1024);
    for (let i = 0; i < 256; i++) {
      lut[i * 4] = (palette[i * 3] & 0x3f) << 2;
      lut[i * 4 + 1] = (palette[i * 3 + 1] & 0x3f) << 2;
      lut[i * 4 + 2] = (palette[i * 3 + 2] & 0x3f) << 2;
      lut[i * 4 + 3] = i === 0 ? 0 : 255;
    }
    return lut;
  }
  throw new Error(`不支持的调色板长度 ${palette.length}：需要 1024（RGBA LUT）或 768（PAL）`);
}

// ---------------------------------------------------------------------------
// VPL 光照表（32 个亮度扇区 × 256 色的调色板索引重映射）
// ---------------------------------------------------------------------------

/** VPL 文件头长度 */
export const VPL_HEADER_SIZE = 16;
/** VPL 自带调色板长度（256 × RGB，8bit） */
export const VPL_PALETTE_SIZE = 768;
/** VPL 光照扇区数量（0 最暗，31 最亮，8≈中性） */
export const VPL_SECTOR_COUNT = 32;
/** 每个扇区的重映射项数（= 调色板颜色数） */
export const VPL_SECTOR_SIZE = 256;
/** VPL 重映射表长度（32 × 256） */
export const VPL_REMAP_SIZE = VPL_SECTOR_COUNT * VPL_SECTOR_SIZE;

/**
 * 解析 VPL 光照表的三种输入形态：
 *   - Uint8Array(8976)：原始 .vpl 文件（16B 头 + 768B 调色板 + 8192B 表）
 *   - Uint8Array(8960) 或 { body: Uint8Array(8960) }：src/formats/vpl.ts 的容器 body
 *   - { palette, remap }：已解析对象
 * 返回的数组是原数据的 subarray（不复制）。
 */
export function parseVplLighting(input: Exclude<VplInput, null>): VplLighting {
  if (input instanceof Uint8Array) {
    if (input.length === VPL_HEADER_SIZE + VPL_PALETTE_SIZE + VPL_REMAP_SIZE) {
      return {
        palette: input.subarray(VPL_HEADER_SIZE, VPL_HEADER_SIZE + VPL_PALETTE_SIZE),
        remap: input.subarray(VPL_HEADER_SIZE + VPL_PALETTE_SIZE),
      };
    }
    if (input.length === VPL_PALETTE_SIZE + VPL_REMAP_SIZE) {
      return {
        palette: input.subarray(0, VPL_PALETTE_SIZE),
        remap: input.subarray(VPL_PALETTE_SIZE),
      };
    }
    throw new Error(
      `VPL 长度异常: ${input.length} 字节（需要 ${VPL_HEADER_SIZE + VPL_PALETTE_SIZE + VPL_REMAP_SIZE} = 16+768+8192 或 8960 的 body）`
    );
  }
  const obj = input as { palette?: Uint8Array; remap?: Uint8Array; tables?: Uint8Array; body?: Uint8Array };
  if (obj.palette instanceof Uint8Array) {
    const remap = obj.remap instanceof Uint8Array ? obj.remap : obj.tables;
    if (obj.palette.length !== VPL_PALETTE_SIZE || !(remap instanceof Uint8Array) || remap.length !== VPL_REMAP_SIZE) {
      throw new Error('VPL 已解析对象尺寸不正确（palette 需 768B，remap/tables 需 8192B）');
    }
    return { palette: obj.palette, remap };
  }
  if (obj.body instanceof Uint8Array) {
    if (obj.body.length === VPL_PALETTE_SIZE + VPL_REMAP_SIZE) {
      return {
        palette: obj.body.subarray(0, VPL_PALETTE_SIZE),
        remap: obj.body.subarray(VPL_PALETTE_SIZE),
      };
    }
    throw new Error(`VPL body 长度异常: ${obj.body.length}（应为 8960 = 768+8192）`);
  }
  throw new Error('无法识别的 VPL 输入：需要 Uint8Array(8976/8960) 或 { palette, remap } / { body }');
}

// ---------------------------------------------------------------------------
// 相机
// ---------------------------------------------------------------------------

interface ViewBasis {
  /** 从模型指向相机的单位向量 */
  camX: number;
  camY: number;
  camZ: number;
  /** 屏幕右方向（世界） */
  rightX: number;
  rightY: number;
  rightZ: number;
  /** 屏幕上方向（世界） */
  upX: number;
  upY: number;
  upZ: number;
}

/**
 * 根据方向索引与仰角构造正交相机基。
 * 0=S,1=SW,...,7=SE。VXL 正面约定 +X；相机从东侧（正对正面）开始，
 * 每加一个方向顺时针绕 Z 转 45° => cameraAzimuth = π/2 - d*π/4。
 */
function makeBasis(direction: number, pitchRad: number): ViewBasis {
  const d = (((Number.isFinite(direction) ? Math.round(direction) : 0) % 8) + 8) % 8;
  const az = Math.PI / 2 - d * (Math.PI / 4);
  const cp = Math.cos(pitchRad);
  const sp = Math.sin(pitchRad);
  const camX = Math.sin(az) * cp;
  const camY = Math.cos(az) * cp;
  const camZ = sp;
  // right = normalize(cross(F, upWorld)), F = -camDir
  const fx = -camX;
  const fy = -camY;
  const fz = -camZ;
  let rx = fy * 1 - fz * 0;
  let ry = fz * 0 - fx * 1;
  let rz = fx * 0 - fy * 0;
  const rl = Math.hypot(rx, ry, rz);
  if (rl < 1e-12) {
    rx = 1;
    ry = 0;
    rz = 0;
  } else {
    rx /= rl;
    ry /= rl;
    rz /= rl;
  }
  // up = cross(right, F)
  const ux = ry * fz - rz * fy;
  const uy = rz * fx - rx * fz;
  const uz = rx * fy - ry * fx;
  return {
    camX,
    camY,
    camZ,
    rightX: rx,
    rightY: ry,
    rightZ: rz,
    upX: ux,
    upY: uy,
    upZ: uz,
  };
}

// ---------------------------------------------------------------------------
// 场景构建
// ---------------------------------------------------------------------------

interface UsedBounds {
  hasVoxels: boolean;
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  count: number;
}

const usedBoundsCache = new WeakMap<VxlVoxelGrid, UsedBounds>();

function getUsedBounds(grid: VxlVoxelGrid): UsedBounds {
  const cached = usedBoundsCache.get(grid);
  if (cached) return cached;
  let minX = grid.xSize;
  let minY = grid.ySize;
  let minZ = grid.zSize;
  let maxX = -1;
  let maxY = -1;
  let maxZ = -1;
  let count = 0;
  const { xSize, ySize, zSize, used } = grid;
  for (let z = 0; z < zSize; z++) {
    for (let y = 0; y < ySize; y++) {
      let base = (z * ySize + y) * xSize;
      for (let x = 0; x < xSize; x++) {
        if (used[base + x]) {
          count++;
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (z < minZ) minZ = z;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
          if (z > maxZ) maxZ = z;
        }
      }
    }
  }
  const res: UsedBounds =
    count === 0
      ? { hasVoxels: false, minX: 0, minY: 0, minZ: 0, maxX: -1, maxY: -1, maxZ: -1, count: 0 }
      : { hasVoxels: true, minX, minY, minZ, maxX, maxY, maxZ, count };
  usedBoundsCache.set(grid, res);
  return res;
}

interface SceneSection {
  section: VxlSection;
  grid: VxlVoxelGrid;
  used: UsedBounds;
  /** 世界 → 网格 的 3×3 矩阵（行优先）与平移 */
  inv: Float64Array;
  invX: number;
  invY: number;
  invZ: number;
  /** 网格 → 世界（用于包围盒与命中深度） */
  fwd: Float64Array;
  fwdX: number;
  fwdY: number;
  fwdZ: number;
  /** 法线：网格局部 → 世界（3×3，行优先） */
  normalMat: Float64Array;
  normalScheme: NormalScheme;
}

interface Scene {
  sections: SceneSection[];
  centerX: number;
  centerY: number;
  centerZ: number;
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

/** 读取 HVA 帧矩阵：number = 帧索引；number[][] = 直接矩阵；其它 = 第 frame 帧 */
function resolveFrameMatrices(
  hva: Hva | null | undefined,
  hvaFrame: number | number[][] | null | undefined,
  frame: number | undefined
): number[][] | null {
  if (!hva) return null;
  if (Array.isArray(hvaFrame)) return hvaFrame as number[][];
  const rawIndex = typeof hvaFrame === 'number' ? hvaFrame : frame ?? 0;
  const index = Number.isFinite(rawIndex) ? rawIndex : 0;
  if (hva.frames.length === 0) return null;
  const idx = clamp(Math.floor(index), 0, hva.frames.length - 1);
  return hva.frames[idx]?.matrices ?? null;
}

function findSectionMatrix(
  hva: Hva | null | undefined,
  matrices: number[][] | null,
  name: string
): number[] {
  if (!hva || !matrices) return IDENTITY12;
  const idx = hva.sectionNames.indexOf(name);
  if (idx < 0) return IDENTITY12;
  const m = matrices[idx];
  return m && m.length >= 12 ? m : IDENTITY12;
}

function buildScene(
  vxl: Vxl,
  hva: Hva | null | undefined,
  matrices: number[][] | null,
  opts: RenderTuningOptions
): Scene {
  const filter = opts.sectionFilter && opts.sectionFilter.length > 0 ? new Set(opts.sectionFilter) : null;
  const hideSingular = opts.hideSingularSections !== false;
  const sections: SceneSection[] = [];

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (const section of vxl.sections) {
    if (filter && !filter.has(section.header.name)) continue;
    const grid = section.grid;
    const used = getUsedBounds(grid);
    if (!used.hasVoxels) continue;
    const m = findSectionMatrix(hva, matrices, section.header.name);

    // HVA 3×3 旋转部分（行优先）
    const rot = new Float64Array([
      m[0],
      m[1],
      m[2],
      m[4],
      m[5],
      m[6],
      m[8],
      m[9],
      m[10],
    ]);
    const det = determinant3(rot);
    if (matrices && hideSingular && Math.abs(det) < 1e-9) continue; // 零矩阵 = 当前帧隐藏该 section

    const t = section.tailer;
    const gx = grid.xSize;
    const gy = grid.ySize;
    const gz = grid.zSize;
    if (gx <= 0 || gy <= 0 || gz <= 0) continue;

    // tailer bounds 理论上给出体素尺寸；个别工具产出的文件可能是全 0，
    // 此时退化为 1 体素 = 1 世界单位（至少还能渲染出来）。
    const rawSpx = (t.maxBounds[0] - t.minBounds[0]) / gx;
    const rawSpy = (t.maxBounds[1] - t.minBounds[1]) / gy;
    const rawSpz = (t.maxBounds[2] - t.minBounds[2]) / gz;
    const spx = Math.abs(rawSpx) > 1e-6 ? rawSpx : 1;
    const spy = Math.abs(rawSpy) > 1e-6 ? rawSpy : 1;
    const spz = Math.abs(rawSpz) > 1e-6 ? rawSpz : 1;
    if (!Number.isFinite(spx) || !Number.isFinite(spy) || !Number.isFinite(spz)) continue;

    const detT = Number.isFinite(t.det) && t.det !== 0 ? t.det : 1;
    // HVA 平移（单位：模型单位），与 HVA.pas ApplyMatrix2 一致：t * det
    const tx = m[3] * detT;
    const ty = m[7] * detT;
    const tz = m[11] * detT;

    // 网格 → 世界（RENDER-ALGO.md §1/§3）：
    //   p0 = MinBounds + grid * voxelSize
    //   p  = R * p0 + t
    // 即旋转中心就是模型坐标原点，不额外加 section 网格中心枢轴。
    const fwd = new Float64Array(9);
    fwd[0] = rot[0] * spx;
    fwd[1] = rot[1] * spy;
    fwd[2] = rot[2] * spz;
    fwd[3] = rot[3] * spx;
    fwd[4] = rot[4] * spy;
    fwd[5] = rot[5] * spz;
    fwd[6] = rot[6] * spx;
    fwd[7] = rot[7] * spy;
    fwd[8] = rot[8] * spz;
    const fwdX =
      rot[0] * t.minBounds[0] + rot[1] * t.minBounds[1] + rot[2] * t.minBounds[2] + tx;
    const fwdY =
      rot[3] * t.minBounds[0] + rot[4] * t.minBounds[1] + rot[5] * t.minBounds[2] + ty;
    const fwdZ =
      rot[6] * t.minBounds[0] + rot[7] * t.minBounds[1] + rot[8] * t.minBounds[2] + tz;

    const inv = invert3(fwd);
    if (!inv) continue;
    // grid = inv * (world - fwdOffset)
    const invX = -(inv[0] * fwdX + inv[1] * fwdY + inv[2] * fwdZ);
    const invY = -(inv[3] * fwdX + inv[4] * fwdY + inv[5] * fwdZ);
    const invZ = -(inv[6] * fwdX + inv[7] * fwdY + inv[8] * fwdZ);

    // 用实际使用体素的包围盒角点更新世界 AABB
    const x0 = used.minX;
    const y0 = used.minY;
    const z0 = used.minZ;
    const x1 = used.maxX + 1;
    const y1 = used.maxY + 1;
    const z1 = used.maxZ + 1;
    for (let ci = 0; ci < 8; ci++) {
      const gxw = ci & 1 ? x1 : x0;
      const gyw = ci & 2 ? y1 : y0;
      const gzw = ci & 4 ? z1 : z0;
      const wx = fwd[0] * gxw + fwd[1] * gyw + fwd[2] * gzw + fwdX;
      const wy = fwd[3] * gxw + fwd[4] * gyw + fwd[5] * gzw + fwdY;
      const wz = fwd[6] * gxw + fwd[7] * gyw + fwd[8] * gzw + fwdZ;
      if (wx < minX) minX = wx;
      if (wy < minY) minY = wy;
      if (wz < minZ) minZ = wz;
      if (wx > maxX) maxX = wx;
      if (wy > maxY) maxY = wy;
      if (wz > maxZ) maxZ = wz;
    }

    sections.push({
      section,
      grid,
      used,
      inv,
      invX,
      invY,
      invZ,
      fwd,
      fwdX,
      fwdY,
      fwdZ,
      normalMat: rot,
      normalScheme:
        opts.normalScheme === 16 ||
        opts.normalScheme === 36 ||
        opts.normalScheme === 64 ||
        opts.normalScheme === 245
          ? opts.normalScheme
          : t.unknown === 2
            ? 36
            : 245,
    });
  }

  if (sections.length === 0) {
    throw new Error('VXL 没有可渲染的 section（全部为空，或所有 HVA 矩阵均为奇异矩阵）');
  }

  return {
    sections,
    centerX: (minX + maxX) / 2,
    centerY: (minY + maxY) / 2,
    centerZ: (minZ + maxZ) / 2,
    minX,
    minY,
    minZ,
    maxX,
    maxY,
    maxZ,
  };
}

// ---------------------------------------------------------------------------
// 画布布局
// ---------------------------------------------------------------------------

interface Layout {
  width: number;
  height: number;
  scale: number;
  padding: number;
  /** 画布中心对应的世界点 */
  centerX: number;
  centerY: number;
  centerZ: number;
}

function computeLayout(
  scene: Scene,
  opts: RenderTuningOptions,
  directions: number[]
): Layout {
  const scale = Math.max(0.05, finiteOr(opts.scale, 1));
  const padding = Math.max(0, Math.round(finiteOr(opts.padding, 2)));
  const pitch = finiteOr(opts.pitch, 30) * DEG;
  let maxAbsX = 0;
  let maxAbsY = 0;
  for (const d of directions) {
    const basis = makeBasis(d, pitch);
    // 世界 AABB 的 8 个角点
    for (let ci = 0; ci < 8; ci++) {
      const wx = ci & 1 ? scene.maxX : scene.minX;
      const wy = ci & 2 ? scene.maxY : scene.minY;
      const wz = ci & 4 ? scene.maxZ : scene.minZ;
      const rx = wx - scene.centerX;
      const ry = wy - scene.centerY;
      const rz = wz - scene.centerZ;
      const vx = rx * basis.rightX + ry * basis.rightY + rz * basis.rightZ;
      const vy = rx * basis.upX + ry * basis.upY + rz * basis.upZ;
      if (Math.abs(vx) > maxAbsX) maxAbsX = Math.abs(vx);
      if (Math.abs(vy) > maxAbsY) maxAbsY = Math.abs(vy);
    }
  }
  const width = Math.max(1, Math.ceil(maxAbsX * 2 * scale) + padding * 2);
  const height = Math.max(1, Math.ceil(maxAbsY * 2 * scale) + padding * 2);
  return {
    width,
    height,
    scale,
    padding,
    centerX: scene.centerX,
    centerY: scene.centerY,
    centerZ: scene.centerZ,
  };
}

// ---------------------------------------------------------------------------
// 光照
// ---------------------------------------------------------------------------

const warnedNormalSchemes = new Set<number>();

function buildNormalShading(
  normalMat: Float64Array,
  basis: ViewBasis,
  scheme: NormalScheme,
  light: [number, number, number],
  ambient: number,
  diffuse: number,
  shadeLevels: number,
  vplBias: number,
  vplScale: number
): { light: Float32Array; sector: Uint8Array } {
  if ((scheme === 16 || scheme === 64) && !warnedNormalSchemes.has(scheme)) {
    warnedNormalSchemes.add(scheme);
    console.warn(
      `[render] normalScheme=${scheme} 的完整法线表尚未收录，暂按 RA2Normals(245) 渲染；拿到 gamemd.exe 的 16/64 表后可直接替换。`
    );
  }
  const isTs = scheme === 36;
  const table = isTs ? TS_NORMALS : RA2_NORMALS;
  const maxNormal = isTs ? 35 : 244;
  const lightFactors = new Float32Array(256);
  const sectors = new Uint8Array(256);
  const lx = light[0];
  const ly = light[1];
  const lz = light[2];
  const { rightX, rightY, rightZ, upX, upY, upZ, camX, camY, camZ } = basis;
  for (let i = 0; i < 256; i++) {
    // 0xFF = “无定义法线”（Voxel.pas:525 明确不参与 MaxNormal），按中性/无光照处理
    if (i === 0xff) {
      lightFactors[i] = 1;
      sectors[i] = 8;
      continue;
    }
    const ni = Math.min(i, maxNormal) * 3;
    const nx = table[ni];
    const ny = table[ni + 1];
    const nz = table[ni + 2];
    // HVA 旋转（法线只受 3×3 旋转影响）
    const wx = normalMat[0] * nx + normalMat[1] * ny + normalMat[2] * nz;
    const wy = normalMat[3] * nx + normalMat[4] * ny + normalMat[5] * nz;
    const wz = normalMat[6] * nx + normalMat[7] * ny + normalMat[8] * nz;
    // 投影到相机空间（正交基，长度保持）
    const vx = wx * rightX + wy * rightY + wz * rightZ;
    const vy = wx * upX + wy * upY + wz * upZ;
    const vz = wx * camX + wy * camY + wz * camZ;
    const dot = vx * lx + vy * ly + vz * lz;
    let f = ambient + diffuse * Math.max(0, dot);
    if (shadeLevels > 1) f = Math.round(f * shadeLevels) / shadeLevels;
    lightFactors[i] = f;
    // VPL sector 只是“受光强度”的 32 档量化；精确的 normal→sector 表待逆向
    sectors[i] = clamp(Math.round(vplBias + vplScale * dot), 0, 31);
  }
  return { light: lightFactors, sector: sectors };
}

// ---------------------------------------------------------------------------
// 光栅化（逐像素 DDA）
// ---------------------------------------------------------------------------

interface SectionTrace {
  grid: VxlVoxelGrid;
  used: UsedBounds;
  baseX: number;
  baseY: number;
  baseZ: number;
  rx: number;
  ry: number;
  rz: number;
  ux: number;
  uy: number;
  uz: number;
  dx: number;
  dy: number;
  dz: number;
  loX: number;
  loY: number;
  loZ: number;
  hiX: number;
  hiY: number;
  hiZ: number;
  maxSteps: number;
  normalLight: Float32Array | null;
  normalSector: Uint8Array | null;
}

function renderDirection(
  scene: Scene,
  layout: Layout,
  direction: number,
  opts: RenderOptions,
  palette: Uint8Array
): RgbaImage {
  const pitch = finiteOr(opts.pitch, 30) * DEG;
  const basis = makeBasis(direction, pitch);
  const shade = opts.shade !== false;
  const ambient = finiteOr(opts.ambient, 0.5);
  const diffuse = finiteOr(opts.diffuse, 0.7);
  const shadeLevels = Math.max(0, Math.round(finiteOr(opts.shadeLevels, 0)));
  const lightRaw = opts.light ?? [-0.45, 0.7, 0.55];
  const light = normalize3(
    finiteOr(lightRaw[0], -0.45),
    finiteOr(lightRaw[1], 0.7),
    finiteOr(lightRaw[2], 0.55)
  );
  // VPL：提供后用 32 档光照查找表替代 Lambert 乘法
  const vpl = shade && opts.vpl ? parseVplLighting(opts.vpl) : null;
  const rawSector = opts.vplSector;
  const vplSectorOverride =
    typeof rawSector === 'number' && Number.isFinite(rawSector)
      ? clamp(Math.round(rawSector), 0, VPL_SECTOR_COUNT - 1)
      : null;
  const vplBias = finiteOr(opts.vplSectorBias, 8);
  const vplScale = finiteOr(opts.vplSectorScale, 8);

  const traces: SectionTrace[] = [];
  for (const sec of scene.sections) {
    const a = sec.inv;
    // 世界相机基 → 网格空间
    const rx = a[0] * basis.rightX + a[1] * basis.rightY + a[2] * basis.rightZ;
    const ry = a[3] * basis.rightX + a[4] * basis.rightY + a[5] * basis.rightZ;
    const rz = a[6] * basis.rightX + a[7] * basis.rightY + a[8] * basis.rightZ;
    const ux = a[0] * basis.upX + a[1] * basis.upY + a[2] * basis.upZ;
    const uy = a[3] * basis.upX + a[4] * basis.upY + a[5] * basis.upZ;
    const uz = a[6] * basis.upX + a[7] * basis.upY + a[8] * basis.upZ;
    const dx = a[0] * basis.camX + a[1] * basis.camY + a[2] * basis.camZ;
    const dy = a[3] * basis.camX + a[4] * basis.camY + a[5] * basis.camZ;
    const dz = a[6] * basis.camX + a[7] * basis.camY + a[8] * basis.camZ;
    // 世界中心 → 网格空间： inv * center + invOffset
    const baseX = a[0] * scene.centerX + a[1] * scene.centerY + a[2] * scene.centerZ + sec.invX;
    const baseY = a[3] * scene.centerX + a[4] * scene.centerY + a[5] * scene.centerZ + sec.invY;
    const baseZ = a[6] * scene.centerX + a[7] * scene.centerY + a[8] * scene.centerZ + sec.invZ;
    const u = sec.used;
    const rangeX = u.maxX - u.minX + 1;
    const rangeY = u.maxY - u.minY + 1;
    const rangeZ = u.maxZ - u.minZ + 1;
    const shading = shade
      ? buildNormalShading(
          sec.normalMat,
          basis,
          sec.normalScheme,
          light,
          ambient,
          diffuse,
          shadeLevels,
          vplBias,
          vplScale
        )
      : null;
    traces.push({
      grid: sec.grid,
      used: u,
      baseX,
      baseY,
      baseZ,
      rx,
      ry,
      rz,
      ux,
      uy,
      uz,
      dx,
      dy,
      dz,
      loX: u.minX,
      loY: u.minY,
      loZ: u.minZ,
      hiX: u.maxX + 1,
      hiY: u.maxY + 1,
      hiZ: u.maxZ + 1,
      maxSteps: (rangeX + rangeY + rangeZ) * 2 + 16,
      normalLight: shading ? shading.light : null,
      normalSector: shading ? shading.sector : null,
    });
  }

  const width = layout.width;
  const height = layout.height;
  const scale = layout.scale;
  const cx = width / 2;
  const cy = height / 2;
  const rgba = new Uint8Array(width * height * 4);

  // 背景
  if (opts.background) {
    const [br, bg, bb] = opts.background;
    for (let i = 0; i < width * height; i++) {
      rgba[i * 4] = br;
      rgba[i * 4 + 1] = bg;
      rgba[i * 4 + 2] = bb;
      rgba[i * 4 + 3] = 255;
    }
  }

  // 调色板 alpha 索引（体素色 0 视作透明）
  const palAlpha = new Uint8Array(256);
  for (let i = 0; i < 256; i++) palAlpha[i] = palette[i * 4 + 3];

  const EPS = 1e-4;
  for (let py = 0; py < height; py++) {
    const vy = -((py + 0.5) - cy) / scale;
    let out = py * width * 4;
    for (let px = 0; px < width; px++, out += 4) {
      const vx = ((px + 0.5) - cx) / scale;
      let bestT = -Infinity;
      let bestColor = -1;
      let bestNormal = 0;
      let bestTrace: SectionTrace | null = null;

      for (let si = 0; si < traces.length; si++) {
        const S = traces[si];
        const ox = S.baseX + S.rx * vx + S.ux * vy;
        const oy = S.baseY + S.ry * vx + S.uy * vy;
        const oz = S.baseZ + S.rz * vx + S.uz * vy;
        const dx = S.dx;
        const dy = S.dy;
        const dz = S.dz;

        // 射线与“已使用体素 AABB”求交，t 为世界参数（正方向朝相机）
        let t0 = -Infinity;
        let t1 = Infinity;
        if (dx === 0) {
          if (ox < S.loX || ox > S.hiX) continue;
        } else {
          let a = (S.loX - ox) / dx;
          let b = (S.hiX - ox) / dx;
          if (a > b) {
            const tmp = a;
            a = b;
            b = tmp;
          }
          if (a > t0) t0 = a;
          if (b < t1) t1 = b;
        }
        if (dy === 0) {
          if (oy < S.loY || oy > S.hiY) continue;
        } else {
          let a = (S.loY - oy) / dy;
          let b = (S.hiY - oy) / dy;
          if (a > b) {
            const tmp = a;
            a = b;
            b = tmp;
          }
          if (a > t0) t0 = a;
          if (b < t1) t1 = b;
        }
        if (dz === 0) {
          if (oz < S.loZ || oz > S.hiZ) continue;
        } else {
          let a = (S.loZ - oz) / dz;
          let b = (S.hiZ - oz) / dz;
          if (a > b) {
            const tmp = a;
            a = b;
            b = tmp;
          }
          if (a > t0) t0 = a;
          if (b < t1) t1 = b;
        }
        if (!(t0 <= t1)) continue;

        // 从靠近相机的一端（t1）开始反向步进
        const tStart = t1 - EPS;
        const px0 = ox + dx * tStart;
        const py0 = oy + dy * tStart;
        const pz0 = oz + dz * tStart;
        let cX = Math.floor(px0);
        let cY = Math.floor(py0);
        let cZ = Math.floor(pz0);
        if (cX < S.loX) cX = S.loX;
        else if (cX > S.hiX - 1) cX = S.hiX - 1;
        if (cY < S.loY) cY = S.loY;
        else if (cY > S.hiY - 1) cY = S.hiY - 1;
        if (cZ < S.loZ) cZ = S.loZ;
        else if (cZ > S.hiZ - 1) cZ = S.hiZ - 1;

        // DDA：p(s) = p0 - d*s，s 单位 = 世界 t
        const stepX = dx > 0 ? -1 : dx < 0 ? 1 : 0;
        const stepY = dy > 0 ? -1 : dy < 0 ? 1 : 0;
        const stepZ = dz > 0 ? -1 : dz < 0 ? 1 : 0;
        let tMaxX = dx !== 0 ? (px0 - (dx > 0 ? cX : cX + 1)) / dx : Infinity;
        let tMaxY = dy !== 0 ? (py0 - (dy > 0 ? cY : cY + 1)) / dy : Infinity;
        let tMaxZ = dz !== 0 ? (pz0 - (dz > 0 ? cZ : cZ + 1)) / dz : Infinity;
        const tDeltaX = dx !== 0 ? 1 / Math.abs(dx) : Infinity;
        const tDeltaY = dy !== 0 ? 1 / Math.abs(dy) : Infinity;
        const tDeltaZ = dz !== 0 ? 1 / Math.abs(dz) : Infinity;
        let s = 0;
        const span = t1 - t0 + 1e-3;
        const xSize = S.grid.xSize;
        const ySize = S.grid.ySize;
        const used = S.grid.used;
        const colours = S.grid.colours;
        const normals = S.grid.normals;
        const mLoX = S.loX;
        const mHiX = S.hiX;
        const mLoY = S.loY;
        const mHiY = S.hiY;
        const mLoZ = S.loZ;
        const mHiZ = S.hiZ;
        const maxSteps = S.maxSteps;
        let hit = false;
        let hitColor = 0;
        let hitNormal = 0;
        let hitT = 0;

        for (let step = 0; step < maxSteps; step++) {
          if (cX < mLoX || cX >= mHiX || cY < mLoY || cY >= mHiY || cZ < mLoZ || cZ >= mHiZ) {
            break;
          }
          const gi = (cZ * ySize + cY) * xSize + cX;
          if (used[gi]) {
            const col = colours[gi];
            if (palAlpha[col] !== 0) {
              hit = true;
              hitColor = col;
              hitNormal = normals[gi];
              hitT = t1 - s;
              break;
            }
          }
          // 前进到下一格
          if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
            s = tMaxX;
            tMaxX += tDeltaX;
            cX += stepX;
          } else if (tMaxY <= tMaxZ) {
            s = tMaxY;
            tMaxY += tDeltaY;
            cY += stepY;
          } else {
            s = tMaxZ;
            tMaxZ += tDeltaZ;
            cZ += stepZ;
          }
          if (s > span) break;
        }

        if (hit && hitT > bestT) {
          bestT = hitT;
          bestColor = hitColor;
          bestNormal = hitNormal;
          bestTrace = S;
        }
      }

      if (bestColor >= 0 && bestTrace) {
        if (vpl) {
          // VPL：normal → sector → 重映射表 → VPL 调色板（表内已是明暗后的颜色）
          const sector =
            vplSectorOverride !== null
              ? vplSectorOverride
              : bestTrace.normalSector
                ? bestTrace.normalSector[bestNormal]
                : 0;
          const outIdx = vpl.remap[sector * VPL_SECTOR_SIZE + bestColor];
          if (outIdx === 0) {
            // 表内映射到索引 0：按 RA2 约定视为透明
            if (!opts.background) {
              rgba[out] = 0;
              rgba[out + 1] = 0;
              rgba[out + 2] = 0;
              rgba[out + 3] = 0;
            }
          } else {
            const q = outIdx * 3;
            rgba[out] = vpl.palette[q];
            rgba[out + 1] = vpl.palette[q + 1];
            rgba[out + 2] = vpl.palette[q + 2];
            rgba[out + 3] = 255;
          }
        } else {
          const p = bestColor * 4;
          const f = bestTrace.normalLight ? bestTrace.normalLight[bestNormal] : 1;
          const r = palette[p] * f;
          const g = palette[p + 1] * f;
          const b = palette[p + 2] * f;
          rgba[out] = r > 255 ? 255 : r < 0 ? 0 : r | 0;
          rgba[out + 1] = g > 255 ? 255 : g < 0 ? 0 : g | 0;
          rgba[out + 2] = b > 255 ? 255 : b < 0 ? 0 : b | 0;
          rgba[out + 3] = 255;
        }
      } else if (!opts.background) {
        rgba[out] = 0;
        rgba[out + 1] = 0;
        rgba[out + 2] = 0;
        rgba[out + 3] = 0;
      }
    }
  }

  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// 公开 API
// ---------------------------------------------------------------------------

/**
 * 渲染单个方向。
 *
 * @example
 * const img = renderVxlView(vxl, { direction: 0, hva, hvaFrame: 0, palette, scale: 2 });
 */
export function renderVxlView(vxl: Vxl, opts: RenderViewOptions): RgbaImage {
  const palette = ensureRgbaPalette(opts.palette);
  const direction = Math.round(finiteOr(opts.direction, 0));
  const matrices = resolveFrameMatrices(opts.hva, opts.hvaFrame, opts.frame);
  const scene = buildScene(vxl, opts.hva ?? null, matrices, opts);
  const directions = opts.sharedLayout === false ? [direction] : [0, 1, 2, 3, 4, 5, 6, 7];
  const layout = computeLayout(scene, opts, directions);
  return renderDirection(scene, layout, direction, opts, palette);
}

/** 任务约定签名：renderVxl(vxl, hva, { direction, palette, hvaFrame, ... }) */
export function renderVxl(vxl: Vxl, hva: Hva | null, opts: RenderOptions): RgbaImage {
  return renderVxlView(vxl, { ...opts, hva: opts.hva ?? hva });
}

/**
 * 一次渲染 8 个方向（0..7 = S,SW,W,NW,N,NE,E,SE）。
 * 所有帧共用同一画布尺寸与模型中心，直接喂给 imagesToShp 即可。
 */
export function renderVxlDirections(
  vxl: Vxl,
  opts: RenderDirectionsOptions = {}
): RgbaDirectionFrame[] {
  const palette = ensureRgbaPalette(opts.palette);
  const matrices = resolveFrameMatrices(opts.hva, opts.hvaFrame, opts.frame);
  const scene = buildScene(vxl, opts.hva ?? null, matrices, opts);
  const layout = computeLayout(scene, opts, [0, 1, 2, 3, 4, 5, 6, 7]);
  const frames: RgbaDirectionFrame[] = [];
  for (let d = 0; d < 8; d++) {
    const image = renderDirection(scene, layout, d, { ...opts, direction: d }, palette);
    frames.push({ direction: d, name: DIRECTION_NAMES[d], ...image });
  }
  return frames;
}

/**
 * 任务约定签名：renderAllDirections(vxl, hva, frame, palette) → RgbaImage[8]
 */
export function renderAllDirections(
  vxl: Vxl,
  hva: Hva | null,
  frame: number,
  palette: Uint8Array,
  opts: RenderTuningOptions & { shade?: boolean } = {}
): RgbaImage[] {
  return renderVxlDirections(vxl, {
    ...opts,
    hva,
    hvaFrame: frame,
    palette,
  }).map((f) => ({ width: f.width, height: f.height, rgba: f.rgba }));
}

export interface RenderVplSectorOptions extends RenderDirectionsOptions {
  /** 观察方向，默认 0（S） */
  direction?: number;
  /** 要渲染的 sector 列表，默认 0..31 全量 */
  sectors?: number[];
}

/**
 * VPL 光照表预览：固定一个观察方向，一次渲染多个 sector（默认 32 个）。
 * 返回的每帧带 sector / direction 元数据，便于 UI 做亮度滑条或 32 档对比图。
 * 需要提供 opts.vpl（否则 sector 无意义，会抛错）。
 */
export function renderVxlVplSectors(
  vxl: Vxl,
  opts: RenderVplSectorOptions = {}
): RgbaSectorFrame[] {
  if (!opts.vpl) throw new Error('renderVxlVplSectors 需要 opts.vpl（VPL 光照表）');
  const direction = Math.round(finiteOr(opts.direction, 0));
  const list =
    opts.sectors && opts.sectors.length > 0
      ? opts.sectors
      : Array.from({ length: VPL_SECTOR_COUNT }, (_, i) => i);
  return list.map((raw) => {
    const sector = clamp(Math.round(finiteOr(raw, 0)), 0, VPL_SECTOR_COUNT - 1);
    const image = renderVxlView(vxl, { ...opts, direction, vplSector: sector });
    return { direction, sector, width: image.width, height: image.height, rgba: image.rgba };
  });
}
