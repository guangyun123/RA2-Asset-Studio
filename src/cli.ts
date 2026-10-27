#!/usr/bin/env node
/**
 * 红警2素材工坊 - CLI 入口
 *
 * 用法：
 *   node dist/src/cli.js web [--port 7799] [--no-open]   启动 Web 服务
 *   node dist/src/cli.js mcp [--http]                    启动 MCP 服务（stdio 或 HTTP）
 *   node dist/src/cli.js help
 */
import { startServer, defaultConfig } from './server';
import { spawn } from 'node:child_process';

function openBrowser(url: string): void {
  // 跨平台打开默认浏览器
  const cmd =
    process.platform === 'win32'
      ? 'cmd'
      : process.platform === 'darwin'
        ? 'open'
        : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();
  } catch {
    /* ignore */
  }
}

function parseFlag(name: string, def: number): number {
  const argv = process.argv;
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] === name) {
      const v = Number(argv[i + 1]);
      if (Number.isFinite(v)) return v;
    }
  }
  return def;
}

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? 'web';
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(`红警2素材工坊 (RA2 Asset Studio)

用法:
  node dist/src/cli.js web [--port 7799] [--no-open]   启动 Web 服务
  node dist/src/cli.js mcp [--http] [--port 7800]      启动 MCP 服务（默认 stdio）
  node dist/src/cli.js help

环境:
  项目目录: ${process.cwd()}
`);
    return;
  }

  if (cmd === 'web') {
    const config = defaultConfig();
    const port = parseFlag('--port', config.port);
    const noOpen = process.argv.includes('--no-open');
    const { port: actualPort } = await startServer(port, config);
    const url = `http://127.0.0.1:${actualPort}`;
    console.log(`[ra2-studio] Web 服务已启动: ${url}`);
    console.log(`[ra2-studio] API: ${url}/api/health`);
    if (config.gameDir) console.log(`[ra2-studio] 游戏目录: ${config.gameDir}`);
    if (!noOpen) openBrowser(url);
    // 保持进程运行
    await new Promise(() => {
      /* never resolve */
    });
    return;
  }

  if (cmd === 'mcp') {
    const useHttp = process.argv.includes('--http');
    try {
      // 动态加载 MCP 模块（由 mcp-server 队友实现）
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const mcp = require('./mcp/server');
      if (useHttp) {
        const port = parseFlag('--port', 7800);
        await mcp.startMcpHttp(port);
        console.log(`[ra2-studio] MCP HTTP 服务已启动: http://127.0.0.1:${port}/mcp`);
        await new Promise(() => {});
      } else {
        await mcp.startMcpStdio();
      }
    } catch (e) {
      console.error('[ra2-studio] MCP 模块不可用:', e instanceof Error ? e.message : e);
      console.error('提示: 等待 MCP 模块构建完成 (src/mcp/server.ts)');
      process.exit(2);
    }
    return;
  }

  console.log(`未知命令: ${cmd}（用 node dist/src/cli.js help 查看用法）`);
  process.exit(1);
}

main().catch((e) => {
  console.error('[ra2-studio] 启动失败:', e);
  process.exit(1);
});
