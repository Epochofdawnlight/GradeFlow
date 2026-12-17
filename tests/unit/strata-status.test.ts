import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelRegistry } from '@main/llm/registry';
import { SecretStore } from '@main/llm/secrets';
import { RuntimeTracker } from '@main/llm/runtimeTracker';
import { StrataStatusService } from '@main/llm/strataStatusService';
import { FakeSafeStorage, createModelTestContext } from './model-test-helpers';

function createFixture() {
  const context = createModelTestContext();
  const registry = new ModelRegistry(
    context.db,
    new SecretStore(new FakeSafeStorage()),
    { idFactory: (() => { let i = 0; return () => `id-${++i}`; })() },
  );
  const state = registry.saveProvider({
    name: '本机 Strata',
    protocol: 'strata',
    baseUrl: 'http://127.0.0.1:8080/v1',
    authType: 'bearer',
    apiKey: 'sk-status-secret',
  });
  const profile = registry.saveProfile({
    providerId: state.providers[0].id,
    modelId: 'qwen3.8-flash-next-iq3_s',
    alias: '主判分',
    contextLimit: 32768,
    defaultConcurrency: 2,
    timeoutMs: 180000,
    supportsVision: false,
    reasoningEffort: 'none',
    extraBody: {},
  }).profiles[0];
  registry.setRoleBinding('grader', profile.id);
  const tracker = new RuntimeTracker();
  return {
    ...context,
    registry,
    providerId: state.providers[0].id,
    profile,
    tracker,
  };
}

function statusBody(overrides: Record<string, any> = {}) {
  return {
    service: 'strata-gateway',
    model: 'qwen3.8-flash-next-iq3_s',
    loaded: true,
    auto_load: true,
    activity: {
      state: 'generating',
      phase: 'running',
      tok_s: 42.3,
      prefill_tok_s_mean: 1234.5,
      queued: 1,
    },
    gateway: {
      name: 'strata-unified',
      models: ['qwen3.8-flash-next-iq3_s'],
      active_model: 'qwen3.8-flash-next-iq3_s',
      active_requests: 1,
      busy: true,
      queued: 1,
      phase: 'running',
    },
    ...overrides,
  };
}

describe('RuntimeTracker', () => {
  it('counts concurrent in-flight requests per role and cleans up', () => {
    const tracker = new RuntimeTracker();
    const firstRelease = tracker.begin('provider-1', 'grader');
    const secondRelease = tracker.begin('provider-1', 'vision');
    expect(tracker.getActiveRoles('provider-1')).toEqual(['grader', 'vision']);

    firstRelease();
    firstRelease();
    expect(tracker.getActiveRoles('provider-1')).toEqual(['vision']);
    secondRelease();
    expect(tracker.getActiveRoles('provider-1')).toEqual([]);
  });
});

describe('StrataStatusService', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('maps the gateway /v1/status shape and active slots', async () => {
    const fixture = createFixture();
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify(statusBody()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const release = fixture.tracker.begin(fixture.providerId, 'grader');
    const service = new StrataStatusService(fixture.registry, fixture.tracker, {
      fetchImpl,
    });

    const statuses = await service.refresh();

    release();
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toMatchObject({
      providerId: fixture.providerId,
      reachable: true,
      loadedModel: 'qwen3.8-flash-next-iq3_s',
      activityState: 'generating',
      phase: 'running',
      tokPerSecond: 42.3,
      prefillTokPerSecond: 1234.5,
      queued: 1,
      gatewayModels: ['qwen3.8-flash-next-iq3_s'],
      gatewayActiveModel: 'qwen3.8-flash-next-iq3_s',
      activeSlots: ['grader'],
      error: null,
    });
    const [url, init] = fetchImpl.mock.calls[0] as any[];
    expect(url).toBe('http://127.0.0.1:8080/v1/status');
    expect(new Headers(init.headers).get('authorization')).toBe(
      'Bearer sk-status-secret',
    );
  });

  it('reports a model as not loaded when the gateway says loaded=false', async () => {
    const fixture = createFixture();
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify(
          statusBody({
            loaded: false,
            model: 'qwen3.8-flash-next-iq3_s',
            activity: { state: 'unloaded', phase: null, tok_s: null, queued: 0 },
          }),
        ),
        { status: 200 },
      ),
    );
    const service = new StrataStatusService(fixture.registry, fixture.tracker, {
      fetchImpl,
    });

    const [status] = await service.refresh();
    expect(status.loadedModel).toBeNull();
    expect(status.tokPerSecond).toBeNull();
    expect(status.activeSlots).toEqual([]);
  });

  it('returns an offline status instead of throwing when the gateway is unreachable', async () => {
    const fixture = createFixture();
    const fetchImpl = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    });
    const service = new StrataStatusService(fixture.registry, fixture.tracker, {
      fetchImpl,
    });

    const [status] = await service.refresh();
    expect(status).toMatchObject({
      reachable: false,
      loadedModel: null,
      error: 'connect ECONNREFUSED',
    });
  });

  it('starts an immediate poll and repeats on the interval until stopped', async () => {
    vi.useFakeTimers();
    const fixture = createFixture();
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify(statusBody()), { status: 200 }),
    );
    const service = new StrataStatusService(fixture.registry, fixture.tracker, {
      fetchImpl,
      intervalMs: 1000,
    });

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    service.stop();
    await vi.advanceTimersByTimeAsync(3000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
