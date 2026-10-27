/**
 * MCP 服务器测试（node:test）
 *
 * 覆盖：
 *   - stdio 行协议：initialize / notifications/initialized / ping / tools/list / tools/call
 *   - 读取工具：SHP / PAL / VXL
 *   - 渲染与创作链路：PNG 渲染、SHP 新建/绘制/写像素/导出、VXL → 8 方向 SHP
 *   - 错误处理：未知工具、缺失文件、未知方法
 *   - HTTP 通道：GET /health + POST /mcp
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startMcpHttp } from '../src/mcp/server';
import { parseShpFile } from '../src/formats/shp';
import { parseVxlFile } from '../src/formats/vxl';
import { loadPalette, quantizeRgba } from '../src/mcp/util';
import { renderVxlDirection } from '../src/mcp/voxel-render';

const PROJECT_ROOT = resolve(__dirname, '..', '..');
const FIX = join(PROJECT_ROOT, 'test', 'fixtures');
const CLI = join(PROJECT_ROOT, 'dist', 'src', 'cli.js');
/** 真实游戏 MIX（存在时用于验证官方 MIX 模块集成） */
const GAME_MIX = process.env.RA2_GAME_MIX || '';

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: any;
  error?: { code: number; message: string };
}

interface Pending {
  resolve: (r: JsonRpcResponse) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/** 极简 MCP stdio 客户端：按行读写 JSON-RPC */
class McpStdioClient {
  readonly child: ChildProcessWithoutNullStreams;
  stderr = '';
  /** 不带 id 的响应行（协议污染检测用） */
  readonly strayMessages: string[] = [];
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private closed = false;

  constructor() {
    this.child = spawn(process.execPath, [CLI, 'mcp'], {
      cwd: PROJECT_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.onData(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => {
      this.stderr += chunk;
    });
    this.child.on('exit', () => this.rejectAll(new Error(`MCP 进程已退出。stderr:\n${this.stderr}`)));
    this.child.on('error', (e) => this.rejectAll(e));
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let idx = this.buffer.indexOf('\n');
    while (idx >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(idx + 1);
      if (line.trim()) this.onLine(line);
      idx = this.buffer.indexOf('\n');
    }
  }

  private onLine(line: string): void {
    let msg: JsonRpcResponse;
    try {
      msg = JSON.parse(line) as JsonRpcResponse;
    } catch {
      throw new Error(`收到非 JSON 的 stdout 行: ${line.slice(0, 200)}`);
    }
    const id = msg.id;
    if (typeof id !== 'number') {
      this.strayMessages.push(line);
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.resolve(msg);
  }

  private rejectAll(error: Error): void {
    if (this.closed) return;
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  request(method: string, params?: unknown, timeoutMs = 30000): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) };
    return this.expect(id, method, timeoutMs, () => this.child.stdin.write(`${JSON.stringify(payload)}\n`));
  }

  /**
   * 把同一条 JSON-RPC 消息拆成多段写入，验证 stdio 行缓冲
   * （base64 大消息跨 chunk 的场景）。
   */
  requestSplit(
    method: string,
    params: unknown,
    splitAt: number,
    timeoutMs = 30000
  ): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
    return this.expect(id, method, timeoutMs, () => {
      const cut = Math.max(1, Math.min(payload.length - 1, splitAt));
      this.child.stdin.write(payload.slice(0, cut));
      setTimeout(() => {
        try {
          this.child.stdin.write(payload.slice(cut));
        } catch {
          /* 进程可能已退出，由超时兜底 */
        }
      }, 40);
    });
  }

