<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  NAlert,
  NButton,
  NCard,
  NEmpty,
  NPopconfirm,
  NSpin,
  NTabPane,
  NTabs,
  NTag,
  useMessage,
} from 'naive-ui';
import type {
  ConnectionTestResult,
  ModelProfileView,
  ProviderView,
} from '@preload/contracts';
import ProviderEditorModal from '@/components/models/ProviderEditorModal.vue';
import ModelProfileEditorModal from '@/components/models/ModelProfileEditorModal.vue';
import ModelMonitorPanel from '@/components/models/ModelMonitorPanel.vue';
import UsagePanel from '@/components/models/UsagePanel.vue';
import LocalPaddleOcrCard from '@/components/wenyan/LocalPaddleOcrCard.vue';
import ResizeHandle from '@/components/common/ResizeHandle.vue';
import { useModelsStore } from '@/stores/models';
import { MODEL_AUTH_LABELS, MODEL_PROTOCOL_LABELS } from '@/utils/models';
import {
  formatProviderPricingSummary,
  isElectricityPricing,
} from '@/utils/llmUsage';
import { readStoredWidth } from '@/utils/resizable';

const modelsStore = useModelsStore();
const message = useMessage();
const route = useRoute();
const router = useRouter();

// 第九轮：页签顺序固定为 实时监控 / 模型与预设 / 用量与费用；实时监控是默认页签，
// 仅激活时才挂载并轮询（display-directive="if"）。`?tab=monitor|models|usage` 支持深链，
// 缺省 / 未知 tab 一律回退实时监控。
type ModelsTab = 'monitor' | 'models' | 'local-ocr' | 'usage';
const MODELS_TABS: ModelsTab[] = ['monitor', 'models', 'local-ocr', 'usage'];
const MODELS_TAB_ITEMS: Array<{ key: ModelsTab; label: string }> = [
  { key: 'monitor', label: '实时监控' },
  { key: 'models', label: '模型与预设' },
  { key: 'local-ocr', label: '本地 OCR' },
  { key: 'usage', label: '用量与费用' },
];
const DEFAULT_MODELS_TAB: ModelsTab = 'monitor';
const topBarMounted = ref(false);

function rawTabValue(value: unknown): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === 'string' ? raw : '';
}

function normalizeTab(value: unknown): ModelsTab {
  const raw = rawTabValue(value);
  return (MODELS_TABS as string[]).includes(raw) ? (raw as ModelsTab) : DEFAULT_MODELS_TAB;
}

const activeTab = ref<ModelsTab>(normalizeTab(route.query.tab));

// 深链 / 前进后退：跟随 `?tab=` 切换；无效值回退实时监控并规范化地址栏（保留其它 query）。
watch(
  () => route.query.tab,
  (raw) => {
    const tab = normalizeTab(raw);
    activeTab.value = tab;
    if (raw !== undefined && raw !== tab) {
      void router.replace({ path: '/models', query: { ...route.query, tab } });
    }
  },
  { immediate: true },
);

// 手动切页签：用 replace 写回 `?tab=monitor|models|usage`（保留其它 query），
// afterEach 据此记录带页签的 lastLocation；从模型中心切走再回来仍停在同一个二级页签。
watch(activeTab, (tab) => {
  if (route.query.tab === tab) {
    return;
  }
  void router.replace({ path: '/models', query: { ...route.query, tab } });
});

// 第八轮：供应商列表可拖拽调宽（默认 250 / 200–360，localStorage 持久化）。
const PROVIDER_WIDTH_STORAGE_KEY = 'neuromark.models.providerWidth';
const PROVIDER_DEFAULT_WIDTH = 250;
const providerWidth = ref(
  readStoredWidth({
    storageKey: PROVIDER_WIDTH_STORAGE_KEY,
    defaultWidth: PROVIDER_DEFAULT_WIDTH,
    min: 200,
    max: 360,
  }),
);

const selectedProviderId = ref('');
const providerModalShow = ref(false);
const editingProvider = ref<ProviderView | null>(null);
const profileModalShow = ref(false);
const editingProfile = ref<ModelProfileView | null>(null);
const fetchingModels = ref(false);
const testingProfileId = ref<string | null>(null);
const testResults = ref<Record<string, ConnectionTestResult>>({});

const providers = computed(() => modelsStore.providers);
const profiles = computed(() => modelsStore.profiles);
const selectedProvider = computed(
  () => providers.value.find((item) => item.id === selectedProviderId.value) ?? null,
);
const selectedProfiles = computed(() =>
  profiles.value.filter((item) => item.providerId === selectedProviderId.value),
);

