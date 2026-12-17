import { describe, it, expect } from 'vitest';
import { createWenyanTransport } from '@main/wenyan/llmTransport';

/**
 * 第十一轮：单次调用合并（识别+判分同一次请求）的路由回归。
 *
 * 背景：上游把“区域识别第N批”按 label 前缀默认路由到 vision 角色；单次调用合并模式
 * 下这条请求同时承担判分，必须由调用方显式传 role='grader' 覆盖，否则用户选了
 * qwen4 判分模型，请求却发给 paddleocr 识别模型（用户 12.16 小练 5 份试阅全挂）。
 */
class FakeLlmError extends Error {
  code: string;
  details: Record<string, unknown> | undefined;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

function makeTransport() {
  const calls: Array<Record<string, unknown>> = [];
  const llmClient = {
    sendOnceForWenyan: async (input: Record<string, unknown>) => {
      calls.push(input);
      return new Response('{}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  };
  const transport = createWenyanTransport(
    llmClient as never,
    FakeLlmError as never,
    {},
  );
  return { transport, calls };
}

const config = {
  __neuromark: { role: 'grader', profileId: 'grader-profile' },
  model: 'qwen4-35b-a3b-20k',
  baseUrl: 'http://127.0.0.1:8080/v1',
  apiKey: 'test-key',
};

describe('wenyan transport role override (single-pass joint call)', () => {
  it('explicit role=grader wins over the 区域识别 label default (vision)', async () => {
    const { transport, calls } = makeTransport();
    await transport('http://127.0.0.1:8080/v1/chat/completions', {
      method: 'POST',
      body: '{}',
    }, {
      config,
      label: '区域识别第1批',
      attempt: 1,
      role: 'grader',
      meta: { paperId: 'p-1', paperLabel: '卷1' },
    } as never);
    expect(calls).toHaveLength(1);
    expect(calls[0].role).toBe('grader');
    // 合并调用的费用/用量归“主判分”，不因 label 以区域识别开头归到视觉识别。
    expect((calls[0].usage as { source?: string } | undefined)?.source).toBe(
      'wenyan-grading',
    );
  });

  it('without explicit role, recognition keeps routing to vision (two-pass behavior)', async () => {
    const { transport, calls } = makeTransport();
    await transport('http://127.0.0.1:8080/v1/chat/completions', {
      method: 'POST',
      body: '{}',
    }, {
      config,
      label: '区域识别第1批',
      attempt: 1,
      meta: { paperId: 'p-1', paperLabel: '卷1' },
    } as never);
    expect(calls[0].role).toBe('vision');
    expect((calls[0].usage as { source?: string } | undefined)?.source).toBe(
      'wenyan-vision',
    );
  });

  it('grading labels still use the caller-provided role (undefined → primary channel)', async () => {
    const { transport, calls } = makeTransport();
    await transport('http://127.0.0.1:8080/v1/chat/completions', {
      method: 'POST',
      body: '{}',
    }, {
      config,
      label: '判分',
      attempt: 1,
      meta: { paperId: 'p-1', paperLabel: '卷1' },
    } as never);
    expect(calls[0].role).toBeUndefined();
    expect((calls[0].usage as { source?: string } | undefined)?.source).toBe(
      'wenyan-grading',
    );
  });
});
