<script setup lang="ts">
import { reactive, ref, watch } from 'vue';
import {
  NAlert,
  NButton,
  NForm,
  NFormItem,
  NInput,
  NInputNumber,
  NModal,
  NSelect,
  NSwitch,
} from 'naive-ui';
import type {
  ModelProfileView,
  ModelReasoningEffort,
  ProviderView,
} from '@preload/contracts';
import { useModelsStore } from '@/stores/models';
import { MODEL_REASONING_OPTIONS } from '@/utils/models';

const props = defineProps<{
  show: boolean;
  provider: ProviderView;
  profile?: ModelProfileView | null;
}>();

const emit = defineEmits<{
  (event: 'update:show', value: boolean): void;
}>();

const modelsStore = useModelsStore();
const saving = ref(false);
const errorMessage = ref('');

const CONTEXT_LIMIT_PRESETS = [
  { label: '16K', value: 16384 },
  { label: '32K', value: 32768 },
  { label: '64K', value: 65536 },
  { label: '128K', value: 131072 },
  { label: '256K', value: 262144 },
  { label: '1M', value: 1048576 },
] as const;

const form = reactive({
  alias: '',
  modelId: '',
  contextLimit: 32768,
  defaultConcurrency: 2,
  timeoutMs: 180000,
  supportsVision: false,
  reasoningEffort: 'none' as ModelReasoningEffort,
  reasoningBudgetTokens: 0,
  extraBodyText: '{}',
});

