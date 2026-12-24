<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import ResizeHandle from '@/components/common/ResizeHandle.vue';
import { lastLocationFor, sectionForPath } from '@/utils/lastLocation';
import { readStoredWidth } from '@/utils/resizable';

const NAV_COLLAPSED_KEY = 'neuromark.nav.collapsed';
const NAV_WIDTH_KEY = 'neuromark.nav.width';
const NAV_WIDTH_DEFAULT = 320;
const NAV_WIDTH_MIN = 240;
const NAV_WIDTH_MAX = 440;

const route = useRoute();
const router = useRouter();
const navCollapsed = ref(false);
/** 展开态导航宽度（收起仍是固定 74px 图标轨道）；持久化在 localStorage。 */
const navWidth = ref(
  readStoredWidth({
    storageKey: NAV_WIDTH_KEY,
    defaultWidth: NAV_WIDTH_DEFAULT,
    min: NAV_WIDTH_MIN,
    max: NAV_WIDTH_MAX,
  }),
);

interface NavItem {
  key: string;
  label: string;
  subtitle: string;
  path: string;
  icon: string;
}

// 顶级菜单顺序：流程说明 / 阅卷助手 / 阅卷项目 / 模型中心 / 全局设置。
const navItems: NavItem[] = [
  {
    key: 'workflow',
    label: '流程说明',
    subtitle: '推荐阅卷流程与功能说明',
    path: '/workflow',
    icon: 'M7 4.5h7.6L18.5 8.4V19a1.5 1.5 0 0 1-1.5 1.5H7A1.5 1.5 0 0 1 5.5 19V6A1.5 1.5 0 0 1 7 4.5ZM14.4 4.7V8.6h3.9M8.7 11.4h6.6M8.7 14.5h6.6M8.7 17.6h4.2',
  },
  {
    key: 'assistant',
    label: '阅卷助手',
    subtitle: '全权限 AI 阅卷工作台',
    path: '/assistant',
    icon: 'M12 3.5a8.5 8.5 0 0 1 7.6 12.3l1.1 3.7-3.7-1.1A8.5 8.5 0 1 1 12 3.5ZM9 11h6M9 14.2h4',
  },
  {
    key: 'projects',
    label: '阅卷项目',
    subtitle: '考试项目与阅卷工作台',
    path: '/projects',
    icon: 'M3.5 7.5A2 2 0 0 1 5.5 5.5h3.2l1.6 1.8h8.2a2 2 0 0 1 2 2v7.2a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7.5Z',
  },
  {
    key: 'models',
    label: '模型中心',
    subtitle: '供应商、预设、本地 OCR 与监控',
    path: '/models',
    icon: 'M7 8.5h10M7 12h10M7 15.5h6M5 5.5h14a1.5 1.5 0 0 1 1.5 1.5v10a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 17V7A1.5 1.5 0 0 1 5 5.5Z',
  },
  {
    key: 'settings',
    label: '全局设置',
    subtitle: '接口、外观、提示词与关于',
    path: '/settings',
    icon: 'M4 7h9M17 7h3M4 17h3M11 17h9M4 12h4M12 12h8M13 5v4M7 10v4M17 15v4',
  },
];

const visibleNavItems = computed<NavItem[]>(() => navItems);

const activeKey = computed(() => {
  const routeNames = route.matched
    .map((item) => item.name)
    .filter((name): name is string => typeof name === 'string');

  if (routeNames.some((name) => name.startsWith('projects') || name === 'workbench')) {
    return 'projects';
  }

  if (routeNames.includes('models')) {
    return 'models';
  }

  if (routeNames.includes('settings')) {
    return 'settings';
  }

  if (routeNames.includes('workflow-guide') || route.path.startsWith('/workflow')) {
    return 'workflow';
  }

  if (routeNames.includes('assistant') || route.path.startsWith('/assistant')) {
    return 'assistant';
  }

  return String(route.name ?? 'projects');
});

/**
 * 顶级导航落点（第九轮「记住上次位置」）：
 * - 阅卷项目：当前已在阅卷项目区域（项目列表 / 工作台）内 → 回项目列表 `/projects`；
 *   从模型中心 / 全局设置 / 流程说明返回 → 回到上次停留的阅卷项目位置（工作台项目 + `?tab=` 页签）；
 * - 模型中心 / 全局设置：回到各自上次位置（含 `?tab=` 子页签）；无记录时用默认入口；
 * - 流程说明：固定 `/workflow`；调试面板：固定 `/debug`。
 * 每次落点的 fullPath 由 router.afterEach 写入 `@/utils/lastLocation`。
 */
function navTarget(item: NavItem): string {
  if (item.key === 'workflow') {
    return '/workflow';
  }
  if (item.key === 'assistant') {
    return lastLocationFor('assistant', '/assistant');
  }
  if (item.key === 'projects') {
    if (sectionForPath(route.path) === 'projects') {
      return '/projects';
    }
    return lastLocationFor('projects', '/projects');
  }
  if (item.key === 'models') {
    return lastLocationFor('models', '/models');
  }
  if (item.key === 'settings') {
    return lastLocationFor('settings', '/settings');
  }
  return item.path;
}

function go(item: NavItem): void {
  void router.push(navTarget(item));
}

