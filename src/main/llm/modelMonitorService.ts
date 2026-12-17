import type {
  ModelCenterState,
  ModelMonitorCall,
  ModelMonitorGatewayActivity,
  ModelMonitorGatewayRequest,
  ModelMonitorSnapshot,
  ModelRole,
  ProviderView,
} from '@preload/contracts';
import { isLocalGatewayProvider } from './localGateway';
import type { ModelCallTracker } from './modelCallTracker';
import { buildProviderHeaders } from './providerHttp';
import type { ModelRegistry } from './registry';

/**
 * Round 7 model monitor backend.
 *
 * Two independent sources are merged on every `models:get-monitor` read:
 * 1. `ModelCallTracker` — every in-flight/completed app model call (paper /
 *    student / question context, tokens, status);
 * 2. the local Strata gateway's `GET {gatewayRoot}/metrics` — live engine
 *    activity, recent engine requests, conversation-cache reuse, totals and
 *    hardware telemetry.
 *
 * Completed app calls are matched to recent gateway requests (same model and
 * near start time, preferring exact input/output token matches) so the UI can
 * show real engine prefill/decode speeds next to each call. Gateway requests
 * that match no app call are returned as `externalRequests`.
 *
 * Gateway polling is on-demand (once per snapshot read, coalescing concurrent
 * reads) with a short timeout; the existing `StrataStatusService` poller is
 * left untouched so the two features do not compete for timers.
 */

type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

export interface ModelMonitorServiceOptions {
  fetchImpl?: FetchImpl;
  /** Epoch milliseconds source; injectable for tests. */
  now?: () => number;
  /** Timeout for one `GET /metrics` poll (default 1200ms). */
  pollTimeoutMs?: number;
  /** Max |gatewayStart - callStart| for a time-based match (default 5000ms). */
  matchWindowMs?: number;
  /** Max start skew for a token-exact match (default 60000ms). */
  tokenMatchWindowMs?: number;
  /** How many recent gateway requests to expose (default 12). */
  maxRecentRequests?: number;
}

const DEFAULT_POLL_TIMEOUT_MS = 1200;
const DEFAULT_MATCH_WINDOW_MS = 5000;
const DEFAULT_TOKEN_MATCH_WINDOW_MS = 60_000;
const DEFAULT_MAX_RECENT_REQUESTS = 12;
const BYTES_PER_GIB = 1024 * 1024 * 1024;

function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function roundTo(value: number, digits: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return String(error ?? '未知错误');
}

/* ---------------------------------------------------------------------------
 * URL / provider selection
 * ------------------------------------------------------------------------- */

/**
 * The local Strata gateway serves `/metrics` at its root, while the OpenAI
 * compatible base URL configured in the app normally ends with `/v1`
 * (e.g. `http://127.0.0.1:8080/v1`). Strip a trailing `/v1` before appending.
 */
export function resolveGatewayMetricsUrl(baseUrl: string): string {
  const trimmed = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  const root = trimmed.replace(/\/v1$/i, '');
  return `${root}/metrics`;
}

const GATEWAY_ROLE_PREFERENCE: ModelRole[] = [
  'grader',
  'vision',
  'omr_qid',
  'rubric_assistant',
];

/**
 * Picks which local-gateway provider the monitor polls. Prefer the provider
 * bound to the grader/vision/omr/rubric roles (actual grading traffic), then
 * fall back to the first local provider.
 */
export function pickLocalGatewayProvider(
  state: Pick<ModelCenterState, 'providers' | 'profiles' | 'bindings'>,
): ProviderView | null {
  const locals = (Array.isArray(state?.providers) ? state.providers : []).filter(
    (provider) => isLocalGatewayProvider(provider),
  );
  if (!locals.length) {
    return null;
  }
  for (const role of GATEWAY_ROLE_PREFERENCE) {
    const binding = state?.bindings?.[role];
    const profileId = binding?.effectiveProfileId ?? binding?.profileId ?? null;
    if (!profileId) {
      continue;
    }
    const profile = (state.profiles ?? []).find((item) => item.id === profileId);
    if (!profile) {
      continue;
    }
    const provider = locals.find((item) => item.id === profile.providerId);
    if (provider) {
      return provider;
    }
  }
  return locals[0];
}

