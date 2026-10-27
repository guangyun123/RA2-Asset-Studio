/* =========================================================================
   pal-anim.js — 调色板动画 + 批量调色（Palette Studio 能力整合）

   ── 为什么要有这个面板 ──────────────────────────────────────────────────
   RA2/YR 原版引擎没有「调色板循环」的 INI 参数（详见 docs/PALETTE-STUDIO.md）。
   但作者在调色时确实需要两件事：
     1. 看清色带上某一段转起来是什么样（例如水面 1..16、火焰 100..140）；
     2. 把整盘颜色成批推进一点（亮度/对比度/饱和/色相/伽马），而不是逐个改。

   本面板：
     - 「调色板动画」：起止索引 + 速度 + 方向 → 用服务端下发的 offset 表做循环预览，
       并把参数导出成 art.ini 段（真实键 + @palette-animation 注释元数据）；
     - 「批量调色」：5 个参数一次性作用到当前编辑中的色盘，可撤销。

   与 pal-editor.js 的关系：
     - 读：RA2.modules.pal.state.rgb6（编辑器里正在编辑、可能还没保存的颜色）；
     - 写：RA2.modules.pal.applyColors()，由它负责重绘、广播、标记 dirty。
   ========================================================================= */
(function (RA2) {
  'use strict';

  const U = RA2.util;
  const api = RA2.api;
  const Codec = RA2.Codec;

  /** 动画状态（与后端的 PaletteAnimation 结构一致） */
  const A = {
    inited: false,
    anim: {
      name: 'water',
      start: 1,
      length: 16,
      speedMs: 80,
      direction: 'forward',
      enabled: true,
    },
    frames: 16,
    offsets: [],
    frame: 0,
    playing: false,
    timer: null,
    cells: null,
    opsSnapshot: null,
  };

  let D = null;

  // ------------------------------------------------------------------ 初始化
  function init() {
    if (A.inited) return;
    A.inited = true;

    D = {
      // 动画
      auto: U.el('pal-anim-auto'),
      play: U.el('pal-anim-play'),
      start: U.el('pal-anim-start'),
      length: U.el('pal-anim-length'),
      speed: U.el('pal-anim-speed'),
      dir: U.el('pal-anim-dir'),
      strip: U.el('pal-anim-strip'),
      frameLabel: U.el('pal-anim-frame'),
      section: U.el('pal-anim-section'),
      paletteFile: U.el('pal-anim-palettefile'),
      exportBtn: U.el('pal-anim-export'),
      log: U.el('pal-anim-log'),
      // 批量调色
      brightness: U.el('pal-op-brightness'),
      brightnessVal: U.el('pal-op-brightness-val'),
      contrast: U.el('pal-op-contrast'),
      contrastVal: U.el('pal-op-contrast-val'),
      saturation: U.el('pal-op-saturation'),
      saturationVal: U.el('pal-op-saturation-val'),
      hue: U.el('pal-op-hue'),
      hueVal: U.el('pal-op-hue-val'),
      gamma: U.el('pal-op-gamma'),
      gammaVal: U.el('pal-op-gamma-val'),
      opStart: U.el('pal-op-start'),
      opEnd: U.el('pal-op-end'),
      opSkip0: U.el('pal-op-skip0'),
      opApply: U.el('pal-op-apply'),
      opUndo: U.el('pal-op-undo'),
      opLog: U.el('pal-op-log'),
    };

    if (!D.strip) return; // 面板不在页面上（例如被裁剪的 HTML），安全退出

    buildStrip();
    bindAnimation();
    bindOps();
    bindJump();
    syncInputs();

    // 调色板换了（SHP 面板下拉切换 / 载入新文件）→ 重画预览
    RA2.bus.on('palette', function () {
      if (!A.inited) return;
      paint();
    });

    refreshPlan().catch(function (e) {
      log('初始化动画预览失败：' + msgOf(e), 'err');
    });
  }

  // -------------------------------------------------------------- 调色板读取
  /** 当前编辑中的 256 色（优先编辑器内存，回退全局状态） */
  function currentColors() {
    const st = RA2.modules && RA2.modules.pal && RA2.modules.pal.state;
    const rgb6 = st && st.rgb6;
    if (rgb6 && rgb6.length === 256) return rgb6;
    return api.palette.rgb6();
  }

  /** 交给 pal-editor 应用（它会重绘 + 广播 + 标 dirty） */
  function applyToEditor(colors) {
    const pal = RA2.modules && RA2.modules.pal;
    if (pal && typeof pal.applyColors === 'function') {
      pal.applyColors(colors);
      return true;
    }
    // 回退：至少把全局调色板换掉（不会标记未保存）
    api.palette.setColors(colors);
    return false;
  }

  // ------------------------------------------------------------------ 色带渲染
  function buildStrip() {
    U.clear(D.strip);
    A.cells = new Array(256);
    for (let i = 0; i < 256; i++) {
      const cell = U.h('div', { class: 'pc', title: '#' + i });
      cell.dataset.idx = String(i);
      D.strip.appendChild(cell);
      A.cells[i] = cell;
    }
  }

  /**
   * 按当前帧旋转颜色（与服务端 applyAnimationFrame 完全同构）：
   *   out[start + i] = src[start + ((i + offset) % length)]
   */
  function rotated(colors, anim, offset) {
    const out = new Array(256);
    for (let i = 0; i < 256; i++) {
      const c = colors[i] || [0, 0, 0];
      out[i] = [c[0], c[1], c[2]];
    }
    const start = anim.start;
    const len = Math.max(2, anim.length);
    for (let i = 0; i < len; i++) {
      const src = colors[start + ((i + offset) % len)] || [0, 0, 0];
      out[start + i] = [src[0], src[1], src[2]];
    }
    return out;
  }

  function paint() {
    if (!A.cells) return;
    const base = currentColors();
    const off = A.offsets.length ? A.offsets[A.frame % A.offsets.length] : 0;
    const view = rotated(base, A.anim, off);
    const start = A.anim.start;
    const end = start + A.anim.length;
    for (let i = 0; i < 256; i++) {
      const c = view[i];
      const cell = A.cells[i];
      cell.style.background = Codec.rgb6ToCss(c);
      cell.title = '#' + i + ' ' + Codec.rgb6ToHex(c);
      cell.classList.toggle('in-range', i >= start && i < end);
      cell.classList.toggle('range-start', i === start);
    }
    if (D.frameLabel) {
      D.frameLabel.textContent = '帧 ' + (A.frame % Math.max(1, A.frames)) + ' / ' + A.frames;
    }
  }

  // ------------------------------------------------------------------ 动画逻辑
  /** 顶部锚点条：色格很高，新面板在下方；点一下平滑滚过去 */
  function bindJump() {
    const btns = U.qsa('[data-jump]');
    btns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        const target = document.getElementById(btn.dataset.jump);
        if (!target) return;
        try {
          target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } catch (e) {
          target.scrollIntoView();
        }
      });
    });
  }

  function readAnim() {
    const start = clampInt(D.start && D.start.value, 0, 255, 1);
    const length = clampInt(D.length && D.length.value, 2, Math.max(2, 256 - start), 16);
    const speedMs = clampInt(D.speed && D.speed.value, 16, 10000, 80);
    A.anim.start = start;
    A.anim.length = length;
    A.anim.speedMs = speedMs;
    A.anim.direction = (D.dir && D.dir.value) || 'forward';
    return A.anim;
  }

  function syncInputs() {
    if (D.start) D.start.value = String(A.anim.start);
    if (D.length) D.length.value = String(A.anim.length);
    if (D.speed) D.speed.value = String(A.anim.speedMs);
    if (D.dir) D.dir.value = A.anim.direction;
  }

  /** 向服务端要帧数 + offset 表；失败时退化为本地计算（保证预览还能动） */
  async function refreshPlan() {
    const anim = readAnim();
    try {
      const data = await api.palAnimPlan([anim]);
      const first = data && data.plan && data.plan[0];
      if (!first) throw new Error('返回里没有 plan');
      A.frames = first.frames;
      A.offsets = first.offsets || [];
    } catch (e) {
      A.frames = localFrameCount(anim);
      A.offsets = localOffsets(anim);
      log('离线预览（服务端 plan 不可用：' + msgOf(e) + '）', 'warn');
    }
    A.frame = 0;
    paint();
  }

  function localFrameCount(anim) {
    return anim.direction === 'pingpong' ? Math.max(2, 2 * (anim.length - 1)) : Math.max(2, anim.length);
  }

  function localOffsets(anim) {
    const n = localFrameCount(anim);
    const out = [];
    for (let k = 0; k < n; k++) {
      if (anim.direction === 'reverse') out.push(((n - k) % n + n) % n);
      else if (anim.direction === 'pingpong') out.push(k <= anim.length - 1 ? k : 2 * (anim.length - 1) - k);
      else out.push(k);
    }
    return out;
  }

  function play() {
    if (A.playing) return pause();
    readAnim();
    if (!A.offsets.length) {
      refreshPlan().then(play).catch(function () { /* 已在 refreshPlan 里记日志 */ });
      return;
    }
    A.playing = true;
    if (D.play) D.play.textContent = '暂停';
    tick();
    A.timer = setInterval(tick, A.anim.speedMs);
  }

  function tick() {
    A.frame = (A.frame + 1) % Math.max(1, A.frames);
    paint();
  }

  function pause() {
    A.playing = false;
    if (D.play) D.play.textContent = '播放';
    if (A.timer) {
      clearInterval(A.timer);
      A.timer = null;
    }
  }

  function bindAnimation() {
    if (D.play) {
      D.play.addEventListener('click', function () {
        play();
      });
    }
    // 参数变更：暂停 + 重新取计划（速度变了要重设定时器）
    ['start', 'length', 'speed', 'dir'].forEach(function (key) {
      const el = D[key];
      if (!el) return;
      el.addEventListener('change', function () {
        const wasPlaying = A.playing;
        pause();
        readAnim();
        refreshPlan().then(function () {
          if (wasPlaying) play();
        }).catch(function (e) { log('刷新预览失败：' + msgOf(e), 'err'); });
      });
    });
    if (D.auto) {
      D.auto.addEventListener('click', function () {
        autoDetect().catch(function (e) {
          log('自动识别失败：' + msgOf(e), 'err');
          U.toast('自动识别失败：' + msgOf(e), 'err');
        });
      });
    }
    if (D.exportBtn) {
      D.exportBtn.addEventListener('click', function () {
        exportArtIni().catch(function (e) {
          log('导出失败：' + msgOf(e), 'err');
          U.toast('导出 art.ini 失败：' + msgOf(e), 'err');
        });
      });
    }
  }

  /** 用色盘本身推断动画段：取识别结果里最长的一段填进参数 */
  async function autoDetect() {
    const colors = currentColors().map(function (c) {
      return { r: c[0], g: c[1], b: c[2] };
    });
    const data = await api.palAnalyze({ colors: colors });
    const ranges = (data && data.ranges) || [];
    if (!ranges.length) {
      log('没有检测到明显的单调渐变段；可以手动指定起始索引与长度。', 'warn');
      U.toast('未检测到渐变段', 'warn');
      return;
    }
    // 索引 0 在 SHP 里是透明色，把动画色带放在它上面没有意义；
    // 优先取「不包含索引 0」的最长段，全都从 0 开始才退回第一段。
    const r = ranges.find(function (x) { return x.start >= 1; }) || ranges[0];
    A.anim.start = r.start;
    A.anim.length = r.length;
    syncInputs();
    pause();
    await refreshPlan();
    log('识别到 ' + ranges.length + ' 段；已采用 ' + r.start + '..' + r.end +
      '（长度 ' + r.length + '，总色差 ' + r.totalDelta + '，变化密度 ' + r.density + '）', 'ok');
    if (ranges.length > 1) {
      const others = ranges.slice(0, 5).filter(function (x) { return x !== r; }).map(function (x) {
        return x.start + '..' + x.end + '(' + x.length + ')';
      });
      if (others.length) log('其它候选：' + others.join('、'), '');
    }
    U.toast('已填入 ' + r.start + '..' + r.end + ' 的动画区间', 'ok');
  }

  /** 导出 art.ini（真实键 + 注释元数据；同时可选写 JSON 存档） */
  async function exportArtIni() {
    readAnim();
    const section = (D.section && D.section.value || '').trim();
    if (!section) {
      U.toast('请先填 art.ini 段名（例如 MYANIM）', 'warn');
      if (D.section) D.section.focus();
      return;
    }
    const paletteFile = (D.paletteFile && D.paletteFile.value || '').trim();
    const palState = RA2.modules && RA2.modules.pal && RA2.modules.pal.state;
    const sourcePalette = palState && palState.path;
    U.busy(D.exportBtn, true, '导出中…');
    try {
      const res = await api.palAnimExport({
        section: section,
        paletteFile: paletteFile || undefined,
        animations: [A.anim],
        sourcePalette: sourcePalette || undefined,
      });
      log('art.ini 已写入：' + (res.path || '(未写文件)'), 'ok');
      log('内容：\n' + (res.text || ''), '');
      U.toast('已导出 art.ini：' + section, 'ok');
    } finally {
      U.busy(D.exportBtn, false);
    }
  }

  // ------------------------------------------------------------------ 批量调色
  function readOps() {
    const ops = {
      brightness: numOf(D.brightness, 0),
      contrast: numOf(D.contrast, 0),
      saturation: numOf(D.saturation, 0),
      hue: numOf(D.hue, 0),
      gamma: Math.max(0.2, Math.min(3, numOf(D.gamma, 100) / 100)),
      skipIndex0: !!(D.opSkip0 && D.opSkip0.checked),
    };
    const start = clampInt(D.opStart && D.opStart.value, 0, 255, 0);
    const end = clampInt(D.opEnd && D.opEnd.value, 0, 255, 255);
    ops.range = { start: start, end: end };
    return ops;
  }

  function opsAreNoop(ops) {
    return ops.brightness === 0 && ops.contrast === 0 && ops.saturation === 0 &&
      ops.hue === 0 && Math.abs(ops.gamma - 1) < 0.005;
  }

  function bindOps() {
    const pairs = [
      ['brightness', D.brightness, D.brightnessVal],
      ['contrast', D.contrast, D.contrastVal],
      ['saturation', D.saturation, D.saturationVal],
      ['hue', D.hue, D.hueVal],
    ];
    pairs.forEach(function (p) {
      const input = p[1];
      const label = p[2];
      if (!input) return;
      input.addEventListener('input', function () {
        if (label) label.textContent = String(input.value);
      });
    });
    if (D.gamma) {
      D.gamma.addEventListener('input', function () {
        if (D.gammaVal) D.gammaVal.textContent = (Number(D.gamma.value) / 100).toFixed(2);
      });
    }
    if (D.opApply) {
      D.opApply.addEventListener('click', function () {
        applyOps().catch(function (e) {
          opLog('批量调色失败：' + msgOf(e), 'err');
          U.toast('批量调色失败：' + msgOf(e), 'err');
        });
      });
    }
    if (D.opUndo) {
      D.opUndo.addEventListener('click', function () {
        undoOps();
      });
    }
  }

  async function applyOps() {
    const ops = readOps();
    if (opsAreNoop(ops)) {
      U.toast('参数都是 0，没有可应用的调整', 'warn');
      return;
    }
    const before = currentColors();
    // 只在第一次应用前保存快照，连续调整可用一次「撤销」全部退回
    if (!A.opsSnapshot) {
      A.opsSnapshot = before.map(function (c) { return [c[0], c[1], c[2]]; });
    }
    const colors = before.map(function (c) { return { r: c[0], g: c[1], b: c[2] }; });
    U.busy(D.opApply, true, '处理中…');
    try {
      const res = await api.palBatch({ colors: colors, ops: ops });
      const out = (res.colors || []).map(function (c) { return [c.r | 0, c.g | 0, c.b | 0]; });
      if (out.length !== 256) throw new Error('返回的颜色数不是 256');
      const applied = applyToEditor(out);
      opLog('已调整 ' + res.changed + ' 个索引（区间 ' + res.range.start + '..' + res.range.end + '）' +
        (applied ? '' : '；⚠ 编辑器未就绪，仅更新了全局色盘'), 'ok');
      U.toast('批量调色完成：' + res.changed + ' 个索引', 'ok');
    } finally {
      U.busy(D.opApply, false);
    }
  }

  function undoOps() {
    if (!A.opsSnapshot) {
      U.toast('没有可撤销的批量调色', 'warn');
      return;
    }
    applyToEditor(A.opsSnapshot.map(function (c) { return [c[0], c[1], c[2]]; }));
    opLog('已撤销上一次批量调色', 'ok');
    A.opsSnapshot = null;
    U.toast('已撤销批量调色', 'ok');
  }

  // ------------------------------------------------------------------ 小工具
  function clampInt(raw, lo, hi, dflt) {
    const n = Math.round(Number(raw));
    if (!Number.isFinite(n)) return dflt;
    return Math.max(lo, Math.min(hi, n));
  }

  function numOf(el, dflt) {
    if (!el) return dflt;
    const n = Number(el.value);
    return Number.isFinite(n) ? n : dflt;
  }

  function msgOf(e) {
    return (e && e.message) || String(e);
  }

  function log(text, cls) {
    if (!D || !D.log) return;
    U.log(D.log, text, cls);
  }

  /** 批量调色面板自己的日志区（与动画日志分开，避免串台） */
  function opLog(text, cls) {
    if (!D || !D.opLog) return;
    U.log(D.opLog, text, cls);
  }

  RA2.palAnim = {
    init: init,
    state: A,
    paint: paint,
    refreshPlan: refreshPlan,
    play: play,
    pause: pause,
  };
})(window.RA2 = window.RA2 || {});
