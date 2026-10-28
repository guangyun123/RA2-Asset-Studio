/* =========================================================================
   util.js — DOM / 格式化 / 提示 / 全局状态 等通用工具
   ========================================================================= */
(function (RA2) {
  'use strict';

  const U = {};

  // ---------------- DOM ----------------
  U.el = function (id) { return document.getElementById(id); };
  U.qs = function (sel, root) { return (root || document).querySelector(sel); };
  U.qsa = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  /** 创建元素：h('div', {class:'x', onclick:fn}, '文本' | [子元素]) */
  U.h = function (tag, attrs, children) {
    const e = document.createElement(tag);
    if (attrs) {
      for (const k in attrs) {
        if (!Object.prototype.hasOwnProperty.call(attrs, k)) continue;
        const v = attrs[k];
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') e.className = v;
        else if (k === 'style' && typeof v === 'object') Object.assign(e.style, v);
        else if (k === 'text') e.textContent = v;
        else if (k === 'html') e.innerHTML = v;
        else if (k.slice(0, 2) === 'on' && typeof v === 'function') e.addEventListener(k.slice(2), v);
        else if (k === 'dataset' && typeof v === 'object') Object.assign(e.dataset, v);
        else e.setAttribute(k, v === true ? '' : v);
      }
    }
    if (children !== null && children !== undefined) {
      const list = Array.isArray(children) ? children : [children];
      for (const c of list) {
        if (c === null || c === undefined || c === false) continue;
        e.appendChild(typeof c === 'object' && c.nodeType ? c : document.createTextNode(String(c)));
      }
    }
    return e;
  };

  U.clear = function (node) { while (node && node.firstChild) node.removeChild(node.firstChild); return node; };

  U.escapeHtml = function (s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };

  // ---------------- 路径 / 格式化 ----------------
  U.basename = function (p) {
    if (!p) return '';
    const s = String(p).replace(/[\\/]+$/, '');
    const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
    return i >= 0 ? s.slice(i + 1) : s;
  };
  U.dirname = function (p) {
    if (!p) return '';
    const s = String(p).replace(/[\\/]+$/, '');
    const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
    return i > 0 ? s.slice(0, i) : s;
  };
  U.extname = function (p) {
    const b = U.basename(p);
    const i = b.lastIndexOf('.');
    return i >= 0 ? b.slice(i + 1).toLowerCase() : '';
  };
  U.stem = function (p) {
    const b = U.basename(p);
    const i = b.lastIndexOf('.');
    return i > 0 ? b.slice(0, i) : b;
  };
  U.fmtBytes = function (n) {
    if (!n && n !== 0) return '—';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(2) + ' MB';
  };
  U.fmtNum = function (n, digits) {
    if (typeof n !== 'number' || !isFinite(n)) return String(n);
    return n.toFixed(digits === undefined ? 3 : digits);
  };
  U.nowStr = function () {
    const d = new Date();
    const p = (v) => String(v).padStart(2, '0');
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  };

  // ---------------- base64 ----------------
  U.bytesToBase64 = function (u8) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < u8.length; i += chunk) {
      binary += String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + chunk, u8.length)));
    }
    return btoa(binary);
  };
  U.base64ToBytes = function (b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };

  // ---------------- 全局提示 ----------------
  U.toast = function (msg, type, ms) {
    const host = U.el('toasts');
    if (!host) return;
    const t = U.h('div', { class: 'toast ' + (type || ''), text: msg });
    host.appendChild(t);
    setTimeout(function () {
      t.style.transition = 'opacity .2s';
      t.style.opacity = '0';
      setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, 220);
    }, ms || (type === 'err' ? 6000 : 3200));
  };

  /** 面板日志：追加一行（保留最近 200 行） */
  U.log = function (node, msg, cls) {
    if (!node) return;
    const line = U.h('div', { class: cls || '', text: '[' + U.nowStr() + '] ' + msg });
    node.appendChild(line);
    const kids = node.children;
    while (kids.length > 200) node.removeChild(kids[0]);
    node.scrollTop = node.scrollHeight;
  };

  // ---------------- 全局状态 ----------------
  RA2.state = {
    config: null,
    scan: null,
    palettes: [],
    palettePath: null,
    palette: null,     // { path, rgb6: [[r,g,b]×256] }
    lut: null,         // Uint8Array 1024
    activeFile: null,  // 顶部显示
    brushIndex: 15,    // SHP 画笔调色板索引
    lastError: null,
  };

  /** 更新顶栏「当前文件」并记入状态 */
  U.setActiveFile = function (p) {
    RA2.state.activeFile = p || null;
    const node = U.el('active-file-path');
    if (node) {
      node.textContent = p || '未选择';
      node.title = p || '';
    }
  };

  // ---------------- 简易事件总线 ----------------
  const listeners = {};
  RA2.bus = {
    on: function (ev, fn) {
      (listeners[ev] = listeners[ev] || []).push(fn);
    },
    emit: function (ev, payload) {
      const arr = listeners[ev];
      if (!arr) return;
      for (const fn of arr) {
        try { fn(payload); } catch (e) { console.warn('[bus] ' + ev + ' 处理失败', e); }
      }
    },
  };

  // ---------------- 其它 ----------------
  U.debounce = function (fn, ms) {
    let timer = null;
    return function () {
      const args = arguments;
      clearTimeout(timer);
      timer = setTimeout(function () { fn.apply(null, args); }, ms);
    };
  };

  U.downloadBlob = function (blob, name) {
    const url = URL.createObjectURL(blob);
    const a = U.h('a', { href: url, download: name });
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 100);
  };

  /** 冻结/恢复按钮（异步操作时防重复点击） */
  U.busy = function (btn, isBusy, label) {
    if (!btn) return;
    if (isBusy) {
      btn.dataset._label = btn.textContent;
      btn.disabled = true;
      if (label) btn.textContent = label;
    } else {
      btn.disabled = false;
      if (btn.dataset._label) btn.textContent = btn.dataset._label;
    }
  };

  /**
   * 自定义表单对话框（替代 window.prompt）
   * Electron 不支持原生 prompt()，桌面版会抛 "prompt() is not supported"。
   * @param {string} title
   * @param {Array<{key:string,label:string,value?:string,type?:string,placeholder?:string}>} fields
   * @returns {Promise<Record<string,string>|null>} 取消返回 null
   */
  U.formDialog = function (title, fields) {
    return new Promise(function (resolve) {
      const overlay = U.h('div', { class: 'modal-overlay' });
      const box = U.h('div', { class: 'modal-box' });
      box.appendChild(U.h('div', { class: 'modal-title', text: title }));
      const inputs = {};
      let firstInput = null;
      fields.forEach(function (f) {
        const row = U.h('div', { class: 'modal-row' });
        row.appendChild(U.h('label', { text: f.label }));
        let inp;
        if (f.type === 'select' && Array.isArray(f.options)) {
          // 下拉框（之前只支持 input，select 会被当成 text 输入框）
          inp = U.h('select', { class: 'input' });
          f.options.forEach(function (o) {
            inp.appendChild(U.h('option', { value: String(o.value), text: String(o.label) }));
          });
          if (f.value != null) inp.value = String(f.value);
        } else if (f.type === 'checkbox') {
          inp = U.h('input', { type: 'checkbox' });
          inp.checked = f.value === true;
        } else {
          inp = U.h('input', {
            type: f.type || 'text',
            value: f.value != null ? String(f.value) : '',
            placeholder: f.placeholder || '',
          });
        }
        inputs[f.key] = inp;
        if (!firstInput) firstInput = inp;
        row.appendChild(inp);
        box.appendChild(row);
      });
      const btns = U.h('div', { class: 'modal-btns' });
      const cancel = U.h('button', { class: 'btn', text: '取消' });
      const ok = U.h('button', { class: 'btn primary', text: '确定' });
      btns.appendChild(cancel);
      btns.appendChild(ok);
      box.appendChild(btns);
      overlay.appendChild(box);
      document.body.appendChild(overlay);

      const close = function (result) {
        overlay.remove();
        document.removeEventListener('keydown', onKey);
        resolve(result);
      };
      const submit = function () {
        const out = {};
        fields.forEach(function (f) {
          const el = inputs[f.key];
          out[f.key] = f.type === 'checkbox' ? el.checked : String(el.value).trim();
        });
        close(out);
      };
      const onKey = function (e) {
        if (e.key === 'Escape') close(null);
        else if (e.key === 'Enter') submit();
      };
      ok.addEventListener('click', submit);
      cancel.addEventListener('click', function () {
        close(null);
      });
      document.addEventListener('keydown', onKey);
      setTimeout(function () {
        if (!firstInput) return;
        // <select> 没有 .select() 方法（会抛 TypeError）
        if (typeof firstInput.select === 'function') {
          firstInput.focus();
          firstInput.select();
        } else if (typeof firstInput.focus === 'function') {
          firstInput.focus();
        }
      }, 30);
    });
  };

  /** 单字段输入（替代 window.prompt） */
  U.prompt = function (title, defaultValue) {
    return U.formDialog(title, [
      { key: 'value', label: '', value: defaultValue || '' },
    ]).then(function (r) {
      return r ? r.value : null;
    });
  };

  RA2.util = U;

  /**
   * 选游戏目录（Electron 走原生对话框；浏览器走 showDirectoryPicker）
   * 选完自动 POST /api/config 保存，并返回新目录（取消返回 null）
   */
  U.pickGameDir = async function (opts) {
    const o = opts || {};
    let dir = null;

    // Electron：原生目录选择器
    if (window.ra2Desktop && typeof window.ra2Desktop.pickDir === 'function') {
      dir = await window.ra2Desktop.pickDir({ title: o.title || '选择红警2 / Mental Omega 游戏目录' });
    } else if (window.showDirectoryPicker) {
      // 浏览器（Chromium）：只能拿到目录句柄，拿不到绝对路径
      try {
        const handle = await window.showDirectoryPicker({ mode: 'read' });
        U.toast('浏览器版拿不到绝对路径，请用桌面版，或在下方的输入框里手动粘贴路径', 'warn');
        return null;
      } catch (e) {
        return null;
      }
    } else {
      // 兜底：手动输入
      const typed = await U.prompt('输入游戏目录（绝对路径）', RA2.state.config ? RA2.state.config.gameDir : '');
      if (!typed) return null;
      dir = String(typed).trim();
    }

    if (!dir) return null;
    try {
      const r = await RA2.api.postJson('/api/config', { gameDir: dir });
      if (r.ok) {
        RA2.state.config = r.config;
        U.toast('游戏目录已设为：' + dir, 'ok');
        if (typeof o.onDone === 'function') o.onDone(dir);
        RA2.bus.emit && RA2.bus.emit('config', r.config);
        return dir;
      }
      throw new Error(r.error || '保存失败');
    } catch (e) {
      U.toast('设置失败：' + e.message, 'err');
      return null;
    }
  };

})(window.RA2 = window.RA2 || {});
