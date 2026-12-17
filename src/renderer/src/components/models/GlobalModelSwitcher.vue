<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { NButton, NPopover, NSelect, useMessage } from 'naive-ui';
import type { ModelRole, StrataGatewayStatus } from '@preload/contracts';
import { useModelsStore } from '@/stores/models';
import {
  FOLLOW_PRIMARY_VALUE,
  MODEL_ROLE_META,
  MODEL_ROLE_ORDER,
  UNBOUND_VALUE,
  isLocalGatewayProvider,
  roleBindingSelectValue,
  roleSelectOptions,
} from '@/utils/models';

const router = useRouter();
const message = useMessage();
const modelsStore = useModelsStore();

const popoverShow = ref(false);

const primaryProfile = computed(() => modelsStore.primaryProfile);
const primaryProvider = computed(() =>
  modelsStore.providers.find(
    (provider) => provider.id === primaryProfile.value?.providerId,
  ),
);
const primaryLabel = computed(() => primaryProfile.value?.alias || '未配置');
const primaryTitle = computed(() => {
  if (!primaryProfile.value) {
    return '主判分模型尚未配置，点击打开模型中心';
  }
  return `${primaryProfile.value.alias} · ${primaryProvider.value?.name ?? ''}`;
});

// 本机网关：优先主判分绑定的供应商（若是本机地址），否则第一个本机网关。
// 旧本机网关数据与 localhost 地址都由 isLocalGatewayProvider 识别。
const localGatewayProvider = computed(() => {
  const primaryProviderId = primaryProfile.value?.providerId;
  const selected = modelsStore.providers.find(
    (provider) => provider.id === primaryProviderId,
  );
  if (selected && isLocalGatewayProvider(selected)) {
    return selected;
  }
  return modelsStore.providers.find((provider) =>
    isLocalGatewayProvider(provider),
  );
});

const gatewayStatus = computed<StrataGatewayStatus | null>(() => {
  if (!localGatewayProvider.value) {
    return null;
  }
  return (
    modelsStore.statuses.find(
      (item) => item.providerId === localGatewayProvider.value?.id,
    ) ?? null
  );
});

const gatewayDotClass = computed(() => {
  if (!gatewayStatus.value?.reachable) {
    return 'gateway-dot--off';
  }
  return gatewayStatus.value.loadedModel
    ? 'gateway-dot--on'
    : 'gateway-dot--idle';
});

const gatewayText = computed(() => {
  const status = gatewayStatus.value;
  if (!status) {
    return '本机网关检测中';
  }
  if (!status.reachable) {
    return '本机网关未连接';
  }
  if (!status.loadedModel) {
    return '模型未加载';
  }
  const profile = modelsStore.profiles.find(
    (item) => item.modelId === status.loadedModel,
  );
  return profile ? `已加载 ${profile.alias}` : `已加载 ${status.loadedModel}`;
});

const gatewaySpeed = computed(() =>
  gatewayStatus.value?.tokPerSecond == null
    ? '—'
    : `${gatewayStatus.value.tokPerSecond.toFixed(1)} tok/s`,
);

const gatewayActiveSlots = computed(() => {
  const slots = gatewayStatus.value?.activeSlots ?? [];
  if (slots.length) {
    return slots.map((role) => MODEL_ROLE_META[role].label).join(' / ');
  }
  if (
    gatewayStatus.value?.reachable &&
    ['generating', 'reading'].includes(gatewayStatus.value.activityState ?? '')
  ) {
    return '生成中（无本应用活跃槽位）';
  }
  return '空闲';
});

onMounted(() => {
  void modelsStore.bootstrap();
});

function options(role: ModelRole) {
  return roleSelectOptions(
    modelsStore.providers,
    modelsStore.profiles,
    role,
  );
}

function value(role: ModelRole): string {
  return roleBindingSelectValue(
    role,
    modelsStore.bindings?.[role]?.profileId ?? null,
  );
}

