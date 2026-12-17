<script setup lang="ts">
import { computed, onMounted } from 'vue';
import {
  NButton,
  NCard,
  NEmpty,
  NPagination,
  NSpin,
  NTag,
} from 'naive-ui';
import type { LlmPricingSettings, LlmUsageRecord } from '@preload/contracts';
import { useLlmUsageStore } from '@/stores/llm-usage';
import { useModelsStore } from '@/stores/models';
import {
  formatElectricityPricing,
  formatProviderPricingSummary,
  formatUsageCostByCurrency,
  formatUsageDuration,
  formatUsageEnergy,
  formatUsageInteger,
  formatUsageMoney,
  formatUsageTime,
  isElectricityPricing,
} from '@/utils/llmUsage';
import { formatCallContext } from './modelDisplay';

const store = useLlmUsageStore();
const modelsStore = useModelsStore();

const summary = computed(() => store.summary);
const recordPage = computed(() => store.recordPage);
const recentRecords = computed(() => recordPage.value?.records ?? []);
const breakdown = computed(() => summary.value?.breakdown ?? []);
const providers = computed(() => modelsStore.providers);

/** 有供应商（或当前页记录）按电费计费时，费用估算摘要提示“含电费估算”。 */
const hasElectricityEstimate = computed(
  () =>
    providers.value.some((provider) => isElectricityPricing(provider.pricing)) ||
    recentRecords.value.some((record) => isElectricityPricing(record.pricing)),
);

const statCards = computed(() => {
  if (!summary.value) {
    return [];
  }
  const current = summary.value;
  const hasPriced = Object.keys(current.estimatedCostByCurrency).length > 0;
  return [
    {
      key: 'cost',
      label: '累计费用估算',
      value: hasPriced
        ? formatUsageCostByCurrency(current.estimatedCostByCurrency)
        : '无估算',
      hint: hasPriced
        ? `已设价格 ${current.pricedRequestCount} 次${
            hasElectricityEstimate.value ? '（含电费估算）' : ''
          }${
            current.unpricedRequestCount
              ? ` · 未设价格 ${current.unpricedRequestCount} 次（不计入估算）`
              : ''
          }`
        : `共 ${current.requestCount} 次请求；未设价格，仅统计 Token`,
    },
    {
      key: 'total',
      label: '累计总 Token',
      value: formatUsageInteger(current.totalTokens),
      hint: `输入 ${formatUsageInteger(current.inputTokens)} / 输出 ${formatUsageInteger(current.outputTokens)}`,
    },
    {
      key: 'input',
      label: '标准输入计费量',
      value: formatUsageInteger(current.billableInputTokens),
      hint: `缓存读取 ${formatUsageInteger(current.cacheReadTokens)} Token`,
    },
    {
      key: 'output',
      label: '输出计费量',
      value: formatUsageInteger(current.billableOutputTokens),
      hint: `思考 ${formatUsageInteger(current.reasoningTokens)} Token`,
    },
  ];
});

onMounted(async () => {
  await Promise.all([
    store.refresh(1, store.recordPage?.pageSize ?? 20),
    modelsStore.bootstrap().catch(() => undefined),
  ]);
});

async function refreshAll() {
  await Promise.all([
    store.refresh(recordPage.value?.page ?? 1, recordPage.value?.pageSize ?? 20),
    modelsStore.loadState().catch(() => undefined),
  ]);
}

async function handlePageChange(page: number) {
  await store.loadRecordPage(page, recordPage.value?.pageSize ?? 20);
}

function breakdownCost(item: {
  estimatedCostByCurrency: Record<string, number>;
}): string {
  return Object.keys(item.estimatedCostByCurrency).length
    ? formatUsageCostByCurrency(item.estimatedCostByCurrency)
    : '未设价格';
}

/**
 * 请求记录的学生 / 题号上下文（第七轮）：
 * `某学生(65.50分)1面 · 第 37（1） 题`；只有答卷 → 答卷；两者都没有 → `全局 / 未关联答卷`。
 */
function recordContext(record: {
  paperLabel?: string | null;
  questionLabel?: string | null;
}): string {
  return formatCallContext(
    record.paperLabel,
    record.questionLabel,
    '全局 / 未关联答卷',
  );
}