watch(
  () => providers.value.map((item) => item.id),
  (ids) => {
    if (!ids.includes(selectedProviderId.value)) {
      selectedProviderId.value = ids[0] ?? '';
    }
  },
  { immediate: true },
);

onMounted(async () => {
  await modelsStore.bootstrap();
  if (!selectedProviderId.value && providers.value.length) {
    selectedProviderId.value = providers.value[0].id;
  }
});

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function openAddProvider() {
  editingProvider.value = null;
  providerModalShow.value = true;
}

function openEditProvider(provider: ProviderView) {
  editingProvider.value = provider;
  providerModalShow.value = true;
}

function openAddProfile() {
  editingProfile.value = null;
  profileModalShow.value = true;
}

function openEditProfile(profile: ModelProfileView) {
  editingProfile.value = profile;
  profileModalShow.value = true;
}

async function fetchModels() {
  if (!selectedProvider.value) {
    return;
  }
  fetchingModels.value = true;
  try {
    const catalog = await modelsStore.fetchRemoteModels(selectedProvider.value.id);
    if (catalog.models.length) {
      message.success(`已拉取到 ${catalog.models.length} 个模型。`);
    } else {
      message.info('服务返回了模型列表，但暂时没有可用模型。');
    }
  } catch (error) {
    message.error(errorText(error, '拉取模型列表失败。'));
  } finally {
    fetchingModels.value = false;
  }
}

async function deleteProvider(provider: ProviderView) {
  try {
    await modelsStore.deleteProvider(provider.id);
    message.success('供应商已删除。');
  } catch (error) {
    message.error(errorText(error, '删除供应商失败。'));
  }
}

async function deleteProfile(profile: ModelProfileView) {
  try {
    await modelsStore.deleteProfile(profile.id);
    delete testResults.value[profile.id];
    message.success('模型预设已删除。');
  } catch (error) {
    message.error(errorText(error, '删除模型预设失败。'));
  }
}

async function testProfile(profile: ModelProfileView) {
  testingProfileId.value = profile.id;
  try {
    const result = await modelsStore.testProfile(profile.id);
    testResults.value = { ...testResults.value, [profile.id]: result };
    if (result.ok) {
      message.success(`${profile.alias} 连接成功，耗时 ${result.latencyMs} ms。`);
    } else {
      message.error(`连接失败：${result.message}`);
    }
  } catch (error) {
    message.error(errorText(error, '连接测试失败。'));
  } finally {
    testingProfileId.value = null;
  }
}

/** 供应商列表里的短计费标记：按 Token = 已设价格；电费 = 电费估算。 */
function providerPricingShort(pricing: ProviderView['pricing']): string {
  if (!pricing) {
    return '未设价格';
  }
  return isElectricityPricing(pricing) ? '电费估算' : '已设价格';
}

/**
 * 供应商详情里的费用估算摘要：Token 模式保持原文案；电费模式显示
 * `电费估算：0.60 元/度 × 160W`；未设价格不改。
 */
function providerPricingSummary(pricing: ProviderView['pricing']): string {
  if (!pricing) {
    return '费用估算：未设价格';
  }
  if (isElectricityPricing(pricing)) {
    return formatProviderPricingSummary(pricing);
  }
  return `费用估算：${pricing.currency} 已设价格`;
}

onMounted(() => {
  topBarMounted.value = true;
});
</script>

