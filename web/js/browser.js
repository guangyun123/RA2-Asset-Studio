/* =========================================================================
   browser.js — 可复用的素材文件浏览器（样本列表 + 目录浏览）
   多个面板共用：SHP / VXL / HVA / PAL / MIX
   ========================================================================= */
(function (RA2) {
  'use strict';

  const U = RA2.util;
  const api = RA2.api;

  /** 全局共享的扫描结果：scan 结果缓存 + 并发去重 */
  let scanPromise = null;
  RA2.ensureScan = function (force) {
    if (!force && RA2.state.scan) return Promise.resolve(RA2.state.scan);
    if (!force && scanPromise) return scanPromise;
    scanPromise = api.scan().then(function (data) {
      RA2.state.scan = data || { samples: {} };
      if (!RA2.state.scan.samples) RA2.state.scan.samples = {};
      scanPromise = null;
      return RA2.state.scan;
    }).catch(function (e) {
      scanPromise = null;
      throw e;
    });
    return scanPromise;
  };

  const KIND_LABEL = { shp: 'SHP', vxl: 'VXL', hva: 'HVA', pal: 'PAL', mix: 'MIX', vpl: 'VPL', csf: 'CSF' };

  function samplesOf(kind) {
    const s = RA2.state.scan && RA2.state.scan.samples;
    if (!s) return [];
    return (s[kind] || []).slice(0, 300);
  }

  /**
   * @param {HTMLElement} host 容器
   * @param {{kinds?:string[], kind?:string, onPick?:Function, dir?:string, showDir?:boolean}} opts
   */
  function create(host, opts) {
    opts = opts || {};
    const kinds = opts.kinds || ['shp'];
    const state = {
      kind: opts.kind || kinds[0],
      filter: '',
      dirPath: opts.dir || '',
      activePath: '',
      entries: [],
      showDir: opts.showDir !== false,
    };

    const kindsBar = U.h('div', { class: 'browser-kinds' });
    const searchInput = U.h('input', { class: 'input', placeholder: '过滤…', spellcheck: 'false' });
    const refreshBtn = U.h('button', { class: 'btn mini', title: '重新扫描素材目录', text: '刷新' });
    const sampleTitle = U.h('div', { class: 'browser-group-title' }, [
      U.h('span', { text: '样本' }), U.h('span', { class: 'mono', text: '0' }),
    ]);
    const sampleList = U.h('div', { class: 'browser-list' });
    const pathLabel = U.h('div', { class: 'browser-path', text: '目录：—' });
    const upBtn = U.h('button', { class: 'btn mini', text: '上级' });
    const dirRefreshBtn = U.h('button', { class: 'btn mini', text: '刷新目录' });
    const gameDirBtn = U.h('button', { class: 'btn mini', text: '游戏目录', title: '一键跳到当前设定的游戏目录' });
    const dirList = U.h('div', { class: 'browser-list' });
    const dirBox = U.h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', flex: '1 1 auto', minHeight: '0' } }, [
      pathLabel,
      U.h('div', { class: 'browser-tools' }, [upBtn, dirRefreshBtn, gameDirBtn]),
      dirList,
    ]);

    const root = U.h('div', { class: 'browser-host' }, [
      kindsBar,
      U.h('div', { class: 'browser-search' }, [searchInput, refreshBtn]),
      sampleTitle,
      sampleList,
    ]);
    if (state.showDir) {
      root.appendChild(U.h('div', { class: 'browser-group-title', style: { marginTop: '4px' } }, [
        U.h('span', { text: '目录浏览' }),
      ]));
      root.appendChild(dirBox);
    }
    U.clear(host).appendChild(root);

    // ---------------- 类别按钮 ----------------
    function renderKinds() {
      U.clear(kindsBar);
      for (const k of kinds) {
        const b = U.h('button', {
          class: state.kind === k ? 'active' : '',
          text: KIND_LABEL[k] || k.toUpperCase(),
          title: '只看 .' + k + ' 文件',
        });
        b.addEventListener('click', function () {
          state.kind = k;
          state.filter = '';
          searchInput.value = '';
          renderKinds();
          renderSamples();
          renderDir();
        });
        kindsBar.appendChild(b);
      }
    }

    function matchFilter(name) {
      if (!state.filter) return true;
      return name.toLowerCase().indexOf(state.filter.toLowerCase()) >= 0;
    }

    function pick(path) {
      state.activePath = path;
      renderSamples();
      renderDir();
      if (typeof opts.onPick === 'function') {
        try {
          const r = opts.onPick(path, state.kind);
          if (r && typeof r.catch === 'function') r.catch(function (e) { console.error(e); });
        } catch (e) {
          console.error('[browser] onPick 异常', e);
          U.toast('打开文件失败：' + e.message, 'err');
        }
      }
    }

    // ---------------- 样本列表 ----------------
    function renderSamples() {
      U.clear(sampleList);
      const list = samplesOf(state.kind).filter(function (p) { return matchFilter(U.basename(p)); });
      sampleTitle.lastChild.textContent = String(list.length);
      if (!list.length) {
        sampleList.appendChild(U.h('div', { class: 'browser-path', style: { padding: '8px' }, text: '没有匹配的样本（可在下方目录浏览里找，或点刷新）' }));
        return;
      }
      for (const p of list) {
        const item = U.h('div', {
          class: 'browser-item' + (state.activePath === p ? ' active' : ''),
          title: p,
        }, [
          U.h('span', { class: 'name', text: U.basename(p) }),
          U.h('span', { class: 'meta', text: state.kind.toUpperCase() }),
        ]);
        item.addEventListener('click', function () { pick(p); });
        sampleList.appendChild(item);
      }
    }

    // 「游戏目录」按钮：一键跳到配置里的 gameDir
    if (gameDirBtn) {
      gameDirBtn.addEventListener('click', function () {
        const g = (RA2.state.config && RA2.state.config.gameDir) || '';
        if (!g) {
          U.toast('还没设置游戏目录，去「总览」点「浏览…」选一个', 'warn');
          return;
        }
        state.dirPath = g;
        renderDir();
      });
    }

    // ---------------- 目录浏览 ----------------
    async function loadDir(path) {
      try {
        pathLabel.textContent = '目录：' + (path || '…') + '（加载中）';
        const data = await api.fsList(path);
        state.dirPath = data.path || path;
        state.entries = data.entries || [];
        pathLabel.textContent = '目录：' + state.dirPath;
        renderDir();
      } catch (e) {
        state.entries = [];
        pathLabel.textContent = '目录：' + (path || '—') + '  → ' + e.message;
        U.clear(dirList);
        dirList.appendChild(U.h('div', { class: 'browser-path', style: { padding: '8px', color: 'var(--red)' }, text: e.message }));
      }
    }

    function renderDir() {
      if (!state.showDir) return;
      U.clear(dirList);
      const entries = state.entries.slice().sort(function (a, b) {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      let shown = 0;
      let dirCount = 0;
      for (const e of entries) {
        if (e.isDir) {
          dirCount++;
          const item = U.h('div', { class: 'browser-item dir', title: e.path }, [
            U.h('span', { class: 'name', text: '▸ ' + e.name }),
          ]);
          item.addEventListener('click', function () { loadDir(e.path); });
          dirList.appendChild(item);
          continue;
        }
        if (U.extname(e.name) !== state.kind) continue;
        if (!matchFilter(e.name)) continue;
        shown++;
        const item = U.h('div', {
          class: 'browser-item' + (state.activePath === e.path ? ' active' : ''),
          title: e.path,
        }, [
          U.h('span', { class: 'name', text: e.name }),
          U.h('span', { class: 'meta', text: U.fmtBytes(e.size) }),
        ]);
        item.addEventListener('click', function () { pick(e.path); });
        dirList.appendChild(item);
      }
      if (shown === 0) {
        dirList.appendChild(U.h('div', {
          class: 'browser-path',
          style: { padding: '4px 8px' },
          text: dirCount > 0 ? '（当前目录无 .' + state.kind + ' 文件，可进入子目录）' : '（该目录为空，或没有 .' + state.kind + ' 文件）',
        }));
      }
    }

    // ---------------- 事件绑定 ----------------
    searchInput.addEventListener('input', U.debounce(function () {
      state.filter = searchInput.value.trim();
      renderSamples();
      renderDir();
    }, 150));

    refreshBtn.addEventListener('click', async function () {
      try {
        U.busy(refreshBtn, true, '…');
        await RA2.ensureScan(true);
        renderSamples();
        if (state.showDir && state.dirPath) await loadDir(state.dirPath);
        U.toast('素材目录已重新扫描', 'ok');
      } catch (e) {
        U.toast('扫描失败：' + e.message, 'err');
      } finally {
        U.busy(refreshBtn, false);
      }
    });

    upBtn.addEventListener('click', function () {
      if (!state.dirPath) return;
      const parent = U.dirname(state.dirPath);
      if (parent && parent !== state.dirPath) loadDir(parent);
    });
    dirRefreshBtn.addEventListener('click', function () {
      loadDir(state.dirPath || defaultDir());
    });

    function defaultDir() {
      const s = RA2.state.scan && RA2.state.scan.samples;
      const list = (s && s[state.kind]) || [];
      if (list.length) return U.dirname(list[0]);
      if (RA2.state.config && RA2.state.config.sampleDirs && RA2.state.config.sampleDirs.length) {
        return RA2.state.config.sampleDirs[0];
      }
      return RA2.state.config ? RA2.state.config.gameDir : '';
    }

    // ---------------- 初始化 ----------------
    renderKinds();
    renderSamples();
    if (state.showDir) {
      const startDir = opts.dir || defaultDir();
      if (startDir) loadDir(startDir);
      else pathLabel.textContent = '目录：—';
    }

    return {
      el: root,
      setKind: function (k) {
        state.kind = k;
        renderKinds();
        renderSamples();
        renderDir();
      },
      getKind: function () { return state.kind; },
      refreshSamples: renderSamples,
      setActive: function (p) { state.activePath = p; renderSamples(); renderDir(); },
      loadDir: loadDir,
      state: state,
    };
  }

  RA2.FileBrowser = { create: create, KIND_LABEL: KIND_LABEL };
})(window.RA2 = window.RA2 || {});
