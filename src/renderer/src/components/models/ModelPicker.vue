<script setup lang="ts">
/**
 * 即用即选的模型下拉（第七轮）。
 *
 * 放在真正调用模型的功能旁边：名册识别 / 主观题框选 / 选择题批阅 / 评分细则 /
 * 抽样试阅 / 开始批阅 / 长期记忆助手。选中即保存到对应角色槽位（与顶栏
 * “主判分”快捷切换共用同一套绑定），下一次调用立即生效，不打断运行中的任务。
 *
 * 模型中心只负责维护供应商、API 与模型预设；角色绑定不再在模型中心里改。
 */
import { computed, onMounted, ref } from 'vue';
import { useMessage } from 'naive-ui';
import type { ModelRole } from '@preload/contracts';
import { useModelsStore } from '@/stores/models';
import { MODEL_ROLE_META } from '@/utils/models';

const props = withDefaults(
  defineProps<{
    /** 主角色：决定当前值 / 跟随谁；也用于 data-role。 */
    role: ModelRole;
    /** 额外一起绑定的角色（例如识别模型同时设 vision + omr_qid）。 */
    bindRoles?: ModelRole[];
    label?: string;
    /** E2E / 多处同角色时的稳定标识。 */
    pickerKey?: string;
    /** 非主判分角色默认提供“跟随主判分模型”。 */
    includeFollow?: boolean;
    /** 紧凑模式（工具栏内）。 */
    compact?: boolean;
    hint?: string;
    /**
     * 第十四轮：当前功能不归这个下拉管（如本地 PaddleOCR / 单次调用合并）时置灰，
     * 并显示锁定文案（如「使用本地PaddleOCR引擎」「与判分同步进行」）。
     */
    disabled?: boolean;
    disabledText?: string;
  }>(),
  {
    bindRoles: () => [],
    label: '',
    pickerKey: '',
    includeFollow: undefined,
    compact: true,
    hint: '',
    disabled: false,
    disabledText: '',
  },
);

const modelsStore = useModelsStore();
const message = useMessage();
const errorText = ref('');
const saving = ref(false);

const targetRoles = computed<ModelRole[]>(() => {
  const all = [props.role, ...(props.bindRoles ?? [])];
  return Array.from(new Set(all));
});
const showFollow = computed(
  () => props.includeFollow ?? props.role !== 'grader',
);
const roleLabel = computed(
  () => MODEL_ROLE_META[props.role]?.label ?? props.role,
);
const labelText = computed(() => props.label || `选择${roleLabel.value}模型`);
const pickerId = computed(() => props.pickerKey || props.role);

const profiles = computed(() => modelsStore.profiles ?? []);
const providers = computed(() => modelsStore.providers ?? []);
const bindings = computed(() => modelsStore.bindings);

function providerNameOf(providerId: string | undefined): string {
  if (!providerId) {
    return '';
  }
  return providers.value.find((item) => item.id === providerId)?.name ?? '';
}

const profileOptions = computed(() =>
  profiles.value.map((profile) => ({
    value: profile.id,
    alias: profile.alias,
    label: `${providerNameOf(profile.providerId)} · ${profile.alias}`.trim(),
    modelId: profile.modelId,
    providerName: providerNameOf(profile.providerId),
    raw: profile,
  })),
);

const currentValue = computed(() => {
  const explicit = targetRoles.value.map(
    (role) => bindings.value?.[role]?.profileId ?? null,
  );
  const nonNull = explicit.filter((id): id is string => Boolean(id));
  if (!nonNull.length) {
    return showFollow.value ? '__follow__' : '__unbound__';
  }
  // 所有绑定角色一致时显示该预设；不一致时以主角色为准。
  const primary = bindings.value?.[props.role]?.profileId ?? nonNull[0];
  return primary || '__follow__';
});

const effectiveFollowProfile = computed(() => {
  const effectiveId =
    bindings.value?.[props.role]?.effectiveProfileId ??
    bindings.value?.grader?.effectiveProfileId ??
    null;
  if (!effectiveId) {
    return null;
  }
  return profiles.value.find((item) => item.id === effectiveId) ?? null;
});

const followLabel = computed(() => {
  const profile = effectiveFollowProfile.value;
  return profile
    ? `跟随主判分模型（${profile.alias}）`
    : '跟随主判分模型（未绑定）';
});

const currentLabel = computed(() => {
  if (currentValue.value === '__follow__') {
    return followLabel.value;
  }
  if (currentValue.value === '__unbound__') {
    return '未选择模型';
  }
  const option = profileOptions.value.find(
    (item) => item.value === currentValue.value,
  );
  return option?.label ?? '未选择模型';
});

const selectTitle = computed(() => {
  if (props.disabled) {
    return `${labelText.value}：${props.disabledText || currentLabel.value}（当前模式不可选）`;
  }
  if (props.hint) {
    return props.hint;
  }
  return `${labelText.value}：${currentLabel.value}（选中即生效；模型中心维护供应商与参数）`;
});

async function handleChange(event: Event): Promise<void> {
  const value = (event.target as HTMLSelectElement).value;
  const targetId =
    value === '__follow__' || value === '__unbound__' ? null : value;
  errorText.value = '';
  saving.value = true;
  try {
    for (const role of targetRoles.value) {
      await modelsStore.setRoleBinding(role, targetId);
    }
    const selected = profileOptions.value.find((item) => item.value === targetId);
    message.success(
      selected
        ? `已切换${labelText.value}：${selected.alias}`
        : value === '__follow__'
          ? `${labelText.value}已改为跟随主判分`
          : `${labelText.value}已清空绑定`,
    );
  } catch (error) {
    errorText.value =
      error instanceof Error ? error.message : '切换模型失败，请重试。';
    message.error(errorText.value);
  } finally {
    saving.value = false;
  }
}

