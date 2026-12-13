/* =========================================================================
   csf-editor.js — CSF 字符串表面板

   游戏里所有界面文字、单位名、任务简报、EVA 播报都在这张表里（标签 → 文本）。
   三栏布局：类型（按标签前缀分块）→ 条目表格（项目 / 内容）→ 编辑区。
   流程：浏览/粘路径打开 → 选类型 → 搜/翻页 → 点条目 → 改文本 → 立即写盘（可选备份）。

   设计要点：
   · 「保存这条」标签已存在就覆写、不存在就追加 —— 也就是「读取并覆写（添加）」
   · 就地写盘前会把原文件复制到 out/csf-backup/（默认勾选，可关）
   · 一页 100 条，避免上万的条目一次塞进 DOM
   · 类型分组照国内语言编辑器的习惯：NAME: / MSG: / STT: / THEME: / TIP: / TXT:
   · 「浏览…」弹独立的选择窗口（直接读磁盘目录，不依赖素材扫描开关）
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
    path: '',
    total: 0,
    offset: 0,
    limit: PAGE,
    keyword: '',
    inWhat: '',
    group: '',
    groups: [],
    entries: [],
    selected: null,
    info: null,
    pickerDir: '',
  };

  function $(id) { return U.el(id); }

  function log(msg, cls) { U.log($('csf-log'), msg, cls); }

  /**
   * 标签拆成「类型 + 名称」。
   *
   * 前缀（VOX: / NAME: …）是分类依据，一旦被顺手删掉，条目就变成了另一个标签，
   * 游戏里对应的文字也就读不到了。所以界面把前缀锁成只读，只让改后面的名字。
   */
  function splitLabel(label) {
    const s = String(label || '');
    const i = s.indexOf(':');
    return i > 0 ? { group: s.slice(0, i), name: s.slice(i + 1) } : { group: '', name: s };
  }

  function joinLabel(group, name) {
    const g = String(group || '').replace(/:+$/, '').trim();
    const n = String(name || '').trim();
    return g ? g + ':' + n : n;
  }

  /** 当前编辑区拼出来的完整标签 */
  function currentLabel() {
    return joinLabel(
      $('csf-edit-group') ? $('csf-edit-group').value : '',
      $('csf-edit-name') ? $('csf-edit-name').value : ''
    );
  }

  function init() {
    if (T.inited) return;
    T.inited = true;
    bind();
    renderGroups();
    log('点「浏览…」选一个 .csf，或直接把路径粘到「文件」框里点「打开」。');
  }

  function bind() {
    function on(id, ev, fn) {
      const n = $(id);
      if (n) n.addEventListener(ev, fn);
    }
    on('csf-open', 'click', function () { doOpen(); });
    on('csf-browse', 'click', function () { openPicker(); });
    on('csf-search', 'click', function () { doSearch(); });
    on('csf-showall', 'click', function () { doShowAll(); });
    on('csf-save', 'click', function () { saveSelected(); });
    on('csf-add', 'click', function () { addEntry(); });
    on('csf-delete', 'click', function () { deleteSelected(); });
    on('csf-export', 'click', function () { exportJson(); });
    on('csf-path', 'keydown', function (e) { if (e.key === 'Enter') doOpen(); });
    on('csf-keyword', 'keydown', function (e) { if (e.key === 'Enter') doSearch(); });
    on('csf-edit-text', 'input', updateEditInfo);
    on('csf-edit-name', 'input', updateEditInfo);
    on('csf-edit-group', 'input', updateEditInfo);

    // 文件选择弹窗
    on('csf-picker-x', 'click', closePicker);
    on('csf-picker-cancel', 'click', closePicker);
    on('csf-picker-up', 'click', function () { pickerGo(U.dirname(T.pickerDir)); });
    on('csf-picker-game', 'click', function () {
      const cfg = (RA2.state && RA2.state.config) || {};
      if (!cfg.gameDir) { U.toast('还没设置游戏目录（设置 → 目录）', 'warn'); return; }
      pickerGo(cfg.gameDir);
    });
    on('csf-picker-refresh', 'click', function () { pickerGo(T.pickerDir); });
    on('csf-picker-path', 'keydown', function (e) {
      if (e.key === 'Enter') pickerGo(String(e.target.value || '').trim());
    });
    const ov = $('csf-picker');
    if (ov) {
      ov.addEventListener('click', function (e) { if (e.target === ov) closePicker(); });
    }

    // 新建条目：选类型弹窗
    on('csf-newpick-x', 'click', closeNewPicker);
    on('csf-newpick-cancel', 'click', closeNewPicker);
    on('csf-newpick-ok', 'click', confirmNewPicker);
    on('csf-newpick-custom', 'input', updateNewPickerStatus);
    const ovNew = $('csf-newpick');
    if (ovNew) {
      ovNew.addEventListener('click', function (e) { if (e.target === ovNew) closeNewPicker(); });
    }
  }

  // ------------------------------------------------------------------ 类型分组
  function renderGroups() {
    const host = $('csf-groups');
    if (!host) return;
    U.clear(host);
    const total = T.info ? T.info.entryCount : 0;
    host.appendChild(groupRow('', '全部', total));
    for (const g of T.groups) host.appendChild(groupRow(g.name, g.name, g.count));

    // 编辑区的「类型」输入框用这个 datalist 做候选（新增条目时可换类型）
    const dl = $('csf-group-list');
    if (dl) {
      U.clear(dl);
      for (const g of T.groups) dl.appendChild(U.h('option', { value: g.name }));
    }
  }

  function groupRow(value, text, count) {
    const active = (T.group || '') === value;
    return U.h('div', {
      class: 'csf-group' + (active ? ' active' : ''),
      dataset: { group: value },
      title: value ? ('只看 ' + value + ' 类型') : '显示全部类型',
      onclick: function () { pickGroup(value); },
    }, [
      U.h('span', { class: 'g', text: text }),
      U.h('span', { class: 'c', text: String(count) }),
    ]);
  }

  async function pickGroup(g) {
    if (!T.path) {
      U.toast('先打开一个 CSF 文件', 'warn');
      return;
    }
    T.group = g || '';
    T.offset = 0;
    renderGroups();
    try {
      await refresh();
    } catch (e) {
      log('切换类型失败：' + e.message, 'err');
    }
  }

  // ------------------------------------------------------------------ 读取
  async function doOpen() {
    const p = $('csf-path') ? String($('csf-path').value || '').trim() : '';
    if (!p) {
      U.toast('先填 CSF 路径，或点「浏览…」选一个', 'warn');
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
      T.group = '';
      T.offset = 0;
      T.selected = null;
      T.groups = info.groups || [];
      if ($('csf-keyword')) $('csf-keyword').value = '';
      if ($('csf-in')) $('csf-in').value = '';
      clearEdit();
      renderInfo();
      renderGroups();
      log('已打开 ' + T.path, 'ok');
      log('版本 ' + info.version + ' · 语言 ' + info.language + '（' + info.languageName + '）· ' +
        info.entryCount + ' 条 · ' + T.groups.length + ' 个类型 · 含中文 ' + info.cjkEntries + ' 条', 'ok');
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
    T.groups = info.groups || [];
    renderInfo();
    renderGroups();
    await refresh(false); // 保存后保持当前滚动位置，别把视线拽回顶部
    if (keepLabel) {
      const again = T.entries.filter(function (e) { return e.label === keepLabel; })[0];
      if (again) select(again);
    }
  }

  async function refresh(resetScroll) {
    if (!T.path) return;
    const res = await api.postJson('/api/csf/list', {
      path: T.path,
      keyword: T.keyword,
      in: T.inWhat,
      group: T.group,
      offset: T.offset,
      limit: T.limit,
    }, { timeoutMs: 60000 });
    T.total = res.total;
    T.entries = res.entries || [];
    renderList();
    renderRange();
    renderPagers();
    // 翻页/搜索后回到列表顶部（否则滚到底部再翻页，新一页仍然停在底部，看不见第一行）
    if (resetScroll !== false) {
      const host = $('csf-list');
      if (host) host.scrollTop = 0;
    }
  }

  /** 总页数（至少 1） */
  function totalPages() {
    return Math.max(1, Math.ceil((T.total || 0) / T.limit));
  }

  /** 当前页码（1 起） */
  function currentPage() {
    return Math.min(totalPages(), Math.floor(T.offset / T.limit) + 1);
  }

  /** 跳到指定页（越界会夹到范围内） */
  async function jumpToPage(n) {
    if (!T.path) {
      U.toast('先打开一个 CSF 文件', 'warn');
      return;
    }
    const pages = totalPages();
    const p = Math.min(pages, Math.max(1, Math.round(Number(n) || 1)));
    T.offset = (p - 1) * T.limit;
    try {
      await refresh(true);
    } catch (e) {
      log('跳页失败：' + e.message, 'err');
    }
  }

  /**
   * 渲染翻页控件：顶部标题栏右侧 + 列表底部，两组完全一样。
   * 首页 / 上一页 / 下一页 / 尾页 + 页码输入（回车或点「跳转」）。
   */
  function renderPagers() {
    const pages = totalPages();
    const page = currentPage();
    const from = T.total ? T.offset + 1 : 0;
    const to = Math.min(T.offset + T.limit, T.total);
    for (const id of ['csf-pager-top', 'csf-pager-bottom']) {
      const host = $(id);
      if (!host) continue;
      U.clear(host);
      const mk = function (text, title, disabled, fn) {
        return U.h('button', {
          class: 'btn mini',
          text: text,
          title: title,
          disabled: disabled ? true : null,
          onclick: fn,
        });
      };
      host.appendChild(mk('⇤', '首页', page <= 1, function () { jumpToPage(1); }));
      host.appendChild(mk('‹ 上一页', '上一页', page <= 1, function () { turnPage(-1); }));
      host.appendChild(mk('下一页 ›', '下一页', page >= pages, function () { turnPage(1); }));
      host.appendChild(mk('⇥', '尾页', page >= pages, function () { jumpToPage(pages); }));

      const inp = U.h('input', {
        type: 'number',
        class: 'input csf-jump',
        min: '1',
        max: String(pages),
        value: String(page),
        title: '输入页码后回车跳转',
      });
      inp.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          jumpToPage(Number(inp.value));
        }
      });
      host.appendChild(inp);
      host.appendChild(U.h('span', { class: 'dim', text: '/ ' + pages + ' 页' }));
      host.appendChild(mk('跳转', '跳到输入的页码', false, function () { jumpToPage(Number(inp.value)); }));
      host.appendChild(U.h('span', { class: 'dim csf-pager-range', text: from + '–' + to + ' / ' + (T.total || 0) }));
    }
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
    if (!r) return;
    const parts = [];
    if (T.group) parts.push('类型 ' + T.group);
    if (T.keyword) parts.push('搜索「' + T.keyword + '」');
    r.textContent = T.total
      ? ('共 ' + T.total + ' 条' + (parts.length ? '（' + parts.join(' / ') + '）' : ''))
      : '没有条目';
  }

  function renderList() {
    const host = $('csf-list');
    if (!host) return;
    U.clear(host);
    if (!T.entries.length) {
      host.appendChild(U.h('div', {
        class: 'csf-empty',
        text: T.path ? '没有匹配的条目（换个类型或清空搜索试试）' : '先打开一个 CSF 文件',
      }));
      return;
    }
    for (const e of T.entries) {
      const oneLine = String(e.text).replace(/\r?\n/g, ' ⏎ ');
      host.appendChild(U.h('div', {
        class: 'csf-row' + (T.selected === e.label ? ' active' : ''),
        dataset: { label: e.label },
        title: e.label + '\n' + e.text,
        onclick: function () { select(e); },
      }, [
        U.h('span', { class: 'k', text: e.label }),
        U.h('span', { class: 'v', text: oneLine || '（空）' }),
      ]));
    }
  }

  function select(entry) {
    T.selected = entry.label;
    const parts = splitLabel(entry.label);
    if ($('csf-edit-group')) {
      $('csf-edit-group').value = parts.group;
      $('csf-edit-group').readOnly = true; // 已有条目的前缀锁住，只能改名字
    }
    if ($('csf-edit-name')) $('csf-edit-name').value = parts.name;
    if ($('csf-edit-text')) $('csf-edit-text').value = entry.text;
    U.qsa('#csf-list .csf-row').forEach(function (r) {
      r.classList.toggle('active', r.dataset.label === entry.label);
    });
    updateEditInfo();
  }

  function clearEdit() {
    T.selected = null;
    if ($('csf-edit-group')) {
      $('csf-edit-group').value = T.group || '';
      $('csf-edit-group').readOnly = false; // 新建时允许自己选类型
    }
    if ($('csf-edit-name')) $('csf-edit-name').value = '';
    if ($('csf-edit-text')) $('csf-edit-text').value = '';
    const info = $('csf-edit-info');
    if (info) {
      info.textContent = '';
      info.style.color = '';
    }
    updateEditInfo();
  }

  /**
   * 「新建」= 先弹窗选类型，再进编辑区填写。
   * 上一版直接进入编辑态、类型框带出当前分组，用户不知道该填什么类型；
   * 现在先让用户明确选一个已有类型或输入新类型。
   */
  function addEntry() {
    openNewPicker();
  }

  // ------------------------------------------------------------------ 新建：选类型弹窗
  let newGroupPick = '';

  function openNewPicker() {
    const ov = $('csf-newpick');
    if (!ov) return;
    if (!T.path) {
      U.toast('先打开一个 CSF 文件', 'warn');
      return;
    }
    newGroupPick = T.group || '';
    renderNewPickerGroups();
    if ($('csf-newpick-custom')) $('csf-newpick-custom').value = '';
    updateNewPickerStatus();
    ov.classList.remove('hidden');
  }

  function closeNewPicker() {
    const ov = $('csf-newpick');
    if (ov) ov.classList.add('hidden');
  }

  function renderNewPickerGroups() {
    const host = $('csf-newpick-groups');
    if (!host) return;
    U.clear(host);
    if (!T.groups.length) {
      host.appendChild(U.h('div', { class: 'csf-empty', text: '这张表还没有任何类型，直接在下面输入一个新类型' }));
      return;
    }
    for (const g of T.groups) {
      host.appendChild(U.h('div', {
        class: 'csf-group' + (g.name === newGroupPick ? ' active' : ''),
        title: '用 ' + g.name + ' 类型新建',
        onclick: (function (name) {
          return function () {
            newGroupPick = name;
            if ($('csf-newpick-custom')) $('csf-newpick-custom').value = '';
            renderNewPickerGroups();
            updateNewPickerStatus();
          };
        })(g.name),
      }, [
        U.h('span', { class: 'g', text: g.name }),
        U.h('span', { class: 'c', text: String(g.count) }),
      ]));
    }
  }

  function updateNewPickerStatus() {
    const st = $('csf-newpick-status');
    if (!st) return;
    const custom = $('csf-newpick-custom') ? String($('csf-newpick-custom').value || '').trim() : '';
    const g = custom || newGroupPick;
    st.textContent = g ? ('将使用类型：' + g.toUpperCase()) : '不使用类型（标签就只有名称）';
  }

  function confirmNewPicker() {
    const custom = $('csf-newpick-custom') ? String($('csf-newpick-custom').value || '').trim() : '';
    if (custom && !/^[A-Za-z0-9_]{1,15}$/.test(custom)) {
      U.toast('新类型只能是字母 / 数字 / 下划线，最长 15 字符', 'warn');
      return;
    }
    const g = (custom || newGroupPick || '').replace(/:+$/, '').trim();
    closeNewPicker();
    startNewWith(g);
  }

  /** 进入新建态：类型已定，清空名称与文本，聚焦名称框 */
  function startNewWith(group) {
    T.selected = null;
    if ($('csf-edit-group')) {
      $('csf-edit-group').value = group;
      $('csf-edit-group').readOnly = false;
    }
    if ($('csf-edit-name')) $('csf-edit-name').value = '';
    if ($('csf-edit-text')) $('csf-edit-text').value = '';
    U.qsa('#csf-list .csf-row').forEach(function (r) { r.classList.remove('active'); });
    updateEditInfo();
    if ($('csf-edit-name')) $('csf-edit-name').focus();
    log('新建条目：类型 ' + (group || '（无）') + '，填名称与文本后点「保存这条」', 'ok');
  }

  function updateEditInfo() {
    const el = $('csf-edit-info');
    const label = currentLabel();
    const text = $('csf-edit-text') ? String($('csf-edit-text').value || '') : '';
    const ok = label.length >= 1 && label.length <= 31 && /^[\x20-\x7e]+$/.test(label);
    const hasInput = label.length > 0 || text.length > 0;
    if (el) {
      if (!hasInput) {
        // 空白状态不顶红字，避免一进来就一片警告
        el.textContent = '（还没填：类型 + 名称，或点「新建」选类型）';
        el.style.color = '';
      } else {
        el.textContent = '完整标签 ' + (label || '（空）') + ' · 文本 ' + text.length + ' 字' +
          (ok ? '' : ' · ⚠ 需 1~31 个 ASCII 字符，且名称不能为空');
        el.style.color = ok ? '' : 'var(--red)';
      }
    }
    const mode = $('csf-edit-mode');
    if (mode) {
      if (T.selected) mode.textContent = '已选中 ' + T.selected;
      else mode.textContent = hasInput ? '新条目（点「保存这条」写入）' : '未选中（点「新建」开始）';
    }
  }

  // ------------------------------------------------------------------ 文件选择弹窗
  function openPicker() {
    const ov = $('csf-picker');
    if (!ov) return;
    ov.classList.remove('hidden');
    const cfg = (RA2.state && RA2.state.config) || {};
    const cur = $('csf-path') ? String($('csf-path').value || '').trim() : '';
    let start = cur ? U.dirname(cur) : '';
    if (!start) start = cfg.gameDir || '';
    if (!start && cfg.sampleDirs && cfg.sampleDirs.length) start = cfg.sampleDirs[0];
    updatePickerHint();
    pickerGo(start);
  }

  function closePicker() {
    const ov = $('csf-picker');
    if (ov) ov.classList.add('hidden');
  }

  function updatePickerHint() {
    const h = $('csf-picker-hint');
    if (!h) return;
    h.innerHTML = '只显示子目录和 <code>.csf</code> 文件；点文件名直接打开。' +
      '（这里直接读磁盘目录，不受「扫描 CSF」开关影响）';
  }

  async function pickerGo(dir) {
    const list = $('csf-picker-list');
    const status = $('csf-picker-status');
    if (!dir) {
      if (status) status.textContent = '没有可用的起始目录，请在上面手动填一个路径';
      return;
    }
    if (status) status.textContent = '读取中…';
    try {
      const data = await api.fsList(dir);
      T.pickerDir = data.path || dir;
      if ($('csf-picker-path')) $('csf-picker-path').value = T.pickerDir;
      const all = (data.entries || []).slice().sort(function (a, b) {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      const dirs = all.filter(function (e) { return e.isDir; });
      const files = all.filter(function (e) { return !e.isDir && /\.csf$/i.test(e.name); });
      U.clear(list);
      if (!dirs.length && !files.length) {
        list.appendChild(U.h('div', { class: 'csf-empty', text: '这个目录里没有子目录，也没有 .csf 文件' }));
      }
      for (let i = 0; i < dirs.length; i++) {
        const d = dirs[i];
        list.appendChild(U.h('div', {
          class: 'csf-pick-row dir',
          title: d.path,
          onclick: (function (p) { return function () { pickerGo(p); }; })(d.path),
        }, [
          U.h('span', { class: 'ic', text: '📁' }),
          U.h('span', { class: 'nm', text: d.name }),
        ]));
      }
      for (let j = 0; j < files.length; j++) {
        const f = files[j];
        list.appendChild(U.h('div', {
          class: 'csf-pick-row file',
          title: f.path,
          onclick: (function (p) { return function () { chooseFile(p); }; })(f.path),
        }, [
          U.h('span', { class: 'ic', text: '📄' }),
          U.h('span', { class: 'nm', text: f.name }),
          U.h('span', { class: 'sz', text: U.fmtBytes(f.size) }),
        ]));
      }
      if (status) {
        status.textContent = '目录：' + T.pickerDir + '（' + files.length + ' 个 .csf / ' + dirs.length + ' 个子目录）';
      }
    } catch (e) {
      if (status) status.textContent = '读取失败：' + e.message;
      U.clear(list);
      list.appendChild(U.h('div', { class: 'csf-empty', text: '读取失败：' + e.message }));
    }
  }

  function chooseFile(p) {
    if ($('csf-path')) $('csf-path').value = p;
    closePicker();
    log('已选择：' + p, 'ok');
    doOpen();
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
    } catch (e) {
      U.toast(actionName + '失败：' + e.message, 'err');
      log(actionName + '失败：' + e.message, 'err');
    } finally {
      U.busy(btn, false);
    }
  }

  async function saveSelected() {
    const label = currentLabel();
    const text = $('csf-edit-text') ? String($('csf-edit-text').value) : '';
    if (!label || !/^[\x20-\x7e]{1,31}$/.test(label)) {
      U.toast('标签不完整：类型 + 名称拼出来要 1~31 个 ASCII 字符', 'warn');
      return;
    }
    // 当前页里有没有这条只作参考，真正的「新增/覆写」由后端按全表判定
    const existed = T.entries.some(function (e) { return e.label === label; });
    const change = { label: label, text: text };
    let action;
    if (T.selected && T.selected !== label) {
      change.renameFrom = T.selected; // 改了名字 → 按改名提交，不会悄悄多出一条
      action = '改名';
    } else if (T.selected) {
      action = '覆写';
    } else {
      action = existed ? '覆写' : '新增';
    }
    await apply([change], action, label);
  }

  async function deleteSelected() {
    const label = currentLabel();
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
    const pages = totalPages();
    const target = currentPage() + delta;
    if (target < 1 || target > pages) return;
    T.offset = (target - 1) * T.limit;
    try {
      await refresh(true);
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
      log('搜索「' + T.keyword + '」' + (T.group ? '（类型 ' + T.group + '）' : '') +
        '：命中 ' + T.total + ' 条', T.total ? 'ok' : 'warn');
    } catch (e) {
      log('搜索失败：' + e.message, 'err');
    }
  }

  async function doShowAll() {
    if (!T.path) return;
    T.keyword = '';
    T.inWhat = '';
    T.group = '';
    T.offset = 0;
    if ($('csf-keyword')) $('csf-keyword').value = '';
    if ($('csf-in')) $('csf-in').value = '';
    renderGroups();
    try {
      await refresh();
    } catch (e) {
      log('刷新失败：' + e.message, 'err');
    }
  }

  /** 面板切到前台时刷新一次（扫描开关、文件可能都变过） */
  function onShow() {
    renderGroups();
  }

  RA2.modules = RA2.modules || {};
  RA2.modules.csf = { init: init, onShow: onShow, state: T };
})(window.RA2 = window.RA2 || {});
