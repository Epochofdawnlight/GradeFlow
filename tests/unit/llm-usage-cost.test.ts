import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmPricingSettings } from '@preload/contracts';

const { state } = vi.hoisted(() => ({
  state: { db: null as any },
}));

vi.mock('@main/database/client', () => ({
  getDatabase: () => state.db,
}));

import {
  LlmUsageService,
  getEstimatedEnergyKwh,
  getEstimatedLlmCost,
  getSourceLabel,
} from '@main/services/llmUsageService';
import { ModelRegistry } from '@main/llm/registry';
import { SecretStore } from '@main/llm/secrets';
import { ensureLlmUsageSchema } from '@main/database/usageSchema';
import { FakeSafeStorage, createModelTestContext } from './model-test-helpers';

const PRICING_A: LlmPricingSettings = {
  currency: 'CNY',
  inputPerMillion: 2,
  outputPerMillion: 12,
  cacheReadPerMillion: 0.2,
  cacheWritePerMillion: 1,
  reasoningPerMillion: 3,
};

const PRICING_USD_SIMPLE: LlmPricingSettings = {
  currency: 'USD',
  inputPerMillion: 1,
  outputPerMillion: 2,
  cacheReadPerMillion: 0,
  cacheWritePerMillion: 0,
  reasoningPerMillion: 0,
};

// Round 8: local-model electricity billing (0.60 元/度 × 平均 160W).
const ELECTRICITY_PRICING: LlmPricingSettings = {
  currency: 'CNY',
  mode: 'electricity',
  inputPerMillion: 0,
  outputPerMillion: 0,
  cacheReadPerMillion: 0,
  cacheWritePerMillion: 0,
  reasoningPerMillion: 0,
  electricityPerKwh: 0.6,
  averagePowerW: 160,
};

function createUsageContext() {
  const context = createModelTestContext();
  ensureLlmUsageSchema(context.connection);
  state.db = context.db;
  let sequence = 0;
  const registry = new ModelRegistry(
    context.db,
    new SecretStore(new FakeSafeStorage()),
    {
      idFactory: () => `id-${++sequence}`,
      now: () => '2026-12-16T12:00:00.000Z',
    },
  );
  return { ...context, registry };
}

function saveProvider(
  registry: ModelRegistry,
  name: string,
  pricing: LlmPricingSettings | null,
) {
  const state = registry.saveProvider({
    name,
    protocol: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:8080/v1',
    authType: 'none',
    pricing,
  });
  const provider = state.providers.find((item) => item.name === name);
  if (!provider) {
    throw new Error(`provider not saved: ${name}`);
  }
  return provider;
}

function updateProviderPricing(
  registry: ModelRegistry,
  provider: { id: string; name: string },
  pricing: LlmPricingSettings | null,
) {
  return registry.saveProvider({
    id: provider.id,
    name: provider.name,
    protocol: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:8080/v1',
    authType: 'none',
    pricing,
  });
}

