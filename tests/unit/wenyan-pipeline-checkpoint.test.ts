import { afterEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * 第十轮：pipeline.analyzeSheet 的抄录检查点语义。
 *
 * - 识别/抄录完成（含 reuseItems 仅补判分）后 `recognitionDone=true`；
 * - 识别完成、判分开始前 signal 已中止 → 返回 status='error' + error.code='PAUSED'
 *   且保留 items / raw / regionResults / 学生字段 / recognitionDone；
 * - 判分过程中被中止（ABORTED）同样保留抄录检查点；
 * - 正常路径行为不变。
 */

const require = createRequire(import.meta.url);
const coreEntry = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../packages/wenyan-core/index.cjs',
);
const core = require(coreEntry) as any;

type BridgeResolver = (
  label: string,
) => Record<string, unknown> | Promise<Record<string, unknown>>;

function installFakeBridge(
  resolve: BridgeResolver,
): Array<{ label: string }> {
  const calls: Array<{ label: string }> = [];
  (globalThis as any).__NEUROMARK_WENYAN_TRANSPORT__ = async (
    _url: string,
    _init: RequestInit,
    context: { label: string },
  ) => {
    calls.push({ label: context.label });
    const payload = await resolve(context.label);
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: { role: 'assistant', content: JSON.stringify(payload) },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };
  return calls;
}

const baseChannel = {
  channel: 'custom',
  baseUrl: 'http://127.0.0.1:8080/v1',
  apiKey: 'sk-test',
  model: 'grader-model',
  authType: 'bearer',
  timeoutMs: 30000,
  maxRetries: 0,
};

const grading = {
  questions: [
    {
      id: '37（1）',
      type: 'ai',
      points: 6,
      standard: '',
      rubric: { text: '' },
    },
  ],
  materials: {},
  notes: '',
  confidenceThreshold: 0.75,
  rounding: 0.5,
  subject: '历史',
  stage: '高一',
  memoryPrefix: '',
};

const recognitionSheet = {
  id: 'p-1',
  name: '陈逸涵(65分)1面',
  studentName: '陈逸涵',
  pageCount: 1,
  columnMode: 'region',
  regions: [
    {
      regionId: 'region-1',
      qid: '37（1）',
      pageIndex: 0,
      dataUrl: 'data:image/png;base64,AAAA',
    },
  ],
};

const RECOGNITION_PAYLOAD = {
  sheet: { student_name: '陈逸涵', student_id: 'S01' },
  results: [{ region: 1, answer: '作答内容', confidence: 0.9 }],
};

const reuseSheet = {
  id: 'p-2',
  name: '陈逸涵(65分)1面',
  studentName: '陈逸涵',
  pageCount: 1,
  regions: [],
  columnMode: 'region',
  reuseItems: [{ qid: '37（1）', answer: '沿用作答', confidence: 0.9 }],
  reuseSheet: { student_name: '陈逸涵', student_id: 'S01' },
  reuseRaw: '原始抄录',
  reuseRegionResults: [
    { regionIndex: 1, qid: '37（1）', answerLen: 4 },
  ],
};

