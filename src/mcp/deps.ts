/**
 * 可选依赖探测：其他队友负责的模块可能尚未实现。
 *
 * 设计原则：
 *   - 通过动态 require 避免编译期强依赖（模块不存在时 tsc 不会报错）
 *   - 模块存在但执行出错时，抛出可读的中文错误，而不是静默崩溃
 */
export interface LoadedModule {
  /** require 到的模块对象（CommonJS 导出） */
  mod: Record<string, unknown>;
  /** 解析后的绝对路径（用于排查） */
  file: string;
}

/**
 * 尝试加载相对 src/mcp 的模块。
 * @param spec 例如 '../formats/mix' / '../engine/render'
 * @param sourceHint 展示给用户的人类可读路径，例如 'src/formats/mix.ts'
 */
export function tryLoad(spec: string, sourceHint: string): LoadedModule | null {
  const req: NodeRequire = require;
  let file: string | null = null;
  try {
    file = req.resolve(spec);
  } catch {
    file = null;
  }
  if (!file) return null;
  try {
    const mod = req(spec) as Record<string, unknown>;
    return { mod, file };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`加载 ${sourceHint} 失败（模块存在但执行出错）: ${msg}`);
  }
}

/** 模块是否已经存在（用于健康检查） */
export function hasOptionalModule(spec: string): boolean {
  try {
    require.resolve(spec);
    return true;
  } catch {
    return false;
  }
}
