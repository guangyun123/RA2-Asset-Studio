/**
 * RA2 / YR 的 TMP 地形图块格式（.tem / .sno / .urb / .ubn / .lun 等）。
 *
 * 本文件同时实现解析与编码。格式结论来自对 out/clear01.sno（isosnow.mix 中的
 * 雪地 clear01 图块）的逐字节分析与渲染验证，另参考了：
 *   - reference/shpbuilder-src/Tmp_File.pas（OS SHP Builder 的 TMP 结构定义）
 *   - ModEnc² 的 TMP 词条（TileHeader 字段语义）
 *
 * 文件整体布局（1 个图块 = 1 个 cell）：
 *
 *   偏移 0   ：FileHeader，4 × u32（小端）
 *              blockWidth / blockHeight / imageWidth / imageHeight
 *   偏移 16  ：偏移表，blockWidth*blockHeight 个 u32，每项是该图块头部的绝对文件偏移
 *   各图块   ：52 字节 TileHeader（结构见 TmpTileHeader）
 *              紧跟图像数据（菱形裁剪的调色板索引）
 *              再跟 Z 数据（与图像同形状的深度/高度字节）
 *              可选：额外图像数据、额外 Z 数据
 *
 * 菱形裁剪（已验证，60×30）：
 *   图块是 60×30 的等距菱形，但文件里只存菱形内部的像素，
 *   按行排列，行宽为 4、8、12、…、60、56、…、4（共 29 行），合计 900 像素。
 *   Z 数据与图像数据形状完全相同，也是 900 字节。
 *   因此 60×30 图块的「像素数」= 60×30/2 = 900。
 */

/** 单个图块的头部字段（52 字节，全部小端）。 */
export interface TmpTileHeader {
  /** 图块在 TMP 内的列偏移 */
  tileX: number;
  /** 图块在 TMP 内的行偏移 */
  tileY: number;
  /** 额外图像数据偏移（相对图块头起点）；无额外数据时无意义 */
  extraDataOffset: number;
  /** Z 数据偏移（相对图块头起点） */
  zDataOffset: number;
  /** 额外 Z 数据偏移（相对图块头起点） */
  extraZDataOffset: number;
  /** 额外图像的 X 偏移 */
  extraX: number;
  /** 额外图像的 Y 偏移 */
  extraY: number;
  /** 额外图像宽度 */
  extraWidth: number;
  /** 额外图像高度 */
  extraHeight: number;
  /** Bitfield 的 bit0：是否带额外图像数据 */
  hasExtraData: boolean;
  /** Bitfield 的 bit1：是否带 Z 数据 */
  hasZData: boolean;
  /** Bitfield 的 bit2：是否带损坏数据（桥梁等用，防止随机变体） */
  hasDamagedData: boolean;
  /** 图块高度等级（地形高度，0 表示最低） */
  height: number;
  /** 地表类型（LandType）：13/Clear、9/Water、15/Cliff 等 */
  landType: number;
  /** 斜坡类型（0 表示平面） */
  slopeType: number;
  /** 小地图左上角雷达色 RGB（0..255） */
  radarTopLeft: [number, number, number];
  /** 小地图右下角雷达色 RGB（0..255） */
  radarBottomRight: [number, number, number];
}

/** 一个图块的解析结果。 */
export interface TmpTile {
  header: TmpTileHeader;
  /** 图像数据在文件中的绝对起始偏移 */
  imageOffset: number;
  /** 图像数据字节数（= 菱形像素数） */
  imageLength: number;
  /** Z 数据绝对起始偏移；-1 表示没有 Z 数据 */
  zOffset: number;
  /** Z 数据字节数；0 表示没有 */
  zLength: number;
  /** 菱形内部的调色板索引，按行排列，长度 = tilePixelCount() */
  pixels: Uint8Array;
  /** Z 数据（与 pixels 同长），没有则为 null */
  zData: Uint8Array | null;
  /** 额外图像数据（本格式未在样本中出现），没有则为 null */
  extraPixels: Uint8Array | null;
  /** 额外 Z 数据，没有则为 null */
  extraZData: Uint8Array | null;
}

