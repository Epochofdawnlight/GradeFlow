<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from 'vue';
import type {
  ScanImportCommitResult,
  ScanImportOptions,
  ScanImportOrder,
  ScanImportPreview,
  ScanImportScope,
} from '@preload/contracts';

type ImportMode = 'per-file' | 'batch';

interface FileEntry {
  path: string;
  name: string;
  kind: 'pdf' | 'image';
}

const props = defineProps<{
  show: boolean;
  projectId: string;
}>();

const emit = defineEmits<{
  (event: 'update:show', value: boolean): void;
  (event: 'imported', result: ScanImportCommitResult): void;
}>();

const DEFAULT_PAGES_PER_PAPER = 2;
const MIN_PAGES_PER_PAPER = 1;
const MAX_PAGES_PER_PAPER = 20;
const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'a[href]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

const dialogRef = ref<HTMLElement | null>(null);
const mode = ref<ImportMode>('per-file');
const files = ref<string[]>([]);
const pagesInput = ref(String(DEFAULT_PAGES_PER_PAPER));
const order = ref<ScanImportOrder>('student-major');
const scope = ref<ScanImportScope>('per-file');
const preview = ref<ScanImportPreview | null>(null);
const previewStale = ref(false);
const errorMessage = ref('');
const picking = ref(false);
const previewing = ref(false);
const importing = ref(false);
/** 导入成功后防止父组件尚未关闭弹窗时重复提交。 */
const completed = ref(false);

/** 关闭/重置时递增，用于丢弃迟到的异步结果。 */
let opToken = 0;
let lastActive: HTMLElement | null = null;

const busy = computed(
  () => picking.value || previewing.value || importing.value,
);
const projectMissing = computed(() => !props.projectId);
const fileEntries = computed<FileEntry[]>(() =>
  files.value.map((path) => ({
    path,
    name: baseName(path),
    kind: kindOf(path),
  })),
);
const allImages = computed(
  () =>
    fileEntries.value.length > 0 &&
    fileEntries.value.every((entry) => entry.kind === 'image'),
);
const pagesPerPaper = computed<number>(() => {
  const parsed = Math.round(Number(pagesInput.value));
  if (!Number.isFinite(parsed)) {
    return DEFAULT_PAGES_PER_PAPER;
  }
  return Math.min(MAX_PAGES_PER_PAPER, Math.max(MIN_PAGES_PER_PAPER, parsed));
});
const imagesNeedCombined = computed(
  () =>
    mode.value === 'batch' &&
    allImages.value &&
    pagesPerPaper.value > 1 &&
    scope.value === 'per-file',
);
const canPreview = computed(
  () =>
    mode.value === 'batch' &&
    files.value.length > 0 &&
    !busy.value &&
    !projectMissing.value &&
    !completed.value,
);
const canConfirm = computed(() => {
  if (
    busy.value ||
    completed.value ||
    projectMissing.value ||
    !files.value.length
  ) {
    return false;
  }
  if (mode.value === 'per-file') {
    return true;
  }
  const current = preview.value;
  return Boolean(
    current && current.canCommit && current.groups && current.groups.length > 0,
  );
});

const modeHint = computed(() =>
  mode.value === 'batch'
    ? '批量扫描分卷：按固定“每份页数”把扫描页切成若干份答卷，支持“学生连续”与“按页先扫”两种页序；先预览确认分组，再导入。'
    : '每个文件一份卷：一张图片 = 一名学生；一个 PDF = 一名学生的多页答卷（按 PDF 页序）。无需预览分卷，选择文件后直接导入即可。',
);
const orderHint = computed(() =>
  order.value === 'page-major'
    ? '按页先扫：先所有学生的第 1 页，再所有学生的第 2 页……适合按页分堆扫描的答题卡。'
    : '学生连续：A 的第 1..N 页 → B 的第 1..N 页……适合逐生连续扫描的答题卡。',
);
const scopeHint = computed(() => {
  if (imagesNeedCombined.value) {
    return '当前全部是图片且每份页数大于 1：每张图片只有 1 页，选“每个文件分别分卷”无法凑满一份，建议改用“合并全部后统一分卷”。';
  }
  if (scope.value === 'combined') {
    return '合并全部后统一分卷：全部文件按文件名排序合并为一个页流，再按每份页数统一分卷；适合一个班/年级被拆成多个 PDF。';
  }
  return '每个文件分别分卷：每个 PDF 是一个扫描批次，各自按规则独立分卷（含完整若干学生）；默认选项。';
});
const summaryText = computed(() => {
  const current = preview.value;
  if (!current) {
    return '';
  }
  const fallback = `每份 ${current.pagesPerPaper} 页 · ${orderLabel(current.order)} · ${scopeLabel(current.scope)} · 共 ${current.totalPages} 页 → ${current.groups.length} 份答卷`;
  return (current.summary || '').trim() || fallback;
});

const previewStats = computed(() => {
  const current = preview.value;
  if (!current) {
    return { groups: 0, pages: 0, perPaper: pagesPerPaper.value };
  }
  return {
    groups: current.groups.length,
    pages: current.totalPages,
    perPaper: current.pagesPerPaper,
  };
});

const footStatus = computed(() => {
  if (picking.value) {
    return '正在选择文件…';
  }
  if (previewing.value) {
    return '正在读取 PDF 页数并分卷…';
  }
  if (importing.value) {
    return mode.value === 'per-file'
      ? `正在导入 ${files.value.length} 个文件…`
      : '正在写入分卷答卷，请稍候…';
  }
  if (projectMissing.value) {
    return '缺少项目信息，暂时无法导入答卷。';
  }
  if (completed.value) {
    return '已导入完成。';
  }
  if (mode.value === 'per-file') {
    return files.value.length
      ? `已选 ${files.value.length} 个文件；每个文件将生成一份答卷`
      : '请先选择图片或 PDF 文件';
  }
  const current = preview.value;
  if (!current) {
    return files.value.length
      ? '设置分卷规则后，先预览确认分组'
      : '请先选择图片或 PDF 文件';
  }
  if (!current.canCommit) {
    return '当前规则无法自动分卷，请调整设置后重新预览';
  }
  return `预览通过：共 ${current.groups.length} 份答卷、${current.totalPages} 页`;
});

function baseName(filePath: string): string {
  const normalized = String(filePath ?? '').replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? normalized;
}

function kindOf(filePath: string): 'pdf' | 'image' {
  return /\.pdf$/i.test(String(filePath ?? '').trim()) ? 'pdf' : 'image';
}

function orderLabel(value: ScanImportOrder): string {
  return value === 'page-major' ? '按页先扫' : '学生连续';
}

function scopeLabel(value: ScanImportScope): string {
  return value === 'combined' ? '合并全部后统一分卷' : '每个文件分别分卷';
}

function sanitizeCount(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : fallback;
}

function sanitizePages(value: unknown): number {
  const parsed = Math.round(Number(value));
  if (!Number.isFinite(parsed)) {
    return DEFAULT_PAGES_PER_PAPER;
  }
  return Math.min(MAX_PAGES_PER_PAPER, Math.max(MIN_PAGES_PER_PAPER, parsed));
}

function errorText(error: unknown, fallback: string): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '';
  const cleaned = raw
    .replace(/^Error invoking remote method '[^']+':\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim();
  return cleaned || fallback;
}

function currentOptions(): ScanImportOptions {
  return {
    pagesPerPaper: pagesPerPaper.value,
    order: order.value,
    scope: scope.value,
  };
}

function invalidatePreview(): void {
  errorMessage.value = '';
  if (mode.value === 'batch' && preview.value) {
    preview.value = null;
    previewStale.value = true;
  }
}