describe('pipeline 抄录检查点（Round 10）', () => {
  afterEach(() => {
    delete (globalThis as any).__NEUROMARK_WENYAN_TRANSPORT__;
  });

  it('正常两段式：识别后 recognitionDone=true，判分与结果不变', async () => {
    const calls = installFakeBridge((label) => {
      if (label === '区域识别第1批') return RECOGNITION_PAYLOAD;
      if (label === '判分') {
        return { results: [{ qid: '37（1）', score: 4, reason: '要点基本齐全' }] };
      }
      throw new Error(`unexpected bridge call: ${label}`);
    });

    const result = await core.pipeline.analyzeSheet({
      sheet: recognitionSheet,
      channel: { ...baseChannel },
      grading,
      logger: () => undefined,
    });

    expect(result.status).toBe('done');
    expect(result.recognitionDone).toBe(true);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].answer).toBe('作答内容');
    expect(result.studentId).toBe('S01');
    expect(result.studentName).toBe('陈逸涵');
    expect(result.raw).toContain('作答内容');
    expect(result.regionResults).toHaveLength(1);
    expect(result.total).toBe(4);
    expect(calls.map((call) => call.label)).toEqual(['区域识别第1批', '判分']);
  });

  it('识别完成、判分前已中止：返回 PAUSED 且保留抄录检查点（不发起判分）', async () => {
    const controller = new AbortController();
    const calls = installFakeBridge((label) => {
      if (label === '区域识别第1批') {
        controller.abort();
        return RECOGNITION_PAYLOAD;
      }
      throw new Error(`判分不应被调用：${label}`);
    });

    const result = await core.pipeline.analyzeSheet({
      sheet: recognitionSheet,
      channel: { ...baseChannel },
      grading,
      logger: () => undefined,
      signal: controller.signal,
    });

    expect(calls.map((call) => call.label)).toEqual(['区域识别第1批']);
    expect(result.status).toBe('error');
    expect(result.error.code).toBe('PAUSED');
    expect(result.error.message).toBe('已暂停');
    expect(result.recognitionDone).toBe(true);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].answer).toBe('作答内容');
    expect(result.raw).toContain('作答内容');
    expect(result.regionResults).toHaveLength(1);
    expect(result.studentId).toBe('S01');
    expect(result.studentName).toBe('陈逸涵');
    expect(result.className).toBe('');
  });

  it('判分过程中被中止：error.code=ABORTED，但抄录/识别字段仍保留供保存检查点', async () => {
    const controller = new AbortController();
    installFakeBridge((label) => {
      if (label === '区域识别第1批') return RECOGNITION_PAYLOAD;
      if (label === '判分') {
        controller.abort();
        throw Object.assign(new Error('已取消'), { code: 'ABORTED' });
      }
      throw new Error(`unexpected bridge call: ${label}`);
    });

    const result = await core.pipeline.analyzeSheet({
      sheet: recognitionSheet,
      channel: { ...baseChannel },
      grading,
      logger: () => undefined,
      signal: controller.signal,
    });

    expect(result.status).toBe('error');
    expect(result.error.code).toBe('ABORTED');
    expect(result.recognitionDone).toBe(true);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].answer).toBe('作答内容');
    expect(result.raw).toContain('作答内容');
    expect(result.regionResults).toHaveLength(1);
    expect(result.studentName).toBe('陈逸涵');
  });

  it('reuseItems（仅补判分）：沿用抄录 recognitionDone=true，只发起判分', async () => {
    const calls = installFakeBridge((label) => {
      if (label === '判分') {
        return { results: [{ qid: '37（1）', score: 5, reason: '判分完成' }] };
      }
      throw new Error(`仅补判分不应发起识别：${label}`);
    });

    const result = await core.pipeline.analyzeSheet({
      sheet: reuseSheet,
      channel: { ...baseChannel },
      grading,
      logger: () => undefined,
    });

    expect(calls.map((call) => call.label)).toEqual(['判分']);
    expect(result.status).toBe('done');
    expect(result.recognitionDone).toBe(true);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].answer).toBe('沿用作答');
    expect(result.studentId).toBe('S01');
    expect(result.studentName).toBe('陈逸涵');
    expect(result.raw).toContain('原始抄录');
    expect(result.regionResults).toHaveLength(1);
    expect(result.regionResults[0].answerLen).toBe(4);
  });

  it('reuseItems 且进入判分前已中止：PAUSED 且不发起任何模型调用，抄录字段保留', async () => {
    const controller = new AbortController();
    controller.abort();
    const calls = installFakeBridge(() => {
      throw new Error('已中止时不应发起任何模型调用');
    });

    const result = await core.pipeline.analyzeSheet({
      sheet: reuseSheet,
      channel: { ...baseChannel },
      grading,
      logger: () => undefined,
      signal: controller.signal,
    });

    expect(calls).toHaveLength(0);
    expect(result.status).toBe('error');
    expect(result.error.code).toBe('PAUSED');
    expect(result.error.message).toBe('已暂停');
    expect(result.recognitionDone).toBe(true);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].answer).toBe('沿用作答');
    expect(result.raw).toBe('原始抄录');
    expect(result.regionResults).toHaveLength(1);
    expect(result.studentId).toBe('S01');
    expect(result.studentName).toBe('陈逸涵');
  });

  it('识别阶段就中止（识别无结果）：recognitionDone=false，不产生可落库检查点', async () => {
    const controller = new AbortController();
    installFakeBridge(() => {
      controller.abort();
      throw Object.assign(new Error('已取消'), { code: 'ABORTED' });
    });

    const result = await core.pipeline.analyzeSheet({
      sheet: recognitionSheet,
      channel: { ...baseChannel },
      grading,
      logger: () => undefined,
      signal: controller.signal,
    });

    expect(result.status).toBe('error');
    expect(result.error.code).toBe('ABORTED');
    expect(result.recognitionDone).toBe(false);
    expect(result.items).toEqual([]);
    expect(result.raw).toBe('');
  });
});
