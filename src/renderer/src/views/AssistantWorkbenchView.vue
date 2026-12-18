<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { NButton, NEmpty, NPopconfirm, NSelect, NTag, useMessage } from 'naive-ui';
import AgentChatWorkspace from '@/components/agent/AgentChatWorkspace.vue';
import { useProjectsStore } from '@/stores/projects';

const LAST_ASSISTANT_PROJECT_KEY = 'neuromark.assistant.projectId';

interface SessionItem {
  id: string;
  projectId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

interface WorkflowSnapshot {
  projectName?: string;
  steps?: Record<string, boolean>;
  counts?: Record<string, number>;
}

const route = useRoute();
const router = useRouter();
const message = useMessage();
const projectsStore = useProjectsStore();

const selectedProjectId = ref('');
const sessions = ref<SessionItem[]>([]);
const activeSessionId = ref('');
const workflow = ref<WorkflowSnapshot | null>(null);

const projectOptions = computed(() =>
  projectsStore.projects.map((p) => ({
    label: `${p.name}（${p.stats.importedPaperCount} 份）`,
    value: p.id,
  })),
);

const workflowItems = computed(() => {
  const s = workflow.value?.steps ?? {};
  const c = workflow.value?.counts ?? {};
  const pid = selectedProjectId.value;
  return [
    { key: 'models', label: '模型配置', done: Boolean(s.modelsReady), path: '/models', query: { tab: 'models' } },
    { key: 'papers', label: `答卷 (${c.papers ?? 0})`, done: Boolean(s.papersImported), path: `/workbench/${pid}`, query: { tab: 'papers' } },
    { key: 'roster', label: '名册识别', done: Boolean(s.rosterReady), path: `/workbench/${pid}`, query: { tab: 'roster' } },
    { key: 'omr', label: '选择题', done: Boolean(s.omrConfigured), path: `/workbench/${pid}`, query: { tab: 'omr' } },
    { key: 'regions', label: '主观题框选', done: Boolean(s.regionsDrawn), path: `/workbench/${pid}`, query: { tab: 'workspace' } },
    { key: 'config', label: `细则 (${c.questions ?? 0})`, done: Boolean(s.questionsConfigured), path: `/workbench/${pid}`, query: { tab: 'config' } },
    { key: 'graded', label: `批阅 (${c.graded ?? 0})`, done: Boolean(s.gradedAny), path: `/workbench/${pid}`, query: { tab: 'trial' } },
    { key: 'review', label: `复核 (${c.reviewed ?? 0})`, done: Boolean(s.reviewedAny), path: `/workbench/${pid}`, query: { tab: 'results' } },
  ];
});

async function refreshProjectSidebar(): Promise<void> {
  if (!selectedProjectId.value) {
    sessions.value = [];
    activeSessionId.value = '';
    workflow.value = null;
    return;
  }
  try {
    const [list, wf] = await Promise.all([
      window.neuromark.agent.listSessions(selectedProjectId.value),
      window.neuromark.agent.getWorkflowStatus(selectedProjectId.value),
    ]);
    sessions.value = list;
    workflow.value = (wf.data as WorkflowSnapshot | undefined) ?? null;
    if (!list.some((s) => s.id === activeSessionId.value)) {
      activeSessionId.value = list[0]?.id ?? '';
    }
  } catch {
    // ignore refresh error
  }
}

watch(selectedProjectId, (pid) => {
  try {
    if (pid) window.localStorage.setItem(LAST_ASSISTANT_PROJECT_KEY, pid);
  } catch {
    // ignore
  }
  activeSessionId.value = '';
  void refreshProjectSidebar();
});

onMounted(async () => {
  await projectsStore.loadProjects();
  const fromQuery = typeof route.query.projectId === 'string' ? route.query.projectId : '';
  const stored = (() => {
    try {
      return window.localStorage.getItem(LAST_ASSISTANT_PROJECT_KEY) || '';
    } catch {
      return '';
    }
  })();
  const candidate = fromQuery || stored;
  if (candidate && projectsStore.projects.some((p) => p.id === candidate)) {
    selectedProjectId.value = candidate;
  } else if (projectsStore.projects.length === 1) {
    selectedProjectId.value = projectsStore.projects[0].id;
  }
});

async function handleNewSession(): Promise<void> {
  if (!selectedProjectId.value) return;
  const created = await window.neuromark.agent.createSession(selectedProjectId.value, '新对话');
  sessions.value.unshift(created);
  activeSessionId.value = created.id;
}

async function handleDeleteSession(id: string): Promise<void> {
  await window.neuromark.agent.deleteSession(id);
  sessions.value = sessions.value.filter((s) => s.id !== id);
  if (activeSessionId.value === id) {
    activeSessionId.value = sessions.value[0]?.id ?? '';
  }
  message.success('已删除对话。');
}

function goCreateProject(): void {
  void router.push('/projects');
}

function jumpStep(item: { path: string; query: Record<string, string> }): void {
  void router.push({ path: item.path, query: item.query });
}
</script>

<template>
  <div class="assistant-page">
    <aside class="assistant-rail glass-panel">
      <div class="assistant-rail-block">
        <div class="assistant-rail-head">
          <span class="assistant-rail-label">当前阅卷项目</span>
          <n-button size="tiny" quaternary type="primary" @click="goCreateProject">
            去新建 →
          </n-button>
        </div>
        <n-select
          v-model:value="selectedProjectId"
          size="small"
          filterable
          placeholder="请先选择具体项目"
          :options="projectOptions"
        />
      </div>

