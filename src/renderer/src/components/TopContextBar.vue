<script setup lang="ts">
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import GlobalModelSwitcher from '@/components/models/GlobalModelSwitcher.vue';
import { useProjectsStore } from '@/stores/projects';
import { useTokenVisualizerStore } from '@/stores/token-visualizer';

const route = useRoute();
const projectsStore = useProjectsStore();
const visualizerStore = useTokenVisualizerStore();

const currentTitle = computed(() => {
  if (visualizerStore.enabled) {
    return '词流界面';
  }

  const name = String(route.name ?? 'projects');
  if (name === 'workbench') {
    const projectId = String(route.params.projectId ?? '');
    if (!projectId) {
      return '阅卷工作台';
    }
    const detail = projectsStore.detail;
    if (detail?.project.id === projectId) {
      return detail.project.name;
    }
    const project = projectsStore.projects.find((item) => item.id === projectId);
    return project?.name || '阅卷工作台';
  }
  if (name.startsWith('projects')) {
    return '阅卷项目';
  }
  if (name === 'models') {
    return '模型中心';
  }
  if (name === 'settings') {
    return '全局设置';
  }
  if (name === 'workflow-guide') {
    return '流程说明';
  }
  if (name === 'debug-panel') {
    return '调试面板';
  }
  return '阅流';
});
</script>

<template>
  <header class="top-bar glass-panel">
    <div class="top-bar-heading">
      <h1 class="top-title">{{ currentTitle }}</h1>
    </div>
    <div class="top-bar-actions">
      <GlobalModelSwitcher v-if="!visualizerStore.enabled" />
      <button
        v-if="visualizerStore.enabled"
        type="button"
        class="visualizer-exit"
        aria-label="返回工作台"
        @click="visualizerStore.toggle()"
      >
        返回工作台
      </button>
    </div>
  </header>
</template>

<style scoped>
.top-bar-heading {
  min-width: 0;
}

.top-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.visualizer-exit {
  height: 34px;
  padding: 0 14px;
  color: #0f172a;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  background: rgba(255, 255, 255, 0.9);
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 999px;
  transition:
    background-color 0.18s ease,
    border-color 0.18s ease;
}

.visualizer-exit:hover {
  background: #ffffff;
  border-color: rgba(var(--accent-rgb), 0.35);
}

.visualizer-exit:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
</style>
