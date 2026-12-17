import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * 第十四轮：主观题按大题（同材料题组）分组。
 *
 * - 小练（只有第 21 题，3 个小问）仍保持 1 组；
 * - 期中/期末多道大题自动按大题拆成多组；
 * - 单组超上下文预算时先按材料、再按小问继续拆；
 * - 单组区域数 > 8 时报告方回退两遍判分，不硬塞进一次请求。
 */

const require = createRequire(import.meta.url);
const coreEntry = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../packages/wenyan-core/index.cjs',
);
const core = require(coreEntry) as any;
const pipeline = core.pipeline;

function q(id: string, standard = '标准答案', rubric = '评分细则') {
  return { id, type: 'ai', points: 6, standard, rubric: { text: rubric } };
}

function target(qq: any, answer = '学生作答') {
  return { question: qq, answer, confidence: 0.9 };
}

function regionsFor(questions: any[]) {
  return questions.map((qq, i) => ({
    qid: qq.id,
    dataUrl: `data:image/png;base64,region-${i + 1}`,
    regionIndex: i + 1,
  }));
}

describe('groupTargetsByBigQuestion', () => {
  it('小练同一大题 3 个小问保持 1 组（不重复发共用材料/规则）', () => {
    const qs = [q('21（1）'), q('21（2）'), q('21（3）')];
    const materials = {
      '21（1）': '材料一：'.repeat(20),
      '21（2）': '材料二：'.repeat(30),
      '21（3）': '材料二：'.repeat(30),
    };
    const groups = pipeline.groupTargetsByBigQuestion({
      targets: qs.map((x) => target(x, '见本题区域')),
      materials,
      regions: regionsFor(qs),
      joint: true,
      channel: { contextLimit: 20480, reasoningBudgetTokens: 6000 },
    });
    expect(groups).toHaveLength(1);
    expect(groups[0].label).toBe('21');
    expect(groups[0].questions.map((x: any) => x.id)).toEqual(['21（1）', '21（2）', '21（3）']);
    expect(groups[0].regions.map((r: any) => r.regionIndex)).toEqual([1, 2, 3]);
  });

  it('多道大题（21/22/23）自动拆成 3 组，每组只带自己的题与材料', () => {
    const qs = [q('21（1）'), q('22（1）'), q('23（1）')];
    const materials = {
      '21（1）': '历史材料A'.repeat(40),
      '22（1）': '历史材料B'.repeat(40),
      '23（1）': '历史材料C'.repeat(40),
    };
    const groups = pipeline.groupTargetsByBigQuestion({
      targets: qs.map((x) => target(x, '见本题区域')),
      materials,
      regions: regionsFor(qs),
      joint: true,
      channel: { contextLimit: 20480, reasoningBudgetTokens: 6000 },
    });
    expect(groups.map((g: any) => g.label)).toEqual(['21', '22', '23']);
    expect(groups.map((g: any) => g.questions.map((x: any) => x.id))).toEqual([
      ['21（1）'],
      ['22（1）'],
      ['23（1）'],
    ]);
    expect(groups.map((g: any) => g.regions.length)).toEqual([1, 1, 1]);
  });

  it('同一大题超过 8 个区域时继续拆成更小分组，不把整卷硬塞进一次单次合并', () => {
    const qs = Array.from({ length: 9 }, (_, i) => q(`21（${i + 1}）`));
    const regions = regionsFor(qs);
    const groups = pipeline.groupTargetsByBigQuestion({
      targets: qs.map((x) => target(x, '见本题区域')),
      materials: { '21': '同一段材料'.repeat(80) },
      regions,
      joint: true,
      channel: { contextLimit: 20480, reasoningBudgetTokens: 0 },
    });
    expect(groups.length).toBeGreaterThan(1);
    expect(groups.every((g: any) => g.regions.length <= 8)).toBe(true);
    expect(groups.reduce((n: number, g: any) => n + g.regions.length, 0)).toBe(9);
    // 所有区域序号仍唯一，归位不串题
    const idx = groups.flatMap((g: any) => g.regions.map((r: any) => r.regionIndex));
    expect(new Set(idx).size).toBe(9);
  });

  it('同一大题内材料不同且超预算时优先按材料拆，而不是按小问碎拆', () => {
    const qs = [q('21（1）'), q('21（2）'), q('21（3）')];
    const materials = {
      '21（1）': '材料A'.repeat(800),
      '21（2）': '材料B'.repeat(800),
      '21（3）': '材料B'.repeat(800),
    };
    const groups = pipeline.groupTargetsByBigQuestion({
      targets: qs.map((x) => target(x, '见本题区域')),
      materials,
      regions: regionsFor(qs),
      joint: true,
      // 合并估算超预算，但单段材料仍在预算内 → 按材料拆 2 组
      channel: { contextLimit: 20480, reasoningBudgetTokens: 6000 },
    });
    expect(groups.length).toBe(2);
    expect(groups[0].questions.map((x: any) => x.id)).toEqual(['21（1）']);
    expect(groups[1].questions.map((x: any) => x.id)).toEqual(['21（2）', '21（3）']);
    expect(groups[1].regions.map((r: any) => r.regionIndex)).toEqual([2, 3]);
  });

  it('两遍判分的判分组同样按大题拆，且不带区域图', () => {
    const qs = [q('21（1）'), q('22（1）')];
    const groups = pipeline.groupTargetsByBigQuestion({
      targets: qs.map((x) => target(x)),
      materials: { '21（1）': '材料A', '22（1）': '材料B' },
      joint: false,
      channel: { contextLimit: 20480, reasoningBudgetTokens: 6000 },
    });
    expect(groups.map((g: any) => g.label)).toEqual(['21', '22']);
    expect(groups.every((g: any) => g.regions.length === 0)).toBe(true);
  });
});

describe('promptBudgetForChannel', () => {
  it('有思考预算时按 context - budget - 答案预留；没有预算按长尾 9k 预留', () => {
    expect(pipeline.promptBudgetForChannel({ contextLimit: 20480, reasoningBudgetTokens: 6000 })).toBe(9480);
    expect(pipeline.promptBudgetForChannel({ contextLimit: 20480, reasoningBudgetTokens: 0 })).toBe(6480);
    // 极小上下文保底 2500，避免无限拆
    expect(pipeline.promptBudgetForChannel({ contextLimit: 4096, reasoningBudgetTokens: 0 })).toBe(2500);
    // 没有上下文信息时用默认 8000
    expect(pipeline.promptBudgetForChannel({})).toBe(8000);
  });
});
