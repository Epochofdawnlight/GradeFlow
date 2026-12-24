<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { NButton, NCard, NEmpty, useMessage } from 'naive-ui';
import type { CreateProjectInput, ProjectMeta } from '@preload/contracts';
import CreateProjectModal from '@/components/CreateProjectModal.vue';
import StatusPill from '@/components/StatusPill.vue';
import { useProjectsStore } from '@/stores/projects';

const router = useRouter();
const message = useMessage();
const projectsStore = useProjectsStore();

const showCreateModal = ref(false);
const creatingProject = ref(false);
const importingBundle = ref(false);
const mounted = ref(false);

async function handleImportBundle(): Promise<void> {
  if (importingBundle.value) return;
  importingBundle.value = true;
  try {
    const res = await window.neuromark.projects.importBundle();
    if (res.canceled || !res.project) return;
    await projectsStore.loadProjects();
    message.success(`已导入项目包「${res.project.name}」。`);
    router.push(`/workbench/${res.project.id}`);
  } catch (error) {
    message.error(error instanceof Error ? error.message : '导入项目包失败。');
  } finally {
    importingBundle.value = false;
  }
}

onMounted(() => {
  mounted.value = true;
  projectsStore.clearSelection();
});

async function handleCreateProject(payload: CreateProjectInput) {
  if (creatingProject.value) {
    return;
  }

  creatingProject.value = true;
  try {
    const validation = await projectsStore.validateCreateProject({
      name: payload.name,
      basePath: payload.basePath,
    });

    if (!validation.available) {
      message.error(validation.message || '当前目录下无法创建这个项目。');
      return;
    }

    const project = await projectsStore.createProject(payload);
    showCreateModal.value = false;
    message.success('项目已创建，正在进入项目工作台。');
    router.push(`/workbench/${project.id}`);
  } catch (error) {
    message.error(error instanceof Error ? error.message : '创建项目失败。');
  } finally {
    creatingProject.value = false;
  }
}

function openProject(projectId: string) {
  router.push(`/workbench/${projectId}`);
}

// 项目列表不再依赖旧后台任务 store（后台任务页随旧链路下线）；状态与摘要只从
// 项目统计推导，Wenyan 批阅任务进度在工作台内查看。
function getProjectSummary(project: ProjectMeta): string {
  return project.stats.lastTaskSummary || '尚未启动任务';
}

function getProjectStatus(project: ProjectMeta): string {
  const { importedPaperCount, scannedPaperCount, gradedPaperCount } =
    project.stats;

  if (importedPaperCount > 0 && gradedPaperCount >= importedPaperCount) {
    return 'completed';
  }

  if (gradedPaperCount > 0) {
    return 'running';
  }

  if (importedPaperCount > 0 && scannedPaperCount >= importedPaperCount) {
    return 'ready';
  }

  if (scannedPaperCount > 0) {
    return 'running';
  }

  return 'pending';
}
</script>

<template>
  <div class="projects-page">
    <Teleport v-if="mounted" to="#top-bar-right">
      <n-button
        size="small"
        secondary
        :loading="importingBundle"
        @click="handleImportBundle"
      >
        导入项目包 (.gfproj)
      </n-button>
      <n-button type="primary" size="small" @click="showCreateModal = true">
        + 新建项目
      </n-button>
    </Teleport>

    <div class="page-scroll-body">
      <section v-if="projectsStore.projects.length" class="project-grid">
        <article
          v-for="project in projectsStore.projects"
          :key="project.id"
          class="project-card"
          tabindex="0"
          @click="openProject(project.id)"
          @keydown.enter.prevent="openProject(project.id)"
          @keydown.space.prevent="openProject(project.id)"
        >
          <div class="project-card-head">
            <h3>{{ project.name }}</h3>
            <StatusPill :value="getProjectStatus(project)" />
          </div>
          <div class="project-card-metrics">
            <span>{{ project.stats.importedPaperCount }} 套导入</span>
            <span>{{ project.stats.gradedPaperCount }} 套已批改</span>
          </div>
          <div class="project-card-footer">
            <span>平均分 {{ project.stats.averageScore }}</span>
            <span>{{ getProjectSummary(project) }}</span>
          </div>
        </article>
      </section>

      <n-card v-else class="surface-card projects-empty-state">
        <n-empty description="还没有项目，先创建一个阅卷项目。">
          <template #extra>
            <n-button type="primary" @click="showCreateModal = true">
              新建项目
            </n-button>
          </template>
        </n-empty>
      </n-card>
    </div>

    <CreateProjectModal
      :show="showCreateModal"
      :submitting="creatingProject"
      @close="showCreateModal = false"
      @submit="handleCreateProject"
    />
  </div>
</template>

<style scoped>
.projects-page {
  flex: 1 1 auto;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
</style>