function reset(): void {
  opToken += 1;
  mode.value = 'per-file';
  files.value = [];
  pagesInput.value = String(DEFAULT_PAGES_PER_PAPER);
  order.value = 'student-major';
  scope.value = 'per-file';
  preview.value = null;
  previewStale.value = false;
  errorMessage.value = '';
  picking.value = false;
  previewing.value = false;
  importing.value = false;
  completed.value = false;
}

function close(): void {
  if (importing.value) {
    return;
  }
  opToken += 1;
  picking.value = false;
  previewing.value = false;
  emit('update:show', false);
}

function onOverlayClick(): void {
  if (importing.value) {
    return;
  }
  close();
}

function selectMode(next: ImportMode): void {
  if (busy.value || completed.value || mode.value === next) {
    return;
  }
  mode.value = next;
  errorMessage.value = '';
  preview.value = null;
  previewStale.value = false;
}

function selectOrder(next: ScanImportOrder): void {
  if (busy.value || completed.value || order.value === next) {
    return;
  }
  order.value = next;
  invalidatePreview();
}

function selectScope(next: ScanImportScope): void {
  if (busy.value || completed.value || scope.value === next) {
    return;
  }
  scope.value = next;
  invalidatePreview();
}

function onPagesInput(event: Event): void {
  const target = event.target as HTMLInputElement;
  const before = pagesPerPaper.value;
  pagesInput.value = target.value;
  if (pagesPerPaper.value !== before) {
    invalidatePreview();
  }
}

function normalizePages(): void {
  const normalized = String(pagesPerPaper.value);
  if (pagesInput.value !== normalized) {
    pagesInput.value = normalized;
  }
}

function removeFile(path: string): void {
  if (busy.value || completed.value) {
    return;
  }
  files.value = files.value.filter((item) => item !== path);
  invalidatePreview();
}

async function pickFiles(): Promise<void> {
  if (busy.value || completed.value) {
    return;
  }
  picking.value = true;
  errorMessage.value = '';
  const token = opToken;
  try {
    const picked = await window.neuromark.app.selectImages();
    if (token !== opToken) {
      return;
    }
    const list = Array.isArray(picked)
      ? picked.filter(
          (item): item is string =>
            typeof item === 'string' && item.trim().length > 0,
        )
      : [];
    if (!list.length) {
      return;
    }
    const existing = new Set(files.value);
    const incoming = list.filter((item) => !existing.has(item));
    if (!incoming.length) {
      return;
    }
    files.value = [...files.value, ...incoming];
    invalidatePreview();
  } catch (error) {
    if (token !== opToken) {
      return;
    }
    errorMessage.value = errorText(error, '选择文件失败，请重试。');
  } finally {
    if (token === opToken) {
      picking.value = false;
    }
  }
}

async function runPreview(): Promise<void> {
  if (!canPreview.value || previewing.value || importing.value) {
    return;
  }
  if (!props.projectId) {
    errorMessage.value = '缺少项目信息，无法预览分卷。';
    return;
  }
  const token = opToken;
  errorMessage.value = '';
  previewing.value = true;
  try {
    const response = await window.neuromark.projects.previewImport(
      props.projectId,
      {
        filePaths: [...files.value],
        options: currentOptions(),
      },
    );
    if (token !== opToken) {
      return;
    }
    if (
      !response ||
      !Array.isArray(response.groups) ||
      !Array.isArray(response.sources)
    ) {
      throw new Error('预览结果格式异常，请重新预览。');
    }
    preview.value = {
      sources: response.sources,
      pages: Array.isArray(response.pages) ? response.pages : [],
      groups: response.groups.map((group, index) => ({
        index: typeof group.index === 'number' ? group.index : index,
        paperCode: String(group.paperCode ?? `第 ${index + 1} 份`),
        pages: Array.isArray(group.pages) ? group.pages : [],
      })),
      totalPages: sanitizeCount(response.totalPages, 0),
      pagesPerPaper: sanitizePages(response.pagesPerPaper),
      order: response.order === 'page-major' ? 'page-major' : 'student-major',
      scope: response.scope === 'combined' ? 'combined' : 'per-file',
      warnings: Array.isArray(response.warnings)
        ? response.warnings.filter(
            (item): item is string => typeof item === 'string',
          )
        : [],
      canCommit: Boolean(response.canCommit),
      summary: typeof response.summary === 'string' ? response.summary : '',
    };
    previewStale.value = false;
  } catch (error) {
    if (token !== opToken) {
      return;
    }
    preview.value = null;
    previewStale.value = false;
    errorMessage.value = errorText(error, '预览分卷失败，请检查文件后重试。');
  } finally {
    if (token === opToken) {
      previewing.value = false;
    }
  }
}

function finishImport(result: ScanImportCommitResult): void {
  completed.value = true;
  emit('imported', result);
  emit('update:show', false);
}

async function confirmImport(): Promise<void> {
  if (!canConfirm.value || importing.value) {
    return;
  }
  if (!props.projectId) {
    errorMessage.value = '缺少项目信息，无法导入答卷。';
    return;
  }
  const token = opToken;
  errorMessage.value = '';
  importing.value = true;
  try {
    if (mode.value === 'per-file') {
      const filePaths = [...files.value];
      const response = await window.neuromark.projects.importOriginalImages(
        props.projectId,
        filePaths,
      );
      if (token !== opToken) {
        return;
      }
      finishImport({
        projectId: props.projectId,
        addedPaperCount: sanitizeCount(
          response?.addedPaperCount,
          filePaths.length,
        ),
        addedPageCount: sanitizeCount(
          response?.addedPageCount,
          filePaths.length,
        ),
        paperCodes: [],
        warnings: [],
      });
      return;
    }
    const current = preview.value;
    if (!current || !current.canCommit || !current.groups.length) {
      errorMessage.value = '请先预览分卷并确认可导入后再提交。';
      return;
    }
    const commitOptions: ScanImportOptions = {
      pagesPerPaper: sanitizePages(current.pagesPerPaper),
      order: current.order === 'page-major' ? 'page-major' : 'student-major',
      scope: current.scope === 'combined' ? 'combined' : 'per-file',
    };
    const response = await window.neuromark.projects.commitImport(
      props.projectId,
      {
        filePaths: [...files.value],
        groups: current.groups.map((group) => ({
          paperCode: group.paperCode,
          pages: group.pages.map((page) => ({
            sourceIndex: page.sourceIndex,
            pageInSource: page.pageInSource,
          })),
        })),
        options: commitOptions,
      },
    );
    if (token !== opToken) {
      return;
    }
    finishImport({
      projectId: response?.projectId || props.projectId,
      addedPaperCount: sanitizeCount(
        response?.addedPaperCount,
        current.groups.length,
      ),
      addedPageCount: sanitizeCount(
        response?.addedPageCount,
        current.totalPages,
      ),
      paperCodes: Array.isArray(response?.paperCodes)
        ? response.paperCodes.filter(
            (item): item is string => typeof item === 'string',
          )
        : [],
      warnings: Array.isArray(response?.warnings)
        ? response.warnings.filter(
            (item): item is string => typeof item === 'string',
          )
        : [],
    });
  } catch (error) {
    if (token !== opToken) {
      return;
    }
    errorMessage.value = errorText(
      error,
      mode.value === 'per-file'
        ? '导入答卷失败，请重试。'
        : '提交分卷导入失败，请重试。',
    );
  } finally {
    if (token === opToken) {
      importing.value = false;
    }
  }
}

function onAfterLeave(): void {
  reset();
}