  private expect(
    id: number,
    method: string,
    timeoutMs: number,
    send: () => void
  ): Promise<JsonRpcResponse> {
    return new Promise<JsonRpcResponse>((resolveP, rejectP) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectP(new Error(`请求超时: ${method}。stderr:\n${this.stderr}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveP, reject: rejectP, timer });
      send();
    });
  }

  notify(method: string, params?: unknown): void {
    this.child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })}\n`
    );
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await new Promise<void>((resolveP) => {
      const timer = setTimeout(() => {
        if (!this.child.killed) this.child.kill();
        resolveP();
      }, 3000);
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolveP();
      });
      try {
        this.child.stdin.end();
      } catch {
        /* ignore */
      }
    });
  }
}

let client: McpStdioClient;
let initResponse: JsonRpcResponse;
let workDir: string;

function parseToolJson(response: JsonRpcResponse): any {
  assert.ok(response.result, `缺少 result: ${JSON.stringify(response.error ?? response)}`);
  assert.notEqual(response.result.isError, true, `工具返回错误: ${JSON.stringify(response.result)}`);
  const text = response.result.content?.find((c: any) => c.type === 'text')?.text;
  assert.ok(typeof text === 'string' && text.length > 0, '工具未返回 text 内容');
  return JSON.parse(text);
}

function toolErrorText(response: JsonRpcResponse): string {
  assert.equal(response.result?.isError, true, `预期工具错误，实际: ${JSON.stringify(response.result)}`);
  const text = response.result.content?.[0]?.text;
  assert.equal(typeof text, 'string');
  return text as string;
}

before(async () => {
  mkdirSync(join(PROJECT_ROOT, 'out'), { recursive: true });
  workDir = mkdtempSync(join(PROJECT_ROOT, 'out', 'mcp-test-'));
  client = new McpStdioClient();
  initResponse = await client.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'ra2-mcp-test', version: '0.0.0' },
  });
  client.notify('notifications/initialized');
});

after(async () => {
  if (client) await client.close();
  if (workDir && existsSync(workDir)) rmSync(workDir, { recursive: true, force: true });
});

/** 仓库不自带游戏样本；没有样本时相关测试自动跳过 */
const hasSample = (() => {
  try {
    const fs2 = require('node:fs');
    const path2 = require('node:path');
    const candidates = [
      path2.join(__dirname, '..', '..', 'test', 'fixtures'),
      path2.join(__dirname, '..', 'fixtures'),
    ];
    for (const dir of candidates) {
      if (!fs2.existsSync(dir)) continue;
      const files = fs2.readdirSync(dir);
      if (files.some((f: string) => /\.(shp|pal|vxl|hva|vpl)$/i.test(f))) return true;
    }
    return false;
  } catch (e) {
    return false;
  }
})();

test('initialize：返回协议版本 / tools 能力 / serverInfo', { skip: !hasSample }, () => {
  assert.equal(initResponse.jsonrpc, '2.0');
  assert.ok(initResponse.result, 'initialize 没有 result');
  assert.equal(initResponse.result.protocolVersion, '2024-11-05');
  assert.deepEqual(initResponse.result.capabilities.tools, {});
  assert.equal(initResponse.result.serverInfo.name, 'ra2-asset-studio');
  assert.equal(initResponse.result.serverInfo.version, '0.1.0');
});

test('ping：返回空对象', { skip: !hasSample }, async () => {
  const res = await client.request('ping');
  assert.deepEqual(res.result, {});
});

test('tools/list：包含全部核心工具且 schema 合法', { skip: !hasSample }, async () => {
  const res = await client.request('tools/list');
  const tools = res.result?.tools;
  assert.ok(Array.isArray(tools), 'tools 不是数组');
  const names = tools.map((t: any) => t.name);
  const required = [
    'list_samples',
    'read_shp_info',
    'read_vxl_info',
    'read_hva_info',
    'read_pal_info',
    'render_shp_frame',
    'render_vxl_view',
    'render_vxl_8dirs',
    'vxl_to_shp',
    'shp_create',
    'shp_set_pixels',
    'shp_draw_rect',
    'shp_import_png',
    'shp_export_frames',
    'pal_set_color',
    'mix_list',
    'mix_extract',
    'render_turntable',
    'sprite_sheet',
  ];
  for (const name of required) assert.ok(names.includes(name), `缺少工具: ${name}`);
  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string');
    assert.equal(tool.inputSchema?.type, 'object', `${tool.name} inputSchema 不是 object`);
    assert.equal(typeof tool.inputSchema.properties, 'object', `${tool.name} 缺少 properties`);
  }
  // HVA 参数统一为 hvaPath（render_vxl_view / render_vxl_8dirs / render_turntable）
  for (const name of ['render_vxl_view', 'render_vxl_8dirs', 'render_turntable']) {
    const toolDef: any = tools.find((t: any) => t.name === name);
    assert.ok(toolDef, `缺少工具 ${name}`);
    assert.ok(toolDef.inputSchema.properties.hvaPath, `${name} 缺少 hvaPath 参数`);
  }
});