/** 整个 TMP 文件的解析结果。 */
export interface TmpFile {
  /** 图块列数（blockWidth） */
  blockWidth: number;
  /** 图块行数（blockHeight） */
  blockHeight: number;
  /** 单个图块宽（像素），RA2 为 60 */
  imageWidth: number;
  /** 单个图块高（像素），RA2 为 30 */
  imageHeight: number;
  /** 按行优先排列的图块 */
  tiles: TmpTile[];
}

/** TileHeader 固定长度。 */
export const TMP_TILE_HEADER_SIZE = 52;
/** FileHeader 固定长度。 */
export const TMP_FILE_HEADER_SIZE = 16;

/**
 * 计算 60×30（以及任意满足 height = width/2 的）等距菱形的逐行像素数。
 *
 * 行宽从 4 开始，每行 +4，到达 width 后改为每行 -4：
 *   60×30 → [4, 8, 12, ..., 60, 56, ..., 4]，29 行，合计 900。
 *   48×24 → [4, 8, ..., 48, 44, ..., 4]，23 行，合计 576。
 *
 * 这个序列是从 clear01.sno 的 Z 数据「每行同值」的游程直接量出来的，
 * 与图像数据正好各占 900 字节，两者完全吻合。
 */
export function diamondRowWidths(width: number, height: number): number[] {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`图块尺寸非法: ${width}×${height}`);
  }
  if (width % 4 !== 0) throw new Error(`图块宽度必须是 4 的倍数: ${width}`);
  if (height !== width / 2) {
    throw new Error(
      `图块必须满足 height = width/2（RA2 为 60×30）: 收到 ${width}×${height}`
    );
  }
  const halfRows = width / 4; // 60×30 时为 15
  const rowCount = height - 1; // 60×30 时为 29
  const rows: number[] = [];
  for (let i = 0; i < rowCount; i++) {
    rows.push(i < halfRows ? 4 * (i + 1) : 4 * (rowCount - i));
  }
  return rows;
}

/** 单个图块的菱形像素总数（60×30 → 900，即 width*height/2）。 */
export function tilePixelCount(width: number, height: number): number {
  return diamondRowWidths(width, height).reduce((sum, w) => sum + w, 0);
}

/** 把菱形像素展开成 width×height 的 RGBA 图像（菱形外 alpha=0）。 */
export function decodeTileRgba(
  pixels: Uint8Array,
  width: number,
  height: number,
  paletteRgba: Uint8Array
): Uint8Array {
  if (paletteRgba.length < 1024) throw new Error('调色板 RGBA 查找表长度不足 1024');
  const rows = diamondRowWidths(width, height);
  const expected = rows.reduce((sum, w) => sum + w, 0);
  if (pixels.length < expected) {
    throw new Error(`像素数据不足: 需要 ${expected} 字节，实际 ${pixels.length}`);
  }
  const rgba = new Uint8Array(width * height * 4);
  let p = 0;
  for (let y = 0; y < rows.length; y++) {
    const w = rows[y];
    const x0 = (width - w) / 2;
    for (let k = 0; k < w; k++) {
      const idx = pixels[p++];
      const o = (y * width + x0 + k) * 4;
      rgba[o] = paletteRgba[idx * 4];
      rgba[o + 1] = paletteRgba[idx * 4 + 1];
      rgba[o + 2] = paletteRgba[idx * 4 + 2];
      // 索引 0 视为透明（菱形之外本来就是未填充区域）；其余不透明
      rgba[o + 3] = idx === 0 ? 0 : 255;
    }
  }
  return rgba;
}

/**
 * 从 width×height 的「8 位调色板索引图」提取菱形像素。
 *
 * indices 长度为 width*height，每像素一个调色板索引（不做 RGBA 量化，
 * 量化请调用方先完成，例如用 paletteToRgba + 最近色匹配）。
 * 这是 decodeTileRgba 的逆操作。
 */
