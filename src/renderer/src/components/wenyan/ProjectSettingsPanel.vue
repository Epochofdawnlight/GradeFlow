<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  NButton,
  NCard,
  NForm,
  NFormItem,
  NInput,
  NInputNumber,
  NPopconfirm,
  NTag,
  useMessage,
} from 'naive-ui';
import type { ProjectMeta, ProjectSettings } from '@preload/contracts';
import { useProjectsStore } from '@/stores/projects';

const props = withDefaults(
  defineProps<{
    projectId: string;
    projectName?: string;
    deleting?: boolean;
  }>(),
  {
    projectName: '',
    deleting: false,
  },
);

const emit = defineEmits<{
  (event: 'delete-project'): void;
}>();

const message = useMessage();
const projectsStore = useProjectsStore();

// 说明：旧版的“图像细节 / 扫描裕度 / 跳过扫描 / 扫描后处理 / 绘制批阅区域”
// 已不再影响阅流链路（图片直接使用原图），因此不在本页展示；保存时仍会
// 通过 {...current.settings} 保留这些旧字段，避免破坏旧项目数据。
interface SettingsDraft {
  gradingConcurrency: number;
}

function emptySettingsDraft(): SettingsDraft {
  return {
    gradingConcurrency: 1,
  };
}

const project = computed<ProjectMeta | null>(
  () =>
    (projectsStore.detail?.project.id === props.projectId
      ? projectsStore.detail.project
      : null) ??
    projectsStore.projects.find((item) => item.id === props.projectId) ??
    null,
);
const currentProjectName = computed(
  () => project.value?.name || props.projectName || '当前项目',
);

const projectNameDraft = ref('');
const settingsDraft = ref<SettingsDraft>(emptySettingsDraft());
const draftProjectId = ref('');
const saving = ref(false);
const exportingBundle = ref<'full' | 'template' | ''>('');

async function handleExportBundle(includePapers: boolean): Promise<void> {
  if (!props.projectId || exportingBundle.value) return;
  exportingBundle.value = includePapers ? 'full' : 'template';
  try {
    const res = await window.neuromark.projects.exportBundle(props.projectId, {
      includePapers,
    });
    if (res.canceled || !res.outputPath) return;
    message.success(
      `已导出${includePapers ? '完整项目包' : '轻量模板包'}（不含本机 API 密钥），可直接发给其他老师导入。`,
    );
  } catch (error) {
    message.error(error instanceof Error ? error.message : '导出项目包失败。');
  } finally {
    exportingBundle.value = '';
  }
}

const dirty = computed(() => {
  const current = project.value;
  if (!current) {
    return false;
  }
  const draft = settingsDraft.value;
  const settings = current.settings;
  return (
    projectNameDraft.value !== current.name ||
    draft.gradingConcurrency !== settings.gradingConcurrency
  );
});

function applyDraftFromProject(current: ProjectMeta | null): void {
  draftProjectId.value = current?.id ?? '';
  if (!current) {
    projectNameDraft.value = props.projectName;
    settingsDraft.value = emptySettingsDraft();
    return;
  }
  projectNameDraft.value = current.name;
  const settings = current.settings;
  settingsDraft.value = {
    gradingConcurrency: settings.gradingConcurrency ?? 1,
  };
}

watch(
  () => project.value,
  (next) => {
    if (!next) {
      applyDraftFromProject(null);
      return;
    }
    // Keep unsaved edits when the store refreshes for the same project; always
    // reset when the user switches to another project.
    if (
      draftProjectId.value !== next.id ||
      (!dirty.value && !saving.value)
    ) {
      applyDraftFromProject(next);
    }
  },
  { immediate: true, deep: true },
);

async function saveProjectSettings(): Promise<void> {
  const current = project.value;
  if (!current || saving.value) {
    return;
  }
  const nextName = projectNameDraft.value.trim();
  if (!nextName) {
    message.error('项目名称不能为空。');
    return;
  }
  const nameChanged = nextName !== current.name;
  // 保留旧字段（图像细节/扫描/预览/名册等）不被清空，仅回写本页展示的项目级字段。
  const nextSettings: ProjectSettings = {
    ...current.settings,
    gradingConcurrency: Math.max(
      1,
      Math.round(Number(settingsDraft.value.gradingConcurrency) || 1),
    ),
  };

  saving.value = true;
  try {
    if (nameChanged) {
      await projectsStore.updateProjectName(current.id, nextName);
    }
    await projectsStore.updateProjectSettings(current.id, nextSettings);
    await projectsStore.loadProjectDetail(current.id);
    applyDraftFromProject(project.value);
    message.success(
      nameChanged ? '项目名称和设置已保存。' : '项目设置已保存。',
    );
  } catch (error) {
    message.error(
      error instanceof Error ? error.message : '保存项目设置失败。',
    );
  } finally {
    saving.value = false;
  }
}

function requestDeleteProject(): void {
  if (!project.value || props.deleting) {
    return;
  }
  emit('delete-project');
}
</script>

