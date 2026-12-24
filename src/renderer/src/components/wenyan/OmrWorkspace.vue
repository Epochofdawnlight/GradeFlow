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
  PaperRecord,
  WenyanGradingJob,
  WenyanOmrBlock,
  WenyanOmrConfigInput,
  WenyanOmrMode,
  WenyanOmrRawResult,
  WenyanOmrRuleMode,
  WenyanQuestionResult,
  WenyanWorkbenchState,
} from '@preload/contracts';
import ResizeHandle from '@/components/common/ResizeHandle.vue';
import OmrWorkspaceCanvas from '@/components/wenyan/OmrWorkspaceCanvas.vue';
import OmrGridTuneModal from '@/components/wenyan/OmrGridTuneModal.vue';
import ModelPicker from '@/components/models/ModelPicker.vue';
import ReviewQueue from '@/components/wenyan/ReviewQueue.vue';
import { toImageSrc } from '@/utils/file';
import { readStoredWidth } from '@/utils/resizable';
import { formatPaperDisplay } from '@/utils/paperDisplay';
import {
  computeOmrManualCells,
  countLocatedBoxes,
  locatedCellRects,
  resolveOmrOptionCount,
} from '@/utils/omrGrid';
import {
  buildOmrReviewItems,
  reviewCountByPaper,
  reviewQidsForPaper,
  type ReviewQueueItem,
} from '@/utils/review';
import {
  buildTaskMarkMap,
  type TaskMarkInfo,
} from '@/utils/taskMarks';
import { useProjectsStore } from '@/stores/projects';
import { useWenyanStore } from '@/stores/wenyan';

const props = withDefaults(
  defineProps<{
    projectId: string;
    /** 工作台当前选中的答卷；无则默认第一份。 */
    initialPaperId?: string;
    /** 第十轮：逐份“本轮任务标记”（来自 utils/taskMarks.buildTaskMarkMap）。 */
    taskMarks?: Record<string, TaskMarkInfo>;
  }>(),
  {
    taskMarks: () => ({}),
  },
);

const emit = defineEmits<{
  (event: 'close'): void;
  (event: 'updated'): void;
}>();

const projectsStore = useProjectsStore();
const wenyan = useWenyanStore();

/* ------------------------------------------------------------------ */
/* 基础数据                                                             */
/* ------------------------------------------------------------------ */

const loading = ref(true);
const errorText = ref('');
const noticeText = ref('');
let noticeTimer: ReturnType<typeof setTimeout> | null = null;

/* 左栏宽度（第八轮）：localStorage 持久化，默认 260 / 210–380；拖拽手柄在左栏右缘。 */
const omrSideWidth = ref(
  readStoredWidth({
    storageKey: 'neuromark.omr.sideWidth',
    defaultWidth: 260,
    min: 210,
    max: 380,
  }),
);

const papers = computed<PaperRecord[]>(
  () => projectsStore.detail?.originals ?? [],
);
const projectName = computed(
  () => projectsStore.detail?.project?.name ?? '',
);
const selectedPaperId = ref(props.initialPaperId ?? '');
const selectedPaper = computed<PaperRecord | null>(
  () =>
    papers.value.find((paper) => paper.id === selectedPaperId.value) ?? null,
);
const selectedPaperLabel = computed(() => {
  const index = papers.value.findIndex(
    (paper) => paper.id === selectedPaperId.value,
  );
  const paper = selectedPaper.value;
  if (!paper) {
    return '未选择答卷';
  }
  return `第 ${index + 1} 份 · ${paper.paperCode}`;
});
const pages = computed(() => selectedPaper.value?.originalPages ?? []);
const pageIndex = ref(0);
const pageCount = computed(() => pages.value.length);
const currentPage = computed(() => pages.value[pageIndex.value] ?? null);
const pageImageSrc = computed(() => {
  const page = currentPage.value;
  if (!page) {
    return '';
  }
  const source = page.originalPath || page.scannedPath;
  if (!source) {
    return '';
  }
  return toImageSrc(
    source,
    page.originalPath ? page.originalVersion : page.scannedVersion,
  );
});
const hasImage = computed(() => Boolean(pageImageSrc.value));

const omrResults = computed<WenyanOmrRawResult[]>(
  () => wenyan.state?.omrResults ?? [],
);
const currentOmrResult = computed<WenyanOmrRawResult | null>(
  () =>
    omrResults.value.find(
      (item) => item.paperId === selectedPaperId.value,
    ) ?? null,
);

/* ------------------------------------------------------------------ */
/* 跨答卷需复核总览（选择题/机读）                                       */
/* ------------------------------------------------------------------ */

/** 展示文案清理：机读信息里的“请留意核对”→“请复核核对”，与专区“需复核”口径一致。 */
function cleanReviewText(value: unknown): string {
  return String(value ?? '')
    .replace(/请留意核对/g, '请复核核对')
    .replace(/留意/g, '复核')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 清单里的题目标题：机读结果的 label 在真实数据里统一是“机读选择题”，
 * 不包含题号；这里补上“第 N 题”，保证总览能一眼看出是哪道题。
 */
function formatReviewQuestionTitle(item: ReviewQueueItem): string {
  const title = String(item.questionTitle ?? '').trim();
  const qid = String(item.qid ?? '').trim();
  if (!title || title === '机读选择题' || title === `机读第 ${qid} 题`) {
    return `第 ${qid} 题`;
  }
  if (qid && title.includes(qid)) {
    return title;
  }
  return `第 ${qid} 题 · ${title}`;
}

/**
 * 全部答卷（不是当前答卷）的机读需复核清单：
 * 真实 40 份项目里是 6 份/6 题（needsAttention 且未人工改判）。
 * 改判后后端把该题 needsAttention 置 false 并返回最新 state，本 computed
 * 随 wenyan.state.omrResults 自动重算：已复核项消失、人数/题数自动更新。
 */
const reviewItems = computed<ReviewQueueItem[]>(() =>
  buildOmrReviewItems(papers.value, omrResults.value).map((item) => ({
    ...item,
    questionTitle: formatReviewQuestionTitle(item),
    reason: cleanReviewText(item.reason) || '需要人工复核',
  })),
);

const paperReviewCounts = computed(() => reviewCountByPaper(reviewItems.value));
const currentPaperReviewQids = computed(() =>
  reviewQidsForPaper(reviewItems.value, selectedPaperId.value),
);
const currentPaperReviewCount = computed(
  () => currentPaperReviewQids.value.length,
);

function paperReviewCount(paperId: string): number {
  return paperReviewCounts.value.get(paperId) ?? 0;
}

/** 答卷下拉选项后缀：` · 需复核 N 题`（N=0 时不显示）。 */
function paperReviewSuffix(paperId: string): string {
  const count = paperReviewCount(paperId);
  return count > 0 ? ` · 需复核 ${count} 题` : '';
}

/** 改判面板原因展示清理（“请留意核对”→“请复核核对”）。 */
function displayReviewReason(reason: unknown): string {
  return cleanReviewText(reason);
}

/* ------------------------------------------------------------------ */
/* 机读配置草稿 + 自动保存                                              */
/* ------------------------------------------------------------------ */

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function errorTextOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 第十轮：单次模型调用被停止（OperationCancelledError / 已暂停…）的识别。
 * 用于自动定位：停止不是失败，不显示红色错误。
 */
function isAbortError(error: unknown): boolean {
  if (!error) {
    return false;
  }
  const record = error as { code?: unknown; name?: unknown; message?: unknown };
  if (
    record.code === 'OPERATION_CANCELLED' ||
    record.name === 'OperationCancelledError'
  ) {
    return true;
  }
  return /已暂停|已停止|已取消|OPERATION_CANCELLED/.test(
    String(record.message ?? error),
  );
}

function clampInt(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  const num = Math.round(Number(value));
  if (!Number.isFinite(num)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, num));
}

function emptyOmrDraft(): WenyanOmrConfigInput {
  const questionCount = 15;
  return {
    enabled: true,
    questionCount,
    optionCount: 4,
    scores: Array.from({ length: questionCount }, () => 2),
    answerKey: '',
    modes: Array.from(
      { length: questionCount },
      () => 'single' as WenyanOmrRuleMode,
    ),
    multiMaxSelect: 3,
    wrongPoint: 0,
    defaultScore: 2,
    defaultMode: 'single',
    layout: {
      columns: 3,
      rowsPerColumn: 5,
      labelRatio: 0.17,
      topSkip: 0,
      bottomSkip: 0,
      gapRatio: 0.03,
    },
    region: null,
    locatedBoxes: null,
    regions: [],
    ruleOverrides: Array.from({ length: questionCount }, () => ({})),
    mode: 'bubble',
    alignEnabled: false,
    alignMinCorrelation: 0.85,
    alignMaxSide: 1600,
    alignMotion: 'affine',
  };
}

/** 把后端 state.omr 规整为可编辑草稿；手动网格四项位置参数统一回退内置 0.17/0/0/0.03。 */
function draftFromState(omr: WenyanOmrConfigInput): WenyanOmrConfigInput {
  const questionCount = clampInt(omr.questionCount, 1, 100, 15);
  const scores = Array.from({ length: questionCount }, (_, index) => {
    const value = Number(omr.scores?.[index]);
    return Number.isFinite(value) && value >= 0 ? value : 2;
  });
  const modes = Array.from({ length: questionCount }, (_, index) => {
    const mode = omr.modes?.[index];
    return mode === 'partial' || mode === 'exact'
      ? mode
      : ('single' as WenyanOmrRuleMode);
  });
  const rawOverrides = Array.isArray(omr.ruleOverrides)
    ? omr.ruleOverrides
    : [];
  const ruleOverrides = Array.from({ length: questionCount }, (_, index) => ({
    ...(rawOverrides[index] ?? {}),
  }));
  const regions = Array.isArray(omr.regions)
    ? (clone(omr.regions) as WenyanOmrBlock[])
    : [];
  const rawLayout = (omr.layout ?? {}) as Partial<WenyanOmrConfigInput['layout']>;
  const score = Number(omr.defaultScore);
  const defaultScore =
    Number.isFinite(score) && score >= 0
      ? Math.min(1000, score)
      : 2;
  const defaultMode: WenyanOmrRuleMode =
    omr.defaultMode === 'partial' || omr.defaultMode === 'exact'
      ? omr.defaultMode
      : 'single';
  return {
    enabled: Boolean(omr.enabled) || regions.length > 0,
    questionCount,
    optionCount: clampInt(omr.optionCount, 2, 8, 4),
    scores,
    answerKey: String(omr.answerKey ?? ''),
    modes,
    multiMaxSelect: clampInt(omr.multiMaxSelect, 2, 7, 3),
    wrongPoint: Number.isFinite(Number(omr.wrongPoint))
      ? Number(omr.wrongPoint)
      : 0,
    defaultScore,
    defaultMode,
    layout: {
      columns: clampInt(rawLayout.columns, 1, 20, 3),
      rowsPerColumn: clampInt(rawLayout.rowsPerColumn, 1, 100, 5),
      labelRatio: 0.17,
      topSkip: 0,
      bottomSkip: 0,
      gapRatio: 0.03,
    },
    region: omr.region ? clone(omr.region) : null,
    locatedBoxes: omr.locatedBoxes ? clone(omr.locatedBoxes) : null,
    regions,
    ruleOverrides,
    mode: omr.mode === 'hand' ? 'hand' : 'bubble',
    alignEnabled: false,
    alignMinCorrelation: 0.85,
    alignMaxSide: 1600,
    alignMotion: 'affine',
  };
}

const draft = ref<WenyanOmrConfigInput>(emptyOmrDraft());
const draftVersion = ref(0);
let suppressDraftWatch = false;
const dirty = ref(false);
const saving = ref(false);
const saveError = ref('');
const savedAt = ref(0);
let savingPromise: Promise<boolean> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

const saveState = computed<{
  state: 'saved' | 'saving' | 'dirty' | 'error';
  label: string;
  title: string;
}>(() => {
  if (saveError.value) {
    return {
      state: 'error',
      label: '保存失败',
      title: saveError.value,
    };
  }
  if (saving.value) {
    return {
      state: 'saving',
      label: '保存中…',
      title: '正在自动保存机读配置',
    };
  }
  if (dirty.value) {
    return {
      state: 'dirty',
      label: '有未保存修改',
      title: '修改会在约 0.6 秒后自动保存',
    };
  }
  return {
    state: 'saved',
    label: '已保存',
    title: savedAt.value
      ? `上次保存 ${new Date(savedAt.value).toLocaleTimeString()}`
      : '机读配置已保存',
  };
});

/**
 * 顶部提示。默认 4.5 秒自动消失；`sticky=true` 时保留到下一次任务/提示覆盖
 * （用于“已暂停/已中断/部分失败/已取消”这类需要用户看清的状态提示）。
 */
function setNotice(text: string, sticky = false): void {
  noticeText.value = text;
  if (noticeTimer) {
    clearTimeout(noticeTimer);
    noticeTimer = null;
  }
  if (sticky) {
    return;
  }
  noticeTimer = setTimeout(() => {
    noticeText.value = '';
    noticeTimer = null;
  }, 4500);
}

/** 清除顶部提示（开始新识别/继续/失败时避免残留旧状态）。 */
function clearNotice(): void {
  noticeText.value = '';
  if (noticeTimer) {
    clearTimeout(noticeTimer);
    noticeTimer = null;
  }
}

function setColumnError(key: string, message: string): void {
  columnErrors.value = { ...columnErrors.value, [key]: message };
}

function clearColumnError(key: string): void {
  if (!columnErrors.value[key]) {
    return;
  }
  const next = { ...columnErrors.value };
  delete next[key];
  columnErrors.value = next;
}

const columnErrors = ref<Record<string, string>>({});

function blockKey(block: WenyanOmrBlock, index: number): string {
  return block.id || `idx-${index}`;
}

function syncMirrors(): void {
  const first = draft.value.regions[0];
  draft.value.region = first
    ? {
        pageIndex: first.pageIndex,
        x: first.x,
        y: first.y,
        width: first.width,
        height: first.height,
      }
    : null;
  draft.value.locatedBoxes = first?.locatedBoxes ?? null;
}

function scheduleAutosave(): void {
  if (saveTimer) {
    clearTimeout(saveTimer);
  }
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void performSave();
  }, 650);
}

function performSave(): Promise<boolean> {
  if (savingPromise) {
    return savingPromise;
  }
  syncMirrors();
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const snapshot = clone(draft.value);
  const version = draftVersion.value;
  saving.value = true;
  saveError.value = '';
  const task = (async (): Promise<boolean> => {
    try {
      await wenyan.saveOmrConfig(props.projectId, snapshot);
      savedAt.value = Date.now();
      if (draftVersion.value === version) {
        dirty.value = false;
      } else {
        dirty.value = true;
        scheduleAutosave();
      }
      return true;
    } catch (error) {
      saveError.value = errorTextOf(error);
      dirty.value = true;
      return false;
    } finally {
      saving.value = false;
      savingPromise = null;
    }
  })();
  savingPromise = task;
  return task;
}

async function flushSave(): Promise<boolean> {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (savingPromise) {
    const ok = await savingPromise;
    if (!ok) {
      return false;
    }
  }
  if (!dirty.value) {
    return true;
  }
  return performSave();
}

watch(
  draft,
  () => {
    if (suppressDraftWatch) {
      return;
    }
    draftVersion.value += 1;
    dirty.value = true;
    if (saveError.value) {
      saveError.value = '';
    }
    scheduleAutosave();
  },
  { deep: true, flush: 'sync' },
);

function applyStateToDraft(
  omr: WenyanOmrConfigInput,
  options: { keepSelection?: boolean } = {},
): void {
  suppressDraftWatch = true;
  draft.value = draftFromState(omr);
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!options.keepSelection) {
    selectedBlockIndex.value = draft.value.regions.length ? 0 : null;
  } else if (
    selectedBlockIndex.value !== null &&
    selectedBlockIndex.value >= draft.value.regions.length
  ) {
    selectedBlockIndex.value = draft.value.regions.length
      ? draft.value.regions.length - 1
      : null;
  }
  draftVersion.value += 1;
  dirty.value = false;
  saveError.value = '';
  columnErrors.value = {};
  suppressDraftWatch = false;
}

/* ------------------------------------------------------------------ */
/* 选择 / 页面 / 分区                                                    */
/* ------------------------------------------------------------------ */

const selectedBlockIndex = ref<number | null>(null);
const authoringMode = ref<WenyanOmrMode>('bubble');
const addMode = ref(false);
const qidBoxMode = ref(false);
const detectingQids = ref(false);
const pendingDetectedQids = ref<string[]>([]);
const tuneIndex = ref<number | null>(null);
/** 分区标注（细边框 + 块外序号徽标）可见性；off 时 block/徽标/采样框都不渲染。 */
const showRegions = ref(true);
/** 采样框可见性；分区隐藏时采样框也隐藏（分区是标注总开关）。 */
const showSamples = ref(true);

function toggleRegions(): void {
  showRegions.value = !showRegions.value;
}

function toggleSamples(): void {
  showSamples.value = !showSamples.value;
}

/** H 一键全隐/恢复：任一标注可见 → 全部隐藏；全部隐藏 → 全部恢复。 */
function toggleAllAnnotations(): void {
  const next = !(showRegions.value || showSamples.value);
  showRegions.value = next;
  showSamples.value = next;
}

const blockRanges = computed(() => {
  let used = 0;
  return draft.value.regions.map((block, index) => {
    const count = Math.max(
      1,
      Math.min(100, Math.round(Number(block.questionCount) || 1)),
    );
    const range = {
      index,
      start: used + 1,
      end: used + count,
      count,
      block,
      blockIndex: index,
    };
    used += count;
    return range;
  });
});

const selectedBlock = computed<WenyanOmrBlock | null>(
  () =>
    selectedBlockIndex.value !== null
      ? (draft.value.regions[selectedBlockIndex.value] ?? null)
      : null,
);
const selectedRange = computed(() => {
  const index = selectedBlockIndex.value;
  return index !== null ? (blockRanges.value[index] ?? null) : null;
});

function blockModeOf(block: WenyanOmrBlock): WenyanOmrMode {
  return block.mode === 'hand' || block.mode === 'bubble'
    ? block.mode
    : draft.value.mode === 'hand'
      ? 'hand'
      : 'bubble';
}

function blockOptionCount(block: WenyanOmrBlock): number {
  return resolveOmrOptionCount(block, draft.value.optionCount);
}

function blockRangeText(start: number, end: number, questionNumbers?: string[]): string {
  if (Array.isArray(questionNumbers) && questionNumbers.length > 0) {
    if (questionNumbers.length <= 6) {
      return `第 ${questionNumbers.join('、')} 题`;
    }
    return `第 ${questionNumbers[0]}…${questionNumbers[questionNumbers.length - 1]} 题（${questionNumbers.length}题）`;
  }
  return start === end ? `第 ${start} 题` : `第 ${start}–${end} 题`;
}

/** 采样方式的短标签：手写块交视觉模型；填涂块定位框完整用定位框，否则手动网格。 */
function blockSamplingLabel(block: WenyanOmrBlock): string {
  if (blockModeOf(block) === 'hand') {
    return '手写表格';
  }
  return countLocatedBoxes(block, blockOptionCount(block)).complete
    ? '定位框'
    : '手动网格';
}

function blockLabel(
  index: number,
  start: number,
  end: number,
  optionCount: number,
  mode: WenyanOmrMode,
): string {
  return `${mode === 'hand' ? '手写区' : '填涂区'} ${index + 1} · ${blockRangeText(
    start,
    end,
  )} · ${optionCount} 选项`;
}

