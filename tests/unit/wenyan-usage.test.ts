import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import Database from 'better-sqlite3';
import type { LlmPricingSettings } from '@preload/contracts';
import type { LlmUsageSink } from '@main/llm/types';

const { state } = vi.hoisted(() => ({
  state: { db: null as any },
}));

vi.mock('@main/database/client', () => ({
  getDatabase: () => state.db,
}));

import { LlmUsageService } from '@main/services/llmUsageService';
import { LlmClient } from '@main/llm/llmClient';
import { ModelRegistry } from '@main/llm/registry';
import { SecretStore } from '@main/llm/secrets';
import { buildWenyanChannel } from '@main/wenyan/channels';
import {
  createWenyanTransport,
  resolveWenyanUsageSource,
  setWenyanTransport,
} from '@main/wenyan/llmTransport';
import { ensureLlmUsageSchema } from '@main/database/usageSchema';
import { FakeSafeStorage, createModelTestContext } from './model-test-helpers';

const require = createRequire(import.meta.url);
const coreEntry = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../packages/wenyan-core/index.cjs',
);

const CNY_PRICING: LlmPricingSettings = {
  currency: 'CNY',
  inputPerMillion: 2,
  outputPerMillion: 12,
  cacheReadPerMillion: 0.2,
  cacheWritePerMillion: 0,
  reasoningPerMillion: 0,
};

const USD_PRICING: LlmPricingSettings = {
  currency: 'USD',
  inputPerMillion: 1,
  outputPerMillion: 2,
  cacheReadPerMillion: 0,
  cacheWritePerMillion: 0,
  reasoningPerMillion: 0,
};

const USAGE_BY_MODEL: Record<string, Record<string, unknown>> = {
  'grader-model': {
    prompt_tokens: 1000,
    completion_tokens: 200,
    total_tokens: 1200,
    prompt_tokens_details: { cached_tokens: 100 },
  },
  'vision-model': {
    prompt_tokens: 2000,
    completion_tokens: 100,
    total_tokens: 2100,
  },
  'omr-model': {
    prompt_tokens: 500,
    completion_tokens: 50,
    total_tokens: 550,
  },
  'rubric-model': {
    prompt_tokens: 300,
    completion_tokens: 100,
    total_tokens: 400,
  },
};

