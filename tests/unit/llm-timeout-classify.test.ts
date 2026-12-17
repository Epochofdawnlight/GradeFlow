import { afterEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import { LlmClient } from '@main/llm/llmClient';
import {
  APP_FETCH_BODY_TIMEOUT_MS,
  APP_FETCH_HEADERS_TIMEOUT_MS,
  appFetch,
} from '@main/llm/httpClient';

function makeSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    role: 'grader',
    effectiveRole: 'grader',
    profile: {
      id: 'profile-qwen4',
      providerId: 'provider-strata',
      modelId: 'qwen4-35b-a3b-20k',
      alias: 'qwen4-20k',
      contextLimit: 20480,
      defaultConcurrency: 4,
      timeoutMs: 600_000,
      supportsVision: true,
      reasoningEffort: 'low',
      extraBody: {},
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:00:00.000Z',
      ...(overrides.profile as any),
    },
    provider: {
      id: 'provider-strata',
      name: 'home-strata',
      protocol: 'strata',
      baseUrl: 'http://127.0.0.1:8080/v1',
      authType: 'bearer',
      hasApiKey: true,
      apiKeyStorage: 'safeStorage',
      models: [],
      modelsFetchedAt: null,
      pricing: null,
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:00:00.000Z',
    },
    apiKey: 'sk-strata-test',
  } as any;
}

function makeChannel(snapshot = makeSnapshot()) {
  return {
    channel: 'custom',
    baseUrl: 'http://127.0.0.1:8080/v1',
    endpoint: 'http://127.0.0.1:8080/v1/chat/completions',
    model: 'qwen4-35b-a3b-20k',
    __neuromark: { profileId: snapshot.profile.id, role: 'grader' },
    __neuromarkSnapshots: { primary: snapshot, byRole: { grader: snapshot } },
  } as any;
}

function makeClient(fetchImpl: any) {
  // sendOnceForWenyan resolves its snapshot from the channel; registry is not touched.
  return new LlmClient({} as any, { fetchImpl });
}

async function attempt(fetchImpl: any) {
  const client = makeClient(fetchImpl);
  return client.sendOnceForWenyan({
    channel: makeChannel(),
    url: 'http://127.0.0.1:8080/v1/chat/completions',
    init: {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'qwen4-35b-a3b-20k',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    },
    label: '区域识别第1批',
  });
}

describe('第十三轮：LlmClient 长超时传输与错误分类', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('HTTP Agent 的 headers/body 超时上限高于应用单次超时上限（3,600,000ms）', () => {
    expect(APP_FETCH_HEADERS_TIMEOUT_MS).toBeGreaterThan(3_600_000);
    expect(APP_FETCH_BODY_TIMEOUT_MS).toBeGreaterThan(3_600_000);
  });

  it('appFetch 正常发送请求并读取 JSON 响应（undici 接入可用）', async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          method: req.method,
          url: req.url,
          body: 'received',
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      const response = await appFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hello: 'world' }),
      });
      expect(response.ok).toBe(true);
      const data = await response.json();
      expect(data).toMatchObject({
        ok: true,
        method: 'POST',
        url: '/v1/chat/completions',
      });
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('undici headersTimeout 被归一化为 GATEWAY_TIMEOUT（不是 NETWORK_ERROR）', async () => {
    const error: any = new TypeError('fetch failed');
    error.cause = {
      code: 'UND_ERR_HEADERS_TIMEOUT',
      name: 'HeadersTimeoutError',
      message: 'Headers Timeout Error',
    };
    await expect(attempt(async () => Promise.reject(error))).rejects.toMatchObject({
      code: 'GATEWAY_TIMEOUT',
      message: expect.stringContaining('响应头'),
    });
  });

  it('undici bodyTimeout 被归一化为 GATEWAY_TIMEOUT', async () => {
    const error: any = new TypeError('fetch failed');
    error.cause = {
      code: 'UND_ERR_BODY_TIMEOUT',
      name: 'BodyTimeoutError',
      message: 'Body Timeout Error',
    };
    await expect(attempt(async () => Promise.reject(error))).rejects.toMatchObject({
      code: 'GATEWAY_TIMEOUT',
    });
  });

  it('应用层 600s 超时（AbortError）仍归一化为 TIMEOUT', async () => {
    const error: any = new Error('This operation was aborted');
    error.name = 'AbortError';
    await expect(attempt(async () => Promise.reject(error))).rejects.toMatchObject({
      code: 'TIMEOUT',
    });
  });

  it('TCP 断连 / fetch failed 归一化为 NETWORK_ERROR', async () => {
    const error: any = new TypeError('fetch failed');
    error.cause = { code: 'ECONNRESET', name: 'SocketError', message: 'socket hang up' };
    await expect(attempt(async () => Promise.reject(error))).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });

    await expect(
      attempt(async () => Promise.reject(new TypeError('fetch failed'))),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });

  it('sendOnceForWenyan 发出的请求体保留 profile 的 reasoning_effort=low 与流式参数', async () => {
    let sentBody: any = null;
    const client = makeClient(async (_url: string, init: any) => {
      sentBody = JSON.parse(String(init.body));
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '{"ok":true}' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    const response = await client.sendOnceForWenyan({
      channel: makeChannel(),
      url: 'http://127.0.0.1:8080/v1/chat/completions',
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'qwen4-35b-a3b-20k',
          stream: true,
          stream_options: { include_usage: true },
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
      label: '区域识别第1批',
    });
    await response.text();
    expect(sentBody.reasoning_effort).toBe('low');
    expect(sentBody.stream).toBe(true);
    expect(sentBody.stream_options).toEqual({ include_usage: true });
  });
});