function onDocumentKeydown(event: KeyboardEvent): void {
  if (!props.show) {
    return;
  }
  if (event.key === 'Escape') {
    if (importing.value) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    close();
    return;
  }
  if (event.key !== 'Tab') {
    return;
  }
  const root = dialogRef.value;
  if (!root) {
    return;
  }
  const focusables = Array.from(
    root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).filter(
    (element) =>
      element.getClientRects().length > 0 &&
      element.getAttribute('aria-hidden') !== 'true',
  );
  if (!focusables.length) {
    event.preventDefault();
    root.focus();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement as HTMLElement | null;
  if (!active || !root.contains(active)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
    return;
  }
  const activeIndex = focusables.indexOf(active);
  if (event.shiftKey) {
    if (activeIndex <= 0) {
      event.preventDefault();
      last.focus();
    }
  } else if (activeIndex === -1 || activeIndex === focusables.length - 1) {
    event.preventDefault();
    first.focus();
  }
}

watch(
  () => props.show,
  async (visible) => {
    if (visible) {
      reset();
      lastActive =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      await nextTick();
      if (props.show) {
        dialogRef.value?.focus();
      }
    } else {
      opToken += 1;
      picking.value = false;
      previewing.value = false;
      const target = lastActive;
      lastActive = null;
      if (target && document.contains(target)) {
        try {
          target.focus();
        } catch {
          // Ignore focus restore failures after the trigger was removed.
        }
      }
    }
  },
  { immediate: true },
);

watch(
  () => props.projectId,
  () => {
    if (props.show) {
      reset();
    }
  },
);

onMounted(() => {
  document.addEventListener('keydown', onDocumentKeydown, true);
});

onBeforeUnmount(() => {
  opToken += 1;
  document.removeEventListener('keydown', onDocumentKeydown, true);
  const target = lastActive;
  lastActive = null;
  if (target && document.contains(target)) {
    try {
      target.focus();
    } catch {
      // Ignore focus restore failures.
    }
  }
});
</script>

<template>
  <Teleport to="body">
    <Transition name="import-fade" @after-leave="onAfterLeave">
      <div
        v-if="show"
        class="import-overlay"
        data-testid="import-overlay"
        @mousedown.self="onOverlayClick"
      >
        <section
          ref="dialogRef"
          class="import-entities-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="import-modal-title"
          :aria-busy="busy ? 'true' : 'false'"
          :data-mode="mode"
          tabindex="-1"
        >
          <header class="import-head">
            <div class="import-head-main">
              <div class="import-eyebrow">
                <span class="import-eyebrow-dot" aria-hidden="true"></span>
                阅流 · 答卷导入
              </div>
              <h2 id="import-modal-title" class="import-title">导入答卷</h2>
              <p class="import-subtitle">
                支持图片与
                PDF；可逐文件成卷，也可按固定页数把多页扫描件批量分卷。
              </p>
            </div>
            <button
              type="button"
              class="import-close"
              aria-label="关闭导入答卷"
              :disabled="importing"
              @click="close"
            >
              <svg
                viewBox="0 0 24 24"
                width="17"
                height="17"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                aria-hidden="true"
              >
                <path d="M6 6l12 12M18 6 6 18" />
              </svg>
            </button>
          </header>

          <div class="import-body">
            <!-- 1. 选择文件 -->
            <section class="import-card">
              <div class="import-card-head">
                <div class="import-card-head-main">
                  <div class="import-card-title">
                    <span class="import-step" aria-hidden="true">1</span>
                    选择文件
                  </div>
                  <div class="import-card-hint">
                    支持图片（JPG / PNG / WebP 等）与
                    PDF；可一次选择多个文件，也可分次添加。
                  </div>
                </div>
                <div class="import-pick-wrap">
                  <span v-if="files.length" class="import-file-count">
                    已选 {{ files.length }} 个文件
                  </span>
                  <button
                    type="button"
                    class="import-pick-files"
                    :disabled="busy || completed"
                    @click="pickFiles"
                  >
                    <svg
                      viewBox="0 0 24 24"
                      width="15"
                      height="15"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.9"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M12 16V4" />
                      <path d="m7 9 5-5 5 5" />
                      <path d="M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
                    </svg>
                    {{
                      picking
                        ? '正在选择…'
                        : files.length
                          ? '继续添加文件'
                          : '选择文件'
                    }}
                  </button>
                </div>
              </div>

              <div class="import-file-list" role="list" aria-label="已选文件">
                <div
                  v-if="!fileEntries.length"
                  class="import-file-empty"
                  role="listitem"
                >
                  <svg
                    viewBox="0 0 24 24"
                    width="15"
                    height="15"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.7"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                  >
                    <path
                      d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"
                    />
                    <path d="M14 3v5h5" />
                  </svg>
                  <span>尚未选择文件。点击“选择文件”添加图片或 PDF。</span>
                </div>
                <template v-else>
                  <div
                    v-for="entry in fileEntries"
                    :key="entry.path"
                    class="import-file-item"
                    role="listitem"
                    :data-path="entry.path"
                    :data-kind="entry.kind"
                  >
                    <span
                      class="import-file-type"
                      :class="entry.kind === 'pdf' ? 'is-pdf' : 'is-image'"
                    >
                      {{ entry.kind === 'pdf' ? 'PDF' : '图片' }}
                    </span>
                    <span class="import-file-main">
                      <span class="import-file-name" :title="entry.path">
                        {{ entry.name }}
                      </span>
                      <span class="import-file-path" :title="entry.path">
                        {{ entry.path }}
                      </span>
                    </span>
                    <button
                      type="button"
                      class="import-file-remove"
                      :disabled="busy || completed"
                      :aria-label="`移除 ${entry.name}`"
                      :title="`移除 ${entry.name}`"
                      @click="removeFile(entry.path)"
                    >
                      <svg
                        viewBox="0 0 24 24"
                        width="13"
                        height="13"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                        aria-hidden="true"
                      >
                        <path d="M6 6l12 12M18 6 6 18" />
                      </svg>
                    </button>
                  </div>
                </template>
              </div>
            </section>

            <!-- 2. 导入方式 -->
            <section class="import-card">
              <div class="import-card-title">
                <span class="import-step" aria-hidden="true">2</span>
                导入方式
              </div>
              <div class="import-modes" role="radiogroup" aria-label="导入方式">
                <button
                  type="button"
                  class="import-mode"
                  :class="{ 'is-active': mode === 'per-file' }"
                  data-mode="per-file"
                  role="radio"
                  :aria-checked="mode === 'per-file' ? 'true' : 'false'"
                  :disabled="busy || completed"
                  @click="selectMode('per-file')"
                >
                  <span class="import-mode-mark" aria-hidden="true">
                    <svg
                      v-if="mode === 'per-file'"
                      viewBox="0 0 24 24"
                      width="12"
                      height="12"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="3"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    >
                      <path d="m5 12.5 4.2 4.2L19 7" />
                    </svg>
                  </span>
                  <span class="import-mode-title">每个文件一份卷</span>
                  <span class="import-mode-desc">
                    一张图片 = 一名学生；一个 PDF = 一名学生的多页答卷
                  </span>
                  <span class="import-mode-tag">直接导入 · 无需预览</span>
                </button>
                <button
                  type="button"
                  class="import-mode"
                  :class="{ 'is-active': mode === 'batch' }"
                  data-mode="batch"
                  role="radio"
                  :aria-checked="mode === 'batch' ? 'true' : 'false'"
                  :disabled="busy || completed"
                  @click="selectMode('batch')"
                >
                  <span class="import-mode-mark" aria-hidden="true">
                    <svg
                      v-if="mode === 'batch'"
                      viewBox="0 0 24 24"
                      width="12"
                      height="12"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="3"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    >
                      <path d="m5 12.5 4.2 4.2L19 7" />
                    </svg>
                  </span>
                  <span class="import-mode-title">批量扫描分卷</span>
                  <span class="import-mode-desc">
                    一个或多个 PDF 含多名学生，按每份页数 + 页序自动分卷
                  </span>
                  <span class="import-mode-tag">先预览 · 再导入</span>
                </button>
              </div>
              <div class="import-mode-hint" role="note">
                <svg
                  viewBox="0 0 24 24"
                  width="14"
                  height="14"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="12" r="9" />
                  <path d="M12 11v5" />
                  <path d="M12 7.6h.01" />
                </svg>
                <span>{{ modeHint }}</span>
              </div>
            </section>

            <!-- 3. 分卷设置（仅批量） -->
            <section
              v-if="mode === 'batch'"
              class="import-card import-batch-options"
            >
              <div class="import-card-title">
                <span class="import-step" aria-hidden="true">3</span>
                分卷设置
              </div>
              <div class="import-options-grid">
                <div class="import-field import-field--pages">
                  <label class="import-label" for="import-pages-per-paper">
                    每份页数
                  </label>
                  <div class="import-number-wrap">
                    <input
                      id="import-pages-per-paper"
                      class="import-pages-per-paper"
                      type="number"
                      inputmode="numeric"
                      min="1"
                      max="20"
                      step="1"
                      :value="pagesInput"
                      :disabled="busy || completed"
                      aria-label="每份页数"
                      @input="onPagesInput"
                      @change="normalizePages"
                      @blur="normalizePages"
                    />
                    <span class="import-number-unit">页 / 份</span>
                  </div>
                  <div class="import-field-hint">
                    固定 1–20 页；如每生 2 页答题卡填 2。
                  </div>
                </div>

                <div class="import-field">
                  <div id="import-order-label" class="import-label">
                    扫描页序
                  </div>
                  <div
                    class="import-segmented"
                    role="radiogroup"
                    aria-labelledby="import-order-label"
                  >
                    <button
                      type="button"
                      class="import-order"
                      :class="{ 'is-active': order === 'student-major' }"
                      data-order="student-major"
                      role="radio"
                      :aria-checked="
                        order === 'student-major' ? 'true' : 'false'
                      "
                      :disabled="busy || completed"
                      title="学生连续：A 第 1..N 页 → B 第 1..N 页"
                      @click="selectOrder('student-major')"
                    >
                      学生连续
                    </button>
                    <button
                      type="button"
                      class="import-order"
                      :class="{ 'is-active': order === 'page-major' }"
                      data-order="page-major"
                      role="radio"
                      :aria-checked="order === 'page-major' ? 'true' : 'false'"
                      :disabled="busy || completed"
                      title="按页先扫：先所有第 1 页，再所有第 2 页……"
                      @click="selectOrder('page-major')"
                    >
                      按页先扫
                    </button>
                  </div>
                  <div class="import-field-hint">{{ orderHint }}</div>
                </div>

                <div class="import-field">
                  <div id="import-scope-label" class="import-label">
                    多个文件
                  </div>
                  <div
                    class="import-segmented"
                    role="radiogroup"
                    aria-labelledby="import-scope-label"
                  >
                    <button
                      type="button"
                      class="import-scope"
                      :class="{ 'is-active': scope === 'per-file' }"
                      data-scope="per-file"
                      role="radio"
                      :aria-checked="scope === 'per-file' ? 'true' : 'false'"
                      :disabled="busy || completed"
                      @click="selectScope('per-file')"
                    >
                      每个文件分别分卷
                    </button>
                    <button
                      type="button"
                      class="import-scope"
                      :class="{ 'is-active': scope === 'combined' }"
                      data-scope="combined"
                      role="radio"
                      :aria-checked="scope === 'combined' ? 'true' : 'false'"
                      :disabled="busy || completed"
                      @click="selectScope('combined')"
                    >
                      合并全部后统一分卷
                    </button>
                  </div>
                  <div
                    class="import-field-hint"
                    :class="{ 'is-warn': imagesNeedCombined }"
                  >
                    {{ scopeHint }}
                  </div>
                </div>
              </div>
            </section>

            <div
              v-if="
                mode === 'batch' &&
                !preview &&
                previewStale &&
                !previewing &&
                files.length
              "
              class="import-stale-hint"
              role="status"
            >
              <svg
                viewBox="0 0 24 24"
                width="14"
                height="14"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M20 12a8 8 0 1 1-2.3-5.6" />
                <path d="M20 4v4h-4" />
              </svg>
              <span>分卷设置或文件已变更，请重新预览后再导入。</span>
            </div>

            <!-- 分卷预览（仅批量且已预览） -->
            <section
              v-if="mode === 'batch' && preview"
              class="import-preview"
              aria-live="polite"
            >
              <div class="import-preview-head">
                <div class="import-preview-head-main">
                  <div class="import-preview-eyebrow">
                    <svg
                      viewBox="0 0 24 24"
                      width="14"
                      height="14"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.8"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      aria-hidden="true"
                    >
                      <path d="m12 3 9 5-9 5-9-5 9-5Z" />
                      <path d="m3 13 9 5 9-5" />
                    </svg>
                    分卷预览
                  </div>
                  <div class="import-summary">{{ summaryText }}</div>
                  <div class="import-rule-chips">
                    <span class="import-rule-chip">
                      每份 {{ preview.pagesPerPaper }} 页
                    </span>
                    <span class="import-rule-chip">
                      {{ orderLabel(preview.order) }}
                    </span>
                    <span class="import-rule-chip">
                      {{ scopeLabel(preview.scope) }}
                    </span>
                  </div>
                </div>
                <div class="import-preview-stats">
                  <div class="import-stat">
                    <strong>{{ previewStats.groups }}</strong>
                    <span>份答卷</span>
                  </div>
                  <div class="import-stat">
                    <strong>{{ previewStats.pages }}</strong>
                    <span>页</span>
                  </div>
                </div>
              </div>

              <div class="import-preview-block">
                <div class="import-section-label">
                  来源文件（{{ preview.sources.length }} 个）
                </div>
                <div
                  class="import-source-list"
                  role="list"
                  aria-label="来源文件"
                >
                  <div
                    v-for="source in preview.sources"
                    :key="`${source.index}-${source.name}`"
                    class="import-source"
                    role="listitem"
                    :data-source-index="source.index"
                    :data-kind="source.kind"
                  >
                    <span
                      class="import-source-kind"
                      :class="source.kind === 'pdf' ? 'is-pdf' : 'is-image'"
                    >
                      {{ source.kind === 'pdf' ? 'PDF' : '图片' }}
                    </span>
                    <span class="import-source-name" :title="source.name">
                      {{ source.name }}
                    </span>
                    <span class="import-source-pages">
                      {{ source.pageCount }} 页
                    </span>
                  </div>
                </div>
              </div>

              <div
                v-if="preview.warnings.length"
                class="import-warnings"
                role="alert"
              >
                <div
                  v-for="(warning, index) in preview.warnings"
                  :key="`warning-${index}`"
                  class="import-warning"
                  role="alert"
                >
                  <svg
                    viewBox="0 0 24 24"
                    width="15"
                    height="15"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.9"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                  >
                    <path
                      d="M12 3.5 2.9 19a1 1 0 0 0 .9 1.5h16.4a1 1 0 0 0 .9-1.5L12 3.5Z"
                    />
                    <path d="M12 9.5v4.4" />
                    <path d="M12 17.1h.01" />
                  </svg>
                  <span class="import-warning-text">{{ warning }}</span>
                </div>
              </div>

              <div
                v-if="!preview.canCommit"
                class="import-blocked"
                role="alert"
              >
                <svg
                  viewBox="0 0 24 24"
                  width="15"
                  height="15"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.9"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="12" r="9" />
                  <path d="M12 7.5v5.2" />
                  <path d="M12 16.4h.01" />
                </svg>
                <span>
                  当前规则无法自动分卷（每份页数与总页数不能整除）。请调整“每份页数
                  / 扫描页序 / 多个文件”后重新预览，或改用“每个文件一份卷”。
                </span>
              </div>
              <div
                v-else-if="!preview.groups.length"
                class="import-blocked"
                role="alert"
              >
                <svg
                  viewBox="0 0 24 24"
                  width="15"
                  height="15"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.9"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="12" r="9" />
                  <path d="M12 7.5v5.2" />
                  <path d="M12 16.4h.01" />
                </svg>
                <span>没有可导入的分卷分组，请调整分卷设置后重新预览。</span>
              </div>

              <div v-if="preview.groups.length" class="import-preview-block">
                <div class="import-section-label">
                  分卷结果（{{ preview.groups.length }} 份）
                </div>
                <div class="import-groups" role="list" aria-label="分卷分组">
                  <div
                    v-for="(group, index) in preview.groups"
                    :key="`${group.paperCode}-${index}`"
                    class="import-group"
                    role="listitem"
                    :data-group-index="index"
                    :data-paper-code="group.paperCode"
                  >
                    <div class="import-group-head">
                      <span class="import-group-index">
                        第 {{ index + 1 }} 份
                      </span>
                      <span class="import-group-code" :title="group.paperCode">
                        {{ group.paperCode }}
                      </span>
                      <span class="import-group-count">
                        {{ group.pages.length }} 页
                      </span>
                    </div>
                    <div class="import-group-pages">
                      <span
                        v-for="(page, pageIndex) in group.pages"
                        :key="`${page.sourceIndex}-${page.pageInSource}-${pageIndex}`"
                        class="import-page-chip"
                        :data-source-index="page.sourceIndex"
                        :data-page-in-source="page.pageInSource"
                        :title="page.label"
                      >
                        {{ page.label }}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            </section>
          </div>

          <div v-if="errorMessage" class="import-error" role="alert">
            <svg
              viewBox="0 0 24 24"
              width="16"
              height="16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.9"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <circle cx="12" cy="12" r="9" />
              <path d="M12 7.5v5.2" />
              <path d="M12 16.4h.01" />
            </svg>
            <span class="import-error-text">{{ errorMessage }}</span>
          </div>

          <footer class="import-foot">
            <div class="import-foot-status" role="status" aria-live="polite">
              <span
                v-if="importing || previewing"
                class="import-spinner is-teal"
                aria-hidden="true"
              ></span>
              <span>{{ footStatus }}</span>
            </div>
            <div class="import-foot-actions">
              <button
                type="button"
                class="import-cancel-btn"
                :disabled="importing"
                @click="close"
              >
                取消
              </button>
              <button
                v-if="mode === 'batch'"
                type="button"
                class="import-preview-btn"
                :disabled="!canPreview"
                @click="runPreview"
              >
                <span
                  v-if="previewing"
                  class="import-spinner is-teal"
                  aria-hidden="true"
                ></span>
                <svg
                  v-else
                  viewBox="0 0 24 24"
                  width="15"
                  height="15"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.9"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path
                    d="M2.5 12S6 5.8 12 5.8 21.5 12 21.5 12 18 18.2 12 18.2 2.5 12 2.5 12Z"
                  />
                  <circle cx="12" cy="12" r="2.8" />
                </svg>
                {{ previewing ? '正在预览…' : '预览分卷' }}
              </button>
              <button
                type="button"
                class="import-confirm-btn"
                :disabled="!canConfirm"
                @click="confirmImport"
              >
                <span
                  v-if="importing"
                  class="import-spinner"
                  aria-hidden="true"
                ></span>
                <svg
                  v-else
                  viewBox="0 0 24 24"
                  width="15"
                  height="15"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2.1"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="m5 12.5 4.2 4.2L19 7" />
                </svg>
                {{ importing ? '正在导入…' : '确认导入' }}
              </button>
            </div>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.import-overlay {
  position: fixed;
  inset: 0;
  z-index: 2600;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 24px;
  overflow-y: auto;
  background:
    radial-gradient(
      1100px 520px at 16% 4%,
      rgba(var(--accent-bright-rgb, 15, 139, 141), 0.18),
      transparent 62%
    ),
    radial-gradient(
      900px 480px at 88% 98%,
      rgba(15, 86, 97, 0.2),
      transparent 60%
    ),
    rgba(8, 32, 41, 0.46);
  backdrop-filter: blur(10px) saturate(1.05);
  -webkit-backdrop-filter: blur(10px) saturate(1.05);
}

.import-entities-modal {
  position: relative;
  display: flex;
  flex-direction: column;
  width: min(820px, 100%);
  max-height: min(940px, calc(100vh - 48px));
  margin: auto;
  overflow: hidden;
  color: var(--text, #163243);
  background: linear-gradient(
    168deg,
    rgba(255, 255, 255, 0.98) 0%,
    rgba(246, 252, 252, 0.97) 58%,
    rgba(240, 249, 249, 0.97) 100%
  );
  border: 1px solid rgba(255, 255, 255, 0.78);
  border-radius: 24px;
  box-shadow:
    0 32px 90px rgba(6, 34, 43, 0.34),
    0 10px 28px rgba(6, 34, 43, 0.16),
    inset 0 1px 0 rgba(255, 255, 255, 0.9);
  outline: none;
}

.import-entities-modal:focus-visible {
  outline: 2px solid var(--accent-bright, #0f8b8d);
  outline-offset: 3px;
}

.import-entities-modal :where(button, input):focus-visible {
  outline: 2px solid var(--accent-bright, #0f8b8d);
  outline-offset: 2px;
}

/* ---------- Header ---------- */
.import-head {
  position: relative;
  display: flex;
  flex: none;
  gap: 16px;
  align-items: flex-start;
  justify-content: space-between;
  padding: 20px 24px 16px;
  overflow: hidden;
  background:
    radial-gradient(
      420px 150px at 0% 0%,
      rgba(var(--accent-bright-rgb, 15, 139, 141), 0.14),
      transparent 70%
    ),
    linear-gradient(180deg, rgba(255, 255, 255, 0.6), rgba(255, 255, 255, 0));
  border-bottom: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.1);
}

.import-head::after {
  position: absolute;
  top: 0;
  left: 24px;
  width: 58px;
  height: 3px;
  content: '';
  background: linear-gradient(
    90deg,
    var(--accent-bright, #0f8b8d),
    rgba(var(--accent-bright-rgb, 15, 139, 141), 0)
  );
  border-radius: 0 0 999px 999px;
}

.import-head-main {
  min-width: 0;
}

.import-eyebrow {
  display: inline-flex;
  gap: 7px;
  align-items: center;
  color: var(--accent-ink, #0f5661);
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.08em;
}

.import-eyebrow-dot {
  width: 7px;
  height: 7px;
  background: linear-gradient(
    135deg,
    var(--accent-bright, #0f8b8d),
    var(--accent, #0e7a7c)
  );
  border-radius: 999px;
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb, 14, 122, 124), 0.12);
}

.import-title {
  margin: 6px 0 0;
  color: #0d2c3a;
  font-size: 21px;
  font-weight: 700;
  letter-spacing: 0.01em;
  line-height: 1.3;
}

.import-subtitle {
  margin: 5px 0 0;
  color: #5b7181;
  font-size: 12.5px;
  line-height: 1.6;
}

.import-close {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  color: #4e6777;
  cursor: pointer;
  background: rgba(255, 255, 255, 0.72);
  border: 1px solid rgba(119, 152, 173, 0.22);
  border-radius: 11px;
  transition:
    color 0.16s ease,
    background 0.16s ease,
    border-color 0.16s ease,
    transform 0.16s ease;
}

.import-close:hover:not(:disabled) {
  color: #b42318;
  background: #fff;
  border-color: rgba(180, 35, 24, 0.28);
  transform: translateY(-1px);
}

.import-close:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

/* ---------- Body ---------- */
.import-body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 12px;
  min-height: 0;
  padding: 16px 24px 16px;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.import-body::-webkit-scrollbar,
.import-groups::-webkit-scrollbar {
  width: 8px;
  height: 8px;
}

.import-body::-webkit-scrollbar-thumb,
.import-groups::-webkit-scrollbar-thumb {
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.22);
  border: 2px solid transparent;
  border-radius: 999px;
  background-clip: padding-box;
}

.import-body::-webkit-scrollbar-track,
.import-groups::-webkit-scrollbar-track {
  background: transparent;
}

.import-card {
  padding: 13px 15px 14px;
  background: rgba(255, 255, 255, 0.72);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.12);
  border-radius: 16px;
  box-shadow: 0 2px 10px rgba(16, 56, 74, 0.035);
}

.import-card-head {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  justify-content: space-between;
}

.import-card-head-main {
  min-width: 0;
}

.import-card-title {
  display: flex;
  gap: 8px;
  align-items: center;
  color: #143946;
  font-size: 13.5px;
  font-weight: 650;
  line-height: 1.4;
}

.import-step {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 19px;
  height: 19px;
  color: #fff;
  font-size: 11px;
  font-weight: 700;
  background: linear-gradient(
    135deg,
    var(--accent-bright, #0f8b8d),
    var(--accent, #0e7a7c)
  );
  border-radius: 7px;
  box-shadow: 0 3px 8px rgba(var(--accent-rgb, 14, 122, 124), 0.24);
}

.import-card-hint {
  margin-top: 3px;
  color: #6a7f8d;
  font-size: 12px;
  line-height: 1.55;
}

.import-pick-wrap {
  display: flex;
  flex: none;
  gap: 8px;
  align-items: center;
}

.import-file-count {
  color: #5b7181;
  font-size: 12px;
  white-space: nowrap;
}

.import-pick-files {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  height: 34px;
  padding: 0 13px;
  color: var(--accent-ink, #0f5661);
  font-size: 12.5px;
  font-weight: 650;
  white-space: nowrap;
  cursor: pointer;
  background: linear-gradient(
    150deg,
    rgba(var(--accent-bright-rgb, 15, 139, 141), 0.14),
    rgba(255, 255, 255, 0.92)
  );
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.32);
  border-radius: 11px;
  box-shadow: 0 3px 10px rgba(var(--accent-rgb, 14, 122, 124), 0.1);
  transition:
    transform 0.16s ease,
    box-shadow 0.16s ease,
    border-color 0.16s ease,
    background 0.16s ease;
}

.import-pick-files:hover:not(:disabled) {
  background: #fff;
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.52);
  box-shadow: 0 7px 18px rgba(var(--accent-rgb, 14, 122, 124), 0.18);
  transform: translateY(-1px);
}

.import-pick-files:active:not(:disabled) {
  transform: translateY(0);
}

.import-pick-files:disabled {
  cursor: not-allowed;
  opacity: 0.55;
  box-shadow: none;
}

/* ---------- File list ---------- */
.import-file-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 11px;
}

.import-file-empty {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 12px 12px;
  color: #7a8d99;
  font-size: 12.5px;
  line-height: 1.5;
  background: rgba(246, 251, 251, 0.8);
  border: 1px dashed rgba(119, 152, 173, 0.36);
  border-radius: 12px;
}

.import-file-empty svg {
  flex: none;
  color: #8aa4b2;
}

.import-file-item {
  position: relative;
  display: flex;
  gap: 9px;
  align-items: center;
  padding: 7px 8px 7px 9px;
  background: rgba(255, 255, 255, 0.88);
  border: 1px solid rgba(119, 152, 173, 0.18);
  border-radius: 12px;
  transition:
    border-color 0.16s ease,
    box-shadow 0.16s ease;
}

.import-file-item:hover {
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.32);
  box-shadow: 0 4px 12px rgba(16, 56, 74, 0.05);
}

.import-file-type {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  min-width: 36px;
  height: 24px;
  padding: 0 7px;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.03em;
  border-radius: 7px;
}

.import-file-type.is-pdf,
.import-source-kind.is-pdf {
  color: #b5472b;
  background: rgba(214, 106, 74, 0.12);
  border: 1px solid rgba(214, 106, 74, 0.24);
}

.import-file-type.is-image,
.import-source-kind.is-image {
  color: var(--accent-ink, #0f5661);
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.1);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.22);
}

.import-file-main {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.import-file-name {
  overflow: hidden;
  color: #1d3d4c;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.45;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.import-file-path {
  overflow: hidden;
  color: #8a9ca8;
  font-size: 11.5px;
  line-height: 1.4;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.import-file-remove {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  color: #6f8492;
  cursor: pointer;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 8px;
  transition:
    color 0.16s ease,
    background 0.16s ease,
    border-color 0.16s ease;
}

.import-file-remove:hover:not(:disabled) {
  color: #b42318;
  background: #fff5f4;
  border-color: rgba(180, 35, 24, 0.22);
}

.import-file-remove:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

/* ---------- Mode ---------- */
.import-modes {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  margin-top: 11px;
}

.import-mode {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 3px;
  align-items: flex-start;
  padding: 11px 38px 11px 13px;
  text-align: left;
  cursor: pointer;
  background: rgba(255, 255, 255, 0.72);
  border: 1px solid rgba(119, 152, 173, 0.22);
  border-radius: 14px;
  transition:
    border-color 0.18s ease,
    box-shadow 0.18s ease,
    background 0.18s ease,
    transform 0.18s ease;
}

.import-mode:hover:not(:disabled) {
  background: #fff;
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.36);
  transform: translateY(-1px);
}

.import-mode.is-active {
  background: linear-gradient(
    152deg,
    rgba(var(--accent-bright-rgb, 15, 139, 141), 0.12),
    rgba(255, 255, 255, 0.97) 62%
  );
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.55);
  box-shadow:
    0 9px 22px rgba(var(--accent-rgb, 14, 122, 124), 0.13),
    inset 0 0 0 1px rgba(var(--accent-bright-rgb, 15, 139, 141), 0.16);
  transform: none;
}

.import-mode:disabled {
  cursor: not-allowed;
  opacity: 0.62;
}

.import-mode-mark {
  position: absolute;
  top: 11px;
  right: 11px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  color: #fff;
  background: rgba(255, 255, 255, 0.9);
  border: 1.5px solid rgba(119, 152, 173, 0.42);
  border-radius: 999px;
  transition:
    background 0.18s ease,
    border-color 0.18s ease;
}

.import-mode.is-active .import-mode-mark {
  background: linear-gradient(
    135deg,
    var(--accent-bright, #0f8b8d),
    var(--accent, #0e7a7c)
  );
  border-color: transparent;
  box-shadow: 0 3px 8px rgba(var(--accent-rgb, 14, 122, 124), 0.3);
}

.import-mode-title {
  color: #143946;
  font-size: 13px;
  font-weight: 650;
  line-height: 1.45;
}

.import-mode-desc {
  color: #5f7685;
  font-size: 12px;
  line-height: 1.55;
}

.import-mode-tag {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  margin-top: 4px;
  color: var(--accent-ink, #0f5661);
  font-size: 10.5px;
  font-weight: 650;
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.08);
  border-radius: 6px;
}

.import-mode.is-active .import-mode-tag {
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.14);
}

.import-mode-hint {
  display: flex;
  gap: 7px;
  align-items: flex-start;
  padding: 8px 10px;
  margin-top: 10px;
  color: #4c6474;
  font-size: 12px;
  line-height: 1.6;
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.055);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.1);
  border-radius: 10px;
}

