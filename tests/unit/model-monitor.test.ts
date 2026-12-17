import { describe, expect, it, vi } from 'vitest';
import type {
  ModelCenterState,
  ModelMonitorCall,
  ModelMonitorGatewayRequest,
  ModelProfileView,
  ProviderView,
  RoleBindingView,
} from '@preload/contracts';
import { ModelCallTracker } from '@main/llm/modelCallTracker';
import {
  ModelMonitorService,
  estimateDecodeTokPerSecond,
  mapGatewayActivity,
  mapGatewayCache,
  mapGatewayHardware,
  mapGatewayMetrics,
  mapGatewayRequests,
  mapGatewayTotals,
  matchRecentCallsToGatewayRequests,
  mergeMonitorCalls,
  pickLocalGatewayProvider,
  resolveGatewayMetricsUrl,
} from '@main/llm/modelMonitorService';

const T0 = Date.parse('2026-12-16T10:00:00.000Z');
const ENGINE_MODEL = 'qwen4-35b-a3b-20k';

function makeCall(overrides: Partial<ModelMonitorCall> = {}): ModelMonitorCall {
  return {
    id: 'call-1',
    status: 'completed',
    source: 'wenyan-grading',
    sourceLabel: '阅流 · 主判分',
    label: '判分',
    model: ENGINE_MODEL,
    providerName: '本机 Strata',
    role: 'grader',
    paperId: '杜秋辰(67.50分)1面',
    paperLabel: '杜秋辰(67.50分)1面',
    questionId: '37（1）',
    questionLabel: '第37（1）题',
    startedAt: new Date(T0).toISOString(),
    durationMs: 80_000,
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 100,
    engine: null,
    estimatedDecodeTokPerSecond: null,
    ...overrides,
  };
}

function makeGatewayRequest(
  overrides: Partial<ModelMonitorGatewayRequest> = {},
): ModelMonitorGatewayRequest {
  return {
    id: 'gw-1',
    startedAt: new Date(T0).toISOString(),
    durationMs: 80_000,
    promptTokens: 1000,
    reusedTokens: 0,
    outputTokens: 200,
    prefillMs: 500,
    decodeMs: 79_500,
    prefillTokPerSecond: 2000,
    decodeTokPerSecond: 40,
    firstTokenSeconds: 0.6,
    finish: 'stop',
    ...overrides,
  };
}

function makeProvider(overrides: Partial<ProviderView> = {}): ProviderView {
  return {
    id: 'provider-local',
    name: '本机 Strata',
    protocol: 'strata',
    baseUrl: 'http://127.0.0.1:8080/v1',
    authType: 'bearer',
    hasApiKey: true,
    apiKeyStorage: 'safeStorage',
    models: [],
    modelsFetchedAt: null,
    pricing: null,
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    ...overrides,
  };
}

function makeProfile(overrides: Partial<ModelProfileView> = {}): ModelProfileView {
  return {
    id: 'profile-grader',
    providerId: 'provider-local',
    modelId: ENGINE_MODEL,
    alias: '主判分',
    contextLimit: 32768,
    defaultConcurrency: 2,
    timeoutMs: 180000,
    supportsVision: false,
    reasoningEffort: 'none',
    reasoningBudgetTokens: 0,
    extraBody: {},
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    ...overrides,
  };
}

function binding(role: RoleBindingView['role'], profileId: string | null): RoleBindingView {
  return {
    role,
    profileId,
    effectiveProfileId: profileId,
    updatedAt: profileId ? '2026-12-15T00:00:00.000Z' : null,
  };
}

function makeState(overrides: Partial<ModelCenterState> = {}): ModelCenterState {
  return {
    providers: [makeProvider()],
    profiles: [makeProfile()],
    bindings: {
      grader: binding('grader', 'profile-grader'),
      vision: binding('vision', null),
      omr_qid: binding('omr_qid', null),
      rubric_assistant: binding('rubric_assistant', null),
    },
    secretStorageAvailable: true,
    notices: [],
    migration: { migrated: false, migratedAt: null },
    ...overrides,
  };
}