test('read_shp_info：解析 ECM.shp（42×20 / 1 帧 / RLE-Zero）', { skip: !hasSample }, async () => {
  const res = await client.request('tools/call', {
    name: 'read_shp_info',
    arguments: { path: join(FIX, 'ECM.shp') },
  });
  const info = parseToolJson(res);
  assert.equal(info.width, 42);
  assert.equal(info.height, 20);
  assert.equal(info.frameCount, 1);
  assert.equal(info.frames[0].compression, 3);
  assert.equal(info.frames[0].width * info.frames[0].height, info.frames[0].pixelBytes);
});

test('read_pal_info：返回 256 色', { skip: !hasSample }, async () => {
  const res = await client.request('tools/call', {
    name: 'read_pal_info',
    arguments: { path: join(FIX, 'unittem.pal') },
  });
  const info = parseToolJson(res);
  assert.equal(info.colors.length, 256);
  assert.equal(info.colors[0].index, 0);
  assert.ok(info.colors.some((c: any) => c.r8 > 0 || c.g8 > 0 || c.b8 > 0), '调色板全黑？');
});

test('list_samples：按目录与类型过滤', { skip: !hasSample }, async () => {
  const res = await client.request('tools/call', {
    name: 'list_samples',
    arguments: { dir: join(PROJECT_ROOT, 'test', 'fixtures'), kind: 'shp,pal' },
  });
  const info = parseToolJson(res);
  assert.ok(Array.isArray(info.roots) && info.roots.length === 1);
  assert.ok(info.files.shp.some((f: any) => f.path.endsWith('ECM.shp')), '未列出 ECM.shp');
  assert.ok(info.files.pal.some((f: any) => f.path.endsWith('unittem.pal')), '未列出 unittem.pal');
  assert.deepEqual(info.files.vxl, [], '类型过滤未生效');
  assert.ok(info.total >= 2);
});

test('read_vxl_info：解析 xv-24tur.vxl（1 节 186×93×55）', { skip: !hasSample }, async () => {  const res = await client.request('tools/call', {
    name: 'read_vxl_info',
    arguments: { path: join(FIX, 'xv-24tur.vxl') },
  });
  const info = parseToolJson(res);
  assert.equal(info.sectionCount, 1);
  assert.equal(info.sections[0].name, 'Body');
  assert.equal(info.sections[0].xSize, 186);
  assert.equal(info.sections[0].ySize, 93);
  assert.equal(info.sections[0].zSize, 55);
  assert.ok(info.sections[0].voxels > 5000);
});

test('render_shp_frame：输出 PNG 并内联图片内容', { skip: !hasSample }, async () => {
  const outPath = join(workDir, 'ecm_frame.png');
  const res = await client.request('tools/call', {
    name: 'render_shp_frame',
    arguments: { path: join(FIX, 'ECM.shp'), index: 0, outPath },
  });
  const info = parseToolJson(res);
  assert.ok(existsSync(outPath));
  const png = readFileSync(outPath);
  assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  const image = res.result.content.find((c: any) => c.type === 'image');
  assert.ok(image, '未内联 image 内容');
  assert.equal(image.mimeType, 'image/png');
  assert.ok(image.data.length > 20);
  assert.equal(info.width, 26);
  assert.equal(info.height, 9);
});

test('创作链路：shp_create → shp_draw_rect → shp_set_pixels → shp_export_frames', { skip: !hasSample }, async () => {
  const shpPath = join(workDir, 'created.shp');
  let res = await client.request('tools/call', {
    name: 'shp_create',
    arguments: { outPath: shpPath, width: 32, height: 24, frameCount: 2 },
  });
  parseToolJson(res);

  res = await client.request('tools/call', {
    name: 'shp_draw_rect',
    arguments: { path: shpPath, frame: 0, x: 2, y: 3, w: 10, h: 8, colorIndex: 40 },
  });
  const rect = parseToolJson(res);
  assert.equal(rect.modifiedPixels, 80);
  assert.equal(rect.clipped, false);

  // 写入第 2 帧：三行像素图案（每行 32 字节）
  const pixels = Buffer.alloc(32 * 24);
  for (let y = 0; y < 5; y++) for (let x = 0; x < 32; x++) pixels[y * 32 + x] = 7;
  res = await client.request('tools/call', {
    name: 'shp_set_pixels',
    arguments: { path: shpPath, index: 1, pixelsBase64: pixels.toString('base64') },
  });
  const written = parseToolJson(res);
  assert.equal(written.nonTransparentPixels, 5 * 32);

  res = await client.request('tools/call', {
    name: 'shp_export_frames',
    arguments: { path: shpPath, outDir: join(workDir, 'created_frames') },
  });
  const exported = parseToolJson(res);
  assert.equal(exported.frameCount, 2);
  for (const f of exported.files) assert.ok(existsSync(f.path), `缺少导出文件: ${f.path}`);

  const shp = parseShpFile(shpPath);
  assert.equal(shp.width, 32);
  assert.equal(shp.height, 24);
  assert.equal(shp.frames.length, 2);
  assert.equal(shp.frames[0].pixels[3 * 32 + 2], 40);
  assert.equal(shp.frames[1].pixels[0], 7);
  assert.equal(shp.frames[1].pixels[10 * 32], 0);
});