.import-mode-hint svg {
  flex: none;
  margin-top: 2px;
  color: var(--accent, #0e7a7c);
}

/* ---------- Batch options ---------- */
.import-options-grid {
  display: grid;
  grid-template-columns: minmax(150px, 0.72fr) minmax(0, 1fr);
  gap: 12px 16px;
  margin-top: 11px;
}

.import-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.import-field--pages {
  grid-row: span 2;
}

.import-field--pages .import-field-hint {
  max-width: 190px;
}

.import-label {
  color: #34505f;
  font-size: 12px;
  font-weight: 650;
  line-height: 1.4;
}

.import-number-wrap {
  position: relative;
  display: flex;
  align-items: center;
  width: 100%;
  max-width: 150px;
}

.import-pages-per-paper {
  width: 100%;
  height: 36px;
  padding: 0 56px 0 12px;
  color: #123a47;
  font-size: 14px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
  background: #fff;
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.24);
  border-radius: 11px;
  box-shadow: inset 0 1px 2px rgba(16, 56, 74, 0.03);
  transition:
    border-color 0.16s ease,
    box-shadow 0.16s ease;
}

.import-pages-per-paper:hover:not(:disabled) {
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.48);
}

.import-pages-per-paper:focus {
  border-color: var(--accent, #0e7a7c);
  outline: none;
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb, 14, 122, 124), 0.14);
}

