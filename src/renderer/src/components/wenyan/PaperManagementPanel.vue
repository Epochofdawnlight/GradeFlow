<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  NButton,
  NCheckbox,
  NEmpty,
  NInput,
  NPopconfirm,
  NTag,
  useMessage,
} from 'naive-ui';
import type { PaperRecord } from '@preload/contracts';
import { toImageSrc } from '@/utils/file';
import { formatPaperDisplay, shortPaperCode } from '@/utils/paperDisplay';
import { useWenyanStore } from '@/stores/wenyan';

const props = defineProps<{
  projectId: string;
  papers: PaperRecord[];
  importing?: boolean;
}>();

const emit = defineEmits<{
  (event: 'open-import'): void;
  (event: 'deleted', ids: string[]): void;
  (event: 'go-roster'): void;
}>();

const message = useMessage();
const wenyan = useWenyanStore();
const keyword = ref('');

const identityMap = computed(() => {
  const map = new Map<string, { studentName?: string; studentId?: string }>();
  const rows = wenyan.state?.roster?.preview?.rows ?? [];
  for (const row of rows) {
    if (row.linked && (row.current.studentName || row.current.studentId)) {
      map.set(row.paperId, {
        studentName: row.current.studentName,
        studentId: row.current.studentId,
      });
    }
  }
  const reads = (wenyan.state?.identityReads ?? {}) as Record<
    string,
    { studentName?: string; studentId?: string } | undefined
  >;
  for (const [pid, info] of Object.entries(reads)) {
    if (!map.has(pid) && (info?.studentName || info?.studentId)) {
      map.set(pid, { studentName: info.studentName, studentId: info.studentId });
    }
  }
  return map;
});

function displayPaperTitle(paper: PaperRecord): string {
  return formatPaperDisplay(paper.paperCode, identityMap.value.get(paper.id));
}
const selectedIds = ref<string[]>([]);
const activePaperId = ref('');
const previewPageIndex = ref(0);
const previewZoom = ref(1);
const deleting = ref(false);

watch(
  () => props.projectId,
  () => {
    selectedIds.value = [];
    keyword.value = '';
    activePaperId.value = props.papers[0]?.id ?? '';
    previewPageIndex.value = 0;
    previewZoom.value = 1;
  },
);

watch(
  () => props.papers,
  (list) => {
    const valid = new Set(list.map((p) => p.id));
    selectedIds.value = selectedIds.value.filter((id) => valid.has(id));
    if (!activePaperId.value || !valid.has(activePaperId.value)) {
      activePaperId.value = list[0]?.id ?? '';
      previewPageIndex.value = 0;
    }
  },
  { immediate: true },
);

const filteredPapers = computed(() => {
  const q = keyword.value.trim().toLowerCase();
  if (!q) return props.papers;
  return props.papers.filter((p) => {
    const code = (p.paperCode || '').toLowerCase();
    const short = shortPaperCode(p.paperCode).toLowerCase();
    const disp = displayPaperTitle(p).toLowerCase();
    const id = (p.id || '').toLowerCase();
    return code.includes(q) || short.includes(q) || disp.includes(q) || id.includes(q);
  });
});

const activePaper = computed<PaperRecord | null>(() => {
  const list = props.papers;
  if (!list.length) return null;
  return list.find((p) => p.id === activePaperId.value) ?? list[0] ?? null;
});

const activePages = computed(() => activePaper.value?.originalPages ?? []);

const currentPageSrc = computed(() => {
  const pages = activePages.value;
  if (!pages.length) return '';
  const idx = Math.max(0, Math.min(previewPageIndex.value, pages.length - 1));
  const raw = pages[idx]?.scannedPath || pages[idx]?.originalPath || '';
  return raw ? toImageSrc(raw) : '';
});

const totalPages = computed(() =>
  props.papers.reduce(
    (sum, p) => sum + (p.pageCount || p.originalPages?.length || 1),
    0,
  ),
);

const allFilteredSelected = computed(
  () =>
    filteredPapers.value.length > 0 &&
    filteredPapers.value.every((p) => selectedIds.value.includes(p.id)),
);

const someFilteredSelected = computed(
  () =>
    !allFilteredSelected.value &&
    filteredPapers.value.some((p) => selectedIds.value.includes(p.id)),
);

function selectPreviewPaper(paperId: string): void {
  activePaperId.value = paperId;
  previewPageIndex.value = 0;
  previewZoom.value = 1;
}

function stepPreviewPage(delta: -1 | 1): void {
  const maxIdx = Math.max(0, activePages.value.length - 1);
  previewPageIndex.value = Math.max(
    0,
    Math.min(maxIdx, previewPageIndex.value + delta),
  );
}

function adjustZoom(delta: number): void {
  previewZoom.value = Math.min(
    3,
    Math.max(0.5, Math.round((previewZoom.value + delta) * 100) / 100),
  );
}

function toggleAll(checked: boolean): void {
  const filteredSet = new Set(filteredPapers.value.map((p) => p.id));
  if (checked) {
    const next = new Set(selectedIds.value);
    for (const id of filteredSet) next.add(id);
    selectedIds.value = Array.from(next);
  } else {
    selectedIds.value = selectedIds.value.filter((id) => !filteredSet.has(id));
  }
}