function resetForm() {
  const profile = props.profile;
  form.alias = profile?.alias ?? '';
  form.modelId = profile?.modelId ?? '';
  form.contextLimit = profile?.contextLimit ?? 32768;
  form.defaultConcurrency = profile?.defaultConcurrency ?? 2;
  form.timeoutMs = profile?.timeoutMs ?? 180000;
  form.supportsVision = profile?.supportsVision ?? false;
  form.reasoningEffort = profile?.reasoningEffort ?? 'none';
  form.reasoningBudgetTokens = profile?.reasoningBudgetTokens ?? 0;
  form.extraBodyText = JSON.stringify(profile?.extraBody ?? {}, null, 2);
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

function pickModel(modelId: string) {
  form.modelId = modelId;
  if (!form.alias.trim()) {
    form.alias = modelId;
  }
}

async function save() {
  errorMessage.value = '';
  const modelId = form.modelId.trim();
  if (!modelId) {
    errorMessage.value = '请填写或选择模型 ID。';
    return;
  }
  let extraBody: Record<string, unknown>;
  try {
    const parsed = form.extraBodyText.trim()
      ? JSON.parse(form.extraBodyText)
      : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON 必须是对象');
    }
    extraBody = parsed as Record<string, unknown>;
  } catch {
    errorMessage.value = '附加请求体必须是合法的 JSON 对象，例如 {"temperature":0}。';
    return;
  }
  if (
    !form.contextLimit ||
    !form.defaultConcurrency ||
    !form.timeoutMs
  ) {
    errorMessage.value = '请填写有效的上下文上限、并发数和单次超时。';
    return;
  }

  saving.value = true;
  try {
    await modelsStore.saveProfile({
      id: props.profile?.id,
      providerId: props.provider.id,
      modelId,
      alias: form.alias.trim() || modelId,
      contextLimit: form.contextLimit,
      defaultConcurrency: form.defaultConcurrency,
      timeoutMs: form.timeoutMs,
      supportsVision: form.supportsVision,
      reasoningEffort: form.reasoningEffort,
      reasoningBudgetTokens: Math.max(
        0,
        Math.floor(Number(form.reasoningBudgetTokens) || 0),
      ),
      extraBody,
    });
    emit('update:show', false);
  } catch (error) {
    errorMessage.value =
      error instanceof Error ? error.message : '保存模型预设失败。';
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <n-modal
    :show="show"
    preset="card"
    :title="profile ? '编辑模型预设' : '添加模型预设'"
    class="model-editor-modal"
    @close="emit('update:show', false)"
  >
    <n-form label-placement="top">
      <n-form-item label="模型 ID">
        <n-input
          v-model:value="form.modelId"
          placeholder="例如：你的模型 ID"
        />
        <div v-if="provider.models.length" class="model-pick-list">
          <span class="model-pick-hint">从已拉取的模型中选择：</span>
          <button
            v-for="model in provider.models"
            :key="model.id"
            type="button"
            class="model-pick-chip"
            :class="{ active: form.modelId === model.id }"
            @click="pickModel(model.id)"
          >
            {{ model.id }}
          </button>
        </div>
        <div v-else class="model-field-hint">
          未拉取模型列表；可手动输入，或先在供应商页点“拉取模型”。
        </div>
      </n-form-item>
      <n-form-item label="显示名（别名）">
        <n-input
          v-model:value="form.alias"
          placeholder="例如：主判分（不填则使用模型 ID）"
          :maxlength="80"
        />
      </n-form-item>
      <div class="model-number-grid">
        <n-form-item label="上下文上限（tokens）" class="model-ctx-item">
          <n-input-number
            v-model:value="form.contextLimit"
            :min="1024"
            :max="10000000"
            :step="1024"
            style="width: 100%"
          />
          <div class="ctx-preset-row">
            <button
              v-for="preset in CONTEXT_LIMIT_PRESETS"
              :key="preset.label"
              type="button"
              class="ctx-preset-chip"
              :class="{ active: form.contextLimit === preset.value }"
              :title="`${preset.label} = ${preset.value.toLocaleString()} tokens`"
              @click="form.contextLimit = preset.value"
            >
              {{ preset.label }}
            </button>
          </div>
        </n-form-item>
        <n-form-item label="默认并发数">
          <n-input-number
            v-model:value="form.defaultConcurrency"
            :min="1"
            :max="64"
            style="width: 100%"
          />
        </n-form-item>
        <n-form-item label="单次超时（毫秒）">
          <n-input-number
            v-model:value="form.timeoutMs"
            :min="5000"
            :max="3600000"
            :step="1000"
            style="width: 100%"
          />
        </n-form-item>
      </div>
      <div class="model-switch-row">
        <div>
          <div class="model-field-label">视觉支持</div>
          <div class="model-field-hint">可接收图片输入（视觉/图形题）</div>
        </div>
        <n-switch v-model:value="form.supportsVision" />
      </div>
      <n-form-item label="思考强度">
        <n-select
          v-model:value="form.reasoningEffort"
          :options="MODEL_REASONING_OPTIONS"
        />
        <div class="model-field-hint">
          作为 reasoning_effort 发送；关闭时发送 none。
        </div>
      </n-form-item>
      <n-form-item label="最大思考预算（tokens）">
        <n-input-number
          v-model:value="form.reasoningBudgetTokens"
          :min="0"
          :max="1000000"
          :step="500"
          placeholder="0 = 不限制"
          style="width: 100%"
        />
        <div class="model-field-hint">
          0 = 不限制。本地 Strata 会作为 reasoning_budget_tokens 发送：达到预算后收束思考并保留答案空间（Qwen4 建议 6000–8000，可按题型调整）；云端供应商不自动发送该字段。附加请求体手写的同名键优先。
        </div>
      </n-form-item>
      <n-form-item label="附加请求体 JSON（可选）">
        <n-input
          v-model:value="form.extraBodyText"
          type="textarea"
          :autosize="{ minRows: 4, maxRows: 10 }"
          placeholder='例如：{"temperature": 0.7}'
        />
        <div class="model-field-warning">
          最后合并进请求体，会覆盖同名键（含模型 ID、思考强度）。
        </div>
      </n-form-item>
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

.model-field-warning {
  margin-top: 6px;
  color: #a15c00;
  font-size: 12px;
  line-height: 1.5;
}

.model-field-label {
  color: #1f2937;
  font-size: 14px;
}

.model-number-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.ctx-preset-row {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 6px;
}

.ctx-preset-chip {
  padding: 2px 7px;
  font-size: 11px;
  font-weight: 600;
  color: #475569;
  background: #f1f5f9;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  cursor: pointer;
  transition: all 0.12s ease;
}

.ctx-preset-chip:hover {
  color: #0f766e;
  border-color: #5eead4;
  background: #f0fdfa;
}

.ctx-preset-chip.active {
  color: #fff;
  background: var(--accent-bright);
  border-color: var(--accent-bright);
}

.model-switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 16px;
  padding: 12px;
  border: 1px solid #e5e7eb;
  border-radius: 12px;
}

.model-pick-list {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
}

.model-pick-hint {
  color: #6b7280;
  font-size: 12px;
}

.model-pick-chip {
  max-width: 100%;
  padding: 3px 8px;
  overflow: hidden;
  color: #0f766e;
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
  background: #f0fdfa;
  border: 1px solid #99f6e4;
  border-radius: 999px;
}

.model-pick-chip.active {
  color: #fff;
  background: var(--accent-bright);
  border-color: var(--accent-bright);
}

.model-modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 16px;
}
</style>
