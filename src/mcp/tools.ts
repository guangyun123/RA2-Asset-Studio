/**
 * MCP 工具注册表：工具定义（JSON Schema）与分发。
 */
import { editHandlers } from './handlers/edit';
import { inspectHandlers } from './handlers/inspect';
import { mixHandlers } from './handlers/mix';
import { extraHandlers } from './handlers/extra';
import { csfHandlers } from './handlers/csf';
import { renderHandlers } from './handlers/render';
import { ToolHandler, ToolResult, errorMessage, fail } from './util';

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
  handler: ToolHandler;
}

const PATH_DESC = '文件路径：绝对路径，或相对项目根目录的相对路径';
const OUT_DESC = '输出路径（相对项目根目录或绝对路径）；省略时写入 out/mcp/';
const PALETTE_DESC = '调色板 .pal 路径；省略时用项目内置 unittem.pal';

function obj(properties: Record<string, unknown>, required: string[] = [], additionalProperties = false) {
  return { type: 'object' as const, properties, required, additionalProperties };
}

const defs: Array<Omit<ToolDefinition, 'handler'> & { handler: ToolHandler }> = [
  // -------------------------------------------------------------------------
  // AI 会话历史（跨会话回忆）
  // -------------------------------------------------------------------------
  {
    name: 'list_sessions',
    description:
      '列出历史 AI 会话（标题、时间、消息数）。' +
      '用于「上次我们聊到哪了」「我之前问过什么」这类需要回忆历史的问题。' +
      '拿到 id 后用 read_session 读具体内容。',
    inputSchema: obj({
      limit: { type: 'integer', description: '最多返回几条，默认 10', minimum: 1, maximum: 50 },
    }, []),
    handler: inspectHandlers.list_sessions,
  },
  {
    name: 'read_session',
    description:
      '读取某个历史会话的完整消息。先用 list_sessions 拿 id。' +
      '可选 keyword 只返回包含该关键词的消息（节省上下文）。',
    inputSchema: obj({
      id: { type: 'string', description: '会话 id（来自 list_sessions）' },
      keyword: { type: 'string', description: '可选：只返回含此关键词的消息' },
      limit: { type: 'integer', description: '最多返回几条消息，默认 40', minimum: 1, maximum: 200 },
    }, ['id']),
    handler: inspectHandlers.read_session,
  },
  // -------------------------------------------------------------------------
  // 读取 / 浏览
  // -------------------------------------------------------------------------
  {
    name: 'list_samples',
    description:
      '扫描项目目录和红警2/Mental Omega 游戏目录，列出 shp/vxl/hva/pal/mix/vpl 素材文件。' +
      '返回绝对路径、大小和分类统计。可传 dir 只扫某个目录，或 kind 过滤类型（如 "shp,vxl"）。',
    inputSchema: obj(
      {
        dir: { type: 'string', description: '只扫描这个目录（绝对路径或相对项目根）；省略则扫描默认样本目录与游戏目录' },
        kind: { type: 'string', description: '素材类型过滤，逗号分隔：shp,vxl,hva,pal,mix,vpl' },
        limitPerKind: { type: 'integer', description: '每类最多返回条数，默认 400', minimum: 1, maximum: 2000 },
      },
      []
    ),
    handler: inspectHandlers.list_samples,
  },
  {
    name: 'read_shp_info',
    description:
      '读取 SHP 文件信息：画布尺寸、帧数、每帧偏移/尺寸/压缩方式/透明色/数据偏移。' +
      'SHP 是红警2的 2D 序列帧格式（步兵/建筑动画等）。',
    inputSchema: obj({ path: { type: 'string', description: PATH_DESC } }, ['path']),
    handler: inspectHandlers.read_shp_info,
  },
  {
    name: 'read_vxl_info',
    description:
      '读取 VXL 体素模型信息：section 数量/名称、各节尺寸（x/y/z）、体素数、包围盒与变换矩阵。' +
      'VXL 是红警2的 3D 体素格式（车辆/飞艇等）。',
    inputSchema: obj({ path: { type: 'string', description: PATH_DESC } }, ['path']),
    handler: inspectHandlers.read_vxl_info,
  },
  {
    name: 'read_hva_info',
    description:
      '读取 HVA 动画信息：帧数、section 名称、每帧每节的 3×4 变换矩阵。' +
      'HVA 用于给 VXL 的 section 做动画（炮塔转向、履带等）。',
    inputSchema: obj(
      {
        path: { type: 'string', description: PATH_DESC },
        maxFrames: { type: 'integer', description: '最多返回多少帧的矩阵（默认 100）', minimum: 1, maximum: 1000 },
      },
      ['path']
    ),
    handler: inspectHandlers.read_hva_info,
  },
  {
    name: 'read_pal_info',
    description: '读取 Westwood PAL 调色板：返回 256 个颜色的 6 位与 8 位 RGB 值。',
    inputSchema: obj({ path: { type: 'string', description: PATH_DESC } }, ['path']),
    handler: inspectHandlers.read_pal_info,
  },

  // -------------------------------------------------------------------------
  // 渲染 / 预览
  // -------------------------------------------------------------------------
  {
    name: 'render_shp_frame',
    description:
      '把 SHP 的某一帧渲染成 PNG（索引 0 透明），返回文件路径并默认内联图片。' +
      '这是检查 SHP 内容最直接的方式。',
    inputSchema: obj(
      {
        path: { type: 'string', description: PATH_DESC },
        index: { type: 'integer', description: '帧索引，从 0 开始，默认 0', minimum: 0 },
        palette: { type: 'string', description: PALETTE_DESC },
        outPath: { type: 'string', description: OUT_DESC },
        inline: { type: 'boolean', description: '是否在响应里内联 PNG（默认 true，便于直接看图）' },
      },
      ['path']
    ),
    handler: renderHandlers.render_shp_frame,
  },
  {
    name: 'shp_export_frames',
    description: '把 SHP 所有帧导出为 PNG 序列（默认 out/mcp/<文件名>_frames/），返回每个文件路径。',
    inputSchema: obj(
      {
        path: { type: 'string', description: PATH_DESC },
        outDir: { type: 'string', description: '输出目录（省略时 out/mcp/<文件名>_frames/）' },
        palette: { type: 'string', description: PALETTE_DESC },
      },
      ['path']
    ),
    handler: renderHandlers.shp_export_frames,
  },
  {
    name: 'render_vxl_view',
    description:
      '把 VXL 体素模型渲染成单方向 PNG（可配合 HVA 动画帧）。方向：0=S,1=SW,2=W,3=NW,4=N,5=NE,6=E,7=SE。' +
      '默认内联图片。优先调用 src/engine/render.ts；若该模块尚未就绪会用内置近似渲染并给出 warnings。',
    inputSchema: obj(
      {
        path: { type: 'string', description: PATH_DESC },
        direction: { type: 'integer', description: '方向 0-7（默认 0 = S）', minimum: 0, maximum: 7 },
        hvaPath: { type: 'string', description: '可选：HVA 动画文件路径（参数名 hvaPath，兼容旧名 hva）' },
        hvaFrame: { type: 'integer', description: 'HVA 帧索引（默认 0）', minimum: 0 },
        palette: { type: 'string', description: PALETTE_DESC },
        scale: { type: 'integer', description: '放大倍数 1-8（默认 1）', minimum: 1, maximum: 8 },
        outPath: { type: 'string', description: OUT_DESC },
        inline: { type: 'boolean', description: '是否内联 PNG（默认 true）' },
      },
      ['path']
    ),
    handler: renderHandlers.render_vxl_view,
  },
  {
    name: 'render_vxl_8dirs',
    description:
      '把 VXL 渲染成 8 个方向的 PNG（顺序 S, SW, W, NW, N, NE, E, SE），默认输出到 out/mcp/<文件名>_8dirs/。' +
      '这是制作车辆 SHP 前检查模型各角度轮廓的关键工具。',
    inputSchema: obj(
      {
        path: { type: 'string', description: PATH_DESC },
        hvaPath: { type: 'string', description: '可选：HVA 动画文件路径（参数名 hvaPath，兼容旧名 hva）' },
        hvaFrame: { type: 'integer', description: 'HVA 帧索引（默认 0）', minimum: 0 },
        palette: { type: 'string', description: PALETTE_DESC },
        outDir: { type: 'string', description: '输出目录（省略时 out/mcp/<文件名>_8dirs/）' },
        scale: { type: 'integer', description: '放大倍数 1-8（默认 1）', minimum: 1, maximum: 8 },
        inline: { type: 'boolean', description: '是否内联 8 张图（默认 false，避免响应过大）' },
      },
      ['path']
    ),
    handler: renderHandlers.render_vxl_8dirs,
  },
  {
    name: 'vxl_to_shp',
    description:
      '把 VXL 体素模型（可带 HVA 动画帧）渲染成 8 方向 SHP，默认输出 out/mcp/<文件名>_8dirs.shp。' +
      '优先调用 src/engine/sprite.ts 的 renderVxlToShp；未就绪时用内置渲染 + 调色板量化。',
    inputSchema: obj(
      {
        vxlPath: { type: 'string', description: 'VXL 文件路径' },
        hvaPath: { type: 'string', description: '可选：HVA 文件路径（动画帧）' },
        palettePath: { type: 'string', description: PALETTE_DESC },
        outPath: { type: 'string', description: '输出 SHP 路径（省略时 out/mcp/<文件名>_8dirs.shp）' },
        frame: { type: 'integer', description: 'HVA 帧索引（默认 0）', minimum: 0 },
        scale: { type: 'integer', description: '放大倍数 1-8（默认 1）', minimum: 1, maximum: 8 },
      },
      ['vxlPath']
    ),
    handler: renderHandlers.vxl_to_shp,
  },
  {
    name: 'render_turntable',
    description:
      '把 VXL 渲染成转台序列（多角度 PNG），用于评估模型 360° 外观；默认 8 帧输出到 out/mcp/<文件名>_turntable/。',
    inputSchema: obj(
      {
        vxlPath: { type: 'string', description: 'VXL 文件路径' },
        outDir: { type: 'string', description: '输出目录（省略时 out/mcp/<文件名>_turntable/）' },
        frames: { type: 'integer', description: '帧数 1-64（默认 8）', minimum: 1, maximum: 64 },
        hvaPath: { type: 'string', description: '可选：HVA 动画文件路径（参数名 hvaPath，兼容旧名 hva）' },
        hvaFrame: { type: 'integer', description: 'HVA 帧索引（默认 0）', minimum: 0 },
        palette: { type: 'string', description: PALETTE_DESC },
        scale: { type: 'integer', description: '放大倍数 1-8（默认 1）', minimum: 1, maximum: 8 },
      },
      ['vxlPath']
    ),
    handler: renderHandlers.render_turntable,
  },
  {
    name: 'sprite_sheet',
    description:
      '把一组图像或 SHP 拼成一张雪碧图 PNG（默认 out/mcp/sheet.png）。' +
      '传 pngDir（目录内 PNG/BMP/TGA/PCX 按文件名排序）或 shpPath（按帧顺序）。',
    inputSchema: obj(
      {
        pngDir: { type: 'string', description: '图片目录（与 shpPath 二选一）' },
        shpPath: { type: 'string', description: 'SHP 文件路径（与 pngDir 二选一）' },
        outPath: { type: 'string', description: OUT_DESC },
        cols: { type: 'integer', description: '列数（默认 ceil(sqrt(帧数))）', minimum: 1, maximum: 64 },
        palette: { type: 'string', description: 'SHP 模式下使用的调色板' },
      },
      []
    ),
    handler: renderHandlers.sprite_sheet,
  },

  // -------------------------------------------------------------------------
  // 编辑 / 创作
  // -------------------------------------------------------------------------
  {
    name: 'vxl_create',
    description:
      '新建空 VXL 体素模型（默认单 section "Body"），尺寸 width×height×depth（每维 1-255）。' +
      '创建后用 vxl_edit 的 setVoxel/fillBox 写体素，再用 render_vxl_8dirs 预览或 vxl_to_shp 转 SHP。',
    inputSchema: obj(
      {
        outPath: { type: 'string', description: '输出 VXL 路径（省略时 out/mcp/new-model.vxl）' },
        width: { type: 'integer', description: 'X 尺寸（1-255）', minimum: 1, maximum: 255 },
        height: { type: 'integer', description: 'Y 尺寸（1-255）', minimum: 1, maximum: 255 },
        depth: { type: 'integer', description: 'Z 尺寸（高度轴，1-255）', minimum: 1, maximum: 255 },
        name: { type: 'string', description: 'section 名称（默认 Body）' },
      },
      ['width', 'height', 'depth']
    ),
    handler: editHandlers.vxl_create,
  },
  {
    name: 'vxl_grid',
    description:
      '读取 VXL 某 section 的体素网格（used/colours/normals 的 Base64），用于程序化检查或编辑前读取。',
    inputSchema: obj(
      {
        path: { type: 'string', description: PATH_DESC },
        section: { type: 'integer', description: 'section 索引（默认 0）', minimum: 0 },
      },
      ['path']
    ),
    handler: editHandlers.vxl_grid,
  },
  {
    name: 'vxl_edit',
    description:
      '批量编辑 VXL 体素并保存（原子）。ops 支持：' +
      'setVoxel{section,x,y,z,colour,normal}、clearVoxel{section,x,y,z}、' +
      'fillBox{section,x0,y0,z0,x1,y1,z1,colour,normal}、addSection{name,x,y,z}、' +
      'deleteSection{section}、renameSection{section,name}、setPaletteRemap{start,end}。',
    inputSchema: obj(
      {
        path: { type: 'string', description: PATH_DESC },
        ops: { type: 'array', description: '编辑操作数组', items: { type: 'object' } },
      },
      ['path', 'ops']
    ),
    handler: editHandlers.vxl_edit,
  },
  {
    name: 'shp_create',
    description: '新建空 SHP 文件（所有像素为透明索引 0），画布 width×height、frameCount 帧。',
    inputSchema: obj(
      {
        outPath: { type: 'string', description: '输出 SHP 路径（省略时 out/mcp/new.shp）' },
        width: { type: 'integer', description: '画布宽（1-4096）', minimum: 1, maximum: 4096 },
        height: { type: 'integer', description: '画布高（1-4096）', minimum: 1, maximum: 4096 },
        frameCount: { type: 'integer', description: '帧数（默认 1，最多 1000）', minimum: 1, maximum: 1000 },
        compression: { type: 'integer', description: '压缩方式 0/1/2/3（默认 3 = RLE-Zero）', minimum: 0, maximum: 3 },
      },
      ['outPath', 'width', 'height']
    ),
    handler: editHandlers.shp_create,
  },
  {
    name: 'shp_set_pixels',
    description:
      '直接写入 SHP 某帧的像素（每像素 1 字节调色板索引）。pixelsBase64 是 width×height 字节的 Base64，' +
      '长度必须等于帧宽×帧高；索引 0 为透明。适合 AI 程序化绘制后一次性写入。',
    inputSchema: obj(
      {
        path: { type: 'string', description: PATH_DESC },
        index: { type: 'integer', description: '帧索引（默认 0）', minimum: 0 },
        pixelsBase64: { type: 'string', description: '调色板索引像素的 Base64（宽×高字节）' },
      },
      ['path', 'pixelsBase64']
    ),
    handler: editHandlers.shp_set_pixels,
  },
  {
    name: 'shp_draw_rect',
    description: '在 SHP 某帧上画一个实心矩形（超出帧边界的部分自动裁剪）。',
    inputSchema: obj(
      {
        path: { type: 'string', description: PATH_DESC },
        frame: { type: 'integer', description: '帧索引（默认 0）', minimum: 0 },
        x: { type: 'integer', description: '左上角 x', minimum: 0 },
        y: { type: 'integer', description: '左上角 y', minimum: 0 },
        w: { type: 'integer', description: '宽（>=1）', minimum: 1 },
        h: { type: 'integer', description: '高（>=1）', minimum: 1 },
        colorIndex: { type: 'integer', description: '调色板索引 0-255（0 为透明）', minimum: 0, maximum: 255 },
      },
      ['path', 'x', 'y', 'w', 'h', 'colorIndex']
    ),
    handler: editHandlers.shp_draw_rect,
  },
  {
    name: 'shp_import_png',
    description:
      '把 PNG（以及 BMP/TGA/PCX，取决于 src/formats/image.ts 是否就绪）转换为单帧 SHP。' +
      '不给 palettePath 时：官方 shp-io 会自动生成调色板，内置实现用项目默认调色板量化。',
    inputSchema: obj(
      {
        imagePath: { type: 'string', description: '输入图片路径' },
        palettePath: { type: 'string', description: '可选：调色板 .pal 路径' },
        outPath: { type: 'string', description: '输出 SHP 路径（省略时 out/mcp/<图片名>.shp）' },
        compression: { type: 'integer', description: '压缩方式 0/1/2/3（默认 3）', minimum: 0, maximum: 3 },
      },
      ['imagePath']
    ),
    handler: editHandlers.shp_import_png,
  },
  {
    name: 'pal_set_color',
    description:
      '修改 PAL 调色板的某个颜色（索引 0-255）。文件不存在时会新建一个全空调色板。' +
      'range 默认 auto：分量 >63 视为 8 位，否则视为 6 位（Westwood 原生）。',
    inputSchema: obj(
      {
        path: { type: 'string', description: PATH_DESC },
        index: { type: 'integer', description: '颜色索引 0-255', minimum: 0, maximum: 255 },
        r: { type: 'integer', description: '红色分量', minimum: 0, maximum: 255 },
        g: { type: 'integer', description: '绿色分量', minimum: 0, maximum: 255 },
        b: { type: 'integer', description: '蓝色分量', minimum: 0, maximum: 255 },
        range: { type: 'string', description: 'auto / 6bit / 8bit（默认 auto）', enum: ['auto', '6bit', '8bit'] },
      },
      ['path', 'index', 'r', 'g', 'b']
    ),
    handler: editHandlers.pal_set_color,
  },

  // -------------------------------------------------------------------------
  // MIX
  // -------------------------------------------------------------------------
  {
    name: 'mix_list',
    description:
      '列出 MIX 容器内的文件索引（id/偏移/大小）。优先使用 src/formats/mix.ts；未就绪时用内置明文索引解析，' +
      '加密 MIX 会返回明确错误。',
    inputSchema: obj(
      {
        path: { type: 'string', description: PATH_DESC },
        limit: { type: 'integer', description: '最多返回条数（默认 2000）', minimum: 1, maximum: 65535 },
      },
      ['path']
    ),
    handler: mixHandlers.mix_list,
  },
  {
    name: 'mix_extract',
    description:
      '解包 MIX 容器到目录（默认 out/mcp/<mix名>_extracted/）。filter 支持 id 十六进制前缀或 #序号，' +
      '例如 "#0,3f2a"。默认最多 1000 个文件 / 512MB，超过需 force:true。',
    inputSchema: obj(
      {
        path: { type: 'string', description: PATH_DESC },
        outDir: { type: 'string', description: '输出目录（省略时 out/mcp/<mix名>_extracted/）' },
        filter: { type: 'string', description: '过滤：id 十六进制前缀（可逗号分隔）或 #序号' },
        maxFiles: { type: 'integer', description: '最多解包文件数（默认 1000）', minimum: 1, maximum: 65535 },
        maxBytes: { type: 'integer', description: '解包总字节上限（默认 512MB）', minimum: 1 },
        force: { type: 'boolean', description: '忽略数量/体积上限（默认 false）' },
      },
      ['path']
    ),
    handler: mixHandlers.mix_extract,
  },
  // -------------------------------------------------------------------------
  // 补齐（对齐 REST API 已有能力）
  // -------------------------------------------------------------------------
  {
    name: 'hva_save',
    description:
      '保存 HVA 动画：完整给出 sectionNames 与 frames（每帧每个 section 12 个数字的 3×4 矩阵）。' +
      '会做严格校验（数量必须与 section 名一致），可用于修改矩阵后写回，或从零构造动画。',
    inputSchema: obj(
      {
        path: { type: 'string', description: '要写入的 .hva 路径（不存在会新建）' },
        sectionNames: { type: 'array', items: { type: 'string' }, description: 'section 名数组，必须与 VXL 完全一致' },
        frames: {
          type: 'array',
          description: '帧数组；每项 { matrices: number[][] }，matrices 长度 = section 数，每项 12 个数字',
          items: { type: 'object' },
        },
      },
      ['path', 'sectionNames', 'frames']
    ),
    handler: extraHandlers.hva_save,
  },
  {
    name: 'hva_export',
    description:
      '从 VXL 生成配套 HVA（1 帧单位矩阵，section 名自动取自 VXL）。' +
      '游戏要求 .vxl 与 .hva 成对存在，缺 HVA 模型不显示。',
    inputSchema: obj(
      {
        vxlPath: { type: 'string', description: PATH_DESC },
        outPath: { type: 'string', description: OUT_DESC },
        frameCount: { type: 'integer', description: '帧数（默认 1）', minimum: 1, maximum: 512 },
      },
      ['vxlPath']
    ),
    handler: extraHandlers.hva_export,
  },
  {
    name: 'art_ini',
    description:
      '生成 art(md).ini 的单位配置段：Voxel=yes / Remapable / TurretOffset / PrimaryFireFLH / Cameo / DamageFireOffset。' +
      '可传 vxlPath 自动读取 section 名做注释，autoDamageFire=true 时按包围盒估算受损火焰位置。',
    inputSchema: obj(
      {
        imageId: { type: 'string', description: '单位/图像 ID（字母数字下划线），也是 art 段名' },
        vxlPath: { type: 'string', description: '可选：VXL 路径（读取 section 名与包围盒）' },
        turret: { type: 'boolean', description: '是否是有炮塔单位（会额外提示 TUR/BARL 文件）' },
        remapable: { type: 'boolean', description: '是否写 Remapable=yes（默认 true）' },
        turretOffset: { type: 'integer', description: '炮塔前移（leptons，256=1格）' },
        primaryFireFLH: { type: 'array', items: { type: 'number' }, description: '主武器开火点 [X,Y,Z]（leptons）' },
        cameoPCX: { type: 'string', description: '建造栏图标（Ares 扩展 PCX）' },
        altCameoPCX: { type: 'string', description: '升级版图标' },
        autoDamageFire: { type: 'boolean', description: '按 VXL 包围盒估算 DamageFireOffset0~3' },
        damageFireOffsets: { type: 'array', description: '显式指定受损火焰位置 [[x,y],…]' },
        outPath: { type: 'string', description: '可选：写文件路径；省略则只返回文本' },
      },
      ['imageId']
    ),
    handler: extraHandlers.art_ini,
  },
  {
    name: 'render_vxl_anim',
    description:
      'VXL + HVA → 每一帧动画 × 8 方向 → 一个 SHP（帧顺序：方向优先）。' +
      '与 vxl_to_shp（单帧）不同，这里会遍历 HVA 全部帧，用于导出带动画的单位素材。',
    inputSchema: obj(
      {
        path: { type: 'string', description: 'VXL 路径' },
        hvaPath: { type: 'string', description: 'HVA 路径（动画数据）' },
        palettePath: { type: 'string', description: PALETTE_DESC },
        scale: { type: 'integer', description: '放大倍数（1=原始尺寸）', minimum: 1, maximum: 8 },
        frameCount: { type: 'integer', description: '渲染帧数（默认 HVA 全部帧）', minimum: 1, maximum: 512 },
        outPath: { type: 'string', description: OUT_DESC },
      },
      ['path', 'hvaPath']
    ),
    handler: extraHandlers.render_vxl_anim,
  },
  {
    name: 'mix_create',
    description:
      '打包新 MIX 容器：files 传 [{name, path}]，工具读取本地文件写入 MIX 索引。' +
      '默认写入 local mix database（原名单），方便游戏与解包工具识别。',
    inputSchema: obj(
      {
        outPath: { type: 'string', description: '输出 .mix 路径（默认 out/mcp/packed.mix）' },
        files: {
          type: 'array',
          description: '文件列表：[{ name: "文件名（含扩展名）", path: "本地路径" }]',
          items: { type: 'object' },
        },
        includeLmd: { type: 'boolean', description: '是否写 local mix database（默认 true）' },
        checksum: { type: 'boolean', description: '是否加校验和（默认 false）' },
      },
      ['files']
    ),
    handler: extraHandlers.mix_create,
  },
  {
    name: 'vxl_save_as',
    description:
      'VXL 另存为：可顺带转换 tailer 变体（compact 92B / standard 104B）。' +
      '原版游戏全部是 compact，导出给游戏用请保持 compact。',
    inputSchema: obj(
      {
        path: { type: 'string', description: '源 VXL 路径' },
        outPath: { type: 'string', description: '输出路径（默认 out/mcp/<原名>.vxl）' },
        tailerVariant: { type: 'string', enum: ['compact', 'standard'], description: '目标 tailer 变体' },
      },
      ['path']
    ),
    handler: extraHandlers.vxl_save_as,
  },
  {
    name: 'tmp_render',
    description: '解析 RA2 TMP 地形文件并把某一块渲染成 PNG（像素是菱形裁剪的 900 像素，需要地形调色板）。',
    inputSchema: obj(
      {
        path: { type: 'string', description: 'TMP 文件路径（.tem/.sno/.urb/.des/.lun）' },
        outPath: { type: 'string', description: OUT_DESC },
        tile: { type: 'integer', description: '第几块图块（默认 0）' },
        palettePath: { type: 'string', description: '地形调色板（默认 test/fixtures/unittem.pal；雪地用 ISOSNO.PAL）' },
      },
      ['path']
    ),
    handler: extraHandlers.tmp_render,
  },
  {
    name: 'tmp_make',
    description:
      '【实验性】把一张图片做成 RA2 地形图块（TMP）。流程：缩放 60×30 → 量化到地形调色板 → 菱形裁剪（900 像素）→ 写出 .tem/.sno。已游戏内实测（打包成 expandmo99.mix 后雪地地图正常显示）。注意：调色板必须与目标场景匹配（雪地用 ISOSNO.PAL）。',
    inputSchema: obj(
      {
        imagePath: { type: 'string', description: '源图片路径（PNG/BMP/TGA/PCX）' },
        outPath: { type: 'string', description: '输出路径（默认 out/mcp/<原名>.tem）' },
        theater: { type: 'string', enum: ['temperate', 'snow', 'desert', 'urban', 'urbannight', 'lunar'], description: '目标场景，决定调色板（默认 temperate）' },
        palettePath: { type: 'string', description: '手动指定调色板（覆盖 theater）' },
        height: { type: 'integer', description: '地形高度 0-255（默认 0）' },
        landType: { type: 'integer', description: '地表类型（默认 13 = 平地）' },
        slopeType: { type: 'integer', description: '斜坡类型（默认 0 = 平）' },
      },
      ['imagePath']
    ),
    handler: extraHandlers.tmp_make,
  },
  {
    name: 'pal_anim_to_shp',
    description:
      '把调色板动画「烘」成 SHP 多帧（原版引擎没有调色板循环，只能这样做）。对输入 SHP 的每一帧，按动画色带平移索引 steps 次，输出 原帧0的N步 → 原帧1的N步…。',
    inputSchema: obj(
      {
        path: { type: 'string', description: '源 SHP 路径' },
        animations: { type: 'array', description: '动画数组：[{start,length,speedMs,direction}]，direction 可为 forward/reverse/pingpong' },
        steps: { type: 'integer', description: '每帧生成的步数（默认 = 色带长度）' },
        palettePath: { type: 'string', description: '调色板路径（可选）' },
        outPath: { type: 'string', description: OUT_DESC },
      },
      ['path', 'animations']
    ),
    handler: extraHandlers.pal_anim_to_shp,
  },
  {
    name: 'shp_split_8dir',
    description: '把 SHP 按「方向优先」拆成 8 组 PNG（用于检查 8 方向素材的帧序是否正确）。帧数必须是 8 的整数倍。',
    inputSchema: obj(
      {
        path: { type: 'string', description: 'SHP 路径' },
        perDirection: { type: 'integer', description: '每方向帧数（默认按帧数/8 自动推断）' },
        palettePath: { type: 'string', description: '调色板路径（可选）' },
        outDir: { type: 'string', description: '输出目录（默认 out/mcp/shp-split/<原名>）' },
      },
      ['path']
    ),
    handler: extraHandlers.shp_split_8dir,
  },
  {
    name: 'skel_list',
    description: '列出骨骼动画骨架（out/skel 下的目录）。骨骼动画是实验性功能。',
    inputSchema: obj({}),
    handler: extraHandlers.skel_list,
  },
  {
    name: 'skel_bake',
    description: '把骨架的某个动作烘焙成序列帧 PNG（骨骼动画实验性功能）。部件图需在 out/skel/<id>/parts/<名>.png。',
    inputSchema: obj(
      {
        id: { type: 'string', description: '骨架 id' },
        animation: { type: 'string', description: '动作名（默认第一个）' },
        fps: { type: 'integer', description: '每秒帧数（默认 8）' },
      },
      ['id']
    ),
    handler: extraHandlers.skel_bake,
  },
  {
    name: 'skel_to_shp',
    description: '把骨架动作直接烘成 SHP（可选 8 方向近似）。骨骼动画实验性功能。',
    inputSchema: obj(
      {
        id: { type: 'string', description: '骨架 id' },
        animation: { type: 'string', description: '动作名（默认第一个）' },
        fps: { type: 'integer', description: '每秒帧数（默认 8）' },
        eightDirection: { type: 'boolean', description: '是否输出 8 方向近似版（默认 false）' },
        palettePath: { type: 'string', description: '调色板路径（可选）' },
        outPath: { type: 'string', description: OUT_DESC },
      },
      ['id']
    ),
    handler: extraHandlers.skel_to_shp,
  },
  {
    name: 'pixel_post',
    description:
      '像素化后处理：把 AI 生成的「照片感」图变成「像素画」。四道工序：色阶量化（只调亮度保色相）+ 抗锯齿消除 + 轮廓描边 + 抖动。可选直接输出 SHP。',
    inputSchema: obj(
      {
        imagePath: { type: 'string', description: '目标图路径' },
        preset: { type: 'string', enum: ['small', 'medium', 'building'], description: '预设：小单位 8 阶 / 中单位 12 阶 / 建筑 16 阶' },
        levels: { type: 'integer', description: '色阶数（覆盖预设，2-64）' },
        outline: { type: 'boolean', description: '是否描边（默认 true）' },
        dithering: { type: 'boolean', description: '是否抖动（默认 true）' },
        ditherAmount: { type: 'number', description: '抖动强度 0-1' },
        outPath: { type: 'string', description: OUT_DESC },
        toShp: { type: 'boolean', description: '是否同时输出 SHP' },
        palettePath: { type: 'string', description: '调色板路径（toShp 时用）' },
      },
      ['imagePath']
    ),
    handler: extraHandlers.pixel_post,
  },
  {
    name: 'style_analyze',
    description:
      '分析一张参考图，提取「画风指纹」（亮度分布/饱和度/色相/抖动/色数）。用于让新素材融入目标 MOD 的画风。可先用它分析一张目标 MOD 的素材截图，得到指纹后再用 style_apply。',
    inputSchema: obj(
      {
        imagePath: { type: 'string', description: '参考图路径（PNG/BMP/TGA/PCX）' },
        name: { type: 'string', description: '风格名称（可选）' },
      },
      ['imagePath']
    ),
    handler: extraHandlers.style_analyze,
  },
  {
    name: 'style_apply',
    description:
      '把风格指纹套到新素材上（亮度曲线匹配 + 饱和度对齐 + 色相偏移 + 抖动），可选直接输出 SHP。指纹可以来自 style_analyze 的返回值，也可以先用 out/style/<id>.json 保存后按 styleId 引用。',
    inputSchema: obj(
      {
        imagePath: { type: 'string', description: '目标图路径' },
        styleId: { type: 'string', description: '已保存的风格 id（与 profile 二选一）' },
        outPath: { type: 'string', description: OUT_DESC },
        strength: { type: 'number', description: '强度 0-1（默认 1）' },
        toShp: { type: 'boolean', description: '是否同时输出 SHP（默认 false）' },
        palettePath: { type: 'string', description: 'toShp 时的调色板（可选）' },
      },
      ['imagePath']
    ),
    handler: extraHandlers.style_apply,
  },
  {
    name: 'cameo_make',
    description:
      '生成 cameo（建造栏图标）：任意图片 → 缩放居中 → 可选底色/边框 → 量化到 cameo.pal → 输出 60×48 SHP 或 PCX。',
    inputSchema: obj(
      {
        imagePath: { type: 'string', description: '源图路径（PNG/BMP/TGA/PCX）' },
        outPath: { type: 'string', description: '输出路径（.shp 或 .pcx）' },
        format: { type: 'string', enum: ['shp', 'pcx'], description: '输出格式（默认 shp）' },
        palettePath: { type: 'string', description: '调色板（默认 SHP/SHPBuilder/Palettes/RA2/cameo.pal）' },
        fit: { type: 'string', enum: ['contain', 'cover', 'stretch'], description: '缩放方式（默认 contain）' },
        padding: { type: 'integer', description: '留白像素（默认 0）' },
        border: { type: 'string', enum: ['none', 'line', 'bevel'], description: '边框样式（默认 none）' },
      },
      ['imagePath']
    ),
    handler: extraHandlers.cameo_make,
  },
  {
    name: 'pal_batch',
    description: '批量调色：对 .pal 文件做亮度/对比度/饱和度调整（可限定索引区间），输出新 .pal。',
    inputSchema: obj(
      {
        path: { type: 'string', description: '源 .pal 路径' },
        outPath: { type: 'string', description: OUT_DESC },
        ops: {
          type: 'array',
          description: '操作数组，如 [{type:"brightness",amount:10,start:0,end:255}]',
        },
      },
      ['path', 'ops']
    ),
    handler: extraHandlers.pal_batch,
  },
  {
    name: 'map_gen_tileset',
    description: '生成等距地块图集（16 种自动连接变体，4×4 排列，PNG）。地形可选 grass/water/sand/rock。',
    inputSchema: obj(
      {
        type: { type: 'string', enum: ['grass', 'water', 'sand', 'rock'], description: '地形类型' },
        outPath: { type: 'string', description: OUT_DESC },
        tileW: { type: 'integer', description: '单格宽（默认 60）' },
        tileH: { type: 'integer', description: '单格高（默认 30）' },
      },
      ['type']
    ),
    handler: extraHandlers.map_gen_tileset,
  },
  {
    name: 'map_render',
    description:
      '把地图布局渲染成整张等距地图 PNG：cells[row][col] = 地形类型（grass/water/sand/rock/null），自动连接四邻同类地形。',
    inputSchema: obj(
      {
        cells: { type: 'array', description: '二维数组：cells[row][col]，每项为地形类型或 null' },
        outPath: { type: 'string', description: OUT_DESC },
        tileW: { type: 'integer', description: '单格宽（默认 60）' },
        tileH: { type: 'integer', description: '单格高（默认 30）' },
      },
      ['cells']
    ),
    handler: extraHandlers.map_render,
  },
  {
    name: 'compose_8dir',
    description:
      '把 8 个方向的图片合成一个游戏可用的 8 方向 SHP（帧顺序：方向优先）。' +
      '传 dir（目录内图片文件名含 s/sw/w/nw/n/ne/e/se 方向词）或 dirs（8 个方向的路径数组，每方向可多帧）。',
    inputSchema: obj(
      {
        dir: { type: 'string', description: '图片目录（文件名需含方向词，用 _ 或 - 分隔）' },
        dirs: { type: 'array', description: '8 个方向的图片路径数组（每方向可多帧 = 每方向动画）' },
        outPath: { type: 'string', description: OUT_DESC },
        palettePath: { type: 'string', description: PALETTE_DESC },
        canvasWidth: { type: 'integer', description: '画布宽（省略取最大图）' },
        canvasHeight: { type: 'integer', description: '画布高（省略取最大图）' },
      },
      []
    ),
    handler: extraHandlers.compose_8dir,
  },
  {
    name: 'shp_make_alpha',
    description:
      '从 SHP 生成配套 AlphaImage（灰度透明度蒙版）：非透明像素 → alpha 值，透明 → 0，边缘自动羽化。' +
      'art.ini 里用 AlphaImage=文件名（不含扩展名）引用，配合 Translucency=25 做半透明特效。',
    inputSchema: obj(
      {
        path: { type: 'string', description: '源 SHP 路径' },
        outPath: { type: 'string', description: OUT_DESC },
        maxAlpha: { type: 'integer', description: '最大 alpha 值：127=半透明（默认），255=不透明', minimum: 1, maximum: 255 },
        singleFrame: { type: 'boolean', description: '合并成 1 帧（整段共用一个蒙版，像 FVRTXA1）' },
        feather: { type: 'boolean', description: '是否边缘羽化（默认 true）' },
        featherRadius: { type: 'integer', description: '羽化半径（1-6，默认 2）', minimum: 1, maximum: 6 },
      },
      ['path']
    ),
    handler: extraHandlers.shp_make_alpha,
  },
  {
    name: 'read_vpl_info',
    description: '读取 VPL 光照文件：sector 数、调色板重映射区间、调色板采样色。VPL 决定体素模型的光照档位。',
    inputSchema: obj(
      {
        vplPath: { type: 'string', description: 'VPL 文件路径' },
      },
      ['vplPath']
    ),
    handler: extraHandlers.read_vpl_info,
  },

  // -------------------------------------------------------------------------
  // CSF 字符串表（界面与任务文本）
  // -------------------------------------------------------------------------
  {
    name: 'read_csf_info',
    description:
      '读取 CSF 字符串表概要：版本、语言、标签/条目数、空文本数、最长条目、含中文的条目数，' +
      '并给出前若干条样本。CSF 是 RA2/YR 的全部界面文字、单位名与任务简报。',
    inputSchema: obj(
      {
        path: { type: 'string', description: 'CSF 文件路径' },
        sampleSize: { type: 'integer', description: '返回几条样本，默认 10', minimum: 0, maximum: 200 },
      },
      ['path']
    ),
    handler: csfHandlers.read_csf_info,
  },
  {
    name: 'csf_list',
    description:
      '分页列出 CSF 条目，可按关键词搜索（默认同时搜标签名和文本）。' +
      '用于「这张表里有哪些关于坦克的条目」这类浏览。',
    inputSchema: obj(
      {
        path: { type: 'string', description: 'CSF 文件路径' },
        keyword: { type: 'string', description: '可选：搜索关键词（大小写不敏感）' },
        in: { type: 'string', enum: ['label', 'text'], description: '只搜标签或只搜文本；省略=都搜' },
        offset: { type: 'integer', description: '起始下标，默认 0', minimum: 0 },
        limit: { type: 'integer', description: '返回条数，默认 50', minimum: 1, maximum: 2000 },
      },
      ['path']
    ),
    handler: csfHandlers.csf_list,
  },
  {
    name: 'csf_get',
    description: '按标签取文本（一次可取多条）。标签形如 NAME:MTNK / GUI:OK / MSG:Elite。',
    inputSchema: obj(
      {
        path: { type: 'string', description: 'CSF 文件路径' },
        label: { type: 'string', description: '单个标签名' },
        labels: { type: 'array', items: { type: 'string' }, description: '多个标签名' },
      },
      ['path']
    ),
    handler: csfHandlers.csf_get,
  },
  {
    name: 'csf_set',
    description:
      '写入一条文本：**标签已存在则覆写，不存在则追加**。默认就地保存原文件并自动备份到 out/mcp/backup/；' +
      '传 outPath 可另存为新文件。这就是「读取并覆写（添加）」的单条版本。',
    inputSchema: obj(
      {
        path: { type: 'string', description: '源 CSF 路径' },
        label: { type: 'string', description: '标签名（ASCII，1~31 字符，如 NAME:MTNK）' },
        text: { type: 'string', description: '新文本（可含中文与 %d / %s 占位符）' },
        outPath: { type: 'string', description: '另存路径；省略则覆盖原文件（会先备份）' },
      },
      ['path', 'label', 'text']
    ),
    handler: csfHandlers.csf_set,
  },
  {
    name: 'csf_apply',
    description:
      '批量写入：一次提交多条 [{label, text}] 或 [{label, delete:true}]，返回新增/覆写/删除的数量。' +
      '适合「把这些单位名一起改成中文」。默认就地保存并备份，传 outPath 可另存。',
    inputSchema: obj(
      {
        path: { type: 'string', description: '源 CSF 路径' },
        changes: {
          type: 'array',
          description: '改动列表：[{ label, text }] 覆写/新增，[{ label, delete: true }] 删除',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string', description: '标签名' },
              text: { type: 'string', description: '新文本' },
              delete: { type: 'boolean', description: 'true = 删除这条' },
            },
            required: ['label'],
          },
        },
        outPath: { type: 'string', description: '另存路径；省略则覆盖原文件（会先备份）' },
      },
      ['path', 'changes']
    ),
    handler: csfHandlers.csf_apply,
  },
  {
    name: 'csf_merge',
    description:
      '用另一张表覆盖当前表（汉化 / MOD 补丁的标准做法）：overlay 里有的标签覆盖 base，没有的追加。' +
      '默认就地保存 base 并备份。',
    inputSchema: obj(
      {
        basePath: { type: 'string', description: '被覆盖的表（base）' },
        overlayPath: { type: 'string', description: '提供新文本的表（overlay）' },
        outPath: { type: 'string', description: '另存路径；省略则覆盖 basePath（会先备份）' },
        keepIdentical: { type: 'boolean', description: 'true = 内容相同的条目也计入 replaced（默认跳过大计）' },
      },
      ['basePath', 'overlayPath']
    ),
    handler: csfHandlers.csf_merge,
  },
  {
    name: 'csf_create',
    description: '新建 CSF 字符串表（可指定语言号与初始条目）。省略 outPath 时写入 out/mcp/。',
    inputSchema: obj(
      {
        outPath: { type: 'string', description: OUT_DESC },
        language: {
          type: 'integer',
          description: '语言号：0=US 1=UK 2=德语 3=法语 4=西语 5=意语 6=日语 7=Jabberwockie 8=韩语 9=中文（默认 0）',
          minimum: 0,
          maximum: 9,
        },
        entries: {
          type: 'array',
          description: '初始条目 [{ label, text }]',
          items: {
            type: 'object',
            properties: { label: { type: 'string' }, text: { type: 'string' } },
            required: ['label', 'text'],
          },
        },
      },
      []
    ),
    handler: csfHandlers.csf_create,
  },
  {
    name: 'csf_export_json',
    description: '把整张 CSF 导出成 JSON（{ language, entries:[{label,text,extra?}] }），便于用编辑器整表翻译。',
    inputSchema: obj(
      {
        path: { type: 'string', description: 'CSF 文件路径' },
        outPath: { type: 'string', description: '输出 JSON 路径；省略时写入 out/mcp/' },
      },
      ['path']
    ),
    handler: csfHandlers.csf_export_json,
  },
  {
    name: 'csf_import_json',
    description: '从 JSON 生成 CSF（csf_export_json 的逆操作）。JSON 需含 entries 数组。',
    inputSchema: obj(
      {
        jsonPath: { type: 'string', description: 'JSON 文件路径' },
        outPath: { type: 'string', description: '输出 CSF 路径；省略时写入 out/mcp/' },
      },
      ['jsonPath']
    ),
    handler: csfHandlers.csf_import_json,
  },
];

const TOOLS: ToolDefinition[] = defs;

export function listToolDefinitions(): Array<Omit<ToolDefinition, 'handler'>> {
  return TOOLS.map(({ handler: _handler, ...rest }) => rest);
}

export function toolNames(): string[] {
  return TOOLS.map((t) => t.name);
}

export function getToolDefinition(name: string): ToolDefinition | undefined {
  return TOOLS.find((t) => t.name === name);
}

/** 执行工具；所有异常统一转成 isError 结果 */
export async function callTool(name: string, args: unknown): Promise<ToolResult> {
  if (typeof name !== 'string' || !name) {
    return fail('tools/call 缺少工具名 name');
  }
  const tool = getToolDefinition(name);
  if (!tool) {
    return fail(`未知工具: ${name}（可用工具: ${toolNames().join(', ')}）`);
  }
  let parsed: Record<string, unknown>;
  if (args === undefined || args === null) {
    parsed = {};
  } else if (typeof args === 'object' && !Array.isArray(args)) {
    parsed = args as Record<string, unknown>;
  } else {
    return fail(`工具 ${name} 的 arguments 必须是对象`);
  }
  try {
    return await tool.handler(parsed);
  } catch (e) {
    return fail(errorMessage(e));
  }
}