test('stdio 行缓冲：大消息拆成多段写入仍能正确解析', { skip: !hasSample }, async () => {
  const shpPath = join(workDir, 'big.shp');
  let res = await client.request('tools/call', {
    name: 'shp_create',
    arguments: { outPath: shpPath, width: 64, height: 64, frameCount: 1 },
  });
  parseToolJson(res);

  const pixels = Buffer.alloc(64 * 64, 9);
  const base64 = pixels.toString('base64');
  // 消息总长约 5.5KB，从中间拆开写入（落在 base64 内部）
  res = await client.requestSplit(
    'tools/call',
    { name: 'shp_set_pixels', arguments: { path: shpPath, index: 0, pixelsBase64: base64 } },
    300
  );
  const info = parseToolJson(res);
  assert.equal(info.nonTransparentPixels, 64 * 64);
  const shp = parseShpFile(shpPath);
  assert.equal(shp.frames[0].pixels[123], 9);
});

test('tools/call：params 非法时返回 -32602', { skip: !hasSample }, async () => {
  const res = await client.request('tools/call', []);
  assert.ok(res.error, '应返回 JSON-RPC error');
  assert.equal(res.error?.code, -32602);
});

test('render_vxl_view：渲染方向并落盘 PNG（官方或内置渲染器）', { skip: !hasSample }, async () => {
  const outPath = join(workDir, 'xv24tur_s.png');
  const res = await client.request('tools/call', {
    name: 'render_vxl_view',
    arguments: { path: join(FIX, 'xv-24tur.vxl'), direction: 0, outPath },
  });
  const info = parseToolJson(res);
  assert.ok(existsSync(outPath));
  assert.ok(info.width > 50 && info.height > 50);
  assert.ok(['engine', 'builtin'].includes(info.renderer));
  const png = readFileSync(outPath);
  assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
});

test('render_vxl_view：schema 参数 hvaPath 生效（不再只读 args.hva）', { skip: !hasSample }, async () => {
  const outPath = join(workDir, 'xv24tur_hva.png');
  const hvaPath = join(FIX, 'xv-24tur.hva');
  const res = await client.request('tools/call', {
    name: 'render_vxl_view',
    arguments: {
      path: join(FIX, 'xv-24tur.vxl'),
      hvaPath,
      hvaFrame: 0,
      direction: 2,
      inline: false,
      outPath,
    },
  });
  const info = parseToolJson(res);
  assert.equal(info.hvaPath, hvaPath, 'hvaPath 未被识别/回填');
  assert.equal(info.hvaFrame, 0);
  assert.ok(existsSync(outPath));
});

test('render_vxl_8dirs：输出 8 个方向 PNG（hvaPath 生效，文件落在 out 下）', { skip: !hasSample }, async () => {
  const outDir = join(workDir, '8dirs');
  const hvaPath = join(FIX, 'xv-24tur.hva');
  const res = await client.request('tools/call', {
    name: 'render_vxl_8dirs',
    arguments: { path: join(FIX, 'xv-24tur.vxl'), hvaPath, hvaFrame: 0, outDir },
  });
  const info = parseToolJson(res);
  assert.equal(info.frameCount, 8);
  assert.equal(info.files.length, 8);
  assert.equal(info.hvaPath, hvaPath);
  for (const f of info.files) {
    assert.ok(existsSync(f.path), `PNG 未落盘: ${f.path}`);
    assert.ok(f.path.startsWith(join(PROJECT_ROOT, 'out')), `PNG 不在 out/ 下: ${f.path}`);
    assert.equal(f.width, info.files[0].width);
  }
});

