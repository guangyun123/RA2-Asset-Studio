/* =========================================================================
   csf-editor.js — CSF 字符串表面板

   游戏里所有界面文字、单位名、任务简报、EVA 播报都在这张表里（标签 → 文本）。
   流程：打开 → 搜索 / 翻页 → 选中 → 改文本 → 立即写盘（可选备份）。

   设计要点：
   · 「保存这条」标签已存在就覆写、不存在就追加 —— 也就是「读取并覆写（添加）」
   · 就地写盘前会把原文件复制到 out/csf-backup/（默认勾选，可关）
   · 一页 100 条，避免上万的条目一次塞进 DOM
   · 改完立刻重新统计，能马上看到「含中文 N 条」的变化
   ========================================================================= */
(function (RA2) {
  'use strict';

  const U = RA2.util;
  const api = RA2.api;

  /** 每页条数 */
  const PAGE = 100;

  const T = {
    inited: false,
    busy: false,
    browser: null,
    path: '',
    total: 0,
    offset: 0,
    limit: PAGE,
    keyword: '',
    inWhat: '',
    entries: [],
    selected: null,
    info: null,
  };

  function $(id) { return U.el(id); }

  function log(msg, cls) { U.log($('csf-log'), msg, cls); }

  function init() {
    if (T.inited) return;
    T.inited = true;
    bind();
    updateScanHint();
    log('把 .csf 路径填到上面点「打开」，或者从最下方「选择 CSF 文件」里挑一个。');
  }

  /**
   * 底部文件浏览器的说明：CSF 扫描是**可选**的（默认关）。
   * 关着的时候列表为空，但不影响直接填路径打开。
   */
  function updateScanHint() {
    const hint = $('csf-scan-hint');
    if (!hint) return;
    const cfg = (RA2.state && RA2.state.config) || {};
    hint.innerHTML = cfg.scanCsf === true
      ? '下方会列出扫描到的 <code>.csf</code>（可在「设置 → 目录 → 扫描 CSF」关掉）。'
      : 'CSF 扫描默认关闭，所以下方列表是空的。要让它列出游戏目录里的 <code>.csf</code>，' +
        '请到「设置 → 目录 → 扫描 CSF」打开；也可以直接把完整路径粘到上面的「文件」框里。';
  }

  /** 面板切到前台时：刷新提示与浏览器（扫描开关可能刚改过） */
  function onShow() {
    updateScanHint();
    if (T.inited && T.browser && typeof T.browser.refreshSamples === 'function') {
      try { T.browser.refreshSamples(); } catch (_) { /* 忽略 */ }
    }
  }

  function bind() {
    function on(id, ev, fn) {
      const n = $(id);
      if (n) n.addEventListener(ev, fn);
    }
    on('csf-open', 'click', function () { doOpen(); });
    on('csf-search', 'click', function () { doSearch(); });
    on('csf-showall', 'click', function () { doShowAll(); });
    on('csf-prev', 'click', function () { turnPage(-1); });
    on('csf-next', 'click', function () { turnPage(1); });
    on('csf-save', 'click', function () { saveSelected(); });
    on('csf-add', 'click', function () { addEntry(); });
    on('csf-delete', 'click', function () { deleteSelected(); });
    on('csf-export', 'click', function () { exportJson(); });
    on('csf-path', 'keydown', function (e) { if (e.key === 'Enter') doOpen(); });
    on('csf-keyword', 'keydown', function (e) { if (e.key === 'Enter') doSearch(); });
    on('csf-edit-text', 'input', updateEditInfo);
    on('csf-edit-label', 'input', updateEditInfo);
    on('csf-browse', 'click', function () {
      const host = $('csf-browser');
      if (host && host.scrollIntoView) host.scrollIntoView({ behavior: 'smooth', block: 'center' });
      if (T.browser && typeof T.browser.refreshSamples === 'function') T.browser.refreshSamples();
      const cfg = (RA2.state && RA2.state.config) || {};
      U.toast(
        cfg.scanCsf === true ? '在下方列表里点一个 .csf 文件' : 'CSF 扫描没开，列表是空的：可直接粘路径，或去设置里打开扫描',
        cfg.scanCsf === true ? 'ok' : 'warn'
      );
    });

    // 嵌入式文件浏览器（与 SHP / VXL / MIX 面板同一套 RA2.FileBrowser）
    const host = $('csf-browser');
    if (host && RA2.FileBrowser) {
      T.browser = RA2.FileBrowser.create(host, {
        kinds: ['csf'],
        onPick: function (p) {
          if ($('csf-path')) $('csf-path').value = p;
          log('已选择：' + p, 'ok');
          doOpen();
        },
      });
    }
  }

  // ------------------------------------------------------------------ 读取
  async function doOpen() {
    const p = $('csf-path') ? String($('csf-path').value || '').trim() : '';
    if (!p) {
      U.toast('先填 CSF 路径', 'warn');
      return;
    }
    if (T.busy) return;
    T.busy = true;
    U.busy($('csf-open'), true, '打开中…');
    try {
      const info = await api.postJson('/api/csf/info', { path: p, sampleSize: 0 }, { timeoutMs: 60000 });
      T.info = info;
      T.path = info.path || p;
      if ($('csf-path')) $('csf-path').value = T.path;
      T.keyword = '';
      T.inWhat = '';
      T.offset = 0;
      T.selected = null;
      if ($('csf-keyword')) $('csf-keyword').value = '';
      if ($('csf-in')) $('csf-in').value = '';
      clearEdit();
      renderInfo();
      log('已打开 ' + T.path, 'ok');
      log('版本 ' + info.version + ' · 语言 ' + info.language + '（' + info.languageName + '）· ' +
        info.entryCount + ' 条 · 含中文 ' + info.cjkEntries + ' 条 · STRW ' + info.wideEntries + ' 条', 'ok');
      await refresh();
    } catch (e) {
      U.toast('打开失败：' + e.message, 'err');
      log('打开失败：' + e.message, 'err');
    } finally {
      T.busy = false;
      U.busy($('csf-open'), false);
    }
  }

  /** 重新统计（条目数会随增删变化）+ 刷新当前页 */
  async function refreshAll(keepLabel) {
    if (!T.path) return;
    const info = await api.postJson('/api/csf/info', { path: T.path, sampleSize: 0 }, { timeoutMs: 60000 });
    T.info = info;
    renderInfo();
    await refresh();
    if (keepLabel) {
      const again = T.entries.filter(function (e) { return e.label === keepLabel; })[0];
      if (again) select(again);
    }
  }

  async function refresh() {
    if (!T.path) return;
    const res = await api.postJson('/api/csf/list', {
      path: T.path,
      keyword: T.keyword,
      in: T.inWhat,
      offset: T.offset,
      limit: T.limit,
    }, { timeoutMs: 60000 });
    T.total = res.total;
    T.entries = res.entries || [];
    renderList();
    renderRange();
  }

  // ------------------------------------------------------------------ 渲染
  function renderInfo() {
    const info = T.info;
    const el = $('csf-info');
    if (el) {
      el.textContent = info
        ? (U.basename(T.path) + ' · ' + info.languageName + ' · ' + info.entryCount + ' 条')
        : '未打开文件';
    }
    const sum = $('csf-summary');
    if (sum) {
      sum.textContent = info
        ? ('含中文 ' + info.cjkEntries + ' 条 · 空文本 ' + info.emptyText + ' 条 · 最长 ' + info.maxLength +
           ' 字（' + info.maxLabel + '）· STRW ' + info.wideEntries + ' 条')
        : '';
    }
  }

  function renderRange() {
    const r = $('csf-range');
    if (r) {
      r.textContent = T.total
        ? ('共 ' + T.total + ' 条' + (T.keyword ? '（搜索：' + T.keyword + '）' : ''))
        : '没有条目';
    }
    const pg = $('csf-page');
    if (pg) {
      const from = T.total ? T.offset + 1 : 0;
      const to = Math.min(T.offset + T.limit, T.total);
      pg.textContent = from + '–' + to + ' / ' + T.total;
    }
  }

  function renderList() {
    const host = $('csf-list');
    if (!host) return;
    U.clear(host);
    if (!T.entries.length) {
      host.appendChild(U.h('div', { class: 'csf-empty', text: T.path ? '没有匹配的条目' : '先打开一个 CSF 文件' }));
      return;
    }
    for (const e of T.entries) {
      const oneLine = String(e.text).replace(/\r?\n/g, ' ⏎ ');
      const row = U.h('div', {
        class: 'csf-row' + (T.selected === e.label ? ' active' : ''),
        dataset: { label: e.label },
        title: e.label + '\n' + e.text,
        onclick: function () { select(e); },
      }, [
        U.h('span', { class: 'k', text: e.label }),
        U.h('span', { class: 'v', text: oneLine || '（空）' }),
        U.h('span', { class: 'n', text: String(e.textLength) }),
      ]);
      host.appendChild(row);
    }
  }

  function select(entry) {
    T.selected = entry.label;
    if ($('csf-edit-label')) $('csf-edit-label').value = entry.label;
    if ($('csf-edit-text')) $('csf-edit-text').value = entry.text;
    const mode = $('csf-edit-mode');
    if (mode) mode.textContent = '已选中 ' + entry.label;
    U.qsa('#csf-list .csf-row').forEach(function (r) {
      r.classList.toggle('active', r.dataset.label === entry.label);
    });
    updateEditInfo();
  }

  function clearEdit() {
    T.selected = null;
    if ($('csf-edit-label')) $('csf-edit-label').value = '';
    if ($('csf-edit-text')) $('csf-edit-text').value = '';
    const mode = $('csf-edit-mode');
    if (mode) mode.textContent = '未选中';
    const info = $('csf-edit-info');
    if (info) info.textContent = '';
  }

  function updateEditInfo() {
    const el = $('csf-edit-info');
    if (!el) return;
    const label = $('csf-edit-label') ? String($('csf-edit-label').value || '') : '';
    const text = $('csf-edit-text') ? String($('csf-edit-text').value || '') : '';
    el.textContent = '标签 ' + label.length + ' 字 · 文本 ' + text.length + ' 字';
  }

  // ------------------------------------------------------------------ 写入
  async function apply(changes, actionName, keepLabel) {
    if (!T.path) {
      U.toast('先打开一个 CSF 文件', 'warn');
      return;
    }
    const btn = $('csf-save');
    U.busy(btn, true, '写入中…');
    try {
      const res = await api.postJson('/api/csf/apply', {
        path: T.path,
        changes: changes,
        backup: $('csf-backup') ? $('csf-backup').checked === true : true,
      }, { timeoutMs: 120000 });
      const parts = [];
      if (res.created) parts.push('新增 ' + res.created);
      if (res.replaced) parts.push('覆写 ' + res.replaced);
      if (res.deleted) parts.push('删除 ' + res.deleted);
      if (res.missing) parts.push('未找到 ' + res.missing);
      log(actionName + '成功：' + (parts.join(' / ') || '无变化') + '（现存 ' + res.entries + ' 条）' +
        (res.backupPath ? '；原文件备份 → ' + res.backupPath : ''), 'ok');
      U.toast(actionName + '成功', 'ok');
      await refreshAll(keepLabel !== undefined ? keepLabel : T.selected);
      // 保存后刷新一次素材扫描（文件可能变了），并重绘浏览器列表
      if (RA2.ensureScan) {
        try {
          await RA2.ensureScan(true);
          if (T.browser && typeof T.browser.refreshSamples === 'function') T.browser.refreshSamples();
        } catch (_) { /* 忽略 */ }
      }
    } catch (e) {
      U.toast(actionName + '失败：' + e.message, 'err');
      log(actionName + '失败：' + e.message, 'err');
    } finally {
      U.busy(btn, false);
    }
  }

  async function saveSelected() {
    const label = $('csf-edit-label') ? String($('csf-edit-label').value || '').trim() : '';
    const text = $('csf-edit-text') ? String($('csf-edit-text').value) : '';
    if (!label) {
      U.toast('标签不能为空', 'warn');
      return;
    }
    const existed = T.entries.some(function (e) { return e.label === label; });
    await apply([{ label: label, text: text }], existed ? '覆写' : '新增', label);
  }

  async function addEntry() {
    const label = $('csf-edit-label') ? String($('csf-edit-label').value || '').trim() : '';
    const text = $('csf-edit-text') ? String($('csf-edit-text').value) : '';
    if (!label) {
      U.toast('先在「标签」里填一个新标签名（ASCII，如 MY:NEW_TEXT）', 'warn');
      return;
    }
    await apply([{ label: label, text: text }], '新增', label);
  }

  async function deleteSelected() {
    const label = $('csf-edit-label') ? String($('csf-edit-label').value || '').trim() : '';
    if (!label) {
      U.toast('先选中要删除的条目', 'warn');
      return;
    }
    if (!window.confirm('确定删除标签「' + label + '」？\n（会立即写盘，原文件按勾选备份）')) return;
    await apply([{ label: label, delete: true }], '删除', null);
    clearEdit();
  }

  async function exportJson() {
    if (!T.path) {
      U.toast('先打开一个 CSF 文件', 'warn');
      return;
    }
    const btn = $('csf-export');
    U.busy(btn, true, '导出中…');
    try {
      const res = await api.postJson('/api/csf/export-json', { path: T.path }, { timeoutMs: 120000 });
      log('已导出 JSON：' + res.path + '（' + res.count + ' 条）', 'ok');
      U.toast('已导出：' + res.path, 'ok');
    } catch (e) {
      U.toast('导出失败：' + e.message, 'err');
      log('导出失败：' + e.message, 'err');
    } finally {
      U.busy(btn, false);
    }
  }

  // ------------------------------------------------------------------ 分页 / 搜索
  async function turnPage(delta) {
    if (!T.path) return;
    const next = T.offset + delta * T.limit;
    if (next < 0) return;
    if (T.total && next >= T.total) return;
    T.offset = next;
    try {
      await refresh();
    } catch (e) {
      log('翻页失败：' + e.message, 'err');
    }
  }

  async function doSearch() {
    if (!T.path) {
      U.toast('先打开一个 CSF 文件', 'warn');
      return;
    }
    T.keyword = $('csf-keyword') ? String($('csf-keyword').value || '').trim() : '';
    T.inWhat = $('csf-in') ? String($('csf-in').value || '') : '';
    T.offset = 0;
    try {
      await refresh();
      log('搜索「' + T.keyword + '」：命中 ' + T.total + ' 条', T.total ? 'ok' : 'warn');
    } catch (e) {
      log('搜索失败：' + e.message, 'err');
    }
  }

  async function doShowAll() {
    if (!T.path) return;
    T.keyword = '';
    T.inWhat = '';
    T.offset = 0;
    if ($('csf-keyword')) $('csf-keyword').value = '';
    if ($('csf-in')) $('csf-in').value = '';
    try {
      await refresh();
    } catch (e) {
      log('刷新失败：' + e.message, 'err');
    }
  }

  RA2.modules = RA2.modules || {};
  RA2.modules.csf = { init: init, onShow: onShow, state: T };
})(window.RA2 = window.RA2 || {});