/* ---------------------------------------------------------------------------
 * Pure `/metrics` mapping
 * ------------------------------------------------------------------------- */

export function mapGatewayActivity(live: unknown): ModelMonitorGatewayActivity | null {
  if (!live || typeof live !== 'object' || Array.isArray(live)) {
    return null;
  }
  const raw = live as Record<string, unknown>;
  const rawSlots = Array.isArray(raw.slots) ? raw.slots : [];
  const slots = rawSlots
    .filter((slot): slot is Record<string, unknown> => Boolean(slot) && typeof slot === 'object')
    .map((slot, index) => ({
      slot: finiteNumber(slot.slot) ?? index,
      state: stringOrNull(slot.state) ?? 'idle',
      heldTokens: finiteNumber(slot.held_tokens),
    }));
  return {
    state: stringOrNull(raw.state),
    phase: stringOrNull(raw.phase),
    promptTokens: finiteNumber(raw.prompt_tokens),
    promptRead: finiteNumber(raw.prompt_read),
    promptTotal: finiteNumber(raw.prompt_total),
    generated: finiteNumber(raw.generated),
    maxTokens: finiteNumber(raw.max_tokens),
    elapsedSeconds: finiteNumber(raw.elapsed_s),
    decodeTokPerSecond: finiteNumber(raw.tok_s),
    decodeTokPerSecondMean: finiteNumber(raw.tok_s_mean),
    prefillTokPerSecond: finiteNumber(raw.prefill_tok_s_mean),
    reusedTokens: finiteNumber(raw.reused),
    parallel: finiteNumber(raw.parallel),
    running: finiteNumber(raw.running),
    queued: finiteNumber(raw.queued),
    waiting: finiteNumber(raw.waiting),
    slots,
  };
}

/**
 * Maps one gateway `requests[]` row. Derived speeds:
 * - `prefillTokPerSecond` = fresh prompt tokens / prefill seconds, where
 *   fresh = prompt_tokens - reused;
 * - `decodeTokPerSecond` = the engine's `decode_tok_s`.
 * Streaming rows may have null token/count fields, so every field is nullable.
 */
export function mapGatewayRequest(raw: unknown, fallbackIndex = 0): ModelMonitorGatewayRequest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const row = raw as Record<string, unknown>;
  const timeSeconds = finiteNumber(row.time);
  if (timeSeconds === null) {
    return null;
  }
  const startedAtMs = Math.round(timeSeconds * 1000);
  const durationSeconds = finiteNumber(row.duration_s);
  const promptTokens = finiteNumber(row.prompt_tokens);
  const reusedTokens = finiteNumber(row.reused);
  const outputTokens = finiteNumber(row.output_tokens);
  const promptMs = finiteNumber(row.prompt_ms);
  const decodeMs = finiteNumber(row.decode_ms);
  let prefillTokPerSecond: number | null = null;
  if (promptTokens !== null && promptMs !== null && promptMs > 0) {
    const fresh = Math.max(0, promptTokens - (reusedTokens ?? 0));
    prefillTokPerSecond = roundTo(fresh / (promptMs / 1000), 3);
  }
  const id =
    stringOrNull(row.id) ||
    `gw_${startedAtMs}_${Math.max(0, Math.round(Number(fallbackIndex) || 0))}`;
  return {
    id,
    startedAt: new Date(startedAtMs).toISOString(),
    durationMs: durationSeconds === null ? null : Math.round(durationSeconds * 1000),
    promptTokens,
    reusedTokens,
    outputTokens,
    prefillMs: promptMs,
    decodeMs,
    prefillTokPerSecond,
    decodeTokPerSecond: finiteNumber(row.decode_tok_s),
    firstTokenSeconds: finiteNumber(row.first_engine_token_s),
    finish: stringOrNull(row.finish),
  };
}

