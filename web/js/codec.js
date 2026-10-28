/* =========================================================================
   codec.js — 前端本地解码器
   把 src/formats/{shp,vxl,hva,pal}.ts 的解析逻辑移植到浏览器，
   用于：一次请求拿全帧数据、即时缩放/编辑预览、VXL 切片视图。
   解码结果与后端实现保持一致（后端仍是权威，UI 仅做本地快速渲染）。
   ========================================================================= */
(function (RA2) {
  'use strict';

  const Codec = {};

  // ---------------- 基础读写 ----------------
  const rdU16 = (b, o) => b[o] | (b[o + 1] << 8);
  const rdU32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  const rdI32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) | 0;
  const rdF32 = (b, o) => new DataView(b.buffer, b.byteOffset + o, 4).getFloat32(0, true);
  const wrU16 = (b, o, v) => { b[o] = v & 0xff; b[o + 1] = (v >> 8) & 0xff; };
  const rdName16 = (b, o) => {
    let s = '';
    for (let i = 0; i < 16; i++) {
      const c = b[o + i];
      if (c === 0) break;
      s += String.fromCharCode(c);
    }
    return s;
  };

  // ======================= PAL 调色板 =======================
  /** 解码 768 字节 Westwood PAL → { raw, rgb6: [[r,g,b]×256] }，分量为 6bit */
  Codec.decodePal = function (buf) {
    if (buf.length < 768) throw new Error('PAL 文件太短：' + buf.length + ' 字节（应为 768）');
    const raw = buf.slice(0, 768);
    const rgb6 = new Array(256);
    for (let i = 0; i < 256; i++) {
      rgb6[i] = [raw[i * 3] & 0x3f, raw[i * 3 + 1] & 0x3f, raw[i * 3 + 2] & 0x3f];
    }
    return { raw: raw, rgb6: rgb6 };
  };

  /** 编码为 768 字节（6bit 分量） */
  Codec.encodePal = function (rgb6) {
    const out = new Uint8Array(768);
    for (let i = 0; i < 256; i++) {
      const c = rgb6[i] || [0, 0, 0];
      out[i * 3] = c[0] & 0x3f;
      out[i * 3 + 1] = c[1] & 0x3f;
      out[i * 3 + 2] = c[2] & 0x3f;
    }
    return out;
  };

  /** 6bit → RGB 查找表（256×4），索引 0 透明 —— 与后端 paletteToRgba 一致 */
  Codec.paletteToRgba = function (rgb6) {
    const out = new Uint8Array(256 * 4);
    for (let i = 0; i < 256; i++) {
      const c = rgb6[i] || [0, 0, 0];
      out[i * 4] = (c[0] & 0x3f) << 2;
      out[i * 4 + 1] = (c[1] & 0x3f) << 2;
      out[i * 4 + 2] = (c[2] & 0x3f) << 2;
      out[i * 4 + 3] = i === 0 ? 0 : 255;
    }
    return out;
  };

  /** 单色 CSS 颜色（用于色块显示；6bit → 8bit） */
  Codec.rgb6ToCss = function (c) {
    const r = (c[0] & 0x3f) << 2;
    const g = (c[1] & 0x3f) << 2;
    const b = (c[2] & 0x3f) << 2;
    return 'rgb(' + r + ',' + g + ',' + b + ')';
  };
  Codec.rgb6ToHex = function (c) {
    const to2 = (v) => ((v & 0x3f) << 2).toString(16).padStart(2, '0');
    return '#' + to2(c[0]) + to2(c[1]) + to2(c[2]);
  };

  // ======================= SHP =======================
  const SHP_HEADER_SIZE = 8;
  const SHP_FRAME_HEADER_SIZE = 24;

  /**
   * 解码一帧像素数据（返回 { pixels, consumed }）
   * compression: 0/1=原始，2=行头+原始，3=行头+RLE-Zero
   */
  function decodeFrameData(data, start, width, height, compression) {
    const out = new Uint8Array(width * height);
    if (compression === 0 || compression === 1) {
      const n = Math.min(width * height, data.length - start);
      if (n > 0) out.set(data.subarray(start, start + n), 0);
      return { pixels: out, consumed: width * height };
    }
    let sp = start;
    let last = start;
    for (let y = 0; y < height; y++) {
      if (sp + 2 > data.length) break;
      const lineLen = rdU16(data, sp);
      sp += 2;
      let count = lineLen - 2;
      if (count < 0) count = 0;
      let x = 0;
      const lineEnd = Math.min(sp + count, data.length);
      while (sp < lineEnd && x < width) {
        const v = data[sp++];
        if (v !== 0) {
          out[y * width + x] = v;
          x++;
        } else {
          if (sp >= lineEnd) break;
          let run = data[sp++];
          if (x + run > width) run = width - x;
          x += run; // 零像素保持 0
        }
      }
      last = lineEnd;
      sp = lineEnd;
    }
    return { pixels: out, consumed: last - start };
  }

  /**
   * 解码整个 SHP → { flag, width, height, frames: [{ x,y,w,h,compression,transparent,pixels }] }
   * 帧数据偏移异常时顺序扫描兜底（部分老工具写 0 或相对偏移）。
   */
  Codec.decodeShp = function (buf) {
    if (buf.length < SHP_HEADER_SIZE) throw new Error('SHP 文件太小：' + buf.length + ' 字节');
    const flag = rdU16(buf, 0);
    const width = rdU16(buf, 2);
    const height = rdU16(buf, 4);
    const frameCount = rdU16(buf, 6);
    if (frameCount === 0) throw new Error('SHP 帧数为 0');
    const headersEnd = SHP_HEADER_SIZE + frameCount * SHP_FRAME_HEADER_SIZE;
    if (headersEnd > buf.length) throw new Error('SHP 帧头超出文件：' + headersEnd + ' > ' + buf.length);

    const frames = [];
    let cursor = headersEnd;
    for (let i = 0; i < frameCount; i++) {
      const o = SHP_HEADER_SIZE + i * SHP_FRAME_HEADER_SIZE;
      const f = {
        x: rdU16(buf, o),
        y: rdU16(buf, o + 2),
        w: rdU16(buf, o + 4),
        h: rdU16(buf, o + 6),
        compression: buf[o + 8],
        transparent: rdU32(buf, o + 12),
        offset: rdU32(buf, o + 20),
      };
      // 空帧：w=0 或 h=0（末尾占位 / 拼接断点）。
      // 这类帧的头里没有尺寸也没有有效 offset，不能当普通帧解码 —— 否则会去读
      // 帧表/越界数据，画出来是"垃圾剪影"（SHP Builder 的 289 帧就是这样来的）。
      if (!f.w || !f.h) {
        f.empty = true;
        f.pixels = new Uint8Array(0);
        frames.push(f);
        continue;
      }
      let start = f.offset;
      if (start < headersEnd || start >= buf.length) start = cursor;
      if (start >= buf.length) start = headersEnd;
      const res = decodeFrameData(buf, start, f.w, f.h, f.compression);
      f.pixels = res.pixels;
      frames.push(f);
      cursor = Math.min(buf.length, start + Math.max(1, res.consumed));
    }
    return { flag: flag, width: width, height: height, frames: frames };
  };

  /**
   * RA2 的 8 种玩家颜色（rules.ini [Colors] 段的基础色）。
   * 每个颜色会展开成 16 个色阶，填进调色板索引 16..31（VPL header 的 16/31 也是这个区间）。
   */
  Codec.HOUSE_COLORS = [
    { key: 'none',    label: '原始（不替换）',  rgb: null },
    // ---- RA2 标准 8 色（rules.ini [Colors] 段）----
    { key: 'gold',    label: '金色 Gold',      rgb: [255, 215, 0] },
    { key: 'red',     label: '红色 Red',       rgb: [255, 30, 30] },
    { key: 'blue',    label: '蓝色 Blue',      rgb: [40, 90, 255] },
    { key: 'green',   label: '绿色 Green',     rgb: [40, 200, 60] },
    { key: 'orange',  label: '橙色 Orange',    rgb: [255, 140, 0] },
    { key: 'purple',  label: '紫色 Purple',    rgb: [160, 60, 220] },
    { key: 'pink',    label: '粉色 Pink',      rgb: [255, 120, 190] },
    { key: 'teal',    label: '青色 Teal',      rgb: [0, 200, 200] },
    // ---- 常见 MOD / 扩展色 ----
    { key: 'white',   label: '白色 White',     rgb: [245, 245, 245] },
    { key: 'gray',    label: '灰色 Gray',      rgb: [150, 150, 150] },
    { key: 'black',   label: '近黑 Black',     rgb: [45, 45, 45] },
    { key: 'brown',   label: '棕色 Brown',     rgb: [140, 90, 40] },
    { key: 'lime',    label: '柠檬绿 Lime',    rgb: [150, 255, 60] },
    { key: 'cyan',    label: '青 Cyan',        rgb: [0, 255, 255] },
    { key: 'magenta', label: '洋红 Magenta',   rgb: [255, 0, 255] },
    { key: 'darkred', label: '深红 DarkRed',   rgb: [140, 0, 0] },
    { key: 'darkblue',label: '深蓝 DarkBlue',  rgb: [0, 0, 150] },
    { key: 'olive',   label: '橄榄 Olive',     rgb: [120, 120, 0] },
    { key: 'navy',    label: '海军蓝 Navy',    rgb: [0, 45, 95] },
    { key: 'maroon',  label: '栗色 Maroon',    rgb: [110, 30, 30] },
    { key: 'custom',  label: '自定义 RGB…',    rgb: null },
  ];

  /** 把基础色展开成 16 个色阶（暗 → 亮），对应索引 16..31 */
  Codec.houseRamp = function (rgb) {
    const out = [];
    for (let i = 0; i < 16; i++) {
      // 亮度从 0.30 线性升到 1.0；同时往白里稍微提一点，避免彩色太脏
      const t = i / 15;
      const l = 0.30 + t * 0.70;
      const w = Math.max(0, (t - 0.75) / 0.25) * 0.15;   // 最后几档往白偏
      out.push([
        Math.round(rgb[0] * l + 255 * w * (1 - l)),
        Math.round(rgb[1] * l + 255 * w * (1 - l)),
        Math.round(rgb[2] * l + 255 * w * (1 - l)),
      ]);
    }
    return out;
  };

  /**
   * 生成"替换了所属色"的 LUT。
   * @param baseLut  原始调色板 LUT（1024 字节）
   * @param colorKey 见 HOUSE_COLORS 的 key；'none' 或无效值返回 baseLut 副本
   */
  Codec.houseLut = function (baseLut, colorKey, customRgb) {
    const lut = new Uint8Array(baseLut);
    if (!colorKey || colorKey === 'none') return lut;
    let rgb = null;
    if (colorKey === 'custom') {
      rgb = (customRgb && customRgb.length === 3) ? customRgb : null;
    } else {
      const def = Codec.HOUSE_COLORS.find(function (cc) { return cc.key === colorKey; });
      rgb = def && def.rgb ? def.rgb : null;
    }
    if (!rgb) return lut;
    const ramp = Codec.houseRamp(rgb);
    for (let i = 0; i < 16; i++) {
      const idx = 16 + i;
      const q = idx * 4;
      lut[q] = ramp[i][0];
      lut[q + 1] = ramp[i][1];
      lut[q + 2] = ramp[i][2];
      // alpha 由调用方按索引判断，这里不动
    }
    return lut;
  };

  /** 影子调色板：把任意 PAL 压成"灰度剪影"（对应 SHP Builder 的影子渲染） */
  Codec.shadowLut = function () {
    const lut = new Uint8Array(1024);
    for (let i = 0; i < 256; i++) {
      // 索引 1..63 映射到 0..100 的灰阶，索引 0 保持透明
      const v = i === 0 ? 0 : Math.round(20 + (i / 255) * 80);
      const q = i * 4;
      lut[q] = v;
      lut[q + 1] = v;
      lut[q + 2] = v;
      lut[q + 3] = 255;
    }
    return lut;
  };

  /** 单帧 → ImageData（透明像素 alpha=0） */
  Codec.frameToImageData = function (frame, lut) {
    let w = frame.w | 0;
    let h = frame.h | 0;
    // 有些 SHP（例如"多段拼接"或末尾占位帧）会出现 w=0/h=0 的空帧。
    // new ImageData(buf, 0, 0) 在浏览器里会直接抛错，这里退化成 1x1 全透明。
    if (w <= 0 || h <= 0) {
      return new ImageData(new Uint8ClampedArray([0, 0, 0, 0]), 1, 1);
    }
    const rgba = new Uint8ClampedArray(w * h * 4);
    const px = frame.pixels;
    for (let i = 0, n = w * h; i < n; i++) {
      const idx = px[i];
      const p = idx * 4;
      const q = i * 4;
      rgba[q] = lut[p];
      rgba[q + 1] = lut[p + 1];
      rgba[q + 2] = lut[p + 2];
      rgba[q + 3] = idx === 0 ? 0 : 255;
    }
    return new ImageData(rgba, w, h);
  };

  /** 把帧画到 canvas（自动套棋盘背景由 CSS 负责） */
  Codec.drawFrame = function (canvas, frame, lut, scale) {
    if (frame && (frame.empty || !frame.w || !frame.h)) {
      // 空帧：画个占位，别让 canvas 尺寸变 0 或 ImageData 报错
      const s0 = Math.max(1, scale || 1);
      canvas.width = Math.max(1, 32 * s0);
      canvas.height = Math.max(1, 32 * s0);
      const c0 = canvas.getContext('2d');
      c0.fillStyle = '#2a2a2a';
      c0.fillRect(0, 0, canvas.width, canvas.height);
      c0.strokeStyle = '#555';
      c0.beginPath();
      c0.moveTo(0, 0); c0.lineTo(canvas.width, canvas.height);
      c0.moveTo(canvas.width, 0); c0.lineTo(0, canvas.height);
      c0.stroke();
      return;
    }
    const s = Math.max(1, scale || 1);
    canvas.width = Math.max(1, frame.w * s);
    canvas.height = Math.max(1, frame.h * s);
    const tmp = document.createElement('canvas');
    tmp.width = Math.max(1, frame.w);
    tmp.height = Math.max(1, frame.h);
    const tctx = tmp.getContext('2d');
    tctx.putImageData(Codec.frameToImageData(frame, lut), 0, 0);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(tmp, 0, 0, canvas.width, canvas.height);
  };

  // ======================= VXL =======================
  const VXL_MAGIC = 'Voxel Animation';
  const VXL_HEADER_SIZE = 802;
  const VXL_SECTION_HEADER_SIZE = 28;
  const VXL_TAILER_SIZE = 104;
  const VXL_TAILER_COMPACT_SIZE = 92;

  function decodeSpans(body, xSize, ySize, zSize, spanStartOfs, spanEndOfs, spanDataOfs) {
    const grid = {
      xSize: xSize, ySize: ySize, zSize: zSize,
      colours: new Uint8Array(xSize * ySize * zSize),
      normals: new Uint8Array(xSize * ySize * zSize),
      used: new Uint8Array(xSize * ySize * zSize),
    };
    const spanCount = xSize * ySize;
    if (spanStartOfs < 0 || spanEndOfs < 0 || spanDataOfs < 0) return grid;
    if (spanStartOfs + spanCount * 4 > body.length) return grid;
    if (spanEndOfs + spanCount * 4 > body.length) return grid;
    const dv = new DataView(body.buffer, body.byteOffset, body.byteLength);
    for (let y = 0; y < ySize; y++) {
      for (let x = 0; x < xSize; x++) {
        const idx = y * xSize + x;
        const sStart = dv.getInt32(spanStartOfs + idx * 4, true);
        const sEnd = dv.getInt32(spanEndOfs + idx * 4, true);
        if (sStart === -1 || sEnd === -1) continue;
        const startOfs = spanDataOfs + sStart;
        const endOfs = spanDataOfs + sEnd; // inclusive
        if (startOfs >= body.length || endOfs < startOfs) continue;
        let z = 0;
        let ofs = startOfs;
        while (z < zSize && ofs <= endOfs && ofs < body.length) {
          const skip = body[ofs++];
          z += skip;
          if (z >= zSize) break;
          if (ofs > endOfs || ofs >= body.length) break;
          const numVoxels = body[ofs++];
          if (numVoxels === 0) break;
          if (z + numVoxels > zSize) break;
          for (let v = 0; v < numVoxels; v++) {
            if (ofs + 1 > endOfs || ofs + 1 >= body.length) break;
            const colour = body[ofs++];
            const normal = body[ofs++];
            const o = (z * ySize + y) * xSize + x;
            grid.colours[o] = colour;
            grid.normals[o] = normal;
            grid.used[o] = 1;
            z++;
          }
          if (ofs > endOfs || ofs >= body.length) break;
          const check = body[ofs++];
          if (check !== numVoxels) break;
        }
      }
    }
    return grid;
  }

  /** 解码 VXL → { sections:[{name,xSize,ySize,zSize,grid,transform,bounds}], variant } */
  Codec.decodeVxl = function (buf) {
    if (buf.length < VXL_HEADER_SIZE) throw new Error('VXL 文件太小：' + buf.length + ' 字节');
    const magic = rdName16(buf, 0);
    if (magic !== VXL_MAGIC) throw new Error('VXL 魔数不符："' + magic + '"');
    const numSections = rdU32(buf, 20);
    const bodySize = rdU32(buf, 28);
    const startPaletteRemap = buf[32];
    const endPaletteRemap = buf[33];
    if (numSections === 0 || numSections > 65535) throw new Error('VXL section 数异常：' + numSections);

    const bodyOfs = VXL_HEADER_SIZE + numSections * VXL_SECTION_HEADER_SIZE;
    const tailOfs = bodyOfs + bodySize;
    if (tailOfs > buf.length) throw new Error('VXL tailer 越界：' + tailOfs + ' > ' + buf.length);
    const remain = buf.length - tailOfs;
    let tailerSize;
    let variant;
    if (remain === numSections * VXL_TAILER_COMPACT_SIZE) {
      tailerSize = VXL_TAILER_COMPACT_SIZE;
      variant = 'compact';
    } else if (remain === numSections * VXL_TAILER_SIZE) {
      tailerSize = VXL_TAILER_SIZE;
      variant = 'standard';
    } else {
      tailerSize = Math.max(0, Math.floor(remain / numSections));
      if (tailerSize < VXL_TAILER_COMPACT_SIZE) {
        throw new Error('VXL tailer 尺寸异常：remain=' + remain + ' sections=' + numSections);
      }
      variant = tailerSize === VXL_TAILER_COMPACT_SIZE ? 'compact' : 'standard';
    }

    const body = buf.subarray(bodyOfs, tailOfs);
    const sections = [];
    for (let i = 0; i < numSections; i++) {
      const hOff = VXL_HEADER_SIZE + i * VXL_SECTION_HEADER_SIZE;
      const name = rdName16(buf, hOff);
      const tOff = tailOfs + i * tailerSize;
      const t = {
        spanStartOfs: rdI32(buf, tOff),
        spanEndOfs: rdI32(buf, tOff + 4),
        spanDataOfs: rdI32(buf, tOff + 8),
        det: rdF32(buf, tOff + 12),
        transform: [],
        minBounds: [0, 0, 0],
        maxBounds: [0, 0, 0],
        xSize: 0, ySize: 0, zSize: 0,
      };
      for (let k = 0; k < 12; k++) t.transform.push(rdF32(buf, tOff + 16 + k * 4));
      for (let k = 0; k < 3; k++) t.minBounds[k] = rdF32(buf, tOff + 64 + k * 4);
      for (let k = 0; k < 3; k++) t.maxBounds[k] = rdF32(buf, tOff + 76 + k * 4);
      if (variant === 'compact') {
        t.xSize = buf[tOff + 88];
        t.ySize = buf[tOff + 89];
        t.zSize = buf[tOff + 90];
      } else {
        t.xSize = rdI32(buf, tOff + 88);
        t.ySize = rdI32(buf, tOff + 92);
        t.zSize = rdI32(buf, tOff + 96);
      }
      const grid = decodeSpans(body, t.xSize, t.ySize, t.zSize, t.spanStartOfs, t.spanEndOfs, t.spanDataOfs);
      let voxels = 0;
      for (let k = 0; k < grid.used.length; k++) if (grid.used[k]) voxels++;
      sections.push({
        name: name, xSize: t.xSize, ySize: t.ySize, zSize: t.zSize,
        transform: t.transform, minBounds: t.minBounds, maxBounds: t.maxBounds,
        grid: grid, voxels: voxels,
      });
    }
    return {
      sections: sections,
      startPaletteRemap: startPaletteRemap,
      endPaletteRemap: endPaletteRemap,
      tailerVariant: variant,
      byteLength: buf.length,
    };
  };

  // ======================= HVA =======================
  Codec.decodeHva = function (buf) {
    if (buf.length < 24) throw new Error('HVA 文件太小：' + buf.length + ' 字节');
    const frameCount = rdU32(buf, 16);
    const sectionCount = rdU32(buf, 20);
    if (frameCount === 0) throw new Error('HVA 帧数为 0');
    if (sectionCount === 0 || sectionCount > 4096) throw new Error('HVA section 数异常：' + sectionCount);
    const namesOfs = 24;
    const namesEnd = namesOfs + sectionCount * 16;
    if (namesEnd > buf.length) throw new Error('HVA section 名称越界');
    const sectionNames = [];
    for (let i = 0; i < sectionCount; i++) sectionNames.push(rdName16(buf, namesOfs + i * 16));
    const frameSize = sectionCount * 12 * 4;
    const framesEnd = namesEnd + frameCount * frameSize;
    if (framesEnd > buf.length) throw new Error('HVA 帧数据越界');
    const frames = [];
    for (let f = 0; f < frameCount; f++) {
      const matrices = [];
      for (let s = 0; s < sectionCount; s++) {
        const o = namesEnd + f * frameSize + s * 48;
        const m = new Array(12);
        for (let k = 0; k < 12; k++) m[k] = rdF32(buf, o + k * 4);
        matrices.push(m);
      }
      frames.push({ matrices: matrices });
    }
    return { sectionNames: sectionNames, frames: frames };
  };

  Codec.HVA_COMPONENT_NAMES = [
    'm0 旋转', 'm1 旋转', 'm2 旋转', 'm3 平移X',
    'm4 旋转', 'm5 旋转', 'm6 旋转', 'm7 平移Y',
    'm8 旋转', 'm9 旋转', 'm10 旋转', 'm11 平移Z',
  ];

  RA2.Codec = Codec;
})(window.RA2 = window.RA2 || {});
