<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import {
  NAlert,
  NButton,
  NCheckbox,
  NForm,
  NFormItem,
  NInput,
  NInputNumber,
  NModal,
  NSelect,
  NSwitch,
} from 'naive-ui';
import type {
  LlmPricingSettings,
  ModelAuthType,
  ProviderView,
} from '@preload/contracts';
import { useModelsStore } from '@/stores/models';
import { MODEL_AUTH_LABELS, isLocalGatewayBaseUrl } from '@/utils/models';

const props = defineProps<{
  show: boolean;
  provider?: ProviderView | null;
}>();

const emit = defineEmits<{
  (event: 'update:show', value: boolean): void;
}>();

const modelsStore = useModelsStore();
const saving = ref(false);
const errorMessage = ref('');

// Provider format is fixed: OpenAI-compatible only. Local gateways are
// recognized by their localhost base URL (and legacy `strata` rows stay
// compatible), so there is no format picker anymore.
const PROVIDER_PROTOCOL = 'openai-compatible' as const;

const form = reactive({
  name: '',
  baseUrl: '',
  authType: 'bearer' as ModelAuthType,
  apiKey: '',
  clearApiKey: false,
  allowPlaintextSecret: false,
});

// Optional per-provider cost estimation. Disabled => save `pricing: null`
// (no estimate); the usage page then only counts tokens for this provider.
// Round 8: local models can be billed by electricity (average power × call
// duration × price per kWh). Token billing remains the default.
const pricingEnabled = ref(false);
const pricingForm = reactive({
  mode: 'token' as 'token' | 'electricity',
  currency: 'CNY' as 'CNY' | 'USD',
  inputPerMillion: 2 as number | null,
  outputPerMillion: 12 as number | null,
  cacheReadPerMillion: 0.2 as number | null,
  cacheWritePerMillion: 0 as number | null,
  reasoningPerMillion: 0 as number | null,
  electricityPerKwh: 0.6 as number | null,
  averagePowerW: 160 as number | null,
});

const billingModes: Array<{
  value: 'token' | 'electricity';
  label: string;
  hint: string;
}> = [
  { value: 'token', label: '按 Token', hint: '输入 / 输出 / 缓存 / 思考单价' },
  {
    value: 'electricity',
    label: '按电费（本地模型）',
    hint: '平均功耗 × 调用时长 × 电价',
  },
];

const currencyOptions = [
  { label: '人民币（CNY）', value: 'CNY' },
  { label: '美元（USD）', value: 'USD' },
];

const authOptions = Object.entries(MODEL_AUTH_LABELS).map(([value, label]) => ({
  label,
  value,
}));

const localGatewayDetected = computed(() =>
  isLocalGatewayBaseUrl(form.baseUrl.trim()),
);

