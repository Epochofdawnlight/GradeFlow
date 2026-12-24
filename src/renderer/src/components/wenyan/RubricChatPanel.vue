<script setup lang="ts">
/**
 * v0.6.0 统一收口：侧栏阅卷助手与顶级「阅卷助手」工作台共用同一套全权限
 * GlobalAgentService 与 AgentChatWorkspace，保留侧栏一边看题/试阅一边对话的体验。
 */
import { useRouter } from 'vue-router';
import { NButton } from 'naive-ui';
import type {
  WenyanAssistantEdits,
  WenyanRubricChatSuggestion,
} from '@preload/contracts';
import AgentChatWorkspace from '@/components/agent/AgentChatWorkspace.vue';

const props = defineProps<{
  projectId: string;
  disabled?: boolean;
  samplePaperIds?: string[];
}>();

const emit = defineEmits<{
  (
    event: 'apply-suggestions',
    suggestions: WenyanRubricChatSuggestion[],
    edits?: WenyanAssistantEdits | null,
  ): void;
  (event: 'updated'): void;
}>();

const router = useRouter();

function openFullWorkbench(): void {
  void router.push({ path: '/assistant', query: { projectId: props.projectId } });
}
</script>

<template>
  <div class="unified-sidebar-agent">
    <div class="unified-sidebar-head">
      <span class="unified-sidebar-title">阅卷助手（全权限）</span>
      <n-button size="tiny" quaternary type="primary" @click="openFullWorkbench">
        独立工作台 →
      </n-button>
    </div>
    <div class="unified-sidebar-body">
      <AgentChatWorkspace
        :project-id="projectId"
        compact
        @updated="emit('updated')"
      />
    </div>
  </div>
</template>

<style scoped>
.unified-sidebar-agent {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  gap: 6px;
}

.unified-sidebar-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 4px;
}

.unified-sidebar-title {
  font-size: 13px;
  font-weight: 800;
  color: #0f172a;
}

.unified-sidebar-body {
  flex: 1;
  min-height: 0;
}
</style>
