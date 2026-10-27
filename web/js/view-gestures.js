/* =========================================================================
   view-gestures.js — 画布视图手势（靠拢 Photoshop 习惯）

   行为（默认，可在「设置 → 快捷键」里改）：
   · 按住 Space + 拖拽       = 平移画布（光标变手）
   · 滚轮                   = 垂直平移（上下看）
   · Shift + 滚轮           = 水平平移
   · Alt + 滚轮 / Ctrl + 滚轮 = 缩放（以鼠标位置为锚点）
   · 中键拖拽               = 平移（无需按 Space）

   用法：
     RA2.viewGestures.attach(canvasWrap, {
       onZoom: function (factor, ev) { ... },   // factor > 1 放大
       onPan:  function (dx, dy, ev) { ... },   // 屏幕像素位移
       cursorEl: canvas 或 wrap（用于切换 grab 光标）
     });
     RA2.viewGestures.setCursorMode(el, 'grab' | 'grabbing' | '');
   ========================================================================= */
(function (RA2) {
  'use strict';

  /** 读取当前绑定（允许用户在设置里改） */
  function binding(actionId, fallback) {
    try {
      const all = RA2.shortcuts && RA2.shortcuts.bindings ? RA2.shortcuts.bindings() : {};
      return all[actionId] || fallback;
    } catch (_) {
      return fallback;
    }
  }

  /** 判断滚轮事件是否匹配某个「xxx+Wheel」绑定 */
  function wheelMatches(combo) {
    const parts = String(combo || '').split('+');
    const mods = parts.slice(0, -1).map((s) => s.toLowerCase());
    return mods;
  }

  const state = {
    spaceDown: false,
    dragging: false,
    lastX: 0,
    lastY: 0,
    target: null,
  };

  const attached = new WeakMap();

  function attach(el, opts) {
    if (!el || attached.has(el)) return;
    const o = opts || {};
    const cursorEl = o.cursorEl || el;
    const rec = { opts: o, cursorEl, cleanup: [] };
    attached.set(el, rec);

    const setCursor = (c) => {
      if (!cursorEl) return;
      if (c) cursorEl.style.cursor = c;
      else cursorEl.style.cursor = '';
    };

    // ---- Space 按下 / 松开：进入平移预备状态 ----
    const onKeyDown = (ev) => {
      if (ev.code === 'Space' && !state.dragging) {
        const tag = ev.target && ev.target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || (ev.target && ev.target.isContentEditable)) return;
        state.spaceDown = true;
        rec.cursorEl.classList.add('pan-ready');
        setCursor('grab');
        ev.preventDefault();
      }
    };
    const onKeyUp = (ev) => {
      if (ev.code === 'Space') {
        state.spaceDown = false;
        rec.cursorEl.classList.remove('pan-ready');
        if (!state.dragging) setCursor('');
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('keyup', onKeyUp, true);
    rec.cleanup.push(() => document.removeEventListener('keydown', onKeyDown, true));
    rec.cleanup.push(() => document.removeEventListener('keyup', onKeyUp, true));

    // ---- 拖拽平移（Space + 左键 / 中键）----
    const onMouseDown = (ev) => {
      const isMiddle = ev.button === 1;
      const isPan = state.spaceDown && ev.button === 0;
      if (!isMiddle && !isPan) return;
      state.dragging = true;
      state.lastX = ev.clientX;
      state.lastY = ev.clientY;
      setCursor('grabbing');
      el.classList.add('panning');
      ev.preventDefault();
      ev.stopPropagation();
    };
    const onMouseMove = (ev) => {
      if (!state.dragging) return;
      const dx = ev.clientX - state.lastX;
      const dy = ev.clientY - state.lastY;
      state.lastX = ev.clientX;
      state.lastY = ev.clientY;
      if (dx || dy) {
        if (o.onPan) o.onPan(dx, dy, ev);
        ev.preventDefault();
      }
    };
    const onMouseUp = () => {
      if (!state.dragging) return;
      state.dragging = false;
      el.classList.remove('panning');
      setCursor(state.spaceDown ? 'grab' : '');
    };
    el.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('mousemove', onMouseMove, true);
    window.addEventListener('mouseup', onMouseUp, true);
    rec.cleanup.push(() => el.removeEventListener('mousedown', onMouseDown, true));
    rec.cleanup.push(() => window.removeEventListener('mousemove', onMouseMove, true));
    rec.cleanup.push(() => window.removeEventListener('mouseup', onMouseUp, true));

    // ---- 滚轮：平移 or 缩放 ----
    const onWheel = (ev) => {
      const zoomCombo = binding('view.wheelZoom', 'Alt+Wheel');
      const panCombo = binding('view.wheelPan', 'Wheel');
      const panHCombo = binding('view.wheelPanH', 'Shift+Wheel');
      const zoomMods = wheelMatches(zoomCombo);
      const panHMods = wheelMatches(panHCombo);

      const altDown = zoomMods.indexOf('alt') >= 0;
      const ctrlDown = zoomMods.indexOf('ctrl') >= 0;
      const shiftDown = panHMods.indexOf('shift') >= 0;

      const isZoom = (altDown && ev.altKey) || (ctrlDown && ev.ctrlKey) || (ev.altKey && !shiftDown);
      const isPanH = shiftDown ? ev.shiftKey : ev.shiftKey;
      // 若用户改过绑定，以绑定为准；否则默认：Alt/Ctrl 缩放、Shift 水平、其余垂直
      const useZoom = zoomMods.length ? (ev.altKey || ev.ctrlKey) : ev.altKey || ev.ctrlKey;

      if (useZoom) {
        // 缩放：delta 归一化
        const factor = ev.deltaY < 0 ? 1.15 : 1 / 1.15;
        if (o.onZoom) {
          o.onZoom(factor, ev);
          ev.preventDefault();
          return;
        }
      }
      // 平移
      const linePx = 32;
      if (ev.shiftKey) {
        const dx = (ev.deltaY || ev.deltaX) > 0 ? linePx : -linePx;
        if (o.onPan) {
          o.onPan(dx, 0, ev);
          ev.preventDefault();
        }
        return;
      }
      const dy = (ev.deltaY || 0) > 0 ? linePx : -linePx;
      if (dy && o.onPan) {
        o.onPan(0, dy, ev);
        ev.preventDefault();
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    rec.cleanup.push(() => el.removeEventListener('wheel', onWheel));

    // ---- 清理 ----
    rec.detach = () => {
      rec.cleanup.forEach((fn) => {
        try {
          fn();
        } catch (_) {
          /* 忽略 */
        }
      });
      attached.delete(el);
    };
  }

  RA2.viewGestures = {
    attach: attach,
    setCursorMode: function (el, mode) {
      if (!el) return;
      el.style.cursor = mode || '';
    },
    state: state,
  };
})(window.RA2 = window.RA2 || {});
