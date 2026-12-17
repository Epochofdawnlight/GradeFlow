import { afterEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const coreEntry = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../packages/wenyan-core/index.cjs',
);

function loadCore(): any {
  return require(coreEntry);
}

describe('wenyan-core 上游模块桥接', () => {
  it('保留 2.6.0 判分提示词的前缀缓存布局', () => {
    const prompts = loadCore().prompts;
    const materials = {
      '16': '材料一：共用材料正文……',
      '17': '材料二：另一段材料……',
    };
    const questions = [
      { id: '16（1）', type: 'ai', points: 8, standard: '标1', rubric: { text: '细则1' } },
      { id: '16（2）', type: 'ai', points: 6, standard: '标2', rubric: { text: '细则2' } },
      { id: '17（1）', type: 'ai', points: 8, standard: '标3', rubric: { text: '细则3' } },
    ];
    const globalNotes = '总体说明：意思对就算对。';
    const build = (tag: string) =>
      prompts.buildAiGradingMessages({
        items: questions.map((question, index) => ({
          question,
          answer: `${tag}卷作答${index}……学生原文……`,
          confidence: 0.9,
        })),
        globalNotes,
        materials,
        subject: '历史',
        stage: '高中',
      });
    const textOf = (messages: any[]) =>
      messages
        .map((message) =>
          typeof message.content === 'string'
            ? message.content
            : message.content.map((part: any) => part.text || '[IMG]').join('\n'),
        )
        .join('\n');
    const first = textOf(build('A'));
    const second = textOf(build('B'));
    let common = 0;
    while (
      common < first.length &&
      common < second.length &&
      first[common] === second[common]
    ) {
      common += 1;
    }
    const ratio = common / Math.min(first.length, second.length);

    expect(ratio).toBeGreaterThanOrEqual(0.6);
    expect(first.split(globalNotes)).toHaveLength(2);
    expect(first.split('材料一：共用材料正文……')).toHaveLength(2);
    expect(first).toContain('材料①');
    expect(first).toContain('见材料①');
    expect(first).not.toContain('"hit"');
    expect(first).not.toContain('"miss"');
    expect(first).toContain('"deduction": 0');
    expect(first).toContain('"breakdown"');

    const answerMarker = '—— 以下是本份答卷的学生作答';
    const markerIndex = first.indexOf(answerMarker);
    expect(markerIndex).toBeGreaterThan(0);
    expect(common).toBeGreaterThanOrEqual(markerIndex);
    expect(first.slice(common)).not.toContain('打分规则：');

    const tail = '最后强调：逐题对照上面的评分细则与材料判分';
    expect(first.indexOf(tail)).toBeGreaterThan(markerIndex);
  });

  it('保留扣分提示词的静态前置布局', () => {
    const prompts = loadCore().prompts;
    const materials = { '16': '材料一：共用材料正文……' };
    const questions = [
      { id: '16（1）', type: 'ai', points: 8, standard: '标1', rubric: { text: '细则1' } },
    ];
    const globalNotes = '总体说明：意思对就算对。';
    const build = (tag: string, baseScore: number) =>
      prompts.buildDeductionMessages({
        items: questions.map((question) => ({
          question,
          answer: `${tag}卷作答`,
          baseScore,
        })),
        globalNotes,
        materials,
      });
    const textOf = (messages: any[]) =>
      messages
        .map((message) =>
          typeof message.content === 'string'
            ? message.content
            : message.content.map((part: any) => part.text || '[IMG]').join('\n'),
        )
        .join('\n');
    const first = textOf(build('A', 3));
    const second = textOf(build('B', 4));
    let common = 0;
    while (
      common < first.length &&
      common < second.length &&
      first[common] === second[common]
    ) {
      common += 1;
    }

    expect(common / Math.min(first.length, second.length)).toBeGreaterThanOrEqual(0.5);
    expect(first.split(globalNotes)).toHaveLength(2);
    expect(first).toContain('—— 以下是本份答卷的学生作答与基础分 ——');
  });

  it('保留确定性判分与 AI 得分归一化行为', () => {
    const grader = loadCore().grader;
    const questions = [
      { id: '1', type: 'exact', points: 2, standard: 'A' },
      { id: '2', type: 'numeric', points: 3, standard: '10', tolerance: 0.1 },
      { id: '3', type: 'ai', points: 5, standard: '任意' },
    ];
    const result = grader.gradeSheet(
      questions,
      [
        { qid: '1', answer: 'A', confidence: 0.95 },
        { qid: '2', answer: '10.05', confidence: 0.95 },
        {
          qid: '3',
          answer: '要点齐全',
          confidence: 0.95,
          aiScore: 4,
          aiReason: '命中三个要点',
          aiBreakdown: [{ name: '要点', score: 4, max: 5, note: '缺一点' }],
        },
      ],
      { rounding: 0.5 },
    );

    expect(result.results.map((item: any) => item.score)).toEqual([2, 3, 4]);
    expect(result.total).toBe(9);
    expect(result.results[2].breakdown).toHaveLength(1);
  });

  it('保留 JSON 抢救与代码块提取', () => {
    const llm = loadCore().llm;
    const fenced = llm.extractJson(
      '说明文字\n```json\n{"results":[{"qid":"1","score":2,"reason":"x"}]}\n```',
    );
    expect(fenced).toMatchObject({
      results: [{ qid: '1', score: 2, reason: 'x' }],
    });

    const withBareBackslash = '{"results":[{"qid":"1","score":2,"reason":"y = kx \\\\ 1"}]}';
    expect(llm.extractJson(withBareBackslash)).toMatchObject({
      results: [{ qid: '1', score: 2 }],
    });
  });

  it('callChat 走注入的 transport，而不是直接请求网络', async () => {
    const llm = loadCore().llm;
    const calls: Array<Record<string, unknown>> = [];
    const transport = async (
      url: string,
      init: { body?: string },
      context: { config: any; label: string; attempt: number },
    ) => {
      calls.push({
        url,
        body: JSON.parse(String(init.body)),
        label: context.label,
        attempt: context.attempt,
        model: context.config.model,
      });
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: { role: 'assistant', content: '{"ok":true}' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };
    (globalThis as any).__NEUROMARK_WENYAN_TRANSPORT__ = transport;

    try {
      const result = await llm.callChat(
        {
          channel: 'custom',
          baseUrl: 'http://127.0.0.1:9/v1/',
          apiKey: 'test-key',
          model: 'test-model',
          timeoutMs: 5000,
          maxRetries: 0,
          concurrency: 1,
        },
        [{ role: 'user', content: 'hello' }],
        { label: 'bridge-test' },
      );

      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        url: 'http://127.0.0.1:9/v1/chat/completions',
        label: 'bridge-test',
        attempt: 0,
        model: 'test-model',
      });
      expect((calls[0].body as any).model).toBe('test-model');
      expect(result.content).toBe('{"ok":true}');
      expect(result.usage.total_tokens).toBe(7);
    } finally {
      delete (globalThis as any).__NEUROMARK_WENYAN_TRANSPORT__;
    }
  });
});

afterEach(() => {
  delete (globalThis as any).__NEUROMARK_WENYAN_TRANSPORT__;
});