export function encodeTileRgba(
  indices: Uint8Array,
  width: number,
  height: number
): Uint8Array {
  if (indices.length < width * height) {
    throw new Error(`索引图数据不足: 需要 ${width * height} 字节，实际 ${indices.length}`);
  }
  const rows = diamondRowWidths(width, height);
  const out = new Uint8Array(rows.reduce((sum, w) => sum + w, 0));
  let p = 0;
  for (let y = 0; y < rows.length; y++) {
    const w = rows[y];
    const x0 = (width - w) / 2;
    for (let k = 0; k < w; k++) {
      out[p++] = indices[y * width + x0 + k];
    }
  }
  return out;
}

function readTileHeader(view: DataView, base: number): TmpTileHeader {
  const bitfield = view.getUint8(base + 36);
  return {
    tileX: view.getInt32(base, true),
    tileY: view.getInt32(base + 4, true),
    extraDataOffset: view.getUint32(base + 8, true),
    zDataOffset: view.getUint32(base + 12, true),
    extraZDataOffset: view.getUint32(base + 16, true),
    extraX: view.getInt32(base + 20, true),
    extraY: view.getInt32(base + 24, true),
    extraWidth: view.getUint32(base + 28, true),
    extraHeight: view.getUint32(base + 32, true),
    hasExtraData: (bitfield & 0x01) !== 0,
    hasZData: (bitfield & 0x02) !== 0,
    hasDamagedData: (bitfield & 0x04) !== 0,
    height: view.getUint8(base + 40),
    landType: view.getUint8(base + 41),
    slopeType: view.getUint8(base + 42),
    radarTopLeft: [
      view.getUint8(base + 43),
      view.getUint8(base + 44),
      view.getUint8(base + 45),
    ],
    radarBottomRight: [
      view.getUint8(base + 46),
      view.getUint8(base + 47),
      view.getUint8(base + 48),
    ],
  };
}

function writeTileHeader(view: DataView, base: number, header: TmpTileHeader): void {
  view.setInt32(base, header.tileX, true);
  view.setInt32(base + 4, header.tileY, true);
  view.setUint32(base + 8, header.extraDataOffset, true);
  view.setUint32(base + 12, header.zDataOffset, true);
  view.setUint32(base + 16, header.extraZDataOffset, true);
  view.setInt32(base + 20, header.extraX, true);
  view.setInt32(base + 24, header.extraY, true);
  view.setUint32(base + 28, header.extraWidth, true);
  view.setUint32(base + 32, header.extraHeight, true);
  const bitfield =
    (header.hasExtraData ? 0x01 : 0) |
    (header.hasZData ? 0x02 : 0) |
    (header.hasDamagedData ? 0x04 : 0);
  view.setUint8(base + 36, bitfield);
  // padding[3] 用 0xCD 填充，与游戏原版一致
  view.setUint8(base + 37, 0xcd);
  view.setUint8(base + 38, 0xcd);
  view.setUint8(base + 39, 0xcd);
  view.setUint8(base + 40, header.height & 0xff);
  view.setUint8(base + 41, header.landType & 0xff);
  view.setUint8(base + 42, header.slopeType & 0xff);
  view.setUint8(base + 43, header.radarTopLeft[0] & 0xff);
  view.setUint8(base + 44, header.radarTopLeft[1] & 0xff);
  view.setUint8(base + 45, header.radarTopLeft[2] & 0xff);
  view.setUint8(base + 46, header.radarBottomRight[0] & 0xff);
  view.setUint8(base + 47, header.radarBottomRight[1] & 0xff);
  view.setUint8(base + 48, header.radarBottomRight[2] & 0xff);
  view.setUint8(base + 49, 0xcd);
  view.setUint8(base + 50, 0xcd);
  view.setUint8(base + 51, 0xcd);
}

