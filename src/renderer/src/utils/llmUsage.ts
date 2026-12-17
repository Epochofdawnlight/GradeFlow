import type { LlmPricingSettings } from '@preload/contracts';

export const USAGE_CURRENCY_SYMBOLS: Record<string, string> = {
  CNY: '¥',
  USD: '$',
};

export function formatUsageInteger(value: number): string {
  const safe = Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  return new Intl.NumberFormat('zh-CN').format(safe);
}

export function formatUsageRate(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return '0';
  }
  return String(Number(value.toFixed(4)));
}

export function formatUsageMoney(
  value: number,
  currency?: string | null,
): string {
  const amount = Number.isFinite(value) ? Math.max(0, value) : 0;
  const digits = amount < 1 ? 4 : 2;
  const formatted = new Intl.NumberFormat('zh-CN', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(amount);
  if (!currency) {
    return formatted;
  }
  const symbol = USAGE_CURRENCY_SYMBOLS[currency] ?? `${currency} `;
  return `${symbol}${formatted}`;
}

/**
 * Formats a per-currency estimate map (e.g. `{ CNY: 1.2, USD: 0.3 }`). Empty
 * means no priced requests: show "无估算" instead of a misleading 0.
 */
export function formatUsageCostByCurrency(
  map: Record<string, number> | null | undefined,
  fallback = '无估算',
): string {
  const entries = Object.entries(map ?? {}).filter(([, value]) =>
    Number.isFinite(value),
  );
  if (!entries.length) {
    return fallback;
  }
  return entries
    .map(([currency, value]) => formatUsageMoney(value, currency))
    .join(' + ');
}

export function formatUsageTime(value: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }
  return parsed.toLocaleString('zh-CN', { hour12: false });
}

/** Round 8: is this provider billed by electricity (local model) instead of tokens? */
export function isElectricityPricing(
  pricing: LlmPricingSettings | null | undefined,
): boolean {
  return pricing?.mode === 'electricity';
}

/** Call duration: `42.3s`; missing → `—`. */
export function formatUsageDuration(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) {
    return '—';
  }
  return `${(Math.max(0, value) / 1000).toFixed(1)}s`;
}

/** Energy: `0.0019 kWh` (4 decimals for sub-kWh values); missing → `—`. */
export function formatUsageEnergy(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) {
    return '—';
  }
  const safe = Math.max(0, value);
  const digits = safe >= 1 ? 3 : safe >= 0.001 ? 4 : 6;
  return `${safe.toFixed(digits)} kWh`;
}

function electricityUnit(currency: string): string {
  if (currency === 'CNY') {
    return '元/度';
  }
  if (currency === 'USD') {
    return '美元/度';
  }
  return `${currency}/度`;
}

/**
 * Electricity price text: `0.60 元/度 × 160W`. Currency follows the provider's
 * pricing currency; the unit label always says 元/度 for CNY (the common case).
 */
export function formatElectricityPricing(
  pricing: LlmPricingSettings | null | undefined,
): string {
  if (!pricing || pricing.mode !== 'electricity') {
    return '未设电费价格';
  }
  const price = Number(pricing.electricityPerKwh);
  const power = Number(pricing.averagePowerW);
  const safePrice = Number.isFinite(price) && price > 0 ? price : 0;
  const safePower = Number.isFinite(power) && power > 0 ? power : 0;
  return `${safePrice.toFixed(2)} ${electricityUnit(pricing.currency)} × ${formatUsageRate(safePower)}W`;
}

export function formatProviderPricingSummary(
  pricing: LlmPricingSettings | null | undefined,
): string {
  if (!pricing) {
    return '未设价格 · 不估算费用';
  }
  if (pricing.mode === 'electricity') {
    return `电费估算：${formatElectricityPricing(pricing)}`;
  }
  return [
    `输入 ${formatUsageRate(pricing.inputPerMillion)}`,
    `输出 ${formatUsageRate(pricing.outputPerMillion)}`,
    `缓存读 ${formatUsageRate(pricing.cacheReadPerMillion)}`,
    `缓存写 ${formatUsageRate(pricing.cacheWritePerMillion)}`,
    `思考 ${formatUsageRate(pricing.reasoningPerMillion)}`,
    `（${pricing.currency} / 每百万 Token）`,
  ].join(' / ');
}