onMounted(async () => {
  if (!modelsStore.loaded) {
    await modelsStore.bootstrap().catch(() => undefined);
  }
});
</script>

<template>
  <div
    class="model-picker"
    :class="{ 'is-compact': compact, 'is-saving': saving, 'is-locked': disabled }"
    :data-role="role"
    :data-roles="targetRoles.join(',')"
    :data-picker="pickerId"
    :data-current="disabled ? '__locked__' : currentValue"
    :data-locked="disabled ? 'true' : 'false'"
  >
    <span v-if="label" class="model-picker-label">{{ label }}</span>
    <span class="model-picker-control" :title="selectTitle">
      <svg
        class="model-picker-icon"
        viewBox="0 0 24 24"
        width="13"
        height="13"
        fill="none"
        stroke="currentColor"
        stroke-width="1.9"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M12 3.5 4.5 7v5.2c0 4.3 3 7.4 7.5 8.3 4.5-.9 7.5-4 7.5-8.3V7L12 3.5Z" />
        <path d="m9.2 12 2 2 3.6-3.8" />
      </svg>
      <select
        v-if="!disabled"
        class="model-picker-select"
        :value="currentValue"
        :disabled="saving"
        :aria-label="labelText"
        :title="selectTitle"
        @change="handleChange"
      >
        <template v-if="showFollow">
          <option value="__follow__">{{ followLabel }}</option>
        </template>
        <option v-else-if="currentValue === '__unbound__'" value="__unbound__">
          未选择模型（请先在模型中心创建预设）
        </option>
        <option
          v-for="option in profileOptions"
          :key="option.value"
          :value="option.value"
        >
          {{ option.label }}
        </option>
      </select>
      <select
        v-else
        class="model-picker-select model-picker-select--locked"
        disabled
        aria-disabled="true"
        :aria-label="labelText"
        :title="selectTitle"
        :value="'__locked__'"
      >
        <option value="__locked__">{{ disabledText || currentLabel }}</option>
      </select>
      <svg
        v-if="!disabled"
        class="model-picker-chevron"
        viewBox="0 0 24 24"
        width="12"
        height="12"
        fill="none"
        stroke="currentColor"
        stroke-width="2.2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="m6 9 6 6 6-6" />
      </svg>
    </span>
    <span v-if="errorText" class="model-picker-error" role="alert">
      {{ errorText }}
    </span>
  </div>
</template>

<style scoped>
.model-picker {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  max-width: 100%;
  min-width: 0;
}

.model-picker-label {
  flex: none;
  color: #64748b;
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
}

.model-picker-control {
  position: relative;
  display: inline-flex;
  gap: 4px;
  align-items: center;
  min-width: 0;
  max-width: 260px;
  height: 28px;
  padding: 0 8px 0 7px;
  color: #0f5661;
  background: rgba(255, 255, 255, 0.82);
  border: 1px solid rgba(15, 139, 141, 0.24);
  border-radius: 999px;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.03);
  transition: border-color 0.16s ease, box-shadow 0.16s ease, background 0.16s ease;
}

.model-picker-control:hover {
  background: #fff;
  border-color: rgba(15, 139, 141, 0.48);
}

.model-picker-control:focus-within {
  border-color: var(--accent-bright, #0f8b8d);
  box-shadow: 0 0 0 2px rgba(var(--accent-bright-rgb, 15, 139, 141), 0.14);
}

.model-picker-icon {
  flex: none;
  color: var(--accent, #0e7a7c);
  opacity: 0.9;
}

.model-picker-select {
  min-width: 0;
  max-width: 210px;
  height: 24px;
  padding: 0 2px;
  overflow: hidden;
  color: #1f2937;
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
  background: transparent;
  border: 0;
  outline: none;
  appearance: none;
}

.model-picker-select:disabled {
  cursor: progress;
  opacity: 0.65;
}

.model-picker-chevron {
  flex: none;
  color: #64748b;
  pointer-events: none;
}

.model-picker.is-saving .model-picker-control {
  opacity: 0.72;
}

/* 第十四轮：本地 PaddleOCR / 单次调用合并时，识别模型下拉置灰并显示锁定文案。 */
.model-picker.is-locked .model-picker-control {
  background: rgba(148, 163, 184, 0.13);
  border-color: rgba(148, 163, 184, 0.26);
  cursor: not-allowed;
  box-shadow: none;
}

.model-picker.is-locked .model-picker-control:hover {
  border-color: rgba(148, 163, 184, 0.26);
  box-shadow: none;
}

.model-picker.is-locked .model-picker-icon {
  color: #94a3b8;
}

.model-picker.is-locked .model-picker-select--locked {
  color: #64748b;
  cursor: not-allowed;
  opacity: 1;
}

.model-picker-error {
  max-width: 220px;
  overflow: hidden;
  color: #b91c1c;
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 760px) {
  .model-picker-label {
    display: none;
  }

  .model-picker-control {
    max-width: 200px;
  }

  .model-picker-select {
    max-width: 150px;
  }
}
</style>
