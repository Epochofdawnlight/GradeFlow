/**
 * 机读填涂「手动网格」纯函数：浏览器 / Node 均可运行，不依赖 DOM / sqlite。
 *
 * 这里的公式与 wenyan-core `omr.js` 的手动网格采样保持一致：
 * - 等宽分栏：`columns` 栏，`rowsPerColumn = ceil(questionCount / columns)`；
 *   题号按「先列后行」映射：`col = floor(i / maxRows)`、`row = i % maxRows`。
 * - 异形分栏（`columnCounts`，如 [5,5,5,1]）：按每列题量累计定位；行高按最多的一列
 *   （`maxRows = max(columnCounts)`），所以最后一列的题仍从顶部开始排。
 * - 坐标：块内相对坐标（0~1）→ 整页归一化坐标（0~1，相对整页图片宽高）。
 *   块内 `x` 方向按 `colW * labelRatio` 留出题号区，选项格宽度为
 *   `cellW = colW * (1 - labelRatio) / optionCount`，格间左右各留 `gapRatio * cellW`。
 * - 每块可单独覆盖 `labelRatio / topSkip / bottomSkip / gapRatio`，缺省继承全局
 *   `layout`，再缺省回落到默认值（0.17 / 0 / 0 / 0.03）。
 */

import type { WenyanOmrBlock, WenyanOmrLayout } from '@preload/contracts';

/** 默认题号区宽度比例。 */
export const DEFAULT_OMR_LABEL_RATIO = 0.17;
/** 默认顶部/底部留空比例。 */
export const DEFAULT_OMR_TOP_SKIP = 0;
export const DEFAULT_OMR_BOTTOM_SKIP = 0;
/** 默认选项格水平间距比例。 */
export const DEFAULT_OMR_GAP_RATIO = 0.03;
/** 默认选项数。 */
export const DEFAULT_OMR_OPTION_COUNT = 4;
/** 默认列数。 */
export const DEFAULT_OMR_COLUMNS = 3;

export const OMR_LABEL_RATIO_MAX = 0.6;
export const OMR_TOP_SKIP_MAX = 0.4;
export const OMR_BOTTOM_SKIP_MAX = 0.4;
export const OMR_GAP_RATIO_MAX = 0.25;
export const OMR_OPTION_COUNT_MIN = 2;
export const OMR_OPTION_COUNT_MAX = 8;
export const OMR_COLUMNS_MAX = 20;

/** `computeOmrManualCells` 需要的最小块字段（完整 WenyanOmrBlock 可直接传入）。 */
export type OmrGridBlockInput = Pick<
  WenyanOmrBlock,
  'x' | 'y' | 'width' | 'height'
> &
  Partial<
    Pick<
      WenyanOmrBlock,
      | 'questionCount'
      | 'columns'
      | 'optionCount'
      | 'columnCounts'
      | 'labelRatio'
      | 'topSkip'
      | 'bottomSkip'
      | 'gapRatio'
      | 'locatedBoxes'
      | 'mode'
      | 'pageIndex'
      | 'id'
    >
  >;

/** `computeOmrManualCells` 需要的布局字段；`rowsPerColumn` 不参与采样，仅为兼容保留。 */
export type OmrGridLayoutInput = Pick<
  WenyanOmrLayout,
  'columns' | 'labelRatio' | 'topSkip' | 'bottomSkip'
> & { gapRatio?: number; rowsPerColumn?: number };

export interface OmrManualCell {
  /** 块内题号（1 基，从 1 到 questionCount；整卷题号 = questionStart + qid - 1）。 */
  qid: number;
  /** 选项下标（0 基）。 */
  option: number;
  /** 选项字母（A/B/C…）。 */
  label: string;
  /** 相对整页图片的归一化坐标（0~1）。 */
  x: number;
  y: number;
  w: number;
  h: number;
  /** 相对本块裁剪图的归一化坐标（0~1），供需要块内坐标的场景使用。 */
  localX: number;
  localY: number;
  localW: number;
  localH: number;
}

export interface OmrManualGrid {
  /** 实际生效的列数（异形块 = columnCounts.length）。 */
  columns: number;
  /** 每列最多行数（等宽块 = ceil(题数 / 栏数)；异形块 = max(columnCounts)）。 */
  maxRows: number;
  /** 块内题数（1~100）。 */
  questionCount: number;
  /** 实际生效的选项数（2~8）。 */
  optionCount: number;
  /** 实际生效的异形每列题量；等宽块为 null。 */
  columnCounts: number[] | null;
  /** 全部题目 × 选项，按 qid 升序、option 升序排列。 */
  cells: OmrManualCell[];
}

export interface OmrLocatedCell {
  qid: number;
  option: number;
  label: string;
  /** 相对整页图片的归一化坐标（0~1）。 */
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface OmrLocatedCount {
  valid: number;
  total: number;
  complete: boolean;
}

const OPTION_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];

function finiteNumber(value: unknown, fallback: number): number {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = Math.round(finiteNumber(value, fallback));
  return clamp(num, min, max);
}

