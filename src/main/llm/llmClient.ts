import OpenAI from 'openai';
import type { ModelRole } from '@preload/contracts';
import { ModelGatewayError } from './errors';
import { appFetch } from './httpClient';
import { isLocalGatewayProvider } from './localGateway';
import type { ModelCallHandle, ModelCallTracker } from './modelCallTracker';
import { ModelRegistry } from './registry';
import type { RuntimeTracker } from './runtimeTracker';
import { describeUsageSource } from './usageLabels';
import type {
  LlmChatRequest,
  LlmChatResult,
  LlmUsageContext,
  LlmUsageContextFields,
  LlmUsageSink,
  NormalizedModelUsage,
  ResolvedModelSnapshot,
  WenyanChannel,
} from './types';

type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

export interface LlmClientOptions {
  fetchImpl?: FetchImpl;
  runtimeTracker?: RuntimeTracker;
  /**
   * Optional usage sink (usually `LlmUsageService`). When present, recorded
   * calls — `complete()` with an explicit `source`, and Wenyan bridge calls —
   * are written to `llm_usage_records` together with the snapshot's
   * provider/profile metadata.
   */
  usageRecorder?: LlmUsageSink;
  /**
   * Optional in-flight/completed call tracker (round 7 model monitor). Every
   * `complete()` call and every Wenyan bridge attempt is reported here, even
   * when it is not billable (connection tests / probes are tagged
   * `diagnostic`). Failures and cancellations always release the active call.
   */
  callTracker?: ModelCallTracker;
}

function normalizeMonitorLabel(label: string | null | undefined): string | null {
  if (label === null || label === undefined) {
    return null;
  }
  const text = String(label).trim();
  return text || null;
}

/** Extracts the optional paper/question context fields from a request/context. */
function pickContextFields(source: {
  paperId?: string | null;
  paperLabel?: string | null;
  questionId?: string | null;
  questionLabel?: string | null;
}): LlmUsageContextFields {
  return {
    paperId: source.paperId ?? null,
    paperLabel: source.paperLabel ?? null,
    questionId: source.questionId ?? null,
    questionLabel: source.questionLabel ?? null,
  };
}

/**
 * Releases a runtime tracker slot only when a streaming response body is fully
 * consumed or cancelled, so the topbar keeps showing active slots while tokens
 * are still arriving.
 */
