import { desc } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import type {
  LlmPricingSettings,
  LlmUsageBreakdownItem,
  LlmUsageRecordPage,
  LlmUsageRecord,
  LlmUsageSource,
  LlmUsageSummary,
} from '@preload/contracts';
import { getDatabase } from '@main/database/client';
import {
  llmUsageRecordsTable,
  modelProvidersTable,
} from '@main/database/schema';
import { getPricingMode, parseProviderPricing } from '@main/llm/registry';
import { getSourceLabel } from '@main/llm/usageLabels';

// Kept exported from this module for existing callers/tests; the pure mapping
// lives in `@main/llm/usageLabels` so the model monitor can share it.
export { getSourceLabel };

const DEFAULT_RECORD_PAGE_SIZE = 20;

export interface NormalizedLlmUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

interface ProviderPricingEntry {
  name: string;
  pricing: LlmPricingSettings | null;
}

function asSafeInteger(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 0;
  }

  return Math.max(0, Math.round(value));
}

function asSafeMoney(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    return 0;
  }

  return Number(value.toFixed(6));
}

/** Duration is stored as non-negative whole milliseconds; anything else is null. */
function normalizeDurationMs(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }

  return Math.round(value);
}

const ELECTRICITY_MAX_PER_KWH = 1000;
const ELECTRICITY_MAX_AVERAGE_POWER_W = 100_000;

interface ElectricityPricingConfig {
  electricityPerKwh: number;
  averagePowerW: number;
}

/**
 * Returns the usable electricity billing config, or null when the provider is
 * not on electricity billing / its stored config is invalid (treated unpriced).
 */
function getElectricityPricingConfig(
  pricing: LlmPricingSettings | null | undefined,
): ElectricityPricingConfig | null {
  if (getPricingMode(pricing) !== 'electricity' || !pricing) {
    return null;
  }
  const electricityPerKwh = Number(pricing.electricityPerKwh);
  const averagePowerW = Number(pricing.averagePowerW);
  if (
    !Number.isFinite(electricityPerKwh) ||
    electricityPerKwh <= 0 ||
    electricityPerKwh > ELECTRICITY_MAX_PER_KWH
  ) {
    return null;
  }
  if (
    !Number.isFinite(averagePowerW) ||
    averagePowerW <= 0 ||
    averagePowerW > ELECTRICITY_MAX_AVERAGE_POWER_W
  ) {
    return null;
  }
  return { electricityPerKwh, averagePowerW };
}

/**
 * Estimated energy (kWh) for an electricity-billed call:
 * `(durationMs / 3_600_000) * (averagePowerW / 1000)`.
 *
 * Token pricing, a missing/zero duration, or an invalid electricity config all
 * yield null (no estimate) — see `getEstimatedLlmCost` for the 0-cost fallback.
 */
export function getEstimatedEnergyKwh(
  durationMs: number | null | undefined,
  pricing: LlmPricingSettings | null | undefined,
): number | null {
  const config = getElectricityPricingConfig(pricing);
  if (!config) {
    return null;
  }
  if (
    typeof durationMs !== 'number' ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0
  ) {
    return null;
  }
  const energy = (durationMs / 3_600_000) * (config.averagePowerW / 1000);
  if (!Number.isFinite(energy) || energy <= 0) {
    return null;
  }
  // Drop binary floating-point noise while staying far below display precision.
  return Number(energy.toFixed(12));
}

export function normalizeLlmUsage(rawUsage: unknown): NormalizedLlmUsage | null {
  if (!rawUsage || typeof rawUsage !== 'object') {
    return null;
  }

  const usage = rawUsage as Record<string, any>;
  const promptDetails = usage.prompt_tokens_details ?? usage.input_tokens_details ?? {};
  const completionDetails = usage.completion_tokens_details ?? usage.output_tokens_details ?? {};

  const inputTokens = asSafeInteger(usage.prompt_tokens ?? usage.input_tokens);
  const outputTokens = asSafeInteger(usage.completion_tokens ?? usage.output_tokens);
  const cacheReadTokens = asSafeInteger(
    promptDetails.cached_tokens
      ?? promptDetails.cache_read_input_tokens
      ?? promptDetails.cache_read_tokens,
  );
  const cacheWriteTokens = asSafeInteger(
    promptDetails.cache_creation_tokens
      ?? promptDetails.cache_write_input_tokens
      ?? promptDetails.cache_write_tokens,
  );
  const reasoningTokens = asSafeInteger(
    completionDetails.reasoning_tokens
      ?? completionDetails.reasoning_output_tokens,
  );
  const totalTokens = asSafeInteger(
    usage.total_tokens ?? usage.totalTokens ?? inputTokens + outputTokens,
  );

  if (inputTokens === 0 && outputTokens === 0 && totalTokens === 0) {
    return null;
  }

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens: totalTokens || inputTokens + outputTokens,
  };
}

