<script setup lang="ts">
/**
 * 全局设置（/settings）：
 * 接口 / 外观 / 提示词 / 关于本程序 四个 tab，默认「接口」；
 * 当前 tab 与 `route.query.tab` 双向同步，支持 `?tab=about` 等直达。
 *
 * 第九轮：统计口径移到「项目设置」（按项目单独设置），全局设置不再有统计口径；
 * 旧的 `?tab=analytics` 链接回退到「接口」并规范化地址栏。
 * 流程说明已升为顶层导航（`/workflow`）：旧深链 `?tab=workflow`（以及 `/settings/workflow`）
 * 会重定向到 `/workflow`；其余无效 tab 回退到「接口」并规范化地址栏。
 *
 * 页面级职责：读取全局设置（骨架 / 错误重试）、tab 路由同步、离开页面时回滚未保存的外观预览。
 * 「提示词」页签（`?tab=prompt`）由 PromptMemoryPanel 自行读取并管理提示词长期记忆；
 * 「关于本程序」页签（`?tab=about`）由 AboutPanel 自行读取版本 / 致谢 / 更新与反馈入口状态。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { NButton, NTabPane, NTabs } from 'naive-ui';
import AboutPanel from '@/components/settings/AboutPanel.vue';
import AppearanceSettingsPanel from '@/components/settings/AppearanceSettingsPanel.vue';
import InterfaceOverviewPanel from '@/components/settings/InterfaceOverviewPanel.vue';
import PromptMemoryPanel from '@/components/settings/PromptMemoryPanel.vue';
import { useAppSettingsStore } from '@/stores/app-settings';

type SettingsTab = 'interface' | 'appearance' | 'prompt' | 'about';

const SETTINGS_TABS: SettingsTab[] = [
  'interface',
  'appearance',
  'prompt',
  'about',
];
const SETTINGS_TAB_ITEMS: Array<{ key: SettingsTab; label: string }> = [
  { key: 'interface', label: '接口' },
  { key: 'appearance', label: '外观' },
  { key: 'prompt', label: '提示词' },
  { key: 'about', label: '关于本程序' },
];
const topBarMounted = ref(false);

const route = useRoute();
const router = useRouter();
const appSettingsStore = useAppSettingsStore();

function rawTabValue(value: unknown): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === 'string' ? raw : '';
}

function isWorkflowTab(value: unknown): boolean {
  return rawTabValue(value) === 'workflow';
}

/**
 * 合法 tab：interface / appearance / prompt / about；
 * 其余（含旧链接 `analytics`、空值、未知值）一律回退到「接口」。
 * 旧 `workflow` 由下面的 watcher 重定向到顶层 `/workflow`。
 */
function normalizeTab(value: unknown): SettingsTab {
  const raw = rawTabValue(value);
  return (SETTINGS_TABS as string[]).includes(raw)
    ? (raw as SettingsTab)
    : 'interface';
}

const activeTab = ref<SettingsTab>(normalizeTab(route.query.tab));

// 从其它页面 router.push('/settings?tab=about')、旧链接或前进后退时，跟随 query 切换。
watch(
  () => route.query.tab,
  (raw) => {
    if (isWorkflowTab(raw)) {
      // 流程说明已升为顶层页面：页内切到旧 query 也统一重定向。
      void router.replace({ path: '/workflow' });
      return;
    }
    const tab = normalizeTab(raw);
    activeTab.value = tab;
    if (raw !== undefined && raw !== tab) {
      // 无效值回退到接口，并规范化地址栏。
      void router.replace({ path: '/settings', query: { tab } });
    }
  },
  { immediate: true },
);

// 用户切换 tab 时写回 query；用 replace 避免污染历史记录。
watch(activeTab, (tab) => {
  if (normalizeTab(route.query.tab) === tab) {
    return;
  }
  void router.replace({ path: '/settings', query: { tab } });
});

const loading = computed(
  () => !appSettingsStore.loaded && !appSettingsStore.error,
);
const pageError = computed(() =>
  !appSettingsStore.loaded ? appSettingsStore.error ?? '' : '',
);
const hasUnsavedPreview = computed(() => appSettingsStore.hasUnsavedPreview);

onMounted(() => {
  topBarMounted.value = true;
  if (!appSettingsStore.loaded && !appSettingsStore.loading) {
    void appSettingsStore.load();
  }
});

onBeforeUnmount(() => {
  // 未保存的外观预览只属于设置页：离开时回滚到已保存外观，避免“看起来生效但未持久化”。
  if (appSettingsStore.previewAppearance) {
    appSettingsStore.clearPreview();
  }
});

async function retryLoad(): Promise<void> {
  await appSettingsStore.load(true);
}

function goProjects(): void {
  void router.push('/projects');
}

function openWorkflowGuide(): void {
  void router.push('/workflow');
}
</script>