interface CanvasBlockLike {
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
  label: string;
  mode: WenyanOmrMode;
  selected: boolean;
  samples: Array<{
    x: number;
    y: number;
    w: number;
    h: number;
    qid: number;
    option: string;
    kind: 'manual' | 'located';
  }>;
}

const canvasBlocks = computed<CanvasBlockLike[]>(() => {
  const page = pageIndex.value;
  const layout = draft.value.layout;
  const result: CanvasBlockLike[] = [];
  for (const [index, block] of draft.value.regions.entries()) {
    if (Math.round(Number(block.pageIndex) || 0) !== page) {
      continue;
    }
    const range = blockRanges.value[index];
    if (!range) {
      continue;
    }
    const mode = blockModeOf(block);
    const optionCount = blockOptionCount(block);
    const samples: CanvasBlockLike['samples'] = [];
    if (mode === 'bubble') {
      const located = countLocatedBoxes(block, optionCount);
      if (located.complete) {
        for (const cell of locatedCellRects(block, optionCount)) {
          samples.push({
            x: cell.x,
            y: cell.y,
            w: cell.w,
            h: cell.h,
            qid: range.start + cell.qid - 1,
            option: cell.label,
            kind: 'located',
          });
        }
      } else {
        for (const cell of computeOmrManualCells(block, layout, optionCount)
          .cells) {
          samples.push({
            x: cell.x,
            y: cell.y,
            w: cell.w,
            h: cell.h,
            qid: range.start + cell.qid - 1,
            option: cell.label,
            kind: 'manual',
          });
        }
      }
    }
    result.push({
      index,
      x: Number(block.x) || 0,
      y: Number(block.y) || 0,
      width: Number(block.width) || 0,
      height: Number(block.height) || 0,
      label: blockLabel(index, range.start, range.end, optionCount, mode),
      mode,
      selected: selectedBlockIndex.value === index,
      samples,
    });
  }
  return result;
});

/** 画布上方工具条里的当前分区完整信息（完整标签不压在题面上）。 */
const selectionInfo = computed(() => {
  const block = selectedBlock.value;
  const index = selectedBlockIndex.value;
  if (!block || index === null) {
    return '当前分区：未选中（点画布分区或左栏列表选择）';
  }
  const range = selectedRange.value;
  const mode = blockModeOf(block);
  const rangeText = range ? blockRangeText(range.start, range.end) : '';
  return `当前分区：${mode === 'hand' ? '手写区' : '填涂区'} ${
    index + 1
  } · ${rangeText} · ${blockOptionCount(block)} 选项 · ${blockSamplingLabel(
    block,
  )}`;
});

/* ------------------------------------------------------------------ */
/* 自动保存 / 定位 / 识别 状态                                          */
/* ------------------------------------------------------------------ */

const locating = ref(false);
const locatingTarget = ref<'selected' | 'all' | ''>('');
const locatedStatus = ref('');
/** 第十轮：自动定位的单次操作 ID（停止定位时按它取消后端请求）。 */
const locateOpId = ref('');
const locateStopping = ref(false);
const recognizing = ref(false);
const jobText = ref('');
const fixing = ref(false);
const busy = computed(
  () => locating.value || recognizing.value || fixing.value,
);

/* ------------------------------------------------------------------ */
/* 第十轮：OMR 批处理任务（暂停 / 继续 / 取消 / 中断恢复 / 本轮标记）      */
/* ------------------------------------------------------------------ */

/** 任务仍在推进的状态（含暂停/继续/取消过渡态）；其余状态由轮询收尾。 */
const ACTIVE_JOB_STATUSES = new Set([
  'queued',
  'running',
  'pausing',
  'resuming',
  'cancelling',
]);

/** 暂停请求进行中（'' | 'now' | 'after-current'）。 */
const pausing = ref<'' | 'now' | 'after-current'>();
/** 当前跟踪中的任务 id（启动、继续、挂载接管时记录，用于暂停请求）。 */
const trackedJobId = ref('');
let unmounted = false;
let attachingJob = false;

function jobKindLabel(kind: WenyanGradingJob['kind']): string {
  switch (kind) {
    case 'omr':
      return '选择题批改';
    case 'trial':
      return '试阅';
    case 'identity':
      return '身份识别';
    case 'grading':
    default:
      return '批阅';
  }
}

/** 待续份数：优先用任务返回的 pending；缺失时按 total - completed - failed 兜底。 */
function jobPending(job: WenyanGradingJob): number {
  const explicit = Number(job.pending);
  if (Number.isFinite(explicit) && explicit >= 0) {
    return Math.max(0, Math.round(explicit));
  }
  return Math.max(
    0,
    Number(job.total || 0) - Number(job.completed || 0) - Number(job.failed || 0),
  );
}

/**
 * 继续任务时实际还要处理的份数 = 待续 pending + 失败待重试 failed
 * （resumeTask 会把 failed 重置为 pending 重试；partial/failed 的 pending 为 0）。
 */
function jobRemaining(job: WenyanGradingJob): number {
  return jobPending(job) + Math.max(0, Number(job.failed) || 0);
}

const activeOmrJob = computed<WenyanGradingJob | null>(() => {
  const job = wenyan.activeJob;
  return job && job.kind === 'omr' ? job : null;
});
const resumableOmrJob = computed<WenyanGradingJob | null>(() => {
  const job = wenyan.resumableJob;
  return job && job.kind === 'omr' ? job : null;
});
const resumableOtherJob = computed<WenyanGradingJob | null>(() => {
  const job = wenyan.resumableJob;
  return job && job.kind !== 'omr' ? job : null;
});
const otherActiveJob = computed<WenyanGradingJob | null>(() => {
  const job = wenyan.activeJob;
  return job && job.kind !== 'omr' ? job : null;
});

/** 当前要展示的 OMR 任务：运行中优先；否则为可继续的暂停/中断/部分失败 OMR 任务。 */
const taskJob = computed<WenyanGradingJob | null>(
  () => activeOmrJob.value ?? resumableOmrJob.value,
);
const taskRunning = computed(() => Boolean(activeOmrJob.value));
const taskResumable = computed(() => Boolean(resumableOmrJob.value));
const taskStatusText = computed(() => {
  const job = taskJob.value;
  if (!job) {
    return '';
  }
  const total = Math.max(0, Number(job.total) || 0);
  const completed = Math.max(0, Number(job.completed) || 0);
  const failed = Math.max(0, Number(job.failed) || 0);
  const pending = jobPending(job);
  const failedPart = failed > 0 ? ` · 失败 ${failed}` : '';
  switch (job.status) {
    case 'paused':
      return `已暂停 · 已完成 ${completed} / 共 ${total} · 待续 ${pending}${failedPart}`;
    case 'interrupted':
      return `已中断 · 已完成 ${completed} / 共 ${total} · 待续 ${pending}${failedPart}`;
    case 'partial':
      return `部分失败 · 已完成 ${completed} / 共 ${total}${failedPart}`;
    case 'failed':
      return `失败待重试 · 已完成 ${completed} / 共 ${total}${failedPart}`;
    case 'pausing':
      return `正在暂停 · 已完成 ${completed} / 共 ${total}`;
    case 'resuming':
      return `正在继续 · 已完成 ${completed} / 共 ${total}`;
    case 'cancelling':
      return `正在取消 · 已完成 ${completed} / 共 ${total}`;
    case 'queued':
      return `排队中 · 已完成 ${completed} / 共 ${total}`;
    default:
      // 请求已发出、后端尚未切到 pausing 的短暂过渡：直接提示用户“完成当前份后暂停”。
      if (pausing.value === 'after-current') {
        return `进行中 · 已完成 ${completed} / 共 ${total} · 完成当前份后暂停`;
      }
      if (pausing.value === 'now') {
        return `进行中 · 已完成 ${completed} / 共 ${total} · 正在暂停`;
      }
      return `进行中 · 已完成 ${completed} / 共 ${total}`;
  }
});
const taskControlsClass = computed(() => ({
  'is-running':
    taskRunning.value &&
    taskJob.value?.status !== 'pausing' &&
    taskJob.value?.status !== 'cancelling',
  'is-paused': taskJob.value?.status === 'paused',
  'is-interrupted': taskJob.value?.status === 'interrupted',
  'is-partial':
    taskJob.value?.status === 'partial' || taskJob.value?.status === 'failed',
}));
/** 暂停/取消按钮仅在任务处于 queued/running 时可点（pausing/resuming/cancelling 过渡态禁用防抖）。 */
const taskCanPause = computed(
  () =>
    taskRunning.value &&
    (taskJob.value?.status === 'queued' || taskJob.value?.status === 'running'),
);
const taskCancelling = computed(
  () => wenyan.cancelling || taskJob.value?.status === 'cancelling',
);

const resumablePendingCount = computed(() => {
  const job = resumableOmrJob.value;
  return job ? jobRemaining(job) : 0;
});
/** `批改全部` 在存在可继续 OMR 任务时变为 `继续批改（剩余 K 份）`（K = 待续 + 失败待重试）。 */
const batchLabel = computed(() =>
  resumableOmrJob.value
    ? `继续批改（剩余 ${resumablePendingCount.value} 份）`
    : '批改全部',
);
/** 当前份按钮：识别中/可继续 OMR 任务存在时禁用（避免新任务取代可继续任务）。 */
const currentDisabled = computed(
  () =>
    busy.value ||
    loading.value ||
    Boolean(activeOmrJob.value) ||
    Boolean(resumableOmrJob.value),
);
const currentTitle = computed(() => {
  if (activeOmrJob.value) {
    return '识别批改进行中，请等待完成或先暂停/取消';
  }
  if (resumableOmrJob.value) {
    return `请先继续批改（剩余 ${resumablePendingCount.value} 份）或放弃未完成的识别批改任务`;
  }
  if (resumableOtherJob.value) {
    return `当前有未完成的${jobKindLabel(resumableOtherJob.value.kind)}任务，请先继续或放弃`;
  }
  if (otherActiveJob.value) {
    return `当前有正在进行的${jobKindLabel(otherActiveJob.value.kind)}任务，请等待完成`;
  }
  return '识别并批改当前答卷的机读选择题';
});
const batchDisabled = computed(
  () => busy.value || loading.value || Boolean(activeOmrJob.value),
);
const batchTitle = computed(() => {
  if (activeOmrJob.value) {
    return '识别批改进行中，可先暂停或取消';
  }
  if (resumableOmrJob.value) {
    return `继续未完成的识别批改（剩余 ${resumablePendingCount.value} 份），已完成的答卷会跳过`;
  }
  if (resumableOtherJob.value) {
    return `当前有未完成的${jobKindLabel(resumableOtherJob.value.kind)}任务，请先继续或放弃`;
  }
  if (otherActiveJob.value) {
    return `当前有正在进行的${jobKindLabel(otherActiveJob.value.kind)}任务，请等待完成`;
  }
  return '识别并批改全部答卷的机读选择题';
});

/** 非 OMR 的未完成任务会阻止/提示：避免 OMR 新任务自动放弃它们。 */
function omrTaskBlockReason(): string {
  const resumable = resumableOtherJob.value;
  if (resumable) {
    return `当前有未完成的${jobKindLabel(resumable.kind)}任务，请先在任务条继续或放弃。`;
  }
  const active = otherActiveJob.value;
  if (active) {
    return `当前有正在进行的${jobKindLabel(active.kind)}任务，请等待完成或先暂停/取消。`;
  }
  return '';
}

/**
 * 逐份“本轮任务标记”：存在 OMR 任务（运行中/可继续）时按该任务项推导（与 Workbench 传入的
 * taskMarks 同源，且不会混入其他 kind 任务的标记）；否则沿用 Workbench 传入的 taskMarks。
 */
const resolvedTaskMarks = computed<Record<string, TaskMarkInfo>>(() => {
  const job = taskJob.value;
  const items = wenyan.taskItems;
  if (job && items.length && items.every((item) => item.jobId === job.id)) {
    return buildTaskMarkMap(items, job);
  }
  return props.taskMarks ?? {};
});
const currentTaskMark = computed<TaskMarkInfo | null>(() =>
  selectedPaperId.value
    ? (resolvedTaskMarks.value[selectedPaperId.value] ?? null)
    : null,
);
function paperTaskMark(paperId: string): TaskMarkInfo | null {
  return resolvedTaskMarks.value[paperId] ?? null;
}
/** 答卷下拉选项后缀：` · 本轮已完成` / ` · 已抄录·待续` 等（无标记时不显示）。 */
function paperMarkSuffix(paperId: string): string {
  const mark = paperTaskMark(paperId);
  return mark ? ` · ${mark.label}` : '';
}

/* ------------------------------------------------------------------ */
/* 新增分区弹窗                                                         */
/* ------------------------------------------------------------------ */

interface AddDialogState {
  pageIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
  questionCount: number | string;
  columns: number | string;
  columnCountsText: string;
  optionCount: number | string;
  mode: WenyanOmrMode;
}

const addDialog = ref<AddDialogState | null>(null);
const addDialogError = ref('');

const addDialogRemaining = computed(() => {
  const used = draft.value.regions.reduce(
    (sum, block) => sum + Math.max(1, Math.round(Number(block.questionCount) || 1)),
    0,
  );
  return Math.max(0, draft.value.questionCount - used);
});
const addDialogRange = computed(() => {
  const dialog = addDialog.value;
  const used = draft.value.regions.reduce(
    (sum, block) => sum + Math.max(1, Math.round(Number(block.questionCount) || 1)),
    0,
  );
  const count = Math.max(1, Math.round(Number(dialog?.questionCount) || 1));
  return { start: used + 1, end: used + count };
});

function toggleAddMode(): void {
  if (busy.value || loading.value) {
    return;
  }
  if (!pendingDetectedQids.value.length) {
    // 强制先框选题号区并识别题号，再框选答题区（与主观题框题逻辑完全一致）
    toggleQidBoxMode();
    return;
  }
  addDialog.value = null;
  addDialogError.value = '';
  qidBoxMode.value = false;
  addMode.value = !addMode.value;
  if (addMode.value) {
    errorText.value = '';
    setNotice(
      `请框选对应答题区（已识别题号：${pendingDetectedQids.value.join('、')}，共 ${pendingDetectedQids.value.length} 题）`,
      true,
    );
  }
}

function clearPendingDetectedQids(): void {
  pendingDetectedQids.value = [];
  addMode.value = false;
  clearNotice();
}

function toggleQidBoxMode(): void {
  if (busy.value || loading.value || detectingQids.value || !selectedPaperId.value) {
    return;
  }
  addDialog.value = null;
  addDialogError.value = '';
  addMode.value = false;
  qidBoxMode.value = !qidBoxMode.value;
  if (qidBoxMode.value) {
    errorText.value = '';
    setNotice(
      '第 ① 步：请在答题卡上拖动框选选择题「题号区」（如 1、2、5、6、7、10），松手后自动识别题号',
      true,
    );
  }
}

async function detectOmrQidsFromRect(
  rect: { pageIndex: number; x: number; y: number; width: number; height: number },
  explicitBlockIndex?: number | null,
): Promise<void> {
  if (!selectedPaperId.value || detectingQids.value) {
    return;
  }
  detectingQids.value = true;
  errorText.value = '';
  setNotice('正在识别框选区域内的选择题题号…', true);
  try {
    const res = await window.neuromark.wenyan.detectQids(props.projectId, {
      paperId: selectedPaperId.value,
      pageIndex: rect.pageIndex,
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
    });
    const seen = new Set<string>();
    const extracted: string[] = [];
    for (const item of res.qids ?? []) {
      const cleaned = String(item.raw || item.base || '')
        .replace(/^第\s*/g, '')
        .replace(/\s*题$/g, '')
        .trim();
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      extracted.push(cleaned);
    }
    if (!extracted.length) {
      errorText.value = '未在该区域识别到有效题号，请框大一点包含完整题号，或在左侧手动填写。';
      clearNotice();
      return;
    }
    const targetIdx = explicitBlockIndex !== undefined ? explicitBlockIndex : null;
    if (targetIdx !== null && targetIdx >= 0 && targetIdx < draft.value.regions.length) {
      updateBlock(targetIdx, {
        questionNumbers: extracted,
        questionCount: extracted.length,
      });
      setNotice(
        `已识别第 ${targetIdx + 1} 块题号：${extracted.join('、')}（共 ${extracted.length} 题）`,
      );
      void performSave();
    } else {
      pendingDetectedQids.value = extracted;
      addMode.value = true;
      setNotice(
        `第 ① 步完成（已识别 ${extracted.join('、')}，共 ${extracted.length} 题）→ 第 ② 步：请直接在答题卡上框选对应的选择题答题区`,
        true,
      );
    }
  } catch (err) {
    errorText.value = `题号识别失败：${errorTextOf(err)}`;
    clearNotice();
  } finally {
    detectingQids.value = false;
  }
}

function handleDetectSelectedBlockQids(): void {
  const idx = selectedBlockIndex.value;
  const block = selectedBlock.value;
  if (idx === null || !block) return;
  void detectOmrQidsFromRect(
    {
      pageIndex: block.pageIndex,
      x: block.x,
      y: block.y,
      width: block.width,
      height: block.height,
    },
    idx,
  );
}

function cancelAddBlock(): void {
  addDialog.value = null;
  addDialogError.value = '';
  addMode.value = false;
  qidBoxMode.value = false;
}

function handleAddRegion(rect: {
  x: number;
  y: number;
  width: number;
  height: number;
}): void {
  if (busy.value || loading.value) {
    return;
  }
  if (qidBoxMode.value) {
    qidBoxMode.value = false;
    void detectOmrQidsFromRect({
      pageIndex: pageIndex.value,
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
    });
    return;
  }
  addMode.value = false;
  const remaining = addDialogRemaining.value;
  const defaultCount = pendingDetectedQids.value.length
    ? pendingDetectedQids.value.length
    : Math.max(1, Math.min(5, remaining || 1));
  addDialog.value = {
    pageIndex: pageIndex.value,
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: rect.height,
    questionCount: defaultCount,
    columns: 1,
    columnCountsText: '',
    optionCount: clampInt(draft.value.optionCount, 2, 8, 4),
    mode: authoringMode.value,
  };
  addDialogError.value = '';
  errorText.value = '';
}

function confirmAddBlock(): void {
  const dialog = addDialog.value;
  if (!dialog || busy.value) {
    return;
  }
  const count = clampInt(Number(dialog.questionCount), 1, 100, 1);
  let columns = clampInt(Number(dialog.columns), 1, 20, 1);
  const optionCount = clampInt(Number(dialog.optionCount), 2, 8, 4);
  const mode: WenyanOmrMode = dialog.mode === 'hand' ? 'hand' : 'bubble';
  let columnCounts: number[] | undefined;
  const rawColumns = String(dialog.columnCountsText ?? '').trim();
  if (rawColumns) {
    const parsed = parseColumnCountsText(rawColumns);
    if (parsed.error || !parsed.counts) {
      addDialogError.value = parsed.error || '每列题量需为正整数，用逗号或空格分隔';
      return;
    }
    const sum = parsed.counts.reduce((total, item) => total + item, 0);
    if (sum !== count) {
      addDialogError.value = `合计 ${sum} 题，与本块 ${count} 题不一致`;
      return;
    }
    columnCounts = parsed.counts;
    columns = parsed.counts.length;
  }
  const regions = draft.value.regions;
  const used = regions.reduce(
    (sum, block) => sum + Math.max(1, Math.round(Number(block.questionCount) || 1)),
    0,
  );
  const attachedQids =
    pendingDetectedQids.value.length === count
      ? [...pendingDetectedQids.value]
      : undefined;
  const block: WenyanOmrBlock = {
    id: `R${Date.now()}${Math.floor(Math.random() * 90 + 10)}`,
    pageIndex: clampInt(dialog.pageIndex, 0, 1000, 0),
    x: dialog.x,
    y: dialog.y,
    width: dialog.width,
    height: dialog.height,
    questionCount: count,
    columns,
    optionCount,
    mode,
    locatedBoxes: null,
    ...(columnCounts ? { columnCounts } : {}),
    ...(attachedQids ? { questionNumbers: attachedQids } : {}),
  };
  pendingDetectedQids.value = [];
  regions.push(block);
  const newIndex = regions.length - 1;
  selectedBlockIndex.value = newIndex;
  const maxPage = Math.max(0, pages.value.length - 1);
  pageIndex.value = Math.min(maxPage, Math.max(0, dialog.pageIndex));
  draft.value.enabled = true;
  authoringMode.value = mode;
  addDialog.value = null;
  addDialogError.value = '';
  addMode.value = false;
  columnErrors.value = {};
  errorText.value = '';
  syncMirrors();
  setNotice(`已添加第 ${newIndex + 1} 块（第 ${used + 1}-${used + count} 题）`);
  void performSave();
}