function toggleOne(id: string, checked: boolean): void {
  if (checked) {
    if (!selectedIds.value.includes(id)) {
      selectedIds.value = [...selectedIds.value, id];
    }
  } else {
    selectedIds.value = selectedIds.value.filter((item) => item !== id);
  }
}

async function deletePaperIds(ids: string[]): Promise<void> {
  if (!props.projectId || !ids.length || deleting.value) return;
  deleting.value = true;
  const succeeded: string[] = [];
  let failedCount = 0;
  try {
    for (const paperId of ids) {
      try {
        await window.neuromark.projects.removePaper(props.projectId, paperId);
        succeeded.push(paperId);
      } catch {
        failedCount += 1;
      }
    }
    if (succeeded.length) {
      selectedIds.value = selectedIds.value.filter(
        (id) => !succeeded.includes(id),
      );
      emit('deleted', succeeded);
      message.success(`已删除 ${succeeded.length} 份答卷。`);
    }
    if (failedCount > 0) {
      message.warning(`有 ${failedCount} 份答卷删除失败，请刷新后重试。`);
    }
  } finally {
    deleting.value = false;
  }
}
</script>

<template>
  <section class="papers-pane glass-panel" aria-label="答卷管理">
    <header class="papers-toolbar">
      <div class="papers-toolbar-left">
        <div class="papers-stats">
          <span class="papers-title">答卷管理</span>
          <n-tag size="small" :bordered="false" type="info">
            共 {{ papers.length }} 份
          </n-tag>
          <n-tag size="small" :bordered="false">
            {{ totalPages }} 页
          </n-tag>
        </div>
        <n-input
          v-model:value="keyword"
          size="small"
          clearable
          placeholder="搜索答卷编号…"
          style="width: 200px"
        />
      </div>

      <div class="papers-toolbar-right">
        <n-popconfirm
          v-if="selectedIds.length > 0"
          positive-text="确认删除"
          negative-text="取消"
          @positive-click="deletePaperIds(selectedIds)"
        >
          <template #trigger>
            <n-button
              size="small"
              type="error"
              secondary
              :loading="deleting"
            >
              删除已选 ({{ selectedIds.length }})
            </n-button>
          </template>
          确定删除选中的 {{ selectedIds.length }} 份答卷？该操作将同步移除对应识别与判分记录。
        </n-popconfirm>

        <n-button
          size="small"
          type="primary"
          :loading="importing"
          @click="emit('open-import')"
        >
          + 导入答卷（PDF / 图片）
        </n-button>

        <n-button
          v-if="papers.length > 0"
          size="small"
          secondary
          type="primary"
          @click="emit('go-roster')"
        >
          下一步：名册识别 →
        </n-button>
      </div>
    </header>

    <div v-if="!papers.length" class="papers-empty">
      <n-empty description="当前项目还没有导入答卷">
        <template #extra>
          <n-button type="primary" @click="emit('open-import')">
            导入答卷（支持整批扫描 PDF 自动拆分或单份图片）
          </n-button>
        </template>
      </n-empty>
    </div>

    <div v-else class="papers-split">
      <!-- 左侧：答卷列表（内部独立滚动） -->
      <div class="papers-table-wrap">
        <div class="papers-row papers-row-head">
          <div class="col-check">
            <n-checkbox
              :checked="allFilteredSelected"
              :indeterminate="someFilteredSelected"
              @update:checked="toggleAll"
            />
          </div>
          <div class="col-code">答卷编号</div>
          <div class="col-pages">页数</div>
          <div class="col-student">状态</div>
          <div class="col-actions">操作</div>
        </div>

        <div class="papers-list-scroll">
          <div
            v-for="paper in filteredPapers"
            :key="paper.id"
            class="papers-row"
            :class="{
              'is-selected': selectedIds.includes(paper.id),
              'is-active': activePaper?.id === paper.id,
            }"
            @click="selectPreviewPaper(paper.id)"
          >
            <div class="col-check" @click.stop>
              <n-checkbox
                :checked="selectedIds.includes(paper.id)"
                @update:checked="toggleOne(paper.id, $event)"
              />
            </div>
            <div class="col-code" :title="paper.paperCode">
              <strong>{{ displayPaperTitle(paper) }}</strong>
            </div>
            <div class="col-pages">
              <n-tag size="tiny" :bordered="false">
                {{ paper.pageCount || paper.originalPages?.length || 1 }} 页
              </n-tag>
            </div>
            <div class="col-student">
              <n-tag
                size="tiny"
                :bordered="false"
                :type="
                  paper.gradingStatus === 'completed'
                    ? 'success'
                    : paper.gradingStatus === 'failed'
                      ? 'error'
                      : 'default'
                "
              >
                {{
                  paper.gradingStatus === 'completed'
                    ? '已批阅'
                    : paper.gradingStatus === 'failed'
                      ? '失败'
                      : paper.gradingStatus === 'processing'
                        ? '批阅中'
                        : '待批阅'
                }}
              </n-tag>
            </div>
            <div class="col-actions" @click.stop>
              <n-popconfirm
                positive-text="删除"
                negative-text="取消"
                @positive-click="deletePaperIds([paper.id])"
              >
                <template #trigger>
                  <n-button size="tiny" quaternary type="error" :disabled="deleting">
                    删除
                  </n-button>
                </template>
                确定删除答卷「{{ paper.paperCode }}」吗？
              </n-popconfirm>
            </div>
          </div>
        </div>
      </div>

      <!-- 右侧：钉死的答卷原图预览控件 -->
      <aside class="papers-preview-pane" aria-label="答卷原图预览">
        <div class="preview-head">
          <div class="preview-head-left">
            <strong class="preview-code">{{
              activePaper ? displayPaperTitle(activePaper) : '未选中'
            }}</strong>
            <span v-if="activePages.length" class="preview-page-info">
              第 {{ previewPageIndex + 1 }} / {{ activePages.length }} 页
            </span>
          </div>
          <div class="preview-controls">
            <template v-if="activePages.length > 1">
              <n-button
                size="tiny"
                secondary
                :disabled="previewPageIndex <= 0"
                @click="stepPreviewPage(-1)"
              >
                上一页
              </n-button>
              <n-button
                size="tiny"
                secondary
                :disabled="previewPageIndex >= activePages.length - 1"
                @click="stepPreviewPage(1)"
              >
                下一页
              </n-button>
            </template>
            <n-button size="tiny" secondary @click="adjustZoom(-0.2)">-</n-button>
            <span class="preview-zoom-text">{{ Math.round(previewZoom * 100) }}%</span>
            <n-button size="tiny" secondary @click="adjustZoom(0.2)">+</n-button>
            <n-button size="tiny" quaternary @click="previewZoom = 1">适应</n-button>
          </div>
        </div>

        <div class="preview-stage">
          <img
            v-if="currentPageSrc"
            :src="currentPageSrc"
            :alt="`${activePaper?.paperCode ?? '答卷'} 第 ${previewPageIndex + 1} 页`"
            class="preview-img"
            :style="
              previewZoom === 1
                ? undefined
                : { transform: `scale(${previewZoom})`, transformOrigin: 'top center' }
            "
          />
          <n-empty v-else description="点击左侧答卷即可在此预览原图" />
        </div>
      </aside>
    </div>
  </section>