<template>
  <div class="global-settings-page">
    <Teleport v-if="topBarMounted" to="#top-bar-center">
      <nav class="top-bar-nav" aria-label="全局设置导航">
        <button
          v-for="item in SETTINGS_TAB_ITEMS"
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
      <div v-if="hasUnsavedPreview" class="hero-preview-flag" role="status">
        <span class="hero-preview-dot" aria-hidden="true" />
        外观预览未保存
      </div>
      <n-button size="small" secondary @click="goProjects">
        返回项目
      </n-button>
    </Teleport>

    <div class="page-scroll-body">
      <div
        v-if="loading"
        class="settings-skeleton"
        role="status"
        aria-live="polite"
        aria-busy="true"
      >
        <div class="glass-panel skeleton-panel">
          <span class="skeleton-bar skeleton-bar--lg" aria-hidden="true" />
          <span class="skeleton-bar skeleton-bar--md" aria-hidden="true" />
          <div class="skeleton-cards" aria-hidden="true">
            <span class="skeleton-card" />
            <span class="skeleton-card" />
            <span class="skeleton-card" />
          </div>
        </div>
        <span class="sr-only">正在读取全局设置…</span>
      </div>

      <section
        v-else-if="pageError"
        class="glass-panel settings-error"
        role="alert"
      >
        <div class="error-icon" aria-hidden="true">!</div>
        <div class="error-copy">
          <h3 class="error-title">读取全局设置失败</h3>
          <p class="error-desc">
            {{ pageError }} 当前使用默认外观；可重试或先返回项目。
          </p>
          <div class="error-actions">
            <n-button
              type="primary"
              size="small"
              :loading="appSettingsStore.loading"
              @click="retryLoad"
            >
              重试
            </n-button>
          </div>
        </div>
      </section>

      <template v-else-if="appSettingsStore.loaded">
        <InterfaceOverviewPanel v-if="activeTab === 'interface'" />
        <AppearanceSettingsPanel v-else-if="activeTab === 'appearance'" />
        <PromptMemoryPanel v-else-if="activeTab === 'prompt'" />
        <AboutPanel v-else-if="activeTab === 'about'" />
      </template>
    </div>
  </div>
</template>

<style scoped>
.global-settings-page {
  flex: 1 1 auto;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  min-width: 0;
}

.settings-hero {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px;
  padding: 22px 26px;
}

.hero-copy {
  min-width: 0;
}

.settings-eyebrow {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  color: var(--accent-ink, #0f5661);
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.04em;
  line-height: 1.5;
}

.eyebrow-dot {
  width: 7px;
  height: 7px;
  background: var(--accent, #0e7a7c);
  border-radius: 50%;
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb, 14, 122, 124), 0.14);
}

.settings-title {
  margin: 5px 0 7px;
  color: #0f172a;
  font-size: 22px;
  font-weight: 800;
  letter-spacing: -0.02em;
  line-height: 1.25;
}

.settings-subtitle {
  margin: 0;
  max-width: 720px;
  color: #64748b;
  font-size: 13px;
  line-height: 1.7;
}

.hero-preview-flag {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  margin-top: 10px;
  padding: 4px 10px;
  color: #92400e;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.55;
  background: rgba(245, 158, 11, 0.14);
  border: 1px solid rgba(217, 119, 6, 0.22);
  border-radius: 999px;
}

.hero-preview-dot {
  width: 7px;
  height: 7px;
  background: #d97706;
  border-radius: 50%;
}

.hero-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  flex: none;
}

.settings-tabs {
  min-width: 0;
}

.settings-tabs :deep(.n-tabs-nav) {
  margin-bottom: 2px;
}

.settings-tabs :deep(.n-tab-pane) {
  padding-top: 14px;
}

/* 加载骨架 ---------------------------------------------------------------- */
.settings-skeleton {
  min-width: 0;
}

.skeleton-panel {
  display: grid;
  gap: 12px;
  padding: 22px 24px;
}

.skeleton-bar {
  display: block;
  height: 14px;
  background: rgba(148, 163, 184, 0.22);
  border-radius: 999px;
  animation: settings-shimmer 1.4s ease-in-out infinite;
}

.skeleton-bar--lg {
  width: min(280px, 56%);
  height: 22px;
}

.skeleton-bar--md {
  width: min(480px, 82%);
}

.skeleton-cards {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
  margin-top: 6px;
}

.skeleton-card {
  display: block;
  height: 112px;
  background: rgba(148, 163, 184, 0.14);
  border: 1px solid rgba(148, 163, 184, 0.14);
  border-radius: 16px;
  animation: settings-shimmer 1.4s ease-in-out infinite;
}

@keyframes settings-shimmer {
  0%,
  100% {
    opacity: 0.55;
  }

  50% {
    opacity: 1;
  }
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

/* 错误态 ------------------------------------------------------------------ */
.settings-error {
  display: flex;
  align-items: flex-start;
  gap: 16px;
  padding: 24px 26px;
}

.error-icon {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  color: #b42318;
  font-size: 20px;
  font-weight: 800;
  line-height: 1;
  background: rgba(239, 68, 68, 0.1);
  border-radius: 14px;
}

.error-copy {
  min-width: 0;
}

.error-title {
  margin: 2px 0 6px;
  color: #0f172a;
  font-size: 17px;
  font-weight: 700;
  line-height: 1.4;
}

.error-desc {
  margin: 0;
  max-width: 680px;
  color: #475569;
  font-size: 13px;
  line-height: 1.75;
  overflow-wrap: anywhere;
}

.error-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 14px;
}

@media (max-width: 860px) {
  .settings-hero {
    align-items: flex-start;
    padding: 20px;
  }

  .skeleton-cards {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
