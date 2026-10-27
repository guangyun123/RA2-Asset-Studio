/**
 * MCP 传输层：
 *   - stdio：newline-delimited JSON（每行一条 JSON-RPC 消息）
 *   - HTTP：POST /mcp（单条或批量 JSON-RPC）+ GET /health
 *
 * 注意：stdio 模式下绝对不能向 stdout 打印日志，否则会污染协议流；日志请写 stderr。
 */
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export type JsonRpcHandler = (
  message: unknown
) => Promise<JsonRpcResponse | JsonRpcResponse[] | null>;

const MAX_BODY_BYTES = 64 * 1024 * 1024;

export function makeResponse(
  id: string | number | null,
  result: unknown
): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

export function makeError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown
): JsonRpcResponse {
  const error: JsonRpcErrorObject = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id, error };
}

function writeStdioMessage(message: JsonRpcResponse | JsonRpcResponse[] | null): void {
  if (!message) return;
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  } catch {
    /* 管道已关闭：忽略 */
  }
}

/**
 * 启动 stdio 服务：按行解析 JSON-RPC。
 * 行缓冲保证 base64 大消息跨 chunk 也能正确拼接。
 */
export function serveStdio(handler: JsonRpcHandler): Promise<void> {
  return new Promise((resolve) => {
    let buffer = '';
    let queue: Promise<void> = Promise.resolve();
    let finished = false;

    const finish = (): void => {
      if (finished) return;
      finished = true;
      void queue.finally(() => resolve());
    };

    const enqueue = (line: string): void => {
      if (!line.trim()) return;
      queue = queue.then(async () => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch (e) {
          writeStdioMessage(
            makeError(
              null,
              -32700,
              `JSON 解析失败: ${e instanceof Error ? e.message : String(e)}`
            )
          );
          return;
        }
        try {
          writeStdioMessage(await handler(parsed));
        } catch (e) {
          writeStdioMessage(
            makeError(null, -32603, `内部错误: ${e instanceof Error ? e.message : String(e)}`)
          );
        }
      });
    };

    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string | Buffer) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let idx = buffer.indexOf('\n');
      while (idx >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        enqueue(line);
        idx = buffer.indexOf('\n');
      }
    });
    process.stdin.on('end', () => {
      if (buffer.trim()) enqueue(buffer);
      buffer = '';
      finish();
    });
    process.stdin.on('close', finish);
    process.stdin.on('error', finish);
    process.stdout.on('error', () => {
      // 客户端关闭管道时直接结束，避免 EPIPE 崩溃
      finish();
    });
  });
}

export interface HttpServerOptions {
  host?: string;
  /** 健康检查附加信息 */
  health?: () => Record<string, unknown>;
}

export interface HttpServerHandle {
  port: number;
  host: string;
  url: string;
  server: Server;
  close: () => Promise<void>;
}

function setJson(res: ServerResponse, status: number, data: unknown): void {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function setCors(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Mcp-Session-Id');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error(`请求体过大（>${MAX_BODY_BYTES / 1024 / 1024}MB）`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * 启动 HTTP 服务。
 * - POST /mcp：JSON-RPC（支持单条或批量）
 * - GET  /health：健康检查
 * - GET  /：简要说明
 */
export function serveHttp(
  handler: JsonRpcHandler,
  port: number,
  options: HttpServerOptions = {}
): Promise<HttpServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const startedAt = Date.now();
  const server = createServer(async (req, res) => {
    setCors(res);
    const url = new URL(req.url ?? '/', `http://${host}`);
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        setJson(res, 200, {
          ok: true,
          name: 'ra2-asset-studio',
          transport: 'mcp-http',
          protocolVersion: '2024-11-05',
          uptimeMs: Date.now() - startedAt,
          pid: process.pid,
          ...(options.health ? options.health() : {}),
        });
        return;
      }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/mcp')) {
        setJson(res, url.pathname === '/mcp' ? 405 : 200, {
          ok: url.pathname === '/',
          name: 'ra2-asset-studio',
          mcpEndpoint: `http://${host}:${port}/mcp`,
          healthEndpoint: `http://${host}:${port}/health`,
          usage: 'POST 单条 JSON-RPC（或批量数组）到 /mcp；stdio 模式见 node dist/src/cli.js mcp',
          ...(url.pathname === '/mcp' ? { error: 'GET /mcp 不支持，请使用 POST' } : {}),
        });
        return;
      }
      if (req.method === 'POST' && (url.pathname === '/mcp' || url.pathname === '/')) {
        const body = await readBody(req);
        if (body.length === 0) {
          setJson(res, 400, makeError(null, -32700, '请求体为空，需要 JSON-RPC 消息'));
          return;
        }
        let message: unknown;
        try {
          message = JSON.parse(body.toString('utf8'));
        } catch (e) {
          setJson(
            res,
            400,
            makeError(null, -32700, `JSON 解析失败: ${e instanceof Error ? e.message : String(e)}`)
          );
          return;
        }
        const response = await handler(message);
        if (response === null) {
          // 只有通知，无响应体
          res.writeHead(202, { 'Content-Length': 0, 'Mcp-Session-Id': 'stateless' });
          res.end();
          return;
        }
        setJson(res, 200, response);
        return;
      }
      setJson(res, 404, {
        error: 'Not Found',
        paths: ['POST /mcp', 'GET /health'],
      });
    } catch (e) {
      setJson(res, 500, makeError(null, -32603, `内部错误: ${e instanceof Error ? e.message : String(e)}`));
    }
  });

  return new Promise<HttpServerHandle>((resolve, reject) => {
    const onError = (e: Error): void => {
      server.removeListener('listening', onListening);
      reject(e);
    };
    const onListening = (): void => {
      server.removeListener('error', onError);
      const addr = server.address() as AddressInfo | null;
      const actualPort = addr ? addr.port : port;
      resolve({
        port: actualPort,
        host,
        url: `http://${host}:${actualPort}`,
        server,
        close: () =>
          new Promise<void>((resolveClose, rejectClose) => {
            server.close((err) => (err ? rejectClose(err) : resolveClose()));
          }),
      });
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}
