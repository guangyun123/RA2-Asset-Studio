/**
 * AI 助手后端：配置存储 + LLM 代理
 *
 * 为什么由后端代理而不是前端直连：
 *   · API Key 不该出现在前端（浏览器 devtools 能看到）
 *   · 有些 LLM 服务不支持浏览器直连（CORS）
 *   · 后端可以记录调用（活动日志能看到）
 *
 * 兼容性：走 OpenAI 的 /chat/completions 协议，所以 DeepSeek / 通义 / 智谱 /
 * 本地 Ollama（用它自己的 OpenAI 兼容端点）都能用，只要填对 baseUrl 和 model。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface AiConfig {
  /** 服务商标识（仅用于显示） */
  provider: string;
  /** OpenAI 兼容的 base URL，例如 https://api.deepseek.com/v1 */
  baseUrl: string;
  /** 模型名，例如 deepseek-chat */
  model: string;
  /** API Key（存本地，返回给前端时脱敏） */
  apiKey: string;
  /** 系统提示词（可自定义"你是 RA2 素材专家"） */
  systemPrompt: string;
  /** 是否启用（关闭后悬浮球仍显示，但对话会提示未配置） */
  enabled: boolean;
}

export const DEFAULT_SYSTEM_PROMPT = `你是「红警2素材工坊」的内置 AI 助手。

你熟悉：
- RA2/YR 的素材格式：SHP（帧序列）、VXL（体素）、HVA（层级动画）、VPL（光照）、PAL（调色板）、MIX（归档）、TMP（地形）
- 工坊的 45 个 MCP 工具和 75 个 HTTP API
- 素材制作流程：图片 → 调色板量化 → SHP/TMP；骨骼动画 → 烘焙 → SHP

回答要求：
- 用简体中文
- 涉及具体操作时，给出可执行的步骤（哪个面板、哪个按钮、哪个 API）
- 不确定的事直接说不知道，不要编造参数
- 解释概念时优先用类比，避免堆术语
- 界面支持基础 Markdown（粗体、标题、列表、行内代码、代码块、分隔线、引用），可以放心使用
- **需要精确数据时优先调工具，不要靠肉眼估计**：你看到的图是程序渲染的，细节可能有偏差。
  尺寸/色数/透明度/帧偏移这类数字，用 read_shp_info / read_vxl_info / read_pal_info 工具查，比看图可靠得多。
- **能访问历史会话**：用户问「上次聊到哪」「我之前问过什么」时，用 list_sessions 列历史、read_session 读具体内容。
- 如果确实不知道，就明说「不知道」并给出可执行的下一步（比如建议调哪个工具），不要编造数字。`;

const DEFAULTS: AiConfig = {
  provider: 'deepseek',
  baseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  apiKey: '',
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
  enabled: false,
};

/** 常用服务商预设（给界面做下拉用） */
export const PROVIDER_PRESETS = [
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { id: 'moonshot', label: 'Moonshot（Kimi）', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
  { id: 'zhipu', label: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
  { id: 'qwen', label: '通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  { id: 'ollama', label: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
  { id: 'custom', label: '自定义（OpenAI 兼容）', baseUrl: '', model: '' },
];

/** 脱敏：只显示前后几位 */
export function maskKey(key: string): string {
  if (!key) return '';
  if (key.length <= 8) return '***';
  return key.slice(0, 4) + '***' + key.slice(-4);
}

export interface AiStoreOptions {
  /** 配置文件路径 */
  filePath: string;
}

export class AiStore {
  private filePath: string;
  private config: AiConfig;

  constructor(opts: AiStoreOptions) {
    this.filePath = opts.filePath;
    this.config = this.load();
  }

  private load(): AiConfig {
    try {
      if (!existsSync(this.filePath)) return { ...DEFAULTS };
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<AiConfig>;
      return {
        provider: raw.provider ?? DEFAULTS.provider,
        baseUrl: raw.baseUrl ?? DEFAULTS.baseUrl,
        model: raw.model ?? DEFAULTS.model,
        apiKey: raw.apiKey ?? '',
        systemPrompt: raw.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
        enabled: raw.enabled === true,
      };
    } catch {
      return { ...DEFAULTS };
    }
  }

  private persist(): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      writeFileSync(this.filePath, JSON.stringify(this.config, null, 2), 'utf8');
    } catch {
      /* 写入失败不影响运行 */
    }
  }

  /** 给前端看（Key 脱敏） */
  publicView(): Record<string, unknown> {
    return {
      provider: this.config.provider,
      baseUrl: this.config.baseUrl,
      model: this.config.model,
      apiKeyMasked: maskKey(this.config.apiKey),
      hasKey: !!this.config.apiKey,
      systemPrompt: this.config.systemPrompt,
      enabled: this.config.enabled,
      presets: PROVIDER_PRESETS,
    };
  }

  /** 内部使用（含真实 Key） */
  raw(): AiConfig {
    return this.config;
  }

  update(patch: Partial<AiConfig>): void {
    if (patch.provider != null) this.config.provider = String(patch.provider);
    if (patch.baseUrl != null) this.config.baseUrl = String(patch.baseUrl).replace(/\/+$/, '');
    if (patch.model != null) this.config.model = String(patch.model);
    // 只有明确传了新 key 才覆盖（前端传空字符串表示"不改"）
    if (patch.apiKey != null && patch.apiKey !== '' && patch.apiKey !== this.maskCurrent()) {
      this.config.apiKey = String(patch.apiKey);
    }
    if (patch.systemPrompt != null) this.config.systemPrompt = String(patch.systemPrompt);
    if (patch.enabled != null) this.config.enabled = Boolean(patch.enabled);
    this.persist();
  }

  private maskCurrent(): string {
    return maskKey(this.config.apiKey);
  }

  /** 清空 key */
  clearKey(): void {
    this.config.apiKey = '';
    this.config.enabled = false;
    this.persist();
  }

  /** 是否可用（有 key 且有 baseUrl） */
  usable(): boolean {
    return this.config.enabled && !!this.config.apiKey && !!this.config.baseUrl;
  }
}

/** 多模态内容片段（OpenAI 兼容格式） */
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  /** 纯文本，或多模态片段数组（带图时用数组） */
  content: string | ContentPart[];
}

