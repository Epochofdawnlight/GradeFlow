<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  NAlert,
  NButton,
  NInput,
  NInputNumber,
  NSelect,
  NSwitch,
  useMessage,
} from 'naive-ui';
import type {
  WenyanOmrConfigInput,
  WenyanOmrRuleMode,
  WenyanOmrRuleOverride,
} from '@preload/contracts';

const props = defineProps<{
  config: WenyanOmrConfigInput;
  disabled?: boolean;
  hasRegion?: boolean;
}>();

const message = useMessage();

const omrModeOptions = [
  { label: '机读填涂 · 本地逐格采样', value: 'bubble' },
  { label: '手写答案表 · 视觉模型识别', value: 'hand' },
];

const modeOptions = [
  { label: '单选（与答案完全一致才得分）', value: 'single' },
  { label: '多选 · 部分给分', value: 'partial' },
  { label: '多选 · 全对才得分', value: 'exact' },
];

const modeShortLabels: Record<WenyanOmrRuleMode, string> = {
  single: '单选',
  partial: '多选部分给分',
  exact: '多选全对',
};

function modeShortLabel(value: WenyanOmrRuleMode): string {
  return modeShortLabels[value] ?? '单选';
}

// ---- 新增题默认分值 / 判分方式 ----
function defaultNewScore(): number {
  const raw = Number(props.config.defaultScore);
  if (!Number.isFinite(raw)) {
    return 2;
  }
  return Math.min(1000, Math.max(0, raw));
}

function defaultNewMode(): WenyanOmrRuleMode {
  const mode = props.config.defaultMode;
  return mode === 'partial' || mode === 'exact' ? mode : 'single';
}

function setQuestionCount(value: number | null): void {
  const next = Math.min(100, Math.max(1, Math.round(Number(value) || 15)));
  props.config.questionCount = next;
  const newScore = defaultNewScore();
  const newMode = defaultNewMode();
  while (props.config.scores.length < next) {
    props.config.scores.push(newScore);
  }
  props.config.scores.length = next;
  while (props.config.modes.length < next) {
    props.config.modes.push(newMode);
  }
  props.config.modes.length = next;
  if (!props.config.ruleOverrides) {
    props.config.ruleOverrides = [];
  }
  while (props.config.ruleOverrides.length < next) {
    props.config.ruleOverrides.push({});
  }
  props.config.ruleOverrides.length = next;
}

// ---- 批量分值 / 判分方式 ----
const bulkFrom = ref<number | null>(1);
const bulkTo = ref<number | null>(
  Math.max(1, Math.round(Number(props.config.questionCount) || 1)),
);
const bulkScore = ref<number | null>(defaultNewScore());
const bulkMode = ref<WenyanOmrRuleMode>(defaultNewMode());

const bulkApplyAllLabel = computed(() =>
  bulkScore.value === null
    ? '全部题目：应用当前分值/方式'
    : `全部统一为 ${bulkScore.value} 分`,
);

/** 按钮可见文案是“全部统一为 N 分”；无障碍名称同时包含“全部题目：应用当前分值/方式”，便于定位。 */
const bulkApplyAllAriaLabel = computed(() =>
  bulkScore.value === null
    ? '全部题目：应用当前分值/方式'
    : `全部题目：应用当前分值/方式（全部统一为 ${bulkScore.value} 分）`,
);

/** 配置整体替换（切换项目 / 回读 state）时，重置批量输入为合理的默认值。 */
watch(
  () => props.config,
  (config) => {
    bulkFrom.value = 1;
    bulkTo.value = Math.max(
      1,
      Math.round(Number(config.questionCount) || 1),
    );
    const score = Number(config.defaultScore);
    bulkScore.value = Number.isFinite(score)
      ? Math.min(1000, Math.max(0, score))
      : 2;
    bulkMode.value =
      config.defaultMode === 'partial' || config.defaultMode === 'exact'
        ? config.defaultMode
        : 'single';
  },
);

/** 题量变化时：结束题号默认跟随总题数；已越界的范围收回到合法值。 */
watch(
  () => props.config.questionCount,
  (next, previous) => {
    const count = Math.max(1, Math.min(100, Math.round(Number(next) || 1)));
    const prev = Math.max(1, Math.min(100, Math.round(Number(previous) || 1)));
    if (bulkTo.value === null || bulkTo.value === prev || bulkTo.value > count) {
      bulkTo.value = count;
    }
    if (bulkFrom.value === null || bulkFrom.value > count || bulkFrom.value < 1) {
      bulkFrom.value = 1;
    }
  },
);