<template>
  <div class="models-page">
    <Teleport v-if="topBarMounted" to="#top-bar-center">
      <nav class="top-bar-nav" aria-label="模型中心导航">
        <button
          v-for="item in MODELS_TAB_ITEMS"
          :key="item.key"
          type="button"
          class="top-bar-tab"
          :class="{ 'is-active': activeTab === item.key }"
          @click="activeTab = item.key"
        >
          {{ item.label }}
        </button>
      </nav>
    </Teleport>

    <Teleport v-if="topBarMounted" to="#top-bar-right">
      <n-button
        v-if="activeTab === 'models'"
        size="small"
        type="primary"
        @click="openAddProvider"
      >
        + 添加供应商
      </n-button>
    </Teleport>

    <div v-if="activeTab === 'monitor'" class="page-scroll-body">
      <ModelMonitorPanel />
    </div>

    <div v-else-if="activeTab === 'models'" class="models-tab-locked">
        <n-alert
          v-for="notice in modelsStore.snapshot?.notices ?? []"
          :key="notice.code + notice.message"
          type="warning"
          :show-icon="true"
        >
          {{ notice.message }}
        </n-alert>

        <div v-if="modelsStore.loading && !modelsStore.snapshot" class="models-loading">
          <n-spin size="medium" />
        </div>

        <template v-else>
          <div class="models-picker-hint">
            <span class="models-picker-hint-badge">即用即选</span>
            <span class="models-picker-hint-copy">
              在各功能旁下拉直接切换模型，支持按题单独覆盖。
            </span>
          </div>

          <div v-if="!providers.length" class="models-empty">
            <n-empty description="还没有模型供应商">
              <template #extra>
                <n-button type="primary" @click="openAddProvider">添加第一个供应商</n-button>
              </template>
            </n-empty>
          </div>

          <div
            v-else
            class="models-layout"
            :style="{ '--models-provider-w': `${providerWidth}px` }"
          >
            <n-card class="surface-card provider-panel" size="small" title="供应商">
              <div class="provider-list">
                <button
                  v-for="provider in providers"
                  :key="provider.id"
                  type="button"
                  class="provider-item"
                  :class="{ active: provider.id === selectedProviderId }"
                  @click="selectedProviderId = provider.id"
                >
                  <div class="provider-item-head">
                    <span class="provider-name">{{ provider.name }}</span>
                    <n-tag size="small" :bordered="false" round>
                      {{ MODEL_PROTOCOL_LABELS[provider.protocol] }}
                    </n-tag>
                  </div>
                  <div class="provider-url">{{ provider.baseUrl }}</div>
                  <div class="provider-meta">
                    {{ provider.hasApiKey ? 'API Key 已配置' : '未配置 API Key' }}
                    · 已拉取 {{ provider.models.length }} 个模型
                    · {{ providerPricingShort(provider.pricing) }}
                  </div>
                  <!-- 第八轮：电费计费的供应商在卡片上直接展示电价 × 平均功耗。 -->
                  <div
                    v-if="provider.pricing && isElectricityPricing(provider.pricing)"
                    class="provider-credit"
                  >
                    {{ formatProviderPricingSummary(provider.pricing) }}
                  </div>
                </button>
              </div>
            </n-card>

            <div class="models-provider-resize">
              <ResizeHandle
                v-model="providerWidth"
                :min="200"
                :max="360"
                :default-value="PROVIDER_DEFAULT_WIDTH"
                :storage-key="PROVIDER_WIDTH_STORAGE_KEY"
                panel-side="left"
                handle-key="models-provider"
                label="调整供应商列表宽度"
              />
            </div>

            <n-card
              v-if="selectedProvider"
              class="surface-card profiles-panel"
              size="small"
              :title="selectedProvider.name"
            >
              <template #header-extra>
                <div class="panel-actions">
                  <n-button
                    size="small"
                    secondary
                    :loading="fetchingModels"
                    @click="fetchModels"
                  >
                    拉取模型
                  </n-button>
                  <n-button size="small" secondary @click="openEditProvider(selectedProvider)">
                    编辑
                  </n-button>
                  <n-popconfirm
                    positive-text="删除"
                    negative-text="取消"
                    @positive-click="deleteProvider(selectedProvider)"
                  >
                    <template #trigger>
                      <n-button size="small" tertiary type="error">删除</n-button>
                    </template>
                    需先删除该供应商下的所有模型预设，确认继续？
                  </n-popconfirm>
                </div>
              </template>

              <div class="provider-summary">
                <n-tag size="small" :bordered="false" round>
                  {{ MODEL_PROTOCOL_LABELS[selectedProvider.protocol] }}
                </n-tag>
                <span>{{ selectedProvider.baseUrl }}</span>
                <span>鉴权：{{ MODEL_AUTH_LABELS[selectedProvider.authType] }}</span>
                <n-tag
                  size="small"
                  :bordered="false"
                  round
                  :type="selectedProvider.pricing ? 'success' : 'default'"
                >
                  {{ providerPricingSummary(selectedProvider.pricing) }}
                </n-tag>
                <span v-if="selectedProvider.modelsFetchedAt">
                  最近拉取：{{ new Date(selectedProvider.modelsFetchedAt).toLocaleString() }}
                </span>
              </div>

              <div class="profiles-heading">
                <div>
                  <div class="profiles-title">模型预设</div>
                  <div class="section-copy">
                    同一模型可建多张预设；附加 JSON 最后合并，优先级最高。
                  </div>
                </div>
                <n-button size="small" type="primary" @click="openAddProfile">
                  添加预设
                </n-button>
              </div>

              <div v-if="selectedProfiles.length" class="profile-grid">
                <n-card
                  v-for="profile in selectedProfiles"
                  :key="profile.id"
                  size="small"
                  class="profile-card"
                >
                  <div class="profile-card-head">
                    <div>
                      <div class="profile-alias">{{ profile.alias }}</div>
                      <div class="profile-model-id">{{ profile.modelId }}</div>
                    </div>
                  </div>

                  <div class="profile-metrics">
                    <span>上下文 {{ profile.contextLimit }}</span>
                    <span>并发 {{ profile.defaultConcurrency }}</span>
                    <span>超时 {{ Math.round(profile.timeoutMs / 1000) }}s</span>
                    <span>视觉 {{ profile.supportsVision ? '支持' : '不支持' }}</span>
                    <span>思考 {{ profile.reasoningEffort }}</span>
                    <span>
                      思考预算
                      {{
                        profile.reasoningBudgetTokens > 0
                          ? `${profile.reasoningBudgetTokens} tokens`
                          : '不限'
                      }}
                    </span>
                  </div>

                  <div class="profile-extra">
                    附加请求体：{{ Object.keys(profile.extraBody).length ? Object.keys(profile.extraBody).join('、') : '无' }}
                  </div>

                  <n-alert
                    v-if="testResults[profile.id]"
                    :type="testResults[profile.id].ok ? 'success' : 'error'"
                    :show-icon="false"
                    class="profile-test-result"
                  >
                    {{ testResults[profile.id].ok ? '连接成功' : '连接失败' }}：
                    {{ testResults[profile.id].message }}
                    （{{ testResults[profile.id].latencyMs }} ms）
                  </n-alert>

                  <div class="profile-card-actions">
                    <n-button
                      size="small"
                      secondary
                      :loading="testingProfileId === profile.id"
                      @click="testProfile(profile)"
                    >
                      测试连接
                    </n-button>
                    <n-button size="small" tertiary @click="openEditProfile(profile)">
                      编辑
                    </n-button>
                    <n-popconfirm
                      positive-text="删除"
                      negative-text="取消"
                      @positive-click="deleteProfile(profile)"
                    >
                      <template #trigger>
                        <n-button size="small" tertiary type="error">删除</n-button>
                      </template>
                      删除后不可恢复；若该预设正被功能使用，请先在功能旁下拉或顶栏「主判分」改选其他模型。
                    </n-popconfirm>
                  </div>
                </n-card>
              </div>
              <n-empty v-else description="这个供应商下还没有模型预设">
                <template #extra>
                  <n-button size="small" type="primary" secondary @click="openAddProfile">
                    添加模型预设
                  </n-button>
                </template>
              </n-empty>
            </n-card>
          </div>
        </template>
      </div>

      <div v-else-if="activeTab === 'local-ocr'" class="page-scroll-body">
        <LocalPaddleOcrCard />
      </div>

      <div v-else-if="activeTab === 'usage'" class="page-scroll-body">
        <UsagePanel />
      </div>

    <ProviderEditorModal
      v-model:show="providerModalShow"
      :provider="editingProvider"
    />
    <ModelProfileEditorModal
      v-if="selectedProvider"
      v-model:show="profileModalShow"
      :provider="selectedProvider"
      :profile="editingProfile"
    />
  </div>