describe('per-provider usage cost estimation', () => {
  beforeEach(() => {
    state.db = null;
  });

  it('computes estimated cost from billable input, output, cache and reasoning rates', () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 1_000_000,
      billableInputTokens: 1_000_000,
      billableOutputTokens: 1_000_000,
    };
    expect(
      getEstimatedLlmCost(usage, {
        currency: 'CNY',
        inputPerMillion: 2,
        outputPerMillion: 10,
        cacheReadPerMillion: 0,
        cacheWritePerMillion: 0,
        reasoningPerMillion: 4,
      }),
    ).toBe(16);
  });

  it('records provider metadata and computes cost from each record provider price', async () => {
    const { registry, connection } = createUsageContext();
    const usage = new LlmUsageService();
    const providerA = saveProvider(registry, '按量供应商', PRICING_A);
    const providerB = saveProvider(registry, '未设价供应商', null);
    const providerC = saveProvider(registry, '美元供应商', PRICING_USD_SIMPLE);

    await usage.recordUsage({
      source: 'wenyan-grading',
      label: '判分',
      model: 'grader-model',
      providerId: providerA.id,
      providerName: providerA.name,
      profileId: 'profile-grader',
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 200_000,
        cacheReadTokens: 100_000,
        cacheWriteTokens: 50_000,
        reasoningTokens: 100_000,
        totalTokens: 1_350_000,
      },
    });
    await usage.recordUsage({
      source: 'wenyan-grading',
      label: '判分',
      model: 'unpriced-model',
      providerId: providerB.id,
      providerName: providerB.name,
      profileId: 'profile-b',
      usage: {
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 100,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 1500,
      },
    });
    await usage.recordUsage({
      source: 'wenyan-rubric',
      label: '参考答案',
      model: 'rubric-model',
      providerId: providerC.id,
      providerName: providerC.name,
      profileId: 'profile-rubric',
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 1_500_000,
      },
    });
    // Legacy-style row: no provider metadata at all.
    connection
      .prepare(
        `INSERT INTO llm_usage_records
          (id, source, label, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'legacy-row',
        'grading-paper',
        '答卷批阅',
        'legacy-model',
        2000,
        100,
        0,
        0,
        0,
        2100,
        '2026-01-01T00:00:00.000Z',
      );

    const page = await usage.getRecordPage(1, 20);
    expect(page.total).toBe(4);
    const byModel = new Map(
      page.records.map((record) => [record.model, record]),
    );

    // A: 0.9M*2 + 0.2M*12 + 0.1M*0.2 + 0.05M*1 + 0.1M*3 = 4.57 CNY
    expect(byModel.get('grader-model')).toMatchObject({
      source: 'wenyan-grading',
      sourceLabel: '阅流 · 主判分',
      label: '判分',
      model: 'grader-model',
      providerId: providerA.id,
      providerName: '按量供应商',
      profileId: 'profile-grader',
      hasPricing: true,
      pricing: PRICING_A,
      estimatedCost: 4.57,
      billableInputTokens: 900_000,
    });
    // B has a provider but no price table -> cost 0, unpriced marker.
    const unpriced = byModel.get('unpriced-model');
    expect(unpriced).toMatchObject({
      source: 'wenyan-grading',
      providerId: providerB.id,
      providerName: '未设价供应商',
      profileId: 'profile-b',
      hasPricing: false,
      pricing: null,
      estimatedCost: 0,
    });
    // C: 1M*1 + 0.5M*2 = 2 USD
    expect(byModel.get('rubric-model')).toMatchObject({
      providerId: providerC.id,
      providerName: '美元供应商',
      hasPricing: true,
      pricing: PRICING_USD_SIMPLE,
      estimatedCost: 2,
    });
    // Legacy row: no provider, no estimate, still counted.
    const legacy = byModel.get('legacy-model');
    expect(legacy).toMatchObject({
      source: 'grading-paper',
      sourceLabel: '答卷批阅',
      providerId: null,
      providerName: null,
      profileId: null,
      hasPricing: false,
      pricing: null,
      estimatedCost: 0,
    });

    const summary = await usage.getSummary();
    expect(summary).toMatchObject({
      requestCount: 4,
      pricedRequestCount: 2,
      unpricedRequestCount: 2,
      inputTokens: 2_003_000,
      outputTokens: 700_600,
      cacheReadTokens: 100_100,
      cacheWriteTokens: 50_000,
      reasoningTokens: 100_000,
      totalTokens: 2_853_600,
      billableInputTokens: 1_902_900,
      billableOutputTokens: 700_600,
      estimatedCost: 6.57,
      estimatedCostByCurrency: { CNY: 4.57, USD: 2 },
    });

    expect(summary.breakdown.map((item) => item.source)).toEqual([
      'wenyan-grading',
      'wenyan-rubric',
      'grading-paper',
    ]);
    expect(summary.breakdown[0]).toMatchObject({
      source: 'wenyan-grading',
      label: '阅流 · 主判分',
      requestCount: 2,
      pricedRequestCount: 1,
      unpricedRequestCount: 1,
      estimatedCost: 4.57,
      estimatedCostByCurrency: { CNY: 4.57 },
      totalTokens: 1_351_500,
    });
    expect(summary.breakdown[1]).toMatchObject({
      source: 'wenyan-rubric',
      label: '阅流 · 细则/参考答案',
      requestCount: 1,
      pricedRequestCount: 1,
      unpricedRequestCount: 0,
      estimatedCost: 2,
      estimatedCostByCurrency: { USD: 2 },
    });
    expect(summary.breakdown[2]).toMatchObject({
      source: 'grading-paper',
      requestCount: 1,
      pricedRequestCount: 0,
      unpricedRequestCount: 1,
      estimatedCost: 0,
      estimatedCostByCurrency: {},
    });
  });

  it('recomputes historical estimates when the provider price changes or is cleared', async () => {
    const { registry } = createUsageContext();
    const usage = new LlmUsageService();
    const providerA = saveProvider(registry, '按量供应商', PRICING_A);
    await usage.recordUsage({
      source: 'wenyan-grading',
      label: '判分',
      model: 'grader-model',
      providerId: providerA.id,
      providerName: providerA.name,
      profileId: 'profile-grader',
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 200_000,
        cacheReadTokens: 100_000,
        cacheWriteTokens: 50_000,
        reasoningTokens: 100_000,
        totalTokens: 1_350_000,
      },
    });

    expect((await usage.getRecordPage()).records[0].estimatedCost).toBe(4.57);

    updateProviderPricing(registry, providerA, PRICING_USD_SIMPLE);
    let record = (await usage.getRecordPage()).records[0];
    // 0.9M*1 + 0.2M*2 = 1.3 USD (cache/reasoning rates are zero here)
    expect(record).toMatchObject({
      hasPricing: true,
      estimatedCost: 1.3,
      pricing: PRICING_USD_SIMPLE,
      providerName: '按量供应商',
    });
    let summary = await usage.getSummary();
    expect(summary).toMatchObject({
      pricedRequestCount: 1,
      unpricedRequestCount: 0,
      estimatedCost: 1.3,
      estimatedCostByCurrency: { USD: 1.3 },
    });

    updateProviderPricing(registry, providerA, null);
    record = (await usage.getRecordPage()).records[0];
    expect(record).toMatchObject({
      hasPricing: false,
      pricing: null,
      estimatedCost: 0,
    });
    summary = await usage.getSummary();
    expect(summary).toMatchObject({
      pricedRequestCount: 0,
      unpricedRequestCount: 1,
      estimatedCost: 0,
      estimatedCostByCurrency: {},
    });
    expect(summary.breakdown[0].unpricedRequestCount).toBe(1);
  });

  it('falls back to the live provider name and keeps a captured name after provider deletion', async () => {
    const { registry, connection } = createUsageContext();
    const usage = new LlmUsageService();
    const provider = saveProvider(registry, '实时供应商名', PRICING_A);
    const tokens = {
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 120,
    };
    // No captured providerName: read falls back to the live provider row.
    await usage.recordUsage({
      source: 'wenyan-vision',
      label: '区域识别第1批',
      model: 'vision-model',
      providerId: provider.id,
      profileId: 'profile-fallback',
      usage: tokens,
    });
    // Captured providerName (what LlmClient writes): survives provider deletion.
    await usage.recordUsage({
      source: 'wenyan-vision',
      label: '单图抄录 区域0',
      model: 'vision-model',
      providerId: provider.id,
      providerName: '调用时供应商名',
      profileId: 'profile-captured',
      usage: tokens,
    });

    const beforeDelete = await usage.getRecordPage(1, 50);
    expect(
      beforeDelete.records.find((item) => item.profileId === 'profile-fallback')
        ?.providerName,
    ).toBe('实时供应商名');
    expect(
      beforeDelete.records.find((item) => item.profileId === 'profile-captured')
        ?.providerName,
    ).toBe('调用时供应商名');

    // Deleting the provider (after profiles are gone) loses pricing; the record
    // with a captured name keeps it, the other falls back to null.
    connection.prepare('DELETE FROM model_providers WHERE id = ?').run(provider.id);
    const afterDelete = await usage.getRecordPage(1, 50);
    const fallback = afterDelete.records.find(
      (item) => item.profileId === 'profile-fallback',
    );
    expect(fallback).toMatchObject({
      providerId: provider.id,
      providerName: null,
      hasPricing: false,
      estimatedCost: 0,
    });
    const captured = afterDelete.records.find(
      (item) => item.profileId === 'profile-captured',
    );
    expect(captured).toMatchObject({
      providerId: provider.id,
      providerName: '调用时供应商名',
      hasPricing: false,
      estimatedCost: 0,
    });
  });

  it('paginates records and normalizes invalid page input', async () => {
    const { registry } = createUsageContext();
    const usage = new LlmUsageService();
    const provider = saveProvider(registry, '按量供应商', PRICING_A);
    for (let index = 1; index <= 5; index += 1) {
      await usage.recordUsage({
        source: 'wenyan-grading',
        label: `判分-${index}`,
        model: 'grader-model',
        providerId: provider.id,
        providerName: provider.name,
        profileId: 'profile-grader',
        usage: {
          inputTokens: index * 100,
          outputTokens: index * 10,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: index * 110,
        },
      });
    }

    const page1 = await usage.getRecordPage(1, 2);
    expect(page1).toMatchObject({ page: 1, pageSize: 2, total: 5 });
    expect(page1.records).toHaveLength(2);
    const page3 = await usage.getRecordPage(3, 2);
    expect(page3).toMatchObject({ page: 3, pageSize: 2, total: 5 });
    expect(page3.records).toHaveLength(1);
    const empty = await usage.getRecordPage(99, 2);
    expect(empty.records).toHaveLength(0);
    expect(empty.total).toBe(5);

    const normalized = await usage.getRecordPage(0, 1000);
    expect(normalized).toMatchObject({ page: 1, pageSize: 100, total: 5 });
    expect(normalized.records).toHaveLength(5);

    // All five rows are priced; the summary cost is the sum of their estimates.
    const summary = await usage.getSummary();
    expect(summary.requestCount).toBe(5);
    expect(summary.pricedRequestCount).toBe(5);
    expect(summary.unpricedRequestCount).toBe(0);
    expect(Object.keys(summary.estimatedCostByCurrency)).toEqual(['CNY']);
    expect(summary.estimatedCost).toBeGreaterThan(0);
  });

  it('ignores null usage and resolves new wenyan source labels', async () => {
    const { connection } = createUsageContext();
    const usage = new LlmUsageService();
    await usage.recordUsage({
      source: 'wenyan-grading',
      model: 'm',
      usage: null,
    });
    const count = (
      connection.prepare('SELECT COUNT(*) AS count FROM llm_usage_records').get() as {
        count: number;
      }
    ).count;
    expect(count).toBe(0);

    expect(getSourceLabel('wenyan-grading')).toBe('阅流 · 主判分');
    expect(getSourceLabel('wenyan-rubric')).toBe('阅流 · 细则/参考答案');
    expect(getSourceLabel('wenyan-knowledge')).toBe('阅流 · 知识点标注');
    expect(getSourceLabel('wenyan-omr')).toBe('阅流 · 机读与题号');
    expect(getSourceLabel('wenyan-vision')).toBe('阅流 · 视觉识别');
    expect(getSourceLabel('wenyan-reference')).toBe(
      '阅流 · 题目图片生成参考答案',
    );
    // Unknown/future values fall back to the raw source id.
    expect(getSourceLabel('future-source' as any)).toBe('future-source');
  });
});

describe('round 8: electricity billing and call duration', () => {
  const TOKENS = {
    inputTokens: 1_000_000,
    outputTokens: 200_000,
    cacheReadTokens: 100_000,
    cacheWriteTokens: 50_000,
    reasoningTokens: 100_000,
    totalTokens: 1_350_000,
  };

  beforeEach(() => {
    state.db = null;
  });

  it('computes energy and electricity cost from duration, power and price', () => {
    // 42.3s at 160W = 0.00188 kWh; × 0.60 元/度 = 0.001128 元.
    expect(getEstimatedEnergyKwh(42_300, ELECTRICITY_PRICING)).toBeCloseTo(
      0.00188,
      12,
    );
    expect(
      getEstimatedEnergyKwh(3_600_000, {
        ...ELECTRICITY_PRICING,
        averagePowerW: 1000,
        electricityPerKwh: 0.5,
      }),
    ).toBeCloseTo(1, 12);

    const tokenUsage = {
      inputTokens: 1_000_000,
      outputTokens: 200_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      billableInputTokens: 1_000_000,
      billableOutputTokens: 200_000,
    };
    // Token rates are ignored in electricity mode.
    expect(
      getEstimatedLlmCost({ ...tokenUsage, durationMs: 42_300 }, ELECTRICITY_PRICING),
    ).toBe(0.001128);
    // Token billing ignores duration and keeps the existing formula.
    expect(getEstimatedEnergyKwh(42_300, PRICING_A)).toBeNull();
    expect(
      getEstimatedLlmCost({ ...tokenUsage, durationMs: 42_300 }, PRICING_A),
    ).toBe(4.4);

    // Missing / zero duration -> no energy and 0 cost.
    expect(getEstimatedEnergyKwh(null, ELECTRICITY_PRICING)).toBeNull();
    expect(getEstimatedEnergyKwh(undefined, ELECTRICITY_PRICING)).toBeNull();
    expect(getEstimatedEnergyKwh(0, ELECTRICITY_PRICING)).toBeNull();
    expect(
      getEstimatedLlmCost({ ...tokenUsage, durationMs: null }, ELECTRICITY_PRICING),
    ).toBe(0);
    expect(
      getEstimatedLlmCost({ ...tokenUsage, durationMs: 0 }, ELECTRICITY_PRICING),
    ).toBe(0);

    // Invalid electricity config -> no estimate, 0 cost (never falls back to token rates).
    expect(
      getEstimatedEnergyKwh(42_300, { ...ELECTRICITY_PRICING, electricityPerKwh: 0 }),
    ).toBeNull();
    expect(
      getEstimatedEnergyKwh(42_300, { ...ELECTRICITY_PRICING, averagePowerW: 0 }),
    ).toBeNull();
    expect(
      getEstimatedLlmCost(
        { ...tokenUsage, durationMs: 42_300 },
        { ...ELECTRICITY_PRICING, electricityPerKwh: 0, inputPerMillion: 2 },
      ),
    ).toBe(0);
  });

  it('records duration and electricity energy/cost and aggregates them in summary/breakdown', async () => {
    const { registry, connection } = createUsageContext();
    const usage = new LlmUsageService();
    const electricityProvider = saveProvider(
      registry,
      '本地电费供应商',
      ELECTRICITY_PRICING,
    );
    const tokenProvider = saveProvider(registry, '按量供应商', PRICING_A);
    const electricityBase = {
      source: 'wenyan-grading' as const,
      model: 'local-model',
      providerId: electricityProvider.id,
      providerName: electricityProvider.name,
      profileId: 'profile-electricity',
      usage: TOKENS,
    };
    const tokenUsage = {
      inputTokens: 1_000_000,
      outputTokens: 200_000,
      cacheReadTokens: 100_000,
      cacheWriteTokens: 50_000,
      reasoningTokens: 100_000,
      totalTokens: 1_350_000,
    };

    await usage.recordUsage({
      ...electricityBase,
      label: '电费调用',
      durationMs: 42_300,
    });
    await usage.recordUsage({
      ...electricityBase,
      label: '电费长调用',
      durationMs: 3_600_000,
    });
    // Electricity-priced row without a measured duration: priced but not estimated.
    await usage.recordUsage({ ...electricityBase, label: '电费无耗时' });
    // Token row with a duration: duration stored, energy stays null.
    await usage.recordUsage({
      source: 'wenyan-grading',
      label: '按量调用',
      model: 'token-model',
      providerId: tokenProvider.id,
      providerName: tokenProvider.name,
      profileId: 'profile-token',
      durationMs: 42_300,
      usage: tokenUsage,
    });

    const page = await usage.getRecordPage(1, 20);
    expect(page.total).toBe(4);
    const byLabel = new Map(page.records.map((record) => [record.label, record]));

    // 42.3s at 160W -> 0.00188 kWh -> 0.001128 元.
    const short = byLabel.get('电费调用')!;
    expect(short).toMatchObject({
      source: 'wenyan-grading',
      model: 'local-model',
      providerId: electricityProvider.id,
      providerName: '本地电费供应商',
      profileId: 'profile-electricity',
      hasPricing: true,
      pricing: ELECTRICITY_PRICING,
      durationMs: 42_300,
      estimatedCost: 0.001128,
    });
    expect(short.estimatedEnergyKwh).toBeCloseTo(0.00188, 12);

    // 1h at 160W -> 0.16 kWh -> 0.096 元.
    const long = byLabel.get('电费长调用')!;
    expect(long).toMatchObject({ durationMs: 3_600_000, estimatedCost: 0.096 });
    expect(long.estimatedEnergyKwh).toBeCloseTo(0.16, 12);

    // Priced, but no duration -> no energy/cost; still counted as priced.
    expect(byLabel.get('电费无耗时')).toMatchObject({
      hasPricing: true,
      durationMs: null,
      estimatedEnergyKwh: null,
      estimatedCost: 0,
    });

    // Token mode: existing formula 0.9M*2 + 0.2M*12 + 0.1M*0.2 + 0.05M*1 + 0.1M*3 = 4.57.
    expect(byLabel.get('按量调用')).toMatchObject({
      hasPricing: true,
      pricing: PRICING_A,
      durationMs: 42_300,
      estimatedEnergyKwh: null,
      estimatedCost: 4.57,
    });

    // The energy snapshot is persisted alongside duration_ms at record time.
    const stored = connection
      .prepare(
        'SELECT duration_ms, estimated_energy_kwh FROM llm_usage_records WHERE label = ?',
      )
      .get('电费调用') as {
      duration_ms: number | null;
      estimated_energy_kwh: number | null;
    };
    expect(stored.duration_ms).toBe(42_300);
    expect(stored.estimated_energy_kwh).toBeCloseTo(0.00188, 12);

    const summary = await usage.getSummary();
    expect(summary).toMatchObject({
      requestCount: 4,
      pricedRequestCount: 4,
      unpricedRequestCount: 0,
      // 0.001128 + 0.096 + 0 + 4.57
      estimatedCost: 4.667128,
      estimatedCostByCurrency: { CNY: 4.667128 },
    });
    expect(summary.breakdown).toHaveLength(1);
    expect(summary.breakdown[0]).toMatchObject({
      source: 'wenyan-grading',
      requestCount: 4,
      pricedRequestCount: 4,
      unpricedRequestCount: 0,
      estimatedCost: 4.667128,
      estimatedCostByCurrency: { CNY: 4.667128 },
    });
  });

  it('recomputes electricity estimates on price/power changes and treats broken stored config as unpriced', async () => {
    const { registry, connection } = createUsageContext();
    const usage = new LlmUsageService();
    const provider = saveProvider(registry, '本地电费供应商', ELECTRICITY_PRICING);
    await usage.recordUsage({
      source: 'wenyan-grading',
      label: '判分',
      model: 'local-model',
      providerId: provider.id,
      providerName: provider.name,
      profileId: 'profile-electricity',
      durationMs: 42_300,
      usage: TOKENS,
    });
    const getOne = async () => (await usage.getRecordPage()).records[0];

    let record = await getOne();
    expect(record).toMatchObject({ durationMs: 42_300, estimatedCost: 0.001128 });
    expect(record.estimatedEnergyKwh).toBeCloseTo(0.00188, 12);

    // Price change: energy stays, cost follows the new price (0.00188 * 1.5).
    updateProviderPricing(registry, provider, {
      ...ELECTRICITY_PRICING,
      electricityPerKwh: 1.5,
    });
    record = await getOne();
    expect(record.durationMs).toBe(42_300);
    expect(record.estimatedEnergyKwh).toBeCloseTo(0.00188, 12);
    expect(record.estimatedCost).toBe(0.00282);

    // Power change: energy recomputes (42.3s at 320W = 0.00376 kWh; × 1.5 = 0.00564).
    updateProviderPricing(registry, provider, {
      ...ELECTRICITY_PRICING,
      electricityPerKwh: 1.5,
      averagePowerW: 320,
    });
    record = await getOne();
    expect(record.estimatedEnergyKwh).toBeCloseTo(0.00376, 12);
    expect(record.estimatedCost).toBe(0.00564);

    // Switching to token billing: energy disappears and the token formula applies.
    updateProviderPricing(registry, provider, PRICING_A);
    record = await getOne();
    expect(record).toMatchObject({
      hasPricing: true,
      pricing: PRICING_A,
      durationMs: 42_300,
      estimatedEnergyKwh: null,
      // 0.9M*2 + 0.2M*12 + 0.1M*0.2 + 0.05M*1 + 0.1M*3 = 4.57
      estimatedCost: 4.57,
    });

    // Clearing pricing: unpriced, no energy/cost.
    updateProviderPricing(registry, provider, null);
    record = await getOne();
    expect(record).toMatchObject({
      hasPricing: false,
      pricing: null,
      estimatedEnergyKwh: null,
      estimatedCost: 0,
    });

    // Broken stored electricity config (hand-edited / legacy bad data) => unpriced.
    connection
      .prepare('UPDATE model_providers SET pricing_json = ? WHERE id = ?')
      .run(
        JSON.stringify({
          currency: 'CNY',
          mode: 'electricity',
          electricityPerKwh: 0,
          averagePowerW: 160,
        }),
        provider.id,
      );
    record = await getOne();
    expect(record).toMatchObject({
      hasPricing: false,
      pricing: null,
      estimatedEnergyKwh: null,
      estimatedCost: 0,
    });
    const summary = await usage.getSummary();
    expect(summary).toMatchObject({
      pricedRequestCount: 0,
      unpricedRequestCount: 1,
      estimatedCost: 0,
      estimatedCostByCurrency: {},
    });
    expect(summary.breakdown[0].unpricedRequestCount).toBe(1);
  });

  it('normalizes durationMs before persisting (negative/invalid -> null, fraction -> rounded)', async () => {
    const { registry } = createUsageContext();
    const usage = new LlmUsageService();
    const provider = saveProvider(registry, '本地电费供应商', ELECTRICITY_PRICING);
    const base = {
      source: 'wenyan-grading' as const,
      model: 'local-model',
      providerId: provider.id,
      providerName: provider.name,
      profileId: 'profile-electricity',
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 120,
      },
    };
    await usage.recordUsage({ ...base, label: '负耗时', durationMs: -5 });
    await usage.recordUsage({ ...base, label: '小数耗时', durationMs: 1234.6 });
    await usage.recordUsage({
      ...base,
      label: '非法耗时',
      durationMs: 'oops' as unknown as number,
    });
    await usage.recordUsage({ ...base, label: '零耗时', durationMs: 0 });

    const page = await usage.getRecordPage(1, 20);
    const byLabel = new Map(page.records.map((record) => [record.label, record]));
    expect(byLabel.get('负耗时')).toMatchObject({
      durationMs: null,
      estimatedEnergyKwh: null,
      estimatedCost: 0,
    });
    expect(byLabel.get('非法耗时')).toMatchObject({
      durationMs: null,
      estimatedEnergyKwh: null,
      estimatedCost: 0,
    });
    expect(byLabel.get('零耗时')).toMatchObject({
      durationMs: 0,
      estimatedEnergyKwh: null,
      estimatedCost: 0,
    });
    const rounded = byLabel.get('小数耗时')!;
    expect(rounded.durationMs).toBe(1235);
    expect(rounded.estimatedEnergyKwh).toBeCloseTo(
      (1235 / 3_600_000) * (160 / 1000),
      12,
    );
    expect(rounded.estimatedCost).toBeCloseTo(
      Math.round(((1235 / 3_600_000) * (160 / 1000) * 0.6) * 1e6) / 1e6,
      9,
    );
  });
});