/** 保证 scores / modes / ruleOverrides 长度与 questionCount 对齐，避免写入稀疏数组。 */
function ensureQuestionArrays(): void {
  const count = Math.max(
    1,
    Math.min(100, Math.round(Number(props.config.questionCount) || 1)),
  );
  const score = defaultNewScore();
  const mode = defaultNewMode();
  while (props.config.scores.length < count) {
    props.config.scores.push(score);
  }
  props.config.scores.length = count;
  while (props.config.modes.length < count) {
    props.config.modes.push(mode);
  }
  props.config.modes.length = count;
  if (!props.config.ruleOverrides) {
    props.config.ruleOverrides = [];
  }
  while (props.config.ruleOverrides.length < count) {
    props.config.ruleOverrides.push({});
  }
  props.config.ruleOverrides.length = count;
}

function normalizeBulkInteger(value: number | null): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const num = Number(value);
  if (!Number.isFinite(num) || !Number.isInteger(num)) {
    return null;
  }
  return num;
}

/**
 * 批量应用分值/判分方式。`all=true` 时忽略 from/to，直接覆盖 1..questionCount。
 * 校验失败仅提示，不修改任何题目。
 */
function applyBulkScores(
  fromRaw: number | null,
  toRaw: number | null,
  all: boolean,
): void {
  const count = Math.max(
    1,
    Math.min(100, Math.round(Number(props.config.questionCount) || 1)),
  );
  const score = bulkScore.value === null ? Number.NaN : Number(bulkScore.value);
  if (!Number.isFinite(score) || score < 0 || score > 1000) {
    message.warning('批量分值需为 0–1000 之间的数字。');
    return;
  }
  const mode: WenyanOmrRuleMode =
    bulkMode.value === 'partial' || bulkMode.value === 'exact'
      ? bulkMode.value
      : 'single';
  const from = all ? 1 : normalizeBulkInteger(fromRaw);
  const to = all ? count : normalizeBulkInteger(toRaw);
  if (from === null || to === null) {
    message.warning('题号范围需为整数。');
    return;
  }
  if (from < 1 || to > count || from > to) {
    message.warning(
      `题号范围需满足 1 ≤ 起始题号 ≤ 结束题号 ≤ ${count}（当前总题数）。`,
    );
    return;
  }
  ensureQuestionArrays();
  for (let index = from - 1; index < to; index += 1) {
    props.config.scores[index] = score;
    props.config.modes[index] = mode;
  }
  if (!all) {
    bulkFrom.value = from;
    bulkTo.value = to;
  }
  message.success(
    all
      ? `已设置全部 ${count} 题：${score} 分 / ${modeShortLabel(mode)}。`
      : `已设置第 ${from}–${to} 题：${score} 分 / ${modeShortLabel(mode)}。`,
  );
}

function overrideFor(index: number): WenyanOmrRuleOverride {
  return props.config.ruleOverrides?.[index] ?? {};
}

function setRuleOverride(
  index: number,
  field: keyof WenyanOmrRuleOverride,
  value: number | null,
): void {
  if (!props.config.ruleOverrides) {
    props.config.ruleOverrides = [];
  }
  while (props.config.ruleOverrides.length <= index) {
    props.config.ruleOverrides.push({});
  }
  const next: WenyanOmrRuleOverride = {
    ...(props.config.ruleOverrides[index] ?? {}),
  };
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    delete next[field];
  } else if (field === 'maxSelect') {
    next.maxSelect = Math.min(7, Math.max(2, Math.round(Number(value))));
  } else {
    next[field] = Number(value);
  }
  props.config.ruleOverrides[index] = next;
}

function resetRuleOverride(index: number): void {
  if (!props.config.ruleOverrides) {
    props.config.ruleOverrides = [];
  }
  props.config.ruleOverrides[index] = {};
}
</script>