function wrapTrackedStream(
  response: Response,
  release: (() => void) | undefined,
): Response {
  if (!release || !response.body) {
    release?.();
    return response;
  }
  const reader = response.body.getReader();
  let released = false;
  const finish = () => {
    if (!released) {
      released = true;
      release();
    }
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason);
    },
  });
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function normalizeEndpoint(baseUrl: string, suffix: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${suffix}`;
}

export function resolveConnectionTestTimeoutMs(
  profile: { timeoutMs?: number } | number | undefined,
): number {
  const configured =
    typeof profile === 'number' ? profile : Number(profile?.timeoutMs);
  if (Number.isFinite(configured) && configured > 0) {
    return Math.max(60_000, Math.floor(configured));
  }
  return 90_000;
}

function parseObjectBody(rawBody: unknown): Record<string, unknown> {
  if (typeof rawBody !== 'string') {
    throw new ModelGatewayError(
      'CONFIG_INVALID',
      '模型请求体必须是 JSON 字符串，无法应用模型预设。',
    );
  }
  try {
    const parsed = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not object');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new ModelGatewayError(
      'CONFIG_INVALID',
      '模型请求体不是合法的 JSON 对象。',
    );
  }
}

/**
 * Applies the profile identity, reasoning level and extra body. The profile's
 * extraBody is merged last, so it wins over every same-named field. A
 * chat_template_kwargs value is only allowed when the user wrote it explicitly
 * into extraBody; automatic thinking-parameter degradation is never emitted.
 */
function finalizeRequestBody(
  snapshot: ResolvedModelSnapshot,
  rawBody: unknown,
): Record<string, unknown> {
  const body = parseObjectBody(rawBody);
  const extraBody = snapshot.profile.extraBody ?? {};
  const hasExplicitTemplateKwargs = Object.prototype.hasOwnProperty.call(
    extraBody,
    'chat_template_kwargs',
  );

  body.model = snapshot.profile.modelId;
  body.reasoning_effort = snapshot.profile.reasoningEffort;
  // 第十四轮：最大思考预算。Strata 原生硬预算字段 reasoning_budget_tokens；
  // 只对本地网关/兼容网关发送，避免把非标准字段发给云端供应商导致 400；
  // 本地网关的 Qwen4 会据此在思考达到预算后收束并留出答案空间。
  // extraBody 最后合并，手写 reasoning_budget_tokens 仍然优先。
  const reasoningBudgetTokens = Math.floor(
    Number(snapshot.profile.reasoningBudgetTokens ?? 0),
  );
  if (
    Number.isFinite(reasoningBudgetTokens) &&
    reasoningBudgetTokens > 0 &&
    isLocalGatewayProvider(snapshot.provider)
  ) {
    body.reasoning_budget_tokens = reasoningBudgetTokens;
  }
  if (
    Object.prototype.hasOwnProperty.call(body, 'chat_template_kwargs') &&
    !hasExplicitTemplateKwargs
  ) {
    delete body.chat_template_kwargs;
  }
  Object.assign(body, extraBody);
  return body;
}

function buildHeaders(
  snapshot: ResolvedModelSnapshot,
  initHeaders?: HeadersInit,
): Headers {
  const headers = new Headers(initHeaders);
  headers.delete('authorization');
  headers.delete('x-api-key');

  if (snapshot.provider.authType === 'bearer') {
    headers.set('authorization', `Bearer ${snapshot.apiKey}`);
  } else if (snapshot.provider.authType === 'x-api-key') {
    headers.set('x-api-key', snapshot.apiKey);
  }
  if (!headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  return headers;
}

function extractContent(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === 'string') {
          return part;
        }
        if (part && typeof part === 'object' && 'text' in part) {
          return String((part as { text?: unknown }).text ?? '');
        }
        return '';
      })
      .join('');
  }
  return '';
}

function normalizeUsage(value: any): NormalizedModelUsage | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const inputTokens = Number(value.prompt_tokens ?? value.input_tokens ?? 0) || 0;
  const outputTokens = Number(value.completion_tokens ?? value.output_tokens ?? 0) || 0;
  const cacheReadTokens =
    Number(
      value.prompt_tokens_details?.cached_tokens ??
        value.cache_read_input_tokens ??
        value.prompt_cache_hit_tokens ??
        0,
    ) || 0;
  const cacheWriteTokens =
    Number(
      value.cache_creation_input_tokens ??
        value.prompt_tokens_details?.cache_write_tokens ??
        0,
    ) || 0;
  const reasoningTokens =
    Number(value.completion_tokens_details?.reasoning_tokens ?? 0) || 0;
  const totalTokens =
    Number(value.total_tokens ?? 0) || inputTokens + outputTokens;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
  };
}

function hasAnyTokenUsage(
  usage: NormalizedModelUsage | null,
): usage is NormalizedModelUsage {
  return Boolean(
    usage &&
      (usage.inputTokens > 0 ||
        usage.outputTokens > 0 ||
        usage.cacheReadTokens > 0 ||
        usage.cacheWriteTokens > 0 ||
        usage.reasoningTokens > 0 ||
        usage.totalTokens > 0),
  );
}

/**
 * Extracts usage from an OpenAI-compatible SSE stream. Usage usually arrives in
 * the final chunk (when `stream_options.include_usage` is set) or is repeated
 * cumulatively; the last non-empty usage wins.
 */
function parseSseUsage(text: string): NormalizedModelUsage | null {
  let usage: NormalizedModelUsage | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) {
      continue;
    }
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') {
      continue;
    }
    try {
      const chunk = JSON.parse(payload);
      const candidate = normalizeUsage(chunk?.usage);
      if (hasAnyTokenUsage(candidate)) {
        usage = candidate;
      }
    } catch {
      // Ignore keep-alive comments or non-JSON data lines.
    }
  }
  return usage;
}

function parseJsonUsage(text: string): NormalizedModelUsage | null {
  try {
    const parsed = JSON.parse(text);
    const usage = normalizeUsage(parsed?.usage);
    return hasAnyTokenUsage(usage) ? usage : null;
  } catch {
    return null;
  }
}

function parseUsageFromResponseText(
  text: string,
  contentType: string,
): NormalizedModelUsage | null {
  if (
    contentType.toLowerCase().includes('text/event-stream') ||
    /^\s*data:/m.test(text)
  ) {
    return parseSseUsage(text);
  }
  return parseJsonUsage(text);
}

export type ObservedStreamOutcome = 'done' | 'cancelled' | 'error';

/**
 * Pass-through body wrapper that accumulates the text a consumer actually
 * reads and reports it once the stream ends (or is cancelled/errors). Used for
 * SSE responses so usage can be parsed after consumption without interfering
 * with the upstream reader. The outcome lets the model monitor release an
 * in-flight call as failed when the stream is aborted instead of completed.
 */
function wrapObservedUsage(
  response: Response,
  onConsumed: (text: string, outcome: ObservedStreamOutcome) => void,
): Response {
  if (!response.body) {
    return response;
  }
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = response.body.getReader();
  } catch {
    return response;
  }
  const decoder = new TextDecoder();
  let text = '';
  let finished = false;
  const finish = (outcome: ObservedStreamOutcome) => {
    if (finished) {
      return;
    }
    finished = true;
    text += decoder.decode();
    try {
      onConsumed(text, outcome);
    } catch {
      // Recording usage must never break the upstream response.
    }
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish('done');
          controller.close();
        } else {
          text += decoder.decode(value, { stream: true });
          controller.enqueue(value);
        }
      } catch (error) {
        finish('error');
        controller.error(error);
      }
    },
    async cancel(reason) {
      finish('cancelled');
      await reader.cancel(reason);
    },
  });
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function errorMessage(error: any): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return '模型调用失败';
}

/** undici 把底层错误放在 `error.cause`，限时/断连类错误需要同时看 error 和 cause。 */
function errorCode(error: any): string {
  return String(error?.code ?? error?.cause?.code ?? '');
}

function errorName(error: any): string {
  return String(error?.name ?? error?.cause?.name ?? '');
}

function isTimeoutError(error: any): boolean {
  const name = errorName(error);
  const code = errorCode(error);
  return (
    name.includes('Timeout') ||
    name === 'AbortError' ||
    /timeout/i.test(errorMessage(error)) ||
    code === 'ETIMEDOUT'
  );
}

/**
 * 网关/代理/undici 在收到响应头之前或读取响应体时超时。
 * 第十三轮把它单独归为 GATEWAY_TIMEOUT：不进入自动重试（避免再次触发网关
 * uncertain 锁队列），并给出明确提示，而不是笼统的「网络异常」。
 */
function isGatewayTimeout(error: any): boolean {
  const name = errorName(error);
  const code = errorCode(error);
  return (
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    name.includes('HeadersTimeout') ||
    name.includes('BodyTimeout')
  );
}

function isNetworkError(error: any): boolean {
  const code = errorCode(error);
  return [
    'ECONNRESET',
    'ECONNREFUSED',
    'ENOTFOUND',
    'EHOSTUNREACH',
    'EPIPE',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_SOCKET',
  ].includes(code);
}

function mapOpenAiError(error: any, signal?: AbortSignal): ModelGatewayError {
  if (error instanceof ModelGatewayError) {
    return error;
  }
  if (signal?.aborted) {
    return new ModelGatewayError('ABORTED', '已取消模型请求。');
  }
  if (isGatewayTimeout(error)) {
    const code = errorCode(error);
    const isHeaders = code === 'UND_ERR_HEADERS_TIMEOUT' || errorName(error).includes('HeadersTimeout');
    return new ModelGatewayError(
      'GATEWAY_TIMEOUT',
      isHeaders
        ? '模型请求等待响应头超时（headers timeout）。可能是网关/代理在固定时间（如 300 秒）无响应头时断开，或 undici 默认 300 秒上限；已启用流式与长超时，请检查网关与代理配置。'
        : '模型响应体读取超时（body timeout）。请检查网关/代理的空闲超时设置，或降低并发后重试。',
    );
  }
  if (isTimeoutError(error)) {
    return new ModelGatewayError(
      'TIMEOUT',
      '模型请求超时。本地模型首次加载可能较慢，可稍后重试或调大单次超时。',
    );
  }
  if (isNetworkError(error)) {
    return new ModelGatewayError('NETWORK_ERROR', '无法连接模型服务，请检查接口地址与网络。');
  }

  const status = Number(error?.status ?? 0);
  if (status === 401 || status === 403) {
    return new ModelGatewayError('AUTH_FAILED', '模型服务鉴权失败，请检查 API Key 与鉴权方式。');
  }
  if (status === 429) {
    return new ModelGatewayError('RATE_LIMITED', '模型服务限流，请降低并发或稍后重试。');
  }
  if (status === 413) {
    return new ModelGatewayError('CONTEXT_TOO_LONG', '本次请求超出模型上下文长度。');
  }
  if (status >= 500) {
    return new ModelGatewayError('SERVER_ERROR', '模型服务异常，请稍后重试。');
  }
  if (status === 400 || status === 404 || status === 422) {
    return new ModelGatewayError(
      'BAD_REQUEST',
      `模型服务拒绝了请求：${errorMessage(error).slice(0, 300)}`,
    );
  }
  if (status > 0) {
    return new ModelGatewayError(
      'BAD_RESPONSE',
      `模型服务返回异常状态（HTTP ${status}）。`,
    );
  }
  // 没有 HTTP 状态码的 fetch 失败（TCP 重置、DNS、连接中断等）按网络错误处理，
  // 不再落成含义模糊的 BAD_RESPONSE。
  if (error instanceof TypeError || /fetch failed/i.test(errorMessage(error))) {
    return new ModelGatewayError(
      'NETWORK_ERROR',
      '模型连接中断或无法连接模型服务，请检查接口地址、网络与网关日志。',
    );
  }
  return new ModelGatewayError('BAD_RESPONSE', `模型调用失败：${errorMessage(error).slice(0, 300)}`);
}

function resolveChannelSnapshot(
  registry: ModelRegistry,
  channel: WenyanChannel,
): ResolvedModelSnapshot {
  const meta = channel?.__neuromark;
  if (meta?.profileId) {
    return registry.resolveProfile(meta.profileId);
  }
  if (meta?.role) {
    return registry.resolveRole(meta.role);
  }
  throw new ModelGatewayError(
    'MODEL_ROLE_UNBOUND',
    '阅流通道缺少模型预设或角色信息，无法选择模型。',
  );
}

export class LlmClient {
  private readonly registry: ModelRegistry;
  private readonly fetchImpl: FetchImpl;
  private readonly runtimeTracker: RuntimeTracker | undefined;
  private readonly usageRecorder: LlmUsageSink | undefined;
  private readonly callTracker: ModelCallTracker | undefined;

  constructor(registry: ModelRegistry, options: LlmClientOptions = {}) {
    this.registry = registry;
    // 第十三轮：默认 fetch 使用显式放宽 headers/body 超时的 undici Agent，
    // 避免默认 300s headersTimeout 在应用 600s 超时前掐断长耗时判分请求。
    this.fetchImpl = options.fetchImpl ?? appFetch;
    this.runtimeTracker = options.runtimeTracker;
    this.usageRecorder = options.usageRecorder;
    this.callTracker = options.callTracker;
  }

  forRole(role: ModelRole): OpenAI {
    return this.forSnapshot(this.registry.resolveRole(role));
  }

  forProfile(profileId: string): OpenAI {
    return this.forSnapshot(this.registry.resolveProfile(profileId));
  }

  forSnapshot(snapshot: ResolvedModelSnapshot): OpenAI {
    return this.createSdkClient(snapshot, {
      timeoutMs: snapshot.profile.timeoutMs,
      maxRetries: 2,
    });
  }

  async complete(
    snapshot: ResolvedModelSnapshot,
    request: LlmChatRequest,
  ): Promise<LlmChatResult> {
    const client = this.createSdkClient(snapshot, {
      timeoutMs: request.timeoutMs ?? snapshot.profile.timeoutMs,
      maxRetries: request.maxRetries ?? 2,
    });
    const body: Record<string, unknown> = {
      model: snapshot.profile.modelId,
      messages: request.messages,
    };
    if (request.temperature !== undefined) {
      body.temperature = request.temperature;
    }
    if (request.maxTokens !== undefined) {
      body.max_tokens = request.maxTokens;
    }
    if (request.responseFormat === 'json') {
      body.response_format = { type: 'json_object' };
    }

    const startedAt = Date.now();
    const monitor = this.startMonitorCall(
      snapshot,
      {
        source: request.source,
        label: request.label,
        role: snapshot.role,
      },
      pickContextFields(request),
    );
    try {
      const raw = await client.chat.completions.create(body as any, {
        signal: request.signal,
      });
      const message = (raw as any).choices?.[0]?.message;
      if (!message) {
        throw new ModelGatewayError('BAD_RESPONSE', '模型没有返回可用消息。');
      }
      const reasoning =
        (typeof message.reasoning_content === 'string' && message.reasoning_content) ||
        (typeof message.reasoning === 'string' && message.reasoning) ||
        '';
      const usage = normalizeUsage((raw as any).usage);
      const latencyMs = Date.now() - startedAt;
      const result: LlmChatResult = {
        content: extractContent(message.content),
        reasoning,
        finishReason: (raw as any).choices?.[0]?.finish_reason ?? null,
        usage,
        raw,
        model: snapshot.profile.modelId,
        latencyMs,
      };
      this.finishMonitorCall(monitor, 'completed', usage);
      if (request.source) {
        // Await so callers (e.g. "从题目图片生成参考答案") can rely on the
        // usage row existing as soon as complete() resolves. The measured
        // latency is persisted as durationMs (round 8 electricity billing).
        await this.recordUsage(
          snapshot,
          {
            source: request.source,
            label: request.label,
            ...pickContextFields(request),
          },
          usage,
          latencyMs,
        );
      }
      return result;
    } catch (error) {
      this.finishMonitorCall(monitor, 'failed', null);
      throw mapOpenAiError(error, request.signal);
    }
  }

  /**
   * One HTTP attempt for the 文砚判 bridge. Upstream src/llm.js owns retries,
   * timeouts and error classification; this method intentionally never retries.
   */
  async sendOnceForWenyan(input: {
    channel: WenyanChannel;
    url: string;
    init?: RequestInit;
    /** Recognised OCR/OMR calls may explicitly route to another role slot. */
    role?: ModelRole;
    /**
     * When provided, the attempt's token usage is recorded after the response
     * is consumed (SSE) or read (JSON), attributed to this source/label.
     * Omit for connection tests / probes that should not be counted.
     */
    usage?: LlmUsageContext;
    /**
     * Call label used only for model-monitor tracking when `usage` is omitted
     * (e.g. the `test` connectivity probe). Never written to usage records.
     */
    label?: string;
  }): Promise<Response> {
    const snapshots = input.channel?.__neuromarkSnapshots;
    const frozenRole = input.role ? snapshots?.byRole?.[input.role] : undefined;
    const frozenRecognitionProfileId =
      input.role === 'vision'
        ? (
            input.channel?.recognition as
              | { __neuromark?: { profileId?: string } }
              | undefined
          )?.__neuromark?.profileId
        : undefined;
    const snapshot =
      frozenRole ??
      (input.role
        ? frozenRecognitionProfileId
          ? this.registry.resolveProfile(frozenRecognitionProfileId)
          : this.registry.resolveRole(input.role)
        : snapshots?.primary ??
          resolveChannelSnapshot(this.registry, input.channel));
    const trackingRole = input.role ?? snapshot.role;
    const monitor = this.startMonitorCall(
      snapshot,
      {
        source: input.usage?.source,
        label: input.usage?.label ?? input.label,
        role: trackingRole,
      },
      pickContextFields(input.usage ?? {}),
    );
    // Round 8: measure each bridge attempt from before the HTTP request until
    // its usage is parsed (JSON clone) or the SSE stream is fully consumed.
    const startedAt = Date.now();
    let response: Response;
    try {
      response = await this.performRequest(snapshot, input.init, trackingRole);
    } catch (error) {
      // Network error / timeout / abort before headers: release the active call.
      // 第十三轮：在这里就归一化错误，让上游拿到明确的 TIMEOUT / GATEWAY_TIMEOUT /
      // NETWORK_ERROR，而不是把 fetch 原始 TypeError 丢给 llm.js 落成 NETWORK_ERROR。
      // 不传 signal：应用层自己的 600s AbortSignal 由 llm.js 根据 abortedByCaller /
      // controller.signal.aborted 判定为 TIMEOUT，避免被误标成 ABORTED。
      this.finishMonitorCall(monitor, 'failed', null);
      throw mapOpenAiError(error);
    }
    if (!input.usage || !this.usageRecorder) {
      // Untracked-for-usage probes: finish at response-headers time so the
      // active call never leaks; non-2xx responses count as failed attempts.
      this.finishMonitorCall(monitor, response.ok ? 'completed' : 'failed', null);
      return response;
    }
    return this.observeWenyanUsage(
      response,
      snapshot,
      input.usage,
      monitor,
      startedAt,
    );
  }

  /**
   * Records Wenyan bridge usage without disturbing the upstream reader:
   * - JSON responses are cloned and awaited before the response is handed back;
   * - SSE responses are wrapped so usage is parsed only after the consumer has
   *   read the stream to completion;
   * - the model-monitor call is finished exactly once: completed on a fully
   *   consumed stream/read, failed on HTTP error, stream error or cancellation.
   * Only successful (`response.ok`) responses with real usage are recorded.
   *
   * `startedAt` is the attempt start (before the request); the elapsed time at
   * parse/stream-consumption time becomes the record's `durationMs`.
   */
  private async observeWenyanUsage(
    response: Response,
    snapshot: ResolvedModelSnapshot,
    context: LlmUsageContext,
    monitor: ModelCallHandle | undefined,
    startedAt: number,
  ): Promise<Response> {
    if (!response.ok || !response.body) {
      this.finishMonitorCall(monitor, response.ok ? 'completed' : 'failed', null);
      return response;
    }
    const elapsedMs = (): number => Math.max(0, Date.now() - startedAt);
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.toLowerCase().includes('text/event-stream')) {
      return wrapObservedUsage(response, (text, outcome) => {
        const usage = parseUsageFromResponseText(text, contentType);
        const durationMs = elapsedMs();
        this.finishMonitorCall(
          monitor,
          outcome === 'done' ? 'completed' : 'failed',
          usage,
        );
        void this.recordUsage(snapshot, context, usage, durationMs);
      });
    }
    try {
      // Read a clone so the original body stays untouched for upstream res.text().
      const clone = response.clone();
      const text = await clone.text();
      const usage = parseUsageFromResponseText(text, contentType);
      const durationMs = elapsedMs();
      this.finishMonitorCall(monitor, 'completed', usage);
      await this.recordUsage(snapshot, context, usage, durationMs);
      return response;
    } catch {
      // Clone/text unavailable (e.g. exotic Response): fall back to pass-through.
      return wrapObservedUsage(response, (text, outcome) => {
        const usage = parseUsageFromResponseText(text, contentType);
        const durationMs = elapsedMs();
        this.finishMonitorCall(
          monitor,
          outcome === 'done' ? 'completed' : 'failed',
          usage,
        );
        void this.recordUsage(snapshot, context, usage, durationMs);
      });
    }
  }

  /**
   * Best-effort usage persistence. Recording failures are swallowed so a
   * diagnostics/accounting problem never fails an otherwise successful model
   * call. The provider/profile metadata comes from the frozen snapshot and
   * `durationMs` from the caller's measurement (or the context override).
   */
  private async recordUsage(
    snapshot: ResolvedModelSnapshot,
    context: LlmUsageContext,
    usage: NormalizedModelUsage | null,
    durationMs: number | null = null,
  ): Promise<void> {
    if (!this.usageRecorder || !hasAnyTokenUsage(usage)) {
      return;
    }
    try {
      await this.usageRecorder.recordUsage({
        source: context.source,
        label: context.label,
        paperId: context.paperId ?? null,
        paperLabel: context.paperLabel ?? null,
        questionId: context.questionId ?? null,
        questionLabel: context.questionLabel ?? null,
        model: snapshot.profile.modelId,
        usage,
        providerId: snapshot.provider.id,
        providerName: snapshot.provider.name,
        profileId: snapshot.profile.id,
        durationMs: durationMs ?? context.durationMs ?? null,
      });
    } catch {
      // Never break a successful model response because usage logging failed.
    }
  }

  /**
   * Starts a model-monitor entry for one app call. Returns undefined when no
   * tracker is wired or tracking fails for any reason (tracking is best-effort
   * and must never affect the model call itself).
   */
  private startMonitorCall(
    snapshot: ResolvedModelSnapshot,
    context: {
      source?: LlmUsageContext['source'];
      label?: string;
      role: ModelRole;
    },
    fields: LlmUsageContextFields,
  ): ModelCallHandle | undefined {
    if (!this.callTracker) {
      return undefined;
    }
    try {
      const { source, sourceLabel } = describeUsageSource(context.source);
      return this.callTracker.begin({
        source,
        sourceLabel,
        label: normalizeMonitorLabel(context.label) ?? sourceLabel,
        model: snapshot.profile.modelId,
        providerName: snapshot.provider.name,
        role: context.role,
        paperId: fields.paperId ?? null,
        paperLabel: fields.paperLabel ?? null,
        questionId: fields.questionId ?? null,
        questionLabel: fields.questionLabel ?? null,
      });
    } catch {
      return undefined;
    }
  }

  private finishMonitorCall(
    handle: ModelCallHandle | undefined,
    status: 'completed' | 'failed',
    usage: NormalizedModelUsage | null,
  ): void {
    if (!handle) {
      return;
    }
    try {
      handle.finish({
        status,
        inputTokens: usage?.inputTokens ?? null,
        outputTokens: usage?.outputTokens ?? null,
        cacheReadTokens: usage?.cacheReadTokens ?? null,
      });
    } catch {
      // Monitor bookkeeping must never break a model response.
    }
  }

  private createSdkClient(
    snapshot: ResolvedModelSnapshot,
    options: { timeoutMs: number; maxRetries: number },
  ): OpenAI {
    const fetchImpl: FetchImpl = async (_url, init) =>
      this.performRequest(snapshot, init);
    return new OpenAI({
      apiKey: snapshot.apiKey || 'local-model-gateway',
      baseURL: snapshot.provider.baseUrl,
      timeout: options.timeoutMs,
      maxRetries: options.maxRetries,
      fetch: fetchImpl as any,
    });
  }

  private async performRequest(
    snapshot: ResolvedModelSnapshot,
    init?: RequestInit,
    trackingRole: ModelRole = snapshot.role,
  ): Promise<Response> {
    const body = finalizeRequestBody(snapshot, init?.body);
    const headers = buildHeaders(snapshot, init?.headers);
    if (body.stream === true) {
      headers.set('accept', 'text/event-stream');
    }
    const url = normalizeEndpoint(snapshot.provider.baseUrl, '/chat/completions');
    const release = this.runtimeTracker?.begin(
      snapshot.provider.id,
      trackingRole,
    );
    try {
      const response = await this.fetchImpl(url, {
        method: init?.method ?? 'POST',
        headers,
        body: JSON.stringify(body),
        signal: init?.signal,
      });
      if (body.stream === true) {
        return wrapTrackedStream(response, release);
      }
      release?.();
      return response;
    } catch (error) {
      release?.();
      throw error;
    }
  }
}
