<script setup lang="ts">
/**
 * 全局设置 → 接口：只读概览阅流（GradeFlow）在模型中心的供应商 / 模型预设 /
 * 本机网关、四个角色的当前兜底绑定与项目数量。第七轮起模型中心不再提供角色绑定 UI：
 * 各功能旁的下拉菜单即用即选，未单独选择时跟随主判分；此处只读展示当前兜底绑定。
 * 所有编辑动作都跳转到模型中心，避免两处配置不一致；本机网关由本机地址自动识别。
 * 第九轮模型中心页签为「实时监控 / 模型与预设 / 用量与费用」：配置入口固定带
 * `?tab=models`，用量入口带 `?tab=usage`，避免落到默认的实时监控。
 */
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { NButton, NSpin } from 'naive-ui';
import type {
  ModelRole,
  ProviderView,
  StrataGatewayStatus,
} from '@preload/contracts';
import { useModelsStore } from '@/stores/models';
import {
  MODEL_ROLE_META,
  MODEL_ROLE_ORDER,
  isLocalGatewayProvider,
} from '@/utils/models';

const router = useRouter();
const modelsStore = useModelsStore();

const loading = ref(false);
const refreshing = ref(false);
const error = ref('');
const projectCount = ref<number | null>(null);
const projectsUnavailable = ref(false);

type RoleState = 'bound' | 'inherited' | 'unbound' | 'missing';

interface RoleOverview {
  role: ModelRole;
  label: string;
  state: RoleState;
  followsPrimary: boolean;
  alias: string;
  modelId: string;
  providerName: string;
  hint: string;
}

const providers = computed<ProviderView[]>(() => modelsStore.providers);
const profiles = computed(() => modelsStore.profiles);
const bindings = computed(() => modelsStore.bindings);
const statuses = computed<StrataGatewayStatus[]>(() => modelsStore.statuses);

const isUnconfigured = computed(
  () => providers.value.length === 0 && profiles.value.length === 0,
);

const roleOverviews = computed<RoleOverview[]>(() => {
  const bindingMap = bindings.value;
  const profileList = profiles.value;
  const providerList = providers.value;

  return MODEL_ROLE_ORDER.map((role) => {
    const meta = MODEL_ROLE_META[role];
    const binding = bindingMap?.[role] ?? null;
    const explicitProfileId = binding?.profileId ?? null;
    const effectiveProfileId = binding?.effectiveProfileId ?? explicitProfileId;
    const followsPrimary = role !== 'grader' && !explicitProfileId;
    const profile = effectiveProfileId
      ? profileList.find((item) => item.id === effectiveProfileId) ?? null
      : null;
    const provider = profile
      ? providerList.find((item) => item.id === profile.providerId) ?? null
      : null;

    let state: RoleState;
    if (profile) {
      state = followsPrimary ? 'inherited' : 'bound';
    } else if (explicitProfileId || effectiveProfileId) {
      state = 'missing';
    } else {
      state = 'unbound';
    }

    let hint = '';
    if (state === 'missing') {
      hint = '预设已失效；请在功能旁的下拉菜单重新选择。';
    } else if (state === 'unbound') {
      hint = followsPrimary
        ? '跟随主判分；主判分尚未配置。'
        : '主判分尚未选择；请在功能旁的下拉菜单即用即选。';
    }

    return {
      role,
      label: meta.label,
      state,
      followsPrimary,
      alias: profile?.alias ?? '',
      modelId: profile?.modelId ?? '',
      providerName: provider?.name ?? (profile ? '未知供应商' : ''),
      hint,
    };
  });
});

const boundRoleCount = computed(
  () =>
    roleOverviews.value.filter(
      (item) => item.state === 'bound' || item.state === 'inherited',
    ).length,
);

interface GatewayRow {
  provider: ProviderView;
  status: StrataGatewayStatus | null;
}

/** 本机地址（localhost / 127.0.0.1 / ::1）自动识别；旧本机网关数据继续兼容。 */
const localGatewayProviders = computed(() =>
  providers.value.filter((provider) => isLocalGatewayProvider(provider)),
);