<template>
  <div class="omr-config">
    <section class="omr-section">
      <div class="omr-section-head">
        <div>
          <h3>机读批改开关</h3>
          <p>批阅时识别客观题分区；可与主观题同时使用，题号不要重叠。</p>
        </div>
        <n-switch
          :value="config.enabled"
          :disabled="disabled"
          @update:value="config.enabled = $event"
        />
      </div>
      <n-alert
        v-if="config.enabled && !hasRegion"
        type="warning"
        :show-icon="false"
      >
        还没有客观题分区：先到「选择题批阅」新增分区并框选。
      </n-alert>
      <n-alert
        v-if="!config.enabled"
        type="info"
        :show-icon="false"
      >
        未启用机读；只批主观题时无需打开。
      </n-alert>
    </section>

    <section class="omr-section">
      <div class="omr-section-head">
        <div>
          <h3>默认作答方式</h3>
          <p>未单独设置的块沿用；填涂=本地逐格采样，手写=视觉模型整块识别。</p>
        </div>
      </div>
      <n-select
        :value="config.mode"
        :disabled="disabled"
        :options="omrModeOptions"
        @update:value="config.mode = $event === 'hand' ? 'hand' : 'bubble'"
      />
      <n-alert
        v-if="config.mode === 'hand'"
        type="info"
        :show-icon="false"
        style="margin-top: 10px"
      >
        手写答案表需已选视觉模型；识别失败记为批阅失败，可换模型或改用填涂。
      </n-alert>
    </section>

    <section class="omr-section">
      <div class="omr-section-head">
        <div>
          <h3>题量与答案键</h3>
          <p>题号 1、2、3… 对应填涂行，按分区顺序累加。</p>
        </div>
      </div>
      <div class="omr-field-grid">
        <label class="field">
          <span class="field-label">机读题数</span>
          <n-input-number
            :value="config.questionCount"
            :disabled="disabled"
            :min="1"
            :max="100"
            style="width: 100%"
            @update:value="setQuestionCount"
          />
        </label>
        <label class="field">
          <span class="field-label">每题选项数</span>
          <n-input-number
            :value="config.optionCount"
            :disabled="disabled"
            :min="2"
            :max="8"
            style="width: 100%"
            @update:value="config.optionCount = Math.min(8, Math.max(2, Math.round($event ?? 4)))"
          />
        </label>
        <label class="field">
          <span class="field-label">多选最多填涂数</span>
          <n-input-number
            :value="config.multiMaxSelect"
            :disabled="disabled"
            :min="2"
            :max="7"
            style="width: 100%"
            @update:value="config.multiMaxSelect = Math.min(7, Math.max(2, Math.round($event ?? 3)))"
          />
        </label>
        <label class="field">
          <span class="field-label">多选每错一项扣分（可负，0 不扣）</span>
          <n-input-number
            :value="config.wrongPoint"
            :disabled="disabled"
            :step="0.5"
            style="width: 100%"
            @update:value="config.wrongPoint = $event ?? 0"
          />
        </label>
      </div>
      <label class="field">
        <span class="field-label">
          标准答案键
          <span class="omr-field-hint">支持 1.A 2.B 或连续 ABCD</span>
        </span>
        <n-input
          :value="config.answerKey"
          type="textarea"
          :autosize="{ minRows: 2, maxRows: 5 }"
          :disabled="disabled"
          placeholder="例如：1.A 2.B 3.C 4.D 5.A 6.B 7.C 8.D 9.A 10.B 11.C 12.D 13.A 14.B 15.C"
          @update:value="config.answerKey = $event"
        />
      </label>
    </section>

    <section class="omr-section">
      <div class="omr-section-head">
        <div>
          <h3>逐题分值与判分方式</h3>
          <p>
            分值默认 2 分；可先批量设置再逐题微调。多选每项得分默认按「分值 ÷ 正确选项数」均分，题下可覆盖。
          </p>
        </div>
      </div>

      <div class="omr-bulk-card">
        <div class="omr-bulk-head">
          <div class="omr-bulk-title">批量设置</div>
          <div class="omr-bulk-desc">
            按全部或题号区间统一设置，再逐题微调；区间含首尾题。
          </div>
        </div>
        <div class="omr-bulk-row">
          <label class="omr-bulk-field">
            <span class="field-label">新增题默认分值</span>
            <n-input-number
              :value="config.defaultScore ?? 2"
              :disabled="disabled"
              :min="0"
              :max="1000"
              :step="0.5"
              size="small"
              style="width: 108px"
              :input-props="{ 'aria-label': '新增题默认分值' }"
              @update:value="config.defaultScore = Math.min(1000, Math.max(0, Number($event ?? 2)))"
            />
          </label>
          <label class="omr-bulk-field">
            <span class="field-label">默认判分方式</span>
            <n-select
              :value="config.defaultMode ?? 'single'"
              :disabled="disabled"
              :options="modeOptions"
              size="small"
              style="width: 210px"
              aria-label="默认判分方式"
              @update:value="config.defaultMode = $event === 'partial' || $event === 'exact' ? $event : 'single'"
            />
          </label>
          <span class="omr-bulk-hint">新题沿用此默认值，不改已有题。</span>
        </div>
        <div class="omr-bulk-row omr-bulk-apply">
          <span class="omr-bulk-row-label">批量应用</span>
          <div class="omr-bulk-field is-inline">
            <span class="omr-bulk-inline-label">题号范围</span>
            <n-input-number
              :value="bulkFrom"
              :disabled="disabled"
              :min="1"
              :max="Math.max(1, config.questionCount)"
              :step="1"
              size="small"
              style="width: 74px"
              :input-props="{ 'aria-label': '题号范围起始（从）' }"
              @update:value="bulkFrom = $event"
            />
            <span class="omr-bulk-range-sep">到</span>
            <n-input-number
              :value="bulkTo"
              :disabled="disabled"
              :min="1"
              :max="Math.max(1, config.questionCount)"
              :step="1"
              size="small"
              style="width: 74px"
              :input-props="{ 'aria-label': '题号范围结束（到）' }"
              @update:value="bulkTo = $event"
            />
          </div>
          <div class="omr-bulk-field is-inline">
            <span class="omr-bulk-inline-label">分值</span>
            <n-input-number
              :value="bulkScore"
              :disabled="disabled"
              :min="0"
              :max="1000"
              :step="0.5"
              size="small"
              style="width: 92px"
              :input-props="{ 'aria-label': '批量分值' }"
              @update:value="bulkScore = $event"
            />
          </div>
          <div class="omr-bulk-field is-inline">
            <span class="omr-bulk-inline-label">判分方式</span>
            <n-select
              :value="bulkMode"
              :disabled="disabled"
              :options="modeOptions"
              size="small"
              style="width: 210px"
              aria-label="批量判分方式"
              @update:value="bulkMode = $event === 'partial' || $event === 'exact' ? $event : 'single'"
            />
          </div>
          <div class="omr-bulk-actions">
            <n-button
              size="small"
              type="primary"
              secondary
              :disabled="disabled"
              @click="applyBulkScores(bulkFrom, bulkTo, false)"
            >
              应用到范围
            </n-button>
            <n-button
              size="small"
              secondary
              :disabled="disabled"
              :aria-label="bulkApplyAllAriaLabel"
              @click="applyBulkScores(null, null, true)"
            >
              {{ bulkApplyAllLabel }}
            </n-button>
          </div>
          <span class="omr-bulk-warning">
            覆盖范围内已有分值/方式（逐题规则覆盖保留）；非法不应用。
          </span>
        </div>
      </div>

      <div class="omr-question-grid">
        <div
          v-for="index in config.questionCount"
          :key="index"
          class="omr-question-row"
        >
          <span class="omr-question-no">第 {{ index }} 题</span>
          <n-input-number
            :value="config.scores[index - 1]"
            :disabled="disabled"
            :min="0"
            :max="1000"
            :step="0.5"
            size="small"
            style="width: 92px"
            @update:value="config.scores[index - 1] = $event ?? 0"
          />
          <n-select
            :value="config.modes[index - 1] ?? 'single'"
            :disabled="disabled"
            :options="modeOptions"
            size="small"
            style="flex: 1"
            @update:value="config.modes[index - 1] = $event"
          />
          <div
            v-if="(config.modes[index - 1] ?? 'single') !== 'single'"
            class="omr-rule-advanced"
          >
            <label class="omr-rule-field">
              <span>最多填涂</span>
              <n-input-number
                size="tiny"
                :value="
                  overrideFor(index - 1).maxSelect ?? config.multiMaxSelect
                "
                :disabled="disabled"
                :min="2"
                :max="7"
                style="width: 68px"
                @update:value="
                  setRuleOverride(index - 1, 'maxSelect', $event)
                "
              />
            </label>
            <label class="omr-rule-field">
              <span>每项得分</span>
              <n-input-number
                size="tiny"
                :value="overrideFor(index - 1).correctPoint ?? null"
                :disabled="disabled"
                :min="0"
                :step="0.5"
                :precision="2"
                placeholder="自动"
                style="width: 78px"
                @update:value="
                  setRuleOverride(index - 1, 'correctPoint', $event)
                "
              />
            </label>
            <label class="omr-rule-field">
              <span>每错扣分</span>
              <n-input-number
                size="tiny"
                :value="
                  overrideFor(index - 1).wrongPoint ?? config.wrongPoint
                "
                :disabled="disabled"
                :step="0.5"
                :precision="2"
                style="width: 78px"
                @update:value="
                  setRuleOverride(index - 1, 'wrongPoint', $event)
                "
              />
            </label>
            <n-button
              size="tiny"
              quaternary
              :disabled="disabled"
              @click="resetRuleOverride(index - 1)"
            >
              恢复默认
            </n-button>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.omr-config {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.omr-section {
  padding: 14px 16px;
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.86);
  box-shadow: 0 6px 18px rgba(15, 23, 42, 0.04);
}

