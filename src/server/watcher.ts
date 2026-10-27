/**
 * 文件监视 —— 让界面能看到「AI 改了文件」
 *
 * 背景：
 *   外部 Agent（DSH / MCP / 脚本）调用工坊 API 后，产物落在 out/ 下。
 *   但界面不知道文件变了，用户只看到「AI 说做完了」而画面没动。
 *
 * 做法：
 *   用 fs.watch 递归监听 out/，把变化防抖后转成事件。
 *   事件由 server 推给 SSE 客户端，前端据此刷新对应面板。
 *
 * 设计取舍：
 *   · 只监听 out/（产物目录），不监听整个项目（避免 node_modules 噪声）
 *   · 防抖 600ms（写文件往往伴随多次 change 事件）
 *   · 忽略临时文件（.tmp / .swp / ~ 结尾）
 */

import { watch, existsSync, mkdirSync, type FSWatcher } from 'node:fs';
import { join, relative, extname } from 'node:path';

export interface FileChangeEvent {
  /** 相对 out/ 的路径（统一用 / 分隔） */
  path: string;
  /** 扩展名小写（含点） */
  ext: string;
  /** 事件类型 */
  action: 'change' | 'rename';
  /** ISO 时间 */
  at: string;
}

export interface WatcherOptions {
  /** 要监听的根目录（通常是 PROJECT_ROOT/out） */
  root: string;
  /** 收到变化时的回调（已防抖、已过滤） */
  onChange: (events: FileChangeEvent[]) => void;
  /** 防抖窗口（毫秒），默认 600 */
  debounceMs?: number;
}

const IGNORED_SUFFIX = ['.tmp', '.swp', '.temp'];
const IGNORED_NAME = ['.DS_Store', 'Thumbs.db'];

/** 是否是我们关心的文件 */
function shouldReport(rel: string): boolean {
  const name = rel.split('/').pop() ?? '';
  if (!name) return false;
  if (IGNORED_NAME.includes(name)) return false;
  if (IGNORED_SUFFIX.some((s) => name.endsWith(s))) return false;
  if (name.startsWith('~')) return false;
  return true;
}

export interface WatcherHandle {
  close: () => void;
  /** 当前是否在监听 */
  active: () => boolean;
}

/**
 * 开始监听目录。
 * 返回句柄用于停止。
 */
export function startWatcher(opts: WatcherOptions): WatcherHandle {
  const root = opts.root;
  const debounceMs = Math.max(100, opts.debounceMs ?? 600);
  if (!existsSync(root)) {
    try {
      mkdirSync(root, { recursive: true });
    } catch {
      // 创建失败就不监听（不影响主流程）
      return { close: () => {}, active: () => false };
    }
  }

  const pending = new Map<string, FileChangeEvent>();
  let timer: NodeJS.Timeout | null = null;
  let watcher: FSWatcher | null = null;
  let closed = false;

  const flush = (): void => {
    timer = null;
    if (!pending.size) return;
    const events = Array.from(pending.values());
    pending.clear();
    try {
      opts.onChange(events);
    } catch {
      // 回调里出错不影响监听
    }
  };

  try {
    watcher = watch(root, { recursive: true }, (eventType, filename) => {
      if (closed || !filename) return;
      const rel = String(filename).replace(/\\/g, '/');
      if (!shouldReport(rel)) return;
      const ext = extname(rel).toLowerCase();
      pending.set(rel, {
        path: rel,
        ext,
        action: eventType === 'rename' ? 'rename' : 'change',
        at: new Date().toISOString(),
      });
      if (timer) clearTimeout(timer);
      timer = setTimeout(flush, debounceMs);
    });
  } catch {
    return { close: () => {}, active: () => false };
  }

  return {
    close: () => {
      closed = true;
      if (timer) clearTimeout(timer);
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // 忽略
        }
      }
    },
    active: () => !closed,
  };
}

/** 把 out/ 内的相对路径归类到「哪个面板关心」 */
export type PanelKind = 'shp' | 'vxl' | 'pal' | 'mix' | 'tmp' | 'skel' | 'style' | 'pixel' | 'other';

export function classifyPath(rel: string): PanelKind {
  const r = rel.toLowerCase().replace(/\\/g, '/');
  // Windows 的递归 watch 有时只给目录名（没有文件名），所以先按目录名匹配
  const first = r.split('/')[0];
  if (r.startsWith('skel/') || first === 'skel') return 'skel';
  if (r.startsWith('style/') || r.startsWith('style-test/') || r.startsWith('style-verify/')
    || first === 'style' || first === 'style-test' || first === 'style-verify') return 'style';
  if (r.startsWith('pixel/') || first === 'pixel' || first === 'pixelize-test') return 'pixel';
  if (r.startsWith('tmp/') || first === 'tmp') return 'tmp';
  if (r.endsWith('.shp')) return 'shp';
  if (r.endsWith('.vxl')) return 'vxl';
  if (r.endsWith('.pal')) return 'pal';
  if (r.endsWith('.mix')) return 'mix';
  if (r.endsWith('.tem') || r.endsWith('.sno') || r.endsWith('.urb') || r.endsWith('.des') || r.endsWith('.lun')) return 'tmp';
  return 'other';
}