/** Round 8: electricity-billed record (local model, duration × power × price). */
function isElectricityRecord(record: LlmUsageRecord): boolean {
  return isElectricityPricing(record.pricing);
}

/**
 * 电费记录耗时 / 耗电 / 电价行：
 * `42.3s · 0.0019 kWh · 0.60 元/度 × 160W`；缺少耗时时仍显示电价。
 */
function recordEnergyText(record: LlmUsageRecord): string {
  if (!isElectricityRecord(record) || !record.pricing) {
    return '';
  }
  const parts = [formatUsageDuration(record.durationMs)];
  if (record.estimatedEnergyKwh != null) {
    parts.push(formatUsageEnergy(record.estimatedEnergyKwh));
  }
  parts.push(formatElectricityPricing(record.pricing));
  return parts.join(' · ');
}

/** 费用文案：未设价格 → 未设价格；电费缺耗时 → 未估算；其余按币种格式化。 */
function recordCostText(record: LlmUsageRecord): string {
  if (!record.hasPricing || !record.pricing) {
    return '未设价格';
  }
  if (isElectricityRecord(record) && record.estimatedEnergyKwh == null) {
    return '未估算';
  }
  return formatUsageMoney(record.estimatedCost, record.pricing.currency);
}

function recordCostUnestimated(record: LlmUsageRecord): boolean {
  return (
    !record.hasPricing ||
    (isElectricityRecord(record) && record.estimatedEnergyKwh == null)
  );
}

function hasTokenDuration(record: LlmUsageRecord): boolean {
  return (
    !isElectricityRecord(record) &&
    record.durationMs != null &&
    record.durationMs > 0
  );
}

function providerPricingTag(pricing: LlmPricingSettings): string {
  return isElectricityPricing(pricing)
    ? `电费估算 · ${pricing.currency}`
    : `已设价格 · ${pricing.currency}`;
}
</script>

