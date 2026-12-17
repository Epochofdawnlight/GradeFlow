import type { ModelAuthType, ModelRole } from '@preload/contracts';
import type { ModelRegistry } from '@main/llm/registry';
import type { WenyanChannel } from '@main/llm/types';

export interface WenyanChannelOverrides {
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  maxRetries?: number;
  concurrency?: number;
  recognition?: Record<string, unknown> | null;
  passMode?: string;
  recognitionEngine?: string;
  recogCompat?: boolean;
  policy?: Record<string, unknown>;
}

/**
 * Builds the legacy 文砚判 channel object from a frozen model-center role
 * snapshot. The API key is intentionally present only in this in-memory object
 * because upstream src/llm.js validates that a custom channel has a key. The
 * actual HTTP request is made by LlmClient, which uses the profile key again.
 */
export function buildWenyanChannel(
  registry: ModelRegistry,
  role: ModelRole,
  overrides: WenyanChannelOverrides = {},
): WenyanChannel {
  const snapshot = registry.resolveRole(role);
  const channel: WenyanChannel = {
    channel: 'custom',
    baseUrl: snapshot.provider.baseUrl,
    apiKey: snapshot.apiKey,
    model: snapshot.profile.modelId,
    authType: snapshot.provider.authType as ModelAuthType,
    timeoutMs: overrides.timeoutMs ?? snapshot.profile.timeoutMs,
    maxRetries: overrides.maxRetries ?? 2,
    concurrency: overrides.concurrency ?? snapshot.profile.defaultConcurrency,
    temperature: overrides.temperature ?? 0,
    // 第十四轮：供流水线做按大题拆分/上下文预算；真正请求体仍由 LlmClient 的
    // frozen snapshot 统一发送（含 reasoning_budget_tokens）。
    contextLimit: snapshot.profile.contextLimit,
    reasoningBudgetTokens: snapshot.profile.reasoningBudgetTokens,
    __neuromark: {
      role: snapshot.role,
      profileId: snapshot.profile.id,
    },
  };

  if (overrides.maxTokens !== undefined) {
    channel.maxTokens = overrides.maxTokens;
  }

  // Freeze the snapshots on the channel. The bridge transport and LlmClient use
  // these objects for HTTP instead of re-reading SQLite, so a job keeps its
  // original provider/model/key even if the user edits the profile mid-run.
  channel.__neuromarkSnapshots = {
    primary: snapshot,
    byRole: { [role]: snapshot },
  };

  if (overrides.recognition !== undefined) {
    channel.recognition = overrides.recognition;
  } else if (role === 'grader') {
    // The engine's OCR/transcription calls use `vision`. Populate the recognition
    // override so upstream recognitionChannel() swaps URL/model/key; the bridge
    // transport additionally routes these calls to the vision role snapshot.
    // Only grading channels need this; rubric-only calls must not fail when the
    // grader/vision slots are unbound but rubric_assistant is bound.
    const vision = registry.resolveRole('vision');
    channel.__neuromarkSnapshots.byRole = {
      ...channel.__neuromarkSnapshots.byRole,
      vision,
    };
    channel.recognition = {
      baseUrl: vision.provider.baseUrl,
      apiKey: vision.apiKey,
      model: vision.profile.modelId,
      __neuromark: {
        role: vision.role,
        profileId: vision.profile.id,
      },
    };
    const policy = { ...(overrides.policy ?? {}) };
    const recognitionPolicy =
      policy.recognition && typeof policy.recognition === 'object'
        ? (policy.recognition as Record<string, unknown>)
        : {};
    policy.recognition = {
      concurrency: vision.profile.defaultConcurrency,
      ...recognitionPolicy,
    };
    channel.policy = policy;
  }
  if (overrides.passMode !== undefined) {
    channel.passMode = overrides.passMode;
  }
  if (overrides.recognitionEngine !== undefined) {
    channel.recognitionEngine = overrides.recognitionEngine;
  }
  if (overrides.recogCompat !== undefined) {
    channel.recogCompat = overrides.recogCompat;
  }
  if (overrides.recognition !== undefined && overrides.policy !== undefined) {
    channel.policy = overrides.policy;
  }

  // Never populate `thinking`: model-profile reasoning is finalized by LlmClient
  // and must stay on reasoning_effort for the local Strata gateway.
  return channel;
}

/**
 * Builds a frozen Wenyan channel pinned to a specific ModelProfile ID
 * (used for per-question grader / OCR model overrides).
 */
export function buildWenyanChannelFromProfile(
  registry: ModelRegistry,
  profileId: string,
  role: ModelRole,
  overrides: WenyanChannelOverrides = {},
): WenyanChannel {
  const snapshot = registry.resolveProfile(profileId);
  const channel: WenyanChannel = {
    channel: 'custom',
    baseUrl: snapshot.provider.baseUrl,
    apiKey: snapshot.apiKey,
    model: snapshot.profile.modelId,
    authType: snapshot.provider.authType as ModelAuthType,
    timeoutMs: overrides.timeoutMs ?? snapshot.profile.timeoutMs,
    maxRetries: overrides.maxRetries ?? 2,
    concurrency: overrides.concurrency ?? snapshot.profile.defaultConcurrency,
    temperature: overrides.temperature ?? 0,
    contextLimit: snapshot.profile.contextLimit,
    reasoningBudgetTokens: snapshot.profile.reasoningBudgetTokens,
    __neuromark: {
      role,
      profileId: snapshot.profile.id,
    },
  };
  if (overrides.maxTokens !== undefined) {
    channel.maxTokens = overrides.maxTokens;
  }
  channel.__neuromarkSnapshots = {
    primary: snapshot,
    byRole: { [role]: snapshot },
  };
  if (role === 'vision') {
    channel.recognition = {
      baseUrl: snapshot.provider.baseUrl,
      apiKey: snapshot.apiKey,
      model: snapshot.profile.modelId,
      __neuromark: {
        role: 'vision',
        profileId: snapshot.profile.id,
      },
    };
  }
  if (overrides.passMode !== undefined) {
    channel.passMode = overrides.passMode;
  }
  if (overrides.recognitionEngine !== undefined) {
    channel.recognitionEngine = overrides.recognitionEngine;
  }
  if (overrides.recogCompat !== undefined) {
    channel.recogCompat = overrides.recogCompat;
  }
  return channel;
}
