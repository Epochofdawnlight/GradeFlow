import { beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '@main/database/schema';
import { ensureModelSchema } from '@main/database/modelSchema';
import { ensureLlmUsageSchema } from '@main/database/usageSchema';

const { state } = vi.hoisted(() => ({
  state: { db: null as any },
}));

vi.mock('@main/database/client', () => ({
  getDatabase: () => state.db,
}));

import { LlmUsageService } from '@main/services/llmUsageService';
import {
  ModelRegistry,
  getPricingMode,
  parseProviderPricing,
} from '@main/llm/registry';
import { ModelGatewayError } from '@main/llm/errors';
import { SecretStore } from '@main/llm/secrets';
import {
  FakeSafeStorage,
  LEGACY_SETTINGS_DDL,
  createModelTestContext,
  insertLegacySettings,
} from './model-test-helpers';

const LEGACY_USAGE_DDL = `
CREATE TABLE llm_usage_records (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  label TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  reasoning_tokens INTEGER NOT NULL,
  total_tokens INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
`;

function columnNames(
  connection: Database.Database,
  table: string,
): string[] {
  return (
    connection.prepare(`PRAGMA table_info(${table})`).all() as Array<{
      name: string;
    }>
  ).map((column) => column.name);
}

function createRegistry(context: ReturnType<typeof createModelTestContext>) {
  let sequence = 0;
  return new ModelRegistry(context.db, new SecretStore(new FakeSafeStorage()), {
    idFactory: () => `id-${++sequence}`,
    now: () => '2026-12-16T12:00:00.000Z',
  });
}

const PRICING = {
  currency: 'CNY',
  inputPerMillion: 3,
  outputPerMillion: 9,
  cacheReadPerMillion: 0.3,
  cacheWritePerMillion: 0.1,
  reasoningPerMillion: 0.5,
};

// Round 8: local-model electricity billing (0.60 元/度 × 160W by default).
const ELECTRICITY_PRICING = {
  currency: 'CNY',
  mode: 'electricity' as const,
  electricityPerKwh: 0.6,
  averagePowerW: 160,
};

const NORMALIZED_ELECTRICITY_PRICING = {
  currency: 'CNY',
  mode: 'electricity' as const,
  inputPerMillion: 0,
  outputPerMillion: 0,
  cacheReadPerMillion: 0,
  cacheWritePerMillion: 0,
  reasoningPerMillion: 0,
  electricityPerKwh: 0.6,
  averagePowerW: 160,
};

describe('LLM pricing storage and migrations', () => {
  beforeEach(() => {
    state.db = null;
  });

  it('adds nullable pricing_json to legacy model_providers and reads old rows as unpriced', () => {
    const context = createModelTestContext();
    // Simulate a database created before per-provider pricing existed.
    context.connection.exec('ALTER TABLE model_providers DROP COLUMN pricing_json');
    context.connection
      .prepare(
        `INSERT INTO model_providers
          (id, name, protocol, base_url, auth_type, api_key_ciphertext, api_key_storage, available_models_json, models_fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'legacy-provider',
        '旧供应商',
        'openai-compatible',
        'http://127.0.0.1:8080/v1',
        'bearer',
        '',
        'none',
        '[]',
        null,
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
      );
    expect(columnNames(context.connection, 'model_providers')).not.toContain(
      'pricing_json',
    );

    // Production runs ensureModelSchema from ensureSchema; tests call it directly.
    ensureModelSchema(context.connection);

    expect(columnNames(context.connection, 'model_providers')).toContain(
      'pricing_json',
    );
    const registry = createRegistry(context);
    const state = registry.getState();
    expect(state.providers).toHaveLength(1);
    expect(state.providers[0]).toMatchObject({
      id: 'legacy-provider',
      name: '旧供应商',
      pricing: null,
    });
  });

  it('saves optional pricing as plain provider configuration and can clear it', () => {
    const context = createModelTestContext();
    const registry = createRegistry(context);

    let state = registry.saveProvider({
      name: '计费供应商',
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:8080/v1',
      authType: 'bearer',
      apiKey: 'sk-pricing-secret',
      pricing: PRICING,
    });
    const provider = state.providers[0];
    expect(provider.pricing).toEqual(PRICING);
    // Pricing is ordinary config: it is returned to the renderer, while the API
    // key still never leaves the main process.
    expect(JSON.stringify(state)).toContain('"inputPerMillion":3');
    expect(JSON.stringify(state)).not.toContain('sk-pricing-secret');

    const row = context.connection
      .prepare(
        'SELECT pricing_json, api_key_ciphertext FROM model_providers WHERE id = ?',
      )
      .get(provider.id) as {
      pricing_json: string | null;
      api_key_ciphertext: string;
    };
    expect(JSON.parse(row.pricing_json!)).toEqual(PRICING);
    expect(row.api_key_ciphertext).not.toContain('sk-pricing-secret');

    // `null` disables estimation and clears the stored price table.
    state = registry.saveProvider({
      id: provider.id,
      name: '计费供应商',
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:8080/v1',
      authType: 'bearer',
      pricing: null,
    });
    expect(state.providers[0].pricing).toBeNull();
    const cleared = context.connection
      .prepare('SELECT pricing_json FROM model_providers WHERE id = ?')
      .get(provider.id) as { pricing_json: string | null };
    expect(cleared.pricing_json).toBeNull();

    // Omitting pricing on an update also means "do not estimate".
    state = registry.saveProvider({
      id: provider.id,
      name: '计费供应商',
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:8080/v1',
      authType: 'bearer',
      pricing: PRICING,
    });
    expect(state.providers[0].pricing).toEqual(PRICING);
    state = registry.saveProvider({
      id: provider.id,
      name: '计费供应商',
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:8080/v1',
      authType: 'bearer',
    });
    expect(state.providers[0].pricing).toBeNull();
  });

  it('rejects invalid pricing configuration without touching the secret path', () => {
    const context = createModelTestContext();
    const registry = createRegistry(context);
    const base = {
      name: '非法价格',
      protocol: 'openai-compatible' as const,
      baseUrl: 'http://127.0.0.1:8080/v1',
      authType: 'bearer' as const,
    };

    for (const pricing of [
      { ...PRICING, currency: 'EUR' },
      { ...PRICING, inputPerMillion: -1 },
      { ...PRICING, outputPerMillion: 1_000_001 },
      { ...PRICING, cacheReadPerMillion: Number.NaN },
      { ...PRICING, reasoningPerMillion: 'free' },
    ]) {
      try {
        registry.saveProvider({ ...base, pricing: pricing as any });
        throw new Error(`should reject ${JSON.stringify(pricing)}`);
      } catch (error) {
        expect(error).toBeInstanceOf(ModelGatewayError);
        expect((error as ModelGatewayError).code).toBe('VALIDATION_FAILED');
      }
    }
    expect(registry.getState().providers).toHaveLength(0);
  });

  it('normalizes electricity pricing and accepts zero token rates', () => {
    const context = createModelTestContext();
    const registry = createRegistry(context);
    const base = {
      protocol: 'openai-compatible' as const,
      baseUrl: 'http://127.0.0.1:8080/v1',
      authType: 'none' as const,
    };

    // Electricity mode: token rates are optional and normalized to 0.
    let state = registry.saveProvider({
      ...base,
      name: '电费供应商',
      pricing: ELECTRICITY_PRICING as any,
    });
    const electricityProvider = state.providers.find((p) => p.name === '电费供应商');
    expect(electricityProvider?.pricing).toEqual(NORMALIZED_ELECTRICITY_PRICING);
    // Persisted JSON is plain configuration with the same normalized shape.
    const row = context.connection
      .prepare('SELECT pricing_json FROM model_providers WHERE id = ?')
      .get(electricityProvider!.id) as { pricing_json: string | null };
    expect(JSON.parse(row.pricing_json!)).toEqual(NORMALIZED_ELECTRICITY_PRICING);

    // Electricity mode tolerates explicitly supplied zero token rates too.
    state = registry.saveProvider({
      ...base,
      name: '电费带零单价',
      pricing: {
        ...ELECTRICITY_PRICING,
        inputPerMillion: 0,
        outputPerMillion: 0,
        cacheReadPerMillion: 0,
        cacheWritePerMillion: 0,
        reasoningPerMillion: 0,
      } as any,
    });
    expect(
      state.providers.find((p) => p.name === '电费带零单价')?.pricing,
    ).toEqual(NORMALIZED_ELECTRICITY_PRICING);

    // Token mode: all-zero rates are valid (e.g. free local token models);
    // explicit mode:'token' normalizes to the legacy shape without `mode`.
    state = registry.saveProvider({
      ...base,
      name: '零价 Token',
      pricing: {
        currency: 'CNY',
        inputPerMillion: 0,
        outputPerMillion: 0,
        cacheReadPerMillion: 0,
        cacheWritePerMillion: 0,
        reasoningPerMillion: 0,
      },
    });
    expect(state.providers.find((p) => p.name === '零价 Token')?.pricing).toEqual({
      currency: 'CNY',
      inputPerMillion: 0,
      outputPerMillion: 0,
      cacheReadPerMillion: 0,
      cacheWritePerMillion: 0,
      reasoningPerMillion: 0,
    });
    state = registry.saveProvider({
      ...base,
      name: '显式 Token',
      pricing: { ...PRICING, mode: 'token' } as any,
    });
    // An explicit token mode is preserved (self-describing); rows saved without
    // `mode` keep the legacy shape.
    expect(state.providers.find((p) => p.name === '显式 Token')?.pricing).toEqual({
      ...PRICING,
      mode: 'token',
    });
  });

  it('rejects invalid electricity pricing, unknown modes and incomplete token pricing', () => {
    const context = createModelTestContext();
    const registry = createRegistry(context);
    const base = {
      name: '非法电费',
      protocol: 'openai-compatible' as const,
      baseUrl: 'http://127.0.0.1:8080/v1',
      authType: 'none' as const,
    };

    for (const pricing of [
      { ...ELECTRICITY_PRICING, mode: 'battery' },
      { ...ELECTRICITY_PRICING, electricityPerKwh: 0 },
      { ...ELECTRICITY_PRICING, electricityPerKwh: -0.6 },
      { ...ELECTRICITY_PRICING, electricityPerKwh: 1001 },
      { ...ELECTRICITY_PRICING, electricityPerKwh: 'free' },
      { ...ELECTRICITY_PRICING, averagePowerW: 0 },
      { ...ELECTRICITY_PRICING, averagePowerW: -160 },
      { ...ELECTRICITY_PRICING, averagePowerW: 100_001 },
      { ...ELECTRICITY_PRICING, averagePowerW: Number.NaN },
      { ...ELECTRICITY_PRICING, inputPerMillion: -1 },
      { ...ELECTRICITY_PRICING, outputPerMillion: 1_000_001 },
    ]) {
      try {
        registry.saveProvider({ ...base, pricing: pricing as any });
        throw new Error(`should reject ${JSON.stringify(pricing)}`);
      } catch (error) {
        expect(error).toBeInstanceOf(ModelGatewayError);
        expect((error as ModelGatewayError).code).toBe('VALIDATION_FAILED');
      }
    }
    // Token mode still requires every token rate (legacy behavior).
    for (const pricing of [
      { currency: 'CNY' },
      { currency: 'CNY', inputPerMillion: 2, outputPerMillion: 12 },
    ]) {
      try {
        registry.saveProvider({ ...base, pricing: pricing as any });
        throw new Error(`should reject token pricing ${JSON.stringify(pricing)}`);
      } catch (error) {
        expect(error).toBeInstanceOf(ModelGatewayError);
        expect((error as ModelGatewayError).code).toBe('VALIDATION_FAILED');
      }
    }
    expect(registry.getState().providers).toHaveLength(0);
  });

  it('parses stored pricing tolerantly and treats broken electricity configs as unpriced', () => {
    expect(parseProviderPricing(null)).toBeNull();
    expect(parseProviderPricing('not json')).toBeNull();
    expect(
      parseProviderPricing(
        JSON.stringify({ currency: 'CNY', mode: 'electricity', electricityPerKwh: 0, averagePowerW: 160 }),
      ),
    ).toBeNull();
    expect(
      parseProviderPricing(
        JSON.stringify({ currency: 'CNY', mode: 'electricity', electricityPerKwh: 0.6 }),
      ),
    ).toBeNull();
    expect(
      parseProviderPricing(
        JSON.stringify({ currency: 'CNY', mode: 'electricity', electricityPerKwh: 0.6, averagePowerW: 100_001 }),
      ),
    ).toBeNull();
    expect(parseProviderPricing(JSON.stringify({ currency: 'CNY', mode: 'battery' }))).toBeNull();

    expect(
      parseProviderPricing(JSON.stringify(ELECTRICITY_PRICING)),
    ).toEqual(NORMALIZED_ELECTRICITY_PRICING);
    expect(
      parseProviderPricing(
        JSON.stringify({ currency: 'USD', mode: 'token', inputPerMillion: 2, outputPerMillion: 12, cacheReadPerMillion: 0, cacheWritePerMillion: 0, reasoningPerMillion: 0 }),
      ),
    ).toEqual({
      currency: 'USD',
      mode: 'token',
      inputPerMillion: 2,
      outputPerMillion: 12,
      cacheReadPerMillion: 0,
      cacheWritePerMillion: 0,
      reasoningPerMillion: 0,
    });
    // Legacy rows without `mode` read as token billing.
    expect(
      parseProviderPricing(
        JSON.stringify({ currency: 'CNY', inputPerMillion: 3, outputPerMillion: 9, cacheReadPerMillion: 0.3, cacheWritePerMillion: 0.1, reasoningPerMillion: 0.5 }),
      ),
    ).toEqual(PRICING);
    expect(getPricingMode(ELECTRICITY_PRICING as any)).toBe('electricity');
    expect(getPricingMode(PRICING)).toBe('token');
    expect(getPricingMode(null)).toBe('token');
  });

  it('does not read legacy settings pricing columns when migrating the old provider', () => {
    const context = createModelTestContext();
    insertLegacySettings(context.connection, {});
    // Old global pricing lived in settings; it stays as historical data only.
    context.connection
      .prepare(
        'UPDATE settings SET pricing_input_per_million = 3, pricing_output_per_million = 9 WHERE id = 1',
      )
      .run();
    const registry = createRegistry(context);

    const migration = registry.migrateLegacySettings();
    expect(migration.migrated).toBe(true);
    const state = registry.getState();
    expect(state.providers).toHaveLength(1);
    expect(state.providers[0].name).toBe('旧设置迁移');
    expect(state.providers[0].pricing).toBeNull();

    const legacyRow = context.connection
      .prepare(
        'SELECT pricing_input_per_million, model_migrated_at FROM settings WHERE id = 1',
      )
      .get() as {
      pricing_input_per_million: number;
      model_migrated_at: string | null;
    };
    expect(legacyRow.pricing_input_per_million).toBe(3);
    expect(legacyRow.model_migrated_at).toBeTruthy();
  });

  it('migrates legacy llm_usage_records and leaves old rows unpriced', async () => {
    const connection = new Database(':memory:');
    connection.pragma('foreign_keys = ON');
    connection.exec(LEGACY_SETTINGS_DDL);
    connection.exec(LEGACY_USAGE_DDL);
    ensureModelSchema(connection);
    connection
      .prepare(
        `INSERT INTO llm_usage_records
          (id, source, label, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'legacy-usage',
        'grading-paper',
        '答卷批阅',
        'legacy-model',
        1000,
        200,
        0,
        0,
        0,
        1200,
        '2026-01-01T00:00:00.000Z',
      );
    expect(columnNames(connection, 'llm_usage_records')).not.toContain(
      'provider_id',
    );

    ensureLlmUsageSchema(connection);

    expect(columnNames(connection, 'llm_usage_records')).toEqual(
      expect.arrayContaining([
        'provider_id',
        'provider_name',
        'profile_id',
        'duration_ms',
        'estimated_energy_kwh',
      ]),
    );
    state.db = drizzle(connection, { schema });
    const usage = new LlmUsageService();

    const page = await usage.getRecordPage();
    expect(page.total).toBe(1);
    expect(page.records[0]).toMatchObject({
      source: 'grading-paper',
      sourceLabel: '答卷批阅',
      providerId: null,
      providerName: null,
      profileId: null,
      hasPricing: false,
      pricing: null,
      estimatedCost: 0,
      // Legacy rows have no measured duration, so no energy estimate either.
      durationMs: null,
      estimatedEnergyKwh: null,
      inputTokens: 1000,
      outputTokens: 200,
      totalTokens: 1200,
    });

    const summary = await usage.getSummary();
    expect(summary).toMatchObject({
      requestCount: 1,
      pricedRequestCount: 0,
      unpricedRequestCount: 1,
      estimatedCost: 0,
      estimatedCostByCurrency: {},
    });
    expect(summary.breakdown).toHaveLength(1);
    expect(summary.breakdown[0]).toMatchObject({
      source: 'grading-paper',
      requestCount: 1,
      unpricedRequestCount: 1,
      estimatedCostByCurrency: {},
    });
  });
});
