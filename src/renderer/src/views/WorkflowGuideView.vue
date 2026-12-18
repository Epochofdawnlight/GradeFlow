<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { NButton } from 'naive-ui';
import WorkflowGuidePanel from '@/components/settings/WorkflowGuidePanel.vue';

const router = useRouter();
const mounted = ref(false);

onMounted(() => {
  mounted.value = true;
});

function goAssistant(): void {
  void router.push('/assistant');
}

function goProjects(): void {
  void router.push('/projects');
}
</script>

<template>
  <div class="workflow-guide-page">
    <Teleport v-if="mounted" to="#top-bar-right">
      <n-button size="small" type="primary" secondary @click="goAssistant">
        打开阅卷助手
      </n-button>
      <n-button size="small" secondary @click="goProjects">
        进入阅卷项目
      </n-button>
    </Teleport>

    <div class="page-scroll-body">
      <WorkflowGuidePanel />
    </div>
  </div>
</template>

<style scoped>
.workflow-guide-page {
  flex: 1 1 auto;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
</style>