const gatewayRows = computed<GatewayRow[]>(() =>
  localGatewayProviders.value.map((provider) => ({
    provider,
    status:
      statuses.value.find((item) => item.providerId === provider.id) ?? null,
  })),
);

function describeError(errorValue: unknown, fallback: string): string {
  return errorValue instanceof Error && errorValue.message.trim()
    ? errorValue.message
    : fallback;
}

async function loadProjectCount(): Promise<void> {
  try {
    const projects = await window.neuromark.projects.list();
    projectCount.value = projects.length;
    projectsUnavailable.value = false;
  } catch {
    projectCount.value = null;
    projectsUnavailable.value = true;
  }
}

async function loadOverview(): Promise<void> {
  if (loading.value) {
    return;
  }
  loading.value = true;
  error.value = '';
  try {
    await modelsStore.bootstrap();
  } catch (errorValue) {
    error.value = describeError(
      errorValue,
      '读取接口概览失败，请稍后重试。',
    );
  }
  await loadProjectCount();
  loading.value = false;
}

async function refreshOverview(): Promise<void> {
  if (refreshing.value) {
    return;
  }
  refreshing.value = true;
  error.value = '';
  try {
    await Promise.all([
      modelsStore.loadState(),
      modelsStore.refreshStatuses(),
    ]);
  } catch (errorValue) {
    error.value = describeError(
      errorValue,
      '刷新接口概览失败，请稍后重试。',
    );
  }
  await loadProjectCount();
  refreshing.value = false;
}

function gatewayDotClass(status: StrataGatewayStatus | null): string {
  if (!status?.reachable) {
    return 'gateway-dot--off';
  }
  return status.loadedModel ? 'gateway-dot--on' : 'gateway-dot--idle';
}

function gatewayStateLabel(status: StrataGatewayStatus | null): string {
  if (!status) {
    return '未检测';
  }
  return status.reachable ? '可用' : '不可用';
}

function gatewayModelLabel(status: StrataGatewayStatus | null): string {
  if (!status) {
    return '—';
  }
  if (!status.reachable) {
    return '未连接';
  }
  return status.loadedModel || status.gatewayActiveModel || '未加载模型';
}

function gatewaySpeedLabel(status: StrataGatewayStatus | null): string {
  if (!status || !status.reachable || status.tokPerSecond == null) {
    return '—';
  }
  return `${status.tokPerSecond.toFixed(1)} tok/s`;
}

function gatewaySlotsLabel(status: StrataGatewayStatus | null): string {
  if (!status || !status.reachable) {
    return '—';
  }
  const slots = status.activeSlots ?? [];
  if (slots.length) {
    return slots.map((role) => MODEL_ROLE_META[role]?.label ?? role).join(' / ');
  }
  if (['generating', 'reading'].includes(status.activityState ?? '')) {
    return '生成中';
  }
  return '空闲';
}

function gatewayQueueLabel(status: StrataGatewayStatus | null): string {
  if (!status || !status.reachable) {
    return '—';
  }
  return `排队 ${status.queued ?? 0}`;
}

function gatewayTimeLabel(status: StrataGatewayStatus | null): string {
  if (!status?.polledAt) {
    return '';
  }
  const date = new Date(status.polledAt);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return `${date.toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  })} 更新`;
}

function go(target: 'models' | 'usage' | 'projects'): void {
  if (target === 'usage') {
    void router.push({ path: '/models', query: { tab: 'usage' } });
    return;
  }
  if (target === 'models') {
    // 模型中心默认落在「实时监控」；配置供应商 / 预设要直达「模型与预设」。
    void router.push({ path: '/models', query: { tab: 'models' } });
    return;
  }
  void router.push('/projects');
}

onMounted(() => {
  void loadOverview();
});
</script>