function gatewayBody(overrides: Record<string, any> = {}) {
  return {
    engine: { model: ENGINE_MODEL },
    live: {
      state: 'generating',
      phase: 'decode',
      prompt_tokens: 1000,
      prompt_read: 800,
      prompt_total: 1000,
      generated: 200,
      max_tokens: 4096,
      elapsed_s: 12.5,
      tok_s: 38.4,
      tok_s_mean: 36.2,
      prefill_tok_s_mean: 920.5,
      reused: 200,
      parallel: 4,
      running: 1,
      queued: 2,
      waiting: 3,
      slots: [
        { slot: 0, state: 'generating', held_tokens: 1000 },
        { slot: 1, state: 'idle', held_tokens: null },
      ],
    },
    requests: [
      {
        id: 'gw-1',
        time: T0 / 1000,
        duration_s: 80.0,
        prompt_tokens: 1000,
        reused: 0,
        output_tokens: 200,
        prompt_ms: 500,
        decode_ms: 79_500,
        decode_tok_s: 40,
        first_engine_token_s: 0.6,
        finish: 'stop',
      },
    ],
    conversation_cache: {
      requests: 391,
      requests_reused: 78,
      reused_tokens: 77_796,
      prompt_tokens: 1_129_036,
    },
    totals: {
      requests: 391,
      prompt_tokens: 1_129_036,
      reused: 77_796,
      output_tokens: 554_294,
      prompt_ms: 1_247_437.9,
      decode_ms: 15_284_004.9,
    },
    hardware: {
      gpu_util: 37,
      gpu_temp: 62,
      gpu_power: 180,
      ram_used: 43_630_911_488,
      ram_total: 65_611_214_848,
    },
    ...overrides,
  };
}

describe('gateway URL and provider selection', () => {
  it('resolves /metrics at the gateway root even when the provider base URL ends with /v1', () => {
    expect(resolveGatewayMetricsUrl('http://127.0.0.1:8080/v1')).toBe(
      'http://127.0.0.1:8080/metrics',
    );
    expect(resolveGatewayMetricsUrl('http://127.0.0.1:8080/v1/')).toBe(
      'http://127.0.0.1:8080/metrics',
    );
    expect(resolveGatewayMetricsUrl('http://127.0.0.1:8080')).toBe(
      'http://127.0.0.1:8080/metrics',
    );
    expect(resolveGatewayMetricsUrl('http://localhost:9000/api/v1')).toBe(
      'http://localhost:9000/api/metrics',
    );
  });

  it('prefers the local provider bound to grading roles, then falls back to the first local provider', () => {
    const localA = makeProvider({ id: 'local-a', name: 'A' });
    const localB = makeProvider({ id: 'local-b', name: 'B' });
    const cloud = makeProvider({
      id: 'cloud',
      name: '千问',
      protocol: 'openai-compatible',
      baseUrl: 'https://example.com/v1',
    });
    const cloudProfile = makeProfile({ id: 'profile-cloud', providerId: 'cloud' });
    const localBProfile = makeProfile({ id: 'profile-b', providerId: 'local-b' });

    // Grader bound to a cloud provider, vision bound to local B -> pick B (not external).
    const state = makeState({
      providers: [localA, cloud, localB],
      profiles: [cloudProfile, localBProfile],
      bindings: {
        grader: binding('grader', 'profile-cloud'),
        vision: binding('vision', 'profile-b'),
        omr_qid: binding('omr_qid', null),
        rubric_assistant: binding('rubric_assistant', null),
      },
    });
    expect(pickLocalGatewayProvider(state)?.id).toBe('local-b');

    // No role bound to a local provider -> first local provider.
    const unbound = makeState({
      providers: [cloud, localA],
      profiles: [cloudProfile],
      bindings: {
        grader: binding('grader', 'profile-cloud'),
        vision: binding('vision', null),
        omr_qid: binding('omr_qid', null),
        rubric_assistant: binding('rubric_assistant', null),
      },
    });
    expect(pickLocalGatewayProvider(unbound)?.id).toBe('local-a');

    // Only external providers -> none.
    const externalOnly = makeState({
      providers: [cloud],
      profiles: [cloudProfile],
    });
    expect(pickLocalGatewayProvider(externalOnly)).toBeNull();
  });
});

