/**
 * AI 会话存储的单例
 *
 * 为什么单独一个文件：MCP 工具（inspect.ts）和 HTTP 服务（index.ts）
 * 都需要访问会话数据，如果建在 index.ts 里会造成循环依赖。
 */
import { join } from 'node:path';
import { SessionStore } from './ai-sessions';

let inst: SessionStore | null = null;

/** 取全局会话存储（首次调用时创建） */
export function getSessionStore(rootDir: string): SessionStore {
  if (!inst) {
    inst = new SessionStore(join(rootDir, 'out', 'ai-sessions.json'));
  }
  return inst;
}