async function changeRole(role: ModelRole, rawValue: unknown) {
  const nextValue = typeof rawValue === 'string' ? rawValue : '';
  const profileId =
    nextValue === FOLLOW_PRIMARY_VALUE ||
    nextValue === UNBOUND_VALUE ||
    !nextValue
      ? null
      : nextValue;
  try {
    await modelsStore.setRoleBinding(role, profileId);
    message.success(`${MODEL_ROLE_META[role].label} 已切换，对下一次任务生效。`);
  } catch (error) {
    message.error(error instanceof Error ? error.message : '切换模型失败。');
    await modelsStore.loadState();
  }
}

function openModelCenter() {
  popoverShow.value = false;
  // 模型中心默认落在「实时监控」；切换 / 配置模型预设直达「模型与预设」。
  void router.push({ path: '/models', query: { tab: 'models' } });
}

function openUsage() {
  popoverShow.value = false;
  void router.push({ path: '/models', query: { tab: 'usage' } });
}
</script>

<template>
  <n-popover
    v-model:show="popoverShow"
    trigger="click"
    placement="bottom-end"
    :width="390"
    style="padding: 0"
  >
    <template #trigger>
      <button
        type="button"
        class="model-pill"
        :class="{ 'model-pill--unbound': !primaryProfile }"
        :title="primaryTitle"
        :aria-label="primaryProfile ? '切换主判分模型' : '配置主判分模型'"
        aria-haspopup="dialog"
        :aria-expanded="popoverShow"
      >
        <span
          class="model-pill-dot"
          :class="primaryProfile ? 'model-pill-dot--on' : 'model-pill-dot--off'"
          aria-hidden="true"
        />
        <span class="model-pill-role">主判分</span>
        <span class="model-pill-sep" aria-hidden="true">·</span>
        <span class="model-pill-name">{{ primaryLabel }}</span>
        <svg
          class="model-pill-chevron"
          width="12"
          height="12"
          viewBox="0 0 12 12"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M2.5 4.25L6 7.75L9.5 4.25"
            stroke="currentColor"
            stroke-width="1.75"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </button>
    </template>

    <div class="model-switch-panel">
      <div class="model-switch-head">
        <div>
          <div class="model-switch-title">模型与预设</div>
          <div class="model-switch-subtitle">切换只对下一次任务生效</div>
        </div>
      </div>

      <div v-if="!modelsStore.profiles.length" class="model-switch-empty">
        <div class="model-switch-empty-title">还没有可用的模型预设</div>
        <div class="model-switch-empty-copy">
          先到模型中心添加供应商与预设；各功能旁也可即用即选。
        </div>
        <n-button size="small" type="primary" block @click="openModelCenter">
          打开模型中心
        </n-button>
      </div>

      <template v-else>
        <div
          v-for="role in MODEL_ROLE_ORDER"
          :key="role"
          class="model-switch-row"
        >
          <div class="model-switch-row-head">
            <span class="model-switch-role">{{ MODEL_ROLE_META[role].label }}</span>
          </div>
          <n-select
            size="small"
            :value="value(role)"
            :options="options(role)"
            @update:value="(next: unknown) => changeRole(role, next)"
          />
        </div>
      </template>

      <div v-if="localGatewayProvider" class="gateway-block">
        <div class="gateway-block-head">
          <span class="gateway-block-title">本机网关</span>
          <span class="gateway-block-name">{{ localGatewayProvider.name }}</span>
        </div>
        <div class="gateway-status-row">
          <span class="gateway-dot" :class="gatewayDotClass" aria-hidden="true" />
          <span class="gateway-status-text">{{ gatewayText }}</span>
          <span class="gateway-status-speed">{{ gatewaySpeed }}</span>
        </div>
        <div class="gateway-meta">
          活跃槽位：{{ gatewayActiveSlots }}
          <template v-if="gatewayStatus?.error">
            · {{ gatewayStatus.error }}
          </template>
        </div>
      </div>

      <div class="model-switch-footer">
        <n-button
          size="small"
          :type="primaryProfile ? 'default' : 'primary'"
          :secondary="Boolean(primaryProfile)"
          block
          @click="openModelCenter"
        >
          {{ primaryProfile ? '打开模型中心' : '打开模型中心配置主判分' }}
        </n-button>
        <n-button size="small" tertiary block @click="openUsage">
          用量与费用
        </n-button>
      </div>
    </div>
  </n-popover>
