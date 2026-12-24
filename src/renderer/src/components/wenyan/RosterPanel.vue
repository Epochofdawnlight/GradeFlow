<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useMessage } from 'naive-ui';
import {
  NButton,
  NEmpty,
  NInput,
  NPopconfirm,
  NSelect,
  NSwitch,
  NTag,
} from 'naive-ui';
import type { WenyanRosterState, WenyanRosterStudent } from '@preload/contracts';
import { useWenyanStore } from '@/stores/wenyan';
import { formatPaperDisplay } from '@/utils/paperDisplay';

const props = defineProps<{
  projectId: string;
  compact?: boolean;
}>();

const emit = defineEmits<{
  (event: 'go-workspace'): void;
}>();

const message = useMessage();
const wenyan = useWenyanStore();
const fileInput = ref<HTMLInputElement | null>(null);
const importing = ref(false);
const applying = ref(false);
const savingName = ref(false);
const nameDraft = ref('');
const choices = ref<Record<string, string>>({});
const processedPreviewSignature = ref('');
const showMatchedRows = ref(false);
const showAbsentList = ref(false);
const showRosterSettings = ref(false);
const rowKeyword = ref('');

const emptyRoster: WenyanRosterState = {
  rosters: [],
  activeRosterId: '',
  autoAdopt: false,
  students: [],
  preview: null,
};

const roster = computed<WenyanRosterState>(
  () => wenyan.state?.roster ?? emptyRoster,
);
const activeRoster = computed(
  () =>
    roster.value.rosters.find((item) => item.id === roster.value.activeRosterId) ??
    null,
);
const hasRoster = computed(() => roster.value.students.length > 0);
const previewRows = computed(() => roster.value.preview?.rows ?? []);
const rosterOptions = computed(() =>
  roster.value.rosters.map((item) => ({
    label: `${item.name}（${item.count} 人）`,
    value: item.id,
  })),
);
const studentOptions = computed(() =>
  roster.value.students.map((student) => ({
    label: [student.studentId, student.studentName, student.className]
      .filter(Boolean)
      .join(' · '),
    value: student.studentId,
  })),
);
const matchedCount = computed(
  () =>
    previewRows.value.filter(
      (row) =>
        row.status === '已关联' ||
        row.status.startsWith('学号匹配') ||
        row.status.startsWith('姓名匹配'),
    ).length,
);
const suspectCount = computed(() => roster.value.preview?.suspect ?? 0);
const ambiguousCount = computed(() => roster.value.preview?.ambiguous ?? 0);
const absentCount = computed(
  () => roster.value.preview?.absent?.length ?? 0,
);
function isMatchedRow(row: (typeof previewRows.value)[number]): boolean {
  return (
    row.status === '已关联' ||
    row.status.startsWith('学号匹配') ||
    row.status.startsWith('姓名匹配')
  );
}
const attentionRows = computed(() =>
  previewRows.value.filter((row) => !isMatchedRow(row)),
);
const visibleRows = computed(() => {
  const q = rowKeyword.value.trim().toLowerCase();
  const base =
    q || showMatchedRows.value ? previewRows.value : attentionRows.value;
  if (!q) return base;
  return base.filter((row) => {
    const code = (row.paperCode || '').toLowerCase();
    const cur = `${row.current.studentId || ''} ${row.current.studentName || ''} ${row.current.className || ''}`.toLowerCase();
    return code.includes(q) || cur.includes(q);
  });
});

function recommendedChoice(row: (typeof previewRows.value)[number]): string {
  const ids = new Set(roster.value.students.map((student) => student.studentId));
  if (row.linked && ids.has(row.current.studentId)) {
    return row.current.studentId;
  }
  if (row.suggested && ids.has(row.suggested)) {
    return row.suggested;
  }
  if (row.status === '学号匹配' && ids.has(row.current.studentId)) {
    return row.current.studentId;
  }
  return '';
}

function syncChoices(): void {
  const next: Record<string, string> = {};
  for (const row of previewRows.value) {
    next[row.paperId] = recommendedChoice(row);
  }
  choices.value = next;
}

function previewSignature(): string {
  return previewRows.value
    .map((row) =>
      [
        row.paperId,
        row.linked ? '1' : '0',
        row.suggested,
        row.status,
        row.current.studentId,
        row.current.studentName,
        row.current.className,
        (row.reasons || []).join('+'),
        (row.suggest?.reasons || []).join('+'),
        (row.candidates || []).map((item) => item.studentId).join(','),
      ].join('~'),
    )
    .join('|');
}

