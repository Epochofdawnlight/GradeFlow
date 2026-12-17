import type {
  LlmUsageSource,
  ModelCenterNotice,
  ModelProfileView,
  ModelRole,
  ProviderView,
} from '@preload/contracts';

export interface LegacySettingsRecord {
  baseUrl: string;
  model: string;
  apiKey: string;
  timeoutMs: number;
  reasoningEffort: string;
  modelMigratedAt: string | null;
}

export interface ResolvedModelSnapshot {
  role: ModelRole;
  effectiveRole: ModelRole;
  profile: ModelProfileView;
  provider: ProviderView;
  /** Only lives in main-process memory; never serialize this into IPC responses. */
  apiKey: string;
}

export interface ModelCenterNoticeRecord extends ModelCenterNotice {}

export interface NormalizedModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

/**
 * Round 7: optional student paper / question attribution for a model call.
 * Every field is nullable and omitted for global calls (memory assistant,
 * whole-exam rubric chat, connection tests, legacy rows).
 */
export interface LlmUsageContextFields {
  /** Answer-sheet id (`paper.id`); global calls leave this null. */
  paperId?: string | null;
  /** Human-readable paper label, e.g. `某学生(65.50分)1面`. */
  paperLabel?: string | null;
  /** Question id(s), e.g. `37（1）` or `37（1）、37（2）`. */
  questionId?: string | null;
  /** Question label, e.g. `第37（1）题` or `第37（1）、37（2）题`. */
  questionLabel?: string | null;
}

/**
 * Context attached to one Wenyan bridge attempt by `packages/wenyan-core`
 * (`__bridge(url, init, { config, label, attempt, meta })`). The transport maps
 * this into the flat usage/monitor fields above; `studentName` is composed into
 * `paperLabel` only when the paper label does not already contain it.
 */
export interface WenyanUsageMeta {
  paperId?: string | null;
  paperLabel?: string | null;
  studentName?: string | null;
  questionId?: string | null;
  questionLabel?: string | null;
}

/**
 * Usage bucket for a unified LLM call. `complete()` records a usage row only
 * when the caller supplies `source`; the call then inherits the snapshot's
 * providerId/providerName/profileId.
 */
export interface LlmUsageContext extends LlmUsageContextFields {
  source: LlmUsageSource;
  label?: string;
  /**
   * Round 8: measured call duration in ms. `LlmClient` fills this in per call
   * (complete() latency or one Wenyan bridge attempt until usage is parsed /
   * stream consumed); callers normally leave it unset.
   */
  durationMs?: number | null;
}

/** Structural sink so LlmClient does not depend on LlmUsageService directly. */
export interface LlmUsageSink {
  recordUsage(input: {
    source: LlmUsageSource;
    label?: string;
    model: string;
    usage: NormalizedModelUsage | null;
    providerId?: string | null;
    providerName?: string | null;
    profileId?: string | null;
    /** Round 8: measured call duration in ms (electricity cost estimation). */
    durationMs?: number | null;
  } & LlmUsageContextFields): Promise<void> | void;
}

export interface LlmChatRequest extends LlmUsageContextFields {
  messages: unknown[];
  temperature?: number;
  maxTokens?: number;
  responseFormat?: 'text' | 'json';
  timeoutMs?: number;
  maxRetries?: number;
  signal?: AbortSignal;
  /**
   * When set, this call is recorded to `llm_usage_records` under the given
   * source. Omit it for connection tests / diagnostics that should not be
   * billed (e.g. model center "测试连接").
   */
  source?: LlmUsageSource;
  /** Optional display label; defaults to the source's label when omitted. */
  label?: string;
}

export interface LlmChatResult {
  content: string;
  reasoning: string;
  finishReason: string | null;
  usage: NormalizedModelUsage | null;
  raw: unknown;
  model: string;
  latencyMs: number;
}

export interface WenyanChannel {
  channel?: string;
  baseUrl?: string;
  __neuromark?: {
    role?: ModelRole;
    profileId?: string;
  };
  /**
   * Main-process-only frozen snapshots captured when the channel is built.
   * Upstream shallow-copies keep this field, so an in-flight grading job never
   * re-reads an edited/deleted model profile. Never serialized to renderer.
   */
  __neuromarkSnapshots?: {
    primary?: ResolvedModelSnapshot;
    byRole?: Partial<Record<ModelRole, ResolvedModelSnapshot>>;
  };
  [key: string]: unknown;
}