</template>

<style scoped>
.model-pill {
  display: inline-flex;
  gap: 7px;
  align-items: center;
  max-width: 300px;
  height: 34px;
  padding: 0 10px;
  color: #0f172a;
  cursor: pointer;
  background: rgba(255, 255, 255, 0.9);
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 999px;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.06);
  transition:
    background-color 0.18s ease,
    border-color 0.18s ease;
}

.model-pill:hover {
  background: #ffffff;
  border-color: rgba(var(--accent-rgb), 0.35);
}

.model-pill:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.model-pill--unbound {
  color: #92400e;
  background: #fffbeb;
  border-color: rgba(180, 83, 9, 0.28);
}

.model-pill--unbound:hover {
  background: #fff7e0;
  border-color: rgba(180, 83, 9, 0.45);
}

.model-pill-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
}

.model-pill-dot--on {
  background: #059669;
  box-shadow: 0 0 0 3px rgba(5, 150, 105, 0.12);
}

.model-pill-dot--off {
  background: #d97706;
  box-shadow: 0 0 0 3px rgba(217, 119, 6, 0.14);
}

.model-pill-role {
  flex: none;
  color: #475569;
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
}

.model-pill--unbound .model-pill-role {
  color: #92400e;
}

.model-pill-sep {
  flex: none;
  color: #94a3b8;
  font-size: 12px;
  line-height: 1;
}

.model-pill--unbound .model-pill-sep {
  color: #b45309;
}

.model-pill-name {
  min-width: 0;
  max-width: 180px;
  overflow: hidden;
  font-size: 13px;
  font-weight: 600;
  line-height: 1;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.model-pill-chevron {
  flex: none;
  color: #475569;
}

.model-pill--unbound .model-pill-chevron {
  color: #92400e;
}

.model-switch-panel {
  padding: 14px 14px 12px;
}

.model-switch-head {
  margin-bottom: 10px;
}

.model-switch-title {
  color: #0f172a;
  font-size: 14px;
  font-weight: 650;
}

.model-switch-subtitle {
  margin-top: 2px;
  color: #64748b;
  font-size: 12px;
}

.model-switch-empty {
  padding: 12px;
  margin-bottom: 4px;
  background: #fffbeb;
  border: 1px solid rgba(180, 83, 9, 0.18);
  border-radius: 12px;
}

.model-switch-empty-title {
  color: #92400e;
  font-size: 13px;
  font-weight: 600;
}

.model-switch-empty-copy {
  margin: 4px 0 10px;
  color: #7c4a12;
  font-size: 12px;
  line-height: 1.55;
}

.model-switch-row {
  padding: 9px 0;
  border-top: 1px solid #f1f5f9;
}

.model-switch-row-head {
  margin-bottom: 5px;
}

.model-switch-role {
  display: block;
  color: #1e293b;
  font-size: 12px;
  font-weight: 600;
}

.gateway-block {
  padding: 10px 0 4px;
  margin-top: 4px;
  border-top: 1px solid #f1f5f9;
}

.gateway-block-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.gateway-block-title {
  color: #1e293b;
  font-size: 12px;
  font-weight: 600;
}

.gateway-block-name {
  overflow: hidden;
  color: #64748b;
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.gateway-status-row {
  display: flex;
  gap: 7px;
  align-items: center;
  color: #1e293b;
  font-size: 12px;
}

.gateway-dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
}

.gateway-dot--on {
  background: #059669;
}

.gateway-dot--idle {
  background: #d97706;
}

.gateway-dot--off {
  background: #94a3b8;
}

.gateway-status-text {
  min-width: 0;
  overflow: hidden;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.gateway-status-speed {
  flex: none;
  margin-left: auto;
  color: #475569;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.gateway-meta {
  margin-top: 5px;
  color: #64748b;
  font-size: 11px;
  line-height: 1.5;
  word-break: break-word;
}

.model-switch-footer {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 8px;
  padding-top: 10px;
  margin-top: 8px;
  border-top: 1px solid #f1f5f9;
}

.model-switch-footer :deep(.n-button) {
  min-width: 0;
}
</style>
