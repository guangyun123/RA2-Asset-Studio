/**
 * 部件自动匹配 —— 把「拆出来的部件」对到「骨架里定义的部件名」
 *
 * 为什么需要：
 *   拆图产出的是 part1..partN（按面积排序），
 *   但骨架里叫 head / torso / armL / armR / legL / legR。
 *   手工一个个改名再上传太劝退。
 *
 * 匹配思路（综合打分，不是单一规则）：
 *   1. 名字线索：part1/part2… 或 cell-r-c 里没有语义，但骨架部件名有（head/torso/arm…）
 *   2. 位置线索：头在上、腿在下、臂在两侧
 *   3. 尺寸线索：身体面积最大、头接近方形、腿细长
 *   4. 顺序线索：拆图按面积降序，骨架部件往往是"身体在前"
 *
 * 输出：每个骨架部件 → 推荐哪个拆图部件 + 置信度 + 理由
 */

export interface SkeletonPartDef {
  name: string;
  /** 骨架里定义的宽高（可能为 0，如果用户还没填） */
  width?: number;
  height?: number;
  /** 该部件所属骨骼在 bind 姿势下的相对位置（可选，用于位置推断） */
  boneX?: number;
  boneY?: number;
}

export interface SplitPartDef {
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  pixels: number;
}

export interface MatchCandidate {
  /** 骨架部件名 */
  skeletonPart: string;
  /** 推荐的拆图部件名 */
  splitPart: string;
  /** 置信度 0-1 */
  score: number;
  /** 为什么这么匹配（给人看的） */
  reason: string;
}

export interface MatchResult {
  matches: MatchCandidate[];
  /** 没被匹配上的骨架部件 */
  unmatchedSkeleton: string[];
  /** 没被用上的拆图部件 */
  unusedSplit: string[];
  hint: string;
}

/** 名字里的语义关键词 → 倾向的位置 */
const NAME_HINTS: Array<{
  pattern: RegExp;
  region: 'top' | 'bottom' | 'left' | 'right' | 'center' | 'any';
  shape?: 'wide' | 'tall' | 'square';
  weight: number;
}> = [
  { pattern: /head|头/i, region: 'top', shape: 'square', weight: 1.0 },
  { pattern: /torso|body|chest|身|躯/i, region: 'center', shape: 'wide', weight: 1.0 },
  { pattern: /arm.*l|left.*arm|左臂|左臂/i, region: 'left', shape: 'tall', weight: 0.9 },
  { pattern: /arm.*r|right.*arm|右臂/i, region: 'right', shape: 'tall', weight: 0.9 },
  { pattern: /leg.*l|left.*leg|左腿/i, region: 'bottom', shape: 'tall', weight: 0.9 },
  { pattern: /leg.*r|right.*leg|右腿/i, region: 'bottom', shape: 'tall', weight: 0.9 },
  { pattern: /arm|臂/i, region: 'any', shape: 'tall', weight: 0.5 },
  { pattern: /leg|腿/i, region: 'bottom', shape: 'tall', weight: 0.6 },
  { pattern: /hull|车体|body/i, region: 'center', shape: 'wide', weight: 0.8 },
  { pattern: /turret|炮塔|头/i, region: 'top', shape: 'square', weight: 0.9 },
  { pattern: /wheel|履带|track/i, region: 'bottom', shape: 'wide', weight: 0.8 },
  { pattern: /tentacle|尾|tail|触手/i, region: 'any', shape: 'tall', weight: 0.7 },
  { pattern: /cloth|旗|banner|披风/i, region: 'center', shape: 'tall', weight: 0.7 },
];

interface PartMetrics {
  part: SplitPartDef;
  /** 归一化中心（0-1，相对整张图） */
  cx: number;
  cy: number;
  /** 宽高比（w/h） */
  aspect: number;
  /** 面积占比 */
  areaRatio: number;
  /** 归一化的宽、高 */
  nw: number;
  nh: number;
}

/** 解析「armL」这类名字里的方位后缀 */
function regionOfName(name: string): { region: string; shape?: string; weight: number } | null {
  for (const h of NAME_HINTS) {
    if (h.pattern.test(name)) {
      return { region: h.region, shape: h.shape, weight: h.weight };
    }
  }
  return null;
}