watch(
  previewSignature,
  (signature) => {
    if (signature === processedPreviewSignature.value) {
      return;
    }
    processedPreviewSignature.value = signature;
    syncChoices();
  },
  { immediate: true },
);

watch(
  () => [roster.value.activeRosterId, activeRoster.value?.name ?? ''].join('|'),
  () => {
    nameDraft.value = activeRoster.value?.name ?? '';
  },
  { immediate: true },
);

function statusType(
  status: string,
): 'success' | 'warning' | 'error' | 'default' {
  if (status === '学号匹配' || status === '已关联' || status === '姓名匹配') {
    return 'success';
  }
  // 学号精确/姓名自动命中但有 OCR 差异：仍按已匹配处理，但用 warning 提醒核对。
  if (status.startsWith('学号匹配·') || status.startsWith('姓名匹配·')) {
    return 'warning';
  }
  if (status === '答卷学号重复' || status === '姓名或班级不符') {
    return 'error';
  }
  if (status === '缺少学号') {
    return 'default';
  }
  return 'warning';
}

function displayCurrent(row: (typeof previewRows.value)[number]): string {
  const { studentId, studentName, className } = row.current;
  const parts = [studentId, studentName, className].filter(Boolean);
  return parts.length ? parts.join(' · ') : '未识别到身份';
}

function suggestText(row: (typeof previewRows.value)[number]): string {
  if (row.suggest) {
    const reasons = row.suggest.reasons?.length
      ? `（${row.suggest.reasons.join(' + ')}）`
      : '';
    return `${row.suggest.kind}命中${reasons} → ${row.suggest.studentId} ${row.suggest.studentName}`;
  }
  // 多候选/精确冲突：把候选及依据直接列出，减少人工逐条试错。
  // 干净的学号匹配不把精确命中本人当作“候选”展示，只显示依据。
  if (
    row.candidates?.length &&
    (row.status.startsWith('需核对') || row.status === '姓名或班级不符')
  ) {
    return `候选：${row.candidates
      .slice(0, 3)
      .map(
        (item) =>
          `${item.studentId} ${item.studentName}${item.reasons ? `（${item.reasons}）` : ''}`,
      )
      .join('；')}`;
  }
  if (row.reasons?.length) {
    return row.reasons.join(' + ');
  }
  return '';
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('文件读取失败'));
    reader.readAsDataURL(file);
  });
}

function pickRosterFile(): void {
  fileInput.value?.click();
}

defineExpose({ pickRosterFile });