/** 把任意输入规整为 2~8 的选项数；缺省回退 `fallback`（再缺省 4）。 */
export function resolveOmrOptionCount(
  block: Pick<WenyanOmrBlock, 'optionCount'> | null | undefined,
  fallback?: number | null,
): number {
  const raw =
    block?.optionCount !== undefined && block?.optionCount !== null
      ? block.optionCount
      : fallback;
  return clampInt(raw, OMR_OPTION_COUNT_MIN, OMR_OPTION_COUNT_MAX, DEFAULT_OMR_OPTION_COUNT);
}

/** 把任意输入规整为 1~20 的列数；缺省回退 `fallback`（再缺省 3）。 */
export function resolveOmrColumns(
  value: unknown,
  fallback?: number | null,
): number {
  const raw = value !== undefined && value !== null ? value : fallback;
  return clampInt(raw, 1, OMR_COLUMNS_MAX, DEFAULT_OMR_COLUMNS);
}

/**
 * 规整异形每列题量：必须全部为正整数、数量 1~20、合计等于题数；否则返回 null
 * （调用方回退为等宽分栏）。与后端 `buildOmrBlockRanges` / `normalizeOmrBlocks` 的校验一致。
 */
export function normalizeColumnCounts(
  value: unknown,
  questionCount: number,
): number[] | null {
  if (!Array.isArray(value) || !value.length || value.length > 20) {
    return null;
  }
  const counts: number[] = [];
  for (const entry of value) {
    const num = Number(entry);
    if (!Number.isInteger(num) || num < 1) {
      return null;
    }
    counts.push(num);
  }
  const sum = counts.reduce((total, item) => total + item, 0);
  return sum === questionCount ? counts : null;
}

/**
 * 计算手动网格：返回每道题每个选项相对整页的归一化矩形。
 *
 * @param block 机读块（x/y/width/height 为整页归一化坐标；可带每块覆盖参数）
 * @param layout 全局手动网格默认值
 * @param optionCount 全局选项数回退（块自身 optionCount 优先）
 */
export function computeOmrManualCells(
  block: OmrGridBlockInput,
  layout: OmrGridLayoutInput,
  optionCount?: number | null,
): OmrManualGrid {
  const questionCount = clampInt(block.questionCount, 1, 100, 1);
  const resolvedOptionCount = resolveOmrOptionCount(block, optionCount);
  const columnCounts = normalizeColumnCounts(block.columnCounts, questionCount);
  const columns = columnCounts
    ? columnCounts.length
    : resolveOmrColumns(block.columns, layout.columns);
  const maxRows = columnCounts
    ? Math.max(...columnCounts)
    : Math.max(1, Math.ceil(questionCount / columns));

  const labelRatio = clamp(
    finiteNumber(
      block.labelRatio !== undefined && block.labelRatio !== null
        ? block.labelRatio
        : layout.labelRatio,
      DEFAULT_OMR_LABEL_RATIO,
    ),
    0,
    OMR_LABEL_RATIO_MAX,
  );
  const topSkip = clamp(
    finiteNumber(
      block.topSkip !== undefined && block.topSkip !== null
        ? block.topSkip
        : layout.topSkip,
      DEFAULT_OMR_TOP_SKIP,
    ),
    0,
    OMR_TOP_SKIP_MAX,
  );
  const bottomSkip = clamp(
    finiteNumber(
      block.bottomSkip !== undefined && block.bottomSkip !== null
        ? block.bottomSkip
        : layout.bottomSkip,
      DEFAULT_OMR_BOTTOM_SKIP,
    ),
    0,
    OMR_BOTTOM_SKIP_MAX,
  );
  const gapRatio = clamp(
    finiteNumber(
      block.gapRatio !== undefined && block.gapRatio !== null
        ? block.gapRatio
        : layout.gapRatio,
      DEFAULT_OMR_GAP_RATIO,
    ),
    0,
    OMR_GAP_RATIO_MAX,
  );

  const blockX = finiteNumber(block.x, 0);
  const blockY = finiteNumber(block.y, 0);
  const blockW = finiteNumber(block.width, 0);
  const blockH = finiteNumber(block.height, 0);

  // 每道题在块内的列/行（0 基）。
  const placements: Array<{ qid: number; col: number; row: number }> = [];
  if (columnCounts) {
    let qid = 1;
    for (let col = 0; col < columnCounts.length; col += 1) {
      for (let row = 0; row < columnCounts[col]; row += 1) {
        placements.push({ qid, col, row });
        qid += 1;
      }
    }
  } else {
    for (let index = 0; index < questionCount; index += 1) {
      placements.push({
        qid: index + 1,
        col: Math.floor(index / maxRows),
        row: index % maxRows,
      });
    }
  }

  const colW = 1 / columns;
  const usableH = 1 - topSkip - bottomSkip;
  const rowH = usableH / maxRows;
  const optWidthBase = colW * (1 - labelRatio);
  const cellW = optWidthBase / resolvedOptionCount;

  const cells: OmrManualCell[] = [];
  for (const placement of placements) {
    const optStart = placement.col * colW + colW * labelRatio;
    const localY = topSkip + placement.row * rowH;
    for (let option = 0; option < resolvedOptionCount; option += 1) {
      const localX = optStart + option * cellW + cellW * gapRatio;
      const localW = cellW * (1 - 2 * gapRatio);
      cells.push({
        qid: placement.qid,
        option,
        label: OPTION_LETTERS[option] ?? String(option + 1),
        x: blockX + localX * blockW,
        y: blockY + localY * blockH,
        w: localW * blockW,
        h: rowH * blockH,
        localX,
        localY,
        localW,
        localH: rowH,
      });
    }
  }

  return {
    columns,
    maxRows,
    questionCount,
    optionCount: resolvedOptionCount,
    columnCounts,
    cells,
  };
}