/** 部件在图里的实际方位 */
function regionOfPosition(m: PartMetrics): 'top' | 'bottom' | 'left' | 'right' | 'center' {
  if (m.cy < 0.38) return 'top';
  if (m.cy > 0.62) return 'bottom';
  if (m.cx < 0.38) return 'left';
  if (m.cx > 0.62) return 'right';
  return 'center';
}

function shapeOf(m: PartMetrics): 'wide' | 'tall' | 'square' {
  if (m.aspect > 1.35) return 'wide';
  if (m.aspect < 0.74) return 'tall';
  return 'square';
}

/**
 * 主匹配函数。
 * 贪心算法：每轮给「所有未匹配的(骨架部件, 拆图部件)对」算分，取最高分那对。
 */
export function matchParts(
  skeletonParts: SkeletonPartDef[],
  splitParts: SplitPartDef[],
  sourceWidth: number,
  sourceHeight: number
): MatchResult {
  if (!skeletonParts.length || !splitParts.length) {
    return {
      matches: [],
      unmatchedSkeleton: skeletonParts.map((p) => p.name),
      unusedSplit: splitParts.map((p) => p.name),
      hint: '骨架或拆图部件为空，无法匹配。',
    };
  }

  // 计算拆图部件的度量
  const metrics: PartMetrics[] = splitParts.map((p) => {
    const totalPixels = splitParts.reduce((a, b) => a + b.pixels, 0) || 1;
    return {
      part: p,
      cx: sourceWidth > 0 ? (p.x + p.width / 2) / sourceWidth : 0.5,
      cy: sourceHeight > 0 ? (p.y + p.height / 2) / sourceHeight : 0.5,
      aspect: p.height > 0 ? p.width / p.height : 1,
      areaRatio: p.pixels / totalPixels,
      nw: sourceWidth > 0 ? p.width / sourceWidth : 0,
      nh: sourceHeight > 0 ? p.height / sourceHeight : 0,
    };
  });

  // 所有可能配对的分
  type Pair = { si: number; pi: number; score: number; reason: string };
  const pairs: Pair[] = [];

  skeletonParts.forEach((sp, si) => {
    const hint = regionOfName(sp.name);
    metrics.forEach((m, pi) => {
      let score = 0;
      const reasons: string[] = [];

      // ① 名字方位 vs 实际位置
      if (hint) {
        const actual = regionOfPosition(m);
        if (hint.region === 'any') {
          score += 0.15 * hint.weight;
        } else if (hint.region === actual) {
          score += 0.45 * hint.weight;
          reasons.push('位置符合（' + hint.region + '）');
        } else if (
          (hint.region === 'left' && actual === 'center') ||
          (hint.region === 'right' && actual === 'center')
        ) {
          score += 0.1 * hint.weight;
        }
        // ② 形状
        if (hint.shape) {
          const s = shapeOf(m);
          if (s === hint.shape) {
            score += 0.2 * hint.weight;
            reasons.push('形状符合（' + s + '）');
          }
        }
      }

      // ③ 尺寸匹配（骨架里定义了宽高的话）
      if (sp.width && sp.height) {
        const dw = Math.abs(m.part.width - sp.width) / Math.max(1, sp.width);
        const dh = Math.abs(m.part.height - sp.height) / Math.max(1, sp.height);
        const sizeScore = Math.max(0, 1 - (dw + dh) / 2);
        score += sizeScore * 0.25;
        if (sizeScore > 0.7) reasons.push('尺寸接近');
      }

      // ④ 面积启发：最大的块倾向匹配到 torso/body/hull
      if (/torso|body|chest|hull|身|躯/i.test(sp.name) && m.areaRatio > 0.28) {
        score += 0.25;
        reasons.push('面积最大（像是主体）');
      }
      // 头不该是最大的块
      if (/head|头/i.test(sp.name) && m.areaRatio > 0.45) {
        score -= 0.3;
      }

      // ⑤ 顺序启发：拆图按面积降序，骨架里的第一个部件常是主体
      if (pi === 0 && /torso|body|hull|身|躯/i.test(sp.name)) {
        score += 0.1;
      }

      if (score > 0) {
        pairs.push({ si, pi, score, reason: reasons.join('，') || '位置/尺寸推测' });
      }
    });
  });

  // 贪心分配
  pairs.sort((a, b) => b.score - a.score);
  const usedSkeleton = new Set<number>();
  const usedSplit = new Set<number>();
  const matches: MatchCandidate[] = [];

  for (const pair of pairs) {
    if (usedSkeleton.has(pair.si) || usedSplit.has(pair.pi)) continue;
    usedSkeleton.add(pair.si);
    usedSplit.add(pair.pi);
    matches.push({
      skeletonPart: skeletonParts[pair.si].name,
      splitPart: metrics[pair.pi].part.name,
      score: Math.min(1, Math.round(pair.score * 100) / 100),
      reason: pair.reason,
    });
    if (matches.length >= skeletonParts.length) break;
  }

  // 没匹配上的
  const unmatchedSkeleton = skeletonParts.filter((_, i) => !usedSkeleton.has(i)).map((p) => p.name);
  const unusedSplit = metrics.filter((_, i) => !usedSplit.has(i)).map((m) => m.part.name);

  // 提示
  let hint = '';
  const lowConfidence = matches.filter((m) => m.score < 0.35).length;
  if (lowConfidence > 0) {
    hint =
      '有 ' + lowConfidence + ' 个匹配置信度偏低（' + matches.filter((m) => m.score < 0.35).map((m) => m.skeletonPart).join('/') +
      '），建议人工核对。骨架部件名越规范（head/torso/armL…）匹配越准。';
  } else if (unmatchedSkeleton.length) {
    hint = '有 ' + unmatchedSkeleton.length + ' 个骨架部件没找到合适匹配：' + unmatchedSkeleton.join('/') + '。可能是拆图少了一块。';
  } else if (unusedSplit.length) {
    hint = '全部骨架部件都匹配上了，另有 ' + unusedSplit.length + ' 个拆图块未使用（' + unusedSplit.slice(0, 4).join('/') + '…）。';
  } else {
    hint = '全部匹配完成。';
  }

  return { matches, unmatchedSkeleton, unusedSplit, hint };
}