/* ------------------------------------------------------------------ */
/* 块编辑 / 列题量                                                      */
/* ------------------------------------------------------------------ */

function parseColumnCountsText(
  raw: string,
): { counts: number[] | null; error: string } {
  const text = String(raw ?? '').trim();
  if (!text) {
    return { counts: null, error: '' };
  }
  const parts = text.split(/[\s,，、]+/).filter(Boolean);
  const counts: number[] = [];
  for (const part of parts) {
    const num = Number(part);
    if (!Number.isInteger(num) || num < 1) {
      return {
        counts: null,
        error: '每列题量需为正整数，用逗号或空格分隔',
      };
    }
    counts.push(num);
  }
  if (!counts.length || counts.length > 20) {
    return { counts: null, error: '每列题量最多 20 列，且需为正整数' };
  }
  return { counts, error: '' };
}

function columnText(index: number): string {
  return draft.value.regions[index]?.columnCounts?.join(',') ?? '';
}

function columnError(index: number): string {
  const block = draft.value.regions[index];
  if (!block) {
    return '';
  }
  return columnErrors.value[blockKey(block, index)] ?? '';
}

function columnOkText(index: number): string {
  const block = draft.value.regions[index];
  if (!block?.columnCounts?.length) {
    return '';
  }
  return `已按 ${block.columnCounts.length} 列自定义（${block.columnCounts.join(
    ' + ',
  )} = ${block.questionCount ?? 0} 题）`;
}

function updateBlock(index: number, patch: Partial<WenyanOmrBlock>): void {
  const block = draft.value.regions[index];
  if (!block) {
    return;
  }
  const next: WenyanOmrBlock = { ...block, ...patch };
  if ('questionCount' in patch || 'columns' in patch) {
    const count = Math.max(1, Math.round(Number(next.questionCount) || 1));
    if (Array.isArray(next.columnCounts)) {
      const sum = next.columnCounts.reduce((total, item) => total + item, 0);
      if (sum !== count) {
        delete next.columnCounts;
      }
    }
  }
  if (Array.isArray(next.columnCounts) && next.columnCounts.length) {
    next.columns = next.columnCounts.length;
  }
  draft.value.regions[index] = next;
  syncMirrors();
}

function onColumnCountsChange(index: number, event: Event): void {
  const el = event.target as HTMLInputElement | null;
  const block = draft.value.regions[index];
  if (!block) {
    return;
  }
  const key = blockKey(block, index);
  const count = Math.max(1, Math.round(Number(block.questionCount) || 1));
  const parsed = parseColumnCountsText(el?.value ?? '');
  if (parsed.error) {
    setColumnError(key, parsed.error);
    return;
  }
  if (!parsed.counts) {
    clearColumnError(key);
    updateBlock(index, { columnCounts: undefined });
    if (el) {
      el.value = '';
    }
    return;
  }
  const sum = parsed.counts.reduce((total, item) => total + item, 0);
  if (sum !== count) {
    setColumnError(key, `合计 ${sum} 题，与本块 ${count} 题不一致`);
    return;
  }
  clearColumnError(key);
  updateBlock(index, { columnCounts: parsed.counts, columns: parsed.counts.length });
  if (el) {
    el.value = parsed.counts.join(',');
  }
}

/* ------------------------------------------------------------------ */
/* 数字输入                                                             */
/* ------------------------------------------------------------------ */

function applyNumberChange(
  event: Event,
  current: number,
  min: number,
  max: number,
  integer: boolean,
  apply: (next: number) => void,
): void {
  const el = event.target as HTMLInputElement | null;
  const raw = el?.value.trim() ?? '';
  const parsed = Number(raw);
  if (!raw || !Number.isFinite(parsed)) {
    if (el) {
      el.value = String(current);
    }
    return;
  }
  let next = integer ? Math.round(parsed) : parsed;
  next = Math.min(max, Math.max(min, next));
  apply(next);
  if (el) {
    el.value = String(next);
  }
}

function onQuestionCountChange(event: Event): void {
  applyNumberChange(
    event,
    draft.value.questionCount,
    1,
    100,
    true,
    setQuestionCount,
  );
}

function setQuestionCount(nextRaw: number): void {
  const next = clampInt(nextRaw, 1, 100, 15);
  const d = draft.value;
  d.questionCount = next;
  const score = Number.isFinite(Number(d.defaultScore))
    ? Math.min(1000, Math.max(0, Number(d.defaultScore)))
    : 2;
  const mode: WenyanOmrRuleMode =
    d.defaultMode === 'partial' || d.defaultMode === 'exact'
      ? d.defaultMode
      : 'single';
  while (d.scores.length < next) {
    d.scores.push(score);
  }
  d.scores.length = next;
  while (d.modes.length < next) {
    d.modes.push(mode);
  }
  d.modes.length = next;
  if (!Array.isArray(d.ruleOverrides)) {
    d.ruleOverrides = [];
  }
  while (d.ruleOverrides.length < next) {
    d.ruleOverrides.push({});
  }
  d.ruleOverrides.length = next;
}

function onOptionCountChange(event: Event): void {
  applyNumberChange(
    event,
    draft.value.optionCount,
    2,
    8,
    true,
    (next) => {
      draft.value.optionCount = next;
    },
  );
}

function onAnswerKeyInput(event: Event): void {
  draft.value.answerKey = (event.target as HTMLTextAreaElement).value;
}

function parseCustomQuestionNumbers(raw: string): string[] {
  const tokens = raw
    .replace(/[，、；;\s]+/g, ',')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (const token of tokens) {
    const rangeMatch = token.match(/^(\d+)\s*[-~—]\s*(\d+)$/);
    if (rangeMatch) {
      const a = Number(rangeMatch[1]);
      const b = Number(rangeMatch[2]);
      if (Number.isInteger(a) && Number.isInteger(b) && b >= a && b - a <= 100) {
        for (let n = a; n <= b; n += 1) out.push(String(n));
        continue;
      }
    }
    out.push(token);
  }
  return out.slice(0, 100);
}

function formatCustomQuestionNumbers(nums?: string[]): string {
  return Array.isArray(nums) && nums.length ? nums.join(', ') : '';
}

function onBlockQuestionNumbersChange(index: number, event: Event): void {
  const input = event.target as HTMLInputElement | null;
  if (!input) return;
  const raw = input.value.trim();
  if (!raw) {
    updateBlock(index, { questionNumbers: undefined });
    return;
  }
  const parsed = parseCustomQuestionNumbers(raw);
  if (!parsed.length) {
    updateBlock(index, { questionNumbers: undefined });
    return;
  }
  clearColumnError(blockKey(draft.value.regions[index], index));
  updateBlock(index, {
    questionNumbers: parsed,
    questionCount: parsed.length,
  });
}

const conflictingSubjectiveQids = computed<string[]>(() => {
  const subj = new Set(
    (wenyan.state?.config?.questions ?? [])
      .map((q) => String(q.id || '').trim())
      .filter(Boolean),
  );
  if (!subj.size) return [];
  const omrIds: string[] = [];
  let seq = 1;
  for (const block of draft.value.regions) {
    const count = Math.max(1, Number(block.questionCount) || 1);
    const nums = block.questionNumbers;
    for (let i = 0; i < count; i += 1) {
      const qid = nums && nums[i] ? String(nums[i]).trim() : String(seq++);
      if (nums && nums[i]) {
        const n = Number(qid);
        if (Number.isInteger(n) && n >= seq) seq = n + 1;
      }
      if (subj.has(qid) && !omrIds.includes(qid)) omrIds.push(qid);
    }
  }
  return omrIds;
});

function onBlockQuestionCountChange(index: number, event: Event): void {
  const block = draft.value.regions[index];
  if (!block) {
    return;
  }
  applyNumberChange(
    event,
    Math.max(1, Math.round(Number(block.questionCount) || 1)),
    1,
    100,
    true,
    (next) => {
      clearColumnError(blockKey(block, index));
      updateBlock(index, { questionCount: next });
    },
  );
}

function onBlockColumnsChange(index: number, event: Event): void {
  const block = draft.value.regions[index];
  if (!block) {
    return;
  }
  if (block.columnCounts?.length) {
    const el = event.target as HTMLInputElement | null;
    if (el) {
      el.value = String(block.columnCounts.length);
    }
    return;
  }
  applyNumberChange(
    event,
    Math.max(1, Math.round(Number(block.columns) || 1)),
    1,
    20,
    true,
    (next) => {
      updateBlock(index, { columns: next });
    },
  );
}

function onBlockOptionCountChange(index: number, event: Event): void {
  const block = draft.value.regions[index];
  if (!block) {
    return;
  }
  applyNumberChange(
    event,
    blockOptionCount(block),
    2,
    8,
    true,
    (next) => {
      updateBlock(index, { optionCount: next });
    },
  );
}

function onBlockModeChange(index: number, event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  const mode: WenyanOmrMode = value === 'hand' ? 'hand' : 'bubble';
  updateBlock(index, { mode });
}

/* ------------------------------------------------------------------ */
/* 分值与判分方式                                                        */
/* ------------------------------------------------------------------ */

const modeOptions: Array<{ value: WenyanOmrRuleMode; label: string }> = [
  { value: 'single', label: '单选' },
  { value: 'partial', label: '多选 · 部分给分' },
  { value: 'exact', label: '多选 · 全对' },
];

function modeLabel(mode: WenyanOmrRuleMode): string {
  return (
    modeOptions.find((item) => item.value === mode)?.label ?? '单选'
  );
}

const bulkScore = ref<number>(2);
const bulkMode = ref<WenyanOmrRuleMode>('single');

function initBulkFromDraft(): void {
  const score = Number(draft.value.defaultScore);
  bulkScore.value = Number.isFinite(score)
    ? Math.min(1000, Math.max(0, score))
    : 2;
  bulkMode.value =
    draft.value.defaultMode === 'partial' ||
    draft.value.defaultMode === 'exact'
      ? draft.value.defaultMode
      : 'single';
}

function onBulkScoreChange(event: Event): void {
  applyNumberChange(event, bulkScore.value, 0, 1000, false, (next) => {
    bulkScore.value = next;
  });
}

function onBulkModeChange(event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  bulkMode.value =
    value === 'partial' || value === 'exact' ? value : 'single';
}

function applyBulkScores(): void {
  if (busy.value) {
    return;
  }
  const score = Number(bulkScore.value);
  if (!Number.isFinite(score) || score < 0 || score > 1000) {
    errorText.value = '统一分值需为 0–1000 之间的数字。';
    return;
  }
  const mode: WenyanOmrRuleMode =
    bulkMode.value === 'partial' || bulkMode.value === 'exact'
      ? bulkMode.value
      : 'single';
  const d = draft.value;
  const count = clampInt(d.questionCount, 1, 100, 1);
  while (d.scores.length < count) {
    d.scores.push(score);
  }
  d.scores.length = count;
  while (d.modes.length < count) {
    d.modes.push(mode);
  }
  d.modes.length = count;
  for (let index = 0; index < count; index += 1) {
    d.scores[index] = score;
    d.modes[index] = mode;
  }
  d.defaultScore = score;
  d.defaultMode = mode;
  errorText.value = '';
  setNotice(`已统一 ${count} 题：${score} 分 / ${modeLabel(mode)}`);
}

function ensureScoreArrays(): void {
  const count = clampInt(draft.value.questionCount, 1, 100, 1);
  const score = Number.isFinite(Number(draft.value.defaultScore))
    ? Math.min(1000, Math.max(0, Number(draft.value.defaultScore)))
    : 2;
  const mode: WenyanOmrRuleMode =
    draft.value.defaultMode === 'partial' ||
    draft.value.defaultMode === 'exact'
      ? draft.value.defaultMode
      : 'single';
  while (draft.value.scores.length < count) {
    draft.value.scores.push(score);
  }
  while (draft.value.modes.length < count) {
    draft.value.modes.push(mode);
  }
}

function onQuestionScoreChange(index: number, event: Event): void {
  ensureScoreArrays();
  const current = Number(draft.value.scores[index] ?? 0);
  applyNumberChange(event, current, 0, 1000, false, (next) => {
    draft.value.scores[index] = next;
  });
}

function onQuestionModeChange(index: number, event: Event): void {
  ensureScoreArrays();
  const value = (event.target as HTMLSelectElement).value;
  draft.value.modes[index] =
    value === 'partial' || value === 'exact' ? value : 'single';
}

const scoresTotal = computed(() => {
  const count = clampInt(draft.value.questionCount, 1, 100, 1);
  let total = 0;
  for (let index = 0; index < count; index += 1) {
    const value = Number(draft.value.scores[index]);
    if (Number.isFinite(value)) {
      total += value;
    }
  }
  return Math.round(total * 100) / 100;
});

/* ------------------------------------------------------------------ */
/* 选中 / 删除 / 清空 / 调格                                            */
/* ------------------------------------------------------------------ */

function selectBlock(index: number): void {
  if (busy.value || loading.value) {
    return;
  }
  const block = draft.value.regions[index];
  if (!block) {
    return;
  }
  selectedBlockIndex.value = index;
  const targetPage = clampInt(
    block.pageIndex,
    0,
    Math.max(0, pages.value.length - 1),
    0,
  );
  if (targetPage !== pageIndex.value) {
    pageIndex.value = targetPage;
  }
  addMode.value = false;
  addDialog.value = null;
  addDialogError.value = '';
  errorText.value = '';
}

function deleteSelectedBlock(): void {
  if (busy.value) {
    return;
  }
  const index = selectedBlockIndex.value;
  if (index === null) {
    errorText.value = '请先选中一个分区。';
    return;
  }
  const regions = draft.value.regions;
  if (!regions[index]) {
    return;
  }
  regions.splice(index, 1);
  columnErrors.value = {};
  addMode.value = false;
  addDialog.value = null;
  addDialogError.value = '';
  errorText.value = '';
  if (!regions.length) {
    selectedBlockIndex.value = null;
  } else {
    const next = Math.min(index, regions.length - 1);
    selectedBlockIndex.value = next;
    const block = regions[next];
    if (block && pages.value[block.pageIndex]) {
      pageIndex.value = block.pageIndex;
    }
  }
  syncMirrors();
  setNotice(`已删除第 ${index + 1} 块`);
  void performSave();
}

function clearAllBlocks(): void {
  if (busy.value || !draft.value.regions.length) {
    return;
  }
  draft.value.regions = [];
  draft.value.region = null;
  draft.value.locatedBoxes = null;
  selectedBlockIndex.value = null;
  addMode.value = false;
  addDialog.value = null;
  addDialogError.value = '';
  tuneIndex.value = null;
  columnErrors.value = {};
  errorText.value = '';
  locatedStatus.value = '';
  syncMirrors();
  setNotice('已清除全部区域');
  void performSave();
}

const tuneBlock = computed<WenyanOmrBlock | null>(() =>
  tuneIndex.value !== null
    ? (draft.value.regions[tuneIndex.value] ?? null)
    : null,
);
const tuneQuestionStart = computed(() => {
  const index = tuneIndex.value;
  if (index === null) {
    return 1;
  }
  return blockRanges.value[index]?.start ?? 1;
});
const tuneOptionCount = computed(() =>
  resolveOmrOptionCount(tuneBlock.value, draft.value.optionCount),
);
const tuneImageSrc = computed(() => {
  const block = tuneBlock.value;
  if (!block) {
    return '';
  }
  const page = pages.value[block.pageIndex];
  if (!page) {
    return '';
  }
  const source = page.originalPath || page.scannedPath;
  if (!source) {
    return '';
  }
  return toImageSrc(
    source,
    page.originalPath ? page.originalVersion : page.scannedVersion,
  );
});

function openTuneModal(): void {
  if (busy.value || selectedBlockIndex.value === null || !selectedBlock.value) {
    return;
  }
  tuneIndex.value = selectedBlockIndex.value;
}

function handleTuneVisibility(value: boolean): void {
  if (!value) {
    tuneIndex.value = null;
  }
}

function handleTuneSave(payload: {
  labelRatio?: number;
  topSkip?: number;
  bottomSkip?: number;
  gapRatio?: number;
}): void {
  const index = tuneIndex.value;
  if (index === null) {
    return;
  }
  if (draft.value.regions[index]) {
    updateBlock(index, {
      labelRatio: payload.labelRatio,
      topSkip: payload.topSkip,
      bottomSkip: payload.bottomSkip,
      gapRatio: payload.gapRatio,
    });
  }
  tuneIndex.value = null;
  errorText.value = '';
  setNotice(`已保存第 ${index + 1} 块调格草稿`);
  void performSave();
}

/* ------------------------------------------------------------------ */
/* 页面 / 答卷切换                                                      */
/* ------------------------------------------------------------------ */

function handlePaperChange(event: Event): void {
  if (busy.value) {
    return;
  }
  const value = (event.target as HTMLSelectElement).value;
  if (!papers.value.some((paper) => paper.id === value)) {
    return;
  }
  selectedPaperId.value = value;
  pageIndex.value = 0;
  fixQid.value = null;
  fixStatus.value = '';
  tuneIndex.value = null;
  addMode.value = false;
  addDialog.value = null;
  addDialogError.value = '';
  locatedStatus.value = '';
  errorText.value = '';
  noticeText.value = '';
  const firstOnPage = draft.value.regions.findIndex(
    (block) => Math.round(Number(block.pageIndex) || 0) === 0,
  );
  selectedBlockIndex.value = firstOnPage >= 0 ? firstOnPage : null;
}

function handlePageChange(next: number): void {
  if (busy.value) {
    return;
  }
  const max = Math.max(0, pages.value.length - 1);
  pageIndex.value = Math.min(max, Math.max(0, Math.round(next)));
  addMode.value = false;
  addDialog.value = null;
  addDialogError.value = '';
}

/* ------------------------------------------------------------------ */
/* 需复核清单跳转                                                        */
/* ------------------------------------------------------------------ */

const zoneRef = ref<HTMLElement | null>(null);
const reviewJumping = ref(false);

/** 把目标题卡滚进视野：纵向滚到结果区（含改判面板），横向把长题卡列表滚到该题卡。 */
function scrollReviewTargetToView(qid: string): void {
  const root = zoneRef.value;
  if (!root) {
    return;
  }
  const card = root.querySelector<HTMLElement>(
    `.omr-zone-result-card[data-qid="${qid}"]`,
  );
  const target = card ?? root.querySelector<HTMLElement>('.omr-zone-result');
  if (!target || typeof target.scrollIntoView !== 'function') {
    return;
  }
  target.scrollIntoView({
    behavior: 'smooth',
    block: 'center',
    inline: 'center',
  });
}