.omr-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
}

.omr-section-head h3 {
  margin: 0 0 4px;
  font-size: 15px;
  font-weight: 700;
  color: #0f172a;
}

.omr-section-head p {
  margin: 0;
  font-size: 12px;
  line-height: 1.65;
  color: #64748b;
}

.omr-field-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
  margin-bottom: 12px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.field-label {
  font-size: 12px;
  font-weight: 600;
  color: #475569;
}

.omr-field-hint {
  margin-left: 6px;
  font-size: 11px;
  font-weight: 400;
  color: #94a3b8;
}

.omr-bulk-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 10px;
  padding: 10px 12px;
  border: 1px solid rgba(var(--accent-bright-rgb), 0.18);
  border-radius: 14px;
  background:
    radial-gradient(
      circle at top left,
      rgba(var(--accent-bright-rgb), 0.09),
      transparent 42%
    ),
    rgba(248, 253, 252, 0.92);
}

.omr-bulk-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 10px;
}

.omr-bulk-title {
  font-size: 13px;
  font-weight: 700;
  color: #0f172a;
}

.omr-bulk-desc {
  font-size: 11.5px;
  line-height: 1.6;
  color: #64748b;
}

.omr-bulk-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 8px 12px;
  min-width: 0;
}

.omr-bulk-row.omr-bulk-apply {
  align-items: center;
  padding-top: 8px;
  border-top: 1px dashed rgba(var(--accent-bright-rgb), 0.16);
}

