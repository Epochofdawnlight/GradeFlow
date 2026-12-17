import type {
  ConnectionTestResult,
  ModelCenterState,
  ModelRole,
  ProviderModelCatalog,
  RemoteModelItem,
  SaveModelProfileInput,
  SaveProviderInput,
} from '@preload/contracts';
import { ModelGatewayError } from './errors';
import { resolveConnectionTestTimeoutMs, type LlmClient } from './llmClient';
import { buildProviderHeaders, buildProviderUrl } from './providerHttp';
import type { ModelRegistry } from './registry';

type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

export interface ModelCenterServiceOptions {
  fetchImpl?: FetchImpl;
  now?: () => string;
}

function normalizeRemoteModels(value: unknown): RemoteModelItem[] {
  const source = Array.isArray(value)
    ? value
    : value && typeof value === 'object' && Array.isArray((value as any).data)
      ? (value as any).data
      : [];
  const seen = new Set<string>();
  const items: RemoteModelItem[] = [];

  for (const entry of source) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const ownedBy =
      typeof record.owned_by === 'string'
        ? record.owned_by
        : typeof record.ownedBy === 'string'
          ? record.ownedBy
          : undefined;
    const label =
      typeof record.display_name === 'string'
        ? record.display_name
        : typeof record.name === 'string'
          ? record.name
          : undefined;
    items.push({
      id,
      ...(ownedBy ? { ownedBy } : {}),
      ...(label ? { label } : {}),
    });
  }
  return items;
}

export class ModelCenterService {
  private readonly registry: ModelRegistry;
  private readonly llmClient: LlmClient;
  private readonly fetchImpl: FetchImpl;
  private readonly now: () => string;
  private readonly listeners = new Set<(state: ModelCenterState) => void>();

  constructor(
    registry: ModelRegistry,
    llmClient: LlmClient,
    options: ModelCenterServiceOptions = {},
  ) {
    this.registry = registry;
    this.llmClient = llmClient;
    this.fetchImpl =
      options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
    this.now = options.now ?? (() => new Date().toISOString());
  }

  getState(): ModelCenterState {
    return this.registry.getState();
  }

  onStateChanged(listener: (state: ModelCenterState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  saveProvider(input: SaveProviderInput): ModelCenterState {
    const state = this.registry.saveProvider(input);
    this.notify(state);
    return state;
  }

  deleteProvider(providerId: string): ModelCenterState {
    const state = this.registry.deleteProvider(providerId);
    this.notify(state);
    return state;
  }

  saveProfile(input: SaveModelProfileInput): ModelCenterState {
    const state = this.registry.saveProfile(input);
    this.notify(state);
    return state;
  }

  deleteProfile(profileId: string): ModelCenterState {
    const state = this.registry.deleteProfile(profileId);
    this.notify(state);
    return state;
  }

  setRoleBinding(
    role: ModelRole,
    profileId: string | null,
  ): ModelCenterState {
    const state = this.registry.setRoleBinding(role, profileId);
    this.notify(state);
    return state;
  }

  async fetchRemoteModels(providerId: string): Promise<ProviderModelCatalog> {
    const { provider, apiKey } = this.registry.resolveProvider(providerId);
    const url = buildProviderUrl(provider.baseUrl, '/models');
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers: buildProviderHeaders(provider, apiKey),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new ModelGatewayError(
        'REMOTE_MODELS_FAILED',
        `无法连接模型服务拉取模型列表：${error instanceof Error ? error.message : '未知错误'}`,
      );
    }
    if (!response.ok) {
      throw new ModelGatewayError(
        'REMOTE_MODELS_FAILED',
        `拉取模型列表失败（HTTP ${response.status}）。`,
        { httpStatus: response.status },
      );
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new ModelGatewayError(
        'REMOTE_MODELS_FAILED',
        '模型列表返回的内容不是合法 JSON。',
      );
    }
    const models = normalizeRemoteModels(body);
    const fetchedAt = this.now();
    const state = this.registry.cacheProviderModels(
      providerId,
      models,
      fetchedAt,
    );
    this.notify(state);
    return { providerId, models, fetchedAt };
  }

  async testProfile(profileId: string): Promise<ConnectionTestResult> {
    const snapshot = this.registry.resolveProfile(profileId);
    const endpoint = buildProviderUrl(
      snapshot.provider.baseUrl,
      '/chat/completions',
    );
    const startedAt = Date.now();
    try {
      await this.llmClient.complete(snapshot, {
        messages: [{ role: 'user', content: '请只回复 ok。' }],
        maxTokens: 256,
        maxRetries: 0,
        timeoutMs: resolveConnectionTestTimeoutMs(snapshot.profile),
      });
      return {
        ok: true,
        providerId: snapshot.provider.id,
        profileId,
        modelId: snapshot.profile.modelId,
        endpoint,
        latencyMs: Date.now() - startedAt,
        message: '连接测试成功。',
      };
    } catch (error) {
      return {
        ok: false,
        providerId: snapshot.provider.id,
        profileId,
        modelId: snapshot.profile.modelId,
        endpoint,
        latencyMs: Date.now() - startedAt,
        message: error instanceof Error ? error.message : '连接测试失败。',
      };
    }
  }

  private notify(state: ModelCenterState): void {
    for (const listener of this.listeners) {
      try {
        listener(state);
      } catch {
        // A broken renderer listener must not make a completed DB mutation fail.
      }
    }
  }
}
