import { describe, expect, it, vi } from 'vitest';
import { ModelRegistry } from '@main/llm/registry';
import { SecretStore } from '@main/llm/secrets';
import { ModelCenterService } from '@main/llm/modelCenterService';
import { ModelGatewayError } from '@main/llm/errors';
import { FakeSafeStorage, createModelTestContext } from './model-test-helpers';

function createFixture() {
  const context = createModelTestContext();
  let sequence = 0;
  const registry = new ModelRegistry(
    context.db,
    new SecretStore(new FakeSafeStorage()),
    { idFactory: () => `id-${++sequence}` },
  );
  const state = registry.saveProvider({
    name: '本机 Strata',
    protocol: 'strata',
    baseUrl: 'http://127.0.0.1:8080/v1',
    authType: 'bearer',
    apiKey: 'sk-center-secret',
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
  return { ...context, registry, providerId: state.providers[0].id, profile };
}

describe('ModelCenterService', () => {
  it('fetches /models with provider auth and caches the catalog in SQLite', async () => {
    const fixture = createFixture();
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'qwen3.8-flash-next-iq3_s', object: 'model', owned_by: 'strata' },
            { id: 'inkling-2-mini-sq-15', object: 'model', owned_by: 'strata' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const llm = { complete: vi.fn() } as any;
    const service = new ModelCenterService(fixture.registry, llm, { fetchImpl });

    const catalog = await service.fetchRemoteModels(fixture.providerId);

    expect(catalog.models).toEqual([
      { id: 'qwen3.8-flash-next-iq3_s', ownedBy: 'strata' },
      { id: 'inkling-2-mini-sq-15', ownedBy: 'strata' },
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as any[];
    expect(url).toBe('http://127.0.0.1:8080/v1/models');
    expect(new Headers(init.headers).get('authorization')).toBe(
      'Bearer sk-center-secret',
    );
    expect(service.getState().providers[0].models).toHaveLength(2);
    expect(service.getState().providers[0].modelsFetchedAt).toBeTruthy();
  });

  it('reports a remote model fetch failure as REMOTE_MODELS_FAILED', async () => {
    const fixture = createFixture();
    const fetchImpl = vi.fn(async () => new Response('not found', { status: 404 }));
    const service = new ModelCenterService(fixture.registry, { complete: vi.fn() } as any, {
      fetchImpl,
    });

    await expect(service.fetchRemoteModels(fixture.providerId)).rejects.toMatchObject({
      code: 'REMOTE_MODELS_FAILED',
    });
  });

  it('tests a profile with a 60s+ timeout and no retries, returning a structured result', async () => {
    const fixture = createFixture();
    const llm = {
      complete: vi.fn(async () => ({
        content: 'ok',
        reasoning: '',
        finishReason: 'stop',
        usage: null,
        raw: {},
        model: fixture.profile.modelId,
        latencyMs: 25,
      })),
    } as any;
    const service = new ModelCenterService(fixture.registry, llm, {
      fetchImpl: vi.fn(),
    });

    const result = await service.testProfile(fixture.profile.id);

    expect(result).toMatchObject({
      ok: true,
      providerId: fixture.providerId,
      profileId: fixture.profile.id,
      modelId: fixture.profile.modelId,
      endpoint: 'http://127.0.0.1:8080/v1/chat/completions',
    });
    expect(llm.complete).toHaveBeenCalledTimes(1);
    const [, request] = llm.complete.mock.calls[0] as any[];
    expect(request.maxRetries).toBe(0);
    expect(request.timeoutMs).toBeGreaterThanOrEqual(60000);
  });

  it('turns an authentication error into an ok:false connection result', async () => {
    const fixture = createFixture();
    const llm = {
      complete: vi.fn(async () => {
        throw new ModelGatewayError('AUTH_FAILED', 'bad key');
      }),
    } as any;
    const service = new ModelCenterService(fixture.registry, llm, {
      fetchImpl: vi.fn(),
    });

    const result = await service.testProfile(fixture.profile.id);

    expect(result.ok).toBe(false);
    expect(result.message).toContain('bad key');
  });
});