describe('/metrics pure mapping', () => {
  it('maps live activity including slots, rates and counters', () => {
    const activity = mapGatewayActivity(gatewayBody().live);
    expect(activity).toEqual({
      state: 'generating',
      phase: 'decode',
      promptTokens: 1000,
      promptRead: 800,
      promptTotal: 1000,
      generated: 200,
      maxTokens: 4096,
      elapsedSeconds: 12.5,
      decodeTokPerSecond: 38.4,
      decodeTokPerSecondMean: 36.2,
      prefillTokPerSecond: 920.5,
      reusedTokens: 200,
      parallel: 4,
      running: 1,
      queued: 2,
      waiting: 3,
      slots: [
        { slot: 0, state: 'generating', heldTokens: 1000 },
        { slot: 1, state: 'idle', heldTokens: null },
      ],
    });
  });

  it('maps an unloaded live block (all null) without inventing numbers', () => {
    const activity = mapGatewayActivity({
      state: 'unloaded',
      queued: 0,
      phase: null,
      prompt_tokens: null,
      prompt_read: null,
      prompt_total: null,
      generated: null,
      max_tokens: null,
      elapsed_s: null,
      tok_s: null,
      tok_s_mean: null,
      prefill_tok_s_mean: null,
      reused: null,
      parallel: 4,
      running: 0,
      slots: [],
      waiting: 0,
    });
    expect(activity).toMatchObject({
      state: 'unloaded',
      phase: null,
      promptTokens: null,
      generated: null,
      reusedTokens: null,
      parallel: 4,
      running: 0,
      queued: 0,
      waiting: 0,
      slots: [],
    });
    expect(mapGatewayActivity(null)).toBeNull();
  });

  it('maps a gateway request and derives prefill speed from fresh prompt tokens', () => {
    const [request] = mapGatewayRequests([
      {
        id: 'r1',
        time: T0 / 1000,
        duration_s: 80.0,
        prompt_tokens: 1000,
        reused: 200,
        output_tokens: 200,
        prompt_ms: 500,
        decode_ms: 79_500,
        decode_tok_s: 40,
        first_engine_token_s: 0.6,
        finish: 'stop',
      },
    ]);
    expect(request).toMatchObject({
      id: 'r1',
      startedAt: new Date(T0).toISOString(),
      durationMs: 80_000,
      promptTokens: 1000,
      reusedTokens: 200,
      outputTokens: 200,
      prefillMs: 500,
      decodeMs: 79_500,
      // (1000 - 200) / 0.5s = 1600 tok/s
      prefillTokPerSecond: 1600,
      decodeTokPerSecond: 40,
      firstTokenSeconds: 0.6,
      finish: 'stop',
    });
  });

  it('keeps streaming rows with null token fields matchable by time (null speeds)', () => {
    const [request] = mapGatewayRequests([
      {
        id: 'stream-1',
        time: T0 / 1000,
        duration_s: 12.3,
        prompt_tokens: null,
        reused: null,
        output_tokens: null,
        prompt_ms: null,
        decode_ms: null,
        decode_tok_s: null,
        first_engine_token_s: null,
        finish: null,
      },
    ]);
    expect(request).toMatchObject({
      id: 'stream-1',
      durationMs: 12_300,
      promptTokens: null,
      reusedTokens: null,
      outputTokens: null,
      prefillMs: null,
      prefillTokPerSecond: null,
      decodeTokPerSecond: null,
      firstTokenSeconds: null,
      finish: null,
    });
  });

  it('sorts gateway requests newest first, caps at the configured limit and synthesizes ids', () => {
    const requests = mapGatewayRequests(
      [
        { id: 'old', time: T0 / 1000 - 100, prompt_tokens: 1, prompt_ms: 10 },
        { id: 'new', time: T0 / 1000, prompt_tokens: 1, prompt_ms: 10 },
        { time: T0 / 1000 - 50, prompt_tokens: 1, prompt_ms: 10 },
      ],
      2,
    );
    expect(requests.map((item) => item.id)).toEqual([
      'new',
      `gw_${T0 - 50_000}_2`,
    ]);
    expect(requests).toHaveLength(2);
    const [synthetic] = mapGatewayRequests([
      { time: T0 / 1000, prompt_tokens: 10, prompt_ms: 100 },
    ]);
    expect(synthetic.id).toBe(`gw_${T0}_0`);
  });

  it('maps conversation cache with a 0..1 token reuse fraction', () => {
    const cache = mapGatewayCache(gatewayBody().conversation_cache);
    expect(cache).toEqual({
      requests: 391,
      requestsReused: 78,
      reusedTokens: 77_796,
      promptTokens: 1_129_036,
      reuseRate: 0.068905,
    });
    expect(mapGatewayCache({ requests: 0, prompt_tokens: 0 })).toEqual({
      requests: 0,
      requestsReused: 0,
      reusedTokens: 0,
      promptTokens: 0,
      reuseRate: 0,
    });
    expect(mapGatewayCache(null)).toBeNull();
  });

  it('maps totals and hardware (RAM bytes -> GiB)', () => {
    expect(mapGatewayTotals(gatewayBody().totals)).toEqual({
      requests: 391,
      promptTokens: 1_129_036,
      reusedTokens: 77_796,
      outputTokens: 554_294,
      promptMs: 1_247_437.9,
      decodeMs: 15_284_004.9,
    });
    expect(mapGatewayTotals(undefined)).toBeNull();

    expect(mapGatewayHardware(gatewayBody().hardware)).toEqual({
      gpuUtil: 37,
      gpuTemp: 62,
      gpuPower: 180,
      ramUsedGb: 40.63,
      ramTotalGb: 61.11,
    });
    expect(
      mapGatewayHardware({ gpu_util: 2, gpu_temp: 30, gpu_power: 40 }),
    ).toEqual({
      gpuUtil: 2,
      gpuTemp: 30,
      gpuPower: 40,
      ramUsedGb: null,
      ramTotalGb: null,
    });
    expect(mapGatewayHardware(null)).toBeNull();
  });

  it('maps a full /metrics body to the gateway block', () => {
    const gateway = mapGatewayMetrics(gatewayBody(), {
      baseUrl: 'http://127.0.0.1:8080/v1',
      providerName: '本机 Strata',
    });
    expect(gateway).toMatchObject({
      available: true,
      baseUrl: 'http://127.0.0.1:8080/v1',
      providerName: '本机 Strata',
      model: ENGINE_MODEL,
      error: null,
    });
    expect(gateway.activity?.state).toBe('generating');
    expect(gateway.recentRequests).toHaveLength(1);
    expect(gateway.cache?.reuseRate).toBeCloseTo(0.068905, 6);
    expect(gateway.totals?.requests).toBe(391);
    expect(gateway.hardware?.ramUsedGb).toBe(40.63);
  });
});

