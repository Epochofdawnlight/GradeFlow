import { Agent, fetch as undiciFetch } from 'undici';
import type { RequestInit as UndiciRequestInit } from 'undici';

/**
 * 第十三轮：长耗时模型调用的 HTTP 传输层。
 *
 * 背景：Node/Electron 内置 undici 的 fetch 默认 `headersTimeout = 300_000ms`、
 * `bodyTimeout = 300_000ms`。文砚判的判分请求是非流式，网关要等模型全部生成完
 * 才回响应头；当「排队 + 生成」超过 300s 时，undici 会在应用自己的 600s 超时
 * 之前直接抛 `UND_ERR_HEADERS_TIMEOUT`，应用层只能看到「网络异常」，还会触发
 * 网关的 uncertain 锁队列雪崩。
 *
 * 修复分两层：
 * 1. 文砚判 bridge 调用改为 `stream: true`（见 packages/wenyan-core/src/llm.js），
 *    让响应头在 prefill/首 token 后尽快返回；
 * 2. 这里给 `LlmClient` 换用显式配置的 undici Agent，headers/body 超时都放宽到
 *    应用自身最大超时（单次超时上限 3,600,000ms）之上，确保应用层的 600s
 *    AbortSignal 永远是先到的那一个，而不是被 undici 的 300s 默认值抢跑。
 *
 * 应用层超时（profile.timeoutMs / AbortSignal）仍然负责真正的超时终止；
 * 这里的 Agent 只负责不让 undici 默认值提前掐断连接。
 */
export const APP_FETCH_HEADERS_TIMEOUT_MS = 3_700_000;
export const APP_FETCH_BODY_TIMEOUT_MS = 3_700_000;

let sharedAgent: Agent | undefined;

function getAgent(): Agent {
  if (!sharedAgent) {
    sharedAgent = new Agent({
      headersTimeout: APP_FETCH_HEADERS_TIMEOUT_MS,
      bodyTimeout: APP_FETCH_BODY_TIMEOUT_MS,
      // 本地网关/普通 HTTPS 接口的连接建立不应无限等待；20s 足够且远小于应用单次超时。
      connect: { timeout: 20_000 },
      keepAliveTimeout: 10_000,
      keepAliveMaxTimeout: 60_000,
    });
  }
  return sharedAgent;
}

/**
 * `LlmClient` 默认使用的 fetch 实现：undici + 放宽 headers/body 超时的共享 Agent。
 * 测试仍可通过 `LlmClientOptions.fetchImpl` 注入自己的 fetch。
 */
export function appFetch(url: string, init?: RequestInit): Promise<Response> {
  return undiciFetch(url, {
    ...(init as UndiciRequestInit | undefined),
    dispatcher: getAgent(),
  } as UndiciRequestInit) as unknown as Promise<Response>;
}
