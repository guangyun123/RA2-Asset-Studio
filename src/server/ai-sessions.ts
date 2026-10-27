/**
 * AI 会话持久化
 *
 * 为什么放服务端文件而不是浏览器 localStorage：
 *   · 关掉软件/换浏览器都不丢
 *   · 多个窗口看到同一份历史
 *   · 可以和「活动日志」一样被外部工具读到
 *
 * 文件：out/ai-sessions.json
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

export interface AiChatItem {
  role: 'user' | 'assistant';
  /** 纯文本；多模态时前端只存文字（图片不持久化，太大） */
  content: string;
  /** 这条消息是否曾带图 */
  hadImage?: boolean;
  at?: string;
}

export interface AiSession {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: AiChatItem[];
}

interface SessionFile {
  sessions: AiSession[];
  activeId: string | null;
}

const MAX_SESSIONS = 100;
const MAX_MESSAGES_PER_SESSION = 200;

function nowIso(): string {
  return new Date().toISOString();
}

function makeId(): string {
  return 's_' + Date.now().toString(36) + '_' + randomBytes(3).toString('hex');
}

/** 从第一条用户消息自动生成标题 */
function autoTitle(messages: AiChatItem[]): string {
  const first = messages.find((m) => m.role === 'user' && m.content && m.content.trim());
  if (!first) return '新对话';
  const t = first.content.trim().replace(/\s+/g, ' ').slice(0, 20);
  return first.content.trim().length > 20 ? t + '…' : t;
}

export class SessionStore {
  private filePath: string;
  private data: SessionFile;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.data = this.load();
  }

  private load(): SessionFile {
    try {
      if (!existsSync(this.filePath)) return { sessions: [], activeId: null };
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<SessionFile>;
      const sessions = Array.isArray(raw.sessions) ? raw.sessions : [];
      return {
        sessions: sessions.filter((s) => s && typeof s.id === 'string').map((s) => ({
          id: s.id,
          title: String(s.title || '未命名'),
          createdAt: String(s.createdAt || nowIso()),
          updatedAt: String(s.updatedAt || nowIso()),
          messages: Array.isArray(s.messages) ? s.messages.slice(-MAX_MESSAGES_PER_SESSION) : [],
        })),
        activeId: typeof raw.activeId === 'string' ? raw.activeId : null,
      };
    } catch {
      return { sessions: [], activeId: null };
    }
  }

  private persist(): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), 'utf8');
    } catch {
      /* 写入失败不影响运行 */
    }
  }

  /** 列表（不含完整消息，只给摘要） */
  list(): Array<{ id: string; title: string; createdAt: string; updatedAt: string; messageCount: number }> {
    return this.data.sessions
      .slice()
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
      .map((s) => ({
        id: s.id,
        title: s.title,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        messageCount: s.messages.length,
      }));
  }

  get(id: string): AiSession | null {
    return this.data.sessions.find((s) => s.id === id) ?? null;
  }

  getActive(): AiSession | null {
    if (this.data.activeId) {
      const s = this.get(this.data.activeId);
      if (s) return s;
    }
    // 没活跃会话时返回最近一个
    const sorted = this.data.sessions.slice().sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    return sorted[0] ?? null;
  }

  setActive(id: string): boolean {
    if (!this.get(id)) return false;
    this.data.activeId = id;
    this.persist();
    return true;
  }

  /** 新建会话（如果当前活跃会话是空的，直接复用它，避免堆一堆空会话） */
  create(title?: string): AiSession {
    const active = this.getActive();
    if (active && active.messages.length === 0) {
      if (title) {
        active.title = title;
        this.persist();
      }
      this.data.activeId = active.id;
      return active;
    }
    const s: AiSession = {
      id: makeId(),
      title: title || '新对话',
      createdAt: nowIso(),
      updatedAt: nowIso(),
      messages: [],
    };
    this.data.sessions.push(s);
    // 超出上限时删最旧的
    if (this.data.sessions.length > MAX_SESSIONS) {
      const sorted = this.data.sessions.slice().sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : 1));
      const drop = sorted[0];
      this.data.sessions = this.data.sessions.filter((x) => x.id !== drop.id);
    }
    this.data.activeId = s.id;
    this.persist();
    return s;
  }

  /** 追加消息（自动更新标题/时间） */
  append(sessionId: string, items: AiChatItem[]): AiSession | null {
    const s = this.get(sessionId);
    if (!s) return null;
    for (const it of items) {
      if (!it || (it.role !== 'user' && it.role !== 'assistant')) continue;
      s.messages.push({
        role: it.role,
        content: String(it.content || '').slice(0, 20000),
        hadImage: it.hadImage === true,
        at: it.at || nowIso(),
      });
    }
    if (s.messages.length > MAX_MESSAGES_PER_SESSION) {
      s.messages = s.messages.slice(-MAX_MESSAGES_PER_SESSION);
    }
    // 标题还是默认值时，用第一条用户消息自动生成
    if (s.title === '新对话' || !s.title) {
      s.title = autoTitle(s.messages);
    }
    s.updatedAt = nowIso();
    this.persist();
    return s;
  }

  rename(id: string, title: string): boolean {
    const s = this.get(id);
    if (!s) return false;
    s.title = String(title || '').trim().slice(0, 60) || '未命名';
    s.updatedAt = nowIso();
    this.persist();
    return true;
  }

  remove(id: string): boolean {
    const before = this.data.sessions.length;
    this.data.sessions = this.data.sessions.filter((s) => s.id !== id);
    if (this.data.sessions.length === before) return false;
    if (this.data.activeId === id) {
      const sorted = this.data.sessions.slice().sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
      this.data.activeId = sorted[0]?.id ?? null;
    }
    this.persist();
    return true;
  }

  clear(id: string): boolean {
    const s = this.get(id);
    if (!s) return false;
    s.messages = [];
    s.updatedAt = nowIso();
    this.persist();
    return true;
  }
}
