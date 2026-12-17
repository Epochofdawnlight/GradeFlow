import { nanoid } from 'nanoid';
import type { ModelMonitorCall, ModelRole } from '@preload/contracts';

/**
 * In-memory tracker for every model call initiated by the app (both
 * `LlmClient.complete()` and each `sendOnceForWenyan()` bridge attempt).
 *
 * The model monitor reads `snapshot()` on every `models:get-monitor` poll:
 * - `activeCalls`: calls currently in flight (newest first);
 * - `recentCalls`: a bounded ring of finished calls (newest first, >= 30 kept).
 *
 * Failure/cancellation safety: every `begin()` handle must be finished by the
 * caller in all paths (success, HTTP error, thrown network error, aborted
 * stream, cancelled stream). `finish()` is idempotent, and the client calls it
 * from `finally`-equivalent paths so a failed/cancelled call always leaves the
 * active map. As a last line of defence, `begin()` caps the active map so a
 * buggy caller can never grow it without bound.
 */

export interface ModelCallStartInput {
  /** Usage source bucket, or `diagnostic` for untracked probes/connection tests. */
  source: string;
  /** Chinese display label for the source bucket. */
  sourceLabel: string;
  /** Call label (e.g. `区域识别第1批` / `判分` / `长期记忆管理`). */
  label?: string | null;
  model: string;
  providerName?: string | null;
  role?: ModelRole | null;
  paperId?: string | null;
  paperLabel?: string | null;
  questionId?: string | null;
  questionLabel?: string | null;
}

export interface ModelCallFinishInput {
  status: 'completed' | 'failed';
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
}

export interface ModelCallHandle {
  readonly id: string;
  /** Releases the active call and appends it to the recent ring. Idempotent. */
  finish(input: ModelCallFinishInput): void;
}

export interface ModelCallTrackerOptions {
  /** Epoch milliseconds; injectable for tests. */
  now?: () => number;
  /** Completed-call ring size (contract requires >= 30 recent calls kept). */
  maxRecent?: number;
  /** Hard cap on concurrently active calls (defensive; normal runs use < 16). */
  maxActive?: number;
  idFactory?: () => string;
}

export interface ModelCallTrackerSnapshot {
  activeCalls: ModelMonitorCall[];
  recentCalls: ModelMonitorCall[];
}

interface ActiveEntry {
  call: ModelMonitorCall;
  startedAtMs: number;
  seq: number;
}

interface RecentEntry extends ActiveEntry {
  finishedAtMs: number;
}

const DEFAULT_MAX_RECENT = 40;
const DEFAULT_MAX_ACTIVE = 200;

function cleanText(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const text = String(value).trim();
  return text ? text : null;
}

function cleanTokenCount(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.max(0, Math.round(value));
}

export class ModelCallTracker {
  private readonly now: () => number;
  private readonly maxRecent: number;
  private readonly maxActive: number;
  private readonly idFactory: () => string;
  private readonly active = new Map<string, ActiveEntry>();
  private readonly recent: RecentEntry[] = [];
  private seq = 0;

  constructor(options: ModelCallTrackerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    const maxRecent = Math.floor(Number(options.maxRecent));
    this.maxRecent =
      Number.isFinite(maxRecent) && maxRecent >= 30
        ? maxRecent
        : DEFAULT_MAX_RECENT;
    const maxActive = Math.floor(Number(options.maxActive));
    this.maxActive =
      Number.isFinite(maxActive) && maxActive > 0
        ? maxActive
        : DEFAULT_MAX_ACTIVE;
    this.idFactory =
      options.idFactory ??
      (() => `call_${nanoid(10)}`);
  }

  begin(input: ModelCallStartInput): ModelCallHandle {
    const startedAtMs = this.now();
    const seq = ++this.seq;
    const source = cleanText(input.source) ?? 'diagnostic';
    const sourceLabel = cleanText(input.sourceLabel) ?? source;
    const id = this.idFactory();
    const call: ModelMonitorCall = {
      id,
      status: 'running',
      source,
      sourceLabel,
      label: cleanText(input.label) ?? sourceLabel,
      model: String(input.model ?? '').trim(),
      providerName: cleanText(input.providerName),
      role: input.role ?? null,
      paperId: cleanText(input.paperId),
      paperLabel: cleanText(input.paperLabel),
      questionId: cleanText(input.questionId),
      questionLabel: cleanText(input.questionLabel),
      startedAt: new Date(startedAtMs).toISOString(),
      durationMs: null,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      engine: null,
      estimatedDecodeTokPerSecond: null,
    };

    // Defensive: if a previous bug ever leaked an active entry, drop the
    // oldest one so the active map stays bounded.
    if (this.active.size >= this.maxActive) {
      const oldest = this.active.values().next().value as
        | ActiveEntry
        | undefined;
      if (oldest) {
        this.active.delete(oldest.call.id);
      }
    }
    this.active.set(id, { call, startedAtMs, seq });

    let finished = false;
    return {
      id,
      finish: (result: ModelCallFinishInput) => {
        if (finished) {
          return;
        }
        finished = true;
        try {
          this.finishEntry(id, result);
        } catch {
          // Tracking must never break a model call or its error path.
        }
      },
    };
  }

  /** Copies of all in-flight calls, newest first. */
  getActiveCalls(): ModelMonitorCall[] {
    const entries = Array.from(this.active.values()).sort(
      (left, right) =>
        right.startedAtMs - left.startedAtMs || right.seq - left.seq,
    );
    return entries.map((entry) => ({ ...entry.call }));
  }

  /** Copies of completed/failed calls in the ring, newest first. */
  getRecentCalls(): ModelMonitorCall[] {
    const entries = [...this.recent].sort(
      (left, right) =>
        right.startedAtMs - left.startedAtMs || right.seq - left.seq,
    );
    return entries.map((entry) => ({ ...entry.call }));
  }

  snapshot(): ModelCallTrackerSnapshot {
    return {
      activeCalls: this.getActiveCalls(),
      recentCalls: this.getRecentCalls(),
    };
  }

  /** Test helper: resets active + recent state. */
  reset(): void {
    this.active.clear();
    this.recent.length = 0;
    this.seq = 0;
  }

  private finishEntry(id: string, result: ModelCallFinishInput): void {
    const entry = this.active.get(id);
    if (!entry) {
      return;
    }
    this.active.delete(id);
    const finishedAtMs = Math.max(entry.startedAtMs, this.now());
    const status: ModelMonitorCall['status'] =
      result?.status === 'completed' ? 'completed' : 'failed';
    entry.call.status = status;
    entry.call.durationMs = Math.max(0, finishedAtMs - entry.startedAtMs);
    entry.call.inputTokens = cleanTokenCount(result?.inputTokens);
    entry.call.outputTokens = cleanTokenCount(result?.outputTokens);
    entry.call.cacheReadTokens = cleanTokenCount(result?.cacheReadTokens);
    // Engine matching / estimation are filled in by ModelMonitorService on read.
    entry.call.engine = null;
    entry.call.estimatedDecodeTokPerSecond = null;

    this.recent.push({ ...entry, finishedAtMs });
    if (this.recent.length > this.maxRecent) {
      this.recent.splice(0, this.recent.length - this.maxRecent);
    }
  }
}