<template>
  <div class="settings-interface">
    <div class="interface-notice" role="note">
      <span class="notice-mark" aria-hidden="true">i</span>
      <p>阅流的供应商、密钥、网关、用量与实时监控都在模型中心；模型在各功能旁即用即选，这里只读。</p>
    </div>

    <div class="interface-toolbar">
      <div class="toolbar-copy">
        <h3 class="card-title">接口与模型</h3>
        <p class="card-copy">只读概览阅流当前绑定与本机网关；模型在各功能旁即用即选。</p>
      </div>
      <div class="toolbar-actions">
        <n-button size="small" type="primary" @click="go('models')">
          打开模型中心
        </n-button>
        <n-button size="small" secondary @click="go('usage')">
          用量与费用
        </n-button>
        <n-button size="small" secondary @click="go('projects')">
          管理项目
        </n-button>
      </div>
    </div>

    <div v-if="error" class="interface-error" role="alert">
      <span class="interface-error-copy">{{ error }}</span>
      <n-button
        size="tiny"
        secondary
        :loading="refreshing"
        @click="refreshOverview"
      >
        重试
      </n-button>
    </div>

    <div
      v-if="!modelsStore.snapshot && !error"
      class="interface-loading glass-panel"
      role="status"
      aria-live="polite"
    >
      <n-spin size="small" />
      <span>正在读取接口概览…</span>
    </div>

    <div
      v-else-if="isUnconfigured && !error"
      class="interface-empty glass-panel"
    >
      <div class="empty-icon" aria-hidden="true">
        <svg
          viewBox="0 0 24 24"
          width="26"
          height="26"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M9 3v5" />
          <path d="M15 3v5" />
          <path d="M7 8h10v4a5 5 0 0 1-5 5 5 5 0 0 1-5-5V8Z" />
          <path d="M12 17v4" />
        </svg>
      </div>
      <div class="empty-copy">
        <h3 class="empty-title">还没有配置供应商与模型预设</h3>
        <p class="empty-desc">
          到模型中心添加供应商与模型预设；填写本机地址会自动识别为本地网关。
        </p>
        <div class="empty-actions">
          <n-button type="primary" @click="go('models')">
            去模型中心
          </n-button>
        </div>
      </div>
    </div>

    <div v-else-if="modelsStore.snapshot" class="interface-grid">
      <section
        class="glass-panel settings-card role-card"
        aria-labelledby="interface-roles-title"
      >
        <div class="card-head">
          <div>
            <h3 id="interface-roles-title" class="card-title">角色绑定</h3>
            <p class="card-copy">只读展示当前兜底绑定；未单独选择时跟随主判分。</p>
          </div>
          <span class="count-chip">{{ boundRoleCount }} / 4 可用</span>
        </div>

        <ul class="role-list">
          <li v-for="item in roleOverviews" :key="item.role" class="role-row">
            <div class="role-heading">
              <span class="role-name">{{ item.label }}</span>
              <span
                v-if="item.state !== 'bound'"
                class="role-state"
                :class="`role-state--${item.state}`"
              >
                {{
                  item.state === 'inherited'
                    ? '跟随主判分'
                    : item.state === 'missing'
                      ? '预设缺失'
                      : '未绑定'
                }}
              </span>
            </div>

            <div
              v-if="item.state === 'bound' || item.state === 'inherited'"
              class="role-binding"
            >
              <div class="role-binding-main">
                <span class="role-alias">{{ item.alias }}</span>
                <code class="role-model">{{ item.modelId }}</code>
              </div>
              <div class="role-binding-meta">
                <span>{{ item.providerName }}</span>
              </div>
            </div>
            <div v-else class="role-binding role-binding--empty">
              <span class="role-empty-hint">{{ item.hint }}</span>
            </div>
          </li>
        </ul>
      </section>

      <div class="interface-side">
        <section
          class="glass-panel settings-card gateway-card"
          aria-labelledby="interface-gateway-title"
        >
          <div class="card-head">
            <div>
              <h3 id="interface-gateway-title" class="card-title">本机网关</h3>
              <p class="card-copy">本地网关（本机地址自动识别）</p>
            </div>
            <n-button
              size="tiny"
              secondary
              :loading="refreshing"
              @click="refreshOverview"
            >
              刷新状态
            </n-button>
          </div>

          <div v-if="!gatewayRows.length" class="gateway-empty">
            <p>
              未识别到本机网关。到模型中心填写本机地址（如
              <code>http://127.0.0.1:8080/v1</code>）即可自动识别。
            </p>
            <n-button size="small" secondary @click="go('models')">
              去模型中心
            </n-button>
          </div>

          <ul v-else class="gateway-list">
            <li
              v-for="row in gatewayRows"
              :key="row.provider.id"
              class="gateway-row"
            >
              <div class="gateway-row-head">
                <span
                  class="gateway-dot"
                  :class="gatewayDotClass(row.status)"
                  aria-hidden="true"
                />
                <span class="gateway-name">{{ row.provider.name }}</span>
                <span class="gateway-state">{{ gatewayStateLabel(row.status) }}</span>
              </div>
              <p class="gateway-url">{{ row.provider.baseUrl }}</p>
              <dl class="gateway-meta-grid">
                <div class="gateway-meta-item">
                  <dt>已加载模型</dt>
                  <dd>{{ gatewayModelLabel(row.status) }}</dd>
                </div>
                <div class="gateway-meta-item">
                  <dt>生成速度</dt>
                  <dd>{{ gatewaySpeedLabel(row.status) }}</dd>
                </div>
                <div class="gateway-meta-item">
                  <dt>活跃槽位</dt>
                  <dd>{{ gatewaySlotsLabel(row.status) }}</dd>
                </div>
                <div class="gateway-meta-item">
                  <dt>排队 / 更新</dt>
                  <dd>
                    {{ gatewayQueueLabel(row.status) }}
                    <template v-if="gatewayTimeLabel(row.status)">
                      · {{ gatewayTimeLabel(row.status) }}
                    </template>
                  </dd>
                </div>
              </dl>
              <p v-if="row.status?.error" class="gateway-error" role="alert">
                {{ row.status.error }}
              </p>
              <p v-else-if="!row.status" class="gateway-hint">
                尚未获取到网关状态，可点右上角“刷新状态”。
              </p>
            </li>
          </ul>
        </section>

        <section
          class="glass-panel settings-card summary-card"
          aria-labelledby="interface-summary-title"
        >
          <div class="card-head">
            <div>
              <h3 id="interface-summary-title" class="card-title">模型中心概览</h3>
            </div>
          </div>
          <dl class="summary-grid">
            <div class="summary-item">
              <dt>供应商</dt>
              <dd>{{ providers.length }}</dd>
            </div>
            <div class="summary-item">
              <dt>模型预设</dt>
              <dd>{{ profiles.length }}</dd>
            </div>
            <div class="summary-item">
              <dt>项目</dt>
              <dd>{{ projectCount == null ? '—' : projectCount }}</dd>
            </div>
            <div class="summary-item">
              <dt>已绑定角色</dt>
              <dd>{{ boundRoleCount }} / 4</dd>
            </div>
          </dl>
          <p v-if="projectsUnavailable" class="summary-hint">
            未能读取项目数量。
          </p>
        </section>
      </div>
    </div>
  </div>