.omr-bulk-row-label {
  font-size: 12px;
  font-weight: 700;
  color: var(--accent-ink);
  white-space: nowrap;
}

.omr-bulk-field {
  display: inline-flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.omr-bulk-field.is-inline {
  flex-direction: row;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}

.omr-bulk-inline-label {
  font-size: 12px;
  color: #64748b;
  white-space: nowrap;
}

.omr-bulk-range-sep {
  font-size: 11px;
  color: #94a3b8;
}

.omr-bulk-actions {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.omr-bulk-hint,
.omr-bulk-warning {
  font-size: 11px;
  line-height: 1.5;
  color: #64748b;
}

.omr-bulk-warning {
  color: #b45309;
}

.omr-question-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  max-height: 360px;
  overflow-y: auto;
  padding-right: 4px;
}

.omr-question-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border: 1px solid rgba(15, 23, 42, 0.06);
  border-radius: 9px;
  background: #fbfdff;
}

.omr-question-no {
  min-width: 46px;
  font-size: 11px;
  font-weight: 600;
  color: #64748b;
}

.omr-rule-advanced {
  display: flex;
  flex-basis: 100%;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  padding-top: 6px;
  border-top: 1px dashed rgba(15, 23, 42, 0.08);
  font-size: 11px;
  color: #64748b;
}

.omr-rule-field {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}

@media (max-width: 1180px) {
  .omr-field-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
