import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelRegistry } from '@main/llm/registry';
import { SecretStore } from '@main/llm/secrets';
import {
  LlmClient,
  resolveConnectionTestTimeoutMs,
} from '@main/llm/llmClient';
import { FakeSafeStorage, createModelTestContext } from './model-test-helpers';

type ProviderFixture = {
  name?: string;
  protocol?: 'openai-compatible' | 'strata';
  authType?: 'bearer' | 'x-api-key' | 'none';
  apiKey?: string;
  extraBody?: Record<string, unknown>;
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
  reasoningBudgetTokens?: number;
  timeoutMs?: number;
  baseUrl?: string;
};

function createFixture(options: ProviderFixture = {}) {
  const context = createModelTestContext();
  const registry = new ModelRegistry(context.db, new SecretStore(new FakeSafeStorage()), {
    idFactory: (() => {
      let sequence = 0;
      return () => `id-${++sequence}`;
    })(),
  });
  const providerState = registry.saveProvider({
    name: options.name ?? '测试供应商',
    protocol: options.protocol ?? 'strata',
    baseUrl: options.baseUrl ?? 'http://127.0.0.1:8080/v1/',
    authType: options.authType ?? 'bearer',
    apiKey: options.apiKey ?? 'sk-test-secret',
  });
  const providerId = providerState.providers[0].id;
  const profile = registry.saveProfile({
    providerId,
    modelId: 'profile-model',
    alias: '测试卡片',
    contextLimit: 32768,
    defaultConcurrency: 2,
    timeoutMs: options.timeoutMs ?? 180000,
    supportsVision: false,
    reasoningEffort: options.reasoningEffort ?? 'none',
    reasoningBudgetTokens: options.reasoningBudgetTokens ?? 0,
    extraBody: options.extraBody ?? { temperature: 0.7, custom_flag: true },
  }).profiles[0];
  return { ...context, registry, providerId, profile };
}

function completionResponse() {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      created: 1,
      model: 'profile-model',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'ok' },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 2,
        total_tokens: 12,
        prompt_tokens_details: { cached_tokens: 4 },
        completion_tokens_details: { reasoning_tokens: 1 },
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function createFetch(captured: any[]) {
  return vi.fn(async (url: any, init: any) => {
    captured.push({
      url: String(url),
      headers: new Headers(init?.headers),
      body: init?.body ? JSON.parse(String(init.body)) : null,
      signal: init?.signal,
      method: init?.method,
    });
    return completionResponse();
  });
}

function createClient(fixture: ReturnType<typeof createFixture>, fetch: any) {
  return new LlmClient(fixture.registry, { fetchImpl: fetch });
}