</template>

<style scoped>
.settings-interface {
  display: grid;
  gap: 12px;
  min-width: 0;
}

.interface-notice {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 9px 13px;
  color: var(--accent-ink, #0f5661);
  font-size: 12.5px;
  line-height: 1.6;
  background: var(--accent-soft, #e6f6f4);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.16);
  border-radius: 13px;
}

.interface-notice p {
  margin: 0;
}

.notice-mark {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 17px;
  height: 17px;
  margin-top: 1px;
  color: #ffffff;
  font-size: 12px;
  font-weight: 700;
  line-height: 1;
  background: var(--accent);
  border-radius: 50%;
}

.interface-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 10px;
  padding: 2px 4px 0;
}

.toolbar-copy {
  min-width: 0;
}

.toolbar-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.card-title {
  margin: 0;
  color: #0f172a;
  font-size: 15.5px;
  font-weight: 700;
  letter-spacing: -0.01em;
  line-height: 1.4;
}

.card-copy {
  margin: 4px 0 0;
  color: #64748b;
  font-size: 12.5px;
  line-height: 1.6;
}

.interface-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 9px 13px;
  color: #b42318;
  font-size: 13px;
  line-height: 1.6;
  background: rgba(239, 68, 68, 0.07);
  border: 1px solid rgba(220, 38, 38, 0.2);
  border-radius: 13px;
}

