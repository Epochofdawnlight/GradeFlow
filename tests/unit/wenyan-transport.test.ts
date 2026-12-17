import { afterEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { ModelRegistry } from '@main/llm/registry';
import { SecretStore } from '@main/llm/secrets';
import { LlmClient } from '@main/llm/llmClient';
import { buildWenyanChannel } from '@main/wenyan/channels';
import {
  createWenyanTransport,
  setWenyanTransport,
} from '@main/wenyan/llmTransport';
import { FakeSafeStorage, createModelTestContext } from './model-test-helpers';

const require = createRequire(import.meta.url);
const coreEntry = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../packages/wenyan-core/index.cjs',
);

function completionResponse(content = '{"ok":true}') {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: { role: 'assistant', content },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function createFixture() {
  const context = createModelTestContext();
  let sequence = 0;
  const registry = new ModelRegistry(
    context.db,
    new SecretStore(new FakeSafeStorage()),
    {
      idFactory: () => `id-${++sequence}`,
      now: () => '2026-12-15T12:00:00.000Z',
    },
  );
  const state = registry.saveProvider({
    name: '本机 Strata',
    protocol: 'strata',
    baseUrl: 'http://127.0.0.1:8080/v1',
    authType: 'bearer',
    apiKey: 'sk-bridge-secret',
  });
  const providerId = state.providers[0].id;
  const profile = registry.saveProfile({
    providerId,
    modelId: 'qwen3.8-flash-next-iq3_s',
    alias: '主判分',
    contextLimit: 32768,
    defaultConcurrency: 2,
    timeoutMs: 180000,
    supportsVision: false,
    reasoningEffort: 'none',
    extraBody: { custom_flag: true },
  }).profiles[0];
  registry.setRoleBinding('grader', profile.id);
  return { ...context, registry, profile };
}

function installTransport(
  fixture: ReturnType<typeof createFixture>,
  fetchImpl: any,
  options: { repair?: boolean } = {},
) {
  const core = require(coreEntry);
  const client = new LlmClient(fixture.registry, { fetchImpl });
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
  return { core, client, transport };
}

afterEach(() => {
  delete (globalThis as any).__NEUROMARK_WENYAN_TRANSPORT__;
});

describe('文砚判模型 transport', () => {
  it('builds a role channel without automatic thinking adaptation', () => {
    const fixture = createFixture();
    const channel = buildWenyanChannel(fixture.registry, 'grader', {
      temperature: 0,
      maxTokens: 2048,
      maxRetries: 2,
    });

    expect(channel).toMatchObject({
      channel: 'custom',
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'qwen3.8-flash-next-iq3_s',
      timeoutMs: 180000,
      maxRetries: 2,
      concurrency: 2,
      __neuromark: { role: 'grader', profileId: fixture.profile.id },
    });
    expect(channel.thinking).toBeUndefined();
    expect(JSON.stringify(channel)).not.toContain('chat_template_kwargs');
  });

  it('keeps upstream callChat/scheduler retries while the transport sends once per attempt', async () => {
    const fixture = createFixture();
    const responses = [
      new Response(JSON.stringify({ error: { message: 'server boom' } }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      }),
      completionResponse('{"ok":true}'),
    ];
    const fetchImpl = vi.fn(async () => responses.shift()!);
    const { core } = installTransport(fixture, fetchImpl);
    const channel = buildWenyanChannel(fixture.registry, 'grader', {
      maxRetries: 1,
    });

    const result = await core.llm.callChat(
      {
        ...channel,
        policy: { retryDelayMs: 1 },
      },
      [{ role: 'user', content: 'hi' }],
      { label: 'bridge-retry', maxRetries: 1 },
    );

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result.content).toBe('{"ok":true}');
  });

  it('does not add retries inside the transport when upstream has maxRetries=0', async () => {
    const fixture = createFixture();
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: 'server boom' } }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const { core } = installTransport(fixture, fetchImpl);
    const channel = buildWenyanChannel(fixture.registry, 'grader', {
      maxRetries: 0,
    });

    await expect(
      core.llm.callChat(
        channel,
        [{ role: 'user', content: 'hi' }],
        { label: 'bridge-no-retry', maxRetries: 0 },
      ),
    ).rejects.toMatchObject({ code: 'SERVER_ERROR' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('passes the role-selected profile and extra body through to the real endpoint', async () => {
    const fixture = createFixture();
    const captured: any[] = [];
    const fetchImpl = vi.fn(async (url: any, init: any) => {
      captured.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return completionResponse('{"ok":true}');
    });
    const { core } = installTransport(fixture, fetchImpl);
    const channel = buildWenyanChannel(fixture.registry, 'grader');

    const result = await core.llm.callChat(
      channel,
      [{ role: 'user', content: 'hi' }],
      { label: 'bridge-body', maxRetries: 0 },
    );

    expect(result.content).toBe('{"ok":true}');
    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe('http://127.0.0.1:8080/v1/chat/completions');
    expect(captured[0].body).toMatchObject({
      model: 'qwen3.8-flash-next-iq3_s',
      reasoning_effort: 'none',
      custom_flag: true,
    });
    expect(captured[0].body.chat_template_kwargs).toBeUndefined();
  });

  it('routes OCR labels to the frozen vision snapshot even after profiles are deleted', async () => {
    const fixture = createFixture();
    const visionProfile = fixture.registry.saveProfile({
      providerId: fixture.profile.providerId,
      modelId: 'vision-model',
      alias: '视觉',
      contextLimit: 32768,
      defaultConcurrency: 2,
      timeoutMs: 180000,
      supportsVision: true,
      reasoningEffort: 'none',
      extraBody: { custom_flag: true },
    }).profiles.find((item) => item.alias === '视觉')!;
    fixture.registry.setRoleBinding('vision', visionProfile.id);
    const channel = buildWenyanChannel(fixture.registry, 'grader');

    // A running job must not lose or switch its models when the user edits or
    // deletes profiles in the model center. The channel carries frozen copies.
    fixture.registry.setRoleBinding('grader', null);
    fixture.registry.setRoleBinding('vision', null);
    fixture.registry.deleteProfile(fixture.profile.id);
    fixture.registry.deleteProfile(visionProfile.id);

    const captured: any[] = [];
    const fetchImpl = vi.fn(async (_url: any, init: any) => {
      captured.push(JSON.parse(String(init.body)));
      return completionResponse('{"ok":true}');
    });
    const { core } = installTransport(fixture, fetchImpl);

    await core.llm.callChat(
      channel,
      [{ role: 'user', content: '判分' }],
      { label: '判分', maxRetries: 0 },
    );
    await core.llm.callChat(
      channel,
      [{ role: 'user', content: '区域识别' }],
      { label: '区域识别第1批', maxRetries: 0 },
    );

    expect(captured).toHaveLength(2);
    expect(captured[0].model).toBe('qwen3.8-flash-next-iq3_s');
    expect(captured[1].model).toBe('vision-model');
    expect(captured[0].custom_flag).toBe(true);
    expect(captured[1].custom_flag).toBe(true);
  });

  it('repairs fenced rubric JSON with bare quotes before upstream parses it', async () => {
    const fixture = createFixture();
    const malformed =
      '```json\n{"items":[{"qid":"16","standard":"最小值2","rubric":"说明"当x=1时"取得最小值，得3分。","note":""}]}\n```';
    const fetchImpl = vi.fn(async () => completionResponse(malformed));
    const { core } = installTransport(fixture, fetchImpl, { repair: true });
    const channel = buildWenyanChannel(fixture.registry, 'rubric_assistant');

    const result = await core.reference.generateReferenceRubrics({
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
  });

  it('maps a missing role binding to the upstream LlmError class with CONFIG_MISSING', async () => {
    const fixture = createFixture();
    fixture.registry.setRoleBinding('grader', null);
    const fetchImpl = vi.fn(async () => completionResponse());
    const { core } = installTransport(fixture, fetchImpl);

    await expect(
      core.llm.callChat(
        {
          channel: 'custom',
          baseUrl: 'http://127.0.0.1:8080/v1',
          apiKey: 'placeholder',
          model: 'placeholder',
          timeoutMs: 5000,
          maxRetries: 0,
          __neuromark: { role: 'vision' },
        },
        [{ role: 'user', content: 'hi' }],
        { label: 'missing-role', maxRetries: 0 },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_MISSING' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