.import-pages-per-paper:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

.import-number-unit {
  position: absolute;
  right: 11px;
  color: #7b8e9b;
  font-size: 11.5px;
  pointer-events: none;
}

.import-field-hint {
  color: #6e8290;
  font-size: 12px;
  line-height: 1.55;
}

.import-field-hint.is-warn {
  color: #9a5b0b;
}

.import-segmented {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 4px;
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.06);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.12);
  border-radius: 12px;
}

.import-order,
.import-scope {
  flex: 1 1 0;
  min-width: 84px;
  height: 31px;
  padding: 0 9px;
  overflow: hidden;
  color: #4c6474;
  font-size: 12px;
  font-weight: 550;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 9px;
  transition:
    color 0.16s ease,
    background 0.16s ease,
    border-color 0.16s ease,
    box-shadow 0.16s ease;
}

.import-order:hover:not(:disabled),
.import-scope:hover:not(:disabled) {
  color: var(--accent-ink, #0f5661);
  background: rgba(255, 255, 255, 0.74);
}

.import-order.is-active,
.import-scope.is-active {
  color: var(--accent-ink, #0f5661);
  font-weight: 650;
  background: #fff;
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.28);
  box-shadow: 0 3px 10px rgba(var(--accent-rgb, 14, 122, 124), 0.13);
}

.import-order:disabled,
.import-scope:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

/* ---------- Stale hint ---------- */
.import-stale-hint {
  display: flex;
  gap: 7px;
  align-items: center;
  padding: 8px 11px;
  color: #8a5a12;
  font-size: 12px;
  line-height: 1.55;
  background: #fffaf0;
  border: 1px solid rgba(180, 120, 20, 0.24);
  border-radius: 11px;
}

.import-stale-hint svg {
  flex: none;
}

/* ---------- Preview ---------- */
.import-preview {
  display: flex;
  flex-direction: column;
  gap: 11px;
  padding: 13px 15px 14px;
  background: linear-gradient(
    170deg,
    rgba(var(--accent-bright-rgb, 15, 139, 141), 0.055),
    rgba(255, 255, 255, 0.82) 46%
  );
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.2);
  border-radius: 16px;
  box-shadow: 0 4px 16px rgba(16, 56, 74, 0.04);
}