</template>

<style scoped>
.models-page {
  --model-role-accent: var(--accent-bright);
  flex: 1 1 auto;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.models-tab-locked {
  flex: 1 1 auto;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 10px;
  overflow: hidden;
}

.models-loading {
  display: flex;
  justify-content: center;
  padding: 64px 0;
}

.models-empty {
  display: flex;
  justify-content: center;
  padding: 64px 0;
  background: rgba(255, 255, 255, 0.55);
  border: 1px dashed #cbd5e1;
  border-radius: 18px;
}

/* 第七轮：角色绑定移出模型中心，这里用一条短提示说明“即用即选”在哪里。 */
.models-picker-hint {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 10px;
  align-items: center;
  min-width: 0;
  padding: 9px 12px;
  margin-bottom: 12px;
  background: rgba(230, 246, 244, 0.62);
  border: 1px solid rgba(15, 139, 141, 0.14);
  border-radius: 13px;
}

.models-picker-hint-badge {
  display: inline-flex;
  flex: none;
  align-items: center;
  height: 21px;
  padding: 0 9px;
  color: var(--accent-ink, #0f5661);
  font-size: 11px;
  font-weight: 700;
  white-space: nowrap;
  background: #ffffff;
  border: 1px solid rgba(15, 139, 141, 0.2);
  border-radius: 999px;
}

.models-picker-hint-copy {
  min-width: 0;
  color: #475569;
  font-size: 11.5px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}

/* 两栏：供应商 + 模型预设（原第三栏“角色绑定”已移除，避免 1467 / 1052 留空）。
   第八轮：第一列宽度由拖拽手柄写入 --models-provider-w（默认 250 / 200–360）。 */
.models-layout {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  height: 100%;
  display: grid;
  grid-template-columns: var(--models-provider-w, 250px) minmax(0, 1fr);
  gap: 14px;
  align-items: stretch;
  overflow: hidden;
}

.provider-panel,
.profiles-panel {
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.provider-panel :deep(.n-card__content),
.profiles-panel :deep(.n-card__content) {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
}

/* 拖拽手柄叠在两栏之间的 16px 间隙里；不占网格列，避免影响布局宽度。 */
.models-provider-resize {
  position: absolute;
  top: 8px;
  bottom: 8px;
  left: calc(var(--models-provider-w, 250px) + 2px);
  width: 12px;
  max-height: 420px;
}

.models-provider-resize :deep(.resize-handle) {
  height: 100%;
}

.provider-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.provider-item {
  width: 100%;
  padding: 12px;
  color: inherit;
  text-align: left;
  cursor: pointer;
  background: rgba(255, 255, 255, 0.55);
  border: 1px solid transparent;
  border-radius: 14px;
  transition: border-color 0.18s ease, background 0.18s ease;
}

.provider-item:hover {
  border-color: #99f6e4;
}

.provider-item.active {
  background: #ecfdf8;
  border-color: var(--accent-bright);
  box-shadow: 0 0 0 2px rgba(var(--accent-bright-rgb), 0.08);
}

.provider-item-head {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
  align-items: center;
  justify-content: space-between;
}

.provider-item-head :deep(.n-tag) {
  flex: none;
}

.provider-name {
  overflow: hidden;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.provider-url {
  margin-top: 6px;
  overflow: hidden;
  color: #6b7280;
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.provider-meta {
  margin-top: 4px;
  color: #6b7280;
  font-size: 12px;
}

.provider-credit {
  margin-top: 4px;
  color: var(--accent-ink, #0f5661);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.panel-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  justify-content: flex-end;
}

.provider-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 16px;
  align-items: center;
  margin-bottom: 18px;
  padding: 10px 12px;
  color: #4b5563;
  font-size: 12px;
  background: #f8fafc;
  border-radius: 12px;
}

/* 供应商列拖宽时，右侧预设栏可收缩而不产生横向溢出。 */
.profiles-panel {
  min-width: 0;
}

.provider-summary span {
  overflow-wrap: anywhere;
}

.profiles-heading {
  display: flex;
  gap: 16px;
  align-items: flex-start;
  justify-content: space-between;
  margin-bottom: 12px;
}

.profiles-title {
  margin-bottom: 4px;
  color: #1f2937;
  font-size: 15px;
  font-weight: 600;
}

.profile-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(260px, 100%), 1fr));
  gap: 12px;
}

.profile-card {
  border: 1px solid #e5e7eb;
}

.profile-card-head {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  justify-content: space-between;
  margin-bottom: 8px;
}

.profile-alias {
  font-size: 15px;
  font-weight: 650;
}

.profile-model-id {
  margin-top: 2px;
  color: #6b7280;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  word-break: break-all;
}

.profile-metrics {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 10px;
  color: #4b5563;
  font-size: 12px;
}

.profile-extra {
  margin-top: 8px;
  overflow: hidden;
  color: #6b7280;
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.profile-test-result {
  margin-top: 8px;
  font-size: 12px;
}

.profile-card-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}

/* 窄屏（含 1052 CSS）hero 由全局样式改为上下排布时，“添加供应商”不再拉满整行。 */
@media (max-width: 1200px) {
  .models-page .hero-panel :deep(.n-button) {
    align-self: flex-start;
  }
}

@media (max-width: 1180px) {
  .models-layout {
    gap: 12px;
  }

  .models-provider-resize {
    left: calc(var(--models-provider-w, 250px) + 0px);
  }
}

@media (max-width: 820px) {
  .models-layout {
    grid-template-columns: 1fr;
  }

  .models-provider-resize {
    display: none;
  }
}
</style>