describe('app call <-> gateway request matching', () => {
  it('matches a call to a gateway request within the 5s window and prefers token-exact matches', () => {
    const call = makeCall({ startedAt: new Date(T0).toISOString() });
    const nearButDifferent = makeGatewayRequest({
      id: 'gw-near-different',
      startedAt: new Date(T0 + 500).toISOString(),
      promptTokens: 900,
      outputTokens: 100,
    });
    const exactButLater = makeGatewayRequest({
      id: 'gw-exact-later',
      startedAt: new Date(T0 + 3000).toISOString(),
      promptTokens: 1000,
      outputTokens: 200,
    });
    const result = matchRecentCallsToGatewayRequests(
      [call],
      [nearButDifferent, exactButLater],
      { engineModel: ENGINE_MODEL },
    );
    expect(result.matches.get(call.id)?.id).toBe('gw-exact-later');
    expect([...result.matchedRequestIds]).toEqual(['gw-exact-later']);
  });

  it('allows a token-exact match across a retry delay beyond 5s', () => {
    const call = makeCall({ startedAt: new Date(T0).toISOString() });
    const retried = makeGatewayRequest({
      id: 'gw-retry',
      startedAt: new Date(T0 + 8000).toISOString(),
      promptTokens: 1000,
      outputTokens: 200,
    });
    const result = matchRecentCallsToGatewayRequests([call], [retried], {
      engineModel: ENGINE_MODEL,
    });
    expect(result.matches.get(call.id)?.id).toBe('gw-retry');
  });

  it('matches streaming rows with null tokens by nearest start time', () => {
    const call = makeCall({
      startedAt: new Date(T0).toISOString(),
      inputTokens: 1000,
      outputTokens: 200,
    });
    const near = makeGatewayRequest({
      id: 'gw-near',
      startedAt: new Date(T0 + 1200).toISOString(),
      promptTokens: null,
      reusedTokens: null,
      outputTokens: null,
    });
    const far = makeGatewayRequest({
      id: 'gw-far',
      startedAt: new Date(T0 + 4000).toISOString(),
      promptTokens: null,
      outputTokens: null,
    });
    const result = matchRecentCallsToGatewayRequests([call], [far, near], {
      engineModel: ENGINE_MODEL,
    });
    expect(result.matches.get(call.id)?.id).toBe('gw-near');
    expect(result.matchedRequestIds.has('gw-far')).toBe(false);
  });

  it('matches near-start requests even when a profile model string differs from the engine model', () => {
    const call = makeCall({
      model: 'qwen4-35b-a3b',
      startedAt: new Date(T0).toISOString(),
    });
    const request = makeGatewayRequest({
      id: 'gw-alias',
      startedAt: new Date(T0 + 700).toISOString(),
      promptTokens: 1,
      outputTokens: 1,
    });
    const result = matchRecentCallsToGatewayRequests([call], [request], {
      engineModel: ENGINE_MODEL,
    });
    expect(result.matches.get(call.id)?.id).toBe('gw-alias');
  });

  it('does not match when both tokens and start time are far apart, and never double-assigns', () => {
    const callA = makeCall({
      id: 'call-a',
      startedAt: new Date(T0).toISOString(),
    });
    const callB = makeCall({
      id: 'call-b',
      startedAt: new Date(T0 + 30_000).toISOString(),
    });
    const onlyRequest = makeGatewayRequest({
      id: 'gw-1',
      startedAt: new Date(T0 + 200).toISOString(),
    });
    const result = matchRecentCallsToGatewayRequests(
      [callA, callB],
      [onlyRequest],
      { engineModel: ENGINE_MODEL },
    );
    expect(result.matches.get('call-a')?.id).toBe('gw-1');
    expect(result.matches.has('call-b')).toBe(false);
    expect([...result.matchedRequestIds]).toEqual(['gw-1']);
  });

  it('leaves running calls unmatched', () => {
    const running = makeCall({ id: 'running', status: 'running', durationMs: null });
    const request = makeGatewayRequest({ id: 'gw-1' });
    const result = matchRecentCallsToGatewayRequests([running], [request], {
      engineModel: ENGINE_MODEL,
    });
    expect(result.matches.size).toBe(0);
    expect(result.matchedRequestIds.size).toBe(0);
  });

  it('merges calls: attaches engine, estimates only when unmatched, reports external requests', () => {
    const active = makeCall({ id: 'active-1', status: 'running', durationMs: null });
    const matchedCall = makeCall({ id: 'done-1' });
    const unmatchedCall = makeCall({
      id: 'done-2',
      startedAt: new Date(T0 + 20_000).toISOString(),
      inputTokens: 50,
      outputTokens: 100,
      durationMs: 5000,
    });
    const gatewayRequest = makeGatewayRequest({ id: 'gw-1' });
    // 20s after done-2 and with different tokens: neither token-exact nor within 5s.
    const externalRequest = makeGatewayRequest({
      id: 'gw-external',
      startedAt: new Date(T0 + 40_000).toISOString(),
      promptTokens: 999,
      outputTokens: 999,
    });
    const gateway = mapGatewayMetrics(
      gatewayBody({ requests: [] }),
      { baseUrl: 'http://127.0.0.1:8080/v1', providerName: '本机 Strata' },
    );
    gateway.recentRequests = [externalRequest, gatewayRequest];

    const merged = mergeMonitorCalls({
      activeCalls: [active],
      recentCalls: [unmatchedCall, matchedCall],
      gateway,
    });
    expect(merged.activeCalls[0]).toMatchObject({
      id: 'active-1',
      status: 'running',
      engine: null,
      estimatedDecodeTokPerSecond: null,
    });
    const byId = new Map(merged.recentCalls.map((call) => [call.id, call]));
    expect(byId.get('done-1')?.engine?.id).toBe('gw-1');
    expect(byId.get('done-1')?.estimatedDecodeTokPerSecond).toBeNull();
    expect(byId.get('done-2')?.engine).toBeNull();
    // 100 output tokens / 5s = 20 tok/s fallback estimate.
    expect(byId.get('done-2')?.estimatedDecodeTokPerSecond).toBe(20);
    expect(merged.externalRequests.map((item) => item.id)).toEqual([
      'gw-external',
    ]);
  });

  it('estimates decode speed only when both output tokens and duration are present', () => {
    expect(
      estimateDecodeTokPerSecond({ outputTokens: 2961, durationMs: 80_000 }),
    ).toBe(37.013);
    expect(estimateDecodeTokPerSecond({ outputTokens: null, durationMs: 80_000 })).toBeNull();
    expect(estimateDecodeTokPerSecond({ outputTokens: 100, durationMs: null })).toBeNull();
    expect(estimateDecodeTokPerSecond({ outputTokens: 100, durationMs: 0 })).toBeNull();
  });
});