/**
 * Estimates the cost of one record from its provider's price table.
 *
 * - token mode (default): `reasoningTokens` are billed in addition to output
 *   tokens at `reasoningPerMillion` (0 by default, preserving the historical
 *   formula);
 * - electricity mode: `estimatedEnergyKwh * electricityPerKwh`, where energy is
 *   derived from the call duration and the provider's average power. Missing
 *   duration or an invalid electricity config yields 0.
 */
export function getEstimatedLlmCost(
  usage: Pick<
    LlmUsageRecord,
    | 'inputTokens'
    | 'outputTokens'
    | 'cacheReadTokens'
    | 'cacheWriteTokens'
    | 'reasoningTokens'
    | 'billableInputTokens'
    | 'billableOutputTokens'
  > & { durationMs?: number | null },
  pricing: LlmPricingSettings,
): number {
  if (getPricingMode(pricing) === 'electricity') {
    const config = getElectricityPricingConfig(pricing);
    const energy = getEstimatedEnergyKwh(usage.durationMs ?? null, pricing);
    if (!config || energy === null) {
      return 0;
    }
    return asSafeMoney(energy * config.electricityPerKwh);
  }

  const estimatedCost =
    (usage.billableInputTokens / 1_000_000) * pricing.inputPerMillion +
    (usage.billableOutputTokens / 1_000_000) * pricing.outputPerMillion +
    (usage.cacheReadTokens / 1_000_000) * pricing.cacheReadPerMillion +
    (usage.cacheWriteTokens / 1_000_000) * pricing.cacheWritePerMillion +
    (usage.reasoningTokens / 1_000_000) * pricing.reasoningPerMillion;

  return asSafeMoney(estimatedCost);
}

/** Loads provider names + price tables keyed by provider id. */
function loadProviderPricing(): Map<string, ProviderPricingEntry> {
  const db = getDatabase();
  const rows = db
    .select({
      id: modelProvidersTable.id,
      name: modelProvidersTable.name,
      pricingJson: modelProvidersTable.pricingJson,
    })
    .from(modelProvidersTable)
    .all();
  const map = new Map<string, ProviderPricingEntry>();
  for (const row of rows) {
    map.set(row.id, {
      name: row.name,
      pricing: parseProviderPricing(row.pricingJson),
    });
  }
  return map;
}

/** Trims an optional context value; blank/absent becomes null. */
function normalizeOptionalText(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const text = String(value).trim();
  return text ? text : null;
}