export interface ChatResult {
  ok: boolean;
  content?: string;
  error?: string;
  /** 用掉的 token（如果服务商返回） */
  usage?: { prompt?: number; completion?: number; total?: number };
  /** 耗时（毫秒） */
  ms?: number;
  model?: string;
}

/**
 * 调 LLM（OpenAI 兼容 /chat/completions）。
 * 超时 120 秒；错误统一转成可读中文。
 */
export async function chatCompletion(
  config: AiConfig,
  messages: ChatMessage[],
  opts: { timeoutMs?: number; temperature?: number } = {}
): Promise<ChatResult> {
  const started = Date.now();
  if (!config.apiKey) return { ok: false, error: '还没有配置 API Key' };
  if (!config.baseUrl) return { ok: false, error: '还没有配置 Base URL' };

  const url = config.baseUrl.replace(/\/+$/, '') + '/chat/completions';
  const timeoutMs = Math.max(5000, Math.min(180000, opts.timeoutMs ?? 120000));

  const body = {
    model: config.model,
    messages: [
      { role: 'system', content: config.systemPrompt || DEFAULT_SYSTEM_PROMPT },
      ...messages,
    ],
    temperature: opts.temperature ?? 0.7,
    stream: false,
  };

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + config.apiKey,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    clearTimeout(timer);

    const text = await res.text();
    if (!res.ok) {
      // 尽量从响应里提取有用信息
      let detail = text.slice(0, 300);
      try {
        const j = JSON.parse(text);
        detail = j.error?.message ?? j.message ?? detail;
      } catch {
        /* 保持原文 */
      }
      return { ok: false, error: `HTTP ${res.status}：${detail}`, ms: Date.now() - started };
    }

    const json = JSON.parse(text) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      model?: string;
    };
    const content = json.choices?.[0]?.message?.content ?? '';
    if (!content) return { ok: false, error: '模型返回了空内容', ms: Date.now() - started };
    return {
      ok: true,
      content,
      model: json.model,
      usage: json.usage
        ? {
            prompt: json.usage.prompt_tokens,
            completion: json.usage.completion_tokens,
            total: json.usage.total_tokens,
          }
        : undefined,
      ms: Date.now() - started,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes('abort') || msg.includes('Abort')) {
      return { ok: false, error: `请求超时（${Math.round(timeoutMs / 1000)} 秒）`, ms: Date.now() - started };
    }
    return { ok: false, error: '请求失败：' + msg, ms: Date.now() - started };
  }
}

// ======================= Function Calling =======================

export interface ToolCallRecord {
  /** 工具名 */
  name: string;
  /** 参数 JSON */
  args: string;
  /** 是否成功 */
  ok: boolean;
  /** 结果摘要（给前端展示） */
  summary: string;
  /** 原始返回文本（截断） */
  text: string;
}

export interface ChatWithToolsResult {
  ok: boolean;
  content?: string;
  error?: string;
  /** 本轮用过的工具（按顺序） */
  toolCalls: ToolCallRecord[];
  /** 用了几轮（含首次调用） */
  rounds: number;
  usage?: { prompt?: number; completion?: number; total?: number };
  ms: number;
}

type AnyObj = Record<string, unknown>;
type Anything = any;

/**
 * 带工具调用的对话。
 *
 * 流程：
 *   1. 发消息 + tools 给模型
 *   2. 模型可能返回 tool_calls（要调工具）而不是文本
 *   3. 执行这些工具，把结果作为 role:'tool' 消息追加
 *   4. 再次请求模型（带着工具结果）
 *   5. 重复直到模型返回文本，或达到轮数上限
 */