function toRate(value: number | null): number {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function toOptionalNumber(value: number | null): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * Clicking a billing mode always selects it; choosing electricity also turns
 * estimation on (a local model billed by electricity must have a price table).
 */
function selectBillingMode(mode: 'token' | 'electricity') {
  pricingForm.mode = mode;
  if (mode === 'electricity') {
    pricingEnabled.value = true;
  }
}

function resetForm() {
  const provider = props.provider;
  form.name = provider?.name ?? '';
  form.baseUrl = provider?.baseUrl ?? '';
  form.authType = provider?.authType ?? 'bearer';
  form.apiKey = '';
  form.clearApiKey = false;
  form.allowPlaintextSecret = false;
  const pricing = provider?.pricing ?? null;
  pricingEnabled.value = Boolean(pricing);
  pricingForm.mode = pricing?.mode === 'electricity' ? 'electricity' : 'token';
  pricingForm.currency = pricing?.currency === 'USD' ? 'USD' : 'CNY';
  pricingForm.inputPerMillion = pricing?.inputPerMillion ?? 2;
  pricingForm.outputPerMillion = pricing?.outputPerMillion ?? 12;
  pricingForm.cacheReadPerMillion = pricing?.cacheReadPerMillion ?? 0.2;
  pricingForm.cacheWritePerMillion = pricing?.cacheWritePerMillion ?? 0;
  pricingForm.reasoningPerMillion = pricing?.reasoningPerMillion ?? 0;
  pricingForm.electricityPerKwh = pricing?.electricityPerKwh ?? 0.6;
  pricingForm.averagePowerW = pricing?.averagePowerW ?? 160;
  errorMessage.value = '';
}

watch(
  () => props.show,
  (show) => {
    if (show) {
      resetForm();
    }
  },
  { immediate: true },
);

function buildPricingPayload(): LlmPricingSettings | null {
  if (!pricingEnabled.value) {
    return null;
  }
  if (pricingForm.mode === 'electricity') {
    const price = toOptionalNumber(pricingForm.electricityPerKwh);
    if (price === null || price <= 0 || price > 1000) {
      errorMessage.value = '电价必须是大于 0 且不超过 1000 的数字（元/度）。';
      return null;
    }
    const power = toOptionalNumber(pricingForm.averagePowerW);
    if (power === null || power <= 0 || power > 100_000) {
      errorMessage.value = '平均功耗必须是大于 0 且不超过 100000 的数字（W）。';
      return null;
    }
    return {
      currency: pricingForm.currency,
      mode: 'electricity',
      inputPerMillion: 0,
      outputPerMillion: 0,
      cacheReadPerMillion: 0,
      cacheWritePerMillion: 0,
      reasoningPerMillion: 0,
      electricityPerKwh: price,
      averagePowerW: power,
    };
  }
  return {
    currency: pricingForm.currency,
    mode: 'token',
    inputPerMillion: toRate(pricingForm.inputPerMillion),
    outputPerMillion: toRate(pricingForm.outputPerMillion),
    cacheReadPerMillion: toRate(pricingForm.cacheReadPerMillion),
    cacheWritePerMillion: toRate(pricingForm.cacheWritePerMillion),
    reasoningPerMillion: toRate(pricingForm.reasoningPerMillion),
  };
}

async function save() {
  errorMessage.value = '';
  if (!form.name.trim()) {
    errorMessage.value = '请填写供应商名称。';
    return;
  }
  if (!form.baseUrl.trim()) {
    errorMessage.value = '请填写 Base URL。';
    return;
  }
  const pricing = buildPricingPayload();
  // `null` also signals a validation failure (errorMessage is already set);
  // an intentionally disabled estimate is handled before the payload builder.
  if (pricingEnabled.value && pricing === null) {
    return;
  }
  saving.value = true;
  try {
    await modelsStore.saveProvider({
      id: props.provider?.id,
      name: form.name.trim(),
      protocol: PROVIDER_PROTOCOL,
      baseUrl: form.baseUrl.trim(),
      authType: form.authType,
      apiKey: form.apiKey.trim() ? form.apiKey.trim() : undefined,
      clearApiKey: form.clearApiKey,
      allowPlaintextSecret: form.allowPlaintextSecret,
      pricing,
    });
    emit('update:show', false);
  } catch (error) {
    errorMessage.value =
      error instanceof Error ? error.message : '保存供应商失败。';
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <n-modal
    :show="show"
    preset="card"
    :title="provider ? '编辑供应商' : '添加供应商'"
    class="model-editor-modal"
    @close="emit('update:show', false)"
  >
    <n-form label-placement="top">
      <n-form-item label="名称">
        <n-input
          v-model:value="form.name"
          placeholder="例如：本机网关 / DeepSeek"
          :maxlength="80"
        />
      </n-form-item>
      <n-form-item label="Base URL">
        <n-input
          v-model:value="form.baseUrl"
          placeholder="例如：http://127.0.0.1:8080/v1"
        />
        <div class="model-field-hint">
          填到 /v1 即可，自动拼接 /models 与 /chat/completions。
        </div>
        <div class="provider-format-note">
          仅支持 OpenAI 兼容接口（/v1）；本机网关直接填地址即可。
        </div>
      </n-form-item>
      <n-form-item label="鉴权方式">
        <n-select v-model:value="form.authType" :options="authOptions" />
      </n-form-item>
      <template v-if="form.authType !== 'none'">
        <n-form-item
          :label="provider?.hasApiKey ? 'API Key（留空保持现有 Key）' : 'API Key'"
        >
          <n-input
            v-model:value="form.apiKey"
            type="password"
            show-password-on="click"
            :disabled="form.clearApiKey"
            placeholder="仅存本机，保存后不再显示"
          />
        </n-form-item>
        <n-form-item v-if="provider?.hasApiKey" label="">
          <n-checkbox v-model:checked="form.clearApiKey">
            清除已保存的 API Key
          </n-checkbox>
        </n-form-item>
        <template
          v-if="modelsStore.snapshot && !modelsStore.snapshot.secretStorageAvailable"
        >
          <n-alert type="warning" :show-icon="true">
            系统安全存储不可用。默认不保存明文 Key；确需本机明文保存请勾选下方选项。
          </n-alert>
          <n-checkbox v-model:checked="form.allowPlaintextSecret">
            我明确同意以本机明文方式保存 API Key
          </n-checkbox>
        </template>
        <div
          v-else-if="provider?.apiKeyStorage === 'plaintext'"
          class="model-field-warning"
        >
          当前 Key 以本机明文保存，建议安全存储可用后重新保存。
        </div>
      </template>

      <div class="provider-pricing-section">
        <div class="provider-pricing-head">
          <div>
            <div class="provider-pricing-title">费用估算（可选）</div>
            <div class="model-field-hint">
              按 Token 或电费估算，仅供参考；关闭只统计 Token。
            </div>
          </div>
          <n-switch v-model:value="pricingEnabled">
            <template #checked>启用</template>
            <template #unchecked>关闭</template>
          </n-switch>
        </div>

        <div class="provider-billing-field">
          <div class="provider-billing-label">计费方式</div>
          <div class="provider-billing-modes" role="radiogroup" aria-label="计费方式">
            <button
              v-for="option in billingModes"
              :key="option.value"
              type="button"
              class="provider-billing-mode"
              :class="{ 'is-active': pricingForm.mode === option.value }"
              :data-billing-mode="option.value"
              role="radio"
              :aria-checked="pricingForm.mode === option.value ? 'true' : 'false'"
              @click="selectBillingMode(option.value)"
            >
              <span class="provider-billing-mode-label">{{ option.label }}</span>
              <span class="provider-billing-mode-hint">{{ option.hint }}</span>
            </button>
          </div>
          <div class="model-field-hint">
            本地模型可选按电费估算：平均功耗 × 调用时长 × 电价。
            <button
              v-if="localGatewayDetected && pricingForm.mode === 'token'"
              type="button"
              class="provider-use-electricity"
              @click="selectBillingMode('electricity')"
            >
              检测到本机网关，按电费估算
            </button>
          </div>
        </div>

        <template v-if="pricingEnabled">
          <n-form-item label="币种">
            <n-select v-model:value="pricingForm.currency" :options="currencyOptions" />
          </n-form-item>

          <div v-if="pricingForm.mode === 'electricity'" class="provider-pricing-grid">
            <n-form-item label="电价（元/度）">
              <n-input-number
                v-model:value="pricingForm.electricityPerKwh"
                :input-props="{
                  class: 'provider-electricity-price',
                  'aria-label': '电价（元/度）',
                }"
                :min="0"
                :max="1000"
                :step="0.1"
                :precision="2"
                placeholder="例如：0.60"
              />
            </n-form-item>
            <n-form-item label="平均功耗（W）">
              <n-input-number
                v-model:value="pricingForm.averagePowerW"
                :input-props="{
                  class: 'provider-average-power',
                  'aria-label': '平均功耗（W）',
                }"
                :min="0"
                :max="100000"
                :step="10"
                :precision="0"
                placeholder="例如：160"
              />
            </n-form-item>
          </div>
          <div v-if="pricingForm.mode === 'electricity'" class="model-field-hint">
            电费估算 = 调用时长(h) × 平均功耗(W) ÷ 1000 × 电价(元/度)；改价或功耗会重算历史估算。
          </div>
          <template v-else>
            <div class="provider-pricing-grid">
              <n-form-item label="输入（每百万 Token）">
                <n-input-number
                  v-model:value="pricingForm.inputPerMillion"
                  :min="0"
                  :max="1000000"
                  :precision="4"
                />
              </n-form-item>
              <n-form-item label="输出（每百万 Token）">
                <n-input-number
                  v-model:value="pricingForm.outputPerMillion"
                  :min="0"
                  :max="1000000"
                  :precision="4"
                />
              </n-form-item>
              <n-form-item label="缓存读取（每百万 Token）">
                <n-input-number
                  v-model:value="pricingForm.cacheReadPerMillion"
                  :min="0"
                  :max="1000000"
                  :precision="4"
                />
              </n-form-item>
              <n-form-item label="缓存写入（每百万 Token）">
                <n-input-number
                  v-model:value="pricingForm.cacheWritePerMillion"
                  :min="0"
                  :max="1000000"
                  :precision="4"
                />
              </n-form-item>
              <n-form-item label="思考（每百万 Token）">
                <n-input-number
                  v-model:value="pricingForm.reasoningPerMillion"
                  :min="0"
                  :max="1000000"
                  :precision="4"
                />
              </n-form-item>
            </div>
            <div class="model-field-hint">
              改价会重算历史估算。
            </div>
          </template>
        </template>
      </div>

      <n-alert v-if="errorMessage" type="error" :show-icon="true">
        {{ errorMessage }}
      </n-alert>
      <div class="model-modal-actions">
        <n-button @click="emit('update:show', false)">取消</n-button>
        <n-button type="primary" :loading="saving" @click="save">保存</n-button>
      </div>
    </n-form>
  </n-modal>
</template>

<style scoped>
.model-field-hint {
  margin-top: 6px;
  color: #6b7280;
  font-size: 12px;
  line-height: 1.5;
}

.provider-format-note {
  margin-top: 8px;
  padding: 5px 9px;
  color: #475569;
  font-size: 12px;
  line-height: 1.5;
  background: #f8fafc;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
}

.model-field-warning {
  margin-bottom: 12px;
  color: #a15c00;
  font-size: 12px;
}

.provider-pricing-section {
  margin: 4px 0 16px;
  padding: 14px;
  background: #f8fafc;
  border: 1px solid #e5e7eb;
  border-radius: 14px;
}

.provider-pricing-head {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  justify-content: space-between;
}

.provider-pricing-title {
  color: #1f2937;
  font-size: 14px;
  font-weight: 600;
}

.provider-pricing-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
  gap: 0 12px;
}

