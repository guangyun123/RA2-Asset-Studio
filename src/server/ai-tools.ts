/**
 * AI 工具桥接：把工坊的 45 个 MCP 工具暴露给大模型（function calling）
 *
 * 原理：
 *   MCP 的工具定义（name / description / inputSchema）和 OpenAI 的 tools 格式几乎一样，
 *   只是外层多包一层 { type: 'function', function: {...} }。
 *   所以直接转换即可，不需要维护两套定义。
 *
 * 安全考虑：
 *   · 有副作用的工具（写文件、删文件）默认也在列表里 —— 因为这是用户自己的工坊
 *   · 但如果用户想限制，可以用 only/except 过滤
 */

import { listToolDefinitions, callTool } from '../mcp/tools';
import type { ToolResult } from '../mcp/util';



export interface OpenAiTool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/** 危险工具（会删东西）——默认仍然暴露，但界面上会提示 */
export const DANGEROUS_TOOLS = new Set<string>([
  'mix_extract', // 会写文件
]);

export interface BuildToolsOptions {
  /** 只暴露这些工具（白名单） */
  only?: string[];
  /** 排除这些工具（黑名单） */
  except?: string[];
}

/**
 * 把 MCP 工具定义转成 OpenAI tools 格式。
 * 描述里会加上「危险」标记，让模型更谨慎。
 */
export function buildOpenAiTools(opts: BuildToolsOptions = {}): OpenAiTool[] {
  const defs = listToolDefinitions();
  const only = opts.only && opts.only.length ? new Set(opts.only) : null;
  const except = new Set(opts.except ?? []);
  return defs
    .filter((d) => (only ? only.has(d.name) : true))
    .filter((d) => !except.has(d.name))
    .map((d) => ({
      type: 'function' as const,
      function: {
        name: d.name,
        description:
          d.description + (DANGEROUS_TOOLS.has(d.name) ? '（注意：这个工具会写/删磁盘文件）' : ''),
        parameters: d.inputSchema as unknown as Record<string, unknown>,
      },
    }));
}

/** 工具执行结果（给模型看的文本） */
export interface ToolCallOutcome {
  ok: boolean;
  /** 给模型看的文本（成功是 JSON，失败是错误信息） */
  text: string;
  /** 原始结果（给前端展示用） */
  raw?: ToolResult;
}

/**
 * 执行一个工具调用。
 * 把 ToolResult 转成模型能读的文本（不影响模型理解的前提下尽量短）。
 */
export async function runTool(name: string, argsJson: string): Promise<ToolCallOutcome> {
  let args: Record<string, unknown>;
  try {
    args = argsJson ? (JSON.parse(argsJson) as Record<string, unknown>) : {};
  } catch {
    return { ok: false, text: `参数不是合法 JSON：${argsJson.slice(0, 120)}` };
  }
  try {
    const result = await callTool(name, args);
    const isError = Boolean(result && (result as { isError?: boolean }).isError);
    const content = (result && (result as { content?: Array<{ type?: string; text?: string }> }).content) || [];
    const text = content
      .filter((c) => typeof c.text === 'string')
      .map((c) => c.text as string)
      .join('\n');
    return {
      ok: !isError,
      text: text || (isError ? '工具返回错误但无详细信息' : '（无输出）'),
      raw: result,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, text: '工具执行异常：' + msg };
  }
}

/** 常用工具白名单（如果想让 AI 只做"安全"的事，用这个） */
export const SAFE_TOOLS = [
  'list_samples',
  'read_shp_info',
  'read_vxl_info',
  'read_hva_info',
  'read_pal_info',
  'read_vpl_info',
  'render_shp_frame',
  'render_vxl_view',
  'render_vxl_8dirs',
  'tmp_render',
  'style_analyze',
  'mix_list',
];
