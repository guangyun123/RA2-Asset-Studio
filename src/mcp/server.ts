/**
 * 红警2素材工坊 MCP 服务器
 *
 * 双通道：
 *   - stdio（默认，供 Claude Desktop / DSH 等客户端直接接入）
 *   - HTTP（POST /mcp + GET /health）
 *
 * CLI 约定：
 *   node dist/src/cli.js mcp                    → startMcpStdio()
 *   node dist/src/cli.js mcp --http --port 7800 → startMcpHttp(port)
 */
import { callTool, listToolDefinitions, toolNames } from './tools';
import { hasOptionalModule } from './deps';
import { engineRenderAvailable } from './render-adapter';
import {
  HttpServerHandle,
  JsonRpcHandler,
  JsonRpcResponse,
  makeError,
  makeResponse,
  serveHttp,
  serveStdio,
} from './transport';

export const SERVER_NAME = 'ra2-asset-studio';
export const SERVER_VERSION = '0.1.0';
export const PROTOCOL_VERSION = '2024-11-05';

export interface McpServerInfo {
  name: string;
  version: string;
  protocolVersion: string;
  toolCount: number;
  tools: string[];
}

export function serverInfo(): McpServerInfo {
  return {
    name: SERVER_NAME,
    version: SERVER_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    toolCount: toolNames().length,
    tools: toolNames(),
  };
}

const INSTRUCTIONS = `红警2素材工坊 MCP 服务：读写 / 渲染 / 编辑红警2素材（SHP、VXL、HVA、PAL、MIX）。

推荐工作流：
1. list_samples 找素材 → read_shp_info / read_vxl_info / read_hva_info / read_pal_info 看结构。
2. 用 render_shp_frame / render_vxl_view / render_vxl_8dirs 渲染 PNG 做视觉检查（这些工具默认或可内联返回图片）。
3. 独立创作：shp_create 新建 → shp_draw_rect / shp_set_pixels 绘制 → render_shp_frame 检查；也可 shp_import_png 从图片转 SHP。
4. 车辆素材：vxl_to_shp 把 VXL(+HVA) 渲染成 8 方向 SHP；render_turntable 检查 360° 轮廓。
5. 批量整理：shp_export_frames 导出 PNG 序列，sprite_sheet 拼雪碧图。
6. 调色板：read_pal_info 查看，pal_set_color 修改；MIX：mix_list / mix_extract。

路径规则：绝对路径，或相对项目根目录（D:\\lijia\\Red Alert 2游戏素材制作工具）。
输出默认写到 out/mcp/。所有工具错误会带 isError:true 与中文说明。`;

/** 判断一条消息是否带 id（通知不应回复） */
function hasId(msg: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(msg, 'id');
}

function idOf(msg: Record<string, unknown>): string | number | null {
  const id = msg.id;
  if (typeof id === 'string' || typeof id === 'number') return id;
  return null;
}

function handleInitialize(msg: Record<string, unknown>): JsonRpcResponse {
  return makeResponse(idOf(msg), {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: { tools: {} },
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    instructions: INSTRUCTIONS,
  });
}

async function handleSingle(raw: unknown): Promise<JsonRpcResponse | null> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return makeError(null, -32600, '无效请求：需要 JSON-RPC 2.0 对象');
  }
  const msg = raw as Record<string, unknown>;
  const isNotification = !hasId(msg);
  const id = idOf(msg);
  const method = msg.method;
  if (typeof method !== 'string' || method === '') {
    return isNotification ? null : makeError(id, -32600, '无效请求：缺少 method');
  }

  // 通知：不产生响应（initialize 之后的 notifications/initialized 等）
  if (isNotification) {
    const known = new Set([
      'notifications/initialized',
      'notifications/cancelled',
      'notifications/roots/list_changed',
      'notifications/progress',
    ]);
    if (known.has(method)) return null;
    // 未知通知按 JSON-RPC 规范不应回复
    return null;
  }

  switch (method) {
    case 'initialize':
      return handleInitialize(msg);
    case 'ping':
      return makeResponse(id, {});
    case 'tools/list':
      return makeResponse(id, { tools: listToolDefinitions() });
    case 'tools/call': {
      const params = msg.params;
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        return makeError(id, -32602, 'tools/call 需要 params 对象（{ name, arguments }）');
      }
      const p = params as Record<string, unknown>;
      if (typeof p.name !== 'string' || !p.name) {
        return makeError(id, -32602, 'tools/call 缺少字符串参数 params.name');
      }
      const result = await callTool(p.name, p.arguments);
      return makeResponse(id, result);
    }
    // 兼容性：部分客户端会主动查询这些能力，返回空列表而不是报错
    case 'resources/list':
      return makeResponse(id, { resources: [] });
    case 'resources/templates/list':
      return makeResponse(id, { resourceTemplates: [] });
    case 'prompts/list':
      return makeResponse(id, { prompts: [] });
    case 'logging/setLevel':
      return makeResponse(id, {});
    case 'notifications/initialized':
      return makeResponse(id, {});
    default:
      return makeError(id, -32601, `未知方法: ${method}`);
  }
}

/** 创建消息处理器（支持 JSON-RPC 批量） */
export function createMcpHandler(): JsonRpcHandler {
  return async (message: unknown) => {
    if (Array.isArray(message)) {
      if (message.length === 0) return makeError(null, -32600, '无效请求：空批量');
      const responses: JsonRpcResponse[] = [];
      for (const item of message) {
        const response = await handleSingle(item);
        if (response) responses.push(response);
      }
      return responses.length > 0 ? responses : null;
    }
    return handleSingle(message);
  };
}

/** 供测试/嵌入使用：处理单条消息（不启动传输层） */
export async function handleMessage(message: unknown): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  return createMcpHandler()(message);
}

/** 以 stdio 启动 MCP 服务（阻塞到 stdin 关闭） */
export async function startMcpStdio(): Promise<void> {
  process.stderr.write(
    `[ra2-asset-studio] MCP stdio 服务已启动（${SERVER_NAME} v${SERVER_VERSION}，${toolNames().length} 个工具）\n`
  );
  await serveStdio(createMcpHandler());
}

export interface McpHttpInfo extends HttpServerHandle {
  /** 实际监听端口 */
  port: number;
  /** 客户端应 POST 的地址 */
  mcpUrl: string;
  healthUrl: string;
}

/** 以 HTTP 启动 MCP 服务 */
export async function startMcpHttp(port: number, host = '127.0.0.1'): Promise<McpHttpInfo> {
  const handle = await serveHttp(createMcpHandler(), port, {
    host,
    health: () => ({
      toolCount: toolNames().length,
      tools: toolNames(),
      renderer: engineRenderAvailable() ? 'src/engine/render.ts' : 'builtin',
      optionalModules: {
        image: hasOptionalModule('../formats/image'),
        shpIo: hasOptionalModule('../engine/shp-io'),
        render: hasOptionalModule('../engine/render'),
        sprite: hasOptionalModule('../engine/sprite'),
        mix: hasOptionalModule('../formats/mix'),
        vpl: hasOptionalModule('../formats/vpl'),
      },
    }),
  });
  return {
    ...handle,
    mcpUrl: `http://${host}:${handle.port}/mcp`,
    healthUrl: `http://${host}:${handle.port}/health`,
  };
}