/**
 * 根据部件名推断轴心位置（pivotX / pivotY，图片内像素坐标）。
 *
 * 为什么重要：
 *   轴心是"旋转围绕的点"。设错会出现"手臂绕肚脐转"这种怪异效果。
 *
 * 经验规则：
 *   · 头   → 底部中心（脖子）
 *   · 躯干 → 顶部中心（脖子），这样转身时从头转
 *   · 手臂 → 顶部中心（肩膀）
 *   · 腿   → 顶部中心（胯）
 *   · 炮塔 → 中心
 *   · 车体 → 中心
 */
export function suggestPivot(
  partName: string,
  width: number,
  height: number
): { x: number; y: number; reason: string } {
  const n = partName.toLowerCase();
  const cx = Math.round(width / 2);
  // 头顶
  if (/head|头/.test(n)) {
    return { x: cx, y: height, reason: '头 → 轴心在底部中心（脖子）' };
  }
  // 躯干/身体/车体
  if (/torso|body|chest|hull|身|躯/.test(n)) {
    return { x: cx, y: 0, reason: '躯干 → 轴心在顶部中心（脖子）' };
  }
  // 手臂/腿/触手/尾巴 → 顶部中心（关节）
  if (/arm|leg|limb|tentacle|tail|臂|腿|触手|尾/.test(n)) {
    return { x: cx, y: 0, reason: '肢体 → 轴心在顶部中心（关节）' };
  }
  // 炮塔/车体 → 中心
  if (/turret|炮塔|wheel|履带/.test(n)) {
    return { x: cx, y: Math.round(height / 2), reason: '部件 → 轴心在中心' };
  }
  // 默认中心
  return { x: cx, y: Math.round(height / 2), reason: '默认 → 轴心在中心' };
}