      <div v-if="selectedProjectId" class="assistant-rail-block">
        <div class="assistant-rail-head">
          <span class="assistant-rail-label">流程状态（点击直达）</span>
        </div>
        <div class="assistant-steps-grid">
          <button
            v-for="item in workflowItems"
            :key="item.key"
            type="button"
            class="assistant-step-pill"
            :class="{ 'is-done': item.done }"
            @click="jumpStep(item)"
          >
            <span>{{ item.done ? '✓' : '○' }}</span>
            <span>{{ item.label }}</span>
          </button>
        </div>
      </div>

      <div v-if="selectedProjectId" class="assistant-rail-sessions">
        <div class="assistant-rail-head">
          <span class="assistant-rail-label">对话记录</span>
          <n-button size="tiny" secondary type="primary" @click="handleNewSession">
            + 新对话
          </n-button>
        </div>
        <div class="assistant-session-list">
          <div
            v-for="session in sessions"
            :key="session.id"
            class="assistant-session-item"
            :class="{ 'is-active': session.id === activeSessionId }"
            @click="activeSessionId = session.id"
          >
            <span class="assistant-session-title">{{ session.title }}</span>
            <n-popconfirm
              positive-text="删除"
              negative-text="取消"
              @positive-click="handleDeleteSession(session.id)"
            >
              <template #trigger>
                <button
                  type="button"
                  class="assistant-session-del"
                  @click.stop
                >
                  ×
                </button>
              </template>
              确定删除这条对话记录吗？
            </n-popconfirm>
          </div>
        </div>
      </div>
    </aside>

    <main class="assistant-main">
      <div v-if="!selectedProjectId" class="assistant-project-gate glass-panel">
        <div class="gate-title">请先选择一个阅卷项目</div>
        <p class="gate-desc">
          阅卷助手拥有所选项目的完整操作权限；绑定项目后再对话，可自动解析试卷/名册、配置细则、启动批阅与导出诊断卡。
        </p>

        <div v-if="projectsStore.projects.length" class="gate-project-grid">
          <button
            v-for="p in projectsStore.projects"
            :key="p.id"
            type="button"
            class="gate-project-card"
            @click="selectedProjectId = p.id"
          >
            <strong>{{ p.name }}</strong>
            <div class="gate-project-meta">
              <n-tag size="tiny" :bordered="false">
                答卷 {{ p.stats.importedPaperCount }} 份
              </n-tag>
              <n-tag size="tiny" :bordered="false" type="success">
                已批 {{ p.stats.gradedPaperCount }} 份
              </n-tag>
            </div>
          </button>
        </div>
        <n-empty v-else description="还没有阅卷项目" />

        <div class="gate-actions">
          <n-button type="primary" @click="goCreateProject">
            前往「阅卷项目」新建项目 →
          </n-button>
        </div>
      </div>

      <AgentChatWorkspace
        v-else
        :project-id="selectedProjectId"
        :session-id="activeSessionId"
        @session-created="
          (sid) => {
            activeSessionId = sid;
            void refreshProjectSidebar();
          }
        "
        @updated="refreshProjectSidebar"
      />
    </main>
  </div>
</template>

<style scoped>
.assistant-page {
  flex: 1 1 auto;
  display: grid;
  grid-template-columns: 264px minmax(0, 1fr);
  gap: 12px;
  height: 100%;
  min-height: 0;
  overflow: hidden;
}

.assistant-rail {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px;
  border-radius: 16px;
  min-height: 0;
  overflow: hidden;
}

.assistant-rail-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.assistant-rail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.assistant-rail-label {
  font-size: 12px;
  font-weight: 700;
  color: #475569;
}

.assistant-steps-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}

.assistant-step-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 5px 8px;
  border-radius: 8px;
  border: 1px solid rgba(15, 23, 42, 0.08);
  background: rgba(255, 255, 255, 0.8);
  color: #475569;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  text-align: left;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.assistant-step-pill.is-done {
  border-color: rgba(16, 185, 129, 0.3);
  background: rgba(16, 185, 129, 0.08);
  color: #047857;
}

.assistant-step-pill:hover {
  border-color: var(--accent-bright, #0e7a7c);
}

.assistant-rail-sessions {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.assistant-session-list {
  flex: 1;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.assistant-session-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 7px 10px;
  border-radius: 9px;
  font-size: 12.5px;
  color: #334155;
  cursor: pointer;
}

.assistant-session-item:hover {
  background: rgba(15, 23, 42, 0.05);
}

.assistant-session-item.is-active {
  background: var(--accent-soft, rgba(14, 122, 124, 0.12));
  color: var(--accent-ink, #0f5661);
  font-weight: 700;
}

.assistant-session-title {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.assistant-session-del {
  border: none;
  background: transparent;
  color: #94a3b8;
  font-size: 14px;
  cursor: pointer;
  padding: 0 4px;
}

.assistant-session-del:hover {
  color: #dc2626;
}

.assistant-main {
  min-width: 0;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.assistant-project-gate {
  height: 100%;
  border-radius: 16px;
  padding: 36px 28px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 16px;
  text-align: center;
}

.gate-title {
  font-size: 20px;
  font-weight: 800;
  color: #0f172a;
}

.gate-desc {
  margin: 0;
  max-width: 520px;
  font-size: 13px;
  line-height: 1.7;
  color: #64748b;
}

.gate-project-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
  gap: 10px;
  width: 100%;
  max-width: 720px;
  max-height: 300px;
  overflow: auto;
}

.gate-project-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid rgba(15, 23, 42, 0.1);
  background: rgba(255, 255, 255, 0.9);
  cursor: pointer;
  text-align: left;
  transition: all 0.15s ease;
}

.gate-project-card:hover {
  border-color: var(--accent-bright, #0e7a7c);
  transform: translateY(-1px);
}

.gate-project-meta {
  display: flex;
  gap: 6px;
}

@media (max-width: 960px) {
  .assistant-page {
    grid-template-columns: 1fr;
    height: auto;
  }
}
</style>
