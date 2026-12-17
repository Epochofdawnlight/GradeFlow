import { afterEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const coreEntry = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../packages/wenyan-core/index.cjs',
);

function loadLlm(): any {
  return require(coreEntry).llm;
}

const GLOBAL_KEY = '__NEUROMARK_WENYAN_TRANSPORT__';

function baseConfig(overrides: Record<string, unknown> = {}) {
  return {
    channel: 'custom',
    model: 'qwen4-test',
    baseUrl: 'http://127.0.0.1:1/v1',
    endpoint: 'http://127.0.0.1:1/v1/chat/completions',
    apiKey: 'sk-test',
    authType: 'bearer',
    timeoutMs: 600_000,
    temperature: 0,
    ...overrides,
  };
}

function sseResponse(lines: string[]): Response {
  return new Response(lines.join(''), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

function chunk(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

describe('第十三轮：文砚判 bridge 流式 SSE 与超时分类', () => {
  afterEach(() => {
    delete (globalThis as any)[GLOBAL_KEY];
    vi.restoreAllMocks();
  });

  it('bridge 调用自动带 stream:true，消费 SSE 聚合成内容并保留 usage', async () => {
    const captured: any[] = [];
    (globalThis as any)[GLOBAL_KEY] = vi.fn(async (_url: string, init: any) => {
      captured.push({
        url: _url,
        body: JSON.parse(String(init.body)),
        headers: init.headers,
        signal: init.signal,
      });
      const base = {
        id: 'chatcmpl-sse',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'qwen4-test',
      };
      const usage = {
        prompt_tokens: 10,
        completion_tokens: 8,
        total_tokens: 18,
        completion_tokens_details: { reasoning_tokens: 3 },
      };
      return sseResponse([
        chunk({ ...base, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] }),
        chunk({ ...base, choices: [{ index: 0, delta: { reasoning_content: '先想' }, finish_reason: null }] }),
        chunk({ ...base, choices: [{ index: 0, delta: { reasoning_content: '一下' }, finish_reason: null }] }),
        chunk({ ...base, choices: [{ index: 0, delta: { content: '{"ok":' }, finish_reason: null }] }),
        chunk({ ...base, choices: [{ index: 0, delta: { content: 'true,"n":3}' }, finish_reason: null }] }),
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
        chunk({ ...base, choices: [], usage }),
        'data: [DONE]\n\n',
      ]);
    });

    const llm = loadLlm();
    const result = await llm.callChat(
      baseConfig(),
      [{ role: 'user', content: 'hi' }],
      { timeoutMs: 600_000, maxRetries: 0, label: '区域识别第1批' },
    );

    expect(captured).toHaveLength(1);
    expect(captured[0].body.stream).toBe(true);
    expect(captured[0].body.stream_options).toEqual({ include_usage: true });
    expect(result.content).toBe('{"ok":true,"n":3}');
    expect(result.usage).toMatchObject({
      prompt_tokens: 10,
      completion_tokens: 8,
      total_tokens: 18,
    });
    // 聚合后的 raw 仍保留 reasoning_content，供上游字段择优/诊断。
    expect(result.raw.choices[0].message.reasoning_content).toBe('先想一下');
    expect(result.raw.choices[0].finish_reason).toBe('stop');
  });

  it('content 为空但 reasoning_content 含 JSON 时仍能回退取用（流式聚合不破坏旧兼容）', async () => {
    (globalThis as any)[GLOBAL_KEY] = vi.fn(async () => {
      const base = { id: 'chatcmpl-sse', object: 'chat.completion.chunk', created: 1, model: 'm' };
      return sseResponse([
        chunk({ ...base, choices: [{ index: 0, delta: { reasoning_content: '{"items":' }, finish_reason: null }] }),
        chunk({ ...base, choices: [{ index: 0, delta: { reasoning_content: '[1]}' }, finish_reason: null }] }),
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
        'data: [DONE]\n\n',
      ]);
    });
    const result = await loadLlm().callChat(
      baseConfig(),
      [{ role: 'user', content: 'hi' }],
      { timeoutMs: 600_000, maxRetries: 0, label: '判分' },
    );
    expect(result.content).toBe('{"items":[1]}');
  });

  it('SSE 中途干净断开（无 finish_reason/[DONE]）按 NETWORK_ERROR 处理，避免把半截内容当结果', async () => {
    (globalThis as any)[GLOBAL_KEY] = vi.fn(async () => {
      const base = { id: 'chatcmpl-sse', object: 'chat.completion.chunk', created: 1, model: 'm' };
      return sseResponse([
        chunk({ ...base, choices: [{ index: 0, delta: { content: '{"ok":' }, finish_reason: null }] }),
      ]);
    });
    await expect(
      loadLlm().callChat(baseConfig(), [{ role: 'user', content: 'hi' }], {
        timeoutMs: 600_000,
        maxRetries: 0,
        label: '判分',
      }),
    ).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      message: expect.stringContaining('提前中断'),
    });
  });

  it('bridge 返回非 SSE JSON（旧网关/测试 mock）时仍按 JSON 处理', async () => {
    (globalThis as any)[GLOBAL_KEY] = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '{"ok":true}' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const result = await loadLlm().callChat(
      baseConfig(),
      [{ role: 'user', content: 'hi' }],
      { timeoutMs: 600_000, maxRetries: 0, label: '判分' },
    );
    expect(result.content).toBe('{"ok":true}');
    expect(result.usage.total_tokens).toBe(2);
  });

  it('undici headersTimeout 归类为 GATEWAY_TIMEOUT，不自动重试', async () => {
    const bridge = vi.fn(async () => {
      const error: any = new TypeError('fetch failed');
      error.cause = { code: 'UND_ERR_HEADERS_TIMEOUT', name: 'HeadersTimeoutError', message: 'Headers Timeout Error' };
      throw error;
    });
    (globalThis as any)[GLOBAL_KEY] = bridge;

    await expect(
      loadLlm().callChat(
        baseConfig(),
        [{ role: 'user', content: 'hi' }],
        { timeoutMs: 600_000, maxRetries: 3, label: '区域识别第1批' },
      ),
    ).rejects.toMatchObject({
      code: 'GATEWAY_TIMEOUT',
      message: expect.stringContaining('响应头'),
    });
    // 不再像旧逻辑那样把 300s 断连当 NETWORK_ERROR 连重试 3 次、继续堵网关队列。
    expect(bridge).toHaveBeenCalledTimes(1);
  });

  it('undici bodyTimeout 同样归类为 GATEWAY_TIMEOUT，不自动重试', async () => {
    const bridge = vi.fn(async () => {
      const error: any = new TypeError('fetch failed');
      error.cause = { code: 'UND_ERR_BODY_TIMEOUT', name: 'BodyTimeoutError', message: 'Body Timeout Error' };
      throw error;
    });
    (globalThis as any)[GLOBAL_KEY] = bridge;
    await expect(
      loadLlm().callChat(baseConfig(), [{ role: 'user', content: 'hi' }], {
        timeoutMs: 600_000,
        maxRetries: 2,
        label: '判分',
      }),
    ).rejects.toMatchObject({ code: 'GATEWAY_TIMEOUT' });
    expect(bridge).toHaveBeenCalledTimes(1);
  });

  it('普通 TCP 断连仍归类为 NETWORK_ERROR（保留重试语义）', async () => {
    const bridge = vi.fn(async () => {
      const error: any = new TypeError('fetch failed');
      error.cause = { code: 'ECONNRESET', name: 'SocketError', message: 'socket hang up' };
      throw error;
    });
    (globalThis as any)[GLOBAL_KEY] = bridge;
    await expect(
      loadLlm().callChat(baseConfig(), [{ role: 'user', content: 'hi' }], {
        timeoutMs: 600_000,
        maxRetries: 0,
        label: '判分',
      }),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });
});