.interface-error-copy {
  min-width: 0;
  overflow-wrap: anywhere;
}

.interface-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  min-height: 220px;
  color: #64748b;
  font-size: 13px;
}

.interface-empty {
  display: flex;
  align-items: flex-start;
  gap: 16px;
  padding: 24px 26px;
}

.empty-icon {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 50px;
  height: 50px;
  color: var(--accent);
  background: var(--accent-soft, #e6f6f4);
  border-radius: 17px;
}

.empty-copy {
  min-width: 0;
}

.empty-title {
  margin: 2px 0 5px;
  color: #0f172a;
  font-size: 16px;
  font-weight: 700;
}

.empty-desc {
  margin: 0;
  max-width: 560px;
  color: #475569;
  font-size: 13px;
  line-height: 1.7;
}

.empty-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 14px;
}

.interface-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.45fr) minmax(0, 1fr);
  align-items: start;
  gap: 12px;
  min-width: 0;
}

.settings-card {
  min-width: 0;
  padding: 16px 18px;
}

.interface-side {
  display: grid;
  gap: 12px;
  min-width: 0;
}

.card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
}

.count-chip {
  flex: none;
  padding: 3px 9px;
  color: var(--accent-ink, #0f5661);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  white-space: nowrap;
  background: var(--accent-soft, #e6f6f4);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.14);
  border-radius: 999px;
}

/* 角色卡：2×2 卡片，用短标签 + 绑定块替代文字说明。 */
.role-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  margin: 12px 0 0;
  padding: 0;
  list-style: none;
}

.role-row {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 12px;
  background: rgba(248, 250, 252, 0.82);
  border: 1px solid rgba(148, 163, 184, 0.18);
  border-radius: 16px;
}

.role-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.role-name {
  color: #0f172a;
  font-size: 13.5px;
  font-weight: 700;
  line-height: 1.45;
}

.role-state {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.55;
  border-radius: 999px;
  white-space: nowrap;
}

.role-state--bound {
  color: var(--accent-ink, #0f5661);
  background: var(--accent-soft, #e6f6f4);
}

.role-state--inherited {
  color: #475569;
  background: rgba(148, 163, 184, 0.16);
}

.role-state--unbound {
  color: #92400e;
  background: rgba(245, 158, 11, 0.14);
}

.role-state--missing {
  color: #b42318;
  background: rgba(239, 68, 68, 0.1);
}

.role-desc {
  margin: -3px 0 0;
  color: #64748b;
  font-size: 12px;
  line-height: 1.5;
}

.role-binding {
  display: grid;
  gap: 4px;
  min-width: 0;
  padding: 8px 10px;
  background: #ffffff;
  border: 1px solid rgba(148, 163, 184, 0.18);
  border-radius: 12px;
}

.role-binding--empty {
  background: rgba(255, 255, 255, 0.55);
  border-style: dashed;
}

.role-binding-main {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 3px 7px;
  min-width: 0;
}

.role-alias {
  color: #0f172a;
  font-size: 13px;
  font-weight: 700;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.role-model {
  min-width: 0;
  padding: 1px 5px;
  color: #475569;
  font-family: 'SF Mono', 'JetBrains Mono', 'Consolas', monospace;
  font-size: 12px;
  line-height: 1.55;
  background: rgba(148, 163, 184, 0.12);
  border-radius: 5px;
  overflow-wrap: anywhere;
  word-break: break-all;
}

.role-binding-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px 5px;
  color: #64748b;
  font-size: 12px;
  line-height: 1.55;
}

.meta-sep {
  color: #94a3b8;
}

.role-empty-hint {
  color: #64748b;
  font-size: 12px;
  line-height: 1.6;
}

/* 本机网关 --------------------------------------------------------------- */
.gateway-list {
  display: grid;
  gap: 9px;
  margin: 11px 0 0;
  padding: 0;
  list-style: none;
}

.gateway-row {
  padding: 11px 12px;
  background: rgba(248, 250, 252, 0.82);
  border: 1px solid rgba(148, 163, 184, 0.18);
  border-radius: 15px;
}

.gateway-row-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
}

.gateway-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
}

.gateway-dot--on {
  background: #16a34a;
  box-shadow: 0 0 0 3px rgba(22, 163, 74, 0.14);
}

.gateway-dot--idle {
  background: #f59e0b;
  box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.14);
}