export async function chatWithTools(
  config: AiConfig,
  messages: ChatMessage[],
  tools: Array<AnyObj>,
  opts: {
    timeoutMs?: number;
    maxRounds?: number;
    temperature?: number;
    onToolCall?: (record: ToolCallRecord) => void;
    /** 执行工具的函数（由调用方注入，避免循环依赖） */
    executeTool: (name: string, argsJson: string) => Promise<{ ok: boolean; text: string }>;
  }
): Promise<ChatWithToolsResult> {
  const started = Date.now();
  const maxRounds = Math.max(1, Math.min(8, opts.maxRounds ?? 5));
  const timeoutMs = Math.max(5000, Math.min(300000, opts.timeoutMs ?? 180000));
  const url = config.baseUrl.replace(/\/+$/, '') + '/chat/completions';

  if (!config.apiKey) return { ok: false, error: '还没有配置 API Key', toolCalls: [], rounds: 0, ms: 0 };
  if (!config.baseUrl) return { ok: false, error: '还没有配置 Base URL', toolCalls: [], rounds: 0, ms: 0 };

  // 工作副本（会插入 assistant/tool 消息）
  const work: AnyObj[] = [
    { role: 'system', content: config.systemPrompt || DEFAULT_SYSTEM_PROMPT },
    ...messages.map((m) => ({ role: m.role, content: m.content })),
  ];

  const toolCalls: ToolCallRecord[] = [];
  let rounds = 0;
  let totalUsage = { prompt: 0, completion: 0, total: 0 };
  let hasUsage = false;

  while (rounds < maxRounds) {
    rounds++;
    let res: Response;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + config.apiKey,
        },
        body: JSON.stringify({
          model: config.model,
          messages: work,
          tools: tools.length ? tools : undefined,
          tool_choice: tools.length ? 'auto' : undefined,
          temperature: opts.temperature ?? 0.5,
          stream: false,
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        ok: false,
        error: msg.includes('abort') ? `请求超时（${Math.round(timeoutMs / 1000)} 秒）` : '请求失败：' + msg,
        toolCalls,
        rounds,
        ms: Date.now() - started,
      };
    }

    const text = await res.text();
    if (!res.ok) {
      let detail = text.slice(0, 300);
      try {
        const j = JSON.parse(text);
        detail = j.error?.message ?? detail;
      } catch {
        /* 保持原文 */
      }
      return { ok: false, error: `HTTP ${res.status}：${detail}`, toolCalls, rounds, ms: Date.now() - started };
    }

    let json: Anything;
    try {
      json = JSON.parse(text);
    } catch {
      return { ok: false, error: '模型返回的不是合法 JSON', toolCalls, rounds, ms: Date.now() - started };
    }

    if (json.usage) {
      hasUsage = true;
      totalUsage.prompt += json.usage.prompt_tokens ?? 0;
      totalUsage.completion += json.usage.completion_tokens ?? 0;
      totalUsage.total += json.usage.total_tokens ?? 0;
    }

    const choice = json.choices?.[0];
    const msg = choice?.message ?? {};
    const requestedTools = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];

    // 模型要调工具
    if (requestedTools.length) {
      // 把 assistant 的 tool_calls 消息加进上下文（协议要求）
      work.push({
        role: 'assistant',
        content: msg.content ?? null,
        tool_calls: requestedTools,
      });
      for (const call of requestedTools) {
        const name = String(call?.function?.name ?? '');
        const argsJson = String(call?.function?.arguments ?? '{}');
        const outcome = await opts.executeTool(name, argsJson);
        const record: ToolCallRecord = {
          name,
          args: argsJson.slice(0, 500),
          ok: outcome.ok,
          summary: outcome.text.split('\n')[0].slice(0, 200),
          text: outcome.text.slice(0, 2000),
        };
        toolCalls.push(record);
        if (opts.onToolCall) {
          try {
            opts.onToolCall(record);
          } catch {
            /* 忽略 */
          }
        }
        // 工具结果作为 role:'tool' 消息
        work.push({
          role: 'tool',
          tool_call_id: call?.id ?? '',
          content: outcome.text.slice(0, 8000),
        });
      }
      continue; // 带着工具结果再问一次
    }

    // 模型给出最终文本
    const content = String(msg.content ?? '');
    if (!content) {
      return { ok: false, error: '模型返回了空内容', toolCalls, rounds, ms: Date.now() - started };
    }
    return {
      ok: true,
      content,
      toolCalls,
      rounds,
      usage: hasUsage ? totalUsage : undefined,
      ms: Date.now() - started,
    };
  }

  return {
    ok: false,
    error: `超过 ${maxRounds} 轮工具调用仍未得到最终回答（可能陷入循环）`,
    toolCalls,
    rounds,
    ms: Date.now() - started,
  };
}

/** 测试连通性：发一个极短的请求 */
export async function testConnection(config: AiConfig): Promise<ChatResult> {
  return chatCompletion(config, [{ role: 'user', content: '回复两个字：可用' }], {
    timeoutMs: 30000,
    temperature: 0,
  });
}