function completionResponseFor(model: string, content = '{"ok":true}') {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: { role: 'assistant', content },
          finish_reason: 'stop',
        },
      ],
      usage: USAGE_BY_MODEL[model] ?? {
        prompt_tokens: 1,
        completion_tokens: 1,
        total_tokens: 2,
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function modelAwareFetch() {
  return vi.fn(async (_url: any, init: any) => {
    const body = JSON.parse(String(init.body));
    return completionResponseFor(String(body.model));
  });
}

function countRecords(connection: any): number {
  return (
    connection
      .prepare('SELECT COUNT(*) AS count FROM llm_usage_records')
      .get() as { count: number }
  ).count;
}

function createFixture(
  fetchImpl: any,
  options: { repair?: boolean } = {},
) {
  const context = createModelTestContext();
  ensureLlmUsageSchema(context.connection);
  state.db = context.db;
  const core = require(coreEntry) as any;
  let sequence = 0;
  const registry = new ModelRegistry(
    context.db,
    new SecretStore(new FakeSafeStorage()),
    {
      idFactory: () => `id-${++sequence}`,
      now: () => '2026-12-16T12:00:00.000Z',
    },
  );
  const saveProvider = (
    name: string,
    baseUrl: string,
    authType: 'bearer' | 'none',
    apiKey: string | undefined,
    pricing: LlmPricingSettings | null,
  ) => {
    const saved = registry.saveProvider({
      name,
      protocol: authType === 'bearer' ? 'strata' : 'openai-compatible',
      baseUrl,
      authType,
      ...(apiKey ? { apiKey } : {}),
      pricing,
    });
    return saved.providers.find((item) => item.name === name)!;
  };
  const mainProvider = saveProvider(
    '主供应商',
    'http://127.0.0.1:8080/v1',
    'bearer',
    'sk-main-secret',
    CNY_PRICING,
  );
  const visionProvider = saveProvider(
    '视觉供应商',
    'http://127.0.0.1:8081/v1',
    'bearer',
    'sk-vision-secret',
    USD_PRICING,
  );
  const unpricedProvider = saveProvider(
    '未设价供应商',
    'http://127.0.0.1:8082/v1',
    'none',
    undefined,
    null,
  );

  const saveProfile = (
    providerId: string,
    modelId: string,
    alias: string,
    supportsVision = false,
  ) =>
    registry.saveProfile({
      providerId,
      modelId,
      alias,
      contextLimit: 32768,
      defaultConcurrency: 2,
      timeoutMs: 180000,
      supportsVision,
      reasoningEffort: 'none',
      extraBody: {},
    }).profiles.find((item) => item.modelId === modelId)!;

  const graderProfile = saveProfile(mainProvider.id, 'grader-model', '主判分');
  const visionProfile = saveProfile(
    visionProvider.id,
    'vision-model',
    '视觉识别',
    true,
  );
  const omrProfile = saveProfile(mainProvider.id, 'omr-model', '机读题号');
  const rubricProfile = saveProfile(
    unpricedProvider.id,
    'rubric-model',
    '细则助手',
  );
  registry.setRoleBinding('grader', graderProfile.id);
  registry.setRoleBinding('vision', visionProfile.id);
  registry.setRoleBinding('omr_qid', omrProfile.id);
  registry.setRoleBinding('rubric_assistant', rubricProfile.id);

  const usage = new LlmUsageService();
  const client = new LlmClient(registry, {
    fetchImpl,
    usageRecorder: usage,
  });
  const transport = createWenyanTransport(
    client,
    core.llm.LlmError,
    options.repair
      ? {
          repairJson: (text: string) =>
            core.llm.extractJson?.(text, { repairBareQuotes: true }) ?? null,
        }
      : {},
  );
  setWenyanTransport(transport);

  return {
    ...context,
    core,
    registry,
    usage,
    client,
    transport,
    mainProvider,
    visionProvider,
    unpricedProvider,
    graderProfile,
    visionProfile,
    omrProfile,
    rubricProfile,
  };
}

afterEach(() => {
  delete (globalThis as any).__NEUROMARK_WENYAN_TRANSPORT__;
});

beforeEach(() => {
  state.db = null;
});

describe('wenyan usage source mapping', () => {
  it.each([
    ['判分', undefined, 'wenyan-grading'],
    ['判分·第16题', undefined, 'wenyan-grading'],
    ['扣分·第 16 题', undefined, 'wenyan-grading'],
    ['复评', undefined, 'wenyan-grading'],
    ['仲裁', undefined, 'wenyan-grading'],
    ['参考答案', undefined, 'wenyan-rubric'],
    ['知识点标签', undefined, 'wenyan-knowledge'],
    ['题号识别', undefined, 'wenyan-omr'],
    ['手写答案表', undefined, 'wenyan-omr'],
    ['机读定位', undefined, 'wenyan-omr'],
    ['区域识别第1批', undefined, 'wenyan-vision'],
    // 单次调用合并：显式 role=grader 的“区域识别”请求其实是识别+判分合并调用，归主判分。
    ['区域识别第1批', 'grader', 'wenyan-grading'],
    ['区域识别第1批', 'vision', 'wenyan-vision'],
    ['单图抄录 区域0', undefined, 'wenyan-vision'],
    ['单图抄录 身份信息', undefined, 'wenyan-vision'],
    ['从题目图片生成参考答案', undefined, 'wenyan-reference'],
    ['题目图片生成参考答案', undefined, 'wenyan-reference'],
    ['test', undefined, null],
  ] as const)('maps label %s to %s', (label, role, expected) => {
    expect(resolveWenyanUsageSource(label, role as any)).toBe(expected);
  });

  it('falls back to the channel/role for unlabeled upstream calls', () => {
    expect(resolveWenyanUsageSource('llm', 'rubric_assistant')).toBe(
      'wenyan-rubric',
    );
    expect(resolveWenyanUsageSource('llm', 'grader')).toBe('wenyan-grading');
    expect(resolveWenyanUsageSource('llm', 'vision')).toBe('wenyan-vision');
    expect(resolveWenyanUsageSource('llm', 'omr_qid')).toBe('wenyan-omr');
    expect(resolveWenyanUsageSource('', undefined)).toBe('wenyan-grading');
  });
});

describe('wenyan usage capture through the unified LlmClient', () => {
  it('records exactly one row per successful grading call with provider/profile/cost metadata', async () => {
    const fetchImpl = modelAwareFetch();
    const fixture = createFixture(fetchImpl);
    const channel = buildWenyanChannel(fixture.registry, 'grader', {
      maxRetries: 0,
    });

    const result = await fixture.core.llm.callChat(
      channel,
      [{ role: 'user', content: '判分' }],
      { label: '判分', maxRetries: 0 },
    );

    expect(result.content).toBe('{"ok":true}');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(countRecords(fixture.connection)).toBe(1);

    const page = await fixture.usage.getRecordPage();
    expect(page.total).toBe(1);
    expect(page.records[0]).toMatchObject({
      source: 'wenyan-grading',
      sourceLabel: '阅流 · 主判分',
      label: '判分',
      model: 'grader-model',
      providerId: fixture.mainProvider.id,
      providerName: '主供应商',
      profileId: fixture.graderProfile.id,
      hasPricing: true,
      pricing: CNY_PRICING,
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 100,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 1200,
      // Round 8: the bridge attempt's measured elapsed time is persisted.
      durationMs: expect.any(Number),
      // Token billing: no electricity energy estimate.
      estimatedEnergyKwh: null,
      // 0.9M*2 + 0.2M*12 + 0.1M*0.2 = 0.0018 + 0.0024 + 0.00002 = 0.00422
      estimatedCost: 0.00422,
    });
  });

  it('maps labels to source buckets and attributes each call to its role snapshot provider', async () => {
    const fetchImpl = modelAwareFetch();
    const fixture = createFixture(fetchImpl);
    const graderChannel = buildWenyanChannel(fixture.registry, 'grader', {
      maxRetries: 0,
    });
    const rubricChannel = buildWenyanChannel(
      fixture.registry,
      'rubric_assistant',
      { maxRetries: 0 },
    );
    const omrChannel = buildWenyanChannel(fixture.registry, 'omr_qid', {
      maxRetries: 0,
    });
    const call = (channel: any, label: string) =>
      fixture.core.llm.callChat(
        channel,
        [{ role: 'user', content: label }],
        { label, maxRetries: 0 },
      );

    await call(graderChannel, '判分·第16题'); // grading, provider 1
    await call(graderChannel, '扣分·第 16 题'); // grading, provider 1
    await call(graderChannel, '区域识别第1批'); // vision role -> provider 2 (USD)
    await call(rubricChannel, '参考答案'); // rubric, unpriced provider 3
    await call(rubricChannel, '知识点标签'); // knowledge, unpriced provider 3
    await call(omrChannel, '题号识别'); // omr, provider 1

    expect(fetchImpl).toHaveBeenCalledTimes(6);
    expect(countRecords(fixture.connection)).toBe(6);

    const page = await fixture.usage.getRecordPage(1, 50);
    expect(page.total).toBe(6);
    const byLabel = new Map(page.records.map((record) => [record.label, record]));

    expect(byLabel.get('判分·第16题')).toMatchObject({
      source: 'wenyan-grading',
      model: 'grader-model',
      providerId: fixture.mainProvider.id,
      profileId: fixture.graderProfile.id,
      estimatedCost: 0.00422,
    });
    expect(byLabel.get('扣分·第 16 题')).toMatchObject({
      source: 'wenyan-grading',
      model: 'grader-model',
      providerId: fixture.mainProvider.id,
      estimatedCost: 0.00422,
    });
    // OCR labels use the vision role snapshot, which lives on another provider
    // with its own currency/price table.
    expect(byLabel.get('区域识别第1批')).toMatchObject({
      source: 'wenyan-vision',
      sourceLabel: '阅流 · 视觉识别',
      model: 'vision-model',
      providerId: fixture.visionProvider.id,
      providerName: '视觉供应商',
      profileId: fixture.visionProfile.id,
      hasPricing: true,
      pricing: USD_PRICING,
      // 2000*1/1e6 + 100*2/1e6 = 0.002 + 0.0002
      estimatedCost: 0.0022,
    });
    expect(byLabel.get('参考答案')).toMatchObject({
      source: 'wenyan-rubric',
      label: '参考答案',
      model: 'rubric-model',
      providerId: fixture.unpricedProvider.id,
      profileId: fixture.rubricProfile.id,
      hasPricing: false,
      pricing: null,
      estimatedCost: 0,
    });
    expect(byLabel.get('知识点标签')).toMatchObject({
      source: 'wenyan-knowledge',
      sourceLabel: '阅流 · 知识点标注',
      model: 'rubric-model',
      hasPricing: false,
      estimatedCost: 0,
    });
    expect(byLabel.get('题号识别')).toMatchObject({
      source: 'wenyan-omr',
      sourceLabel: '阅流 · 机读与题号',
      model: 'omr-model',
      providerId: fixture.mainProvider.id,
      profileId: fixture.omrProfile.id,
      // 500*2/1e6 + 50*12/1e6 = 0.001 + 0.0006
      estimatedCost: 0.0016,
    });

    const summary = await fixture.usage.getSummary();
    expect(summary).toMatchObject({
      requestCount: 6,
      pricedRequestCount: 4,
      unpricedRequestCount: 2,
      estimatedCostByCurrency: {
        CNY: 0.01004, // 0.00422 * 2 + 0.0016
        USD: 0.0022,
      },
      estimatedCost: 0.01224,
    });
    const breakdownSources = summary.breakdown.map((item) => item.source);
    expect(breakdownSources.slice(0, 3)).toEqual([
      'wenyan-grading',
      'wenyan-vision',
      'wenyan-omr',
    ]);
    expect(new Set(breakdownSources.slice(3))).toEqual(
      new Set(['wenyan-rubric', 'wenyan-knowledge']),
    );
  });

  it('records rubric usage while still repairing fenced JSON from the non-stream clone path', async () => {
    const malformed =
      '```json\n{"items":[{"qid":"16","standard":"最小值2","rubric":"说明"当x=1时"取得最小值，得3分。","note":""}]}\n```';
    const fetchImpl = vi.fn(async () =>
      completionResponseFor('rubric-model', malformed),
    );
    const fixture = createFixture(fetchImpl, { repair: true });
    const channel = buildWenyanChannel(fixture.registry, 'rubric_assistant', {
      maxRetries: 0,
    });

    const result = await fixture.core.reference.generateReferenceRubrics({
      channel,
      questions: [
        {
          id: '16',
          label: '二次函数最小值',
          type: 'ai',
          points: 10,
          standard: '',
          rubric: { text: '' },
        },
      ],
      referenceText: '16. 最小值为 2。',
      subject: '数学',
      stage: '高一',
    });

    expect(result.items).toHaveLength(1);
    expect(result.items[0].qid).toBe('16');
    expect(String(result.items[0].rubric)).toContain('当x=1时');
    // The clone read must not consume the body that repairRubricResponse needs.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(countRecords(fixture.connection)).toBe(1);
    const page = await fixture.usage.getRecordPage();
    expect(page.records[0]).toMatchObject({
      source: 'wenyan-rubric',
      sourceLabel: '阅流 · 细则/参考答案',
      label: '参考答案',
      model: 'rubric-model',
      providerId: fixture.unpricedProvider.id,
      providerName: '未设价供应商',
      profileId: fixture.rubricProfile.id,
      inputTokens: 300,
      outputTokens: 100,
      hasPricing: false,
      estimatedCost: 0,
    });
  });

  it('does not record upstream connectivity probes (label "test")', async () => {
    const fetchImpl = modelAwareFetch();
    const fixture = createFixture(fetchImpl);
    const channel = buildWenyanChannel(fixture.registry, 'grader', {
      maxRetries: 0,
    });

    const result = await fixture.core.llm.testConnection(channel);

    expect(result.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(countRecords(fixture.connection)).toBe(0);
  });

  it('records only the successful attempt when upstream retries a transient failure', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'server boom' } }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockImplementation(async (_url: any, init: any) => {
        const body = JSON.parse(String(init.body));
        return completionResponseFor(String(body.model));
      });
    const fixture = createFixture(fetchImpl);
    const channel = buildWenyanChannel(fixture.registry, 'grader', {
      maxRetries: 1,
    });

    const result = await fixture.core.llm.callChat(
      { ...channel, policy: { retryDelayMs: 1 } },
      [{ role: 'user', content: '判分' }],
      { label: '判分', maxRetries: 1 },
    );

    expect(result.content).toBe('{"ok":true}');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(countRecords(fixture.connection)).toBe(1);
    const page = await fixture.usage.getRecordPage();
    expect(page.records[0]).toMatchObject({
      source: 'wenyan-grading',
      estimatedCost: 0.00422,
    });
  });

  it('records SSE usage only after the stream is consumed and preserves the body', async () => {
    const sseBody = [
      `data: ${JSON.stringify({
        id: 'chatcmpl-stream',
        choices: [{ index: 0, delta: { content: '判' }, finish_reason: null }],
      })}`,
      '',
      `data: ${JSON.stringify({
        id: 'chatcmpl-stream',
        choices: [{ index: 0, delta: { content: '分' }, finish_reason: 'stop' }],
      })}`,
      '',
      `data: ${JSON.stringify({
        id: 'chatcmpl-stream',
        choices: [],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          total_tokens: 120,
        },
      })}`,
      '',
      'data: [DONE]',
      '',
      '',
    ].join('\n');
    const fetchImpl = vi.fn(async () => {
      return new Response(sseBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    const fixture = createFixture(fetchImpl);
    const channel = buildWenyanChannel(fixture.registry, 'grader', {
      maxRetries: 0,
    });

    const response = await fixture.transport(
      'http://127.0.0.1:8080/v1/chat/completions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          stream: true,
          messages: [{ role: 'user', content: '判分' }],
        }),
      },
      { config: channel, label: '判分', attempt: 0 },
    );

    // Usage must not be recorded before the consumer reads the stream.
    expect(countRecords(fixture.connection)).toBe(0);

    const text = await response.text();
    expect(text).toBe(sseBody);
    expect(countRecords(fixture.connection)).toBe(1);

    const page = await fixture.usage.getRecordPage();
    expect(page.records[0]).toMatchObject({
      source: 'wenyan-grading',
      label: '判分',
      model: 'grader-model',
      providerId: fixture.mainProvider.id,
      profileId: fixture.graderProfile.id,
      hasPricing: true,
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      // 100*2/1e6 + 20*12/1e6 = 0.0002 + 0.00024
      estimatedCost: 0.00044,
    });
  });

  it('records "从题目图片生成参考答案" via LlmClient.complete with source wenyan-reference', async () => {
    const fetchImpl = modelAwareFetch();
    const fixture = createFixture(fetchImpl);
    const snapshot = fixture.registry.resolveProfile(fixture.graderProfile.id);

    const result = await fixture.client.complete(snapshot, {
      messages: [{ role: 'user', content: '根据题目图片生成参考答案' }],
      maxRetries: 0,
      source: 'wenyan-reference',
      label: '从题目图片生成参考答案',
    });
    expect(result.content).toBe('{"ok":true}');
    expect(result.usage).toMatchObject({ inputTokens: 1000, outputTokens: 200 });

    // Without an explicit label the source label is used.
    await fixture.client.complete(snapshot, {
      messages: [{ role: 'user', content: '根据题目图片生成参考答案' }],
      maxRetries: 0,
      source: 'wenyan-reference',
    });
    // No source => diagnostics/connection test, not recorded.
    await fixture.client.complete(snapshot, {
      messages: [{ role: 'user', content: '请只回复 ok。' }],
      maxRetries: 0,
    });

    expect(countRecords(fixture.connection)).toBe(2);
    const page = await fixture.usage.getRecordPage(1, 50);
    const first = page.records.find(
      (record) => record.label === '从题目图片生成参考答案',
    );
    const latest = page.records.find(
      (record) => record.label === '阅流 · 题目图片生成参考答案',
    );
    expect(first).toMatchObject({
      source: 'wenyan-reference',
      sourceLabel: '阅流 · 题目图片生成参考答案',
      label: '从题目图片生成参考答案',
      model: 'grader-model',
      providerId: fixture.mainProvider.id,
      providerName: '主供应商',
      profileId: fixture.graderProfile.id,
      hasPricing: true,
      estimatedCost: 0.00422,
    });
    expect(latest).toMatchObject({
      source: 'wenyan-reference',
      sourceLabel: '阅流 · 题目图片生成参考答案',
      label: '阅流 · 题目图片生成参考答案',
      providerId: fixture.mainProvider.id,
      profileId: fixture.graderProfile.id,
      estimatedCost: 0.00422,
    });
  });

  it('never fails a model call when usage persistence throws', async () => {
    const fetchImpl = modelAwareFetch();
    const fixture = createFixture(fetchImpl);
    const failingSink: LlmUsageSink = {
      recordUsage: vi.fn(async () => {
        throw new Error('usage db down');
      }),
    };
    const client = new LlmClient(fixture.registry, {
      fetchImpl,
      usageRecorder: failingSink,
    });
    const snapshot = fixture.registry.resolveProfile(fixture.graderProfile.id);

    const result = await client.complete(snapshot, {
      messages: [{ role: 'user', content: 'hi' }],
      maxRetries: 0,
      source: 'wenyan-reference',
    });

    expect(result.content).toBe('{"ok":true}');
    expect(failingSink.recordUsage).toHaveBeenCalledTimes(1);
  });
});

