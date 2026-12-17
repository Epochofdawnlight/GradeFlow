/**
 * 第十轮：单次模型调用（阅卷助手 / 长期记忆 / 参考答案 / 生成细则 / 自动定位）的
 * 可取消操作注册表。
 *
 * 单次调用没有跨请求的检查点：暂停 = 中止本次请求并保留输入/上下文；
 * 继续 = 重新发送同一请求。批处理任务使用 WenyanService 的任务控制器，不走这里。
 */

export interface OperationHandle {
  id: string;
  signal: AbortSignal;
  /** 结束操作并释放注册（幂等）。 */
  end: () => void;
}

export class OperationCancelledError extends Error {
  code = 'OPERATION_CANCELLED';
  constructor(message = '已暂停本次生成') {
    super(message);
    this.name = 'OperationCancelledError';
  }
}

function operationError(message = '已暂停本次生成'): Error {
  return new OperationCancelledError(message);
}

class OperationRegistry {
  private controllers = new Map<string, AbortController>();
  private seq = 0;

  begin(operationId?: string): OperationHandle {
    // 同一 ID 重复开始：先中止旧请求，避免继续/重试时两个请求并发写回。
    const id =
      String(operationId ?? '').trim() || `op-${Date.now()}-${++this.seq}`;
    const previous = this.controllers.get(id);
    if (previous) {
      try {
        previous.abort(operationError());
      } catch {
        // ignore
      }
      this.controllers.delete(id);
    }
    const controller = new AbortController();
    this.controllers.set(id, controller);
    let ended = false;
    return {
      id,
      signal: controller.signal,
      end: () => {
        if (ended) {
          return;
        }
        ended = true;
        if (this.controllers.get(id) === controller) {
          this.controllers.delete(id);
        }
      },
    };
  }

  /** 中止一个操作；返回是否找到仍在进行的操作。 */
  cancel(operationId: string): boolean {
    const id = String(operationId ?? '').trim();
    const controller = this.controllers.get(id);
    if (!controller) {
      return false;
    }
    this.controllers.delete(id);
    try {
      controller.abort(operationError());
    } catch {
      // ignore
    }
    return true;
  }

  /** 中止全部进行中的单次模型调用（全局暂停用）。 */
  cancelAll(): number {
    const entries = Array.from(this.controllers.entries());
    this.controllers.clear();
    for (const [, controller] of entries) {
      try {
        controller.abort(operationError());
      } catch {
        // ignore
      }
    }
    return entries.length;
  }

  activeIds(): string[] {
    return Array.from(this.controllers.keys());
  }
}

export const operationRegistry = new OperationRegistry();

/** 统一把中止异常转换成用户可读的中文错误（与普通失败区分）。 */
export function isOperationCancelled(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const anyError = error as {
    code?: unknown;
    name?: unknown;
    message?: unknown;
  };
  return (
    anyError.code === 'OPERATION_CANCELLED' ||
    anyError.name === 'OperationCancelledError' ||
    /已暂停本次生成|已停止本次生成|已暂停|已停止|已取消/.test(
      String(anyError.message ?? ''),
    )
  );
}
