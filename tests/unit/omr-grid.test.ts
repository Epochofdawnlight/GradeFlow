import { describe, expect, it } from 'vitest';
import {
  computeOmrManualCells,
  countLocatedBoxes,
  groupManualCellsByQuestion,
  locatedCellRects,
  normalizeColumnCounts,
  resolveOmrOptionCount,
} from '../../src/renderer/src/utils/omrGrid';

/**
 * 手动网格纯函数测试：不依赖 sqlite / Electron。
 *
 * 基准块：整页归一化块 (0.1, 0.2, 0.5, 0.6)，4 列、4 选项、题号区 17%、间距 3%。
 * 块内列宽 = 1/4 = 0.25；题号区后选项起点 = 0.25 * 0.17 = 0.0425；
 * 单格宽 = 0.25 * 0.83 / 4 = 0.051875；水平间距 = 0.051875 * 0.03。
 */
const BASE_BLOCK = {
  x: 0.1,
  y: 0.2,
  width: 0.5,
  height: 0.6,
  questionCount: 20,
  columns: 4,
  optionCount: 4,
} as const;

const BASE_LAYOUT = {
  columns: 4,
  rowsPerColumn: 5,
  labelRatio: 0.17,
  topSkip: 0,
  bottomSkip: 0,
  gapRatio: 0.03,
} as const;

function cell(
  result: ReturnType<typeof computeOmrManualCells>,
  qid: number,
  option: number,
) {
  return result.cells.find((item) => item.qid === qid && item.option === option);
}

describe('computeOmrManualCells - 等宽 4 列 × 5 行', () => {
  it('按题数 ÷ 栏数推算行数，并按「先列后行」映射题号', () => {
    const result = computeOmrManualCells(BASE_BLOCK, BASE_LAYOUT, 4);
    expect(result.columns).toBe(4);
    expect(result.maxRows).toBe(5);
    expect(result.questionCount).toBe(20);
    expect(result.optionCount).toBe(4);
    expect(result.columnCounts).toBeNull();
    expect(result.cells).toHaveLength(20 * 4);

    // 第 1 题 A：块内 (0.04405625, 0) → 整页 (0.1 + 0.04405625 * 0.5, 0.2)
    const q1a = cell(result, 1, 0)!;
    expect(q1a.label).toBe('A');
    expect(q1a.x).toBeCloseTo(0.122028125, 8);
    expect(q1a.y).toBeCloseTo(0.2, 8);
    expect(q1a.w).toBeCloseTo(0.02438125, 8);
    expect(q1a.h).toBeCloseTo(0.12, 8);
    // 每行高 = 0.6 / 5 = 0.12
    expect(cell(result, 5, 0)!.y).toBeCloseTo(0.68, 8);
    // 第 6 题换到第 2 列第 1 行：x 增加一个列宽 0.25 * 0.5 = 0.125
    expect(cell(result, 6, 0)!.x).toBeCloseTo(q1a.x + 0.25 * 0.5, 8);
    expect(cell(result, 6, 0)!.y).toBeCloseTo(0.2, 8);
    // 第 20 题在最后一列最后一行
    expect(cell(result, 20, 0)!.x).toBeCloseTo(0.1 + (0.75 + 0.0425 + 0.00155625) * 0.5, 8);
    expect(cell(result, 20, 0)!.y).toBeCloseTo(0.68, 8);
  });

  it('选项按固定步长排列，相邻格之间留出 gapRatio 的间距', () => {
    const result = computeOmrManualCells(BASE_BLOCK, BASE_LAYOUT, 4);
    const a = cell(result, 1, 0)!;
    const b = cell(result, 1, 1)!;
    const c = cell(result, 1, 2)!;
    const d = cell(result, 1, 3)!;
    expect([a.label, b.label, c.label, d.label]).toEqual(['A', 'B', 'C', 'D']);
    // 步长 = cellW * block.width = 0.051875 * 0.5
    expect(b.x - a.x).toBeCloseTo(0.051875 * 0.5, 8);
    expect(c.x - b.x).toBeCloseTo(0.051875 * 0.5, 8);
    expect(d.x - c.x).toBeCloseTo(0.051875 * 0.5, 8);
    // 相邻格间距 = 2 * gapRatio * cellW * block.width
    expect(b.x - (a.x + a.w)).toBeCloseTo(0.051875 * 0.03 * 2 * 0.5, 8);
    // 四格都在块宽度内，且不越过块右边界
    expect(d.x + d.w).toBeLessThanOrEqual(0.1 + 0.5);
    expect(a.x).toBeGreaterThanOrEqual(0.1);
  });

  it('题数不能整除栏数时，最后一列只排剩余题且从顶部开始', () => {
    const result = computeOmrManualCells(
      { ...BASE_BLOCK, questionCount: 16, columns: 4 },
      BASE_LAYOUT,
      4,
    );
    expect(result.maxRows).toBe(4);
    // 16 题 = 4 列 × 4 行，第 16 题在 col3 row3
    const q16 = cell(result, 16, 0)!;
    expect(q16.y).toBeCloseTo(0.2 + 3 * 0.15, 8);
    expect(q16.x).toBeCloseTo(0.1 + (0.75 + 0.0425 + 0.00155625) * 0.5, 8);
  });
});

