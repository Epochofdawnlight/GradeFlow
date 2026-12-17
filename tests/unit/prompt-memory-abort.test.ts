import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmClient } from '@main/llm/llmClient';
import type { ModelRegistry } from '@main/llm/registry';
import { operationRegistry } from '@main/services/operationRegistry';
import { PromptMemoryService } from '@main/services/promptMemoryService';

/**
 * 第十轮：记忆助手单次调用的暂停/停止。
 *
 * 用内存 fake DB 替身（无需 better-sqlite3 ABI），验证：
 * - `input.operationId` 存在且未传外部 signal 时，服务层自行注册 operationRegistry，
 *   外部 `operationRegistry.cancel(id)` 能中止在途 `llmClient.complete`；
 * - 中止/失败/响应后才中止：一律抛 OperationCancelledError('已暂停本次生成')，
 *   且不写文档、不落 user/assistant 消息；
 * - 正常成功仍写 user+assistant，并释放注册。
 */

const dbMock = vi.hoisted(() => {
  const rows = new Map<string, string>();
  let writes = 0;
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          get: () => {
            const valueJson = rows.get('prompt-memory');
            return valueJson === undefined ? undefined : { valueJson };
          },
        }),
      }),
    }),
    update: () => ({
      set: (values: { valueJson: string }) => ({
        where: () => ({
          run: () => {
            rows.set('prompt-memory', values.valueJson);
            writes += 1;
          },
        }),
      }),
    }),
    insert: () => ({
      values: (values: { key: string; valueJson: string }) => ({
        run: () => {
          rows.set(values.key, values.valueJson);
          writes += 1;
        },
      }),
    }),
  };
  return {
    db,
    rows,
    writes: () => writes,
    reset: () => {
      rows.clear();
      writes = 0;
    },
  };
});

vi.mock('@main/database/client', () => ({
  getDatabase: () => dbMock.db,
}));

const registry = {
  resolveRole: () => ({ role: 'rubric_assistant', profile: {} }),
} as unknown as ModelRegistry;

function createService(
  complete: (snapshot: unknown, request: any) => Promise<{ content: string }>,
): PromptMemoryService {
  return new PromptMemoryService(registry, {
    complete,
  } as unknown as LlmClient);
}

function abortableComplete<T>(
  started: () => void,
  content: () => T,
): (snapshot: unknown, request: any) => Promise<{ content: string }> {
  return async (_snapshot, request) => {
    started();
    await new Promise<never>((_resolve, reject) => {
      request.signal.addEventListener(
        'abort',
        () =>
          reject(
            Object.assign(new Error('已取消模型请求。'), { code: 'ABORTED' }),
          ),
        { once: true },
      );
    });
    return { content: content() as string };
  };
}