/** Maps gateway `requests[]`, newest first, keeping at most `maxRecent`. */
export function mapGatewayRequests(
  rawRequests: unknown,
  maxRecent = DEFAULT_MAX_RECENT_REQUESTS,
): ModelMonitorGatewayRequest[] {
  const list = Array.isArray(rawRequests) ? rawRequests : [];
  const mapped = list
    .map((raw, index) => mapGatewayRequest(raw, index))
    .filter((item): item is ModelMonitorGatewayRequest => Boolean(item));
  // Gateway order is not guaranteed (ring buffer); sort by start time desc.
  mapped.sort(
    (left, right) =>
      Date.parse(right.startedAt) - Date.parse(left.startedAt) ||
      right.id.localeCompare(left.id),
  );
  const limit =
    Number.isFinite(maxRecent) && maxRecent > 0
      ? Math.floor(maxRecent)
      : DEFAULT_MAX_RECENT_REQUESTS;
  return mapped.slice(0, limit);
}

export function mapGatewayCache(
  raw: unknown,
): ModelMonitorSnapshot['gateway']['cache'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const source = raw as Record<string, unknown>;
  const requests = finiteNumber(source.requests) ?? 0;
  const requestsReused = finiteNumber(source.requests_reused) ?? 0;
  const reusedTokens = finiteNumber(source.reused_tokens) ?? 0;
  const promptTokens = finiteNumber(source.prompt_tokens) ?? 0;
  return {
    requests,
    requestsReused,
    reusedTokens,
    promptTokens,
    // Token reuse rate as a 0..1 fraction (reused prompt tokens / prompt tokens).
    reuseRate: promptTokens > 0 ? roundTo(reusedTokens / promptTokens, 6) : 0,
  };
}

export function mapGatewayTotals(
  raw: unknown,
): ModelMonitorSnapshot['gateway']['totals'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const source = raw as Record<string, unknown>;
  return {
    requests: finiteNumber(source.requests) ?? 0,
    promptTokens: finiteNumber(source.prompt_tokens) ?? 0,
    reusedTokens: finiteNumber(source.reused) ?? 0,
    outputTokens: finiteNumber(source.output_tokens) ?? 0,
    promptMs: finiteNumber(source.prompt_ms) ?? 0,
    decodeMs: finiteNumber(source.decode_ms) ?? 0,
  };
}

export function mapGatewayHardware(
  raw: unknown,
): ModelMonitorSnapshot['gateway']['hardware'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const source = raw as Record<string, unknown>;
  const ramUsedBytes = finiteNumber(source.ram_used);
  const ramTotalBytes = finiteNumber(source.ram_total);
  return {
    gpuUtil: finiteNumber(source.gpu_util),
    gpuTemp: finiteNumber(source.gpu_temp),
    gpuPower: finiteNumber(source.gpu_power),
    ramUsedGb:
      ramUsedBytes === null ? null : roundTo(ramUsedBytes / BYTES_PER_GIB, 2),
    ramTotalGb:
      ramTotalBytes === null ? null : roundTo(ramTotalBytes / BYTES_PER_GIB, 2),
  };
}

export function emptyGatewaySnapshot(
  baseUrl: string | null,
  providerName: string | null,
  error: string | null,
): ModelMonitorSnapshot['gateway'] {
  return {
    available: false,
    baseUrl,
    providerName,
    model: null,
    activity: null,
    recentRequests: [],
    cache: null,
    totals: null,
    hardware: null,
    error,
  };
}

/**
 * Maps a successful `GET /metrics` body into the snapshot's `gateway` block.
 * `engine.model` is exposed as `gateway.model`; `live` drives activity;
 * `requests` are mapped newest-first and capped at `maxRecentRequests`.
 */