/**
 * 解析 TMP 文件。
 *
 * 仅处理未压缩的图像数据（样本已验证为未压缩）。
 * 如果实际数据长度与菱形像素数不符，会给出明确错误，便于定位压缩/变体。
 */
export function parseTmpFile(buf: Uint8Array): TmpFile {
  if (buf.length < TMP_FILE_HEADER_SIZE) {
    throw new Error(`TMP 文件头不完整: 只有 ${buf.length} 字节`);
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const blockWidth = view.getUint32(0, true);
  const blockHeight = view.getUint32(4, true);
  const imageWidth = view.getUint32(8, true);
  const imageHeight = view.getUint32(12, true);
  if (blockWidth === 0 || blockHeight === 0) {
    throw new Error(`TMP 图块数量非法: ${blockWidth}×${blockHeight}`);
  }
  if (blockWidth * blockHeight > 100) {
    throw new Error(`TMP 图块数量过大（最大 10×10）: ${blockWidth}×${blockHeight}`);
  }
  const rows = diamondRowWidths(imageWidth, imageHeight);
  const pixelsPerTile = rows.reduce((sum, w) => sum + w, 0);

  const tileCount = blockWidth * blockHeight;
  const offsets: number[] = [];
  for (let i = 0; i < tileCount; i++) {
    const off = TMP_FILE_HEADER_SIZE + i * 4;
    if (off + 4 > buf.length) throw new Error(`偏移表不完整（第 ${i} 项越界）`);
    offsets.push(view.getUint32(off, true));
  }

  const tiles: TmpTile[] = [];
  for (let i = 0; i < tileCount; i++) {
    const tileOff = offsets[i];
    // 偏移为 0 表示该格子没有图块（大型 TMP 中常见，例如 cliff 的边角）
    if (tileOff === 0) continue;
    if (tileOff + TMP_TILE_HEADER_SIZE > buf.length) {
      throw new Error(`图块 ${i} 头部越界: 偏移 ${tileOff}`);
    }
    const header = readTileHeader(view, tileOff);
    const imageOffset = tileOff + TMP_TILE_HEADER_SIZE;
    if (imageOffset + pixelsPerTile > buf.length) {
      throw new Error(
        `图块 ${i} 图像数据越界: 起始 ${imageOffset}，需要 ${pixelsPerTile} 字节`
      );
    }
    const pixels = buf.slice(imageOffset, imageOffset + pixelsPerTile);

    let zData: Uint8Array | null = null;
    let zOffset = -1;
    let zLength = 0;
    if (header.hasZData && header.zDataOffset >= TMP_TILE_HEADER_SIZE) {
      const zAbs = tileOff + header.zDataOffset;
      if (zAbs + pixelsPerTile <= buf.length) {
        zOffset = zAbs;
        zLength = pixelsPerTile;
        zData = buf.slice(zAbs, zAbs + pixelsPerTile);
      }
    }

    let extraPixels: Uint8Array | null = null;
    let extraZData: Uint8Array | null = null;
    const extraCount = header.extraWidth * header.extraHeight;
    if (header.hasExtraData && extraCount > 0 && extraCount <= buf.length) {
      const extraAbs = tileOff + header.extraDataOffset;
      if (extraAbs >= TMP_TILE_HEADER_SIZE && extraAbs + extraCount <= buf.length) {
        extraPixels = buf.slice(extraAbs, extraAbs + extraCount);
      }
      if (header.hasZData && header.extraZDataOffset >= TMP_TILE_HEADER_SIZE) {
        const extraZAbs = tileOff + header.extraZDataOffset;
        if (extraZAbs + extraCount <= buf.length) {
          extraZData = buf.slice(extraZAbs, extraZAbs + extraCount);
        }
      }
    }

    tiles.push({
      header,
      imageOffset,
      imageLength: pixelsPerTile,
      zOffset,
      zLength,
      pixels,
      zData,
      extraPixels,
      extraZData,
    });
  }

  return { blockWidth, blockHeight, imageWidth, imageHeight, tiles };
}

/** 编码时图块头部的默认值（与 RA2 原版雪地图块一致）。 */
function defaultTileHeader(imageWidth: number, imageHeight: number): TmpTileHeader {
  const pixelsPerTile = tilePixelCount(imageWidth, imageHeight);
  return {
    tileX: 0,
    tileY: 0,
    extraDataOffset: TMP_TILE_HEADER_SIZE + pixelsPerTile * 2,
    zDataOffset: TMP_TILE_HEADER_SIZE + pixelsPerTile,
    extraZDataOffset: 0,
    extraX: 0,
    extraY: 0,
    extraWidth: 0,
    extraHeight: 0,
    hasExtraData: false,
    hasZData: true,
    hasDamagedData: false,
    height: 0,
    landType: 13,
    slopeType: 0,
    radarTopLeft: [221, 233, 237],
    radarBottomRight: [222, 234, 238],
  };
}

/**
 * 编码 TMP 文件。
 *
 * 输入 tiles[i].pixels 必须是菱形像素（长度 = tilePixelCount），
 * 由 encodeTileRgba 从 RGBA 采样得到，或直接来自 parseTmpFile。
 * zData 为 null 时自动写全 0 的 Z 数据（表示平地）。
 */
export function encodeTmpFile(file: TmpFile): Uint8Array {
  const { blockWidth, blockHeight, imageWidth, imageHeight } = file;
  const rows = diamondRowWidths(imageWidth, imageHeight);
  const pixelsPerTile = rows.reduce((sum, w) => sum + w, 0);
  const tileCount = blockWidth * blockHeight;
  if (file.tiles.length !== tileCount) {
    throw new Error(`tiles 数量 ${file.tiles.length} 与 ${blockWidth}×${blockHeight} 不符`);
  }

  // 布局：文件头 + 偏移表 + 每个图块（52 字节头 + 图像 + Z）
  const tileSizes = file.tiles.map((tile) => {
    const imgLen = tile.pixels.length;
    const zLen = tile.zData ? tile.zData.length : pixelsPerTile;
    return TMP_TILE_HEADER_SIZE + imgLen + zLen;
  });
  const total =
    TMP_FILE_HEADER_SIZE + tileCount * 4 + tileSizes.reduce((a, b) => a + b, 0);
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);

  view.setUint32(0, blockWidth, true);
  view.setUint32(4, blockHeight, true);
  view.setUint32(8, imageWidth, true);
  view.setUint32(12, imageHeight, true);

  let cursor = TMP_FILE_HEADER_SIZE + tileCount * 4;
  for (let i = 0; i < tileCount; i++) {
    view.setUint32(TMP_FILE_HEADER_SIZE + i * 4, cursor, true);
    const tile = file.tiles[i];
    const header: TmpTileHeader = {
      ...defaultTileHeader(imageWidth, imageHeight),
      ...tile.header,
      hasZData: tile.zData !== null || tile.header.hasZData,
      extraDataOffset: TMP_TILE_HEADER_SIZE + tile.pixels.length * 2,
      zDataOffset: TMP_TILE_HEADER_SIZE + tile.pixels.length,
      extraZDataOffset: 0,
    };
    writeTileHeader(view, cursor, header);
    cursor += TMP_TILE_HEADER_SIZE;

    if (tile.pixels.length !== pixelsPerTile) {
      throw new Error(
        `图块 ${i} 像素长度 ${tile.pixels.length} 与菱形像素数 ${pixelsPerTile} 不符`
      );
    }
    buf.set(tile.pixels, cursor);
    cursor += tile.pixels.length;

    if (tile.zData) {
      if (tile.zData.length !== pixelsPerTile) {
        throw new Error(`图块 ${i} Z 数据长度 ${tile.zData.length} 不符`);
      }
      buf.set(tile.zData, cursor);
    } else {
      // 无 Z 数据时补 0，使布局与样本一致
      buf.fill(0, cursor, cursor + pixelsPerTile);
    }
    cursor += pixelsPerTile;
  }

  return buf;
}