/**
 * 点需复核清单项：
 * 1) 先 flush 自动保存（避免切卷丢失机读配置草稿）；
 * 2) 切到目标答卷（与手动切卷一样清掉上一份的临时状态）；
 * 3) 筛选重置为“全部”（错题/需复核筛选可能隐藏目标题卡）；
 * 4) 选中包含该题号的分区并切到所在页；
 * 5) 选中题卡、打开改判面板（.omr-zone-fix），下一拍平滑滚到题卡；
 * 6) 若目标卷没有该题结果（数据过期/重新识别后题号变化），给出明确错误提示。
 */
async function handleReviewSelect(item: ReviewQueueItem): Promise<void> {
  if (loading.value || reviewJumping.value) {
    return;
  }
  if (busy.value) {
    errorText.value = '当前有识别/定位/改判任务进行中，请稍后再跳转复核。';
    return;
  }
  if (!papers.value.some((paper) => paper.id === item.paperId)) {
    errorText.value = '该答卷已不在当前项目中，无法跳转复核。';
    return;
  }
  reviewJumping.value = true;
  try {
    const saved = await flushSave();
    if (!saved) {
      errorText.value = '机读配置保存失败，已取消跳转复核，请先处理保存问题。';
      return;
    }
    errorText.value = '';
    noticeText.value = '';
    selectedPaperId.value = item.paperId;
    pageIndex.value = 0;
    fixQid.value = null;
    fixStatus.value = '';
    tuneIndex.value = null;
    addMode.value = false;
    addDialog.value = null;
    addDialogError.value = '';
    locatedStatus.value = '';
    filter.value = 'all';

    const qidNum = Math.round(Number(item.qid));
    const range = Number.isFinite(qidNum)
      ? blockRanges.value.find(
          (entry) => qidNum >= entry.start && qidNum <= entry.end,
        )
      : undefined;
    if (range) {
      selectBlock(range.blockIndex);
    } else {
      const firstOnPage = draft.value.regions.findIndex(
        (block) => Math.round(Number(block.pageIndex) || 0) === 0,
      );
      selectedBlockIndex.value = firstOnPage >= 0 ? firstOnPage : null;
    }

    const targetRow = resultRows.value.find((row) => row.qid === item.qid);
    fixQid.value = targetRow ? item.qid : null;
    await nextTick();
    if (targetRow) {
      scrollReviewTargetToView(item.qid);
      focusBlockForQid(item.qid);
    } else {
      errorText.value = `已切换到 ${item.studentName} 的答卷，但未找到第 ${item.qid} 题的结果。`;
    }
  } finally {
    reviewJumping.value = false;
  }
}

/* ------------------------------------------------------------------ */
/* 自动定位                                                             */
/* ------------------------------------------------------------------ */

async function handleLocateSelected(): Promise<void> {
  await locateBlocks('selected');
}

async function handleLocateAll(): Promise<void> {
  await locateBlocks('all');
}