export function mapGatewayMetrics(
  body: unknown,
  target: { baseUrl: string | null; providerName: string | null },
  options: { maxRecentRequests?: number } = {},
): ModelMonitorSnapshot['gateway'] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return emptyGatewaySnapshot(
      target.baseUrl,
      target.providerName,
      '网关返回内容不是合法 JSON',
    );
  }
  const root = body as Record<string, unknown>;
  const engine =
    root.engine && typeof root.engine === 'object' && !Array.isArray(root.engine)
      ? (root.engine as Record<string, unknown>)
      : {};
  return {
    available: true,
    baseUrl: target.baseUrl,
    providerName: target.providerName,
    model: stringOrNull(engine.model),
    activity: mapGatewayActivity(root.live),
    recentRequests: mapGatewayRequests(root.requests, options.maxRecentRequests),
    cache: mapGatewayCache(root.conversation_cache),
    totals: mapGatewayTotals(root.totals),
    hardware: mapGatewayHardware(root.hardware),
    error: null,
  };
}

/* ---------------------------------------------------------------------------
 * App-call <-> gateway-request matching
 * ------------------------------------------------------------------------- */

export interface GatewayMatchOptions {
  /** Loaded engine model (`engine.model`); unknown/empty disables the model check. */
  engineModel?: string | null;
  /** Time window for time-based matching (default 5000ms). */
  windowMs?: number;
  /** Wider window allowed when input+output token counts match exactly (default 60s). */
  tokenWindowMs?: number;
}

export interface GatewayMatchResult {
  /** callId -> matched gateway request. */
  matches: Map<string, ModelMonitorGatewayRequest>;
  /** Gateway request ids matched to at least one recent app call. */
  matchedRequestIds: Set<string>;
}

type MatchPair = {
  callId: string;
  request: ModelMonitorGatewayRequest;
  tier: number;
  dt: number;
};

/**
 * Matches completed/failed app calls to gateway recent requests.
 *
 * Candidate ranking (best first, greedy one-to-one assignment):
 * - tier 4: exact input+output token match (fresh=prompt-reused is not used:
 *   app usage inputTokens is the full prompt tokens; gateway `prompt_tokens`
 *   is also the full prompt) within `tokenWindowMs`, regardless of model string
 *   (the usage numbers came from that very response, so it is definitive);
 * - tier 3: same model (or unknown engine/call model) and |start skew| <= 5s;
 * - tier 2: |start skew| <= 5s even if the model strings differ (covers alias
 *   naming in profiles while still requiring a tight time match).
 * Ties are broken by the smallest start skew; remaining ties deterministically
 * by call id / request id so repeated snapshots are stable.
 */
export function matchRecentCallsToGatewayRequests(
  calls: ModelMonitorCall[],
  requests: ModelMonitorGatewayRequest[],
  options: GatewayMatchOptions = {},
): GatewayMatchResult {
  const windowMs =
    Number.isFinite(Number(options.windowMs)) && Number(options.windowMs) >= 0
      ? Number(options.windowMs)
      : DEFAULT_MATCH_WINDOW_MS;
  const tokenWindowMs =
    Number.isFinite(Number(options.tokenWindowMs)) &&
    Number(options.tokenWindowMs) >= 0
      ? Number(options.tokenWindowMs)
      : DEFAULT_TOKEN_MATCH_WINDOW_MS;
  const engineModel = stringOrNull(options.engineModel);

  const callEntries = (Array.isArray(calls) ? calls : [])
    .filter((call) => call && call.status !== 'running')
    .map((call) => ({ call, startMs: Date.parse(call.startedAt) }))
    .filter((entry) => Number.isFinite(entry.startMs));
  const requestEntries = (Array.isArray(requests) ? requests : [])
    .map((request) => ({ request, startMs: Date.parse(request.startedAt) }))
    .filter((entry) => Number.isFinite(entry.startMs));

  const pairs: MatchPair[] = [];
  for (const { call, startMs } of callEntries) {
    const callModel = stringOrNull(call.model);
    const modelOk = !engineModel || !callModel || callModel === engineModel;
    for (const { request, startMs: gwStartMs } of requestEntries) {
      const dt = Math.abs(gwStartMs - startMs);
      const tokensKnown =
        call.inputTokens !== null &&
        call.inputTokens !== undefined &&
        call.outputTokens !== null &&
        call.outputTokens !== undefined &&
        request.promptTokens !== null &&
        request.outputTokens !== null;
      const tokensExact =
        tokensKnown &&
        call.inputTokens === request.promptTokens &&
        call.outputTokens === request.outputTokens;
      let tier = 0;
      if (tokensExact && dt <= tokenWindowMs) {
        tier = 4;
      } else if (modelOk && dt <= windowMs) {
        tier = 3;
      } else if (dt <= windowMs) {
        tier = 2;
      }
      if (tier > 0) {
        pairs.push({ callId: call.id, request, tier, dt });
      }
    }
  }

  pairs.sort(
    (left, right) =>
      right.tier - left.tier ||
      left.dt - right.dt ||
      left.callId.localeCompare(right.callId) ||
      left.request.id.localeCompare(right.request.id),
  );

  const matches = new Map<string, ModelMonitorGatewayRequest>();
  const matchedRequestIds = new Set<string>();
  for (const pair of pairs) {
    if (matches.has(pair.callId) || matchedRequestIds.has(pair.request.id)) {
      continue;
    }
    matches.set(pair.callId, pair.request);
    matchedRequestIds.add(pair.request.id);
  }
  return { matches, matchedRequestIds };
}