describe('ModelCallTracker', () => {
  it('tracks active calls, releases them on finish, and computes duration/tokens', () => {
    let clock = T0;
    const tracker = new ModelCallTracker({ now: () => clock });
    const handle = tracker.begin({
      source: 'wenyan-grading',
      sourceLabel: '阅流 · 主判分',
      label: '判分',
      model: ENGINE_MODEL,
      providerName: '本机 Strata',
      role: 'grader',
      paperId: 'p1',
      paperLabel: '杜秋辰(67.50分)1面',
      questionId: '37（1）',
      questionLabel: '第37（1）题',
    });
    expect(tracker.getActiveCalls()).toHaveLength(1);
    expect(tracker.getActiveCalls()[0]).toMatchObject({
      id: handle.id,
      status: 'running',
      source: 'wenyan-grading',
      sourceLabel: '阅流 · 主判分',
      label: '判分',
      model: ENGINE_MODEL,
      providerName: '本机 Strata',
      role: 'grader',
      paperId: 'p1',
      paperLabel: '杜秋辰(67.50分)1面',
      questionId: '37（1）',
      questionLabel: '第37（1）题',
      startedAt: new Date(T0).toISOString(),
      durationMs: null,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      engine: null,
      estimatedDecodeTokPerSecond: null,
    });

    clock = T0 + 12_345;
    handle.finish({
      status: 'completed',
      inputTokens: 7982,
      outputTokens: 2961,
      cacheReadTokens: 100,
    });
    // Idempotent: a second finish must not duplicate or change the record.
    handle.finish({ status: 'failed' });
    expect(tracker.getActiveCalls()).toHaveLength(0);
    expect(tracker.getRecentCalls()).toHaveLength(1);
    expect(tracker.getRecentCalls()[0]).toMatchObject({
      id: handle.id,
      status: 'completed',
      durationMs: 12_345,
      inputTokens: 7982,
      outputTokens: 2961,
      cacheReadTokens: 100,
    });
  });

  it('releases active calls on failure/cancellation and keeps failed records in the recent ring', () => {
    let clock = T0;
    const tracker = new ModelCallTracker({ now: () => clock });
    const failed = tracker.begin({
      source: 'diagnostic',
      sourceLabel: '连接测试/诊断',
      label: 'test',
      model: ENGINE_MODEL,
    });
    clock = T0 + 500;
    failed.finish({ status: 'failed' });
    expect(tracker.getActiveCalls()).toHaveLength(0);
    expect(tracker.getRecentCalls()[0]).toMatchObject({
      status: 'failed',
      durationMs: 500,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
    });
  });

  it('keeps at least the 30 most recent completed calls (default ring 40), newest first', () => {
    let clock = T0;
    const tracker = new ModelCallTracker({ now: () => clock });
    for (let index = 0; index < 45; index += 1) {
      clock = T0 + index * 1000;
      const handle = tracker.begin({
        source: 'wenyan-vision',
        sourceLabel: '阅流 · 视觉识别',
        label: `区域识别第${index + 1}批`,
        model: ENGINE_MODEL,
      });
      clock = T0 + index * 1000 + 100;
      handle.finish({ status: 'completed', inputTokens: index, outputTokens: index });
    }
    const recent = tracker.getRecentCalls();
    expect(recent).toHaveLength(40);
    expect(recent[0].label).toBe('区域识别第45批');
    expect(recent[39].label).toBe('区域识别第6批');
    expect(recent[0].durationMs).toBe(100);
    // 45 calls finished, ring keeps the newest 40: labels 6..45.
    expect(recent.map((call) => call.label)).not.toContain('区域识别第5批');
  });
});