function toUsageRecord(
  row: typeof llmUsageRecordsTable.$inferSelect,
  providers: Map<string, ProviderPricingEntry>,
): LlmUsageRecord {
  const provider = row.providerId ? providers.get(row.providerId) : undefined;
  const pricing = provider?.pricing ?? null;
  const billableInputTokens = Math.max(0, row.inputTokens - row.cacheReadTokens);
  const billableOutputTokens = row.outputTokens;
  const source = row.source as LlmUsageSource;
  const durationMs = normalizeDurationMs(row.durationMs);
  // Energy is derived on read from the record duration and the provider's
  // current electricity config (same "recompute on price change" semantics as
  // token cost); token-billed records always report null energy.
  const estimatedEnergyKwh = getEstimatedEnergyKwh(durationMs, pricing);

  return {
    id: row.id,
    source,
    sourceLabel: getSourceLabel(source),
    label: row.label,
    model: row.model,
    // Round 7 paper/student/question context. Legacy rows and global calls
    // (reference answer, memory assistant, rubric chat) stay null.
    paperId: row.paperId ?? null,
    paperLabel: row.paperLabel ?? null,
    questionId: row.questionId ?? null,
    questionLabel: row.questionLabel ?? null,
    providerId: row.providerId ?? null,
    // Prefer the name captured at call time, falling back to the live provider
    // row while it still exists. Legacy rows without provider data stay null.
    providerName: row.providerName ?? provider?.name ?? null,
    profileId: row.profileId ?? null,
    hasPricing: Boolean(pricing),
    pricing,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    reasoningTokens: row.reasoningTokens,
    billableInputTokens,
    billableOutputTokens,
    totalTokens: row.totalTokens,
    durationMs,
    estimatedEnergyKwh,
    estimatedCost: pricing
      ? getEstimatedLlmCost(
          {
            inputTokens: row.inputTokens,
            outputTokens: row.outputTokens,
            cacheReadTokens: row.cacheReadTokens,
            cacheWriteTokens: row.cacheWriteTokens,
            reasoningTokens: row.reasoningTokens,
            billableInputTokens,
            billableOutputTokens,
            durationMs,
          },
          pricing,
        )
      : 0,
    createdAt: row.createdAt,
  };
}

function addCostToCurrency(
  target: Record<string, number>,
  currency: string,
  cost: number,
): void {
  target[currency] = asSafeMoney((target[currency] ?? 0) + cost);
}

export class LlmUsageService {
  private normalizePage(page?: number): number {
    if (typeof page !== 'number' || !Number.isFinite(page) || page < 1) {
      return 1;
    }

    return Math.floor(page);
  }

  private normalizePageSize(pageSize?: number): number {
    if (typeof pageSize !== 'number' || !Number.isFinite(pageSize) || pageSize < 1) {
      return DEFAULT_RECORD_PAGE_SIZE;
    }

    return Math.min(100, Math.floor(pageSize));
  }

  /**
   * Records one model call. `providerId/providerName/profileId` come from the
   * frozen model snapshot; legacy callers may omit them (cost then stays 0 and
   * the record is marked as unpriced). Cost is NOT stored here: it is computed
   * on read from the provider's current price table.
   *
   * Round 8: `durationMs` is the measured call latency (complete() latency or
   * one Wenyan bridge attempt until its usage is parsed/stream consumed). It is
   * stored as `duration_ms`; when the provider is on electricity billing the
   * energy snapshot (`estimated_energy_kwh`) is also derived and stored here.
   */
  async recordUsage(input: {
    source: LlmUsageSource;
    label?: string;
    model: string;
    usage: NormalizedLlmUsage | null;
    /** Round 7: student paper / question context (nullable; omitted for global calls). */
    paperId?: string | null;
    paperLabel?: string | null;
    questionId?: string | null;
    questionLabel?: string | null;
    providerId?: string | null;
    providerName?: string | null;
    profileId?: string | null;
    /** Round 8: measured call duration in ms (nullable for legacy/unmeasured). */
    durationMs?: number | null;
  }): Promise<void> {
    if (!input.usage) {
      return;
    }

    const providerId = input.providerId?.trim() || null;
    const durationMs = normalizeDurationMs(input.durationMs);
    // Snapshot the energy estimate at call time for electricity-billed
    // providers; reads recompute from the current config like token cost does.
    const providerPricing = providerId
      ? loadProviderPricing().get(providerId)?.pricing ?? null
      : null;
    const estimatedEnergyKwh = getEstimatedEnergyKwh(durationMs, providerPricing);

    const db = getDatabase();
    db.insert(llmUsageRecordsTable)
      .values({
        id: nanoid(),
        source: input.source,
        label: input.label?.trim() || getSourceLabel(input.source),
        model: String(input.model ?? '').trim(),
        paperId: normalizeOptionalText(input.paperId),
        paperLabel: normalizeOptionalText(input.paperLabel),
        questionId: normalizeOptionalText(input.questionId),
        questionLabel: normalizeOptionalText(input.questionLabel),
        providerId,
        providerName: input.providerName?.trim() || null,
        profileId: input.profileId?.trim() || null,
        inputTokens: input.usage.inputTokens,
        outputTokens: input.usage.outputTokens,
        cacheReadTokens: input.usage.cacheReadTokens,
        cacheWriteTokens: input.usage.cacheWriteTokens,
        reasoningTokens: input.usage.reasoningTokens,
        totalTokens: input.usage.totalTokens,
        durationMs,
        estimatedEnergyKwh,
        createdAt: new Date().toISOString(),
      })
      .run();
  }