/** 把 cells 按题分组：`result[qid - 1][option]`。 */
export function groupManualCellsByQuestion(
  cells: readonly OmrManualCell[],
  questionCount?: number,
): OmrManualCell[][] {
  const total = Math.max(
    1,
    questionCount ??
      cells.reduce((max, cell) => Math.max(max, cell.qid), 0),
  );
  const grouped: OmrManualCell[][] = Array.from({ length: total }, () => []);
  for (const cell of cells) {
    const row = grouped[cell.qid - 1];
    if (row) {
      row[cell.option] = cell;
    }
  }
  return grouped;
}

/** 从定位框提取一个合法框（x/y/w/h 均为有限数字且宽高为正）。 */
function validLocatedBox(
  value: unknown,
): { x: number; y: number; w: number; h: number } | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const item = value as Record<string, unknown>;
  const x = Number(item.x);
  const y = Number(item.y);
  const w = Number(item.w);
  const h = Number(item.h);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(w) ||
    !Number.isFinite(h) ||
    w <= 0 ||
    h <= 0
  ) {
    return null;
  }
  return { x, y, w, h };
}

/**
 * 统计定位框完整度。
 * 语义对齐后端 `locatedComplete`：每题每选项都必须是有限数字的框才算完整；
 * `total = questionCount × optionCount`；`valid` 为合法框数量。
 */
export function countLocatedBoxes(
  block:
    | Pick<WenyanOmrBlock, 'questionCount' | 'optionCount' | 'locatedBoxes'>
    | null
    | undefined,
  optionCount?: number | null,
): OmrLocatedCount {
  const questionCount = clampInt(block?.questionCount, 1, 100, 1);
  const resolvedOptionCount = resolveOmrOptionCount(block, optionCount);
  const total = questionCount * resolvedOptionCount;
  const boxes = block?.locatedBoxes;
  let valid = 0;
  if (Array.isArray(boxes)) {
    for (let q = 0; q < questionCount; q += 1) {
      const row = boxes[q];
      if (!Array.isArray(row)) {
        continue;
      }
      for (let c = 0; c < resolvedOptionCount; c += 1) {
        if (validLocatedBox(row[c])) {
          valid += 1;
        }
      }
    }
  }
  return { valid, total, complete: total > 0 && valid === total };
}

/**
 * 把定位框（相对块裁剪图 0~1）换算成相对整页的归一化矩形；只返回合法框。
 * 供弹窗“定位框（只读）”预览使用，换算方式与采样/RegionCanvas 一致。
 */
export function locatedCellRects(
  block:
    | (Pick<WenyanOmrBlock, 'x' | 'y' | 'width' | 'height'> &
        Partial<
          Pick<
            WenyanOmrBlock,
            'questionCount' | 'optionCount' | 'locatedBoxes'
          >
        >)
    | null
    | undefined,
  optionCount?: number | null,
): OmrLocatedCell[] {
  if (!block) {
    return [];
  }
  const questionCount = clampInt(block.questionCount, 1, 100, 1);
  const resolvedOptionCount = resolveOmrOptionCount(block, optionCount);
  const boxes = block.locatedBoxes;
  if (!Array.isArray(boxes)) {
    return [];
  }
  const blockX = finiteNumber(block.x, 0);
  const blockY = finiteNumber(block.y, 0);
  const blockW = finiteNumber(block.width, 0);
  const blockH = finiteNumber(block.height, 0);
  const cells: OmrLocatedCell[] = [];
  for (let q = 0; q < questionCount; q += 1) {
    const row = boxes[q];
    if (!Array.isArray(row)) {
      continue;
    }
    for (let c = 0; c < resolvedOptionCount; c += 1) {
      const box = validLocatedBox(row[c]);
      if (!box) {
        continue;
      }
      cells.push({
        qid: q + 1,
        option: c,
        label: OPTION_LETTERS[c] ?? String(c + 1),
        x: blockX + clamp(box.x, 0, 1) * blockW,
        y: blockY + clamp(box.y, 0, 1) * blockH,
        w: clamp(box.w, 0, 1) * blockW,
        h: clamp(box.h, 0, 1) * blockH,
      });
    }
  }
  return cells;
}
