import type {
  ModelRole,
  ProviderView,
  StrataGatewayStatus,
} from '@preload/contracts';
import { isLocalGatewayProvider } from './localGateway';
import { buildProviderHeaders, buildProviderUrl } from './providerHttp';
import type { ModelRegistry } from './registry';
import type { RuntimeTracker } from './runtimeTracker';

type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

export interface StrataStatusServiceOptions {
  fetchImpl?: FetchImpl;
  intervalMs?: number;
  pollTimeoutMs?: number;
  now?: () => string;
}

const DEFAULT_INTERVAL_MS = 2000;
const DEFAULT_POLL_TIMEOUT_MS = 2500;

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

function mapStatus(
  provider: ProviderView,
  body: any,
  activeSlots: ModelRole[],
  polledAt: string,
): StrataGatewayStatus {
  const loaded = body?.loaded === true;
  const activity = body?.activity ?? {};
  const gateway = body?.gateway ?? {};
  const gatewayModels = Array.isArray(gateway.models)
    ? gateway.models.filter((item: unknown): item is string => typeof item === 'string')
    : [];

  return {
    providerId: provider.id,
    reachable: true,
    loadedModel: loaded ? stringOrNull(body?.model) : null,
    activityState: stringOrNull(activity.state),
    phase: stringOrNull(activity.phase),
    tokPerSecond: finiteNumber(activity.tok_s),
    prefillTokPerSecond: finiteNumber(activity.prefill_tok_s_mean),
    queued: finiteNumber(activity.queued) ?? finiteNumber(gateway.queued) ?? 0,
    gatewayModels,
    gatewayActiveModel: stringOrNull(gateway.active_model),
    activeSlots: loaded ? activeSlots : [],
    polledAt,
    error: null,
  };
}

function offlineStatus(
  provider: ProviderView,
  error: string,
  polledAt: string,
): StrataGatewayStatus {
  return {
    providerId: provider.id,
    reachable: false,
    loadedModel: null,
    activityState: null,
    phase: null,
    tokPerSecond: null,
    prefillTokPerSecond: null,
    queued: 0,
    gatewayModels: [],
    gatewayActiveModel: null,
    activeSlots: [],
    polledAt,
    error,
  };
}

/**
 * Polls GET {baseUrl}/status for every configured Strata provider. The local
 * gateway requires its API key on this endpoint too. Failures are represented
 * as reachable=false so the UI can show a grey/red dot without throwing.
 */
export class StrataStatusService {
  private readonly registry: ModelRegistry;
  private readonly tracker: RuntimeTracker;
  private readonly fetchImpl: FetchImpl;
  private readonly intervalMs: number;
  private readonly pollTimeoutMs: number;
  private readonly now: () => string;
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private lastStatuses: StrataGatewayStatus[] = [];
  private readonly listeners = new Set<(statuses: StrataGatewayStatus[]) => void>();

  constructor(
    registry: ModelRegistry,
    tracker: RuntimeTracker,
    options: StrataStatusServiceOptions = {},
  ) {
    this.registry = registry;
    this.tracker = tracker;
    this.fetchImpl =
      options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.pollTimeoutMs = options.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  onStatusesChanged(
    listener: (statuses: StrataGatewayStatus[]) => void,
  ): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getLastStatuses(): StrataGatewayStatus[] {
    return this.lastStatuses;
  }

  start(): void {
    if (this.timer) {
      return;
    }
    void this.poll();
    this.timer = setInterval(() => {
      void this.poll();
    }, this.intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async refresh(): Promise<StrataGatewayStatus[]> {
    // Resolve each Strata provider independently: one provider with a missing
    // or undecryptable key must not hide the status of the others.
    const providers = this.registry
      .getState()
      .providers.filter((provider) => isLocalGatewayProvider(provider));
    const statuses = await Promise.all(
      providers.map(async (provider) => {
        const polledAt = this.now();
        try {
          const resolved = this.registry.resolveProvider(provider.id);
          return await this.pollProvider(resolved.provider, resolved.apiKey);
        } catch (error) {
          return offlineStatus(
            provider,
            error instanceof Error ? error.message : '无法读取 API Key',
            polledAt,
          );
        }
      }),
    );
    this.lastStatuses = statuses;
    this.notify();
    return statuses;
  }

  private async poll(): Promise<void> {
    if (this.polling) {
      return;
    }
    this.polling = true;
    try {
      await this.refresh();
    } catch {
      // refresh handles provider failures; never let a timer unhandled-reject.
    } finally {
      this.polling = false;
    }
  }

  private async pollProvider(
    provider: ProviderView,
    apiKey: string,
  ): Promise<StrataGatewayStatus> {
    const polledAt = this.now();
    try {
      const response = await this.fetchImpl(
        buildProviderUrl(provider.baseUrl, '/status'),
        {
          method: 'GET',
          headers: buildProviderHeaders(provider, apiKey),
          signal: AbortSignal.timeout(this.pollTimeoutMs),
        },
      );
      if (!response.ok) {
        return offlineStatus(provider, `HTTP ${response.status}`, polledAt);
      }
      const body = await response.json();
      return mapStatus(
        provider,
        body,
        this.tracker.getActiveRoles(provider.id),
        polledAt,
      );
    } catch (error) {
      return offlineStatus(
        provider,
        error instanceof Error ? error.message : '网关不可用',
        polledAt,
      );
    }
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener(this.lastStatuses);
      } catch {
        // Renderer listeners must not break the poller.
      }
    }
  }
}