describe('computeOmrManualCells - 异形分栏 [5,5,5,1]', () => {
  const heteroBlock = {
    ...BASE_BLOCK,
    questionCount: 16,
    columnCounts: [5, 5, 5, 1],
  };

  it('第 36 题（块内第 16 题）落在第 4 列第 1 行：y 在顶部、x 在第 4 列', () => {
    const result = computeOmrManualCells(heteroBlock, BASE_LAYOUT, 4);
    expect(result.columns).toBe(4);
    expect(result.maxRows).toBe(5);
    expect(result.columnCounts).toEqual([5, 5, 5, 1]);
    expect(result.cells).toHaveLength(16 * 4);

    // 块内 qid 16 = 整卷第 36 题（questionStart = 21）
    const q36 = cell(result, 16, 0)!;
    // 第 4 列起点：0.75 + 0.25 * 0.17 = 0.7925；加间距 → 0.79405625
    expect(q36.x).toBeCloseTo(0.1 + 0.79405625 * 0.5, 8);
    // 行高按最多列 5 行 → 第 1 行 y = 块顶 0.2（不是被拉到最后一行）
    expect(q36.y).toBeCloseTo(0.2, 8);
    expect(q36.h).toBeCloseTo(0.2 * 0.6, 8);
    // 确实在第 4 列（块内 x > 0.75）
    expect(q36.localX).toBeGreaterThan(0.75);
  });

  it('按每列题量定位：qid 6/10 在第 2 列，qid 11/15 在第 3 列，qid 16 回到第 4 列顶部', () => {
    const result = computeOmrManualCells(heteroBlock, BASE_LAYOUT, 4);
    // 第 2 列（col1）第 1 行 / 第 5 行
    const q6 = cell(result, 6, 0)!;
    expect(q6.x).toBeCloseTo(0.1 + (0.25 + 0.0425 + 0.00155625) * 0.5, 8);
    expect(q6.y).toBeCloseTo(0.2, 8);
    const q10 = cell(result, 10, 0)!;
    expect(q10.x).toBeCloseTo(q6.x, 8);
    expect(q10.y).toBeCloseTo(0.2 + 4 * 0.2 * 0.6, 8);
    // 第 3 列（col2）第 1 行 / 第 5 行
    const q11 = cell(result, 11, 0)!;
    expect(q11.x).toBeCloseTo(0.1 + (0.5 + 0.0425 + 0.00155625) * 0.5, 8);
    expect(q11.y).toBeCloseTo(0.2, 8);
    const q15 = cell(result, 15, 0)!;
    expect(q15.x).toBeCloseTo(q11.x, 8);
    expect(q15.y).toBeCloseTo(0.2 + 4 * 0.2 * 0.6, 8);
    // 第 16 题（整卷第 36 题）单独在第 4 列、行高仍按 5 行
    const q16 = cell(result, 16, 0)!;
    expect(q16.x).toBeCloseTo(0.1 + (0.75 + 0.0425 + 0.00155625) * 0.5, 8);
    expect(q16.y).toBeCloseTo(0.2, 8);
  });

  it('每列题量合计与题数不一致时回退等宽均分，不产生越界网格', () => {
    const result = computeOmrManualCells(
      { ...heteroBlock, columnCounts: [5, 5, 5, 2] },
      BASE_LAYOUT,
      4,
    );
    expect(result.columnCounts).toBeNull();
    expect(result.columns).toBe(4);
    expect(result.maxRows).toBe(4);
    expect(result.cells).toHaveLength(16 * 4);
    // 回退等宽后第 16 题在 col3 row3（底部），而非异形时的顶部
    const q16 = cell(result, 16, 0)!;
    expect(q16.y).toBeCloseTo(0.2 + 3 * 0.15, 8);
  });
});