async function locateBlocks(target: 'selected' | 'all'): Promise<void> {
  if (busy.value || loading.value) {
    return;
  }
  errorText.value = '';
  locatedStatus.value = '';
  if (!selectedPaperId.value) {
    errorText.value = '请先选择一份答卷。';
    return;
  }
  if (!draft.value.regions.length) {
    errorText.value = '还没有分区：请点“+ 新增分区”在答题卡上框选。';
    return;
  }
  if (target === 'selected') {
    if (selectedBlockIndex.value === null || !selectedBlock.value) {
      errorText.value = '请先选中一个分区。';
      return;
    }
    if (blockModeOf(selectedBlock.value) === 'hand') {
      errorText.value = '手写表格块不需要定位选项框（整块交视觉模型）。';
      return;
    }
    if (selectedBlock.value.columnCounts?.length) {
      errorText.value = '异形分栏块不支持自动定位，请用「调格」手动网格。';
      return;
    }
  } else {
    const hasLocatable = draft.value.regions.some(
      (block) =>
        blockModeOf(block) === 'bubble' && !block.columnCounts?.length,
    );
    if (!hasLocatable) {
      errorText.value = '当前没有可自动定位的填涂块（手写/异形跳过）。';
      return;
    }
  }
  const saved = await flushSave();
  if (!saved) {
    return;
  }
  // 第十轮：每次定位生成操作 ID；`.omr-locate-stop-btn` 通过 operations.cancel(opId) 中止本次调用。
  const opId = `locate-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  locateOpId.value = opId;
  locateStopping.value = false;
  locating.value = true;
  locatingTarget.value = target;
  try {
    const state =
      target === 'selected'
        ? await wenyan.locateOmrBoxes(props.projectId, {
            paperId: selectedPaperId.value,
            blockIndex: selectedBlockIndex.value as number,
            operationId: opId,
          })
        : await wenyan.locateOmrBoxes(props.projectId, {
            paperId: selectedPaperId.value,
            operationId: opId,
          });
    applyStateToDraft(state.omr, { keepSelection: true });
    emit('updated');
    let complete = 0;
    let valid = 0;
    let total = 0;
    state.omr.regions.forEach((block, index) => {
      if (target === 'selected' && index !== selectedBlockIndex.value) {
        return;
      }
      if (blockModeOf(block) === 'hand' || block.columnCounts?.length) {
        return;
      }
      const count = countLocatedBoxes(
        block,
        resolveOmrOptionCount(block, state.omr.optionCount),
      );
      valid += count.valid;
      total += count.total;
      if (count.complete) {
        complete += 1;
      }
    });
    locatedStatus.value = `已定位 ${valid}/${total} 框，${complete} 块完整；完整块用定位框，其余用手动网格。`;
    setNotice(locatedStatus.value);
  } catch (error) {
    if (isAbortError(error)) {
      // 停止定位不是失败：不写入本次部分定位，保留草稿/输入，可再次点击继续。
      errorText.value = '';
      locatedStatus.value = '';
      setNotice('已暂停自动定位；可再次点击继续');
    } else {
      errorText.value = `自动定位失败：${errorTextOf(error)}`;
    }
  } finally {
    if (locateOpId.value === opId) {
      locateOpId.value = '';
    }
    locateStopping.value = false;
    locating.value = false;
    locatingTarget.value = '';
  }
}

/** 第十轮：停止自动定位（中止在途视觉调用）；由 locateBlocks 的 catch 显示“已暂停自动定位”。 */
async function handleStopLocate(): Promise<void> {
  const opId = locateOpId.value;
  if (!opId || locateStopping.value) {
    return;
  }
  locateStopping.value = true;
  locatedStatus.value = '正在停止自动定位…';
  try {
    await window.neuromark.operations.cancel(opId);
  } catch {
    // 取消失败不打断：请求仍会自行结束或超时；按钮回落以允许重试。
    locateStopping.value = false;
  }
}

/* ------------------------------------------------------------------ */
/* 识别并批改                                                           */
/* ------------------------------------------------------------------ */

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function handleRecognizeCurrent(): Promise<void> {
  await runRecognition('current');
}

async function handleRecognizeAll(): Promise<void> {
  await runRecognition('all');
}

/** 第十轮：暂停 OMR 识别批改（立即暂停 / 完成当前份后暂停）。暂停不是失败，不显示红色错误。 */
async function handlePauseRecognition(
  mode: 'now' | 'after-current',
): Promise<void> {
  if (pausing.value || wenyan.cancelling) {
    return;
  }
  const jobId = trackedJobId.value || activeOmrJob.value?.id || '';
  if (!jobId) {
    return;
  }
  errorText.value = '';
  pausing.value = mode;
  try {
    await wenyan.pauseTask(props.projectId, jobId, { mode });
    // 不在此处写“正在暂停”提示：终态由 trackRecognitionJob 统一给出（避免覆盖“已暂停/已中断”）。
    // 轮询继续，直到任务收口到 paused（或 after-current 下全部完成 → completed/partial）。
  } catch (error) {
    pausing.value = '';
    // 任务可能在暂停请求到达前已经收尾（完成/失败/取消）：终态提示已由轮询给出，不再报红。
    if (!recognizing.value && !activeOmrJob.value) {
      return;
    }
    errorText.value = `暂停识别批改失败：${errorTextOf(error)}`;
  }
}

/** 第十轮：取消/放弃 OMR 任务；已完成结果保留。 */
async function handleCancelRecognition(): Promise<void> {
  const job = taskJob.value;
  if (!job || wenyan.cancelling) {
    return;
  }
  const wasRunning = Boolean(activeOmrJob.value);
  errorText.value = '';
  try {
    await wenyan.cancelGrading(props.projectId, job.id);
    if (wasRunning) {
      setNotice('已请求取消识别批改，正在等待当前份安全结束…');
    } else {
      // 可继续任务（paused/interrupted/partial/failed）直接放弃为 cancelled，无轮询收尾。
      setNotice(
        `已放弃识别批改任务；已完成 ${Math.max(0, Number(job.completed) || 0)} 份结果保留。`,
        true,
      );
    }
  } catch (error) {
    errorText.value = `取消识别批改失败：${errorTextOf(error)}`;
  }
}

/** 第十轮：继续 OMR 任务（snapshot 沿用任务开始快照；regrade 按当前配置重批全部）。 */
async function handleResumeRecognition(
  mode: 'snapshot' | 'regrade' = 'snapshot',
): Promise<void> {
  if (busy.value || loading.value) {
    return;
  }
  const job = resumableOmrJob.value;
  if (!job) {
    return;
  }
  errorText.value = '';
  locatedStatus.value = '';
  clearNotice();
  // 先落盘当前机读配置（快照继续仍按任务开始时的配置/区域；此保存只影响后续新任务/重新批改）。
  const saved = await flushSave();
  if (!saved) {
    return;
  }
  recognizing.value = true;
  fixQid.value = null;
  fixStatus.value = '';
  pausing.value = '';
  jobText.value =
    mode === 'regrade'
      ? '正在按当前配置重新批改全部答卷…'
      : '正在继续识别并批改…';
  try {
    const resumed = await wenyan.resumeTask(props.projectId, job.id, { mode });
    if (unmounted) {
      return;
    }
    await trackRecognitionJob(resumed);
  } catch (error) {
    errorText.value = `${
      mode === 'regrade' ? '重新批改' : '继续批改'
    }失败：${errorTextOf(error)}`;
    recognizing.value = false;
    jobText.value = '';
    await wenyan.load(props.projectId).catch(() => undefined);
  }
}

/** 第十轮：回到选择题批改页时接管仍在运行的 OMR 任务（续用同一套轮询/暂停控制）。 */
async function attachActiveOmrJob(): Promise<void> {
  if (recognizing.value || attachingJob || unmounted) {
    return;
  }
  const job = activeOmrJob.value;
  if (!job || !ACTIVE_JOB_STATUSES.has(job.status)) {
    return;
  }
  attachingJob = true;
  errorText.value = '';
  // 从任务条/外部继续时清掉旧的“已暂停/已中断”提示，运行态由任务条与轮询进度接管。
  clearNotice();
  pausing.value = '';
  fixQid.value = null;
  fixStatus.value = '';
  jobText.value =
    job.total > 0
      ? `正在识别并批改 ${job.completed}/${job.total}…`
      : '正在识别并批改…';
  try {
    await trackRecognitionJob(job);
  } catch (error) {
    errorText.value = `识别并批改失败：${errorTextOf(error)}`;
    recognizing.value = false;
    jobText.value = '';
  } finally {
    attachingJob = false;
  }
}

/**
 * 轮询一个 OMR 任务直到其停到终态/可继续状态，并统一处理各状态提示与结果刷新。
 * 启动、继续、重新批改、挂载接管都复用本函数（600ms 轮询 getState 的 activeJob/recentJobs）。
 */
async function trackRecognitionJob(initialJob: WenyanGradingJob): Promise<void> {
  recognizing.value = true;
  fixQid.value = null;
  fixStatus.value = '';
  trackedJobId.value = initialJob.id;
  let finalJob: WenyanGradingJob | null = null;
  let lastTracked: WenyanGradingJob | null = null;
  let guard = 0;
  let missingCycles = 0;
  try {
    if (!ACTIVE_JOB_STATUSES.has(initialJob.status)) {
      // resumeTask 可能直接返回 completed/failed（已无可继续项）：无需再等轮询。
      finalJob = initialJob;
      lastTracked = initialJob;
    } else {
      while (guard < 1800) {
        if (unmounted) {
          return;
        }
        guard += 1;
        await sleep(600);
        if (unmounted) {
          return;
        }
        const state = (await window.neuromark.wenyan.getState(
          props.projectId,
        )) as WenyanWorkbenchState;
        if (unmounted) {
          return;
        }
        wenyan.$patch((store) => {
          store.state = state;
        });
        const tracked =
          [state.activeJob, ...(state.recentJobs ?? [])].find(
            (item) => item && item.id === initialJob.id,
          ) ?? null;
        if (tracked) {
          missingCycles = 0;
          finalJob = tracked;
          lastTracked = tracked;
          if (tracked.total > 0) {
            jobText.value = `正在识别并批改 ${tracked.completed}/${tracked.total}…`;
          }
          if (!ACTIVE_JOB_STATUSES.has(tracked.status)) {
            break;
          }
        } else if (!state.activeJob) {
          // activeJob 已清空但 recentJobs 尚未带回该任务：再等两拍，避免结果未落库就退出。
          missingCycles += 1;
          if (missingCycles >= 3) {
            finalJob = lastTracked ?? initialJob;
            break;
          }
        } else {
          missingCycles = 0;
        }
      }
      if (guard >= 1800) {
        throw new Error('识别任务超时，请稍后刷新查看结果。');
      }
    }
    await Promise.all([
      wenyan.load(props.projectId),
      projectsStore
        .loadProjectDetail(props.projectId)
        .catch(() => undefined),
    ]);
    if (unmounted) {
      return;
    }
    // 缺失兜底：若轮询期间任务被移出 state，再从最新 state 核对一次真实状态。
    if (!finalJob || ACTIVE_JOB_STATUSES.has(finalJob.status)) {
      const refreshed = wenyan.state;
      const recent =
        refreshed?.recentJobs?.find((item) => item.id === initialJob.id) ??
        null;
      const resumable =
        refreshed?.resumableJob?.id === initialJob.id
          ? refreshed.resumableJob
          : null;
      finalJob = recent ?? resumable ?? finalJob ?? initialJob;
    }
    const status = finalJob?.status ?? '';
    const completed = Math.max(0, Number(finalJob?.completed) || 0);
    const failed = Math.max(0, Number(finalJob?.failed) || 0);
    errorText.value = '';
    if (status === 'failed') {
      clearNotice();
      errorText.value = `识别批改失败：${finalJob?.summary || '任务失败'}`;
    } else if (status === 'cancelled') {
      setNotice(`识别批改已取消；已完成 ${completed} 份结果保留。`, true);
    } else if (status === 'paused') {
      // 暂停/中断不是失败：用常驻提示（不自动消失）说明已完成与可继续。
      setNotice(`已暂停识别批改；已完成 ${completed} 份，可继续剩余`, true);
    } else if (status === 'interrupted' || ACTIVE_JOB_STATUSES.has(status)) {
      setNotice(`识别批改已中断；已完成 ${completed} 份，可继续剩余`, true);
    } else if (status === 'partial') {
      setNotice(
        `识别批改部分完成：完成 ${completed} 份，失败 ${failed} 份；可继续重试失败份`,
        true,
      );
    }
    // 任务刚结束时结果落库/状态刷新可能有一拍延迟：仅完成/部分完成时对当前答卷短轮询补齐。
    const mayWaitResult =
      !finalJob || status === 'completed' || status === 'partial';
    for (let attempt = 0; attempt < 3 && mayWaitResult; attempt += 1) {
      const existing = (wenyan.state?.omrResults ?? []).find(
        (item) => item.paperId === selectedPaperId.value,
      );
      if (existing) {
        break;
      }
      await sleep(700);
      if (unmounted) {
        return;
      }
      await Promise.all([
        wenyan.load(props.projectId),
        projectsStore
          .loadProjectDetail(props.projectId)
          .catch(() => undefined),
      ]);
    }
    emit('updated');
    // 仅正常完成时显示“识别完成”成功提示；暂停/中断/部分失败/取消保留上面的状态提示。
    if (!errorText.value && status === 'completed') {
      const result = (wenyan.state?.omrResults ?? []).find(
        (item) => item.paperId === selectedPaperId.value,
      );
      if (result && result.status === 'completed') {
        setNotice(
          `识别完成：${selectedPaper.value?.paperCode ?? '当前答卷'} 得分 ${
            result.result.total ?? 0
          }/${result.result.fullScore ?? 0}`,
        );
      } else {
        setNotice('识别完成，已刷新机读结果。');
      }
    }
  } finally {
    if (trackedJobId.value === initialJob.id) {
      trackedJobId.value = '';
    }
    recognizing.value = false;
    jobText.value = '';
    pausing.value = '';
  }
}

async function runRecognition(scope: 'current' | 'all'): Promise<void> {
  if (busy.value || loading.value) {
    return;
  }
  errorText.value = '';
  locatedStatus.value = '';
  // 非 OMR 的未完成任务/运行中任务：提示先继续/放弃或等待，避免 OMR 新任务自动放弃它们。
  const blockReason = omrTaskBlockReason();
  if (blockReason) {
    setNotice(blockReason);
    return;
  }
  if (activeOmrJob.value) {
    // 任务已在运行但本地还没接管（极少见）：直接接管轮询。
    void attachActiveOmrJob();
    return;
  }
  if (resumableOmrJob.value) {
    if (scope === 'all') {
      // `批改全部` 在存在可继续 OMR 任务时即「继续批改（剩余 K 份）」。
      await handleResumeRecognition('snapshot');
      return;
    }
    setNotice(
      `当前有未完成的识别批改任务，请先继续批改（剩余 ${resumablePendingCount.value} 份）或放弃任务。`,
    );
    return;
  }
  if (!draft.value.regions.length) {
    errorText.value =
      '还没有分区：请点“+ 新增分区”在答题卡上框选填涂区后再识别。';
    return;
  }
  let paperIds: string[] | undefined;
  if (scope === 'current') {
    if (!selectedPaperId.value) {
      errorText.value = '请先选择一份答卷。';
      return;
    }
    paperIds = [selectedPaperId.value];
  }
  const saved = await flushSave();
  if (!saved) {
    return;
  }
  clearNotice();
  recognizing.value = true;
  fixQid.value = null;
  fixStatus.value = '';
  pausing.value = '';
  jobText.value =
    scope === 'all' ? '正在识别并批改全部答卷…' : '正在识别并批改当前答卷…';
  try {
    const job = await wenyan.startGrading(
      props.projectId,
      paperIds ? { paperIds, omrOnly: true } : { omrOnly: true },
    );
    if (unmounted) {
      return;
    }
    await trackRecognitionJob(job);
  } catch (error) {
    errorText.value = `识别并批改失败：${errorTextOf(error)}`;
    recognizing.value = false;
    jobText.value = '';
  }
}

/* ------------------------------------------------------------------ */
/* 识别结果 / 改判                                                      */
/* ------------------------------------------------------------------ */

type ResultState = 'correct' | 'wrong' | 'unrecognized' | 'attention' | 'manual';
type ResultFilter = 'all' | 'wrong' | 'attention';

interface ResultRow {
  qid: string;
  qidNum: number;
  answer: string;
  standard: string;
  score: number;
  full: number;
  status: 'correct' | 'wrong';
  state: ResultState;
  needsAttention: boolean;
  manual: boolean;
  reason: string;
}

const ALL_LETTERS = 'ABCDEFGH'.split('');
const filter = ref<ResultFilter>('all');
const fixQid = ref<string | null>(null);
const fixStatus = ref('');

function normalizeAnswerLetters(value: unknown): string {
  return Array.from(
    new Set(
      String(value ?? '')
        .toUpperCase()
        .replace(/[^A-Z]/g, '')
        .split(''),
    ),
  )
    .sort()
    .join('');
}

const resultError = computed(() => {
  const raw = currentOmrResult.value;
  if (!raw) {
    return '';
  }
  if (raw.status !== 'completed') {
    return raw.errorMessage || '识别失败';
  }
  if (raw.result?.status && raw.result.status !== 'done') {
    return raw.result.error?.message || raw.errorMessage || '识别失败';
  }
  return '';
});

const resultRows = computed<ResultRow[]>(() => {
  const items = currentOmrResult.value?.result?.results;
  if (!Array.isArray(items)) {
    return [];
  }
  return items.map((raw, index) => {
    const item = raw as WenyanQuestionResult;
    const qidNum = Math.round(Number(item.qid)) || index + 1;
    const answer = normalizeAnswerLetters(item.studentAnswer);
    const standard = normalizeAnswerLetters(item.standard);
    const score = Number.isFinite(Number(item.score)) ? Number(item.score) : 0;
    const full = Number.isFinite(Number(item.maxScore))
      ? Number(item.maxScore)
      : Number.isFinite(Number(item.points))
        ? Number(item.points)
        : 0;
    const status: 'correct' | 'wrong' =
      item.status === 'correct' ? 'correct' : 'wrong';
    const needsAttention = Boolean(item.needsAttention);
    const manual = Boolean(item.manual || item.edited);
    let state: ResultState;
    if (manual) {
      state = 'manual';
    } else if (!answer) {
      state = 'unrecognized';
    } else if (needsAttention) {
      state = 'attention';
    } else if (status === 'correct') {
      state = 'correct';
    } else {
      state = 'wrong';
    }
    return {
      qid: String(qidNum),
      qidNum,
      answer,
      standard,
      score,
      full,
      status,
      state,
      needsAttention,
      manual,
      reason: String(item.reason ?? ''),
    };
  });
});

const summary = computed(() => {
  const rows = resultRows.value;
  let total = 0;
  let full = 0;
  let correct = 0;
  let attention = 0;
  let manual = 0;
  for (const row of rows) {
    total += row.score;
    full += row.full;
    if (row.status === 'correct') {
      correct += 1;
    }
    if (row.needsAttention && !row.manual) {
      attention += 1;
    }
    if (row.manual) {
      manual += 1;
    }
  }
  return {
    total: Math.round(total * 100) / 100,
    full: Math.round(full * 100) / 100,
    correct,
    wrong: rows.length - correct,
    attention,
    manual,
  };
});

const filterOptions = computed<
  Array<{ value: ResultFilter; label: string; count: number }>
>(() => [
  { value: 'all', label: '全部', count: resultRows.value.length },
  { value: 'wrong', label: '错题', count: summary.value.wrong },
  { value: 'attention', label: '需复核', count: summary.value.attention },
]);

const filteredRows = computed<ResultRow[]>(() => {
  if (filter.value === 'wrong') {
    return resultRows.value.filter((row) => row.status !== 'correct');
  }
  if (filter.value === 'attention') {
    return resultRows.value.filter(
      (row) => row.needsAttention && !row.manual,
    );
  }
  return resultRows.value;
});

const fixItem = computed<ResultRow | null>(
  () => resultRows.value.find((row) => row.qid === fixQid.value) ?? null,
);
const fixMode = computed<WenyanOmrRuleMode>(() => {
  const item = fixItem.value;
  if (!item) {
    return 'single';
  }
  const mode = draft.value.modes[item.qidNum - 1];
  return mode === 'partial' || mode === 'exact' ? mode : 'single';
});
const fixModeLabel = computed(() => {
  if (fixMode.value === 'single') {
    return '单选 · 点选项替换';
  }
  return fixMode.value === 'partial'
    ? '多选 · 点选项切换（部分给分）'
    : '多选 · 点选项切换（全对才得分）';
});

function optionCountForQid(qidNum: number): number {
  for (const range of blockRanges.value) {
    if (qidNum >= range.start && qidNum <= range.end) {
      return resolveOmrOptionCount(range.block, draft.value.optionCount);
    }
  }
  return resolveOmrOptionCount(null, draft.value.optionCount);
}

const fixOptionCount = computed(() =>
  fixItem.value ? optionCountForQid(fixItem.value.qidNum) : 4,
);

function stateLabel(state: ResultState): string {
  switch (state) {
    case 'correct':
      return '对';
    case 'wrong':
      return '错';
    case 'unrecognized':
      return '未认到';
    case 'attention':
      return '需复核';
    case 'manual':
      return '已改判';
    default:
      return '';
  }
}

function displayAnswer(answer: string): string {
  return answer || '—';
}

function focusBlockForQid(qid: string): void {
  const num = Number(qid);
  const blocks = draft.value.regions;
  if (!blocks.length) {
    return;
  }
  let target = blocks[0];
  let cursor = 1;
  for (const block of blocks) {
    const count = Math.max(1, Number(block.questionCount) || 1);
    if (Number.isFinite(num) && num >= cursor && num < cursor + count) {
      target = block;
      break;
    }
    cursor += count;
  }
  if (!target) {
    return;
  }
  if (typeof target.pageIndex === 'number' && target.pageIndex !== pageIndex.value) {
    pageIndex.value = target.pageIndex;
  }
  void nextTick(() => {
    setTimeout(() => {
      canvasRef.value?.focusBlock({
        x: target.x,
        y: target.y,
        width: target.width,
        height: target.height,
      });
    }, 60);
  });
}

function selectFixCard(qid: string): void {
  if (busy.value) {
    return;
  }
  fixQid.value = qid;
  fixStatus.value = '';
  errorText.value = '';
  focusBlockForQid(qid);
}

function stepFixQuestion(delta: -1 | 1): void {
  // 有待复核题目时，左右键只在待复核题目间跳转（自动跳过无需复核的题，支持跨卷衔接）
  const queue = reviewItems.value;
  if (queue.length > 0) {
    const curPaper = selectedPaperId.value;
    const curQid = fixQid.value;
    const idx = queue.findIndex(
      (item) => item.paperId === curPaper && item.qid === curQid,
    );
    let nextIdx: number;
    if (idx < 0) {
      // 当前不在待复核题上：右键跳第一道待复核，左键跳最后一道待复核
      nextIdx = delta > 0 ? 0 : queue.length - 1;
    } else {
      nextIdx = (idx + delta + queue.length) % queue.length;
    }
    const target = queue[nextIdx];
    if (target) {
      if (target.paperId === curPaper) {
        selectFixCard(target.qid);
      } else {
        void handleReviewSelect(target);
      }
    }
    return;
  }

  // 全部已复核时，左右键在当前卷全部题卡间自由切换浏览
  const list = filteredRows.value.length ? filteredRows.value : resultRows.value;
  if (!list.length) {
    return;
  }
  const idx = list.findIndex((row) => row.qid === fixQid.value);
  const nextIdx =
    idx < 0
      ? 0
      : Math.max(0, Math.min(list.length - 1, idx + delta));
  selectFixCard(list[nextIdx].qid);
}

function stepOmrPaper(delta: -1 | 1): void {
  if (busy.value) {
    return;
  }
  const list = papers.value;
  if (!list.length) {
    return;
  }
  const idx = list.findIndex((p) => p.id === selectedPaperId.value);
  const nextIdx = idx < 0 ? 0 : idx + delta;
  if (nextIdx < 0 || nextIdx >= list.length) {
    return;
  }
  const keepQid = fixQid.value;
  selectedPaperId.value = list[nextIdx].id;
  pageIndex.value = 0;
  fixStatus.value = '';
  void nextTick(() => {
    const rows = filteredRows.value.length ? filteredRows.value : resultRows.value;
    if (rows.length) {
      const target = (keepQid && rows.find((r) => r.qid === keepQid)?.qid) || rows[0].qid;
      selectFixCard(target);
    } else {
      fixQid.value = null;
    }
  });
}

function isFixLetterActive(letter: string): boolean {
  const item = fixItem.value;
  if (!item) {
    return false;
  }
  if (fixMode.value === 'single') {
    return item.answer === letter;
  }
  return item.answer.includes(letter);
}

function handleFixLetter(letter: string): void {
  const item = fixItem.value;
  if (!item || fixing.value || busy.value) {
    return;
  }
  if (ALL_LETTERS.indexOf(letter) >= fixOptionCount.value) {
    return;
  }
  const current = item.answer;
  let next: string;
  if (fixMode.value === 'single') {
    next = letter;
  } else {
    const set = new Set(current.split('').filter(Boolean));
    if (set.has(letter)) {
      set.delete(letter);
    } else {
      set.add(letter);
    }
    next = Array.from(set).sort().join('');
  }
  if (next === current) {
    return;
  }
  void applyFixAnswer(next);
}

function handleFixClear(): void {
  const item = fixItem.value;
  if (!item || fixing.value || busy.value || !item.answer) {
    return;
  }
  void applyFixAnswer('');
}

function handleFixConfirm(): void {
  const item = fixItem.value;
  if (!item || fixing.value || busy.value || item.manual) {
    return;
  }
  void applyFixAnswer(item.answer, { confirmOnly: true });
}

async function applyFixAnswer(
  answer: string,
  options: { confirmOnly?: boolean } = {},
): Promise<void> {
  const item = fixItem.value;
  if (!item || fixing.value || !selectedPaperId.value) {
    return;
  }
  if (locating.value || recognizing.value) {
    return;
  }
  const wasAttention = item.needsAttention && !item.manual;
  const confirmOnly = Boolean(options.confirmOnly);
  fixing.value = true;
  fixStatus.value = confirmOnly ? '确认中…' : '改判中…';
  errorText.value = '';
  try {
    const saved = await flushSave();
    if (!saved) {
      fixStatus.value = '';
      return;
    }
    const state = (await window.neuromark.wenyan.reviewOmrAnswer(
      props.projectId,
      {
        paperId: selectedPaperId.value,
        qid: item.qid,
        answer,
      },
    )) as WenyanWorkbenchState;
    wenyan.$patch((store) => {
      store.state = state;
    });
    emit('updated');
    void projectsStore
      .loadProjectDetail(props.projectId)
      .catch(() => undefined);
    const label = confirmOnly
      ? `已确认无误（${answer || '未作答'}）`
      : `已改判为 ${answer || '未作答'}`;
    fixStatus.value = label;
    setNotice(`第 ${item.qid} 题${label}`);

    // 若当前处理的是「需复核」题，完成后自动切到本卷下一道待复核题，提升连续核对效率。
    if (wasAttention || filter.value === 'attention') {
      const nextAttention = resultRows.value.find(
        (row) => row.needsAttention && !row.manual && row.qid !== item.qid,
      );
      if (nextAttention) {
        fixQid.value = nextAttention.qid;
        fixStatus.value = '';
        await nextTick();
        scrollReviewTargetToView(nextAttention.qid);
      }
    }
  } catch (error) {
    errorText.value = `${confirmOnly ? '确认' : '改判'}失败：${errorTextOf(error)}`;
    fixStatus.value = '';
  } finally {
    fixing.value = false;
  }
}

/* ------------------------------------------------------------------ */
/* 视图缩放（按钮在顶栏，逻辑/状态在画布）                                 */
/* ------------------------------------------------------------------ */

const canvasRef = ref<InstanceType<typeof OmrWorkspaceCanvas> | null>(null);
const zoomInfo = ref({ zoom: 1, panX: 0, panY: 0 });
const zoomPercent = computed(
  () => `${Math.round(zoomInfo.value.zoom * 100)}%`,
);

function handleZoomChange(state: {
  zoom: number;
  panX: number;
  panY: number;
}): void {
  zoomInfo.value = state;
}

function zoomIn(): void {
  canvasRef.value?.zoomIn();
}

function zoomOut(): void {
  canvasRef.value?.zoomOut();
}

function zoomFit(): void {
  canvasRef.value?.resetView();
}

function setAuthoringMode(mode: WenyanOmrMode): void {
  if (busy.value) {
    return;
  }
  authoringMode.value = mode;
}

/* ------------------------------------------------------------------ */
/* 生命周期 / 快捷键                                                    */
/* ------------------------------------------------------------------ */

function isTypingTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element) {
    return false;
  }
  const tag = element.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    element.isContentEditable
  );
}

function handleWindowKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    if (addDialog.value) {
      event.preventDefault();
      cancelAddBlock();
      return;
    }
    if (addMode.value) {
      event.preventDefault();
      addMode.value = false;
    }
    return;
  }
  // H：一键隐藏/恢复分区与采样框标注（输入框/弹窗内、或当前题目含 H 选项时不触发）。
  if (
    (event.key === 'h' || event.key === 'H') &&
    !(fixQid.value && fixOptionCount.value >= 8) &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.repeat &&
    !isTypingTarget(event.target) &&
    !addDialog.value &&
    tuneIndex.value === null
  ) {
    event.preventDefault();
    toggleAllAnnotations();
    return;
  }

  // 选择题极速复核快捷键（焦点不在输入框、且无弹窗时生效）：
  // A-H 指定键值 | 0/Backspace/Delete 未作答 | Enter/Space 确认无误 | ←/→ 切题 | [/]/PageUp/PageDown 切卷
  if (
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !isTypingTarget(event.target) &&
    !addDialog.value &&
    tuneIndex.value === null &&
    resultRows.value.length > 0
  ) {
    const key = event.key;
    if (key === 'ArrowLeft' || key === 'ArrowUp') {
      event.preventDefault();
      stepFixQuestion(-1);
      return;
    }
    if (key === 'ArrowRight' || key === 'ArrowDown') {
      event.preventDefault();
      stepFixQuestion(1);
      return;
    }
    if (key === '[' || key === 'PageUp') {
      event.preventDefault();
      stepOmrPaper(-1);
      return;
    }
    if (key === ']' || key === 'PageDown') {
      event.preventDefault();
      stepOmrPaper(1);
      return;
    }
    if (fixQid.value && !event.repeat) {
      const upper = key.toUpperCase();
      if (/^[A-H]$/.test(upper)) {
        event.preventDefault();
        handleFixLetter(upper);
        return;
      }
      if (key === '0' || key === 'Backspace' || key === 'Delete') {
        event.preventDefault();
        handleFixClear();
        return;
      }
      if (key === 'Enter' || key === ' ') {
        event.preventDefault();
        if (fixItem.value && !fixItem.value.manual) {
          handleFixConfirm();
        } else {
          stepFixQuestion(1);
        }
        return;
      }
    }
  }
}

// 第十轮：OMR 任务进入运行态（回到本页 / 从任务条继续）时自动接管轮询，确保暂停/取消可用。
watch(
  () => activeOmrJob.value?.id ?? '',
  (nextId) => {
    if (!nextId || unmounted || loading.value || recognizing.value) {
      return;
    }
    void attachActiveOmrJob();
  },
);

// 第十轮：任务从外部被放弃/取代（如任务条「放弃任务」或显式新开始）时清掉旧的暂停/中断提示；
// 本组件轮询收尾期间（recognizing=true）不清理，避免覆盖“识别完成/已取消/失败”等终态提示。
watch(
  () => (taskJob.value ? `${taskJob.value.id}|${taskJob.value.status}` : ''),
  (next, previous) => {
    if (
      next ||
      !previous ||
      recognizing.value ||
      unmounted ||
      activeOmrJob.value ||
      resumableOmrJob.value
    ) {
      return;
    }
    clearNotice();
    if (
      /^(识别批改失败|暂停识别批改失败|取消识别批改失败|继续批改失败|重新批改失败)/.test(
        errorText.value,
      )
    ) {
      errorText.value = '';
    }
  },
);

watch(
  () => filteredRows.value.length,
  (len) => {
    if (len === 0 && filter.value === 'attention' && resultRows.value.length > 0) {
      filter.value = 'all';
    }
  },
);

onMounted(async () => {
  window.addEventListener('keydown', handleWindowKeydown);
  loading.value = true;
  errorText.value = '';
  try {
    await Promise.all([
      projectsStore
        .loadProjectDetail(props.projectId)
        .catch(() => undefined),
      wenyan.load(props.projectId),
    ]);
    const list = papers.value;
    if (
      !selectedPaperId.value ||
      !list.some((paper) => paper.id === selectedPaperId.value)
    ) {
      selectedPaperId.value = list[0]?.id ?? '';
    }
    if (wenyan.state?.omr) {
      suppressDraftWatch = true;
      draft.value = draftFromState(wenyan.state.omr);
      draftVersion.value += 1;
      dirty.value = false;
      suppressDraftWatch = false;
    }
    pageIndex.value = 0;
    selectedBlockIndex.value = draft.value.regions.length ? 0 : null;
    const firstBlock = draft.value.regions[0];
    if (firstBlock && pages.value[firstBlock.pageIndex]) {
      pageIndex.value = firstBlock.pageIndex;
    }
    initBulkFromDraft();
    columnErrors.value = {};
  } catch (error) {
    errorText.value = `加载选择题批阅数据失败：${errorTextOf(error)}`;
  } finally {
    loading.value = false;
  }
  // 第十轮：挂载/刷新时若已有运行中的 OMR 任务（如切走页签又回来），接管轮询；
  // 若只有可继续的暂停/中断/部分失败 OMR 任务，则由 wenyan.resumableJob 驱动任务条与继续按钮，
  // 并给出与暂停/中断收尾一致的状态提示（便于用户回来一眼看到“已完成 X 份、可继续”）。
  if (!unmounted && activeOmrJob.value) {
    void attachActiveOmrJob();
  } else if (!unmounted && resumableOmrJob.value) {
    const job = resumableOmrJob.value;
    const completed = Math.max(0, Number(job.completed) || 0);
    const failed = Math.max(0, Number(job.failed) || 0);
    if (job.status === 'failed') {
      errorText.value = `识别批改失败：${job.summary || '任务失败'}`;
    } else if (job.status === 'paused') {
      setNotice(`已暂停识别批改；已完成 ${completed} 份，可继续剩余`, true);
    } else if (job.status === 'interrupted') {
      setNotice(`识别批改已中断；已完成 ${completed} 份，可继续剩余`, true);
    } else if (job.status === 'partial') {
      setNotice(
        `识别批改部分完成：完成 ${completed} 份，失败 ${failed} 份；可继续重试失败份`,
        true,
      );
    }
  }
});

onBeforeUnmount(() => {
  unmounted = true;
  window.removeEventListener('keydown', handleWindowKeydown);
  if (noticeTimer) {
    clearTimeout(noticeTimer);
    noticeTimer = null;
  }
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (dirty.value && !savingPromise) {
      void performSave();
    }
  }
});
</script>

<template>
    <div
      ref="zoneRef"
      class="omr-zone"
      :data-busy="busy ? 'true' : 'false'"
      :data-saving="saving ? 'true' : 'false'"
      :data-regions="showRegions ? 'on' : 'off'"
      :data-samples="showSamples ? 'on' : 'off'"
      :data-review-count="reviewItems.length"
    >
      <header class="omr-zone-top">
        <div class="omr-zone-top-left">
          <div class="omr-zone-heading">
            <div class="omr-zone-title">选择题批阅</div>
            <div class="omr-zone-subtitle">
              {{ projectName || '机读' }} · 分区采样 · 识别 · 改判
            </div>
          </div>
        </div>

        <div class="omr-zone-top-main">
          <div
            class="omr-zone-mode-switch"
            role="group"
            aria-label="新分区类型"
          >
            <button
              type="button"
              class="omr-zone-mode-btn"
              :class="{ 'is-active': authoringMode === 'bubble' }"
              data-mode="bubble"
              :aria-pressed="authoringMode === 'bubble'"
              :disabled="busy || loading"
              @click="setAuthoringMode('bubble')"
            >
              填涂框
            </button>
            <button
              type="button"
              class="omr-zone-mode-btn"
              :class="{ 'is-active': authoringMode === 'hand' }"
              data-mode="hand"
              :aria-pressed="authoringMode === 'hand'"
              :disabled="busy || loading"
              @click="setAuthoringMode('hand')"
            >
              手写表格
            </button>
          </div>

          <label class="omr-zone-paper-field">
            <span>答卷</span>
            <select
              class="omr-zone-paper-select"
              aria-label="选择答卷"
              :value="selectedPaperId"
              :disabled="busy || loading || !papers.length"
              @change="handlePaperChange"
            >
              <option
                v-for="(paper, index) in papers"
                :key="paper.id"
                :value="paper.id"
              >
                第 {{ index + 1 }} 份 · {{ paper.paperCode }}{{ paperReviewSuffix(paper.id) }}{{ paperMarkSuffix(paper.id) }}
              </option>
              <option v-if="!papers.length" value="">暂无答卷</option>
            </select>
            <span
              v-if="currentPaperReviewCount"
              class="omr-zone-paper-review"
              data-omr-paper-review
              :data-count="currentPaperReviewCount"
              :title="`当前答卷需复核题号：第 ${currentPaperReviewQids.join('、')} 题`"
            >
              需复核 {{ currentPaperReviewCount }} 题
            </span>
          </label>

          <button
            type="button"
            class="omr-zone-btn is-primary"
            :class="{ 'is-active': qidBoxMode }"
            :aria-pressed="qidBoxMode"
            :disabled="busy || loading || detectingQids || !selectedPaperId"
            title="第 ① 步：先框选选择题题号区，自动识别真实题号（支持非连续题号如 1,2,5,6,7,10）"
            @click="toggleQidBoxMode"
          >
            {{ detectingQids ? '识别题号中…' : '① 框选题号区' }}
          </button>
          <button
            type="button"
            class="omr-zone-btn"
            :class="{ 'is-active': addMode, 'is-primary': pendingDetectedQids.length > 0 }"
            :aria-pressed="addMode"
            :disabled="busy || loading || !pendingDetectedQids.length"
            :title="
              pendingDetectedQids.length
                ? `第 ② 步：框选对应答题区（已识别：${pendingDetectedQids.join('、')}）`
                : '请先点「① 框选题号区」识别题号后，再框选对应答题区'
            "
            @click="toggleAddMode"
          >
            ② 框选答题区
          </button>
          <span
            v-if="pendingDetectedQids.length"
            class="omr-pending-qids-pill"
            :title="`已识别题号：${pendingDetectedQids.join('、')}，请在卡上框选对应答题区`"
          >
            待框：第 {{ pendingDetectedQids.join('、') }} 题
            <button
              type="button"
              class="omr-pending-qids-clear"
              aria-label="清除待框题号"
              @click="clearPendingDetectedQids"
            >
              ×
            </button>
          </span>
          <button
            type="button"
            class="omr-zone-btn"
            :disabled="busy || loading || selectedBlockIndex === null"
            @click="deleteSelectedBlock"
          >
            删除选中
          </button>
          <button
            type="button"
            class="omr-zone-btn"
            :disabled="busy || loading || !draft.regions.length"
            @click="clearAllBlocks"
          >
            清除全部区域
          </button>
          <button
            type="button"
            class="omr-zone-btn is-accent"
            :disabled="currentDisabled"
            :title="currentTitle"
            @click="handleRecognizeCurrent"
          >
            开始识别并批改
          </button>
          <button
            type="button"
            class="omr-zone-btn"
            :class="{
              'omr-resume-btn': Boolean(resumableOmrJob),
              'is-resumable': Boolean(resumableOmrJob),
            }"
            :disabled="batchDisabled"
            :title="batchTitle"
            @click="handleRecognizeAll"
          >
            {{ batchLabel }}
          </button>
          <div
            class="omr-zone-annotation-toggles"
            role="group"
            aria-label="标注显示"
          >
            <button
              type="button"
              class="omr-zone-toggle omr-zone-toggle-regions"
              :class="{ 'is-active': showRegions }"
              :data-on="showRegions ? 'on' : 'off'"
              :aria-label="showRegions ? '隐藏分区标注' : '显示分区标注'"
              :aria-pressed="showRegions"
              :title="
                showRegions
                  ? '隐藏分区标注（H 全隐/恢复）'
                  : '显示分区标注（H 全隐/恢复）'
              "
              @click="toggleRegions"
            >
              分区
            </button>
            <button
              type="button"
              class="omr-zone-toggle omr-zone-toggle-samples"
              :class="{ 'is-active': showSamples }"
              :data-on="showSamples ? 'on' : 'off'"
              :aria-label="showSamples ? '隐藏采样框' : '显示采样框'"
              :aria-pressed="showSamples"
              :title="
                showSamples
                  ? '隐藏采样框（H 全隐/恢复）'
                  : '显示采样框（H 全隐/恢复）'
              "
              @click="toggleSamples"
            >
              采样框
            </button>
          </div>
        </div>

        <div class="omr-zone-top-right">
          <ModelPicker
            role="omr_qid"
            picker-key="omr-recognition"
            label="机读/定位模型"
          />
          <span
            v-if="noticeText && !errorText"
            class="omr-zone-notice"
            role="status"
          >
            {{ noticeText }}
          </span>
          <span
            class="omr-zone-save-state"
            :data-state="saveState.state"
            :title="saveState.title"
          >
            <i class="omr-zone-save-dot" aria-hidden="true" />
            {{ saveState.label }}
          </span>
          <div class="omr-zone-zoom-group" role="group" aria-label="视图缩放">
            <button
              type="button"
              class="omr-zone-zoom-btn omr-zone-zoom-out"
              aria-label="缩小视图"
              title="缩小视图"
              :disabled="!hasImage"
              @click="zoomOut"
            >
              −
            </button>
            <span class="omr-zone-zoom-value" aria-live="polite">
              {{ zoomPercent }}
            </span>
            <button
              type="button"
              class="omr-zone-zoom-btn omr-zone-zoom-in"
              aria-label="放大视图"
              title="放大视图"
              :disabled="!hasImage"
              @click="zoomIn"
            >
              +
            </button>
            <button
              type="button"
              class="omr-zone-zoom-btn omr-zone-zoom-fit"
              aria-label="适应窗口"
              title="适应窗口（复位 1x 并居中）"
              :disabled="!hasImage"
              @click="zoomFit"
            >
              适应
            </button>
          </div>
        </div>
      </header>

      <!-- 已由顶栏统一任务胶囊接管，不再在此重复占用高度 -->

      <div v-if="errorText" class="omr-zone-error" role="alert">
        <span>{{ errorText }}</span>
        <button
          type="button"
          class="omr-zone-error-close"
          aria-label="关闭错误提示"
          @click="errorText = ''"
        >
          ×
        </button>
      </div>

      <div v-if="loading" class="omr-zone-loading" role="status">
        正在加载选择题批阅专区…
      </div>

      <template v-else>
        <!-- 跨答卷需复核总览：有待复核项时折叠显示单行摘要，全部已复核后自动隐藏不占空间 -->
        <div v-if="reviewItems.length > 0" class="omr-zone-review">
          <ReviewQueue
            :items="reviewItems"
            title="选择题需复核"
            :default-expanded="false"
            empty-text="全部机读题已核对，没有需复核的题目。"
            @select="handleReviewSelect"
          />
        </div>

        <div
          class="omr-zone-main"
          :style="{ '--omr-side-w': `${omrSideWidth}px` }"
        >
          <aside class="omr-zone-side" aria-label="批阅设置">
            <!-- 分区列表 -->
            <section class="omr-zone-side-card">
              <div class="omr-zone-side-head">
                <span class="omr-zone-side-title">分区列表</span>
                <span class="omr-zone-badge">{{ draft.regions.length }} 块</span>
              </div>
              <div v-if="draft.regions.length" class="omr-zone-block-list">
                <button
                  v-for="(block, index) in draft.regions"
                  :key="block.id || index"
                  type="button"
                  class="omr-zone-block-row"
                  :class="{ 'is-selected': selectedBlockIndex === index }"
                  :data-block-index="index"
                  :aria-pressed="selectedBlockIndex === index"
                  @click="selectBlock(index)"
                >
                  <span class="omr-zone-block-row-title">
                    {{ blockModeOf(block) === 'hand' ? '手写区' : '填涂区' }}
                    {{ index + 1 }}
                    <span class="omr-zone-block-row-mode">
                      {{ blockSamplingLabel(block) }}
                    </span>
                  </span>
                  <span class="omr-zone-block-row-meta">
                    {{ blockRangeText(blockRanges[index]?.start ?? 1, blockRanges[index]?.end ?? 1, block.questionNumbers) }}
                    · {{ blockOptionCount(block) }} 选项 · 第
                    {{ block.pageIndex + 1 }} 页
                  </span>
                </button>
              </div>
              <div v-else class="omr-zone-side-empty">
                还没有分区。请先点“① 框选题号区”识别题号，再点“② 框选答题区”。
              </div>
              <div class="omr-zone-side-actions">
                <button
                  type="button"
                  class="omr-zone-btn is-small"
                  :disabled="
                    busy ||
                    loading ||
                    selectedBlockIndex === null ||
                    !selectedPaperId
                  "
                  @click="handleLocateSelected"
                >
                  自动定位选中
                </button>
                <button
                  type="button"
                  class="omr-zone-btn is-small"
                  :disabled="
                    busy || loading || !draft.regions.length || !selectedPaperId
                  "
                  @click="handleLocateAll"
                >
                  自动定位全部
                </button>
                <!-- 第十轮：自动定位停止（中止在途视觉调用；不写部分定位，可再次点击继续） -->
                <button
                  v-if="locating"
                  type="button"
                  class="omr-zone-btn is-small omr-locate-stop-btn"
                  :disabled="locateStopping"
                  title="停止本次自动定位（不写入部分定位结果，可再次点击继续）"
                  @click="handleStopLocate"
                >
                  停止定位
                </button>
              </div>
              <div v-if="locating" class="omr-zone-side-status">
                正在定位{{ locatingTarget === 'all' ? '全部填涂块' : '选中块' }}…
              </div>
              <div v-else-if="locatedStatus" class="omr-zone-side-status">
                {{ locatedStatus }}
              </div>
            </section>

            <!-- 选中块设置 -->
            <section v-if="selectedBlock" class="omr-zone-side-card">
              <div class="omr-zone-side-head">
                <span class="omr-zone-side-title">
                  第 {{ (selectedBlockIndex ?? 0) + 1 }} 块设置
                </span>
                <span class="omr-zone-badge">
                  {{ blockRangeText(selectedRange?.start ?? 1, selectedRange?.end ?? 1, selectedBlock.questionNumbers) }}
                </span>
              </div>
              <label class="omr-zone-field">
                <span class="omr-qid-label-row">
                  <span>题号列表</span>
                  <button
                    type="button"
                    class="omr-qid-detect-link"
                    :disabled="busy || detectingQids || !selectedPaperId"
                    @click.prevent="handleDetectSelectedBlockQids"
                  >
                    {{ detectingQids ? '识别中…' : '识别本块题号' }}
                  </button>
                </span>
                <input
                  class="omr-zone-input"
                  type="text"
                  placeholder="例如 1-3 或 6,7,10-12（留空顺延）"
                  :value="formatCustomQuestionNumbers(selectedBlock.questionNumbers)"
                  :disabled="busy"
                  @change="onBlockQuestionNumbersChange(selectedBlockIndex ?? 0, $event)"
                />
              </label>
              <div
                v-if="conflictingSubjectiveQids.length"
                class="omr-conflict-warning"
                role="alert"
              >
                ⚠ 与主观题题号冲突：第 {{ conflictingSubjectiveQids.join('、') }} 题。请填写「自定义题号」避开主观题号。
              </div>
              <div class="omr-zone-field-grid two">
                <label class="omr-zone-field">
                  <span>题数</span>
                  <input
                    class="omr-zone-input"
                    type="number"
                    min="1"
                    max="100"
                    step="1"
                    :aria-label="`第 ${(selectedBlockIndex ?? 0) + 1} 块题数`"
                    :value="selectedBlock.questionCount ?? 1"
                    :disabled="busy"
                    @change="onBlockQuestionCountChange(selectedBlockIndex ?? 0, $event)"
                  />
                </label>
                <label class="omr-zone-field">
                  <span>栏数</span>
                  <input
                    class="omr-zone-input"
                    type="number"
                    min="1"
                    max="20"
                    step="1"
                    :aria-label="`第 ${(selectedBlockIndex ?? 0) + 1} 块栏数`"
                    :value="selectedBlock.columnCounts?.length ?? selectedBlock.columns ?? 1"
                    :disabled="busy || Boolean(selectedBlock.columnCounts?.length)"
                    :title="
                      selectedBlock.columnCounts?.length
                        ? '已按“每列题量”自定义列数；清空每列题量后可改栏数'
                        : undefined
                    "
                    @change="onBlockColumnsChange(selectedBlockIndex ?? 0, $event)"
                  />
                </label>
              </div>
              <div class="omr-zone-field-grid two">
                <label class="omr-zone-field">
                  <span>每列题量</span>
                  <input
                    class="omr-zone-input"
                    type="text"
                    placeholder="留空按栏数均分，如 5,5,5,1"
                    :aria-label="`第 ${(selectedBlockIndex ?? 0) + 1} 块每列题量`"
                    :value="columnText(selectedBlockIndex ?? 0)"
                    :disabled="busy"
                    :class="{
                      'is-invalid': Boolean(columnError(selectedBlockIndex ?? 0)),
                    }"
                    @change="onColumnCountsChange(selectedBlockIndex ?? 0, $event)"
                  />
                </label>
                <label class="omr-zone-field">
                  <span>选项数</span>
                  <input
                    class="omr-zone-input"
                    type="number"
                    min="2"
                    max="8"
                    step="1"
                    :aria-label="`第 ${(selectedBlockIndex ?? 0) + 1} 块选项数`"
                    :value="blockOptionCount(selectedBlock)"
                    :disabled="busy"
                    @change="onBlockOptionCountChange(selectedBlockIndex ?? 0, $event)"
                  />
                </label>
              </div>
              <div class="omr-zone-field-grid two">
                <label class="omr-zone-field">
                  <span>作答方式</span>
                  <select
                    class="omr-zone-select"
                    :aria-label="`第 ${(selectedBlockIndex ?? 0) + 1} 块作答方式`"
                    :value="blockModeOf(selectedBlock)"
                    :disabled="busy"
                    @change="onBlockModeChange(selectedBlockIndex ?? 0, $event)"
                  >
                    <option value="bubble">机读填涂</option>
                    <option value="hand">手写答案表</option>
                  </select>
                </label>
                <div class="omr-zone-field is-action">
                  <span>手动网格</span>
                  <button
                    type="button"
                    class="omr-zone-btn is-small"
                    aria-label="调格"
                    title="预览 / 调格（手动网格）"
                    :disabled="busy"
                    @click="openTuneModal"
                  >
                    调格
                  </button>
                </div>
              </div>
              <div v-if="columnError(selectedBlockIndex ?? 0)" class="omr-zone-column-error" role="alert">
                {{ columnError(selectedBlockIndex ?? 0) }}
              </div>
              <div
                v-else-if="columnOkText(selectedBlockIndex ?? 0)"
                class="omr-zone-column-ok"
              >
                {{ columnOkText(selectedBlockIndex ?? 0) }}
              </div>
              <div class="omr-zone-field-hint">
                异形分列填“每列题量”；留空按栏数均分。
              </div>
            </section>

            <!-- 题量与答案键 -->
            <section class="omr-zone-side-card">
              <div class="omr-zone-side-head">
                <span class="omr-zone-side-title">题量与答案键</span>
              </div>
              <div class="omr-zone-field-grid two">
                <label class="omr-zone-field">
                  <span>机读题数</span>
                  <input
                    class="omr-zone-input"
                    type="number"
                    min="1"
                    max="100"
                    step="1"
                    aria-label="机读题数"
                    :value="draft.questionCount"
                    :disabled="busy"
                    @change="onQuestionCountChange"
                  />
                </label>
                <label class="omr-zone-field">
                  <span>每题选项数</span>
                  <input
                    class="omr-zone-input"
                    type="number"
                    min="2"
                    max="8"
                    step="1"
                    aria-label="每题选项数"
                    :value="draft.optionCount"
                    :disabled="busy"
                    @change="onOptionCountChange"
                  />
                </label>
              </div>
              <label class="omr-zone-field">
                <span>
                  标准答案键
                  <em class="omr-zone-field-em">支持 1.A 2.B 或连续 ABCD</em>
                </span>
                <textarea
                  class="omr-zone-textarea"
                  rows="3"
                  aria-label="标准答案键"
                  placeholder="例如：ABCDABCDABCDABC 或 1.A 2.B 3.C"
                  :value="draft.answerKey"
                  :disabled="busy"
                  @input="onAnswerKeyInput"
                />
              </label>
              <div class="omr-zone-field-hint">
                题号按填涂行顺序累计；识别前自动保存答案键与配置。
              </div>
            </section>

            <!-- 分值与判分方式 -->
            <section class="omr-zone-side-card">
              <div class="omr-zone-side-head">
                <span class="omr-zone-side-title">分值与判分方式</span>
                <span class="omr-zone-badge">合计 {{ scoresTotal }} 分</span>
              </div>
              <div class="omr-zone-bulk-row">
                <label class="omr-zone-field">
                  <span>统一分值</span>
                  <input
                    class="omr-zone-input"
                    type="number"
                    min="0"
                    max="1000"
                    step="0.5"
                    aria-label="统一分值"
                    :value="bulkScore"
                    :disabled="busy"
                    @change="onBulkScoreChange"
                  />
                </label>
                <label class="omr-zone-field">
                  <span>统一判分方式</span>
                  <select
                    class="omr-zone-select"
                    aria-label="统一判分方式"
                    :value="bulkMode"
                    :disabled="busy"
                    @change="onBulkModeChange"
                  >
                    <option
                      v-for="option in modeOptions"
                      :key="option.value"
                      :value="option.value"
                    >
                      {{ option.label }}
                    </option>
                  </select>
                </label>
                <button
                  type="button"
                  class="omr-zone-btn is-small omr-zone-apply-all"
                  :disabled="busy"
                  @click="applyBulkScores"
                >
                  应用到全部
                </button>
              </div>
              <div class="omr-zone-field-hint">
                新增题沿用默认分值/方式，可再逐题微调。
              </div>
              <div class="omr-zone-score-list">
                <div
                  v-for="index in draft.questionCount"
                  :key="index"
                  class="omr-zone-score-row"
                  :data-qid="index"
                >
                  <span class="omr-zone-score-no">第 {{ index }} 题</span>
                  <input
                    class="omr-zone-input is-score"
                    type="number"
                    min="0"
                    max="1000"
                    step="0.5"
                    :aria-label="`第 ${index} 题分值`"
                    :value="draft.scores[index - 1] ?? 0"
                    :disabled="busy"
                    @change="onQuestionScoreChange(index - 1, $event)"
                  />
                  <select
                    class="omr-zone-select is-mode"
                    :aria-label="`第 ${index} 题判分方式`"
                    :value="draft.modes[index - 1] ?? 'single'"
                    :disabled="busy"
                    @change="onQuestionModeChange(index - 1, $event)"
                  >
                    <option
                      v-for="option in modeOptions"
                      :key="option.value"
                      :value="option.value"
                    >
                      {{ option.label }}
                    </option>
                  </select>
                </div>
              </div>
            </section>
          </aside>

          <!-- 第八轮：左栏右缘拖拽手柄（向左栏与画布间隙偏移 6px，向右拖加宽；≤860 单列时隐藏） -->
          <ResizeHandle
            v-model="omrSideWidth"
            class="omr-zone-side-handle"
            :min="210"
            :max="380"
            :default-value="260"
            storage-key="neuromark.omr.sideWidth"
            panel-side="left"
            handle-key="omr-side"
            label="调整分区列表宽度"
          />

          <section class="omr-zone-canvas-shell" aria-label="答题卡原卡">
            <OmrWorkspaceCanvas
              ref="canvasRef"
              :image-src="pageImageSrc"
              :page-index="pageIndex"
              :page-count="pageCount"
              :blocks="canvasBlocks"
              :add-mode="addMode || qidBoxMode"
              :disabled="busy || detectingQids"
              :show-regions="showRegions"
              :show-samples="showSamples"
              :selection-info="selectionInfo"
              @select-block="selectBlock"
              @add-region="handleAddRegion"
              @page-change="handlePageChange"
              @zoom-change="handleZoomChange"
            />
          </section>
        </div>

        <!-- 底部识别结果 / 改判 -->
        <footer
          class="omr-zone-result"
          aria-label="识别结果"
          :data-paper-review-count="currentPaperReviewCount"
        >
          <div class="omr-zone-result-head">
            <div class="omr-zone-result-title">
              识别结果
              <span class="omr-zone-result-paper">· {{ selectedPaperLabel }}</span>
              <!-- 第十轮：当前答卷的本轮任务标记（本轮已完成 / 失败·待重试 / 已抄录·待续 / 处理中） -->
              <span
                v-if="currentTaskMark"
                class="task-mark omr-zone-task-mark"
                :data-mark="currentTaskMark.mark"
                :title="currentTaskMark.error || currentTaskMark.label"
              >
                {{ currentTaskMark.label }}
              </span>
            </div>
            <div
              v-if="resultRows.length"
              class="omr-zone-summary"
              :data-total="summary.total"
              :data-full="summary.full"
              :data-correct="summary.correct"
              :data-wrong="summary.wrong"
              :data-attention="summary.attention"
              :data-manual="summary.manual"
            >
              得分 {{ summary.total }}/{{ summary.full }} · 答对
              {{ summary.correct }} · 答错 {{ summary.wrong }} · 需复核
              {{ summary.attention }}
              <template v-if="summary.manual">
                · 人工改判 {{ summary.manual }}
              </template>
            </div>
            <div
              v-if="resultRows.length"
              class="omr-zone-hotkeys"
              aria-label="快捷键提示"
            >
              <kbd>A–H</kbd> 改判 · <kbd>Enter</kbd> 确认 · <kbd>0</kbd> 清空 · <kbd>←/→</kbd> 切待复核题 · <kbd>[/]</kbd> 切卷
            </div>
            <div
              v-if="resultRows.length"
              class="omr-zone-filters"
              role="group"
              aria-label="结果筛选"
            >
              <button
                v-for="option in filterOptions"
                :key="option.value"
                type="button"
                class="omr-zone-filter"
                :class="{ 'is-active': filter === option.value }"
                :data-filter="option.value"
                :aria-pressed="filter === option.value"
                @click="filter = option.value"
              >
                {{ option.label }}
                <span class="omr-zone-filter-count" aria-hidden="true">
                  {{ option.count }}
                </span>
              </button>
            </div>
          </div>

          <div v-if="resultRows.length" class="omr-zone-result-body">
            <div class="omr-zone-result-cards" role="list">
              <button
                v-for="row in filteredRows"
                :key="row.qid"
                type="button"
                class="omr-zone-result-card"
                :class="[
                  `is-${row.state}`,
                  { 'is-selected': fixQid === row.qid },
                ]"
                role="listitem"
                :data-qid="row.qid"
                :data-answer="row.answer"
                :data-status="row.status"
                :data-state="row.state"
                :data-manual="row.manual ? 'true' : 'false'"
                :aria-pressed="fixQid === row.qid"
                @click="selectFixCard(row.qid)"
              >
                <span class="omr-zone-result-no">第 {{ row.qid }} 题</span>
                <span class="omr-zone-result-answer">
                  {{ displayAnswer(row.answer) }}
                </span>
                <span class="omr-zone-result-meta">
                  <span class="omr-zone-result-state">
                    {{ stateLabel(row.state) }}
                  </span>
                  <span class="omr-zone-result-score">
                    {{ row.score }}/{{ row.full }}
                  </span>
                </span>
              </button>
              <div
                v-if="!filteredRows.length"
                class="omr-zone-result-filter-empty"
              >
                当前筛选下没有题卡。
              </div>
            </div>

            <div
              v-if="fixItem"
              class="omr-zone-fix"
              :data-qid="fixItem.qid"
              :data-mode="fixMode"
            >
              <div class="omr-zone-fix-head">
                <strong>改判 第 {{ fixItem.qid }} 题</strong>
                <span class="omr-zone-fix-meta">
                  机读 {{ displayAnswer(fixItem.answer) }} · 标准
                  {{ displayAnswer(fixItem.standard) }} ·
                  {{ fixItem.score }}/{{ fixItem.full }} 分 ·
                  {{ fixModeLabel }}
                </span>
                <template v-if="fixItem.reason">
                  <span
                    class="omr-zone-fix-reason"
                    :title="displayReviewReason(fixItem.reason)"
                  >
                    {{ displayReviewReason(fixItem.reason) }}
                  </span>
                </template>
              </div>
              <div class="omr-zone-fix-options" role="group" aria-label="改判答案">
                <button
                  v-for="(letter, index) in ALL_LETTERS"
                  :key="letter"
                  type="button"
                  class="omr-zone-fix-option"
                  :class="{
                    'is-active': isFixLetterActive(letter),
                    'is-invalid': index >= fixOptionCount,
                  }"
                  :data-answer="letter"
                  :aria-label="`改判为 ${letter}`"
                  :aria-pressed="isFixLetterActive(letter)"
                  :disabled="busy || index >= fixOptionCount"
                  @click="handleFixLetter(letter)"
                >
                  {{ letter }}
                </button>
                <button
                  type="button"
                  class="omr-zone-fix-option is-clear"
                  :class="{ 'is-active': !fixItem.answer }"
                  data-answer=""
                  aria-label="改判为未作答"
                  :aria-pressed="!fixItem.answer"
                  :disabled="busy || !fixItem.answer"
                  @click="handleFixClear"
                >
                  未作答
                </button>
                <button
                  type="button"
                  class="omr-zone-fix-option is-confirm"
                  :class="{ 'is-confirmed': fixItem.manual }"
                  data-action="confirm-omr"
                  :aria-label="fixItem.manual ? '已复核' : '确认识别无误'"
                  :disabled="busy || fixItem.manual"
                  @click="handleFixConfirm"
                >
                  {{ fixItem.manual ? '已复核' : '确认无误' }}
                </button>
                <span v-if="fixing" class="omr-zone-fix-status" role="status">
                  处理中…
                </span>
                <span v-else-if="fixStatus" class="omr-zone-fix-status">
                  {{ fixStatus }}
                </span>
              </div>
            </div>
            <div v-else class="omr-zone-fix-hint">
              点选题卡进入复核（自动放大选择题区）· 快捷键：A-H 改判 · 0 清空 · Enter 确认 · ←/→ 切题 · [/] 切卷
            </div>
            <div v-if="resultError" class="omr-zone-result-error" role="alert">
              {{ resultError }}
            </div>
          </div>
          <div v-else class="omr-zone-result-empty">
            <template v-if="recognizing">
              正在识别并批改{{ jobText ? `：${jobText}` : '…' }}
            </template>
            <template v-else-if="resultError">
              识别失败：{{ resultError }}
            </template>
            <template v-else-if="resumableOmrJob">
              本份还没有识别结果：点上方“继续批改（剩余
              {{ resumablePendingCount }} 份）”继续未完成任务，或点“重新批改全部”。
            </template>
            <template v-else>
              本份还没有识别结果：点“开始识别并批改”或“批改全部”。
            </template>
          </div>
        </footer>
      </template>

      <!-- 新增分区小窗 -->
      <div
        v-if="addDialog"
        class="omr-zone-dialog-mask"
        @click.self="cancelAddBlock"
      >
        <div
          class="omr-zone-add-block"
          role="dialog"
          aria-modal="true"
          aria-label="新增分区"
        >
          <div class="omr-zone-dialog-head">
            <strong>新增分区</strong>
            <span>
              第 {{ addDialog.pageIndex + 1 }} 页 · 第
              {{ addDialogRange.start }}–{{ addDialogRange.end }} 题
            </span>
          </div>
          <div class="omr-zone-dialog-grid">
            <label class="omr-zone-field">
              <span>题数</span>
              <input
                class="omr-zone-input"
                type="number"
                min="1"
                max="100"
                step="1"
                aria-label="新增分区题数"
                v-model.number="addDialog.questionCount"
              />
            </label>
            <label class="omr-zone-field">
              <span>栏数</span>
              <input
                class="omr-zone-input"
                type="number"
                min="1"
                max="20"
                step="1"
                aria-label="新增分区栏数"
                v-model.number="addDialog.columns"
              />
            </label>
            <label class="omr-zone-field">
              <span>每列题量</span>
              <input
                class="omr-zone-input"
                type="text"
                placeholder="留空按栏数均分，如 5,5,5,1"
                aria-label="新增分区每列题量"
                v-model="addDialog.columnCountsText"
              />
            </label>
            <label class="omr-zone-field">
              <span>选项数</span>
              <input
                class="omr-zone-input"
                type="number"
                min="2"
                max="8"
                step="1"
                aria-label="新增分区选项数"
                v-model.number="addDialog.optionCount"
              />
            </label>
            <label class="omr-zone-field omr-zone-field-wide">
              <span>作答方式</span>
              <select
                class="omr-zone-select"
                aria-label="新增分区作答方式"
                v-model="addDialog.mode"
              >
                <option value="bubble">机读填涂</option>
                <option value="hand">手写答案表</option>
              </select>
            </label>
          </div>
          <div class="omr-zone-dialog-hint">
            默认题数取 min(5, 剩余 {{ addDialogRemaining }})；栏数 1
            时按单列行高采样，可在左栏再调整。
          </div>
          <div
            v-if="addDialogError"
            class="omr-zone-dialog-error"
            role="alert"
          >
            {{ addDialogError }}
          </div>
          <div class="omr-zone-dialog-actions">
            <button
              type="button"
              class="omr-zone-btn"
              @click="cancelAddBlock"
            >
              取消
            </button>
            <button
              type="button"
              class="omr-zone-btn is-accent"
              @click="confirmAddBlock"
            >
              确定添加
            </button>
          </div>
        </div>
      </div>

      <!-- 调格：复用现有手动网格弹窗 -->
      <OmrGridTuneModal
        :show="tuneIndex !== null"
        :image-src="tuneImageSrc"
        :block="tuneBlock"
        :block-index="tuneIndex ?? 0"
        :layout="draft.layout"
        :question-start="tuneQuestionStart"
        :option-count="tuneOptionCount"
        @update:show="handleTuneVisibility"
        @save="handleTuneSave"
      />
    </div>
</template>

<style scoped>
/* 内嵌容器：不再 fixed/inset/z-index，融进工作台页签内部，整页自然纵向滚动 */
.omr-zone {
  --omr-zone-card-height: 100%;
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  height: 100%;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  min-width: 0;
  color: var(--text);
  font-size: 12.5px;
  line-height: 1.5;
}

/* 选择题需复核总览：跨答卷清单，位于工具栏下方、左栏/原卡上方 */
.omr-zone-review {
  flex: 0 0 auto;
  min-width: 0;
}

/* 本专区只列选择题，不传 show-kind（默认 false）→ 每行 4 个单元格：学生/题号/原因/去复核；
   覆盖 ReviewQueue 默认的 5 列模板（其中原因列是 max-content），避免长原因把清单撑宽、
   并让“去复核 →”贴右对齐。窄屏 ReviewQueue 隐藏原因后仍落在第 4 列。 */
.omr-zone-review :deep(.review-queue-item) {
  grid-template-columns:
    minmax(88px, max-content) minmax(84px, max-content)
    minmax(0, 1fr) max-content;
}

.omr-zone-review :deep(.review-queue-go) {
  grid-column: 4;
  justify-self: end;
}

.omr-zone-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  padding: 7px 10px;
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.92);
  box-shadow: 0 6px 16px rgba(15, 23, 42, 0.04);
  flex: 0 0 auto;
}

.omr-zone-top-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 0 0 auto;
}

.omr-zone-heading {
  min-width: 0;
}

.omr-zone-title {
  font-size: 14px;
  font-weight: 800;
  color: #0f172a;
  line-height: 1.25;
  white-space: nowrap;
}

.omr-zone-subtitle {
  color: #64748b;
  font-size: 10.5px;
  line-height: 1.45;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 220px;
}

.omr-zone-top-main {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  flex: 1 1 400px;
  min-width: 0;
}

.omr-zone-top-right {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-left: auto;
  min-width: 0;
  max-width: 100%;
}

.omr-zone-notice {
  max-width: 280px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--accent-ink);
  font-size: 11px;
  font-weight: 600;
}

/* ---- 第十轮：OMR 任务条（暂停/继续/取消/中断恢复） ---- */
.omr-task-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  flex: 0 0 auto;
  padding: 6px 10px;
  border: 1px solid rgba(var(--accent-bright-rgb), 0.24);
  border-radius: 11px;
  background: rgba(255, 255, 255, 0.94);
  box-shadow: 0 4px 12px rgba(15, 23, 42, 0.03);
  font-size: 12px;
}

.omr-task-controls.is-paused,
.omr-task-controls.is-interrupted,
.omr-task-controls.is-partial {
  border-color: rgba(245, 158, 11, 0.34);
  background: rgba(255, 251, 235, 0.94);
}

.omr-task-status {
  min-width: 0;
  color: #334155;
  font-size: 12px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  line-height: 1.5;
}

.omr-task-controls.is-running .omr-task-status {
  color: var(--accent-ink);
}

.omr-task-controls.is-paused .omr-task-status,
.omr-task-controls.is-interrupted .omr-task-status,
.omr-task-controls.is-partial .omr-task-status {
  color: #b45309;
}

.omr-task-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  margin-left: auto;
}

/* 可继续时「批改全部」变为主按钮「继续批改（剩余 K 份）」（同时带 .omr-resume-btn 钩子） */
.omr-zone-btn.omr-resume-btn {
  border-color: var(--accent-bright);
  background: var(--accent-bright);
  color: #ffffff;
  font-weight: 700;
}

.omr-zone-btn.omr-resume-btn:hover:not(:disabled) {
  border-color: var(--accent-hover);
  background: var(--accent-hover);
  color: #ffffff;
}

.omr-locate-stop-btn {
  border-color: rgba(245, 158, 11, 0.5);
  background: rgba(255, 251, 235, 0.96);
  color: #b45309;
}

/* ---- 第十轮：逐份“本轮任务标记” chips（当前卷 / 下拉选项 / 任务条） ---- */
.task-mark {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.16);
  color: #475569;
  font-size: 10.5px;
  font-weight: 700;
  line-height: 1;
  white-space: nowrap;
}

.task-mark[data-mark='completed'] {
  background: rgba(16, 185, 129, 0.14);
  color: #047857;
}

.task-mark[data-mark='failed'] {
  background: rgba(220, 38, 38, 0.12);
  color: #b91c1c;
}

.task-mark[data-mark='paused'] {
  background: rgba(245, 158, 11, 0.16);
  color: #b45309;
}

.task-mark[data-mark='running'] {
  background: rgba(37, 99, 235, 0.12);
  color: #1d4ed8;
}

.task-mark[data-mark='pending'] {
  background: rgba(148, 163, 184, 0.16);
  color: #64748b;
}

.omr-zone-task-mark {
  margin-left: 6px;
  vertical-align: middle;
  font-size: 10px;
}

.omr-zone-mode-switch {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: #f1f5f9;
}

.omr-zone-mode-btn {
  padding: 4px 9px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: #64748b;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.4;
  white-space: nowrap;
  cursor: pointer;
}

.omr-zone-mode-btn:hover:not(:disabled) {
  color: var(--accent-ink);
}

.omr-zone-mode-btn.is-active {
  background: var(--accent-bright);
  color: #ffffff;
}

.omr-zone-mode-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.omr-zone-paper-field {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: #64748b;
  font-size: 11px;
  white-space: nowrap;
}

.omr-zone-paper-select {
  max-width: 190px;
  height: 30px;
  padding: 0 8px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: #ffffff;
  color: #334155;
  font-size: 12px;
  font-family: inherit;
}

.omr-zone-paper-review {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 7px;
  border-radius: 999px;
  background: rgba(245, 158, 11, 0.14);
  color: #b45309;
  font-size: 10.5px;
  font-weight: 700;
  line-height: 1;
  white-space: nowrap;
}

.omr-zone-paper-select:focus-visible,
.omr-zone-input:focus-visible,
.omr-zone-select:focus-visible,
.omr-zone-textarea:focus-visible,
.omr-zone-btn:focus-visible,
.omr-zone-zoom-btn:focus-visible,
.omr-zone-block-row:focus-visible,
.omr-zone-result-card:focus-visible,
.omr-zone-fix-option:focus-visible,
.omr-zone-filter:focus-visible,
.omr-zone-page-tab:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.omr-zone-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 30px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: #ffffff;
  color: #334155;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
}

.omr-zone-btn:hover:not(:disabled) {
  border-color: rgba(var(--accent-bright-rgb), 0.5);
  color: var(--accent-ink);
  background: var(--accent-soft);
}

.omr-zone-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.omr-zone-btn.is-primary {
  border-color: rgba(var(--accent-bright-rgb), 0.46);
  color: var(--accent-ink);
  background: rgba(var(--accent-bright-rgb), 0.08);
}

.omr-zone-btn.is-primary.is-active {
  border-color: var(--accent-bright);
  background: var(--accent-bright);
  color: #ffffff;
}

.omr-zone-btn.is-accent {
  border-color: var(--accent-bright);
  background: var(--accent-bright);
  color: #ffffff;
  font-weight: 700;
}

.omr-zone-btn.is-accent:hover:not(:disabled) {
  border-color: var(--accent-hover);
  background: var(--accent-hover);
  color: #ffffff;
}

.omr-zone-btn.is-small {
  height: 28px;
  padding: 0 8px;
  font-size: 11.5px;
}

.omr-zone-annotation-toggles {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: #f8fafc;
}

.omr-zone-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  height: 26px;
  padding: 0 9px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: #94a3b8;
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
}

.omr-zone-toggle::before {
  content: '';
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: #cbd5e1;
}

.omr-zone-toggle:hover {
  color: var(--accent-ink);
}

.omr-zone-toggle.is-active {
  background: rgba(var(--accent-bright-rgb), 0.13);
  color: var(--accent-ink);
}

.omr-zone-toggle.is-active::before {
  background: var(--accent-bright);
}

.omr-zone-save-state {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.12);
  color: #64748b;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.omr-zone-save-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: #94a3b8;
}

.omr-zone-save-state[data-state='saved'] {
  background: rgba(var(--accent-bright-rgb), 0.1);
  color: var(--accent-ink);
}

.omr-zone-save-state[data-state='saved'] .omr-zone-save-dot {
  background: var(--accent-bright);
}

.omr-zone-save-state[data-state='saving'] {
  background: rgba(245, 158, 11, 0.12);
  color: #b45309;
}

.omr-zone-save-state[data-state='saving'] .omr-zone-save-dot {
  background: #f59e0b;
  animation: omr-zone-pulse 1s ease-in-out infinite;
}

.omr-zone-save-state[data-state='dirty'] {
  background: rgba(245, 158, 11, 0.12);
  color: #b45309;
}

.omr-zone-save-state[data-state='dirty'] .omr-zone-save-dot {
  background: #f59e0b;
}

.omr-zone-save-state[data-state='error'] {
  background: rgba(220, 38, 38, 0.1);
  color: #b91c1c;
}

.omr-zone-save-state[data-state='error'] .omr-zone-save-dot {
  background: #dc2626;
}

@keyframes omr-zone-pulse {
  0%,
  100% {
    opacity: 0.45;
  }
  50% {
    opacity: 1;
  }
}

.omr-zone-zoom-group {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: #ffffff;
}

.omr-zone-zoom-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 26px;
  height: 26px;
  padding: 0 7px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: #334155;
  font-size: 14px;
  font-weight: 700;
  line-height: 1;
  cursor: pointer;
}

.omr-zone-zoom-btn:hover:not(:disabled) {
  background: var(--accent-soft);
  color: var(--accent-ink);
}

.omr-zone-zoom-btn:disabled {
  opacity: 0.36;
  cursor: not-allowed;
}

.omr-zone-zoom-fit {
  font-size: 11.5px;
  font-weight: 600;
  padding: 0 8px;
}

.omr-zone-zoom-value {
  min-width: 40px;
  text-align: center;
  color: var(--accent-ink);
  font-size: 12px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.omr-zone-error {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  margin: 0;
  padding: 7px 10px;
  border: 1px solid rgba(220, 38, 38, 0.24);
  border-radius: 10px;
  background: rgba(254, 242, 242, 0.96);
  color: #b91c1c;
  font-size: 12px;
  line-height: 1.55;
  flex: 0 0 auto;
}

.omr-zone-error-close {
  flex: 0 0 auto;
  padding: 0 4px;
  border: 0;
  background: transparent;
  color: #b91c1c;
  font-size: 15px;
  line-height: 1.2;
  cursor: pointer;
}

.omr-zone-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 48px 0;
  color: var(--muted);
  font-size: 13px;
}

.omr-zone-main {
  position: relative;
  display: grid;
  /* 左栏宽度由拖拽手柄维护（--omr-side-w，默认 260）；右侧原卡吃掉剩余宽度。 */
  grid-template-columns: var(--omr-side-w, 260px) minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  align-items: stretch;
  gap: 10px;
  flex: 1 1 0;
  min-height: 0;
  overflow: hidden;
  padding: 0;
}

/* 第八轮：左栏右缘拖拽手柄。挂在 .omr-zone-main 上（而非左栏内部），
   避免左栏 overflow-y:auto 把 right:-6px 的把手裁掉，也避免随左栏内容滚动；
   left = 左栏宽度 - 6px，视觉上居中于左栏右缘（与画布间隙 10px 不重叠）。 */
.omr-zone-main > .omr-zone-side-handle.resize-handle {
  position: absolute;
  top: 0;
  bottom: 0;
  right: auto;
  left: calc(var(--omr-side-w, 260px) - 6px);
  height: auto;
}

/* 左栏与中间原卡同高：左栏内部滚动，整页保持自然纵向滚动 */
.omr-zone-side {
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
  min-height: 0;
  height: 100%;
  max-height: 100%;
  overflow-y: auto;
  padding-right: 2px;
  scrollbar-width: thin;
}

.omr-zone-side-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 9px 10px;
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 13px;
  background: rgba(255, 255, 255, 0.9);
  box-shadow: 0 6px 16px rgba(15, 23, 42, 0.04);
  flex: 0 0 auto;
}

.omr-zone-side-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.omr-zone-side-title {
  color: #0f172a;
  font-size: 12.5px;
  font-weight: 800;
}

.omr-zone-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  background: rgba(var(--accent-bright-rgb), 0.1);
  color: var(--accent-ink);
  font-size: 10.5px;
  font-weight: 700;
  white-space: nowrap;
}

.omr-zone-block-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
  max-height: 172px;
  overflow-y: auto;
  padding-right: 2px;
}

.omr-zone-block-row {
  display: flex;
  flex-direction: column;
  gap: 1px;
  width: 100%;
  padding: 6px 8px;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 9px;
  background: #ffffff;
  color: #334155;
  text-align: left;
  font-family: inherit;
  cursor: pointer;
}

.omr-zone-block-row:hover {
  border-color: rgba(var(--accent-bright-rgb), 0.45);
}

.omr-zone-block-row.is-selected {
  border-color: var(--accent-bright);
  background: var(--accent-soft);
  box-shadow: inset 0 0 0 1px rgba(var(--accent-bright-rgb), 0.25);
}

.omr-zone-block-row-title {
  display: flex;
  align-items: center;
  gap: 6px;
  color: #0f172a;
  font-size: 12px;
  font-weight: 700;
}

.omr-zone-block-row-mode {
  padding: 0 5px;
  border-radius: 999px;
  background: rgba(194, 65, 12, 0.1);
  color: #9a3412;
  font-size: 10px;
  font-weight: 700;
}

.omr-zone-block-row-meta {
  color: #64748b;
  font-size: 11px;
  line-height: 1.45;
}

.omr-zone-side-empty {
  padding: 8px;
  border: 1px dashed rgba(15, 23, 42, 0.14);
  border-radius: 9px;
  color: #94a3b8;
  font-size: 11.5px;
  line-height: 1.55;
}

.omr-zone-side-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.omr-zone-side-status {
  color: var(--accent-ink);
  font-size: 11px;
  line-height: 1.5;
  word-break: break-word;
}

.omr-zone-field-grid {
  display: grid;
  gap: 6px 8px;
  min-width: 0;
}

.omr-zone-field-grid.two {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.omr-zone-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  color: #64748b;
  font-size: 11px;
  font-weight: 600;
}

.omr-zone-field.is-action {
  justify-content: flex-end;
}

.omr-zone-field > span {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.omr-zone-field-em {
  font-style: normal;
  font-weight: 400;
  color: #94a3b8;
  font-size: 10px;
}

.omr-zone-field-wide {
  grid-column: 1 / -1;
}

.omr-zone-input,
.omr-zone-select,
.omr-zone-textarea {
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: #ffffff;
  color: #1e293b;
  font-size: 12px;
  font-family: inherit;
}

.omr-zone-input,
.omr-zone-select {
  height: 30px;
  padding: 0 7px;
}

.omr-zone-textarea {
  padding: 6px 8px;
  line-height: 1.55;
  resize: vertical;
  min-height: 64px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  letter-spacing: 0.02em;
}

.omr-zone-input:disabled,
.omr-zone-select:disabled,
.omr-zone-textarea:disabled {
  background: #f1f5f9;
  color: #64748b;
  cursor: not-allowed;
}

.omr-zone-input.is-invalid {
  border-color: #f59e0b;
  background: #fffbeb;
}

.omr-zone-field-hint {
  color: #94a3b8;
  font-size: 10.5px;
  line-height: 1.55;
}

.omr-zone-column-error {
  color: #b45309;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.5;
}

.omr-zone-column-ok {
  color: var(--accent-ink);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.5;
}

.omr-zone-bulk-row {
  display: grid;
  grid-template-columns: minmax(0, 0.8fr) minmax(0, 1fr) auto;
  align-items: end;
  gap: 6px;
}

.omr-zone-apply-all {
  height: 30px;
}

.omr-zone-score-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 190px;
  overflow-y: auto;
  padding-right: 2px;
  scrollbar-width: thin;
}

.omr-zone-score-row {
  display: grid;
  grid-template-columns: 48px minmax(0, 0.8fr) minmax(0, 1.2fr);
  align-items: center;
  gap: 5px;
}

.omr-zone-score-no {
  color: #64748b;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.omr-zone-input.is-score,
.omr-zone-select.is-mode {
  height: 27px;
  font-size: 11.5px;
}

.omr-zone-canvas-shell {
  min-width: 0;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.omr-zone-hotkeys {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 9px;
  border-radius: 999px;
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.09);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.22);
  color: var(--accent-ink, #0f5661);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.omr-zone-hotkeys kbd {
  padding: 0 4px;
  border-radius: 4px;
  background: #ffffff;
  border: 1px solid rgba(15, 23, 42, 0.14);
  font-family: inherit;
  font-size: 10.5px;
  font-weight: 700;
}

.omr-conflict-warning {
  padding: 5px 8px;
  border-radius: 7px;
  background: rgba(220, 38, 38, 0.08);
  border: 1px solid rgba(220, 38, 38, 0.25);
  color: #b91c1c;
  font-size: 11px;
  line-height: 1.45;
  font-weight: 600;
}

.omr-qid-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.omr-qid-detect-link {
  border: none;
  background: transparent;
  padding: 0;
  color: var(--accent-ink, #0f5661);
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
  white-space: nowrap;
}

.omr-qid-detect-link:hover:not(:disabled) {
  text-decoration: underline;
}

.omr-qid-detect-link:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.omr-pending-qids-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 700;
  color: #0f766e;
  background: #ccfbf1;
  border: 1px solid #5eead4;
  white-space: nowrap;
}

.omr-pending-qids-clear {
  border: none;
  background: transparent;
  color: #0f766e;
  font-size: 13px;
  line-height: 1;
  padding: 0 2px;
  cursor: pointer;
}

.omr-zone-result {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin: 0;
  padding: 7px 10px 8px;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.94);
  box-shadow: 0 6px 18px rgba(15, 23, 42, 0.04);
  min-height: 82px;
  max-height: 158px;
  overflow: hidden;
}

.omr-zone-result-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  min-height: 26px;
}

.omr-zone-result-title {
  color: #0f172a;
  font-size: 12.5px;
  font-weight: 800;
  white-space: nowrap;
}

.omr-zone-result-paper {
  color: #64748b;
  font-size: 11px;
  font-weight: 500;
}

.omr-zone-summary {
  color: var(--accent-ink);
  font-size: 12px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.omr-zone-filters {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  margin-left: auto;
  padding: 2px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: #f8fafc;
}

.omr-zone-filter {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 9px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: #64748b;
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.4;
  white-space: nowrap;
  cursor: pointer;
}

.omr-zone-filter:hover {
  color: var(--accent-ink);
}

.omr-zone-filter.is-active {
  background: var(--accent-bright);
  color: #ffffff;
}

.omr-zone-filter-count {
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  opacity: 0.85;
}

.omr-zone-result-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-height: 0;
}

.omr-zone-result-cards {
  display: flex;
  align-items: stretch;
  gap: 6px;
  overflow-x: auto;
  padding: 1px 1px 3px;
  scrollbar-width: thin;
}

.omr-zone-result-card {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 1px;
  min-width: 58px;
  padding: 5px 8px 6px;
  border: 1.5px solid rgba(148, 163, 184, 0.35);
  border-radius: 11px;
  background: #ffffff;
  color: #334155;
  font-family: inherit;
  cursor: pointer;
}

.omr-zone-result-card:hover {
  box-shadow: 0 4px 12px rgba(15, 23, 42, 0.08);
}

.omr-zone-result-card.is-selected {
  box-shadow:
    0 0 0 2px rgba(var(--accent-bright-rgb), 0.28),
    0 4px 12px rgba(15, 23, 42, 0.08);
}

.omr-zone-result-no {
  color: #64748b;
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1.3;
  white-space: nowrap;
}

.omr-zone-result-answer {
  font-size: 16px;
  font-weight: 800;
  line-height: 1.2;
  letter-spacing: 0.03em;
  font-variant-numeric: tabular-nums;
}

.omr-zone-result-meta {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 10px;
  line-height: 1.35;
  white-space: nowrap;
}

.omr-zone-result-state {
  padding: 0 4px;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.14);
  font-weight: 700;
}

.omr-zone-result-score {
  color: #94a3b8;
  font-variant-numeric: tabular-nums;
}

/* 颜色：对 / 错 / 未认到 / 需复核 / 人工改判 */
.omr-zone-result-card.is-correct {
  border-color: rgba(15, 139, 141, 0.55);
  background: rgba(240, 253, 250, 0.96);
}
.omr-zone-result-card.is-correct .omr-zone-result-answer,
.omr-zone-result-card.is-correct .omr-zone-result-state {
  color: #0f766e;
}
.omr-zone-result-card.is-correct .omr-zone-result-state {
  background: rgba(15, 139, 141, 0.14);
}

.omr-zone-result-card.is-wrong {
  border-color: rgba(220, 38, 38, 0.42);
  background: rgba(254, 242, 242, 0.96);
}
.omr-zone-result-card.is-wrong .omr-zone-result-answer,
.omr-zone-result-card.is-wrong .omr-zone-result-state {
  color: #b91c1c;
}
.omr-zone-result-card.is-wrong .omr-zone-result-state {
  background: rgba(220, 38, 38, 0.12);
}

.omr-zone-result-card.is-unrecognized {
  border-color: rgba(100, 116, 139, 0.45);
  border-style: dashed;
  background: rgba(248, 250, 252, 0.98);
}
.omr-zone-result-card.is-unrecognized .omr-zone-result-answer {
  color: #64748b;
}
.omr-zone-result-card.is-unrecognized .omr-zone-result-state {
  color: #475569;
  background: rgba(100, 116, 139, 0.14);
}

.omr-zone-result-card.is-attention {
  border-color: rgba(217, 119, 6, 0.55);
  background: rgba(255, 251, 235, 0.98);
}
.omr-zone-result-card.is-attention .omr-zone-result-answer,
.omr-zone-result-card.is-attention .omr-zone-result-state {
  color: #b45309;
}
.omr-zone-result-card.is-attention .omr-zone-result-state {
  background: rgba(245, 158, 11, 0.16);
}

.omr-zone-result-card.is-manual {
  border-color: rgba(79, 70, 229, 0.55);
  background: rgba(238, 242, 255, 0.98);
}
.omr-zone-result-card.is-manual .omr-zone-result-answer,
.omr-zone-result-card.is-manual .omr-zone-result-state {
  color: #4338ca;
}
.omr-zone-result-card.is-manual .omr-zone-result-state {
  background: rgba(79, 70, 229, 0.14);
}

.omr-zone-result-filter-empty {
  padding: 14px 8px;
  color: #94a3b8;
  font-size: 11.5px;
}

.omr-zone-fix {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 6px 9px;
  border: 1px solid rgba(var(--accent-bright-rgb), 0.2);
  border-radius: 11px;
  background:
    radial-gradient(
      circle at top left,
      rgba(var(--accent-bright-rgb), 0.08),
      transparent 48%
    ),
    #fbfefd;
}

.omr-zone-fix-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 10px;
  min-width: 0;
}

.omr-zone-fix-head strong {
  color: #0f172a;
  font-size: 12px;
  font-weight: 800;
  white-space: nowrap;
}

.omr-zone-fix-meta {
  color: #64748b;
  font-size: 11px;
  white-space: nowrap;
}

.omr-zone-fix-reason {
  flex: 1 1 160px;
  min-width: 0;
  color: #94a3b8;
  font-size: 10.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.omr-zone-fix-options {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
}

.omr-zone-fix-option {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 30px;
  height: 28px;
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: #ffffff;
  color: #334155;
  font-size: 12.5px;
  font-weight: 700;
  font-family: inherit;
  line-height: 1;
  cursor: pointer;
}

.omr-zone-fix-option:hover:not(:disabled) {
  border-color: rgba(var(--accent-bright-rgb), 0.55);
  color: var(--accent-ink);
  background: var(--accent-soft);
}

.omr-zone-fix-option.is-active {
  border-color: var(--accent-bright);
  background: var(--accent-bright);
  color: #ffffff;
}

.omr-zone-fix-option.is-clear {
  min-width: 48px;
  font-size: 11.5px;
  font-weight: 600;
}

.omr-zone-fix-option.is-confirm {
  margin-left: 4px;
  min-width: 68px;
  padding: 0 11px;
  border-color: rgba(16, 185, 129, 0.45);
  background: rgba(16, 185, 129, 0.12);
  color: #047857;
  font-size: 11.5px;
  font-weight: 700;
}

.omr-zone-fix-option.is-confirm:hover:not(:disabled) {
  border-color: #059669;
  background: #059669;
  color: #ffffff;
}

.omr-zone-fix-option.is-confirm.is-confirmed {
  border-color: rgba(148, 163, 184, 0.35);
  background: rgba(241, 245, 249, 0.85);
  color: #64748b;
}

.omr-zone-fix-option.is-invalid {
  opacity: 0.36;
  cursor: not-allowed;
}

.omr-zone-fix-option:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.omr-zone-fix-option.is-active:disabled {
  opacity: 1;
}

.omr-zone-fix-status {
  margin-left: 4px;
  color: var(--accent-ink);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.omr-zone-fix-hint {
  color: #94a3b8;
  font-size: 11px;
  line-height: 1.5;
}

.omr-zone-result-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 1;
  min-height: 64px;
  padding: 8px;
  border: 1px dashed rgba(15, 23, 42, 0.12);
  border-radius: 11px;
  color: #64748b;
  font-size: 12px;
  line-height: 1.6;
  text-align: center;
}

.omr-zone-result-error {
  color: #b91c1c;
  font-size: 11.5px;
  line-height: 1.5;
}

/* ---- 新增分区小窗 ---- */
.omr-zone-dialog-mask {
  position: fixed;
  inset: 0;
  z-index: 1600;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 18px;
  background: rgba(15, 23, 42, 0.34);
  backdrop-filter: blur(2px);
}

.omr-zone-add-block {
  width: min(480px, 96vw);
  max-height: calc(100vh - 40px);
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding: 14px 16px;
  border-radius: 16px;
  background: #ffffff;
  box-shadow: 0 24px 60px rgba(15, 23, 42, 0.28);
  color: var(--text);
  font-size: 12px;
}

.omr-zone-dialog-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.omr-zone-dialog-head strong {
  color: #0f172a;
  font-size: 14px;
  font-weight: 800;
}

.omr-zone-dialog-head span {
  color: #64748b;
  font-size: 11px;
}

.omr-zone-dialog-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px 10px;
}

.omr-zone-dialog-hint {
  color: #64748b;
  font-size: 11px;
  line-height: 1.55;
}

.omr-zone-dialog-error {
  padding: 6px 8px;
  border-radius: 8px;
  background: rgba(254, 242, 242, 0.96);
  color: #b91c1c;
  font-size: 11.5px;
  line-height: 1.5;
}

.omr-zone-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 2px;
}

@media (max-width: 1120px) {
  /* 左栏保持用户宽度（默认 260 或拖拽后的值），不再压到 232；≤860 单列兜底。 */
  .omr-zone-subtitle {
    max-width: 170px;
  }
}

@media (max-width: 860px) {
  .omr-zone {
    --omr-zone-card-height: clamp(320px, 56vh, 460px);
  }

  .omr-zone-main {
    grid-template-columns: minmax(0, 1fr);
  }

  /* 单列堆叠时左栏占满整行，拖拽无意义 → 隐藏手柄。 */
  .omr-zone-main > .omr-zone-side-handle.resize-handle {
    display: none;
  }

  .omr-zone-side {
    max-height: none;
    overflow: visible;
    order: 2;
  }

  .omr-zone-canvas-shell {
    height: auto;
    order: 1;
  }

  .omr-zone-result {
    max-height: none;
    overflow: visible;
  }
}
</style>
