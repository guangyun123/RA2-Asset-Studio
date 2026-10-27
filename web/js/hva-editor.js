/* =========================================================================
   hva-editor.js — HVA 动画编辑器
   帧滑块 / 播放 · 每 section 的 3×4 变换矩阵数值表 · 分量曲线预览
   数据来源：本地解码（/api/fs/file + codec），并与 /api/hva/info 交叉校验
   ========================================================================= */
(function (RA2) {
  'use strict';

  const U = RA2.util;
  const api = RA2.api;
  const Codec = RA2.Codec;

  const H = {
    inited: false,
    path: '',
    hva: null,       // { sectionNames, frames:[{matrices}] }
    dirty: false,    // 矩阵是否有未保存修改
    fileSize: 0,
    frame: 0,
    playing: false,
    fps: 8,
    rafId: 0,
    lastTick: 0,
    curveSection: 0,
    curveComp: 3,    // 默认看平移 X
    curveOverlay: false, // 叠加显示 12 个分量
    selectedSection: 0,  // 主选中段（曲线用）
    selectedSections: [0], // 多选段列表（Ctrl+点击增减）
    onlySelected: false, // 只显示选中的 section
    curveMap: null,      // 曲线坐标映射（拖拽改值用）
    cellRefs: [],    // [section][row][col] → td
    browser: null,
  };

  let D = null;

  function init() {
    if (H.inited) return;
    H.inited = true;

    D = {
      browserHost: U.el('hva-browser'),
      pathLabel: U.el('hva-path-label'),
      play: U.el('hva-play'),
      frame: U.el('hva-frame'),
      frameLabel: U.el('hva-frame-label'),
      sectionsLabel: U.el('hva-sections-label'),
      save: U.el('hva-save'),
      frameCopy: U.el('hva-frame-copy'),
      frameInsert: U.el('hva-frame-insert'),
      frameDel: U.el('hva-frame-del'),
      frameTween: U.el('hva-frame-tween'),
      rotate: U.el('hva-rotate'),
      saveAs: U.el('hva-save-as'),
      dirtyLabel: U.el('hva-dirty'),
      matrices: U.el('hva-matrices'),
      curFrame: U.el('hva-cur-frame'),
      curveSection: U.el('hva-curve-section'),
      curveComp: U.el('hva-curve-comp'),
      curve: U.el('hva-curve'),
      curveAll: U.el('hva-curve-all'),
      selSection: U.el('hva-sel-section'),
      sectLock: U.el('hva-sect-lock'),
      sectReset: U.el('hva-sect-reset'),
      sectOnly: U.el('hva-sect-only'),
      log: U.el('hva-log'),
    };

    if (D.browserHost) {
      H.browser = RA2.FileBrowser.create(D.browserHost, {
        kinds: ['hva'],
        onPick: function (p) { loadFile(p).catch(function (e) { showError(e); }); },
      });
    }

    bindControls();
    // 分量下拉
    if (D.curveAll) {
      D.curveAll.addEventListener('change', function () {
        H.curveOverlay = !!D.curveAll.checked;
        drawCurve();
      });
    }
    if (D.curveComp) {
      U.clear(D.curveComp);
      for (let i = 0; i < 12; i++) {
        D.curveComp.appendChild(U.h('option', { value: String(i), text: Codec.HVA_COMPONENT_NAMES[i] }));
      }
      D.curveComp.value = String(H.curveComp);
    }
    drawCurve();
  }

  function bindControls() {
    if (D.play) D.play.addEventListener('click', togglePlay);
    if (D.save) D.save.addEventListener('click', function () { saveHva(); });
    if (D.saveAs) D.saveAs.addEventListener('click', function () { saveAsHva(); });
    if (D.frameCopy) D.frameCopy.addEventListener('click', function () { copyFrame(); });
    if (D.frameInsert) D.frameInsert.addEventListener('click', function () { insertFrame(); });
    if (D.frameDel) D.frameDel.addEventListener('click', function () { deleteFrame(); });
    if (D.frameTween) D.frameTween.addEventListener('click', function () { tweenFrames(); });
    if (D.rotate) D.rotate.addEventListener('click', function () { rotateSection(); });
    if (D.sectLock) D.sectLock.addEventListener('click', function () { lockSection(); });
    if (D.sectReset) D.sectReset.addEventListener('click', function () { resetSection(); });
    if (D.sectOnly) {
      D.sectOnly.addEventListener('change', function () {
        H.onlySelected = !!D.sectOnly.checked;
        buildMatrixTables();
        renderFrame();
      });
    }
    if (D.frame) {
      D.frame.addEventListener('input', function () {
        if (!H.hva) return;
        setFrame(Number(D.frame.value) || 0);
      });
    }
    if (D.curveSection) {
      D.curveSection.addEventListener('change', function () {
        H.curveSection = Number(D.curveSection.value) || 0;
        drawCurve();
      });
    }
    if (D.curveComp) {
      D.curveComp.addEventListener('change', function () {
        H.curveComp = Number(D.curveComp.value) || 0;
        drawCurve();
      });
    }
    bindCurveDrag();
    // 键盘：HVA 页左右切帧
    window.addEventListener('keydown', function (e) {
      const view = U.el('view-hva');
      if (!view || !view.classList.contains('active')) return;
      const tag = (e.target && e.target.tagName) || '';
      if (/^(INPUT|SELECT|TEXTAREA)$/.test(tag)) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); setFrame(H.frame - 1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); setFrame(H.frame + 1); }
    });
  }

  // ======================= 加载 =======================
  async function loadFile(path) {
    if (!path) return;
    setStatus('加载中…');
    try {
      const buf = await api.fsBuffer(path);
      const u8 = new Uint8Array(buf);
      const hva = Codec.decodeHva(u8);
      H.hva = hva;
      H.path = path;
      if (RA2.recordRecent) RA2.recordRecent(path, 'hva');
      H.fileSize = u8.length;
      H.frame = 0;
      stopPlay();
      U.setActiveFile(path);
      if (H.browser) H.browser.setActive(path);

      if (D.pathLabel) {
        D.pathLabel.textContent = path;
        D.pathLabel.title = path;
      }
      if (D.frame) {
        D.frame.min = '0';
        D.frame.max = String(Math.max(0, hva.frames.length - 1));
        D.frame.value = '0';
        D.frame.disabled = hva.frames.length <= 1;
      }
      if (D.sectionsLabel) {
        D.sectionsLabel.textContent = hva.frames.length + ' 帧 · ' + hva.sectionNames.length + ' 节 · ' + U.fmtBytes(H.fileSize);
      H.dirty = false;
      updateSaveState();
      }
      buildMatrixTables();
      renderFrame();
      buildCurveSectionSelect();
      drawCurve();
      U.log(D.log, '载入成功：' + path + '（' + hva.frames.length + ' 帧 / ' + hva.sectionNames.length + ' 节）', 'ok');
      setStatus('已载入 ' + U.basename(path));

      verifyWithBackend(path, hva).catch(function () { /* 忽略 */ });
    } catch (e) {
      showError(e, path);
    }
  }

  async function verifyWithBackend(path, hva) {
    try {
      const info = await api.hvaInfo(path);
      const ok = info.frameCount === hva.frames.length &&
        Array.isArray(info.sectionNames) &&
        info.sectionNames.length === hva.sectionNames.length;
      U.log(D.log, ok
        ? '后端 /api/hva/info 校验一致（' + info.frameCount + ' 帧, ' + info.sectionNames.join(', ') + '）'
        : '⚠ 后端校验不一致：后端 ' + info.frameCount + ' 帧 / ' + (info.sectionNames || []).length + ' 节',
        ok ? 'ok' : 'warn');
    } catch (e) {
      U.log(D.log, '后端 /api/hva/info 校验失败：' + e.message, 'warn');
    }
  }

  function showError(e, path) {
    const msg = (e && e.message) || String(e);
    U.log(D.log, '加载失败' + (path ? '（' + path + '）' : '') + '：' + msg, 'err');
    U.toast('HVA 加载失败：' + msg, 'err');
    setStatus('错误：' + msg, true);
  }

  // ======================= 矩阵表 =======================
  function buildMatrixTables() {
    if (!D.matrices) return;
    U.clear(D.matrices);
    H.cellRefs = [];
    if (!H.hva) return;
    H.hva.sectionNames.forEach(function (name, si) {
      if (H.onlySelected && H.selectedSections.indexOf(si) < 0) return;
      const table = U.h('table', { class: 'mat-table' });
      const thead = U.h('thead', null, U.h('tr', null, [
        U.h('th', { text: '行' }),
        U.h('th', { text: '0' }), U.h('th', { text: '1' }), U.h('th', { text: '2' }), U.h('th', { text: '3（平移）' }),
      ]));
      const tbody = U.h('tbody');
      const refs = [];
      for (let r = 0; r < 3; r++) {
        const rowRefs = [];
        const tr = U.h('tr', null, [U.h('td', { class: 'dim', text: String(r) })]);
        for (let c = 0; c < 4; c++) {
          const td = U.h('td', {
            class: (c === 3 ? 'tr ' : 'rot ') + 'mat-cell',
            text: '—',
            contenteditable: 'true',
            title: '点击编辑数值；回车确认，Esc 取消',
          });
          (function (r, c) {
            const commit = function () {
              if (!H.hva) return;
              const frame = H.hva.frames[H.frame];
              if (!frame || !frame.matrices[si]) return;
              const v = parseFloat(String(td.textContent || '').trim());
              if (!isFinite(v)) {
                renderFrame();
                return;
              }
              if (frame.matrices[si][r * 4 + c] !== v) {
                frame.matrices[si][r * 4 + c] = v;
                H.dirty = true;
                updateSaveState();
                drawCurve();
              }
            };
            td.addEventListener('blur', commit);
            td.addEventListener('keydown', function (ev) {
              if (ev.key === 'Enter') {
                ev.preventDefault();
                td.blur();
              } else if (ev.key === 'Escape') {
                ev.preventDefault();
                renderFrame();
                td.blur();
              }
            });
          })(r, c);
          rowRefs.push(td);
          tr.appendChild(td);
        }
        refs.push(rowRefs);
        tbody.appendChild(tr);
      }
      H.cellRefs.push(refs);
      table.appendChild(thead);
      table.appendChild(tbody);
      const secEl = U.h('div', { class: 'mat-section' + (H.selectedSections.indexOf(si) >= 0 ? ' active' : '') }, [
        U.h('h4', { text: name + '  (#' + si + ')' }),
        table,
      ]);
      secEl.addEventListener('pointerdown', function (ev) {
        // 点单元格不改变选中段，只点空白/标题时切换
        if (ev.target && ev.target.tagName === 'TD' && ev.target.isContentEditable) return;
        if (ev.ctrlKey || ev.metaKey) {
          // Ctrl+点击：切换该段
          const idx = H.selectedSections.indexOf(si);
          if (idx >= 0) {
            if (H.selectedSections.length > 1) H.selectedSections.splice(idx, 1);
          } else {
            H.selectedSections.push(si);
          }
        } else {
          H.selectedSections = [si];
        }
        H.selectedSection = H.selectedSections[0];
        const scrollTop = D.matrices.scrollTop;
        buildMatrixTables();
        D.matrices.scrollTop = scrollTop;
        renderFrame();
      });
      D.matrices.appendChild(secEl);
    });
    updateSelectedSection();
  }

  function renderFrame() {
    if (!H.hva) return;
    const f = H.hva.frames[H.frame];
    if (!f) return;
    for (let s = 0; s < H.hva.sectionNames.length; s++) {
      const m = f.matrices[s] || [];
      const refs = H.cellRefs[s];
      if (!refs) continue;
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 4; c++) {
          const v = m[r * 4 + c];
          refs[r][c].textContent = (typeof v === 'number' && isFinite(v)) ? v.toFixed(4) : '—';
        }
      }
    }
    if (D.curFrame) D.curFrame.textContent = String(H.frame);
    if (D.frameLabel) D.frameLabel.textContent = H.frame + ' / ' + Math.max(0, H.hva.frames.length - 1);
    if (D.frame) D.frame.value = String(H.frame);
    drawCurve();
  }

  function setFrame(i) {
    if (!H.hva) return;
    H.frame = Math.max(0, Math.min(H.hva.frames.length - 1, i | 0));
    renderFrame();
  }

  // ======================= 帧操作 =======================
  function refreshFrameRange() {
    if (!H.hva) return;
    const max = Math.max(0, H.hva.frames.length - 1);
    if (D.frame) D.frame.max = String(max);
    if (D.frameLabel) D.frameLabel.textContent = H.frame + ' / ' + max;
    if (D.curFrame) D.curFrame.textContent = String(H.frame);
    if (D.sectionsLabel) {
      D.sectionsLabel.textContent = H.hva.frames.length + ' 帧 · ' + H.hva.sectionNames.length + ' 节';
    }
  }

  function markDirty() {
    H.dirty = true;
    updateSaveState();
    refreshFrameRange();
    renderFrame();
  }

  /** 复制当前帧到下一帧 */
  function copyFrame() {
    if (!H.hva) return;
    const src = H.hva.frames[H.frame];
    if (!src) return;
    const copy = { matrices: src.matrices.map(function (m) { return m.slice(); }) };
    H.hva.frames.splice(H.frame + 1, 0, copy);
    H.frame = H.frame + 1;
    markDirty();
    U.log(D.log, '已复制第 ' + (H.frame - 1) + ' 帧 → 第 ' + H.frame + ' 帧（共 ' + H.hva.frames.length + ' 帧）', 'ok');
  }

  /** 插入单位矩阵帧 */
  function insertFrame() {
    if (!H.hva) return;
    const mats = H.hva.sectionNames.map(function () {
      return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
    });
    H.hva.frames.splice(H.frame + 1, 0, { matrices: mats });
    H.frame = H.frame + 1;
    markDirty();
    U.log(D.log, '已插入单位矩阵帧（共 ' + H.hva.frames.length + ' 帧）', 'ok');
  }

  /** 删除当前帧 */
  function deleteFrame() {
    if (!H.hva) return;
    if (H.hva.frames.length <= 1) {
      U.toast('至少需要保留 1 帧', 'warn');
      return;
    }
    H.hva.frames.splice(H.frame, 1);
    H.frame = Math.max(0, Math.min(H.frame, H.hva.frames.length - 1));
    buildMatrixTables();
    markDirty();
    U.log(D.log, '已删除一帧（剩余 ' + H.hva.frames.length + ' 帧）', 'ok');
  }

  // ======================= 矩阵 / 四元数工具 =======================
  /** 3×3 旋转矩阵（行优先，取自 12 矩阵的前 9 个数）→ 四元数 [w,x,y,z] */
  function matToQuat(m) {
    // m: [r00,r01,r02, tx, r10,r11,r12, ty, r20,r21,r22, tz]（3×4 行优先）
    const m00 = m[0], m01 = m[1], m02 = m[2];
    const m10 = m[4], m11 = m[5], m12 = m[6];
    const m20 = m[8], m21 = m[9], m22 = m[10];
    const tr = m00 + m11 + m22;
    let w, x, y, z;
    if (tr > 0) {
      const s = Math.sqrt(tr + 1) * 2;
      w = 0.25 * s;
      x = (m21 - m12) / s;
      y = (m02 - m20) / s;
      z = (m10 - m01) / s;
    } else if (m00 > m11 && m00 > m22) {
      const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
      w = (m21 - m12) / s;
      x = 0.25 * s;
      y = (m01 + m10) / s;
      z = (m02 + m20) / s;
    } else if (m11 > m22) {
      const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
      w = (m02 - m20) / s;
      x = (m01 + m10) / s;
      y = 0.25 * s;
      z = (m12 + m21) / s;
    } else {
      const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
      w = (m10 - m01) / s;
      x = (m02 + m20) / s;
      y = (m12 + m21) / s;
      z = 0.25 * s;
    }
    return [w, x, y, z];
  }

  /** 四元数 → 3×3 旋转矩阵的 9 个数（行优先） */
  function quatToMat3(q) {
    const w = q[0], x = q[1], y = q[2], z = q[3];
    const n = Math.sqrt(w * w + x * x + y * y + z * z) || 1;
    const W = w / n, X = x / n, Y = y / n, Z = z / n;
    return [
      1 - 2 * (Y * Y + Z * Z), 2 * (X * Y - Z * W), 2 * (X * Z + Y * W),
      2 * (X * Y + Z * W), 1 - 2 * (X * X + Z * Z), 2 * (Y * Z - X * W),
      2 * (X * Z - Y * W), 2 * (Y * Z + X * W), 1 - 2 * (X * X + Y * Y),
    ];
  }

  /** 四元数球面插值（slerp） */
  function quatSlerp(a, b, t) {
    let [aw, ax, ay, az] = a;
    let [bw, bx, by, bz] = b;
    let dot = aw * bw + ax * bx + ay * by + az * bz;
    if (dot < 0) {
      bw = -bw; bx = -bx; by = -by; bz = -bz;
      dot = -dot;
    }
    if (dot > 0.9995) {
      // 太接近：线性插值 + 归一化
      return [aw + (bw - aw) * t, ax + (bx - ax) * t, ay + (by - ay) * t, az + (bz - az) * t];
    }
    const theta = Math.acos(Math.max(-1, Math.min(1, dot)));
    const sinTheta = Math.sin(theta);
    const w1 = Math.sin((1 - t) * theta) / sinTheta;
    const w2 = Math.sin(t * theta) / sinTheta;
    return [aw * w1 + bw * w2, ax * w1 + bx * w2, ay * w1 + by * w2, az * w1 + bz * w2];
  }

  /** 两帧矩阵之间插值：旋转用 slerp，平移用线性 */
  function lerpMatrixSlerp(ma, mb, t) {
    const qa = matToQuat(ma);
    const qb = matToQuat(mb);
    const q = quatSlerp(qa, qb, t);
    const r = quatToMat3(q);
    // 平移分量直接线性
    const tx = ma[3] + (mb[3] - ma[3]) * t;
    const ty = ma[7] + (mb[7] - ma[7]) * t;
    const tz = ma[11] + (mb[11] - ma[11]) * t;
    return [
      r[0], r[1], r[2], tx,
      r[3], r[4], r[5], ty,
      r[6], r[7], r[8], tz,
    ];
  }

  /** 绕指定轴旋转一个角度（度），左乘到选中段当前帧的矩阵上 */
  async function rotateSection() {
    if (!H.hva) return;
    const si = H.selectedSection;
    const sname = H.hva.sectionNames[si] || ('#' + si);
    const form = await U.formDialog('旋转段 ' + sname, [
      { key: 'angle', label: '角度（度）', value: '15', placeholder: '正数=按右手定则；可负' },
      { key: 'axis', label: '旋转轴', value: 'z', placeholder: 'x / y / z（世界坐标，模型正面为 +X）' },
    ]);
    if (!form) return;
    const angle = Number(form.angle) || 0;
    const axis = String(form.axis || 'z').toLowerCase();
    const f = H.hva.frames[H.frame];
    if (!f || !f.matrices[si]) return;
    const rad = (angle * Math.PI) / 180;
    const ca = Math.cos(rad);
    const sa = Math.sin(rad);
    let rot;
    if (axis === 'x') {
      rot = [1, 0, 0, 0, ca, -sa, 0, sa, ca];
    } else if (axis === 'y') {
      rot = [ca, 0, sa, 0, 1, 0, -sa, 0, ca];
    } else {
      rot = [ca, -sa, 0, sa, ca, 0, 0, 0, 1];
    }
    const m = f.matrices[si];
    // 左乘：R_new = R_rot × R_old（3×3 部分）
    const old = [
      m[0], m[1], m[2],
      m[4], m[5], m[6],
      m[8], m[9], m[10],
    ];
    const out = new Array(9).fill(0);
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        out[r * 3 + c] = rot[r * 3] * old[c] + rot[r * 3 + 1] * old[3 + c] + rot[r * 3 + 2] * old[6 + c];
      }
    }
    f.matrices[si] = [
      out[0], out[1], out[2], m[3],
      out[3], out[4], out[5], m[7],
      out[6], out[7], out[8], m[11],
    ];
    markDirty();
    U.log(D.log, '已让段 ' + sname + ' 绕 ' + axis.toUpperCase() + ' 轴旋转 ' + angle + '°（第 ' + H.frame + ' 帧）', 'ok');
  }

  /**
   * 帧间补间：在「选中段」的当前帧与下一帧之间插入 N 帧。
   * 旋转部分用四元数 slerp（大角度也精确），平移用线性插值。
   */
  async function tweenFrames() {
    if (!H.hva) return;
    if (H.frame >= H.hva.frames.length - 1) {
      U.toast('需要「下一帧」才能补间：请先切到倒数第二帧之前', 'warn');
      return;
    }
    const si = H.selectedSection;
    const sname = H.hva.sectionNames[si] || ('#' + si);
    const form = await U.formDialog('帧间补间（段 ' + sname + '）', [
      { key: 'count', label: '插入帧数', value: '2', placeholder: '在 当前帧 与 下一帧 之间插入几帧（1~60）' },
    ]);
    if (!form) return;
    const count = Math.max(1, Math.min(60, Number(form.count) || 2));
    const a = H.hva.frames[H.frame];
    const b = H.hva.frames[H.frame + 1];
    if (!a || !b || !a.matrices[si] || !b.matrices[si]) return;
    const srcA = a.matrices[si];
    const srcB = b.matrices[si];
    const newFrames = [];
    for (let k = 1; k <= count; k++) {
      const t = k / (count + 1);
      // 旋转用四元数 slerp，平移用线性（大角度旋转不再"收缩"）
      const mat = lerpMatrixSlerp(srcA, srcB, t).map(function (v) {
        return Math.round(v * 10000) / 10000;
      });
      const mats = a.matrices.map(function (m, s) {
        return s === si ? mat : m.slice();
      });
      newFrames.push({ matrices: mats });
    }
    H.hva.frames.splice.apply(H.hva.frames, [H.frame + 1, 0].concat(newFrames));
    H.frame += count;
    markDirty();
    U.log(
      D.log,
      '已在段 ' + sname + ' 插入 ' + count + ' 个补间帧（现在共 ' + H.hva.frames.length + ' 帧）',
      'ok'
    );
    U.toast('已插入 ' + count + ' 个补间帧', 'ok');
  }

  // ======================= 单段批量操作 =======================
  function updateSelectedSection() {
    if (!H.hva) return;
    const max = H.hva.sectionNames.length - 1;
    let list = H.selectedSections.filter(function (si) {
      return si >= 0 && si <= max;
    });
    if (!list.length) list = [0];
    // 去重并排序
    const seen = {};
    list = list.filter(function (si) {
      if (seen[si]) return false;
      seen[si] = 1;
      return true;
    }).sort(function (a, b) { return a - b; });
    H.selectedSections = list;
    H.selectedSection = list[0];
    if (D.selSection) {
      const names = list.map(function (si) { return H.hva.sectionNames[si] || ('#' + si); });
      D.selSection.textContent = list.length > 1
        ? list.length + ' 段：' + names.join(', ')
        : '#' + list[0] + ' ' + names[0];
    }
  }

  /** 把选中段（可多选）「当前帧」的矩阵复制到所有帧（这些段从此不再运动） */
  function lockSection() {
    if (!H.hva) return;
    const list = H.selectedSections.slice();
    const src = (H.hva.frames[H.frame] || {}).matrices;
    if (!src) return;
    const frozen = {};
    let count = 0;
    list.forEach(function (si) {
      if (src[si]) {
        frozen[si] = src[si].slice();
        count++;
      }
    });
    if (!count) return;
    H.hva.frames.forEach(function (f) {
      list.forEach(function (si) {
        if (frozen[si] && f.matrices && f.matrices[si]) f.matrices[si] = frozen[si].slice();
      });
    });
    markDirty();
    const names = list.map(function (si) { return H.hva.sectionNames[si] || ('#' + si); });
    U.log(
      D.log,
      '已锁定 ' + count + ' 个段（' + names.join(', ') + '）的当前帧矩阵到全部 ' +
        H.hva.frames.length + ' 帧 —— 这些段不再有动画',
      'ok'
    );
  }

  /** 把选中段（可多选）当前帧重置为单位矩阵 */
  function resetSection() {
    if (!H.hva) return;
    const f = H.hva.frames[H.frame];
    if (!f || !f.matrices) return;
    let count = 0;
    H.selectedSections.forEach(function (si) {
      if (f.matrices[si]) {
        f.matrices[si] = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
        count++;
      }
    });
    if (!count) return;
    markDirty();
    U.log(D.log, '已重置 ' + count + ' 个段第 ' + H.frame + ' 帧为单位矩阵', 'ok');
  }

  // ======================= 保存 =======================
  function updateSaveState() {
    if (!D.dirtyLabel) return;
    if (!H.hva) {
      D.dirtyLabel.textContent = '未选择';
      D.dirtyLabel.style.color = 'var(--muted)';
    } else if (H.dirty) {
      D.dirtyLabel.textContent = '未保存';
      D.dirtyLabel.style.color = 'var(--accent2)';
    } else {
      D.dirtyLabel.textContent = '已保存';
      D.dirtyLabel.style.color = 'var(--green)';
    }
  }

  async function saveHva() {
    if (!H.path || !H.hva) return U.toast('请先加载 HVA', 'warn');
    try {
      const res = await api.hvaSave(H.path, H.hva.sectionNames, H.hva.frames);
      H.dirty = false;
      updateSaveState();
      U.log(
        D.log,
        '已保存：' + ((res && res.path) || H.path) + '（' + ((res && res.bytes) || '?') + ' 字节）',
        'ok'
      );
      U.toast('已保存 HVA', 'ok');
    } catch (e) {
      U.toast('保存失败：' + e.message, 'err');
    }
  }

  async function saveAsHva() {
    if (!H.path || !H.hva) return U.toast('请先加载 HVA', 'warn');
    const base = String(H.path).split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
    const form = await U.formDialog('HVA 另存为', [
      { key: 'name', label: '新文件名', value: base + '-copy.hva', placeholder: '保存到 out/ 目录' },
    ]);
    if (!form || !form.name) return;
    let name = String(form.name).trim();
    if (!/\.hva$/i.test(name)) name += '.hva';
    try {
      const res = await api.hvaSaveAs(H.path, 'out/' + name);
      const saved = (res && res.path) || 'out/' + name;
      U.toast('已另存为：' + saved, 'ok');
      await loadFile(saved);
    } catch (e) {
      U.toast('另存为失败：' + e.message, 'err');
    }
  }

  // ======================= 播放 =======================
  function togglePlay() {
    if (H.playing) { stopPlay(); return; }
    if (!H.hva || H.hva.frames.length < 2) {
      U.toast('只有 1 帧动画，无法播放', 'warn');
      return;
    }
    H.playing = true;
    if (D.play) D.play.textContent = '⏸ 暂停';
    H.lastTick = performance.now();
    const step = function (t) {
      if (!H.playing) return;
      if (t - H.lastTick >= 1000 / H.fps) {
        H.lastTick = t;
        setFrame((H.frame + 1) % H.hva.frames.length);
      }
      H.rafId = requestAnimationFrame(step);
    };
    H.rafId = requestAnimationFrame(step);
  }

  function stopPlay() {
    H.playing = false;
    if (H.rafId) cancelAnimationFrame(H.rafId);
    H.rafId = 0;
    if (D.play) D.play.textContent = '▶ 播放';
  }

  // ======================= 曲线 =======================
  function buildCurveSectionSelect() {
    if (!D.curveSection) return;
    U.clear(D.curveSection);
    if (!H.hva) return;
    H.hva.sectionNames.forEach(function (n, i) {
      D.curveSection.appendChild(U.h('option', { value: String(i), text: n + ' (#' + i + ')' }));
    });
    H.curveSection = Math.min(H.curveSection, Math.max(0, H.hva.sectionNames.length - 1));
    D.curveSection.value = String(H.curveSection);
  }

  /** 曲线拖拽改值：在曲线上按下/拖动，直接修改对应帧的矩阵分量 */
  function bindCurveDrag() {
    const cv = D && D.curve;
    if (!cv) return;
    let dragging = false;
    const applyAt = function (ev) {
      if (!H.hva || H.curveOverlay) return;
      const map = H.curveMap;
      if (!map || !map.n) return;
      const rect = cv.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const x = ((ev.clientX - rect.left) * cv.width) / rect.width;
      const y = ((ev.clientY - rect.top) * cv.height) / rect.height;
      if (x < map.pad.l || x > map.pad.l + map.plotW) return;
      if (y < map.pad.t || y > map.pad.t + map.plotH) return;
      const ratio = map.n <= 1 ? 0 : (x - map.pad.l) / map.plotW;
      const fi = Math.max(0, Math.min(map.n - 1, Math.round(ratio * (map.n - 1))));
      const value = map.min + (1 - (y - map.pad.t) / map.plotH) * (map.max - map.min);
      const si = Math.min(H.curveSection, H.hva.sectionNames.length - 1);
      const ci = H.curveComp;
      const frame = H.hva.frames[fi];
      if (!frame || !frame.matrices[si]) return;
      const rounded = Math.round(value * 10000) / 10000;
      if (frame.matrices[si][ci] === rounded) return;
      frame.matrices[si][ci] = rounded;
      H.frame = fi;
      H.dirty = true;
      updateSaveState();
      renderFrame(); // 内部会重绘曲线
    };
    cv.addEventListener('pointerdown', function (ev) {
      if (!H.hva) return;
      if (H.curveOverlay) {
        U.toast('叠加模式下不能拖拽；取消「叠加全部分量」后再拖', 'warn');
        return;
      }
      dragging = true;
      try {
        if (cv.setPointerCapture && ev.pointerId !== undefined) cv.setPointerCapture(ev.pointerId);
      } catch (e) {
        /* 忽略 */
      }
      applyAt(ev);
      ev.preventDefault();
    });
    cv.addEventListener('pointermove', function (ev) {
      if (!dragging) return;
      applyAt(ev);
    });
    const stop = function (ev) {
      if (!dragging) return;
      dragging = false;
      try {
        if (cv.releasePointerCapture && ev.pointerId !== undefined) cv.releasePointerCapture(ev.pointerId);
      } catch (e) {
        /* 忽略 */
      }
    };
    cv.addEventListener('pointerup', stop);
    cv.addEventListener('pointercancel', stop);
  }

  const CURVE_COLORS = [
    '#f85149', '#3fb950', '#58a6ff', '#d29922',
    '#bc8cff', '#39c5cf', '#ff7b72', '#56d364',
    '#79c0ff', '#e3b341', '#d2a8ff', '#76e3ea',
  ];

  function drawCurve() {
    const cv = D && D.curve;
    if (!cv) return;
    const ctx = cv.getContext('2d');
    const W = cv.width;
    const Hh = cv.height;
    ctx.clearRect(0, 0, W, Hh);
    ctx.fillStyle = '#0b0f14';
    ctx.fillRect(0, 0, W, Hh);
    const overlay = !!H.curveOverlay;
    const pad = { l: 48, r: 12, t: overlay ? 40 : 26, b: 26 };
    const plotW = W - pad.l - pad.r;
    const plotH = Hh - pad.t - pad.b;

    if (!H.hva || !H.hva.frames.length) {
      ctx.fillStyle = '#8b949e';
      ctx.font = '12px "Microsoft YaHei", sans-serif';
      ctx.fillText('载入 .hva 后在此显示分量随帧的曲线', pad.l, Hh / 2);
      return;
    }
    const frames = H.hva.frames;
    const si = Math.min(H.curveSection, H.hva.sectionNames.length - 1);
    const comps = overlay ? [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] : [H.curveComp];
    const series = comps.map(function (c) {
      return frames.map(function (f) {
        const m = f.matrices[si] || [];
        const v = m[c];
        return typeof v === 'number' && isFinite(v) ? v : 0;
      });
    });
    const allValues = [];
    series.forEach(function (arr) {
      for (let i = 0; i < arr.length; i++) allValues.push(arr[i]);
    });
    let min = Math.min.apply(null, allValues);
    let max = Math.max.apply(null, allValues);
    if (!isFinite(min) || !isFinite(max)) {
      min = 0;
      max = 1;
    }
    if (max - min < 1e-6) {
      max = min + 1;
      min = min - 1;
    }
    const padY = (max - min) * 0.12;
    min -= padY;
    max += padY;
    const n = frames.length;

    const xOf = function (i) {
      return pad.l + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW);
    };
    const yOf = function (v) {
      return pad.t + plotH - ((v - min) / (max - min)) * plotH;
    };

    // 网格
    ctx.strokeStyle = '#1f2630';
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const y = pad.t + (plotH / 4) * i;
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(pad.l + plotW, y);
      ctx.stroke();
    }
    const vGrid = Math.min(8, Math.max(1, n - 1));
    for (let i = 0; i <= vGrid; i++) {
      const x = pad.l + (plotW / vGrid) * i;
      ctx.beginPath();
      ctx.moveTo(x, pad.t);
      ctx.lineTo(x, pad.t + plotH);
      ctx.stroke();
    }
    // 轴标签
    ctx.fillStyle = '#8b949e';
    ctx.font = '10px Consolas, monospace';
    for (let i = 0; i <= 4; i++) {
      const v = max - ((max - min) / 4) * i;
      const y = pad.t + (plotH / 4) * i;
      ctx.fillText(v.toFixed(3), 4, y + 3);
    }
    ctx.fillText('帧', pad.l + plotW - 10, Hh - 8);

    // 标题
    ctx.fillStyle = '#58a6ff';
    ctx.font = '11px "Microsoft YaHei", sans-serif';
    const sname = H.hva.sectionNames[si] || ('#' + si);
    ctx.fillText(
      overlay
        ? sname + ' · 全部 12 个分量对比（' + n + ' 帧）'
        : sname + ' · ' + Codec.HVA_COMPONENT_NAMES[H.curveComp] + '（' + n + ' 帧）',
      pad.l,
      12
    );

    // 叠加模式的图例
    if (overlay) {
      ctx.font = '9px Consolas, monospace';
      for (let k = 0; k < 12; k++) {
        const col = k % 6;
        const row = Math.floor(k / 6);
        const lx = pad.l + col * 100;
        const ly = 18 + row * 11;
        ctx.fillStyle = CURVE_COLORS[k];
        ctx.fillRect(lx, ly, 8, 8);
        ctx.fillStyle = '#8b949e';
        ctx.fillText(Codec.HVA_COMPONENT_NAMES[k].split(' ')[0], lx + 11, ly + 8);
      }
    }

    // 折线
    series.forEach(function (values, k) {
      ctx.strokeStyle = overlay ? CURVE_COLORS[k % CURVE_COLORS.length] : '#d29922';
      ctx.lineWidth = overlay ? 1.2 : 1.6;
      ctx.globalAlpha = overlay ? 0.85 : 1;
      ctx.beginPath();
      for (let i = 0; i < values.length; i++) {
        const x = xOf(i);
        const y = yOf(values[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
      if (!overlay && n <= 120) {
        ctx.fillStyle = '#58a6ff';
        for (let i = 0; i < values.length; i++) {
          ctx.beginPath();
          ctx.arc(xOf(i), yOf(values[i]), 2, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    });

    // 当前帧游标
    const cx = xOf(H.frame);
    ctx.strokeStyle = 'rgba(248, 81, 73, .8)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx, pad.t);
    ctx.lineTo(cx, pad.t + plotH);
    ctx.stroke();
    ctx.fillStyle = '#f85149';
    ctx.beginPath();
    ctx.arc(cx, yOf(series[0][H.frame] || 0), 3.5, 0, Math.PI * 2);
    ctx.fill();

    // 保存映射，供拖拽改值使用
    H.curveMap = { pad: pad, plotW: plotW, plotH: plotH, min: min, max: max, n: n };
  }

  function setStatus(msg, isErr) {
    if (!D || !D.log) return;
    U.log(D.log, msg, isErr ? 'err' : '');
  }

  RA2.modules = RA2.modules || {};
  RA2.modules.hva = {
    init: init,
    loadFile: loadFile,
    state: H,
  };
})(window.RA2 = window.RA2 || {});