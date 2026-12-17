<script setup lang="ts">
/**
 * 流程说明（/workflow，顶层导航第 4 项）：
 * 独立页面承载 WorkflowGuidePanel，带页面标题、返回项目 / 全局设置入口；
 * 复用 `.page-stack` 的间距与 `.shell-content` 的滚动，侧栏高亮由 NavSidebar 处理。
 */
import { useRouter } from 'vue-router';
import { NButton } from 'naive-ui';
import WorkflowGuidePanel from '@/components/settings/WorkflowGuidePanel.vue';

const router = useRouter();

function goProjects(): void {
  void router.push('/projects');
}

function goSettings(): void {
  void router.push('/settings');
}
</script>

<template>
  <div class="page-stack workflow-guide-page">
    <header class="glass-panel workflow-hero">
      <div class="hero-copy">
        <div class="eyebrow workflow-eyebrow">
          <span class="eyebrow-dot" aria-hidden="true" />
          流程说明
        </div>
        <h2 class="workflow-title">流程说明</h2>
        <p class="workflow-subtitle">
          推荐阅卷流程与功能说明：从项目设置到统计导出的 8 步，以及需复核、模型即用即选、长期记忆与自定义背景。
        </p>
      </div>
      <div class="hero-actions">
        <n-button size="small" secondary @click="goProjects">
          返回项目
        </n-button>
        <n-button size="small" quaternary @click="goSettings">
          全局设置
        </n-button>
      </div>
    </header>

    <WorkflowGuidePanel />
  </div>
</template>

<style scoped>
.workflow-guide-page {
  gap: 16px;
  padding-bottom: 24px;
  min-width: 0;
}

.workflow-hero {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px;
  padding: 22px 26px;
  min-width: 0;
}

.hero-copy {
  min-width: 0;
}

.workflow-eyebrow {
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

.workflow-title {
  margin: 5px 0 7px;
  color: #0f172a;
  font-size: 22px;
  font-weight: 800;
  letter-spacing: -0.02em;
  line-height: 1.25;
}

.workflow-subtitle {
  margin: 0;
  max-width: 720px;
  color: #64748b;
  font-size: 13px;
  line-height: 1.7;
}

.hero-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  flex: none;
}

@media (max-width: 860px) {
  .workflow-hero {
    align-items: flex-start;
    padding: 20px;
  }
}
</style>
