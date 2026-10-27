/* =========================================================================
   drag-drop.js — 通用拖拽导入

   用法：
     RA2.enableDrop(元素, {
       exts: ['.shp'],              // 允许的扩展名（不区分大小写）
       onFile: (path) => { ... },   // 拿到绝对路径后做什么
       onReject: (msg) => {},       // 可选：拒绝时提示
     });

   说明：
   · Electron 32+ 移除了 File.path，必须经 preload 的 ra2Desktop.getPathForFile 取路径
   · 浏览器里（非 Electron）拿不到绝对路径，会走 onReject 提示「请用桌面版」
   ========================================================================= */
(function (RA2) {
  'use strict';

  const U = RA2.util;

  /** 从拖拽事件里取出文件（只在 Electron 下能拿到绝对路径） */
  function filePathFromEvent(ev) {
    const dt = ev.dataTransfer;
    if (!dt || !dt.files || !dt.files.length) return null;
    const file = dt.files[0];
    if (window.ra2Desktop && typeof window.ra2Desktop.getPathForFile === 'function') {
      const p = window.ra2Desktop.getPathForFile(file);
      if (p) return { path: p, name: file.name };
    }
    // 兜底：旧版 Electron 的 file.path
    if (typeof file.path === 'string' && file.path) return { path: file.path, name: file.name };
    return { path: '', name: file.name };
  }

  function extOf(name) {
    const i = String(name || '').lastIndexOf('.');
    return i >= 0 ? name.slice(i).toLowerCase() : '';
  }

  RA2.enableDrop = function (el, opts) {
    if (!el) return;
    const options = opts || {};
    const exts = (options.exts || []).map((e) => String(e).toLowerCase());
    let depth = 0;

    const highlight = (on) => {
      el.classList.toggle('drop-active', on);
    };

    el.addEventListener('dragenter', function (ev) {
      ev.preventDefault();
      depth++;
      highlight(true);
    });
    el.addEventListener('dragover', function (ev) {
      ev.preventDefault();
      try {
        ev.dataTransfer.dropEffect = 'copy';
      } catch (_) {
        /* 忽略 */
      }
    });
    el.addEventListener('dragleave', function () {
      depth = Math.max(0, depth - 1);
      if (depth === 0) highlight(false);
    });
    el.addEventListener('drop', function (ev) {
      ev.preventDefault();
      depth = 0;
      highlight(false);
      const hit = filePathFromEvent(ev);
      if (!hit) {
        if (options.onReject) options.onReject('没有识别到文件');
        return;
      }
      const ext = extOf(hit.name);
      if (exts.length && exts.indexOf(ext) < 0) {
        const msg = '不支持的文件类型：' + (ext || '（无扩展名）') + '，需要 ' + exts.join(' / ');
        if (options.onReject) options.onReject(msg);
        else if (U.toast) U.toast(msg, 'warn');
        return;
      }
      if (!hit.path) {
        const msg = '浏览器里拖拽拿不到文件路径，请用桌面版或用面板里的文件浏览';
        if (options.onReject) options.onReject(msg);
        else if (U.toast) U.toast(msg, 'warn');
        return;
      }
      if (options.onFile) options.onFile(hit.path, hit.name);
    });
  };
})(window.RA2 = window.RA2 || {});