  async getSummary(): Promise<LlmUsageSummary> {
    const db = getDatabase();
    const providers = loadProviderPricing();
    const rows = db
      .select()
      .from(llmUsageRecordsTable)
      .orderBy(desc(llmUsageRecordsTable.createdAt))
      .all();
    const records = rows.map((row) => toUsageRecord(row, providers));

    const summary: LlmUsageSummary = {
      requestCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      billableInputTokens: 0,
      billableOutputTokens: 0,
      totalTokens: 0,
      estimatedCost: 0,
      estimatedCostByCurrency: {},
      pricedRequestCount: 0,
      unpricedRequestCount: 0,
      breakdown: [],
    };

    const breakdownMap = new Map<LlmUsageSource, LlmUsageBreakdownItem>();

    for (const record of records) {
      summary.requestCount += 1;
      summary.inputTokens += record.inputTokens;
      summary.outputTokens += record.outputTokens;
      summary.cacheReadTokens += record.cacheReadTokens;
      summary.cacheWriteTokens += record.cacheWriteTokens;
      summary.reasoningTokens += record.reasoningTokens;
      summary.billableInputTokens += record.billableInputTokens;
      summary.billableOutputTokens += record.billableOutputTokens;
      summary.totalTokens += record.totalTokens;
      summary.estimatedCost = asSafeMoney(summary.estimatedCost + record.estimatedCost);
      if (record.hasPricing && record.pricing) {
        summary.pricedRequestCount += 1;
        addCostToCurrency(
          summary.estimatedCostByCurrency,
          record.pricing.currency,
          record.estimatedCost,
        );
      } else {
        summary.unpricedRequestCount += 1;
      }

      const current = breakdownMap.get(record.source) ?? {
        source: record.source,
        label: getSourceLabel(record.source),
        requestCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        estimatedCost: 0,
        estimatedCostByCurrency: {},
        pricedRequestCount: 0,
        unpricedRequestCount: 0,
      };

      current.requestCount += 1;
      current.inputTokens += record.inputTokens;
      current.outputTokens += record.outputTokens;
      current.cacheReadTokens += record.cacheReadTokens;
      current.cacheWriteTokens += record.cacheWriteTokens;
      current.reasoningTokens += record.reasoningTokens;
      current.totalTokens += record.totalTokens;
      current.estimatedCost = asSafeMoney(current.estimatedCost + record.estimatedCost);
      if (record.hasPricing && record.pricing) {
        current.pricedRequestCount += 1;
        addCostToCurrency(
          current.estimatedCostByCurrency,
          record.pricing.currency,
          record.estimatedCost,
        );
      } else {
        current.unpricedRequestCount += 1;
      }
      breakdownMap.set(record.source, current);
    }

    summary.breakdown = [...breakdownMap.values()].sort(
      (left, right) =>
        right.estimatedCost - left.estimatedCost ||
        right.totalTokens - left.totalTokens,
    );
    return summary;
  }

  async getRecordPage(page?: number, pageSize?: number): Promise<LlmUsageRecordPage> {
    const db = getDatabase();
    const providers = loadProviderPricing();
    const normalizedPage = this.normalizePage(page);
    const normalizedPageSize = this.normalizePageSize(pageSize);
    const offset = (normalizedPage - 1) * normalizedPageSize;

    const rows = db
      .select()
      .from(llmUsageRecordsTable)
      .orderBy(desc(llmUsageRecordsTable.createdAt))
      .limit(normalizedPageSize)
      .offset(offset)
      .all();

    const total = db.select().from(llmUsageRecordsTable).all().length;

    return {
      page: normalizedPage,
      pageSize: normalizedPageSize,
      total,
      records: rows.map((row) => toUsageRecord(row, providers)),
    };
  }
}