/** Fallback speed estimate when no engine measurement was matched. */
export function estimateDecodeTokPerSecond(call: {
  outputTokens: number | null;
  durationMs: number | null;
}): number | null {
  if (
    call.outputTokens === null ||
    call.outputTokens === undefined ||
    call.durationMs === null ||
    call.durationMs === undefined ||
    call.durationMs <= 0
  ) {
    return null;
  }
  return roundTo(call.outputTokens / (call.durationMs / 1000), 3);
}

/**
 * Merges app calls with gateway measurements: attaches `engine` to matched
 * recent calls, computes the fallback estimate only when no engine matched,
 * leaves active calls engine-less, and reports unmatched recent gateway
 * requests as `externalRequests`.
 */
export function mergeMonitorCalls(input: {
  activeCalls: ModelMonitorCall[];
  recentCalls: ModelMonitorCall[];
  gateway: ModelMonitorSnapshot['gateway'];
  options?: GatewayMatchOptions;
}): {
  activeCalls: ModelMonitorCall[];
  recentCalls: ModelMonitorCall[];
  externalRequests: ModelMonitorGatewayRequest[];
} {
  const recentCalls = [...(input.recentCalls ?? [])];
  const match = matchRecentCallsToGatewayRequests(
    recentCalls,
    input.gateway.recentRequests,
    { engineModel: input.gateway.model, ...(input.options ?? {}) },
  );
  const activeCalls = (input.activeCalls ?? []).map((call) => ({
    ...call,
    engine: null,
    estimatedDecodeTokPerSecond: null,
  }));
  const mergedRecent = recentCalls.map((call) => {
    const engine = match.matches.get(call.id) ?? null;
    return {
      ...call,
      engine,
      estimatedDecodeTokPerSecond: engine
        ? null
        : estimateDecodeTokPerSecond(call),
    };
  });
  const externalRequests = input.gateway.recentRequests.filter(
    (request) => !match.matchedRequestIds.has(request.id),
  );
  return {
    activeCalls,
    recentCalls: mergedRecent,
    externalRequests,
  };
}

/* ---------------------------------------------------------------------------
 * Service
 * ------------------------------------------------------------------------- */

export class ModelMonitorService {
  private readonly registry: ModelRegistry;
  private readonly tracker: ModelCallTracker;
  private readonly fetchImpl: FetchImpl;
  private readonly nowMs: () => number;
  private readonly pollTimeoutMs: number;
  private readonly matchWindowMs: number;
  private readonly tokenMatchWindowMs: number;
  private readonly maxRecentRequests: number;
  private inflight: Promise<ModelMonitorSnapshot> | null = null;