<template>
  <div class="usage-panel">
    <section class="usage-panel-head">
      <div>
        <div class="usage-panel-title">用量与费用</div>
        <p class="usage-panel-copy">
          判分、细则讨论、参考答案、机读与视觉识别调用统一记录在这里；费用按供应商价格估算，本地模型可按电费估算，未设价格只统计 Token。
        </p>
      </div>
      <n-button
        tertiary
        :loading="store.refreshing"
        @click="refreshAll"
      >
        刷新
      </n-button>
    </section>

    <section v-if="summary" class="llm-usage-stat-grid">
      <article
        v-for="item in statCards"
        :key="item.key"
        class="llm-usage-stat-card surface-card"
      >
        <div class="llm-usage-stat-label">{{ item.label }}</div>
        <div class="llm-usage-stat-value">{{ item.value }}</div>
        <div class="llm-usage-stat-hint">{{ item.hint }}</div>
      </article>
    </section>

    <section class="llm-usage-layout">
      <n-card class="surface-card" title="按来源统计">
        <div v-if="breakdown.length" class="llm-usage-breakdown">
          <div
            v-for="item in breakdown"
            :key="item.source"
            class="llm-usage-breakdown-row"
          >
            <div class="usage-breakdown-main">
              <div class="llm-usage-breakdown-title">{{ item.label }}</div>
              <div class="llm-usage-breakdown-copy">
                {{ item.requestCount }} 次请求 · 总 Token
                {{ formatUsageInteger(item.totalTokens) }}
              </div>
              <div
                v-if="item.unpricedRequestCount"
                class="usage-unpriced-note"
              >
                {{ item.unpricedRequestCount }} 次请求未设价格，未计入费用估算
              </div>
            </div>
            <div
              class="llm-usage-breakdown-meta"
              :class="{
                'usage-cost--unpriced': !Object.keys(item.estimatedCostByCurrency)
                  .length,
              }"
            >
              {{ breakdownCost(item) }}
            </div>
          </div>
        </div>
        <n-empty
          v-else
          description="暂无模型请求；完成一次批阅或模型调用后自动出现。"
        />
      </n-card>

      <n-card class="surface-card" title="供应商与价格说明">
        <div v-if="providers.length" class="usage-pricing-list">
          <div
            v-for="provider in providers"
            :key="provider.id"
            class="usage-pricing-row"
          >
            <div class="usage-pricing-head">
              <span class="usage-pricing-name">{{ provider.name }}</span>
              <n-tag
                size="small"
                :bordered="false"
                round
                :type="provider.pricing ? 'success' : 'default'"
              >
                {{
                  provider.pricing
                    ? providerPricingTag(provider.pricing)
                    : '未设价格'
                }}
              </n-tag>
            </div>
            <div class="usage-pricing-copy">
              {{
                provider.pricing
                  ? formatProviderPricingSummary(provider.pricing)
                  : '只统计 Token；在「模型与预设」编辑供应商可开启 Token 或电费估算。'
              }}
            </div>
          </div>
        </div>
        <n-empty
          v-else
          description="还没有供应商；到「模型与预设」添加。"
        />
        <div class="usage-pricing-foot">
          改价或功耗会重算历史估算；未关联供应商的旧记录不估算。
        </div>
      </n-card>
    </section>

    <n-card class="surface-card" title="请求明细">
      <n-spin :show="store.recordsLoading">
        <div v-if="recentRecords.length" class="llm-usage-record-list">
          <article
            v-for="record in recentRecords"
            :key="record.id"
            class="llm-usage-record"
          >
            <div class="llm-usage-record-head">
              <div class="usage-record-main">
                <div class="llm-usage-record-title">{{ record.label }}</div>
                <div class="llm-usage-record-subtitle">
                  {{ record.sourceLabel }} · {{ record.model }}
                  <template v-if="record.providerName">
                    · {{ record.providerName }}
                  </template>
                  · {{ formatUsageTime(record.createdAt) }}
                </div>
                <div
                  class="usage-record-context"
                  :class="{
                    'usage-record-context--global':
                      !record.paperLabel && !record.questionLabel,
                  }"
                  :title="`调用上下文：${recordContext(record)}`"
                >
                  <svg
                    class="usage-record-context-icon"
                    viewBox="0 0 24 24"
                    width="12"
                    height="12"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.9"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                  >
                    <circle cx="12" cy="8" r="3.4" />
                    <path d="M5 19.6c.8-3.4 3.5-5.3 7-5.3s6.2 1.9 7 5.3" />
                  </svg>
                  <span>{{ recordContext(record) }}</span>
                </div>
                <!-- 第八轮：电费计费记录显示 耗时 · 耗电 · 电价；Token 记录仅附耗时小字。 -->
                <div
                  v-if="isElectricityRecord(record)"
                  class="usage-record-energy"
                >
                  <span>{{ recordEnergyText(record) }}</span>
                </div>
                <div
                  v-else-if="hasTokenDuration(record)"
                  class="usage-record-duration"
                >
                  耗时 {{ formatUsageDuration(record.durationMs) }}
                </div>
              </div>
              <div
                class="llm-usage-record-cost"
                :class="{ 'usage-cost--unpriced': recordCostUnestimated(record) }"
              >
                {{ recordCostText(record) }}
              </div>
            </div>

            <div v-if="!record.hasPricing" class="usage-unpriced-note">
              {{
                record.providerId
                  ? '所属供应商未设价格，本次未估算费用'
                  : '旧记录未关联供应商，未估算费用'
              }}
            </div>
            <div
              v-else-if="isElectricityRecord(record) && record.estimatedEnergyKwh == null"
              class="usage-unpriced-note"
            >
              缺少调用耗时，未估算电费
            </div>

            <div class="llm-usage-record-grid">
              <div class="llm-usage-record-item">
                <div class="llm-usage-record-label">输入</div>
                <div class="llm-usage-record-value">
                  {{ formatUsageInteger(record.inputTokens) }}
                </div>
              </div>
              <div class="llm-usage-record-item">
                <div class="llm-usage-record-label">输出</div>
                <div class="llm-usage-record-value">
                  {{ formatUsageInteger(record.outputTokens) }}
                </div>
              </div>
              <div class="llm-usage-record-item">
                <div class="llm-usage-record-label">思考</div>
                <div class="llm-usage-record-value">
                  {{ formatUsageInteger(record.reasoningTokens) }}
                </div>
              </div>
              <div class="llm-usage-record-item">
                <div class="llm-usage-record-label">缓存读取</div>
                <div class="llm-usage-record-value">
                  {{ formatUsageInteger(record.cacheReadTokens) }}
                </div>
              </div>
              <div class="llm-usage-record-item">
                <div class="llm-usage-record-label">缓存写入</div>
                <div class="llm-usage-record-value">
                  {{ formatUsageInteger(record.cacheWriteTokens) }}
                </div>
              </div>
              <div class="llm-usage-record-item">
                <div class="llm-usage-record-label">总 Token</div>
                <div class="llm-usage-record-value">
                  {{ formatUsageInteger(record.totalTokens) }}
                </div>
              </div>
            </div>
          </article>
          <div class="llm-usage-pagination">
            <n-pagination
              :page="recordPage?.page || 1"
              :page-size="recordPage?.pageSize || 20"
              :item-count="recordPage?.total || 0"
              @update:page="handlePageChange"
            />
          </div>
        </div>
        <n-empty
          v-else
          description="暂无请求明细；完成一次批阅或模型调用后自动记录。"
        />
      </n-spin>
    </n-card>
  </div>