describe('ModelMonitorService', () => {
  it('polls the local gateway /metrics with auth, merges tracker calls and matches engines', async () => {
    let clock = T0;
    const tracker = new ModelCallTracker({
      now: () => clock,
      idFactory: (() => {
        let index = 0;
        return () => `call-${++index}`;
      })(),
    });

    // Active call (started T0+1000, still running at sample time).
    clock = T0 + 1000;
    const active = tracker.begin({
      source: 'wenyan-vision',
      sourceLabel: '阅流 · 视觉识别',
      label: '区域识别第1批',
      model: ENGINE_MODEL,
      providerName: '本机 Strata',
      role: 'vision',
      paperId: 'p-active',
      paperLabel: '陈逸涵(65分)1面',
      questionId: '37（1）',
      questionLabel: '第37（1）题',
    });

    // Completed call at T0 with usage matching gw-1.
    clock = T0;
    const completed = tracker.begin({
      source: 'wenyan-grading',
      sourceLabel: '阅流 · 主判分',
      label: '判分',
      model: ENGINE_MODEL,
      providerName: '本机 Strata',
      role: 'grader',
      paperId: 'p-1',
      paperLabel: '杜秋辰(67.50分)1面',
      questionId: '37（1）',
      questionLabel: '第37（1）题',
    });
    clock = T0 + 80_000;
    completed.finish({
      status: 'completed',
      inputTokens: 7982,
      outputTokens: 2961,
      cacheReadTokens: 0,
    });

    // Completed call with no engine request -> fallback estimate.
    clock = T0 + 81_000;
    const fallback = tracker.begin({
      source: 'wenyan-rubric',
      sourceLabel: '阅流 · 细则/参考答案',
      label: '长期记忆管理',
      model: 'other-model',
      providerName: '千问',
      role: 'rubric_assistant',
      questionLabel: '长期记忆',
    });
    clock = T0 + 91_000;
    fallback.finish({ status: 'completed', inputTokens: 100, outputTokens: 50 });

    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(
        JSON.stringify(
          gatewayBody({
            requests: [
              {
                id: 'gw-1',
                time: T0 / 1000,
                duration_s: 80.0,
                prompt_tokens: 7982,
                reused: 0,
                output_tokens: 2961,
                prompt_ms: 8000,
                decode_ms: 71_000,
                decode_tok_s: 37.0,
                first_engine_token_s: 8.1,
                finish: 'stop',
              },
              {
                id: 'gw-external',
                time: (T0 + 300_000) / 1000,
                duration_s: 5,
                prompt_tokens: 123,
                reused: 0,
                output_tokens: 45,
                prompt_ms: 500,
                decode_ms: 4500,
                decode_tok_s: 10,
                first_engine_token_s: 0.5,
                finish: 'stop',
              },
            ],
          }),
        ),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const provider = makeProvider();
    const state = makeState();
    const registry = {
      getState: () => state,
      resolveProvider: (providerId: string) => {
        if (providerId !== provider.id) {
          throw new Error('PROVIDER_NOT_FOUND');
        }
        return { provider, apiKey: 'sk-monitor-secret' };
      },
    } as any;
    const service = new ModelMonitorService(registry, tracker, {
      fetchImpl,
      now: () => T0 + 120_000,
    });

    const snapshot = await service.getSnapshot();

    // URL + auth use the existing local-gateway provider config/pattern.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:8080/metrics');
    expect(new Headers(init.headers).get('authorization')).toBe(
      'Bearer sk-monitor-secret',
    );
    expect(init.method).toBe('GET');

    expect(snapshot.sampledAt).toBe(new Date(T0 + 120_000).toISOString());
    expect(snapshot.gateway).toMatchObject({
      available: true,
      baseUrl: 'http://127.0.0.1:8080/v1',
      providerName: '本机 Strata',
      model: ENGINE_MODEL,
      error: null,
    });
    expect(snapshot.gateway.activity?.state).toBe('generating');
    expect(snapshot.gateway.recentRequests.map((item) => item.id)).toEqual([
      'gw-external',
      'gw-1',
    ]);
    expect(snapshot.gateway.recentRequests[1].prefillTokPerSecond).toBe(997.75);

    // Active call: paper/question context preserved, no engine yet.
    expect(snapshot.activeCalls).toHaveLength(1);
    expect(snapshot.activeCalls[0]).toMatchObject({
      id: active.id,
      status: 'running',
      label: '区域识别第1批',
      paperLabel: '陈逸涵(65分)1面',
      questionId: '37（1）',
      questionLabel: '第37（1）题',
      engine: null,
      estimatedDecodeTokPerSecond: null,
    });

    // Recent calls newest first; completed call matches gw-1 by tokens+start.
    expect(snapshot.recentCalls.map((call) => call.id)).toEqual([
      fallback.id,
      completed.id,
    ]);
    const matched = snapshot.recentCalls[1];
    expect(matched).toMatchObject({
      status: 'completed',
      paperLabel: '杜秋辰(67.50分)1面',
      questionId: '37（1）',
      questionLabel: '第37（1）题',
      inputTokens: 7982,
      outputTokens: 2961,
    });
    expect(matched.engine?.id).toBe('gw-1');
    expect(matched.engine?.decodeTokPerSecond).toBe(37);
    expect(matched.engine?.firstTokenSeconds).toBe(8.1);
    expect(matched.estimatedDecodeTokPerSecond).toBeNull();

    // Unmatched call uses the fallback estimate: 50 tokens / 10s = 5 tok/s.
    const estimated = snapshot.recentCalls[0];
    expect(estimated.engine).toBeNull();
    expect(estimated.estimatedDecodeTokPerSecond).toBe(5);
    expect(estimated.questionLabel).toBe('长期记忆');

    // Gateway requests not matched to any app call are reported as external.
    expect(snapshot.externalRequests.map((item) => item.id)).toEqual([
      'gw-external',
    ]);
  });

  it('reports gateway.available=false with an error but still returns app calls when /metrics fails', async () => {
    let clock = T0;
    const tracker = new ModelCallTracker({ now: () => clock });
    const handle = tracker.begin({
      source: 'wenyan-grading',
      sourceLabel: '阅流 · 主判分',
      label: '判分',
      model: ENGINE_MODEL,
    });
    clock = T0 + 1000;
    handle.finish({ status: 'failed' });

    const fetchImpl = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:8080');
    });
    const provider = makeProvider();
    const registry = {
      getState: () => makeState(),
      resolveProvider: () => ({ provider, apiKey: 'sk-test' }),
    } as any;
    const service = new ModelMonitorService(registry, tracker, {
      fetchImpl,
      now: () => T0 + 5000,
    });

    const snapshot = await service.getSnapshot();
    expect(snapshot.gateway).toMatchObject({
      available: false,
      baseUrl: 'http://127.0.0.1:8080/v1',
      providerName: '本机 Strata',
      model: null,
      activity: null,
      recentRequests: [],
      cache: null,
      totals: null,
      hardware: null,
    });
    expect(snapshot.gateway.error).toContain('ECONNREFUSED');
    // App calls are still returned when the gateway is unreachable.
    expect(snapshot.recentCalls).toHaveLength(1);
    expect(snapshot.recentCalls[0]).toMatchObject({
      status: 'failed',
      label: '判分',
      engine: null,
      estimatedDecodeTokPerSecond: null,
    });
    expect(snapshot.activeCalls).toEqual([]);
    expect(snapshot.externalRequests).toEqual([]);
  });

  it('maps non-2xx and malformed /metrics responses to unavailable without throwing', async () => {
    const tracker = new ModelCallTracker({ now: () => T0 });
    const provider = makeProvider();
    const registry = {
      getState: () => makeState(),
      resolveProvider: () => ({ provider, apiKey: 'sk-test' }),
    } as any;

    const httpError = new ModelMonitorService(registry, tracker, {
      fetchImpl: vi.fn(async () => new Response('nope', { status: 500 })),
      now: () => T0,
    });
    const failed = await httpError.getSnapshot();
    expect(failed.gateway).toMatchObject({
      available: false,
      error: 'HTTP 500',
      baseUrl: 'http://127.0.0.1:8080/v1',
      providerName: '本机 Strata',
    });

    const badJson = new ModelMonitorService(registry, tracker, {
      fetchImpl: vi.fn(
        async () =>
          new Response('not json', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
      now: () => T0,
    });
    const malformed = await badJson.getSnapshot();
    expect(malformed.gateway).toMatchObject({
      available: false,
      error: '网关返回内容不是合法 JSON',
    });
  });

  it('reports "未配置本机网关" when no local-gateway provider exists', async () => {
    const tracker = new ModelCallTracker({ now: () => T0 });
    const cloud = makeProvider({
      id: 'cloud',
      name: '千问',
      protocol: 'openai-compatible',
      baseUrl: 'https://example.com/v1',
    });
    const registry = {
      getState: () => makeState({ providers: [cloud] }),
      resolveProvider: () => {
        throw new Error('should not be called');
      },
    } as any;
    const fetchImpl = vi.fn();
    const service = new ModelMonitorService(registry, tracker, {
      fetchImpl,
      now: () => T0,
    });
    const snapshot = await service.getSnapshot();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(snapshot.gateway).toMatchObject({
      available: false,
      baseUrl: null,
      providerName: null,
      error: '未配置本机网关',
    });
    expect(snapshot.activeCalls).toEqual([]);
    expect(snapshot.recentCalls).toEqual([]);
  });

  it('coalesces concurrent reads onto a single /metrics poll', async () => {
    const tracker = new ModelCallTracker({ now: () => T0 });
    const deferred: { resolve?: (value: Response) => void } = {};
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          deferred.resolve = resolve;
        }),
    );
    const provider = makeProvider();
    const registry = {
      getState: () => makeState(),
      resolveProvider: () => ({ provider, apiKey: 'sk-test' }),
    } as any;
    const service = new ModelMonitorService(registry, tracker, {
      fetchImpl,
      now: () => T0,
    });
    const first = service.getSnapshot();
    const second = service.getSnapshot();
    // The fetch call is created synchronously before the first await.
    await Promise.resolve();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    deferred.resolve!(
      new Response(JSON.stringify(gatewayBody()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const [a, b] = await Promise.all([first, second]);
    expect(a.gateway.available).toBe(true);
    expect(b.gateway.available).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