async function handleFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) {
    return;
  }
  if (file.size > 10 * 1024 * 1024) {
    message.error('名册超过 10 MB，请仅保留学生信息列。');
    return;
  }
  if (importing.value) {
    return;
  }
  importing.value = true;
  try {
    const dataUrl = await readFileAsDataUrl(file);
    const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    const state = await wenyan.importRoster(props.projectId, {
      fileName: file.name,
      contentBase64: base64,
    });
    message.success(`名册已导入：${state.roster.students.length} 人。`);
  } catch (error) {
    message.error(
      `导入名册失败：${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    importing.value = false;
  }
}

async function handleActiveChange(value: string | null): Promise<void> {
  try {
    await wenyan.setRosterState(props.projectId, { rosterId: value ?? '' });
  } catch (error) {
    message.error(
      `切换名册失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function handleAutoAdopt(value: boolean): Promise<void> {
  try {
    await wenyan.setRosterState(props.projectId, { autoAdopt: value });
  } catch (error) {
    message.error(
      `保存自动采纳设置失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function handleRename(): Promise<void> {
  if (!activeRoster.value || savingName.value) {
    return;
  }
  const name = nameDraft.value.trim();
  if (!name) {
    message.warning('名册名称不能为空。');
    return;
  }
  if (name === activeRoster.value.name) {
    return;
  }
  savingName.value = true;
  try {
    await wenyan.renameRoster(props.projectId, activeRoster.value.id, name);
    message.success('名册名称已更新。');
  } catch (error) {
    message.error(
      `重命名失败：${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    savingName.value = false;
  }
}

async function handleDelete(): Promise<void> {
  if (!activeRoster.value) {
    return;
  }
  try {
    await wenyan.deleteRoster(props.projectId, activeRoster.value.id);
    message.success('已删除当前名册；已保存的答卷关联不会被删除。');
  } catch (error) {
    message.error(
      `删除名册失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function handleApply(): Promise<void> {
  if (applying.value || !previewRows.value.length) {
    return;
  }
  const payload = previewRows.value
    .map((row) => ({
      paperId: row.paperId,
      studentId: choices.value[row.paperId] ?? '',
    }))
    .filter((item) => Boolean(item.studentId));
  if (!payload.length) {
    message.warning('还没有选择要关联的学生。');
    return;
  }
  applying.value = true;
  try {
    const state = await wenyan.applyRoster(props.projectId, payload);
    const linked = state.roster.preview?.rows.filter((row) => row.linked).length ?? 0;
    message.success(`已保存 ${payload.length} 份答卷的名册关联（当前已关联 ${linked} 份）。`);
  } catch (error) {
    message.error(
      `保存名册关联失败：${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    applying.value = false;
  }
}

function absentLabel(student: WenyanRosterStudent): string {
  return [student.studentId, student.studentName, student.className]
    .filter(Boolean)
    .join(' · ');
}
</script>

<template>
  <div class="roster-panel" :class="{ 'is-compact': compact }">
    <div class="roster-toolbar glass-panel">
      <div class="roster-toolbar-copy">
        <div class="roster-title">
          学生名册
          <n-tag
            v-if="hasRoster"
            size="tiny"
            type="success"
            :bordered="false"
          >
            {{ roster.students.length }} 人
          </n-tag>
        </div>
        <div v-if="!hasRoster" class="roster-ready-hint roster-ready-hint-empty">
          导入 CSV / XLSX 或选择已有名册
        </div>
      </div>
      <div class="roster-actions">
        <input
          ref="fileInput"
          type="file"
          accept=".csv,.xlsx"
          class="roster-file-input"
          @change="handleFileChange"
        />
        <n-button
          size="tiny"
          type="primary"
          :loading="importing"
          @click="pickRosterFile"
        >
          导入名册
        </n-button>
        <n-button
          size="tiny"
          quaternary
          @click="showRosterSettings = !showRosterSettings"
        >
          {{ showRosterSettings ? '收起管理 ▴' : '管理 ▾' }}
        </n-button>
      </div>
    </div>

    <div class="roster-select-row">
      <n-select
        size="small"
        :value="roster.activeRosterId || null"
        :options="rosterOptions"
        placeholder="选择已有名册"
        :disabled="!roster.rosters.length"
        style="flex: 1; min-width: 0"
        @update:value="handleActiveChange"
      />
      <n-button
        v-if="hasRoster"
        size="small"
        secondary
        type="primary"
        @click="emit('go-workspace')"
      >
        去框题 →
      </n-button>
    </div>

    <div v-if="showRosterSettings && activeRoster" class="roster-library glass-panel">
      <div class="library-field library-name">
        <span class="field-label">名册名称</span>
        <div class="inline-name">
          <n-input
            v-model:value="nameDraft"
            size="small"
            :disabled="!activeRoster"
            :maxlength="60"
            placeholder="名册名称"
            style="flex: 1; min-width: 120px"
          />
          <n-button
            size="small"
            :loading="savingName"
            :disabled="!activeRoster || !nameDraft.trim() || nameDraft.trim() === activeRoster.name"
            @click="handleRename"
          >
            保存
          </n-button>
        </div>
      </div>
      <div class="library-field">
        <div class="auto-adopt">
          <n-switch
            size="small"
            :value="roster.autoAdopt"
            :disabled="!activeRoster"
            @update:value="handleAutoAdopt"
          />
          <span>高置信自动预选</span>
        </div>
        <n-popconfirm
          :disabled="!activeRoster"
          positive-text="删除"
          negative-text="取消"
          @positive-click="handleDelete"
        >
          <template #trigger>
            <n-button size="tiny" secondary type="error" :disabled="!activeRoster">
              删除名册
            </n-button>
          </template>
          删除当前名册？已保存的答卷关联不会删除，但本项目的当前名册会被清空。
        </n-popconfirm>
      </div>
    </div>

    <template v-if="activeRoster">
      <div class="roster-summary">
        <button
          type="button"
          class="roster-stat-btn"
          :class="{ 'is-active': showMatchedRows }"
          @click="showMatchedRows = !showMatchedRows"
        >
          ✓ 已匹配 {{ matchedCount }}
          <span class="stat-toggle">{{ showMatchedRows ? '收起' : '展开' }}</span>
        </button>
        <n-tag size="small" type="warning" :bordered="false">
          疑似 {{ suspectCount }}
        </n-tag>
        <n-tag size="small" type="warning" :bordered="false">
          需核对 {{ ambiguousCount }}
        </n-tag>
        <button
          type="button"
          class="roster-stat-btn"
          :class="{ 'is-active': showAbsentList }"
          @click="showAbsentList = !showAbsentList"
        >
          未出现 {{ absentCount }}
        </button>
      </div>

      <div v-if="previewRows.length" class="roster-filter-bar">
        <n-input
          v-model:value="rowKeyword"
          size="small"
          clearable
          placeholder="搜索卷号 / 姓名 / 学号…"
          style="flex: 1"
        />
        <n-button
          size="small"
          type="primary"
          :loading="applying"
          @click="handleApply"
        >
          保存关联
        </n-button>
      </div>

      <div v-if="previewRows.length" class="roster-table glass-panel">
        <template v-if="visibleRows.length">
          <div
            v-for="row in visibleRows"
            :key="row.paperId"
            class="roster-card-row"
          >
            <div class="roster-card-top">
              <div class="roster-paper" :title="row.paperCode">
                <span class="paper-code">{{
                  formatPaperDisplay(row.paperCode, row.linked ? row.current : null)
                }}</span>
                <n-tag size="tiny" :type="statusType(row.status)" :bordered="false">
                  {{ row.status }}
                </n-tag>
              </div>
              <span class="current-identity">{{ displayCurrent(row) }}</span>
            </div>
            <div v-if="suggestText(row)" class="suggest-text">
              建议：{{ suggestText(row) }}
            </div>
            <n-select
              size="small"
              filterable
              clearable
              :value="choices[row.paperId] || null"
              :options="studentOptions"
              placeholder="关联名册学生"
              style="width: 100%"
              @update:value="choices[row.paperId] = $event ?? ''"
            />
          </div>
        </template>
        <div v-else class="roster-collapsed-notice">
          <span v-if="rowKeyword.trim()">未找到匹配的答卷记录</span>
          <span v-else>
            全部 {{ matchedCount }} 份答卷均已正常匹配，无异常项。
          </span>
          <n-button
            v-if="!rowKeyword.trim() && matchedCount > 0"
            size="tiny"
            quaternary
            type="primary"
            @click="showMatchedRows = true"
          >
            展开全部 {{ previewRows.length }} 份 ▾
          </n-button>
        </div>
      </div>
      <n-empty
        v-else
        description="在左侧画布框选身份区并识别后，结果会自动与名册匹配。"
        class="canvas-empty"
      />

      <div v-if="showAbsentList" class="absent-card glass-panel">
        <div class="absent-head">
          <span class="absent-title">未出现在本场答卷中（{{ absentCount }} 人）</span>
          <n-button size="tiny" quaternary @click="showAbsentList = false">
            收起 ▴
          </n-button>
        </div>
        <div v-if="roster.preview?.absent?.length" class="absent-list">
          <n-tag
            v-for="student in roster.preview.absent"
            :key="student.studentId"
            size="small"
            :bordered="false"
          >
            {{ absentLabel(student) }}
          </n-tag>
        </div>
        <div v-else class="roster-tip">名册中的学生都已出现在本场答卷中。</div>
      </div>
    </template>
    <n-empty
      v-else
      description="先导入学生名册（CSV / XLSX），即可在左侧框选身份区后自动匹配。"
      class="canvas-empty"
    />
  </div>
</template>

<style scoped>
.roster-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.roster-select-row,
.roster-filter-bar {
  display: flex;
  align-items: center;
  gap: 6px;
}

.roster-stat-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid rgba(15, 23, 42, 0.1);
  background: rgba(255, 255, 255, 0.9);
  color: #334155;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.roster-stat-btn.is-active {
  border-color: var(--accent-bright, #0e7a7c);
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.1);
  color: var(--accent-ink, #0f5661);
}

.stat-toggle {
  font-size: 11px;
  color: var(--accent-ink, #0f5661);
}

.roster-card-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 10px;
  border-bottom: 1px solid rgba(15, 23, 42, 0.06);
}

.roster-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.roster-collapsed-notice {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 16px 12px;
  font-size: 12.5px;
  color: #64748b;
  text-align: center;
}

.absent-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
}

.roster-toolbar {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 18px 20px;
}

.roster-toolbar-copy {
  min-width: 0;
}

.roster-step-eyebrow {
  display: inline-flex;
  align-items: center;
  margin-bottom: 6px;
  padding: 3px 9px;
  border-radius: 999px;
  background: rgba(var(--accent-rgb), 0.1);
  color: var(--accent-ink);
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.01em;
}

.roster-title {
  font-size: 17px;
  font-weight: 800;
  color: #0f172a;
  margin-bottom: 4px;
}

.roster-subtitle {
  max-width: 820px;
  font-size: 12px;
  line-height: 1.7;
  color: #64748b;
}

.roster-ready-hint {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin-top: 8px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--accent-ink);
}

.roster-ready-hint-empty {
  color: #64748b;
}

.roster-ready-dot {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  margin-top: 2px;
  border-radius: 999px;
  background: rgba(var(--accent-rgb), 0.14);
  color: var(--accent-ink);
  font-size: 11px;
  font-weight: 800;
  line-height: 1;
}

.roster-actions {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  flex-shrink: 0;
  gap: 8px;
  max-width: 240px;
}

.roster-actions-hint {
  font-size: 12px;
  line-height: 1.5;
  color: #64748b;
  text-align: right;
}

.next-arrow {
  margin-left: 2px;
  font-weight: 700;
}

.roster-file-input {
  display: none;
}

.roster-library {
  display: flex;
  align-items: flex-end;
  flex-wrap: wrap;
  gap: 16px 20px;
  padding: 16px 20px;
}

.library-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.field-label {
  font-size: 12px;
  font-weight: 600;
  color: #64748b;
}

.inline-name {
  display: flex;
  align-items: center;
  gap: 8px;
}

.auto-adopt {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 28px;
  font-size: 12px;
  color: #475569;
}

.roster-summary {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.roster-tip {
  font-size: 12px;
  line-height: 1.6;
  color: #64748b;
}

.roster-table {
  padding: 8px 14px 14px;
}

.roster-row {
  display: grid;
  grid-template-columns: minmax(150px, 1.1fr) minmax(170px, 1.2fr) 150px minmax(150px, 1.1fr) minmax(220px, 1.4fr);
  gap: 12px;
  align-items: center;
  padding: 10px 6px;
  border-bottom: 1px solid rgba(15, 23, 42, 0.06);
  font-size: 12px;
  color: #1e293b;
}

.roster-row:last-of-type {
  border-bottom: none;
}

.roster-header {
  font-size: 12px;
  font-weight: 600;
  color: #64748b;
  padding-bottom: 8px;
}

.roster-paper {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.paper-code {
  overflow: hidden;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.current-identity,
.suggest-text {
  min-width: 0;
  overflow-wrap: anywhere;
  line-height: 1.5;
}

.suggest-text {
  color: #64748b;
}

.roster-table-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding-top: 12px;
}

.absent-card {
  padding: 16px 20px;
}

.absent-title {
  margin-bottom: 10px;
  font-size: 13px;
  font-weight: 700;
  color: #334155;
}

.absent-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

@media (max-width: 1320px) {
  .roster-row {
    grid-template-columns: minmax(120px, 1fr) minmax(140px, 1.1fr) 130px minmax(140px, 1fr) minmax(190px, 1.3fr);
    gap: 8px;
  }
}

/* 窄屏（如 200% 缩放 1052 CSS 宽）：压缩核对表列宽，避免把页签撑出横向滚动。 */
@media (max-width: 1100px) {
  .roster-row {
    grid-template-columns:
      minmax(88px, 1fr) minmax(96px, 1.05fr) 110px minmax(88px, 1fr)
      minmax(128px, 1.2fr);
    gap: 6px;
    padding-left: 4px;
    padding-right: 4px;
  }
}

@media (max-width: 900px) {
  .roster-toolbar {
    flex-direction: column;
    align-items: stretch;
  }

  .roster-actions {
    align-items: flex-start;
    max-width: none;
  }

  .roster-actions-hint {
    text-align: left;
  }
}
</style>