</template>

<style scoped>
.usage-panel {
  display: grid;
  gap: 16px;
  min-width: 0;
}

.usage-panel-head {
  display: flex;
  gap: 16px;
  align-items: flex-start;
  justify-content: space-between;
}

.usage-panel-title {
  color: #1f2937;
  font-size: 16px;
  font-weight: 700;
}

.usage-panel-copy {
  max-width: 760px;
  margin: 6px 0 0;
  color: #6b7280;
  font-size: 13px;
  line-height: 1.6;
}

.usage-breakdown-main,
.usage-record-main {
  min-width: 0;
}

/* 第七轮：每条请求记录的学生 / 题号上下文（标题下方醒目展示）。 */
.usage-record-context {
  display: inline-flex;
  gap: 5px;
  align-items: center;
  max-width: 100%;
  margin-top: 7px;
  padding: 3px 10px 3px 8px;
  color: var(--accent-ink, #0f5661);
  font-size: 12px;
  font-weight: 650;
  line-height: 1.5;
  background: rgba(var(--accent-bright-rgb, 15, 139, 141), 0.08);
  border: 1px solid rgba(var(--accent-bright-rgb, 15, 139, 141), 0.16);
  border-radius: 999px;
}

.usage-record-context-icon {
  flex: none;
  opacity: 0.85;
}

.usage-record-context > span {
  min-width: 0;
  overflow-wrap: anywhere;
}

.usage-record-context--global {
  color: #64748b;
  font-weight: 550;
  background: rgba(148, 163, 184, 0.1);
  border-color: rgba(148, 163, 184, 0.2);
}

/* 第八轮：电费记录的耗时 / 耗电 / 电价行（如 42.3s · 0.0019 kWh · 0.60 元/度 × 160W）。 */
.usage-record-energy {
  display: flex;
  width: fit-content;
  max-width: 100%;
  margin-top: 7px;
  padding: 3px 10px;
  color: #0f5661;
  font-size: 12px;
  font-weight: 650;
  line-height: 1.5;
  overflow-wrap: anywhere;
  background: rgba(236, 253, 245, 0.92);
  border: 1px solid rgba(16, 185, 129, 0.24);
  border-radius: 8px;
}

.usage-record-duration {
  margin-top: 6px;
  color: #6b7280;
  font-size: 12px;
  line-height: 1.5;
}

.usage-unpriced-note {
  margin-top: 6px;
  color: #a15c00;
  font-size: 12px;
  line-height: 1.5;
}

.usage-cost--unpriced {
  color: #6b7280 !important;
  font-size: 14px !important;
  font-weight: 600 !important;
}

.usage-pricing-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.usage-pricing-row {
  padding: 12px 14px;
  background: rgba(248, 250, 252, 0.9);
  border: 1px solid #e5e7eb;
  border-radius: 14px;
}

.usage-pricing-head {
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: space-between;
}

.usage-pricing-name {
  overflow: hidden;
  color: #1f2937;
  font-size: 14px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.usage-pricing-copy {
  margin-top: 6px;
  color: #4b5563;
  font-size: 12px;
  line-height: 1.55;
}

.usage-pricing-foot {
  margin-top: 12px;
  padding-top: 10px;
  color: #6b7280;
  font-size: 12px;
  line-height: 1.55;
  border-top: 1px solid #f1f5f9;
}

@media (max-width: 720px) {
  .usage-panel-head {
    flex-direction: column;
  }
}
</style>