describe('PromptMemoryService.sendChat 暂停/停止（Round 10）', () => {
  beforeEach(() => {
    dbMock.reset();
  });

  afterEach(() => {
    operationRegistry.cancelAll();
  });

  it('带 operationId 时自行注册；外部 operationRegistry.cancel 中止在途请求 → 暂停且不落库', async () => {
    const operationId = 'op-mem-cancel-1';
    let seenSignal: AbortSignal | undefined;
    let completeCalls = 0;
    let started = false;
    const service = createService(async (_snapshot, request) => {
      completeCalls += 1;
      seenSignal = request.signal;
      started = true;
      expect(request.signal).toBeInstanceOf(AbortSignal);
      return abortableComplete(
        () => undefined,
        () => '{}',
      )(_snapshot, request);
    });

    const pending = service.sendChat({
      message: '记住：不写单位扣 1 分',
      operationId,
    });
    await vi.waitFor(() => {
      expect(started).toBe(true);
    });
    expect(operationRegistry.activeIds()).toContain(operationId);
    expect(seenSignal?.aborted).toBe(false);

    expect(operationRegistry.cancel(operationId)).toBe(true);
    await expect(pending).rejects.toMatchObject({
      name: 'OperationCancelledError',
      code: 'OPERATION_CANCELLED',
      message: '已暂停本次生成',
    });
    expect(seenSignal?.aborted).toBe(true);
    expect(completeCalls).toBe(1);
    // 中止：注册已释放；文档/消息均未写入。
    expect(operationRegistry.activeIds()).not.toContain(operationId);
    expect(dbMock.writes()).toBe(0);
    expect(dbMock.rows.size).toBe(0);
  });

  it('显式传 options.signal 时不再自注册；中止后抛 OperationCancelledError 且不落库', async () => {
    const operationId = 'op-mem-external-1';
    const controller = new AbortController();
    let started = false;
    const service = createService(
      abortableComplete(
        () => {
          started = true;
        },
        () => JSON.stringify({ reply: '不应写入', operations: [] }),
      ),
    );

    const pending = service.sendChat(
      { message: '记住：不写单位扣 1 分', operationId },
      { signal: controller.signal },
    );
    await vi.waitFor(() => {
      expect(started).toBe(true);
    });
    // 外部 signal 路径不注册 operationRegistry（避免重复注册/提前 abort 旧请求）。
    expect(operationRegistry.activeIds()).not.toContain(operationId);

    controller.abort();
    await expect(pending).rejects.toMatchObject({
      name: 'OperationCancelledError',
      code: 'OPERATION_CANCELLED',
      message: '已暂停本次生成',
    });
    expect(dbMock.writes()).toBe(0);
    expect(dbMock.rows.size).toBe(0);
  });

  it('模型响应已返回但期间收到暂停：不应用 operations、不写文档/消息', async () => {
    const controller = new AbortController();
    let completeCalls = 0;
    const service = createService(async () => {
      completeCalls += 1;
      // 响应成功返回的同一时刻已收到暂停（竞态窗口）。
      controller.abort();
      return {
        content: JSON.stringify({
          reply: '已记住：不写单位扣 1 分。',
          operations: [
            { action: 'create', title: '单位扣分', content: '不写单位扣 1 分。' },
          ],
        }),
      };
    });

    await expect(
      service.sendChat(
        { message: '记住：不写单位扣 1 分' },
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({
      name: 'OperationCancelledError',
      code: 'OPERATION_CANCELLED',
      message: '已暂停本次生成',
    });
    expect(completeCalls).toBe(1);
    // operations 未应用、user+assistant 未落库。
    expect(dbMock.writes()).toBe(0);
    expect(dbMock.rows.size).toBe(0);
  });

  it('调用前已中止：不调用模型、不落库', async () => {
    const controller = new AbortController();
    controller.abort();
    let completeCalls = 0;
    const service = createService(async () => {
      completeCalls += 1;
      return { content: '{}' };
    });

    await expect(
      service.sendChat({ message: '记住：x' }, { signal: controller.signal }),
    ).rejects.toMatchObject({
      name: 'OperationCancelledError',
      code: 'OPERATION_CANCELLED',
      message: '已暂停本次生成',
    });
    expect(completeCalls).toBe(0);
    expect(dbMock.writes()).toBe(0);
  });

  it('正常成功：operationId 正常释放，仍写入 user+assistant 并应用 operations', async () => {
    const operationId = 'op-mem-ok-1';
    let seenSignal: AbortSignal | undefined;
    const service = createService(async (_snapshot, request) => {
      seenSignal = request.signal;
      return {
        content: JSON.stringify({
          reply: '已记住：不写单位扣 1 分。',
          operations: [
            { action: 'create', title: '单位扣分', content: '不写单位扣 1 分。' },
          ],
        }),
      };
    });

    const result = await service.sendChat({
      message: '记住：不写单位扣 1 分',
      operationId,
    });

    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(seenSignal?.aborted).toBe(false);
    expect(result.applied).toEqual(['新建《单位扣分》']);
    expect(result.state.messages.map((item) => item.role)).toEqual([
      'user',
      'assistant',
    ]);
    expect(result.state.messages[0].content).toBe('记住：不写单位扣 1 分');
    expect(result.state.documents).toHaveLength(1);
    expect(result.state.documents[0].title).toBe('单位扣分');
    // 成功后注册释放；正常落库（一次写入）。
    expect(operationRegistry.activeIds()).not.toContain(operationId);
    expect(dbMock.writes()).toBe(1);
    expect(dbMock.rows.get('prompt-memory')).toContain('单位扣分');
  });

  it('普通失败（非中止）仍按原样 rethrow 且不落库', async () => {
    const service = createService(async () => {
      throw new Error('模型调用失败：请求超时，请稍后重试。');
    });

    await expect(
      service.sendChat({ message: '记住：x', operationId: 'op-mem-fail-1' }),
    ).rejects.toThrow('模型调用失败：请求超时，请稍后重试。');
    expect(operationRegistry.activeIds()).not.toContain('op-mem-fail-1');
    expect(dbMock.writes()).toBe(0);
  });
});