  constructor(
    registry: ModelRegistry,
    tracker: ModelCallTracker,
    options: ModelMonitorServiceOptions = {},
  ) {
    this.registry = registry;
    this.tracker = tracker;
    this.fetchImpl =
      options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
    this.nowMs = options.now ?? (() => Date.now());
    this.pollTimeoutMs =
      Number(options.pollTimeoutMs) > 0
        ? Number(options.pollTimeoutMs)
        : DEFAULT_POLL_TIMEOUT_MS;
    this.matchWindowMs =
      options.matchWindowMs !== undefined &&
      Number.isFinite(Number(options.matchWindowMs))
        ? Number(options.matchWindowMs)
        : DEFAULT_MATCH_WINDOW_MS;
    this.tokenMatchWindowMs =
      options.tokenMatchWindowMs !== undefined &&
      Number.isFinite(Number(options.tokenMatchWindowMs))
        ? Number(options.tokenMatchWindowMs)
        : DEFAULT_TOKEN_MATCH_WINDOW_MS;
    this.maxRecentRequests =
      Number(options.maxRecentRequests) > 0
        ? Math.floor(Number(options.maxRecentRequests))
        : DEFAULT_MAX_RECENT_REQUESTS;
  }

  /**
   * One monitor snapshot. Concurrent reads coalesce onto the same gateway
   * poll; every read still reflects the current app-call tracker state.
   */
  async getSnapshot(): Promise<ModelMonitorSnapshot> {
    if (this.inflight) {
      return this.inflight;
    }
    const task = this.buildSnapshot();
    this.inflight = task;
    try {
      return await task;
    } finally {
      if (this.inflight === task) {
        this.inflight = null;
      }
    }
  }

  private async buildSnapshot(): Promise<ModelMonitorSnapshot> {
    const gateway = await this.readGateway();
    const { activeCalls, recentCalls } = this.tracker.snapshot();
    const merged = mergeMonitorCalls({
      activeCalls,
      recentCalls,
      gateway,
      options: {
        windowMs: this.matchWindowMs,
        tokenWindowMs: this.tokenMatchWindowMs,
      },
    });
    return {
      sampledAt: new Date(this.nowMs()).toISOString(),
      gateway,
      activeCalls: merged.activeCalls,
      recentCalls: merged.recentCalls,
      externalRequests: merged.externalRequests,
    };
  }

  private async readGateway(): Promise<ModelMonitorSnapshot['gateway']> {
    let state: ModelCenterState;
    try {
      state = this.registry.getState();
    } catch (error) {
      return emptyGatewaySnapshot(null, null, errorText(error));
    }
    const provider = pickLocalGatewayProvider(state);
    if (!provider) {
      return emptyGatewaySnapshot(null, null, '未配置本机网关');
    }
    const target = {
      baseUrl: provider.baseUrl || null,
      providerName: provider.name || null,
    };
    let apiKey = '';
    let keyError: string | null = null;
    try {
      apiKey = this.registry.resolveProvider(provider.id).apiKey;
    } catch (error) {
      keyError = errorText(error);
    }
    let response: Response;
    try {
      response = await this.fetchImpl(resolveGatewayMetricsUrl(provider.baseUrl), {
        method: 'GET',
        headers: buildProviderHeaders(provider, apiKey),
        signal: AbortSignal.timeout(this.pollTimeoutMs),
      });
    } catch (error) {
      const name = String((error as { name?: unknown } | null)?.name ?? '');
      const message =
        name === 'TimeoutError' || name === 'AbortError'
          ? '网关响应超时'
          : errorText(error) || '网关不可用';
      return emptyGatewaySnapshot(target.baseUrl, target.providerName, message);
    }
    if (!response.ok) {
      const status = response.status;
      return emptyGatewaySnapshot(
        target.baseUrl,
        target.providerName,
        keyError ? `HTTP ${status}（无法读取 API Key）` : `HTTP ${status}`,
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return emptyGatewaySnapshot(
        target.baseUrl,
        target.providerName,
        '网关返回内容不是合法 JSON',
      );
    }
    return mapGatewayMetrics(body, target, {
      maxRecentRequests: this.maxRecentRequests,
    });
  }
}
