/* =========================================================================
   mix-browser.js — MIX 容器浏览器
   /api/mix/info、/api/mix/extract 由后端 format-mix 实现；
   未就绪时给出明确提示，界面结构保持完整。
   ========================================================================= */
(function (RA2) {
  'use strict';

  const U = RA2.util;
  const api = RA2.api;

  const M = {
    inited: false,
    path: '',
    info: null,
    browser: null,
  };
  let D = null;

  function init() {
    if (M.inited) return;
    M.inited = true;

    D = {
      browserHost: U.el('mix-browser'),
      pathLabel: U.el('mix-path-label'),
      parse: U.el('mix-parse'),
      extract: U.el('mix-extract'),
      create: U.el('mix-create'),
      fillNames: U.el('mix-fill-names'),
      summary: U.el('mix-summary'),
      table: U.el('mix-table'),
      log: U.el('mix-log'),
    };

    if (D.browserHost) {
      M.browser = RA2.FileBrowser.create(D.browserHost, {
        kinds: ['mix'],
        onPick: function (p) { selectFile(p); },
      });
    }

    if (D.parse) D.parse.addEventListener('click', function () { parseContainer(); });
    if (D.extract) D.extract.addEventListener('click', function () { extractAll(); });
    if (D.create) D.create.addEventListener('click', function () { createMixFlow(); });
    if (D.fillNames) D.fillNames.addEventListener('click', function () { fillNames(); });

    renderSummary(null);
    renderTable(null);
    U.log(D.log, '选择左侧 .mix 文件后点「解析容器」。');
  }

  async function parseContainer() {
    if (!M.path) {
      U.toast('请先在左侧选择一个 .mix 容器', 'warn');
      return;
    }
    U.busy(D.parse, true, '解析中…');
    U.log(D.log, '解析 ' + M.path + ' …');
    try {
      const res = await api.tryPost('/api/mix/info', { path: M.path }, { timeoutMs: 60000 });
      if (!res.ok) {
        if (api.isMissing(res.err)) {
          U.log(D.log, '/api/mix/info 未接入：' + res.error, 'warn');
          renderSummary({ error: '/api/mix/info 尚未接入（后端 format-mix 队友实现中）。界面与交互已就绪，接口可用后即可解析。' });
        } else {
          U.log(D.log, '解析失败：' + res.error, 'err');
          renderSummary({ error: res.error });
        }
        return;
      }
      M.info = res.data;
      renderSummary(M.info);
      renderTable(M.info);
      const cnt = (M.info.files || []).length;
      U.log(D.log, '解析成功：' + cnt + ' 个文件 · flags=' + (M.info.flags === undefined ? '—' : M.info.flags) +
        ' · 加密=' + (M.info.encrypted ? '是' : '否'), 'ok');
    } catch (e) {
      U.log(D.log, '解析异常：' + e.message, 'err');
      renderSummary({ error: e.message });
    } finally {
      U.busy(D.parse, false);
    }
  }

  /**
   * 打包 MIX：把指定目录下的文件（排除 .mix / .png）打成一个新 MIX。
   * 文件在 MIX 里用原文件名登记（含 LMD 名单），游戏和本工具都能识别。
   */
  async function createMixFlow() {
    const form = await U.formDialog('打包 MIX', [
      { key: 'outPath', label: '输出 MIX 路径', value: 'out/newunit.mix', placeholder: '带 .mix 后缀' },
      { key: 'srcDir', label: '源目录', value: 'out', placeholder: '打包该目录下所有文件（不含 .mix/.png）' },
    ]);
    if (!form) return;
    const outPath = String(form.outPath || '').trim();
    const srcDir = String(form.srcDir || '').trim();
    if (!outPath || !srcDir) {
      U.toast('需要填写输出路径和源目录', 'warn');
      return;
    }
    try {
      const listing = await api.fsList(srcDir);
      const entries = (listing && listing.entries) || [];
      const files = entries
        .filter(function (e) {
          return !e.isDir && !/\.mix$/i.test(e.name) && !/\.png$/i.test(e.name);
        })
        .map(function (e) {
          return { name: e.name, path: e.path };
        });
      if (!files.length) {
        U.toast('源目录里没有可打包的文件', 'warn');
        return;
      }
      const res = await api.mixCreate(outPath, files);
      const saved = (res && res.outPath) || outPath;
      U.log(
        D.log,
        '打包完成：' + saved + ' · ' + files.length + ' 个文件 · ' + ((res && res.size) || 0) + ' 字节',
        'ok'
      );
      U.toast('已打包 ' + files.length + ' 个文件 → ' + saved, 'ok');
      await parseContainer(saved);
    } catch (e) {
      U.toast('打包失败：' + e.message, 'err');
    }
  }

  async function extractAll() {
    if (!M.path) {
      U.toast('请先选择一个 .mix 容器', 'warn');
      return;
    }
    // 用自定义对话框（Electron 不支持 window.prompt）
    const outDir = await U.prompt('提取到目录（留空 = out/mix-extract）', 'out/mix-extract');
    if (outDir === null) return;
    U.busy(D.extract, true, '提取中…');
    try {
      const body = { path: M.path };
      if (outDir) body.outDir = outDir;
      const res = await api.tryPost('/api/mix/extract', body, { timeoutMs: 180000 });
      if (!res.ok) {
        if (api.isMissing(res.err)) {
          U.log(D.log, '/api/mix/extract 未接入：' + res.error, 'warn');
          renderSummary({ error: '/api/mix/extract 尚未接入（后端 format-mix 队友实现中）。' });
        } else {
          U.log(D.log, '提取失败：' + res.error, 'err');
        }
        return;
      }
      const n = res.data.extracted || (res.data.files || []).length || 0;
      U.log(D.log, '提取完成：' + n + ' 个文件', 'ok');
      U.toast('已提取 ' + n + ' 个文件', 'ok');
    } catch (e) {
      U.log(D.log, '提取异常：' + e.message, 'err');
    } finally {
      U.busy(D.extract, false);
    }
  }

  /** 用全局文件名库补全只有 ID 的条目 */
  async function fillNames() {
    if (!M.path) { U.toast('先选一个 MIX 文件', 'warn'); return; }
    if (!M.info) { await parseContainer(); if (!M.info) return; }
    try {
      U.toast('正在查全局文件名库…');
      const r = await api.postJson('/api/mix/lookup-names', { path: M.path });
      if (r.error) throw new Error(r.error);
      if (r.alreadyComplete) {
        U.toast('这个包自带文件名库，已经全有名字了', 'ok');
        return;
      }
      let added = 0;
      (r.files || []).forEach(function (f, i) {
        if (M.info.files && M.info.files[i] && !M.info.files[i].name && f.name) {
          M.info.files[i].name = f.name;
          added++;
        }
      });
      renderSummary(M.info);
      renderTable(M.info);
      const nl = String.fromCharCode(10);
      const msg = added > 0
        ? ('补全 ' + added + ' 个名字（全局库：' + U.basename(r.globalDb || '') + '）')
        : ('没有能匹配的名字（' + r.matched + '/' + r.total + '）');
      U.toast(msg, added > 0 ? 'ok' : 'warn');
      U.log(D.log, msg, added > 0 ? 'ok' : 'warn');
    } catch (e) {
      const first = String(e.message).split(String.fromCharCode(10))[0];
      U.toast('补全失败：' + first, 'err');
      U.log(D.log, '补全失败：' + e.message, 'err');
    }
  }

  function renderSummary(info) {
    if (!D.summary) return;
    U.clear(D.summary);
    const h3 = U.h('h3', { text: '容器摘要' });
    D.summary.appendChild(h3);
    if (!info) {
      D.summary.appendChild(U.h('div', { class: 'hint', html: '选择左侧一个 .mix 文件后点「解析容器」。<br />/api/mix/info 由后端 format-mix 实现，未就绪时会在这里给出提示。' }));
      return;
    }
    if (info.error) {
      D.summary.appendChild(U.h('div', { class: 'hint', style: { color: 'var(--accent2)' }, text: info.error }));
      return;
    }
    const files = info.files || [];
    const total = files.reduce(function (a, f) { return a + (f.size || 0); }, 0);
    const named = files.filter(function (f) { return !!f.name; }).length;
    const rows = [
      ['文件名', U.basename(M.path)],
      ['文件数', String(files.length)],
      ['已知名字', named + ' / ' + files.length + (named === files.length ? '（全部）' : named === 0 ? '（无 LMD，只剩 ID）' : '')],
      ['标志 flags', info.flags === undefined ? '—' : String(info.flags)],
      ['加密', info.encrypted ? '是' : '否'],
      ['内容总大小', U.fmtBytes(total)],
    ];
    const table = U.h('table', { class: 'kv' });
    const tbody = U.h('tbody');
    for (const r of rows) {
      tbody.appendChild(U.h('tr', null, [
        U.h('td', { class: 'k', text: r[0] }),
        U.h('td', { class: 'v', text: r[1] }),
      ]));
    }
    table.appendChild(tbody);
    D.summary.appendChild(table);
  }

  function renderTable(info) {
    if (!D.table) return;
    const tbody = D.table.querySelector('tbody');
    if (!tbody) return;
    U.clear(tbody);
    if (!info || info.error) {
      const msg = info && info.error ? info.error : '尚未解析';
      tbody.appendChild(U.h('tr', null, [U.h('td', { colspan: '5', class: 'dim', text: msg })]));
      return;
    }
    const files = info.files || [];
    if (!files.length) {
      tbody.appendChild(U.h('tr', null, [U.h('td', { colspan: '5', class: 'dim', text: '容器内没有文件' })]));
      return;
    }
    files.forEach(function (f, i) {
      const hasName = !!f.name;
      tbody.appendChild(U.h('tr', null, [
        U.h('td', { class: 'dim', text: String(i) }),
        hasName
          ? U.h('td', { class: 'mono', text: f.name })
          : U.h('td', { class: 'mono dim', text: f.idHex || ('0x' + (f.id >>> 0).toString(16)), title: 'MIX 只存 32 位哈希 ID，这个包没写 LMD 文件名库，无法还原' }),
        U.h('td', { class: 'mono dim', text: f.idHex || String(f.id) }),
        U.h('td', { class: 'mono dim', text: String(f.offset === undefined ? '' : f.offset) }),
        U.h('td', { class: 'dim', text: f.size === undefined ? '' : U.fmtBytes(f.size) }),
      ]));
    });
  }

  function selectFile(p) {
    M.path = p;
    M.info = null;
    if (D.pathLabel) {
      D.pathLabel.textContent = p;
      D.pathLabel.title = p;
    }
    U.setActiveFile(p);
    if (M.browser) M.browser.setActive(p);
    renderSummary(null);
    renderTable(null);
    U.log(D.log, '已选择容器：' + p);
    return parseContainer();
  }

  RA2.modules = RA2.modules || {};
  RA2.modules.mix = { init: init, selectFile: selectFile, state: M };
})(window.RA2 = window.RA2 || {});