.gateway-dot--off {
  background: #94a3b8;
  box-shadow: 0 0 0 3px rgba(148, 163, 184, 0.16);
}

.gateway-name {
  color: #0f172a;
  font-size: 13px;
  font-weight: 700;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.gateway-state {
  margin-left: auto;
  color: #475569;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
}

.gateway-url {
  margin: 4px 0 0;
  color: #64748b;
  font-family: 'SF Mono', 'JetBrains Mono', 'Consolas', monospace;
  font-size: 12px;
  line-height: 1.55;
  overflow-wrap: anywhere;
  word-break: break-all;
}

.gateway-meta-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 7px 10px;
  margin: 9px 0 0;
}

.gateway-meta-item {
  min-width: 0;
}

.gateway-meta-item dt {
  color: #94a3b8;
  font-size: 12px;
  line-height: 1.5;
}

.gateway-meta-item dd {
  margin: 1px 0 0;
  color: #334155;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.gateway-error,
.gateway-hint {
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.gateway-error {
  color: #b42318;
}

.gateway-hint {
  color: #64748b;
}

.gateway-empty {
  margin-top: 11px;
  padding: 12px;
  background: rgba(248, 250, 252, 0.7);
  border: 1px dashed rgba(148, 163, 184, 0.34);
  border-radius: 15px;
}

.gateway-empty p {
  margin: 0 0 9px;
  color: #64748b;
  font-size: 12.5px;
  line-height: 1.65;
}

.gateway-empty code {
  padding: 0 5px;
  color: var(--accent-ink, #0f5661);
  font-family: 'SF Mono', 'JetBrains Mono', 'Consolas', monospace;
  font-size: 12px;
  background: var(--accent-soft, #e6f6f4);
  border-radius: 5px;
  overflow-wrap: anywhere;
  word-break: break-all;
}

.summary-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 9px;
  margin: 11px 0 0;
}

.summary-item {
  padding: 10px 11px;
  background: rgba(248, 250, 252, 0.82);
  border: 1px solid rgba(148, 163, 184, 0.16);
  border-radius: 13px;
}

.summary-item dt {
  color: #64748b;
  font-size: 12px;
  line-height: 1.5;
}

.summary-item dd {
  margin: 2px 0 0;
  color: #0f172a;
  font-size: 19px;
  font-weight: 700;
  line-height: 1.25;
  font-variant-numeric: tabular-nums;
}

.summary-hint {
  margin: 9px 0 0;
  color: #92400e;
  font-size: 12px;
  line-height: 1.6;
}

/* 外观主题（round）下的内部小卡片圆角。 */
:global(html[data-radius='round']) .role-row,
:global(html[data-radius='round']) .gateway-row,
:global(html[data-radius='round']) .gateway-empty {
  border-radius: 20px;
}

:global(html[data-radius='round']) .role-binding,
:global(html[data-radius='round']) .summary-item {
  border-radius: 16px;
}

/* 纯白简洁（plain）下的面板底色。 */
:global(html[data-surface='plain']) .role-row,
:global(html[data-surface='plain']) .role-binding,
:global(html[data-surface='plain']) .role-binding--empty,
:global(html[data-surface='plain']) .gateway-row,
:global(html[data-surface='plain']) .gateway-empty,
:global(html[data-surface='plain']) .summary-item {
  background: #ffffff;
}

@media (max-width: 1180px) {
  .interface-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (max-width: 860px) {
  .role-list {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (max-width: 560px) {
  .gateway-meta-grid,
  .summary-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .interface-empty {
    flex-direction: column;
    padding: 20px;
  }
}
</style>