describe('round 7: paper/student/question usage context', () => {
  it('migrates a legacy llm_usage_records table by adding the context columns', () => {
    const connection = new Database(':memory:');
    connection.exec(`
      CREATE TABLE llm_usage_records (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        label TEXT NOT NULL,
        model TEXT NOT NULL,
        provider_id TEXT,
        provider_name TEXT,
        profile_id TEXT,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        reasoning_tokens INTEGER NOT NULL,
        total_tokens INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    ensureLlmUsageSchema(connection);
    const columns = (
      connection.prepare('PRAGMA table_info(llm_usage_records)').all() as Array<{
        name: string;
      }>
    ).map((column) => column.name);
    expect(columns).toEqual(
      expect.arrayContaining([
        'paper_id',
        'paper_label',
        'question_id',
        'question_label',
        'provider_id',
        'provider_name',
        'profile_id',
      ]),
    );
    // Migration is idempotent: calling it again must not fail or duplicate columns.
    expect(() => ensureLlmUsageSchema(connection)).not.toThrow();
    connection.close();
  });

  it('records Wenyan bridge meta as paper/student/question context and maps studentName only when needed', async () => {
    const fetchImpl = modelAwareFetch();
    const fixture = createFixture(fetchImpl);
    const channel = buildWenyanChannel(fixture.registry, 'grader', {
      maxRetries: 0,
    });
    const call = (opts: Record<string, unknown>, label = '判分') =>
      fixture.core.llm.callChat(
        channel,
        [{ role: 'user', content: label }],
        { label, maxRetries: 0, ...opts },
      );

    // Real paperCode already contains the student name -> label stays clean.
    await call({
      meta: {
        paperId: '杜秋辰(67.50分)1面',
        paperLabel: '杜秋辰(67.50分)1面',
        studentName: '杜秋辰',
        questionId: '37（1）',
        questionLabel: '第37（1）题',
      },
    });
    // Generic paper code -> student name appended with ` · `.
    await call({
      meta: {
        paperId: 'p-2',
        paperLabel: '1班-02',
        studentName: '陈逸涵',
        questionId: '37（1）、37（2）',
        questionLabel: '第37（1）、37（2）题',
      },
    });
    // No explicit paperLabel -> fall back to paperId and append the student name;
    // questionLabel is derived from questionId when only the qid is supplied.
    await call({
      meta: { paperId: 'p-3', studentName: '严禹涵', questionId: '39' },
    });
    // Channel-level fallback meta (used by OMR/qid/locate helpers that do not
    // pass opts.meta): carried on channel.__neuromarkMeta.
    const channelWithMeta = {
      ...channel,
      __neuromarkMeta: {
        paperId: 'p-4',
        paperLabel: 'p-4',
        studentName: '张三',
        questionId: '1-5',
        questionLabel: '第1–5题',
      },
    };
    await fixture.core.llm.callChat(
      channelWithMeta,
      [{ role: 'user', content: '机读定位' }],
      { label: '机读定位', maxRetries: 0 },
    );

    // Direct recordUsage: blank context is normalized to null; questionLabel kept.
    await fixture.usage.recordUsage({
      source: 'wenyan-rubric',
      label: '长期记忆管理',
      model: 'rubric-model',
      paperId: '   ',
      paperLabel: '',
      questionId: null,
      questionLabel: '长期记忆',
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 15,
      },
    });

    const page = await fixture.usage.getRecordPage(1, 50);
    expect(page.total).toBe(5);
    const byPaper = new Map(
      page.records
        .filter((record) => record.paperId)
        .map((record) => [record.paperId, record]),
    );

    expect(byPaper.get('杜秋辰(67.50分)1面')).toMatchObject({
      source: 'wenyan-grading',
      label: '判分',
      paperId: '杜秋辰(67.50分)1面',
      paperLabel: '杜秋辰(67.50分)1面',
      questionId: '37（1）',
      questionLabel: '第37（1）题',
    });
    expect(byPaper.get('p-2')).toMatchObject({
      paperLabel: '1班-02 · 陈逸涵',
      questionId: '37（1）、37（2）',
      questionLabel: '第37（1）、37（2）题',
    });
    expect(byPaper.get('p-3')).toMatchObject({
      paperLabel: 'p-3 · 严禹涵',
      questionId: '39',
      questionLabel: '第39题',
    });
    expect(byPaper.get('p-4')).toMatchObject({
      source: 'wenyan-omr',
      label: '机读定位',
      paperLabel: 'p-4 · 张三',
      questionId: '1-5',
      questionLabel: '第1–5题',
    });

    const globalRecord = page.records.find(
      (record) => record.label === '长期记忆管理',
    );
    expect(globalRecord).toMatchObject({
      source: 'wenyan-rubric',
      paperId: null,
      paperLabel: null,
      questionId: null,
      questionLabel: '长期记忆',
    });

    // Legacy rows (no context columns) read back as nulls, never undefined.
    fixture.connection
      .prepare(
        `INSERT INTO llm_usage_records
          (id, source, label, model, input_tokens, output_tokens, cache_read_tokens,
           cache_write_tokens, reasoning_tokens, total_tokens, created_at)
         VALUES ('legacy-1', 'wenyan-grading', '旧判分', 'grader-model', 100, 20, 0, 0, 0, 120, '2026-12-01T00:00:00.000Z')`,
      )
      .run();
    const withLegacy = await fixture.usage.getRecordPage(1, 50);
    const legacy = withLegacy.records.find((record) => record.id === 'legacy-1');
    expect(legacy).toMatchObject({
      label: '旧判分',
      paperId: null,
      paperLabel: null,
      questionId: null,
      questionLabel: null,
    });
  });

  it('records context for complete() calls (reference answer / rubric chat / memory assistant)', async () => {
    const fetchImpl = modelAwareFetch();
    const fixture = createFixture(fetchImpl);
    const snapshot = fixture.registry.resolveProfile(fixture.graderProfile.id);

    // Reference answer: optional paper/qid context supplied by the caller.
    await fixture.client.complete(snapshot, {
      messages: [{ role: 'user', content: '生成参考答案' }],
      maxRetries: 0,
      source: 'wenyan-reference',
      label: '从题目图片生成参考答案',
      paperId: 'p-1',
      paperLabel: '杜秋辰(67.50分)1面',
      questionId: '39',
      questionLabel: '第39题',
    });
    // Rubric chat: whole-exam call -> `评分细则讨论`.
    await fixture.client.complete(snapshot, {
      messages: [{ role: 'user', content: '讨论细则' }],
      maxRetries: 0,
      source: 'wenyan-rubric',
      label: '评分细则讨论',
      paperId: null,
      paperLabel: null,
      questionId: null,
      questionLabel: '评分细则讨论',
    });
    // Memory assistant: global call -> `长期记忆`.
    await fixture.client.complete(snapshot, {
      messages: [{ role: 'user', content: '记住这个习惯' }],
      maxRetries: 0,
      source: 'wenyan-rubric',
      label: '长期记忆管理',
      paperId: null,
      paperLabel: null,
      questionId: null,
      questionLabel: '长期记忆',
    });

    const page = await fixture.usage.getRecordPage(1, 50);
    expect(page.total).toBe(3);
    const byLabel = new Map(page.records.map((record) => [record.label, record]));
    expect(byLabel.get('从题目图片生成参考答案')).toMatchObject({
      source: 'wenyan-reference',
      paperId: 'p-1',
      paperLabel: '杜秋辰(67.50分)1面',
      questionId: '39',
      questionLabel: '第39题',
    });
    expect(byLabel.get('评分细则讨论')).toMatchObject({
      source: 'wenyan-rubric',
      paperId: null,
      paperLabel: null,
      questionId: null,
      questionLabel: '评分细则讨论',
    });
    expect(byLabel.get('长期记忆管理')).toMatchObject({
      source: 'wenyan-rubric',
      questionId: null,
      questionLabel: '长期记忆',
    });
  });
});
