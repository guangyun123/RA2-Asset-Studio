/**
 * 渲染器适配层：优先使用 render-engine 的 src/engine/render.ts，缺失时回退到内置近似渲染。
 *
 * 官方模块的导出签名尚未固定，因此这里做「多候选导出名 + 多种参数形态 + 多种返回值形态」的适配；
 * 一旦官方模块可用且返回可识别的图像，就优先采用并把来源标为 engine。
 */
import { Hva } from '../formats/hva';
import { Vxl } from '../formats/vxl';
import { decodePng, RgbaImage } from './png';
import { tryLoad } from './deps';
import { renderVxl8Directions, renderVxlDirection, VxlRenderOptions } from './voxel-render';

export interface VxlRenderInput {
  vxl: Vxl;
  hva?: Hva;
  hvaFrame?: number;
  /** 1024 字节 RGBA 调色板查找表 */
  palette: Uint8Array;
  scale?: number;
}

export interface RenderOutcome {
  images: RgbaImage[];
  source: 'engine' | 'builtin';
  warnings: string[];
}

export interface SingleRenderOutcome {
  image: RgbaImage;
  source: 'engine' | 'builtin';
  warnings: string[];
}

const ENGINE_SOURCE = 'src/engine/render.ts';

interface EngineBinding {
  mod: Record<string, unknown>;
  directions?: (...args: unknown[]) => unknown;
  view?: (...args: unknown[]) => unknown;
  angle?: (...args: unknown[]) => unknown;
}

let cachedBinding: EngineBinding | null | undefined;

function loadEngine(): EngineBinding | null {
  if (cachedBinding !== undefined) return cachedBinding;
  try {
    const loaded = tryLoad('../engine/render', ENGINE_SOURCE);
    if (!loaded) {
      cachedBinding = null;
      return null;
    }
    const mod = loaded.mod;
    const pick = (names: string[]): ((...args: unknown[]) => unknown) | undefined => {
      for (const n of names) {
        const v = mod[n];
        if (typeof v === 'function') return v as (...args: unknown[]) => unknown;
      }
      return undefined;
    };
    const binding: EngineBinding = {
      mod,
      directions: pick([
        'renderVxlDirections',
        'renderVxl8',
        'render8Directions',
        'renderDirections',
        'renderAllDirections',
        'renderVxlToImages',
      ]),
      view: pick(['renderVxlView', 'renderVxlFrame', 'renderDirection', 'renderVxl', 'renderVxlToRgba']),
      angle: pick(['renderVxlAngle', 'renderAngle', 'renderTurntableFrame']),
    };
    cachedBinding = binding.directions || binding.view || binding.angle ? binding : null;
    return cachedBinding;
  } catch {
    cachedBinding = null;
    return null;
  }
}

/** 供健康检查/工具描述使用：官方渲染器是否可用 */
export function engineRenderAvailable(): boolean {
  return loadEngine() !== null;
}

function looksLikePng(data: Uint8Array): boolean {
  return (
    data.length > 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47
  );
}

function asNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** 把官方渲染器可能返回的各种形态统一成 RGBA 图像 */
function normalizeImage(raw: unknown, depth = 0): RgbaImage | null {
  if (raw == null || depth > 3) return null;
  if (raw instanceof Uint8Array) {
    if (looksLikePng(raw)) {
      try {
        return decodePng(raw);
      } catch {
        return null;
      }
    }
    return null;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const img = normalizeImage(item, depth + 1);
      if (img) return img;
    }
    return null;
  }
  if (typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  for (const key of ['image', 'rgbaImage', 'result', 'frame']) {
    const img = normalizeImage(o[key], depth + 1);
    if (img) return img;
  }
  const width = asNumber(o.width) ?? asNumber(o.w);
  const height = asNumber(o.height) ?? asNumber(o.h);
  const data = o.rgba ?? o.data ?? o.pixels ?? o.rgbaData;
  if (width && height && data instanceof Uint8Array) {
    if (looksLikePng(data)) {
      try {
        return decodePng(data);
      } catch {
        return null;
      }
    }
    if (data.length === width * height * 4) return { width, height, rgba: new Uint8Array(data) };
  }
  for (const key of ['png', 'buffer', 'bytes']) {
    const v = o[key];
    if (v instanceof Uint8Array && looksLikePng(v)) {
      try {
        return decodePng(v);
      } catch {
        return null;
      }
    }
  }
  return null;
}