describe('computeOmrManualCells - 每块覆盖参数', () => {
  // 整页块便于直接断言页坐标 == 块内坐标
  const fullBlock = {
    x: 0,
    y: 0,
    width: 1,
    height: 1,
    questionCount: 6,
    columns: 2,
    optionCount: 4,
    labelRatio: 0.25,
    topSkip: 0.1,
    bottomSkip: 0.05,
    gapRatio: 0.1,
  } as const;

  const otherLayout = {
    columns: 3,
    rowsPerColumn: 2,
    labelRatio: 0.4,
    topSkip: 0.3,
    bottomSkip: 0.2,
    gapRatio: 0.2,
  } as const;

  it('块级 labelRatio / topSkip / bottomSkip / gapRatio 覆盖全局 layout', () => {
    const result = computeOmrManualCells(fullBlock, otherLayout, 4);
    expect(result.columns).toBe(2);
    expect(result.maxRows).toBe(3);

    // 列宽 0.5；optStart = 0.5 * 0.25 = 0.125；cellW = 0.5 * 0.75 / 4 = 0.09375
    // gap 0.1 → 左偏移 0.009375；localX = 0.134375；w = 0.09375 * 0.8 = 0.075
    const q1a = cell(result, 1, 0)!;
    expect(q1a.x).toBeCloseTo(0.134375, 8);
    expect(q1a.y).toBeCloseTo(0.1, 8);
    expect(q1a.w).toBeCloseTo(0.075, 8);
    // 行高 = (1 - 0.1 - 0.05) / 3 = 0.85 / 3
    expect(q1a.h).toBeCloseTo(0.85 / 3, 8);
    // 第 2 题（同一列第 2 行）
    expect(cell(result, 2, 0)!.y).toBeCloseTo(0.1 + 0.85 / 3, 8);
    // 第 4 题换到第 2 列第 1 行：x = 0.5 + 0.134375 = 0.634375
    expect(cell(result, 4, 0)!.x).toBeCloseTo(0.634375, 8);
    expect(cell(result, 4, 0)!.y).toBeCloseTo(0.1, 8);
    // 选项间距 = 0.1 → 相邻起点差 0.09375，格宽 0.075，间距 0.01875
    const q1b = cell(result, 1, 1)!;
    expect(q1b.x).toBeCloseTo(0.134375 + 0.09375, 8);
    expect(q1b.x - (q1a.x + q1a.w)).toBeCloseTo(0.01875, 8);
  });

  it('块未覆盖时继承全局 layout 的同名字段', () => {
    const inherited = {
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      questionCount: 6,
      columns: 2,
      optionCount: 4,
    };
    const result = computeOmrManualCells(inherited, otherLayout, 4);
    // 全局 labelRatio = 0.4：optStart = 0.5 * 0.4 = 0.2；cellW = 0.5 * 0.6 / 4 = 0.075
    // 全局 gapRatio = 0.2 → 偏移 0.015 → localX = 0.215；w = 0.075 * 0.6 = 0.045
    const q1a = cell(result, 1, 0)!;
    expect(q1a.x).toBeCloseTo(0.215, 8);
    expect(q1a.y).toBeCloseTo(0.3, 8);
    expect(q1a.w).toBeCloseTo(0.045, 8);
    expect(q1a.h).toBeCloseTo((1 - 0.3 - 0.2) / 3, 8);
  });

  it('layout 缺省 gapRatio 时回退 0.03；缺省字段使用默认 0.17 / 0', () => {
    const minimalLayout = {
      columns: 1,
      labelRatio: 0,
      topSkip: 0,
      bottomSkip: 0,
    };
    const result = computeOmrManualCells(
      { x: 0, y: 0, width: 1, height: 1, questionCount: 1, columns: 1, optionCount: 2 },
      minimalLayout,
      2,
    );
    const a = cell(result, 1, 0)!;
    const b = cell(result, 1, 1)!;
    // cellW = 1 / 2 = 0.5；默认 gap = 0.03 → x = 0.015；w = 0.5 * 0.94 = 0.47
    expect(a.x).toBeCloseTo(0.015, 8);
    expect(a.w).toBeCloseTo(0.47, 8);
    expect(b.x).toBeCloseTo(0.515, 8);
    expect(result.maxRows).toBe(1);
  });

  it('块 optionCount 优先于外部传入的全局 optionCount', () => {
    const result = computeOmrManualCells(
      { ...BASE_BLOCK, questionCount: 1, optionCount: 6 },
      BASE_LAYOUT,
      4,
    );
    expect(result.optionCount).toBe(6);
    expect(result.cells).toHaveLength(6);
    expect(result.cells.map((item) => item.label)).toEqual([
      'A',
      'B',
      'C',
      'D',
      'E',
      'F',
    ]);
  });
});