</template>

<style scoped>
.papers-pane {
  flex: 1 1 auto;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  border-radius: 16px;
  overflow: hidden;
}

.papers-toolbar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 10px 14px;
  border-bottom: 1px solid rgba(15, 23, 42, 0.08);
  background: rgba(255, 255, 255, 0.72);
}

.papers-toolbar-left,
.papers-toolbar-right,
.papers-stats {
  display: flex;
  align-items: center;
  gap: 8px;
}

.papers-title {
  font-size: 14px;
  font-weight: 800;
  color: #0f172a;
}

.papers-empty {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 32px;
}

.papers-split {
  flex: 1 1 0;
  min-height: 0;
  height: 100%;
  display: grid;
  grid-template-columns: minmax(340px, 42%) minmax(0, 1fr);
  overflow: hidden;
}

.papers-table-wrap {
  min-width: 0;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  border-right: 1px solid rgba(15, 23, 42, 0.08);
  overflow: hidden;
}

.papers-row {
  display: grid;
  grid-template-columns: 32px minmax(100px, 1fr) 56px 64px 56px;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  border-bottom: 1px solid rgba(15, 23, 42, 0.05);
  font-size: 12.5px;
  cursor: pointer;
}

.papers-row-head {
  flex: 0 0 auto;
  font-size: 12px;
  font-weight: 700;
  color: #64748b;
  background: rgba(248, 250, 252, 0.9);
  border-bottom: 1px solid rgba(15, 23, 42, 0.08);
  cursor: default;
}

.papers-list-scroll {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
}

.papers-row:not(.papers-row-head):hover {
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.04);
}

.papers-row.is-active {
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.11);
}

.papers-row.is-selected {
  box-shadow: inset 3px 0 0 var(--accent, #0e7a7c);
}

.col-actions {
  display: flex;
  justify-content: flex-end;
}

.papers-preview-pane {
  min-width: 0;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: linear-gradient(180deg, #f4f8f9, #eef4f6);
  overflow: hidden;
}

.preview-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 14px;
  background: rgba(255, 255, 255, 0.88);
  border-bottom: 1px solid rgba(15, 23, 42, 0.07);
}

.preview-head-left,
.preview-controls {
  display: flex;
  align-items: center;
  gap: 6px;
}

.preview-code {
  font-size: 13px;
  color: #0f172a;
}

.preview-page-info,
.preview-zoom-text {
  font-size: 12px;
  color: #64748b;
  font-variant-numeric: tabular-nums;
}

.preview-stage {
  flex: 1 1 0;
  min-height: 0;
  overflow: auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 12px;
}

.preview-img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  border-radius: 8px;
  box-shadow: 0 6px 20px rgba(15, 23, 42, 0.12);
  background: #ffffff;
}
</style>