.provider-billing-field {
  margin-bottom: 12px;
}

.provider-billing-label {
  margin-bottom: 6px;
  color: #1f2937;
  font-size: 13px;
  font-weight: 600;
}

.provider-billing-modes {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 8px;
}

.provider-billing-mode {
  display: flex;
  flex-direction: column;
  gap: 2px;
  align-items: flex-start;
  padding: 8px 10px;
  color: #475569;
  text-align: left;
  cursor: pointer;
  background: #ffffff;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  transition: border-color 0.16s ease, background 0.16s ease, box-shadow 0.16s ease;
}

.provider-billing-mode:hover {
  border-color: #99f6e4;
}

.provider-billing-mode:focus-visible {
  outline: 2px solid var(--accent, #0e7a7c);
  outline-offset: 1px;
}

.provider-billing-mode.is-active {
  color: var(--accent-ink, #0f5661);
  background: #ecfdf8;
  border-color: var(--accent-bright, #14b8a6);
  box-shadow: 0 0 0 2px rgba(var(--accent-bright-rgb, 20, 184, 166), 0.1);
}

.provider-billing-mode-label {
  font-size: 13px;
  font-weight: 650;
}

.provider-billing-mode-hint {
  color: #6b7280;
  font-size: 11.5px;
  line-height: 1.4;
}

.provider-use-electricity {
  padding: 2px 9px;
  color: var(--accent-ink, #0f5661);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  background: #ffffff;
  border: 1px solid rgba(var(--accent-bright-rgb, 20, 184, 166), 0.35);
  border-radius: 999px;
}

.provider-use-electricity:hover {
  background: #ecfdf8;
}

.provider-use-electricity:focus-visible {
  outline: 2px solid var(--accent, #0e7a7c);
  outline-offset: 1px;
}

.model-modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 16px;
}
</style>