describe('countLocatedBoxes - 定位框完整度', () => {
  function boxes(rows: number, cols: number, nullAt?: [number, number]) {
    return Array.from({ length: rows }, (_, q) =>
      Array.from({ length: cols }, (_, c) =>
        nullAt && nullAt[0] === q && nullAt[1] === c
          ? null
          : { x: 0.05 + c * 0.1, y: 0.05 + q * 0.05, w: 0.08, h: 0.04 },
      ),
    );
  }

  it('20 题 × 4 选项完整定位 = 80/80', () => {
    const result = countLocatedBoxes(
      { questionCount: 20, optionCount: 4, locatedBoxes: boxes(20, 4) },
      4,
    );
    expect(result).toEqual({ valid: 80, total: 80, complete: true });
  });

  it('16 题 × 4 选项未定位 = 0/64，不完整', () => {
    const empty = countLocatedBoxes(
      { questionCount: 16, optionCount: 4, locatedBoxes: null },
      4,
    );
    expect(empty).toEqual({ valid: 0, total: 64, complete: false });

    const allNull = countLocatedBoxes(
      {
        questionCount: 16,
        optionCount: 4,
        locatedBoxes: Array.from({ length: 16 }, () => Array(4).fill(null)),
      },
      4,
    );
    expect(allNull).toEqual({ valid: 0, total: 64, complete: false });
  });

  it('缺一个框 = 63/64，不完整；多出的行/列不计入总数', () => {
    const missing = countLocatedBoxes(
      { questionCount: 16, optionCount: 4, locatedBoxes: boxes(16, 4, [15, 3]) },
      4,
    );
    expect(missing).toEqual({ valid: 63, total: 64, complete: false });

    // 多给的行和选项不放大 total，也不让 valid 超过 total
    const extra = countLocatedBoxes(
      { questionCount: 16, optionCount: 4, locatedBoxes: boxes(20, 6) },
      4,
    );
    expect(extra).toEqual({ valid: 64, total: 64, complete: true });
  });

  it('非有限数字 / 空对象 / 非正宽高不算合法框', () => {
    const locatedBoxes = Array.from({ length: 2 }, () =>
      Array.from({ length: 2 }, () => ({ x: 0.1, y: 0.1, w: 0.1, h: 0.1 })),
    );
    locatedBoxes[0][0] = { x: Number.NaN, y: 0.1, w: 0.1, h: 0.1 };
    locatedBoxes[0][1] = { x: 0.1, y: 0.1, w: 0, h: 0.1 } as never;
    locatedBoxes[1][0] = null as never;
    locatedBoxes[1][1] = { x: 0.1, y: 0.1, w: 0.1, h: Number.POSITIVE_INFINITY };
    const result = countLocatedBoxes(
      { questionCount: 2, optionCount: 2, locatedBoxes },
      2,
    );
    expect(result).toEqual({ valid: 0, total: 4, complete: false });
  });

  it('块自身 optionCount 优先；缺省回退传入值', () => {
    const own = countLocatedBoxes(
      {
        questionCount: 2,
        optionCount: 6,
        locatedBoxes: boxes(2, 6),
      },
      4,
    );
    expect(own).toEqual({ valid: 12, total: 12, complete: true });

    const fallback = countLocatedBoxes(
      { questionCount: 2, locatedBoxes: boxes(2, 4) },
      4,
    );
    expect(fallback).toEqual({ valid: 8, total: 8, complete: true });
  });
});