function normalizeImages(raw: unknown): Array<{ image: RgbaImage; direction?: number }> {
  const out: Array<{ image: RgbaImage; direction?: number }> = [];
  const push = (item: unknown): void => {
    const img = normalizeImage(item);
    if (!img) return;
    let direction: number | undefined;
    if (item && typeof item === 'object') {
      const d = asNumber((item as Record<string, unknown>).direction) ?? asNumber((item as Record<string, unknown>).dir);
      if (d !== null) direction = d;
    }
    out.push({ image: img, direction });
  };
  if (Array.isArray(raw)) {
    raw.forEach(push);
  } else if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    for (const key of ['frames', 'images', 'directions', 'result']) {
      if (Array.isArray(o[key])) {
        (o[key] as unknown[]).forEach(push);
        break;
      }
    }
  }
  if (out.length > 0 && out.every((x) => x.direction !== undefined)) {
    out.sort((a, b) => (a.direction as number) - (b.direction as number));
  }
  return out;
}

function baseOptions(input: VxlRenderInput, direction?: number): Record<string, unknown> {
  return {
    direction,
    dir: direction,
    hva: input.hva,
    hvaPath: input.hva,
    hvaFrame: input.hvaFrame ?? 0,
    frame: input.hvaFrame ?? 0,
    palette: input.palette,
    paletteRgba: input.palette,
    paletteLut: input.palette,
    scale: input.scale ?? 1,
    background: null,
    transparent: true,
  };
}

function callEngineView(binding: EngineBinding, input: VxlRenderInput, direction: number): RgbaImage | null {
  const fn = binding.view;
  if (!fn) return null;
  const opts = baseOptions(input, direction);
  const attempts: Array<() => unknown> = [
    () => fn(input.vxl, opts),
    () => fn(input.vxl, direction, opts),
    () => fn(input.vxl, { ...opts, direction }),
  ];
  for (const attempt of attempts) {
    try {
      const raw = attempt();
      const img = normalizeImage(raw);
      if (img) return img;
    } catch {
      /* 尝试下一个调用形态 */
    }
  }
  return null;
}

function callEngineDirections(binding: EngineBinding, input: VxlRenderInput): RgbaImage[] | null {
  const fn = binding.directions;
  if (!fn) return null;
  const opts = baseOptions(input);
  const attempts: Array<() => unknown> = [() => fn(input.vxl, opts), () => fn(input.vxl)];
  for (const attempt of attempts) {
    try {
      const raw = attempt();
      const images = normalizeImages(raw);
      if (images.length > 0) return images.map((x) => x.image);
    } catch {
      /* 尝试下一个调用形态 */
    }
  }
  return null;
}

function builtinWarnings(): string[] {
  return [
    `${ENGINE_SOURCE} 尚不可用（或未提供可识别的渲染接口），已使用 MCP 内置近似渲染器；` +
      `预览可用于构图/方向检查，最终像素效果以官方渲染器为准。`,
  ];
}

function engineWarnings(reason: string): string[] {
  return [`官方渲染器调用失败（${reason}），已回退到 MCP 内置近似渲染器。`];
}