<template>
  <div class="settings-panel">
    <n-card class="surface-card settings-card">
      <div class="settings-card-body">
        <div class="settings-section-head">
          <div>
            <div class="settings-section-title">项目级设置</div>
            <div class="settings-section-copy">
              仅作用于「{{ currentProjectName }}」。
            </div>
          </div>
          <n-tag
            v-if="dirty"
            round
            type="warning"
            :bordered="false"
            class="settings-dirty-tag"
          >
            有未保存修改
          </n-tag>
        </div>

        <n-form
          v-if="project"
          label-placement="top"
          class="settings-form"
          @submit.prevent="saveProjectSettings"
        >
          <n-form-item label="项目名称">
            <n-input
              v-model:value="projectNameDraft"
              placeholder="例如：第二章随堂练习"
            />
          </n-form-item>
          <div class="settings-grid">
            <n-form-item label="批阅并行数">
              <n-input-number
                v-model:value="settingsDraft.gradingConcurrency"
                :min="1"
                :max="8"
                class="settings-full-input"
              />
            </n-form-item>
          </div>

          <div class="settings-actions">
            <n-button
              type="primary"
              :loading="saving"
              :disabled="!dirty"
              @click="saveProjectSettings"
            >
              保存项目设置
            </n-button>
            <span class="settings-actions-hint">
              上限 8 并发；进行中任务沿用启动时配置
            </span>
          </div>
        </n-form>

        <div v-else class="settings-empty">
          未找到当前项目，请先在工作台顶部选择或新建考试项目。
        </div>
      </div>
    </n-card>

    <n-card class="surface-card settings-card">
      <div class="settings-card-body">
        <div class="settings-section-title">教师间协作 · 项目包传递（.gfproj）</div>
        <div class="settings-section-copy">
          把本项目一键打包发给同组老师（自动剔除 API 密钥）。完整包包含答卷原图与批阅结果；轻量模板包仅含评分细则、机读配置与名册，几十 KB 即可微信秒发。
        </div>
        <div class="settings-actions">
          <n-button
            size="small"
            type="primary"
            secondary
            :loading="exportingBundle === 'full'"
            :disabled="!project || Boolean(exportingBundle)"
            @click="handleExportBundle(true)"
          >
            导出完整项目包（含答卷）
          </n-button>
          <n-button
            size="small"
            secondary
            :loading="exportingBundle === 'template'"
            :disabled="!project || Boolean(exportingBundle)"
            @click="handleExportBundle(false)"
          >
            导出轻量模板包（仅细则/配置）
          </n-button>
        </div>
      </div>
    </n-card>

    <n-card class="surface-card settings-danger-card">
      <div class="settings-card-body">
        <div class="settings-section-title">危险操作</div>
        <div class="settings-section-copy">
          会同时删除项目目录与相关任务、结果记录，无法恢复。
        </div>
        <div class="settings-danger-actions">
          <n-popconfirm
            positive-text="确认删除"
            negative-text="取消"
            @positive-click="requestDeleteProject"
          >
            <template #trigger>
              <n-button type="error" :loading="deleting" :disabled="!project">
                删除当前项目
              </n-button>
            </template>
            确认彻底删除当前项目吗？项目文件与阅卷记录将被清空且无法恢复。
          </n-popconfirm>
        </div>
      </div>
    </n-card>
  </div>
</template>

<style scoped>
.settings-panel {
  display: grid;
  gap: 18px;
  min-width: 0;
}

.settings-card {
  min-width: 0;
}

.settings-card-body {
  display: grid;
  gap: 16px;
  min-width: 0;
}

.settings-section-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.settings-section-head > div:first-child {
  min-width: 0;
}

.settings-section-title {
  font-size: 20px;
  font-weight: 800;
  color: #0f172a;
  line-height: 1.35;
}

.settings-section-copy {
  margin-top: 4px;
  font-size: 13px;
  line-height: 1.7;
  color: #64748b;
  min-width: 0;
}

.settings-dirty-tag {
  flex-shrink: 0;
}

.settings-form {
  display: grid;
  gap: 16px;
}

.settings-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
  align-items: end;
  max-width: 420px;
}

.settings-full-input,
.settings-full-input.n-input-number,
.settings-full-input.n-base-selection {
  width: 100%;
}

.settings-note {
  display: grid;
  gap: 6px;
  padding: 12px 14px;
  border-radius: 14px;
  border: 1px solid var(--line);
  background: rgba(255, 255, 255, 0.7);
}

.settings-note p {
  margin: 0;
  font-size: 12px;
  line-height: 1.7;
  color: #5e7485;
}

.settings-note strong {
  font-weight: 700;
  color: #334155;
}

.settings-actions,
.settings-danger-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
}

.settings-actions-hint {
  font-size: 12px;
  line-height: 1.6;
  color: #94a3b8;
}

.settings-empty {
  padding: 24px 0;
  text-align: center;
  font-size: 13px;
  color: #94a3b8;
}

.settings-danger-card {
  border-color: rgba(208, 58, 82, 0.18);
}

@media (max-width: 900px) {
  .settings-grid {
    grid-template-columns: 1fr;
  }
}
</style>