test('vxl_to_shp：生成 8 帧 SHP 且可被解析', { skip: !hasSample }, async () => {
  const outPath = join(workDir, 'xv24tur_8dirs.shp');
  const res = await client.request('tools/call', {
    name: 'vxl_to_shp',
    arguments: { vxlPath: join(FIX, 'xv-24tur.vxl'), outPath },
  });
  const info = parseToolJson(res);
  assert.equal(info.frameCount, 8);
  assert.ok(existsSync(outPath));
  const shp = parseShpFile(outPath);
  assert.equal(shp.frames.length, 8);
  assert.ok(shp.width > 50 && shp.height > 50);
});

test('shp_import_png：PNG 转 SHP', { skip: !hasSample }, async () => {
  // 先用 render_shp_frame 生成一张 PNG，再导入
  const pngPath = join(workDir, 'source.png');
  let res = await client.request('tools/call', {
    name: 'render_shp_frame',
    arguments: { path: join(FIX, 'ECM.shp'), outPath: pngPath, inline: false },
  });
  parseToolJson(res);
  const outPath = join(workDir, 'imported.shp');
  res = await client.request('tools/call', {
    name: 'shp_import_png',
    arguments: { imagePath: pngPath, outPath, palettePath: join(FIX, 'unittem.pal') },
  });
  const info = parseToolJson(res);
  assert.ok(existsSync(outPath));
  const shp = parseShpFile(outPath);
  assert.equal(shp.frames.length, 1);
  assert.equal(shp.width, info.width);
  assert.equal(shp.height, info.height);
});

test('pal_set_color：新建并写入调色板颜色', { skip: !hasSample }, async () => {
  const palPath = join(workDir, 'custom.pal');
  const res = await client.request('tools/call', {
    name: 'pal_set_color',
    arguments: { path: palPath, index: 5, r: 255, g: 128, b: 0, range: '8bit' },
  });
  const info = parseToolJson(res);
  assert.ok(existsSync(palPath));
  assert.equal(readFileSync(palPath).length, 768);
  assert.equal(info.after.r, 63);
  assert.equal(info.after.g, 32);
  assert.equal(info.after.b, 0);
});

test('错误处理：未知工具 / 文件不存在 / 未知方法', { skip: !hasSample }, async () => {
  let res = await client.request('tools/call', {
    name: 'not_a_real_tool',
    arguments: {},
  });
  assert.match(toolErrorText(res), /未知工具/);

  res = await client.request('tools/call', {
    name: 'read_shp_info',
    arguments: { path: join(workDir, 'missing.shp') },
  });
  assert.match(toolErrorText(res), /文件不存在/);

  res = await client.request('no/such/method');
  assert.ok(res.error, '未知方法应返回 JSON-RPC error');
  assert.equal(res.error?.code, -32601);
});

test('HTTP 通道：GET /health + POST /mcp（initialize / tools/list）', { skip: !hasSample }, async () => {
  const handle = await startMcpHttp(0, '127.0.0.1');
  try {
    const healthRes = await fetch(handle.healthUrl);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as any;
    assert.equal(health.ok, true);
    assert.equal(health.transport, 'mcp-http');
    assert.ok(health.toolCount >= 19);

    const initRes = await fetch(handle.mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'http-test' } },
      }),
    });
    assert.equal(initRes.status, 200);
    const init = (await initRes.json()) as JsonRpcResponse;
    assert.equal(init.result?.serverInfo?.name, 'ra2-asset-studio');

    const listRes = await fetch(handle.mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    const list = (await listRes.json()) as JsonRpcResponse;
    assert.ok(Array.isArray(list.result?.tools));
    assert.ok(list.result.tools.length >= 19);

    // 通知：HTTP 返回 202（无响应体）
    const noteRes = await fetch(handle.mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(noteRes.status, 202);

    // 批量请求：返回等长响应数组
    const batchRes = await fetch(handle.mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 10, method: 'ping' },
        { jsonrpc: '2.0', id: 11, method: 'tools/list' },
      ]),
    });
    assert.equal(batchRes.status, 200);
    const batch = (await batchRes.json()) as JsonRpcResponse[];
    assert.equal(batch.length, 2);
    assert.deepEqual(batch[0].result, {});
    assert.ok(Array.isArray(batch[1].result?.tools));
  } finally {
    await handle.close();
  }
});

