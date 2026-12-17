import { afterEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import type { LlmClientOptions } from '@main/llm/llmClient';
import { LlmClient } from '@main/llm/llmClient';
import { ModelCallTracker } from '@main/llm/modelCallTracker';
import { resolveWenyanUsageContext } from '@main/wenyan/llmTransport';
import type { ResolvedModelSnapshot } from '@main/llm/types';

const require = createRequire(import.meta.url);
const coreEntry = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../packages/wenyan-core/index.cjs',
);
const core = require(coreEntry) as any;

const T0 = Date.parse('2026-12-16T10:00:00.000Z');
const ENGINE_MODEL = 'grader-model';

function makeSnapshot(overrides: Partial<ResolvedModelSnapshot> = {}): ResolvedModelSnapshot {
  return {
    role: 'grader',
    effectiveRole: 'grader',
    profile: {
      id: 'profile-1',
      providerId: 'prov-1',
      modelId: ENGINE_MODEL,
      alias: '主判分',
      contextLimit: 32768,
      defaultConcurrency: 2,
      timeoutMs: 180000,
      supportsVision: false,
      reasoningEffort: 'none',
      reasoningBudgetTokens: 0,
      extraBody: {},
      createdAt: '2026-12-15T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z',
    },
    provider: {
      id: 'prov-1',
      name: '本机 Strata',
      protocol: 'strata',
      baseUrl: 'http://127.0.0.1:8080/v1',
      authType: 'bearer',
      hasApiKey: true,
      apiKeyStorage: 'safeStorage',
      models: [],
      modelsFetchedAt: null,
      pricing: null,
      createdAt: '2026-12-15T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z',
    },
    apiKey: 'sk-test-secret',
    ...overrides,
  };
}