/** 渲染 8 方向（顺序 [S, SW, W, NW, N, NE, E, SE]） */
export function renderDirections(input: VxlRenderInput): RenderOutcome {
  const binding = loadEngine();
  if (binding) {
    const images = callEngineDirections(binding, input);
    if (images && images.length >= 8) return { images: images.slice(0, 8), source: 'engine', warnings: [] };
    if (images && images.length > 0) {
      // 官方只返回了一部分方向：补齐到 8
      const filled = images.slice();
      const warnings = [`官方渲染器只返回 ${images.length} 张图（期望 8 个方向），缺少的方向已用内置渲染补齐。`];
      while (filled.length < 8) {
        filled.push(renderVxlDirection(input.vxl, builtinOptions(input, filled.length)));
      }
      return { images: filled, source: 'engine', warnings };
    }
  }
  return {
    images: renderVxl8Directions(input.vxl, {
      palette: input.palette,
      hva: input.hva,
      hvaFrame: input.hvaFrame,
      scale: input.scale ?? 1,
    }),
    source: 'builtin',
    warnings: binding ? engineWarnings('返回为空或接口不匹配') : builtinWarnings(),
  };
}

function builtinOptions(input: VxlRenderInput, direction: number): VxlRenderOptions {
  return {
    palette: input.palette,
    direction,
    hva: input.hva,
    hvaFrame: input.hvaFrame,
    scale: input.scale ?? 1,
  };
}

/** 渲染单个方向 */
export function renderView(input: VxlRenderInput & { direction: number }): SingleRenderOutcome {
  const binding = loadEngine();
  if (binding) {
    const img = callEngineView(binding, input, input.direction);
    if (img) return { image: img, source: 'engine', warnings: [] };
    const dirs = callEngineDirections(binding, input);
    if (dirs && dirs[input.direction]) {
      return {
        image: dirs[input.direction],
        source: 'engine',
        warnings: ['官方渲染器未提供单方向接口，已从 8 方向渲染结果中选取该方向。'],
      };
    }
  }
  return {
    image: renderVxlDirection(input.vxl, builtinOptions(input, input.direction)),
    source: 'builtin',
    warnings: binding ? engineWarnings('返回为空或接口不匹配') : builtinWarnings(),
  };
}

/** 转台渲染：返回 frames 张按角度递增的图 */
export function renderTurntable(
  input: VxlRenderInput & { frames: number }
): RenderOutcome & { angles: number[] } {
  const frames = Math.max(1, Math.min(64, Math.floor(input.frames)));
  const angles: number[] = [];
  for (let i = 0; i < frames; i++) angles.push((i * 8) / frames); // 单位：45°/方向索引

  const binding = loadEngine();
  if (binding) {
    if (binding.angle) {
      const images: RgbaImage[] = [];
      const warnings: string[] = [];
      for (let i = 0; i < frames; i++) {
        const opts = baseOptions(input, angles[i]);
        let img: RgbaImage | null = null;
        for (const attempt of [
          () => binding.angle!(input.vxl, angles[i] * 45, opts),
          () => binding.angle!(input.vxl, angles[i], opts),
          () => binding.angle!(input.vxl, opts),
        ]) {
          try {
            img = normalizeImage(attempt());
            if (img) break;
          } catch {
            /* 下一个形态 */
          }
        }
        if (!img) {
          img = renderVxlDirection(input.vxl, builtinOptions(input, angles[i]));
          if (warnings.length === 0) warnings.push(`官方转台接口在部分角度失败，已用内置渲染补齐剩余帧。`);
        }
        images.push(img);
      }
      return { images, source: 'engine', warnings, angles };
    }
    const dirs = callEngineDirections(binding, input);
    if (dirs && dirs.length >= 8) {
      const images = angles.map((a) => dirs[Math.round(a) % 8]);
      const warnings = frames > 8 ? ['官方渲染器仅支持 8 个方向，转台帧已按最近方向采样。'] : [];
      return { images, source: 'engine', warnings, angles };
    }
  }
  const images = angles.map((a) => renderVxlDirection(input.vxl, builtinOptions(input, a)));
  return { images, source: 'builtin', warnings: binding ? engineWarnings('返回为空或接口不匹配') : builtinWarnings(), angles };
}