test('stdio 协议整洁：通知不产生任何响应行', { skip: !hasSample }, () => {
  assert.deepEqual(client.strayMessages, [], `发现无 id 的响应: ${client.strayMessages.join('\n')}`);
});

test('mix_list：真实游戏 MIX（样本缺失时跳过）', { skip: !existsSync(GAME_MIX) }, async () => {
  const res = await client.request('tools/call', {
    name: 'mix_list',
    arguments: { path: GAME_MIX, limit: 8 },
  });
  const info = parseToolJson(res);
  assert.equal(info.source, 'formats/mix');
  assert.ok(info.fileCount > 100, `文件数异常: ${info.fileCount}`);
  assert.ok(info.entries.length > 0);
  assert.ok(info.namesResolved, '应从 MIX 内文件名库解析出名字');
  assert.ok(
    info.entries.some((e: any) => typeof e.name === 'string' && /\.(pcx|wav|shp|vxl)$/i.test(e.name)),
    '条目名称看起来不是真实文件名'
  );
});

test('mix_extract：从真实 MIX 按文件名解包（样本缺失时跳过）', { skip: !existsSync(GAME_MIX) }, async () => {
  const outDir = join(workDir, 'mix-extract');
  const res = await client.request('tools/call', {
    name: 'mix_extract',
    arguments: { path: GAME_MIX, outDir, filter: 'expandproductionicon' },
  });
  const info = parseToolJson(res);
  assert.equal(info.extracted, 1);
  assert.equal(info.namesResolved, true);
  const file = info.files[0] as string;
  assert.ok(existsSync(file));
  // expandproductionicon.pcx 应为 PCX（首字节 0x0A）
  assert.equal(readFileSync(file)[0], 0x0a);
});

test('内置量化：最近色映射、索引 0 透明、调色板缓存隔离', { skip: !hasSample }, () => {
  const palette = loadPalette(join(FIX, 'unittem.pal'));
  const rgba = new Uint8Array(4 * 4); // 4 个像素
  // 像素 0：全透明
  rgba[3] = 0;
  // 像素 1：调色板索引 20 的颜色
  const c20 = 20;
  rgba[4] = palette.lut[c20 * 4];
  rgba[5] = palette.lut[c20 * 4 + 1];
  rgba[6] = palette.lut[c20 * 4 + 2];
  rgba[7] = 255;
  // 像素 2：调色板索引 100 的颜色
  const c100 = 100;
  rgba[8] = palette.lut[c100 * 4];
  rgba[9] = palette.lut[c100 * 4 + 1];
  rgba[10] = palette.lut[c100 * 4 + 2];
  rgba[11] = 255;
  const idx = quantizeRgba(rgba, palette.lut);
  assert.equal(idx[0], 0);
  assert.equal(idx[1], c20);
  assert.equal(idx[2], c100);

  // 交换 1 号与 20 号颜色：用一个新 LUT，验证缓存不会串用旧调色板
  const lut2 = new Uint8Array(palette.lut);
  for (let k = 0; k < 4; k++) {
    lut2[1 * 4 + k] = palette.lut[c20 * 4 + k];
    lut2[c20 * 4 + k] = palette.lut[1 * 4 + k];
  }
  const idx2 = quantizeRgba(rgba, lut2);
  assert.equal(idx2[0], 0);
  assert.equal(idx2[1], 1, '不同调色板复用了旧缓存');
});

test('内置兜底渲染器：无官方引擎时仍能产出非空图像', { skip: !hasSample }, () => {
  const vxl = parseVxlFile(join(FIX, 'xv-24tur.vxl'));
  const palette = loadPalette(join(FIX, 'unittem.pal'));
  const img = renderVxlDirection(vxl, { palette: palette.lut, direction: 0 });
  assert.ok(img.width > 50 && img.height > 50, `尺寸异常: ${img.width}x${img.height}`);
  let opaque = 0;
  for (let i = 3; i < img.rgba.length; i += 4) if (img.rgba[i] !== 0) opaque++;
  assert.ok(opaque > 1000, `不透明像素太少: ${opaque}`);
});