function applyNavCollapsed(value: boolean): void {
  navCollapsed.value = value;
  document.documentElement.classList.toggle('nav-collapsed', value);
}

function toggleNavCollapsed(): void {
  const next = !navCollapsed.value;
  applyNavCollapsed(next);
  try {
    window.localStorage.setItem(NAV_COLLAPSED_KEY, next ? '1' : '0');
  } catch {
    // localStorage 不可用时仅当前会话生效。
  }
}

onMounted(() => {
  applyNavWidth(navWidth.value);
  try {
    const stored = window.localStorage.getItem(NAV_COLLAPSED_KEY);
    if (stored === '1' || stored === '0') {
      applyNavCollapsed(stored === '1');
    } else {
      // 14 寸小屏（≤ 1440px）默认收起为图标轨道，把更多横向空间留给答题卡画布
      applyNavCollapsed(window.innerWidth <= 1440);
    }
  } catch {
    applyNavCollapsed(window.innerWidth <= 1440);
  }
});

function handleLogoClick() {
  void router.push('/projects');
}

/**
 * 把导航宽度同步到 <html> 的 --nav-w；scoped 样式在「未收起」时用它覆盖
 * --sidebar-width（内容区随 --sidebar-footprint 一起重排），收起时仍由
 * html.nav-collapsed 的 74px 规则接管。
 */
function applyNavWidth(value: number): void {
  document.documentElement.style.setProperty('--nav-w', `${value}px`);
}

watch(navWidth, applyNavWidth);

onBeforeUnmount(() => {
  document.documentElement.style.removeProperty('--nav-w');
});
</script>

<template>
  <div class="nav-shell">
    <aside
      class="nav-sidebar glass-panel"
      :class="{ 'is-collapsed': navCollapsed }"
      aria-label="主导航"
    >
      <div class="nav-sidebar-main">
        <div class="nav-top">
          <button
            class="brand-block brand-trigger"
            type="button"
            :aria-label="navCollapsed ? '阅流 · 返回项目' : undefined"
            @click="handleLogoClick"
          >
            <div class="brand-mark">
              <img class="brand-logo" src="@/assets/logo.png" alt="阅流 logo" />
            </div>
            <div class="brand-copy">
              <div class="brand-title">阅流</div>
              <div class="brand-subtitle">GradeFlow · AI 阅卷</div>
            </div>
          </button>
          <button
            type="button"
            class="nav-collapse-toggle"
            :aria-label="navCollapsed ? '展开侧栏' : '收起侧栏'"
            :aria-expanded="!navCollapsed"
            :title="navCollapsed ? '展开侧栏' : '收起侧栏'"
            @click="toggleNavCollapsed"
          >
            <svg
              viewBox="0 0 24 24"
              width="16"
              height="16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path v-if="navCollapsed" d="M9 6l6 6-6 6" />
              <path v-else d="M15 6l-6 6 6 6" />
            </svg>
          </button>
        </div>

        <nav class="nav-list" aria-label="主导航">
          <button
            v-for="item in visibleNavItems"
            :key="item.key"
            class="nav-card"
            :class="{ active: activeKey === item.key }"
            type="button"
            :aria-current="activeKey === item.key ? 'page' : undefined"
            :aria-label="navCollapsed ? item.label : undefined"
            :title="navCollapsed ? item.label : undefined"
            @click="go(item)"
          >
            <span class="nav-card-icon" aria-hidden="true">
              <svg
                viewBox="0 0 24 24"
                width="20"
                height="20"
                fill="none"
                stroke="currentColor"
                stroke-width="1.7"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path :d="item.icon" />
              </svg>
            </span>
            <span class="nav-card-copy">
              <span class="nav-card-title">{{ item.label }}</span>
              <span class="nav-card-subtitle">{{ item.subtitle }}</span>
            </span>
          </button>
        </nav>
      </div>
    </aside>

    <!-- 第 8 轮：展开态可拖拽调宽；收起为 74px 图标轨道时隐藏手柄。 -->
    <ResizeHandle
      v-if="!navCollapsed"
      v-model="navWidth"
      :min="240"
      :max="440"
      :default-value="320"
      storage-key="neuromark.nav.width"
      panel-side="left"
      handle-key="nav"
      label="调整导航栏宽度"
      :style="{
        position: 'absolute',
        top: 'var(--sidebar-margin-top)',
        bottom: 'var(--sidebar-bottom-gap)',
        left: 'calc(var(--sidebar-left) + var(--sidebar-width) - 6px)',
      }"
    />
  </div>
</template>

<style scoped>
/*
 * 导航栏调宽（第 8 轮）：
 * - 展开态：把拖拽得到的 --nav-w 同时用作侧栏宽度与全局 --sidebar-width，
 *   --sidebar-footprint / --sidebar-gap 由 global.css 计算，顶栏与内容区一起重排；
 * - 收起态：html.nav-collapsed 的 74px 规则不在 :not() 内，继续生效（手柄 v-if 隐藏）。
 */
:global(html:not(.nav-collapsed)) {
  --sidebar-width: var(--nav-w, 320px);
}

:global(html:not(.nav-collapsed) .nav-sidebar) {
  width: var(--nav-w, 320px);
}
</style>