describe('LlmClient', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('routes legacy OpenAI-style calls through the profile and applies extraBody last', async () => {
    const captured: any[] = [];
    const fixture = createFixture();
    const fetch = createFetch(captured);
    const client = createClient(fixture, fetch);

    const response = await client
      .forProfile(fixture.profile.id)
      .chat.completions.create({
        model: 'caller-stale-model',
        messages: [{ role: 'user', content: 'hi' }],
        temperature: 0.2,
        max_tokens: 32,
        reasoning_effort: 'high',
        chat_template_kwargs: { enable_thinking: false },
      } as any);

    expect(response.choices[0].message.content).toBe('ok');
    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe('http://127.0.0.1:8080/v1/chat/completions');
    expect(captured[0].body).toMatchObject({
      model: 'profile-model',
      reasoning_effort: 'none',
      temperature: 0.7,
      custom_flag: true,
      max_tokens: 32,
    });
    expect(captured[0].body.chat_template_kwargs).toBeUndefined();
  });

  it('lets an explicit extraBody reasoning_effort override the profile level', async () => {
    const captured: any[] = [];
    const fixture = createFixture({
      extraBody: { reasoning_effort: 'high', max_tokens: 7 },
      reasoningEffort: 'none',
    });
    const client = createClient(fixture, createFetch(captured));

    await client.forProfile(fixture.profile.id).chat.completions.create({
      model: 'ignored',
      messages: [{ role: 'user', content: 'hi' }],
      reasoning_effort: 'low',
    } as any);

    expect(captured[0].body.reasoning_effort).toBe('high');
    expect(captured[0].body.max_tokens).toBe(7);
  });

  it('发送本地 Strata/兼容网关的 reasoning_budget_tokens，并让 extraBody 同名键优先', async () => {
    const captured: any[] = [];
    const local = createFixture({ baseUrl: 'http://127.0.0.1:8080/v1', reasoningBudgetTokens: 6000 });
    const localClient = createClient(local, createFetch(captured));
    await localClient.complete(local.registry.resolveProfile(local.profile.id), {
      messages: [{ role: 'user', content: 'hi' }],
      maxRetries: 0,
    });
    expect(captured[0].body.reasoning_budget_tokens).toBe(6000);

    const overrideCaptured: any[] = [];
    const override = createFixture({
      baseUrl: 'http://localhost:8080/v1',
      reasoningBudgetTokens: 6000,
      extraBody: { reasoning_budget_tokens: 4500 },
    });
    const overrideClient = createClient(override, createFetch(overrideCaptured));
    await overrideClient.complete(override.registry.resolveProfile(override.profile.id), {
      messages: [{ role: 'user', content: 'hi' }],
      maxRetries: 0,
    });
    expect(overrideCaptured[0].body.reasoning_budget_tokens).toBe(4500);
  });

  it('云端供应商不发送 reasoning_budget_tokens；0 表示不限制', async () => {
    const captured: any[] = [];
    const cloud = createFixture({
      baseUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1',
      protocol: 'openai-compatible',
      reasoningBudgetTokens: 6000,
    });
    await createClient(cloud, createFetch(captured)).complete(
      cloud.registry.resolveProfile(cloud.profile.id),
      { messages: [{ role: 'user', content: 'hi' }], maxRetries: 0 },
    );
    expect(captured[0].body.reasoning_budget_tokens).toBeUndefined();

    const zeroCaptured: any[] = [];
    const zero = createFixture({ baseUrl: 'http://127.0.0.1:8080/v1', reasoningBudgetTokens: 0 });
    await createClient(zero, createFetch(zeroCaptured)).complete(
      zero.registry.resolveProfile(zero.profile.id),
      { messages: [{ role: 'user', content: 'hi' }], maxRetries: 0 },
    );
    expect(zeroCaptured[0].body.reasoning_budget_tokens).toBeUndefined();
  });

  it.each([
    ['bearer', 'authorization', 'Bearer sk-test-secret', null],
    ['x-api-key', 'x-api-key', 'sk-test-secret', 'authorization'],
    ['none', 'authorization', null, 'x-api-key'],
  ] as const)(
    'sets the configured auth header for %s providers',
    async (authType, headerName, expectedValue, absentHeader) => {
      const captured: any[] = [];
      const fixture = createFixture({
        name: `auth-${authType}`,
        authType,
        apiKey: authType === 'none' ? '' : 'sk-test-secret',
      });
      const client = createClient(fixture, createFetch(captured));

      await client.forProfile(fixture.profile.id).chat.completions.create({
        model: 'ignored',
        messages: [{ role: 'user', content: 'hi' }],
      } as any);

      expect(captured[0].headers.get(headerName)).toBe(expectedValue);
      if (absentHeader) {
        expect(captured[0].headers.get(absentHeader)).toBeNull();
      }
    },
  );

  it('preserves the caller messages and does not reorder them', async () => {
    const captured: any[] = [];
    const fixture = createFixture();
    const client = createClient(fixture, createFetch(captured));
    const messages = [
      { role: 'system', content: 'stable system prefix' },
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'second question' },
    ];

    await client.forProfile(fixture.profile.id).chat.completions.create({
      model: 'ignored',
      messages,
    } as any);

    expect(captured[0].body.messages).toEqual(messages);
  });

  it('complete() returns normalized content and usage', async () => {
    const fixture = createFixture();
    const client = createClient(fixture, createFetch([]));

    const result = await client.complete(
      fixture.registry.resolveProfile(fixture.profile.id),
      {
        messages: [{ role: 'user', content: 'hi' }],
        maxRetries: 0,
      },
    );

    expect(result.content).toBe('ok');
    expect(result.usage).toMatchObject({
      inputTokens: 10,
      outputTokens: 2,
      cacheReadTokens: 4,
      reasoningTokens: 1,
      totalTokens: 12,
    });
  });

  it('supports streaming through the OpenAI-compatible compatibility client', async () => {
    const fixture = createFixture();
    const sse = [
      `data: ${JSON.stringify({
        id: 'chatcmpl-stream',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'profile-model',
        choices: [{ index: 0, delta: { content: '流式' }, finish_reason: null }],
      })}`,
      '',
      `data: ${JSON.stringify({
        id: 'chatcmpl-stream',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'profile-model',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      })}`,
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const fetch = vi.fn(async () =>
      new Response(sse, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );
    const client = createClient(fixture, fetch);
    const stream = (await client
      .forProfile(fixture.profile.id)
      .chat.completions.create({
        model: 'ignored',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      } as any)) as unknown as AsyncIterable<any>;

    let text = '';
    for await (const chunk of stream) {
      text += chunk.choices?.[0]?.delta?.content ?? '';
    }
    expect(text).toBe('流式');
  });

  it('maps an HTTP 401 into AUTH_FAILED with a readable message', async () => {
    const fixture = createFixture();
    const fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: 'bad key' } }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const client = createClient(fixture, fetch);

    await expect(
      client.complete(fixture.registry.resolveProfile(fixture.profile.id), {
        messages: [{ role: 'user', content: 'hi' }],
        maxRetries: 0,
      }),
    ).rejects.toMatchObject({
      code: 'AUTH_FAILED',
    });
  });

  it('sends the connection test timeout at least 60 seconds and follows larger profile values', () => {
    expect(resolveConnectionTestTimeoutMs({ timeoutMs: 5000 })).toBe(60000);
    expect(resolveConnectionTestTimeoutMs({ timeoutMs: 180000 })).toBe(180000);
    expect(resolveConnectionTestTimeoutMs(undefined)).toBe(90000);
  });

  it('forwards a wenyan channel once and applies the profile to the upstream body', async () => {
    const captured: any[] = [];
    const fixture = createFixture();
    const client = createClient(fixture, createFetch(captured));
    const channel = {
      channel: 'custom',
      baseUrl: fixture.registry.listStrataProviderConfigs()[0].provider.baseUrl,
      model: 'caller-stale-model',
      __neuromark: { profileId: fixture.profile.id },
    };

    const response = await client.sendOnceForWenyan({
      channel: channel as any,
      url: 'http://ignored/',
      init: {
        method: 'POST',
        headers: { Authorization: 'Bearer stale-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'caller-stale-model',
          messages: [{ role: 'user', content: 'hi' }],
          reasoning_effort: 'low',
          chat_template_kwargs: { enable_thinking: false },
        }),
      },
    });

    expect(response.ok).toBe(true);
    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe('http://127.0.0.1:8080/v1/chat/completions');
    expect(captured[0].body).toMatchObject({
      model: 'profile-model',
      reasoning_effort: 'none',
      temperature: 0.7,
      custom_flag: true,
    });
    expect(captured[0].body.chat_template_kwargs).toBeUndefined();
    expect(captured[0].headers.get('authorization')).toBe('Bearer sk-test-secret');
  });

  it('passes the measured complete() latency to the usage sink as durationMs', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-16T10:00:00.000Z'));
    const fixture = createFixture();
    const fetch = vi.fn(async () => {
      vi.setSystemTime(new Date('2026-12-16T10:00:01.234Z'));
      return completionResponse();
    });
    const usageRecorder = { recordUsage: vi.fn(async () => undefined) };
    const client = new LlmClient(fixture.registry, {
      fetchImpl: fetch,
      usageRecorder,
    });

    const result = await client.complete(
      fixture.registry.resolveProfile(fixture.profile.id),
      {
        messages: [{ role: 'user', content: 'hi' }],
        maxRetries: 0,
        source: 'wenyan-reference',
        label: '从题目图片生成参考答案',
        paperId: 'p-1',
        paperLabel: '某学生 1面',
      },
    );

    expect(result.latencyMs).toBe(1234);
    expect(usageRecorder.recordUsage).toHaveBeenCalledTimes(1);
    expect(usageRecorder.recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'wenyan-reference',
        label: '从题目图片生成参考答案',
        paperId: 'p-1',
        paperLabel: '某学生 1面',
        durationMs: 1234,
        usage: expect.objectContaining({ inputTokens: 10, outputTokens: 2 }),
      }),
    );
  });

  it('measures sendOnceForWenyan JSON bridge attempt duration until usage is parsed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-16T10:00:00.000Z'));
    const fixture = createFixture();
    const fetch = vi.fn(async () => {
      vi.setSystemTime(new Date('2026-12-16T10:00:00.800Z'));
      return completionResponse();
    });
    const usageRecorder = { recordUsage: vi.fn(async () => undefined) };
    const client = new LlmClient(fixture.registry, {
      fetchImpl: fetch,
      usageRecorder,
    });
    const channel = {
      channel: 'custom',
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'profile-model',
      __neuromark: { profileId: fixture.profile.id },
    };

    const response = await client.sendOnceForWenyan({
      channel: channel as any,
      url: 'http://ignored/',
      init: {
        method: 'POST',
        body: JSON.stringify({ model: 'stale', messages: [] }),
      },
      usage: { source: 'wenyan-grading', label: '判分' },
    });

    expect(response.ok).toBe(true);
    expect(usageRecorder.recordUsage).toHaveBeenCalledTimes(1);
    expect(usageRecorder.recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'wenyan-grading',
        label: '判分',
        durationMs: 800,
        usage: expect.objectContaining({ inputTokens: 10, outputTokens: 2 }),
      }),
    );
  });

  it('measures sendOnceForWenyan SSE attempt duration until the stream is consumed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-16T10:00:00.000Z'));
    const fixture = createFixture();
    const sse = [
      `data: ${JSON.stringify({
        id: 'chatcmpl-stream',
        choices: [{ index: 0, delta: { content: '判' }, finish_reason: null }],
      })}`,
      '',
      `data: ${JSON.stringify({
        id: 'chatcmpl-stream',
        choices: [],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      })}`,
      '',
      'data: [DONE]',
      '',
      '',
    ].join('\n');
    const fetch = vi.fn(async () => {
      return new Response(sse, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    const usageRecorder = { recordUsage: vi.fn(async () => undefined) };
    const client = new LlmClient(fixture.registry, {
      fetchImpl: fetch,
      usageRecorder,
    });
    const channel = {
      channel: 'custom',
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'profile-model',
      __neuromark: { profileId: fixture.profile.id },
    };

    const response = await client.sendOnceForWenyan({
      channel: channel as any,
      url: 'http://ignored/',
      init: {
        method: 'POST',
        body: JSON.stringify({ model: 'stale', stream: true, messages: [] }),
      },
      usage: { source: 'wenyan-grading', label: '判分' },
    });
    // Usage / duration are not recorded until the consumer finishes the stream.
    expect(usageRecorder.recordUsage).not.toHaveBeenCalled();

    vi.setSystemTime(new Date('2026-12-16T10:00:00.900Z'));
    const text = await response.text();
    expect(text).toContain('[DONE]');
    expect(usageRecorder.recordUsage).toHaveBeenCalledTimes(1);
    expect(usageRecorder.recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'wenyan-grading',
        label: '判分',
        durationMs: 900,
        usage: expect.objectContaining({ inputTokens: 100, outputTokens: 20 }),
      }),
    );
  });
});