function completionResponse(usage = { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 }) {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      created: 1,
      model: ENGINE_MODEL,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: '{"ok":true}' },
          finish_reason: 'stop',
        },
      ],
      usage,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function makeSseResponse(usage: Record<string, unknown> | null = null) {
  const lines = [
    `data: ${JSON.stringify({
      id: 'chatcmpl-stream',
      choices: [{ index: 0, delta: { content: '判' }, finish_reason: null }],
    })}`,
    '',
  ];
  if (usage) {
    lines.push(
      `data: ${JSON.stringify({
        id: 'chatcmpl-stream',
        choices: [],
        usage,
      })}`,
      '',
    );
  }
  lines.push('data: [DONE]', '', '');
  return new Response(lines.join('\n'), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function makeChannel(snapshot: ResolvedModelSnapshot) {
  return {
    channel: 'custom',
    baseUrl: snapshot.provider.baseUrl,
    apiKey: snapshot.apiKey,
    model: snapshot.profile.modelId,
    authType: 'bearer',
    __neuromark: { role: 'grader', profileId: snapshot.profile.id },
    __neuromarkSnapshots: { primary: snapshot, byRole: { grader: snapshot } },
  } as any;
}

function makeClient(
  fetchImpl: any,
  options: {
    tracker?: ModelCallTracker;
    usageRecorder?: LlmClientOptions['usageRecorder'];
  } = {},
) {
  return new LlmClient({} as any, {
    fetchImpl,
    ...(options.tracker ? { callTracker: options.tracker } : {}),
    ...(options.usageRecorder ? { usageRecorder: options.usageRecorder } : {}),
  });
}

describe('Wenyan transport meta -> usage context', () => {
  it('maps paper/student/question meta and keeps an existing student name in paperLabel clean', () => {
    const context = resolveWenyanUsageContext('区域识别第1批', 'wenyan-vision', {
      paperId: '杜秋辰(67.50分)1面',
      paperLabel: '杜秋辰(67.50分)1面',
      studentName: '杜秋辰',
      questionId: '37（1）',
      questionLabel: '第37（1）题',
    });
    expect(context).toEqual({
      source: 'wenyan-vision',
      label: '区域识别第1批',
      paperId: '杜秋辰(67.50分)1面',
      paperLabel: '杜秋辰(67.50分)1面',
      questionId: '37（1）',
      questionLabel: '第37（1）题',
    });
  });

  it('appends a known student name when the paper label does not already contain it', () => {
    const context = resolveWenyanUsageContext('判分', 'wenyan-grading', {
      paperId: 'p-1',
      paperLabel: '1班-01',
      studentName: '杜秋辰',
      questionId: '37（1）、37（2）',
      questionLabel: '第37（1）、37（2）题',
    });
    expect(context.paperLabel).toBe('1班-01 · 杜秋辰');
    expect(context.paperId).toBe('p-1');
    expect(context.questionLabel).toBe('第37（1）、37（2）题');
  });

  it('falls back to studentName / derived question label and yields nulls for global calls', () => {
    expect(
      resolveWenyanUsageContext('判分', 'wenyan-grading', {
        studentName: '陈逸涵',
        questionId: '39',
      }),
    ).toMatchObject({
      paperId: null,
      paperLabel: '陈逸涵',
      questionId: '39',
      questionLabel: '第39题',
    });
    expect(resolveWenyanUsageContext('判分', 'wenyan-grading', undefined)).toEqual({
      source: 'wenyan-grading',
      label: '判分',
      paperId: null,
      paperLabel: null,
      questionId: null,
      questionLabel: null,
    });
    expect(resolveWenyanUsageContext('长期记忆管理', 'wenyan-rubric', {})).toEqual({
      source: 'wenyan-rubric',
      label: '长期记忆管理',
      paperId: null,
      paperLabel: null,
      questionId: null,
      questionLabel: null,
    });
  });
});

describe('pipeline usage meta helpers (wenyan-core)', () => {
  it('builds paper/student/question context from sheet + qids', () => {
    const meta = core.pipeline.buildUsageMeta(
      {
        id: '杜秋辰(67.50分)1面',
        name: '杜秋辰(67.50分)1面',
        studentName: '杜秋辰',
      },
      { qids: ['37（1）', '37（2）', '37（1）', '  '] },
    );
    expect(meta).toEqual({
      paperId: '杜秋辰(67.50分)1面',
      paperLabel: '杜秋辰(67.50分)1面',
      studentName: '杜秋辰',
      questionId: '37（1）、37（2）',
      questionLabel: '第37（1）、37（2）题',
    });
  });

  it('falls back to reuseSheet.student_name / paperId and omits empty fields', () => {
    expect(
      core.pipeline.buildUsageMeta({
        id: 'p-1',
        name: 'p-1',
        reuseSheet: { student_name: '张三' },
      }),
    ).toEqual({
      paperId: 'p-1',
      paperLabel: 'p-1',
      studentName: '张三',
    });
    expect(core.pipeline.buildUsageMeta({ id: 'p-2' })).toEqual({
      paperId: 'p-2',
      paperLabel: 'p-2',
    });
    expect(core.pipeline.buildUsageMeta({}, { qids: ['38（1）'] })).toEqual({
      questionId: '38（1）',
      questionLabel: '第38（1）题',
    });
    expect(core.pipeline.buildUsageMeta(null, {})).toEqual({});
  });

  it('formats single question and OMR block ranges', () => {
    expect(core.pipeline.usageQuestionLabel(['37（1）'])).toBe('第37（1）题');
    expect(core.pipeline.usageQuestionLabel([])).toBe('');
    expect(core.pipeline.usageQuestionId(['37（1）', '37（2）'])).toBe('37（1）、37（2）');

    const paper = { id: '杜秋辰(67.50分)1面', paperCode: '杜秋辰(67.50分)1面' };
    expect(core.pipeline.buildOmrUsageMeta(paper, 1, 5, { studentName: '杜秋辰' })).toEqual({
      paperId: '杜秋辰(67.50分)1面',
      paperLabel: '杜秋辰(67.50分)1面',
      studentName: '杜秋辰',
      questionId: '1-5',
      questionLabel: '第1–5题',
    });
    expect(core.pipeline.buildOmrUsageMeta(paper, 36, 1)).toEqual({
      paperId: '杜秋辰(67.50分)1面',
      paperLabel: '杜秋辰(67.50分)1面',
      questionId: '36',
      questionLabel: '第36题',
    });
  });
});

describe('LlmClient model-monitor tracking lifecycle', () => {
  it('tracks complete(): active while running, completed with context/tokens, then released', async () => {
    let clock = T0;
    const tracker = new ModelCallTracker({ now: () => clock });
    const snapshot = makeSnapshot();
    let seenActive = -1;
    const fetchImpl = vi.fn(async () => {
      seenActive = tracker.getActiveCalls().length;
      clock += 1500;
      return completionResponse({ prompt_tokens: 7982, completion_tokens: 2961, total_tokens: 10943 });
    });
    const client = makeClient(fetchImpl, { tracker });

    const result = await client.complete(snapshot, {
      messages: [{ role: 'user', content: '完整参考答案' }],
      maxRetries: 0,
      source: 'wenyan-reference',
      label: '从题目图片生成参考答案',
      paperId: 'p-1',
      paperLabel: '杜秋辰(67.50分)1面',
      questionId: '39',
      questionLabel: '第39题',
    });

    expect(result.content).toBe('{"ok":true}');
    expect(seenActive).toBe(1);
    expect(tracker.getActiveCalls()).toHaveLength(0);
    const recent = tracker.getRecentCalls();
    expect(recent).toHaveLength(1);
    expect(recent[0]).toMatchObject({
      status: 'completed',
      source: 'wenyan-reference',
      sourceLabel: '阅流 · 题目图片生成参考答案',
      label: '从题目图片生成参考答案',
      model: ENGINE_MODEL,
      providerName: '本机 Strata',
      role: 'grader',
      paperId: 'p-1',
      paperLabel: '杜秋辰(67.50分)1面',
      questionId: '39',
      questionLabel: '第39题',
      startedAt: new Date(T0).toISOString(),
      durationMs: 1500,
      inputTokens: 7982,
      outputTokens: 2961,
      cacheReadTokens: 0,
    });
  });

  it('tracks complete() without a source as diagnostic (connection test) and releases on failure', async () => {
    let clock = T0;
    const tracker = new ModelCallTracker({ now: () => clock });
    const snapshot = makeSnapshot();
    const fetchImpl = vi.fn(async () => {
      clock += 250;
      throw new Error('connect ECONNREFUSED 127.0.0.1:8080');
    });
    const client = makeClient(fetchImpl, { tracker });

    await expect(
      client.complete(snapshot, {
        messages: [{ role: 'user', content: '请只回复 ok。' }],
        maxRetries: 0,
      }),
    ).rejects.toBeTruthy();

    // Failure/cancellation must release the active entry and record it as failed.
    expect(tracker.getActiveCalls()).toHaveLength(0);
    const recent = tracker.getRecentCalls();
    expect(recent).toHaveLength(1);
    expect(recent[0]).toMatchObject({
      status: 'failed',
      source: 'diagnostic',
      sourceLabel: '连接测试/诊断',
      label: '连接测试/诊断',
      model: ENGINE_MODEL,
      durationMs: 250,
      inputTokens: null,
      outputTokens: null,
    });
  });

  it('tracks sendOnceForWenyan success with usage context and releases on HTTP errors', async () => {
    let clock = T0;
    const tracker = new ModelCallTracker({ now: () => clock });
    const snapshot = makeSnapshot();
    const usageRecorder = { recordUsage: vi.fn(async () => undefined) };
    const fetchImpl = vi.fn(async () => {
      clock += 200;
      return completionResponse({ prompt_tokens: 500, completion_tokens: 50, total_tokens: 550 });
    });
    const client = makeClient(fetchImpl, { tracker, usageRecorder });
    const channel = makeChannel(snapshot);

    const response = await client.sendOnceForWenyan({
      channel,
      url: 'http://127.0.0.1:8080/v1/chat/completions',
      init: { method: 'POST', body: JSON.stringify({ model: ENGINE_MODEL, messages: [] }) },
      usage: {
        source: 'wenyan-grading',
        label: '判分',
        paperId: 'p-1',
        paperLabel: '杜秋辰(67.50分)1面',
        questionId: '37（1）、37（2）',
        questionLabel: '第37（1）、37（2）题',
      },
      label: '判分',
    });
    expect(response.ok).toBe(true);
    expect(tracker.getActiveCalls()).toHaveLength(0);
    expect(tracker.getRecentCalls()[0]).toMatchObject({
      status: 'completed',
      source: 'wenyan-grading',
      sourceLabel: '阅流 · 主判分',
      label: '判分',
      paperId: 'p-1',
      questionId: '37（1）、37（2）',
      questionLabel: '第37（1）、37（2）题',
      inputTokens: 500,
      outputTokens: 50,
      cacheReadTokens: 0,
      durationMs: 200,
    });
    expect(usageRecorder.recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'wenyan-grading',
        label: '判分',
        paperId: 'p-1',
        paperLabel: '杜秋辰(67.50分)1面',
        questionId: '37（1）、37（2）',
        questionLabel: '第37（1）、37（2）题',
        providerId: 'prov-1',
        providerName: '本机 Strata',
        profileId: 'profile-1',
      }),
    );

    // HTTP failure (returned as Response, not thrown): failed + released, no usage row.
    usageRecorder.recordUsage.mockClear();
    const failingFetch = vi.fn(async () => {
      clock += 100;
      return new Response(JSON.stringify({ error: { message: 'boom' } }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const failingClient = makeClient(failingFetch, { tracker, usageRecorder });
    const failedResponse = await failingClient.sendOnceForWenyan({
      channel,
      url: 'http://127.0.0.1:8080/v1/chat/completions',
      init: { method: 'POST', body: JSON.stringify({ model: ENGINE_MODEL, messages: [] }) },
      usage: { source: 'wenyan-grading', label: '判分' },
      label: '判分',
    });
    expect(failedResponse.status).toBe(500);
    expect(tracker.getActiveCalls()).toHaveLength(0);
    const failedCall = tracker.getRecentCalls()[0];
    expect(failedCall).toMatchObject({
      status: 'failed',
      label: '判分',
      inputTokens: null,
      outputTokens: null,
    });
    expect(usageRecorder.recordUsage).not.toHaveBeenCalled();
  });

  it('releases the active call when a streamed SSE response is cancelled mid-flight', async () => {
    let clock = T0;
    const tracker = new ModelCallTracker({ now: () => clock });
    const snapshot = makeSnapshot();
    const usageRecorder = { recordUsage: vi.fn(async () => undefined) };
    const fetchImpl = vi.fn(async () => makeSseResponse());
    const client = makeClient(fetchImpl, { tracker, usageRecorder });
    const channel = makeChannel(snapshot);

    const response = await client.sendOnceForWenyan({
      channel,
      url: 'http://127.0.0.1:8080/v1/chat/completions',
      init: {
        method: 'POST',
        body: JSON.stringify({ model: ENGINE_MODEL, stream: true, messages: [] }),
      },
      usage: { source: 'wenyan-vision', label: '区域识别第1批', paperId: 'p-1' },
      label: '区域识别第1批',
    });

    // In-flight while the consumer has not finished reading the stream.
    expect(tracker.getActiveCalls()).toHaveLength(1);
    expect(tracker.getActiveCalls()[0]).toMatchObject({
      status: 'running',
      label: '区域识别第1批',
      paperId: 'p-1',
    });

    clock += 300;
    await response.body?.cancel('teacher cancelled the job');

    // Cancellation releases the active call and records it as failed.
    expect(tracker.getActiveCalls()).toHaveLength(0);
    const recent = tracker.getRecentCalls();
    expect(recent).toHaveLength(1);
    expect(recent[0]).toMatchObject({
      status: 'failed',
      source: 'wenyan-vision',
      label: '区域识别第1批',
      durationMs: 300,
      inputTokens: null,
      outputTokens: null,
    });
    expect(usageRecorder.recordUsage).not.toHaveBeenCalled();
  });

  it('completes an SSE call with parsed usage only after the stream is consumed', async () => {
    let clock = T0;
    const tracker = new ModelCallTracker({ now: () => clock });
    const snapshot = makeSnapshot();
    const usageRecorder = { recordUsage: vi.fn(async () => undefined) };
    const fetchImpl = vi.fn(async () => makeSseResponse({
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
    }));
    const client = makeClient(fetchImpl, { tracker, usageRecorder });
    const channel = makeChannel(snapshot);

    const response = await client.sendOnceForWenyan({
      channel,
      url: 'http://127.0.0.1:8080/v1/chat/completions',
      init: {
        method: 'POST',
        body: JSON.stringify({ model: ENGINE_MODEL, stream: true, messages: [] }),
      },
      usage: {
        source: 'wenyan-grading',
        label: '判分',
        paperId: 'p-1',
        paperLabel: '杜秋辰(67.50分)1面',
        questionId: '37（1）',
        questionLabel: '第37（1）题',
      },
      label: '判分',
    });
    expect(tracker.getActiveCalls()).toHaveLength(1);

    clock += 700;
    const text = await response.text();
    expect(text).toContain('[DONE]');

    expect(tracker.getActiveCalls()).toHaveLength(0);
    expect(tracker.getRecentCalls()[0]).toMatchObject({
      status: 'completed',
      inputTokens: 100,
      outputTokens: 20,
      durationMs: 700,
    });
    expect(usageRecorder.recordUsage).toHaveBeenCalledTimes(1);
    expect(usageRecorder.recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'wenyan-grading',
        paperId: 'p-1',
        questionId: '37（1）',
        questionLabel: '第37（1）题',
        usage: expect.objectContaining({ inputTokens: 100, outputTokens: 20 }),
      }),
    );
  });

  it('tracks probes that omit usage as diagnostic (no usage row) and still releases', async () => {
    let clock = T0;
    const tracker = new ModelCallTracker({ now: () => clock });
    const snapshot = makeSnapshot();
    const usageRecorder = { recordUsage: vi.fn(async () => undefined) };
    const fetchImpl = vi.fn(async () => {
      clock += 100;
      return completionResponse();
    });
    const client = makeClient(fetchImpl, { tracker, usageRecorder });
    const channel = makeChannel(snapshot);

    await client.sendOnceForWenyan({
      channel,
      url: 'http://127.0.0.1:8080/v1/chat/completions',
      init: { method: 'POST', body: JSON.stringify({ model: ENGINE_MODEL, messages: [] }) },
      label: 'test',
    });

    expect(tracker.getActiveCalls()).toHaveLength(0);
    expect(tracker.getRecentCalls()[0]).toMatchObject({
      status: 'completed',
      source: 'diagnostic',
      sourceLabel: '连接测试/诊断',
      label: 'test',
      inputTokens: null,
      outputTokens: null,
      durationMs: 100,
    });
    expect(usageRecorder.recordUsage).not.toHaveBeenCalled();
  });
});

describe('pipeline call-site meta wiring (analyzeSheet -> bridge)', () => {
  afterEach(() => {
    delete (globalThis as any).__NEUROMARK_WENYAN_TRANSPORT__;
  });

  function installFakeBridge(
    resolve: (label: string) => Record<string, unknown>,
  ): Array<{ label: string; meta: any; role?: string }> {
    const calls: Array<{ label: string; meta: any; role?: string }> = [];
    (globalThis as any).__NEUROMARK_WENYAN_TRANSPORT__ = async (
      _url: string,
      _init: RequestInit,
      context: { label: string; meta?: unknown; role?: string },
    ) => {
      calls.push({ label: context.label, meta: context.meta, role: context.role });
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: JSON.stringify(resolve(context.label)),
              },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 20,
            total_tokens: 120,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };
    return calls;
  }

  const sheet = {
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
  const baseChannel = {
    channel: 'custom',
    baseUrl: 'http://127.0.0.1:8080/v1',
    apiKey: 'sk-test',
    model: 'grader-model',
    authType: 'bearer',
    timeoutMs: 30000,
    maxRetries: 0,
  };

  it('single-pass mode: 区域识别第1批 carries paper/student and the batch question ids', async () => {
    const calls = installFakeBridge((label) => {
      if (label === '区域识别第1批') {
        return {
          sheet: { student_name: '陈逸涵' },
          results: [{ region: 1, answer: '作答内容', confidence: 0.9 }],
          grades: [{ qid: '37（1）', score: 4, reason: '要点基本齐全' }],
        };
      }
      return { results: [] };
    });

    const result = await core.pipeline.analyzeSheet({
      sheet,
      channel: { ...baseChannel, passMode: 'single' },
      grading,
      logger: () => undefined,
    });

    expect(result.status).toBe('done');
    expect(calls.map((call) => call.label)).toEqual(['区域识别第1批']);
    // 单次调用合并（识别+判分同一次请求）必须走判分模型，不能被 label 前缀带去 vision。
    expect(calls[0].role).toBe('grader');
    expect(calls[0].meta).toEqual({
      paperId: 'p-1',
      paperLabel: '陈逸涵(65分)1面',
      studentName: '陈逸涵',
      questionId: '37（1）',
      questionLabel: '第37（1）题',
    });
  });

  it('two-pass mode: 判分 + 复评 calls carry the paper/student and the graded question ids', async () => {
    const calls = installFakeBridge((label) => {
      if (label === '复评') {
        return { results: [{ qid: '37（1）', score: 4, reason: '复评一致' }] };
      }
      if (label === '判分') {
        return { results: [{ qid: '37（1）', score: 4, reason: '要点基本齐全' }] };
      }
      return {
        results: [{ region: 1, answer: '作答内容', confidence: 0.9 }],
      };
    });

    const result = await core.pipeline.analyzeSheet({
      sheet,
      channel: { ...baseChannel, reviewMode: 'strict' },
      grading,
      logger: () => undefined,
    });

    expect(result.status).toBe('done');
    expect(calls.map((call) => call.label)).toEqual([
      '区域识别第1批',
      '判分',
      '复评',
    ]);
    // 两遍判分：区域识别不显式指定 role（由 label 默认路由到 vision），判分/复评走主判分。
    expect(calls[0].role).toBeUndefined();
    expect(calls[1].role).toBeUndefined();
    expect(calls[2].role).toBeUndefined();
    for (const call of calls) {
      expect(call.meta).toEqual({
        paperId: 'p-1',
        paperLabel: '陈逸涵(65分)1面',
        studentName: '陈逸涵',
        questionId: '37（1）',
        questionLabel: '第37（1）题',
      });
    }
  });
});
