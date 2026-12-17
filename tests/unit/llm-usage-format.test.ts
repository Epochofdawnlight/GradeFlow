import { describe, expect, it } from 'vitest';
import type { LlmPricingSettings } from '@preload/contracts';
import {
  formatElectricityPricing,
  formatProviderPricingSummary,
  formatUsageDuration,
  formatUsageEnergy,
  isElectricityPricing,
} from '@/utils/llmUsage';

const TOKEN_PRICING: LlmPricingSettings = {
  currency: 'CNY',
  inputPerMillion: 2,
  outputPerMillion: 12,
  cacheReadPerMillion: 0.2,
  cacheWritePerMillion: 0,
  reasoningPerMillion: 0,
};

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

describe('usage / pricing formatting (round 8)', () => {
  it('keeps the token pricing summary unchanged', () => {
    expect(formatProviderPricingSummary(TOKEN_PRICING)).toBe(
      '输入 2 / 输出 12 / 缓存读 0.2 / 缓存写 0 / 思考 0 / （CNY / 每百万 Token）',
    );
    expect(formatProviderPricingSummary(null)).toBe('未设价格 · 不估算费用');
    expect(isElectricityPricing(TOKEN_PRICING)).toBe(false);
    expect(isElectricityPricing(null)).toBe(false);
  });

  it('formats electricity pricing as `0.60 元/度 × 160W` and follows currency', () => {
    expect(formatProviderPricingSummary(ELECTRICITY_PRICING)).toBe(
      '电费估算：0.60 元/度 × 160W',
    );
    expect(formatElectricityPricing(ELECTRICITY_PRICING)).toBe(
      '0.60 元/度 × 160W',
    );
    expect(
      formatElectricityPricing({
        ...ELECTRICITY_PRICING,
        currency: 'USD',
        electricityPerKwh: 0.15,
        averagePowerW: 250,
      }),
    ).toBe('0.15 美元/度 × 250W');
    expect(
      formatElectricityPricing({
        ...ELECTRICITY_PRICING,
        averagePowerW: 160.5,
      }),
    ).toBe('0.60 元/度 × 160.5W');
    expect(isElectricityPricing(ELECTRICITY_PRICING)).toBe(true);
  });

  it('formats duration and energy for the usage record energy line', () => {
    // Example line: `42.3s · 0.0019 kWh · 0.60 元/度 × 160W` (0.00188 kWh rounded up).
    expect(formatUsageDuration(42_300)).toBe('42.3s');
    expect(formatUsageDuration(0)).toBe('0.0s');
    expect(formatUsageDuration(null)).toBe('—');
    expect(formatUsageDuration(undefined)).toBe('—');
    expect(formatUsageEnergy(0.00188)).toBe('0.0019 kWh');
    expect(formatUsageEnergy(0.16)).toBe('0.1600 kWh');
    expect(formatUsageEnergy(1.2346)).toBe('1.235 kWh');
    expect(formatUsageEnergy(0.00005)).toBe('0.000050 kWh');
    expect(formatUsageEnergy(null)).toBe('—');
  });
});