describe('locatedCellRects - 定位框换算到整页坐标', () => {
  it('块内 0~1 坐标按块位置/宽高映射到整页，并过滤非法框', () => {
    const result = locatedCellRects(
      {
        x: 0.1,
        y: 0.2,
        width: 0.5,
        height: 0.6,
        questionCount: 2,
        optionCount: 2,
        locatedBoxes: [
          [
            { x: 0.1, y: 0.2, w: 0.05, h: 0.1 },
            { x: 0.4, y: 0.2, w: 0.05, h: 0.1 },
          ],
          [{ x: 0.1, y: 0.5, w: 0.05, h: 0.1 }, null],
        ],
      },
      2,
    );
    expect(result).toHaveLength(3);
    const first = result[0];
    expect(first.qid).toBe(1);
    expect(first.option).toBe(0);
    expect(first.label).toBe('A');
    // pageX = block.x + localX * block.width
    expect(first.x).toBeCloseTo(0.1 + 0.1 * 0.5, 8);
    expect(first.y).toBeCloseTo(0.2 + 0.2 * 0.6, 8);
    expect(first.w).toBeCloseTo(0.05 * 0.5, 8);
    expect(first.h).toBeCloseTo(0.1 * 0.6, 8);
    // 缺失的框不出现
    expect(result.some((item) => item.qid === 2 && item.option === 1)).toBe(false);
  });

  it('没有 locatedBoxes 时返回空数组', () => {
    expect(
      locatedCellRects(
        { x: 0, y: 0, width: 1, height: 1, questionCount: 2, optionCount: 4 },
        4,
      ),
    ).toEqual([]);
    expect(locatedCellRects(null, 4)).toEqual([]);
  });
});

describe('辅助函数', () => {
  it('groupManualCellsByQuestion 按题分组', () => {
    const result = computeOmrManualCells(BASE_BLOCK, BASE_LAYOUT, 4);
    const grouped = groupManualCellsByQuestion(result.cells, result.questionCount);
    expect(grouped).toHaveLength(20);
    expect(grouped[0]).toHaveLength(4);
    expect(grouped[0].map((item) => item.label)).toEqual(['A', 'B', 'C', 'D']);
    expect(grouped[19][3].qid).toBe(20);
  });

  it('resolveOmrOptionCount 钳制到 2~8 并正确回退', () => {
    expect(resolveOmrOptionCount({ optionCount: 6 }, 4)).toBe(6);
    expect(resolveOmrOptionCount({ optionCount: 99 }, 4)).toBe(8);
    expect(resolveOmrOptionCount({ optionCount: 1 }, 4)).toBe(2);
    expect(resolveOmrOptionCount({}, 5)).toBe(5);
    expect(resolveOmrOptionCount(undefined, undefined)).toBe(4);
  });

  it('normalizeColumnCounts 只接受合计等于题数的正整数数组', () => {
    expect(normalizeColumnCounts([5, 5, 5, 1], 16)).toEqual([5, 5, 5, 1]);
    expect(normalizeColumnCounts([5, 5, 5, 1], 15)).toBeNull();
    expect(normalizeColumnCounts([0, 16], 16)).toBeNull();
    expect(normalizeColumnCounts([1.5, 14.5], 16)).toBeNull();
    expect(normalizeColumnCounts([], 16)).toBeNull();
    expect(normalizeColumnCounts(undefined, 16)).toBeNull();
  });
});