.import-preview-head {
  display: flex;
  gap: 14px;
  align-items: flex-start;
  justify-content: space-between;
}

.import-preview-head-main {
  min-width: 0;
}

.import-preview-eyebrow {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  color: var(--accent-ink, #0f5661);
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.06em;
}

.import-summary {
  margin-top: 4px;
  color: #1d3d4c;
  font-size: 12.5px;
  font-weight: 550;
  line-height: 1.6;
  word-break: break-word;
}

.import-rule-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 7px;
}

.import-rule-chip {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  color: #46606e;
  font-size: 11px;
  font-weight: 550;
  background: rgba(255, 255, 255, 0.86);
  border: 1px solid rgba(119, 152, 173, 0.22);
  border-radius: 999px;
}

.import-preview-stats {
  display: flex;
  flex: none;
  gap: 8px;
}

.import-stat {
  display: flex;
  flex-direction: column;
  gap: 1px;
  align-items: center;
  justify-content: center;
  min-width: 62px;
  padding: 7px 10px;
  background: rgba(255, 255, 255, 0.92);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.16);
  border-radius: 12px;
  box-shadow: 0 3px 10px rgba(16, 56, 74, 0.04);
}

.import-stat strong {
  color: var(--accent-ink, #0f5661);
  font-size: 17px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  line-height: 1.15;
}

.import-stat span {
  color: #7a8d99;
  font-size: 10.5px;
  line-height: 1.3;
}

.import-preview-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.import-section-label {
  color: #5b7181;
  font-size: 11.5px;
  font-weight: 650;
  letter-spacing: 0.03em;
}

.import-source-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.import-source {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 5px 8px;
  background: rgba(255, 255, 255, 0.74);
  border: 1px solid rgba(119, 152, 173, 0.16);
  border-radius: 10px;
}

.import-source-kind {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  min-width: 34px;
  height: 21px;
  padding: 0 6px;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.03em;
  border-radius: 6px;
}

.import-source-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  color: #274553;
  font-size: 12px;
  font-weight: 550;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.import-source-pages {
  flex: none;
  color: #6e8290;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}

/* ---------- Warnings / blocked ---------- */
.import-warnings {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.import-warning {
  display: flex;
  gap: 7px;
  align-items: flex-start;
  padding: 8px 10px;
  color: #8a4b0f;
  font-size: 12px;
  line-height: 1.55;
  word-break: break-word;
  background: #fff8ec;
  border: 1px solid rgba(196, 128, 28, 0.28);
  border-radius: 10px;
}

.import-warning svg {
  flex: none;
  margin-top: 1px;
  color: #c07a1a;
}

.import-warning-text {
  min-width: 0;
}

.import-blocked {
  display: flex;
  gap: 7px;
  align-items: flex-start;
  padding: 8px 10px;
  color: #8f3a20;
  font-size: 12px;
  line-height: 1.55;
  word-break: break-word;
  background: #fff4f0;
  border: 1px solid rgba(196, 84, 44, 0.26);
  border-radius: 10px;
}

.import-blocked svg {
  flex: none;
  margin-top: 1px;
  color: #c2552e;
}

/* ---------- Groups ---------- */
.import-groups {
  display: flex;
  flex-direction: column;
  gap: 7px;
  max-height: 320px;
  padding-right: 4px;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.import-group {
  padding: 8px 10px 9px;
  background: rgba(255, 255, 255, 0.94);
  border: 1px solid rgba(119, 152, 173, 0.18);
  border-radius: 12px;
  box-shadow: 0 2px 8px rgba(16, 56, 74, 0.035);
  transition:
    border-color 0.16s ease,
    box-shadow 0.16s ease;
}

.import-group:hover {
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.32);
  box-shadow: 0 5px 14px rgba(var(--accent-rgb, 14, 122, 124), 0.09);
}

.import-group-head {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
  align-items: center;
}

.import-group-index {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  color: var(--accent-ink, #0f5661);
  font-size: 11px;
  font-weight: 700;
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.1);
  border-radius: 7px;
}

.import-group-code {
  min-width: 0;
  overflow: hidden;
  color: #143946;
  font-size: 12.5px;
  font-weight: 650;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.import-group-count {
  display: inline-flex;
  align-items: center;
  height: 21px;
  padding: 0 7px;
  margin-left: auto;
  color: #5b7181;
  font-size: 11px;
  font-weight: 550;
  font-variant-numeric: tabular-nums;
  background: rgba(119, 152, 173, 0.1);
  border-radius: 6px;
}

.import-group-pages {
  display: flex;
  flex-wrap: wrap;
  gap: 5px 6px;
  margin-top: 7px;
}

.import-page-chip {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  height: 24px;
  padding: 0 8px;
  overflow: hidden;
  color: #3d5867;
  font-size: 11.5px;
  line-height: 1.3;
  text-overflow: ellipsis;
  white-space: nowrap;
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.055);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.12);
  border-radius: 8px;
}

/* ---------- Error / footer ---------- */
.import-error {
  display: flex;
  flex: none;
  gap: 8px;
  align-items: flex-start;
  padding: 10px 24px;
  color: #a1281b;
  font-size: 12.5px;
  line-height: 1.55;
  word-break: break-word;
  background: #fff4f2;
  border-top: 1px solid rgba(196, 60, 40, 0.18);
  border-bottom: 1px solid rgba(196, 60, 40, 0.14);
}

.import-error svg {
  flex: none;
  margin-top: 1px;
}

.import-error-text {
  min-width: 0;
}

.import-foot {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  gap: 10px 16px;
  align-items: center;
  justify-content: space-between;
  padding: 13px 24px 16px;
  background: rgba(255, 255, 255, 0.68);
  border-top: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.1);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
}

.import-foot-status {
  display: flex;
  flex: 1 1 200px;
  gap: 7px;
  align-items: center;
  min-width: 0;
  color: #5b7181;
  font-size: 12px;
  line-height: 1.5;
}

.import-foot-actions {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  justify-content: flex-end;
}

.import-cancel-btn,
.import-preview-btn,
.import-confirm-btn {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  justify-content: center;
  height: 37px;
  padding: 0 15px;
  font-size: 13px;
  font-weight: 650;
  white-space: nowrap;
  cursor: pointer;
  border-radius: 11px;
  transition:
    transform 0.16s ease,
    box-shadow 0.16s ease,
    background 0.16s ease,
    border-color 0.16s ease,
    color 0.16s ease;
}

.import-cancel-btn {
  color: #4c6474;
  background: rgba(255, 255, 255, 0.86);
  border: 1px solid rgba(119, 152, 173, 0.28);
}

.import-cancel-btn:hover:not(:disabled) {
  color: #23404f;
  background: #fff;
  border-color: rgba(119, 152, 173, 0.46);
}

.import-preview-btn {
  color: var(--accent-ink, #0f5661);
  background: rgba(255, 255, 255, 0.92);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.4);
  box-shadow: 0 4px 12px rgba(var(--accent-rgb, 14, 122, 124), 0.1);
}

.import-preview-btn:hover:not(:disabled) {
  background: var(--accent-soft, #e6f6f4);
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.62);
  box-shadow: 0 7px 18px rgba(var(--accent-rgb, 14, 122, 124), 0.16);
  transform: translateY(-1px);
}

.import-confirm-btn {
  min-width: 112px;
  color: #fff;
  background: linear-gradient(
    135deg,
    var(--accent-bright, #0f8b8d) 0%,
    var(--accent, #0e7a7c) 100%
  );
  border: 1px solid transparent;
  box-shadow:
    0 9px 22px rgba(var(--accent-rgb, 14, 122, 124), 0.3),
    inset 0 1px 0 rgba(255, 255, 255, 0.22);
}

.import-confirm-btn:hover:not(:disabled) {
  box-shadow:
    0 12px 28px rgba(var(--accent-rgb, 14, 122, 124), 0.36),
    inset 0 1px 0 rgba(255, 255, 255, 0.26);
  transform: translateY(-1px);
}

.import-confirm-btn:active:not(:disabled),
.import-preview-btn:active:not(:disabled),
.import-pick-files:active:not(:disabled) {
  transform: translateY(0);
}

.import-cancel-btn:disabled,
.import-preview-btn:disabled,
.import-confirm-btn:disabled {
  cursor: not-allowed;
  opacity: 0.52;
  box-shadow: none;
  transform: none;
}

.import-spinner {
  display: inline-block;
  flex: none;
  width: 14px;
  height: 14px;
  border: 2px solid rgba(255, 255, 255, 0.42);
  border-top-color: #fff;
  border-radius: 999px;
  animation: import-spin 0.72s linear infinite;
}

.import-spinner.is-teal {
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.22);
  border-top-color: var(--accent, #0e7a7c);
}

@keyframes import-spin {
  to {
    transform: rotate(360deg);
  }
}

/* ---------- Transition ---------- */
.import-fade-enter-active,
.import-fade-leave-active {
  transition: opacity 0.18s ease;
}

.import-fade-enter-active .import-entities-modal,
.import-fade-leave-active .import-entities-modal {
  transition:
    transform 0.22s cubic-bezier(0.22, 1, 0.36, 1),
    opacity 0.18s ease;
}

.import-fade-enter-from,
.import-fade-leave-to {
  opacity: 0;
}

.import-fade-enter-from .import-entities-modal,
.import-fade-leave-to .import-entities-modal {
  opacity: 0;
  transform: translateY(14px) scale(0.985);
}

/* ---------- Responsive ---------- */
@media (max-width: 720px) {
  .import-overlay {
    padding: 12px;
  }

  .import-entities-modal {
    max-height: calc(100vh - 24px);
    border-radius: 19px;
  }

  .import-head {
    padding: 16px 16px 13px;
  }

  .import-head::after {
    left: 16px;
  }

  .import-body {
    padding: 13px 16px;
  }

  .import-error {
    padding: 9px 16px;
  }

  .import-foot {
    padding: 12px 16px 14px;
  }

  .import-modes,
  .import-options-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .import-field--pages {
    grid-row: auto;
  }

  .import-preview-head {
    flex-direction: column;
    gap: 9px;
  }

  .import-preview-stats {
    align-self: stretch;
  }

  .import-stat {
    flex: 1 1 0;
  }

  .import-file-path {
    display: none;
  }

  .import-groups {
    max-height: 280px;
  }
}

@media (max-width: 480px) {
  .import-card-head {
    flex-direction: column;
    gap: 9px;
  }

  .import-pick-wrap {
    align-self: stretch;
    justify-content: space-between;
  }

  .import-foot-actions {
    width: 100%;
  }

  .import-foot-actions > button {
    flex: 1 1 auto;
  }
}

@media (prefers-reduced-motion: reduce) {
  .import-fade-enter-active,
  .import-fade-leave-active,
  .import-fade-enter-active .import-entities-modal,
  .import-fade-leave-active .import-entities-modal {
    transition: none;
  }

  .import-spinner {
    animation-duration: 1.6s;
  }
}
</style>
