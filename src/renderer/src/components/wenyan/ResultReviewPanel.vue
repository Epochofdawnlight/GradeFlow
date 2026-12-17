<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { useMessage } from 'naive-ui';
import {
  NAlert,
  NButton,
  NEmpty,
  NInput,
  NInputNumber,
  NSelect,
  NTag,
} from 'naive-ui';
import type {
  FinalResult,
  PaperRecord,
  ResultRecord,
  WenyanOmrBlock,
  WenyanOmrRawResult,
  WenyanQuestion,
  WenyanRawResult,
  WenyanQuestionResult,
  WenyanRegion,
} from '@preload/contracts';
import { useProjectsStore } from '@/stores/projects';
import ResizeHandle from '@/components/common/ResizeHandle.vue';
import OriginalCardViewer from '@/components/wenyan/OriginalCardViewer.vue';
import QuestionPipelineReview from '@/components/wenyan/QuestionPipelineReview.vue';
import ReviewQueue from '@/components/wenyan/ReviewQueue.vue';
import { readStoredWidth } from '@/utils/resizable';
import {
  buildOmrReviewItems,
  buildSubjectiveReviewItems,
  reviewCountByPaper,
  type ReviewQueueItem,
} from '@/utils/review';
import type { TaskMarkInfo } from '@/utils/taskMarks';

const props = withDefaults(
  defineProps<{
    projectId: string;
    projectName: string;
    papers: PaperRecord[];
    results: ResultRecord[];
    rawResults: WenyanRawResult[];
    omrResults?: WenyanOmrRawResult[];
    aiQuestionIds?: string[];
    expectObjective?: boolean;
    expectSubjective?: boolean;
    /** 题目区域；传全项目或当前卷均可，viewer 内按当前 paperId 过滤 kind==='question'。 */
    regions?: WenyanRegion[];
    /** 机读块；viewer 按当前页叠加并累计题号区间（机读 a–b 题）。 */
    omrBlocks?: WenyanOmrBlock[];
    /** 题目配置（供按题流水线展示纯人工标记、标准答案与评分细则）。 */
    configQuestions?: WenyanQuestion[];
    /** review=结果复核与改分；trial=抽样试阅（标题改为抽样试阅，隐藏导出/仅补判分）。 */
    mode?: 'review' | 'trial';
    /** 第十轮：逐份“本轮任务标记”（来自 utils/taskMarks.buildTaskMarkMap）。 */
    taskMarks?: Record<string, TaskMarkInfo>;
  }>(),
  {
    omrResults: () => [],
    aiQuestionIds: () => [],
    expectObjective: false,
    expectSubjective: false,
    regions: () => [],
    omrBlocks: () => [],
    configQuestions: () => [],
    mode: 'review',
    taskMarks: () => ({}),
  },
);

const emit = defineEmits<{
  (event: 'grade-only', paperIds: string[]): void;
}>();

const message = useMessage();
const projectsStore = useProjectsStore();
const panelRef = ref<HTMLElement | null>(null);
const viewerRef = ref<InstanceType<typeof OriginalCardViewer> | null>(null);
const selectedPaperId = ref('');
const selectedQid = ref('');
const draft = ref<FinalResult | null>(null);
const saving = ref(false);
const exporting = ref(false);
const showLogs = ref(false);
const lastExportPath = ref('');
const editingQid = ref<string | null>(null);

/* 右侧复核栏宽度（第八轮）：localStorage 持久化，默认 360 / 280–480。
   上限取 480：1467 桌面下原卡 ≈545 仍宽于侧栏（拖到最大也保持原卡>侧栏）；
   侧栏同时受 48% 上限约束：1052@2x 等窄容器自动收窄（默认约 331，原卡约 344），
   中等宽度（如 1200–1440）拖到 480 时也不会反过来宽于原卡。 */
const reviewSideWidth = ref(
  readStoredWidth({
    storageKey: 'neuromark.review.sideWidth',
    defaultWidth: 360,
    min: 280,
    max: 480,
  }),
);

// ---- 第七轮：主观题聚焦分区 + 需复核清单 ----
/** 当前二级分区：主观题复核（默认）/ 客观题（已复核，收起 36 道机读题）。 */
const activeSection = ref<'subjective' | 'objective'>('subjective');
/** 当前 draft 属于哪份答卷；避免切卷瞬间拿旧卷草稿去消项/判断。 */
const draftPaperId = ref('');
/** 从「需复核」清单点进来时待定位的答卷 + 题号（切卷后由 watcher 落位）。 */
const pendingJump = ref<{ paperId: string; qid: string } | null>(null);

const isTrial = computed(() => props.mode === 'trial');
const REVIEW_LAYOUT_MODE_KEY = 'neuromark.review.layoutMode';
function readLayoutMode(): 'paper' | 'question' {
  try {
    return window.localStorage.getItem(REVIEW_LAYOUT_MODE_KEY) === 'question'
      ? 'question'
      : 'paper';
  } catch {
    return 'paper';
  }
}
const reviewLayoutMode = ref<'paper' | 'question'>(
  props.mode === 'trial' ? 'paper' : readLayoutMode(),
);
watch(reviewLayoutMode, (mode) => {
  if (isTrial.value) return;
  try {
    window.localStorage.setItem(REVIEW_LAYOUT_MODE_KEY, mode);
  } catch {
    // ignore
  }
});
const pageTitle = computed(() =>
  isTrial.value ? '抽样试阅' : '结果复核与改分',
);

const correctionStatusOptions = [
  { label: '正确', value: 'correct' },
  { label: '错误', value: 'wrong' },
  { label: '人工认定', value: 'manual' },
];

interface ReviewEntry {
  paper: PaperRecord;
  result: ResultRecord | null;
  raw: WenyanRawResult | null;
}

type ReviewScore = FinalResult['questionScores'][number];

const rawByPaper = computed(
  () => new Map(props.rawResults.map((item) => [item.paperId, item])),
);
const resultByPaper = computed(
  () => new Map(props.results.map((item) => [item.paperId, item])),
);
const omrByPaper = computed(
  () => new Map((props.omrResults ?? []).map((item) => [item.paperId, item])),
);

const entries = computed<ReviewEntry[]>(() => {
  const seen = new Set<string>();
  const list: ReviewEntry[] = [];
  for (const paper of props.papers) {
    seen.add(paper.id);
    list.push({
      paper,
      result: resultByPaper.value.get(paper.id) ?? null,
      raw: rawByPaper.value.get(paper.id) ?? null,
    });
  }
  for (const result of props.results) {
    if (seen.has(result.paperId)) {
      continue;
    }
    list.push({
      paper: {
        id: result.paperId,
        projectId: props.projectId,
        paperCode: result.paperId,
        pageCount: 1,
        originalPages: [],
        scanStatus: 'pending',
        gradingStatus: 'pending',
      } as PaperRecord,
      result,
      raw: rawByPaper.value.get(result.paperId) ?? null,
    });
  }
  return list;
});

const selectedEntry = computed(
  () => entries.value.find((entry) => entry.paper.id === selectedPaperId.value) ?? null,
);
const selectedResult = computed(() => selectedEntry.value?.result ?? null);
/**
 * 第十四轮：保存复核即整卷已复核。`saveFinalResult` 默认把 reviewedAt 写入结果；
 * 之前界面只认逐题 edited/teacherNote，导致“不改分直接保存”后黄色高亮与复核清单
 * 仍残留。这里把整卷 reviewedAt 纳入已复核判定（重新批阅会清空 reviewedAt）。
 */
const paperReviewed = computed(() => Boolean(selectedResult.value?.reviewedAt));
const selectedRaw = computed(() => selectedEntry.value?.raw ?? null);
const selectedPaper = computed(() => selectedEntry.value?.paper ?? null);
const selectedOmrRaw = computed<WenyanOmrRawResult | null>(() => {
  const entry = selectedEntry.value;
  if (!entry) {
    return null;
  }
  const finalScores =
    entry.result?.finalResult?.questionScores ??
    entry.result?.modelResult?.questionScores ??
    [];
  const hasOmrRow = finalScores.some((item) =>
    String(item.questionTitle ?? '').startsWith('机读第 '),
  );
  if (!hasOmrRow) {
    return null;
  }
  return omrByPaper.value.get(entry.paper.id) ?? null;
});

const rawQuestionMap = computed(() => {
  const map = new Map<string, WenyanQuestionResult>();
  for (const item of selectedRaw.value?.result.results ?? []) {
    map.set(String(item.qid), item);
  }
  // OMR questions have no subjective raw entry; use the OMR raw result as the
  // fallback so original answers / issues still show in the review panel.
  for (const item of selectedOmrRaw.value?.result.results ?? []) {
    if (!map.has(String(item.qid))) {
      map.set(String(item.qid), item);
    }
  }
  return map;
});

// ---- 第七轮：主观题分区（默认只看主观题；机读题收进「客观题（已复核）」） ----
// 机读题判断以题目标题 `机读第 N 题` 为准（与 statusOf / 原卷叠加一致）；
// 注意真实卷的第 39 题是主观题，qid 恰为纯数字 `39`，不能按 qid 是否纯数字判断。
const subjectiveRows = computed<ReviewScore[]>(() =>
  (draft.value?.questionScores ?? []).filter(
    (item) => !isOmrScoreTitle(item.questionTitle),
  ),
);
const omrRows = computed<ReviewScore[]>(() =>
  (draft.value?.questionScores ?? []).filter((item) =>
    isOmrScoreTitle(item.questionTitle),
  ),
);
const hasSubjectiveRows = computed(() => subjectiveRows.value.length > 0);
const hasOmrRows = computed(() => omrRows.value.length > 0);
const sectionRows = computed<ReviewScore[]>(() =>
  activeSection.value === 'objective' ? omrRows.value : subjectiveRows.value,
);

/**
 * 需复核清单：只统计主观题（机读 flags 由「选择题批阅」处理，不混入本清单）。
 * 老师在当前草稿里改过（edited / teacherNote）的题视为已复核，点击后即时消项；
 * 保存后 props.results 刷新（finalResult 行 edited / teacherNote）会再次确认消项。
 */
const subjectiveReviewItemsRaw = computed<ReviewQueueItem[]>(() =>
  buildSubjectiveReviewItems(props.papers, props.rawResults, props.results),
);
const localReviewedKeys = computed<Set<string>>(() => {
  const keys = new Set<string>();
  if (!draft.value || draftPaperId.value !== selectedPaperId.value) {
    return keys;
  }
  if (paperReviewed.value) {
    // 整卷已复核：本卷全部题（含未改分的题）都从清单/高亮中消项。
    for (const row of draft.value.questionScores ?? []) {
      keys.add(qidKeyOf(row.questionId));
    }
    return keys;
  }
  for (const row of draft.value.questionScores ?? []) {
    if (row.edited === true || cleanText(row.teacherNote)) {
      keys.add(qidKeyOf(row.questionId));
    }
  }
  return keys;
});
const reviewItems = computed<ReviewQueueItem[]>(() => {
  const list = subjectiveReviewItemsRaw.value;
  const local = localReviewedKeys.value;
  if (!local.size) {
    return list;
  }
  const paperId = draftPaperId.value;
  return list.filter(
    (item) =>
      !(item.paperId === paperId && local.has(qidKeyOf(item.qid))),
  );
});
const reviewCounts = computed(() => reviewCountByPaper(reviewItems.value));
const currentPaperReviewCount = computed(
  () => reviewCounts.value.get(selectedPaperId.value) ?? 0,
);
const showReviewQueue = computed(
  () =>
    entries.value.length > 0 &&
    (reviewItems.value.length > 0 ||
      props.results.length > 0 ||
      props.rawResults.length > 0),
);

/** 机读待复核（仅用于客观题分区的小提示，不计入主观题清单/人数）。 */
const omrReviewItems = computed<ReviewQueueItem[]>(() => {
  const omrResults = props.omrResults ?? [];
  if (!omrResults.length) {
    return [];
  }
  const local = localReviewedKeys.value;
  const paperId = draftPaperId.value;
  return buildOmrReviewItems(props.papers, omrResults, props.results).filter((item) => {
    if (local.size && item.paperId === paperId && local.has(qidKeyOf(item.qid))) {
      return false;
    }
    const finalScores =
      resultByPaper.value.get(item.paperId)?.finalResult?.questionScores ?? [];
    const finalRow = finalScores.find(
      (row) =>
        qidKeyOf(row.questionId) === qidKeyOf(item.qid) ||
        cleanText(row.questionTitle) === `机读第 ${item.qid} 题`,
    );
    if (
      finalRow &&
      (finalRow.edited === true || cleanText(finalRow.teacherNote))
    ) {
      return false;
    }
    return true;
  });
});
const omrPendingCount = computed(() => omrReviewItems.value.length);

/** 原卷叠加用的精简得分（随草稿实时更新；status 优先取老师改判结果）。 */
const viewerScores = computed(() =>
  (draft.value?.questionScores ?? []).map((item) => {
    const raw = rawFor(String(item.questionId));
    // 整卷已保存复核，或该题已人工校正（改分/改作答/写备注）→ 原卷叠加不再标“需复核”。
    const reviewed = Boolean(
      paperReviewed.value || item.edited === true || cleanText(item.teacherNote),
    );
    return {
      questionId: String(item.questionId),
      questionTitle: item.questionTitle,
      score: Number(item.score) || 0,
      maxScore: Number(item.maxScore) || 0,
      status: item.status || raw?.status || '',
      needsAttention: Boolean(
        (raw?.needsAttention || raw?.gradeMissing || raw?.uncertain) &&
          !reviewed,
      ),
      edited: reviewed,
    };
  }),
);

const rawError = computed(() => {
  if (selectedResult.value?.finalResult || selectedResult.value?.modelResult) {
    return '';
  }
  return (
    selectedRaw.value?.errorMessage ||
    selectedRaw.value?.result.error?.message ||
    selectedResult.value?.errorMessage ||
    ''
  );
});

const exportableCount = computed(
  () => props.results.filter((item) => Boolean(item.finalResult)).length,
);

const doneCount = computed(
  () => props.results.filter((item) => Boolean(item.finalResult)).length,
);
const failedCount = computed(
  () => entries.value.filter((entry) => entry.raw?.status === 'failed').length,
);

/* ---- 第十轮：本轮任务标记（暂停/继续/失败重试/已完成） ---- */
const taskMarks = computed<Record<string, TaskMarkInfo>>(
  () => props.taskMarks ?? {},
);
const hasTaskMarks = computed(() => Object.keys(taskMarks.value).length > 0);
const selectedTaskMark = computed<TaskMarkInfo | null>(() =>
  selectedPaperId.value
    ? (taskMarks.value[selectedPaperId.value] ?? null)
    : null,
);
const taskMarkCounts = computed(() => {
  const counts = {
    completed: 0,
    failed: 0,
    paused: 0,
    running: 0,
    pending: 0,
  };
  for (const info of Object.values(taskMarks.value)) {
    if (info.mark in counts) {
      counts[info.mark] += 1;
    }
  }
  return counts;
});

function isOmrScoreTitle(title: unknown): boolean {
  return String(title ?? '').startsWith('机读第 ');
}

const partialCount = computed(
  () =>
    entries.value.filter((entry) => statusOf(entry).label.startsWith('半阅'))
      .length,
);

const gradeOnlyCandidates = computed<string[]>(() => {
  const ids = (props.aiQuestionIds ?? []).map((id) => String(id));
  if (!ids.length) {
    return [];
  }
  const result: string[] = [];
  for (const entry of entries.value) {
    const items = entry.raw?.result.items;
    if (!Array.isArray(items) || !items.length) {
      continue;
    }
    const finalIds = new Set(
      (entry.result?.finalResult?.questionScores ?? []).map((item) =>
        String(item.questionId),
      ),
    );
    if (ids.some((id) => !finalIds.has(id))) {
      result.push(entry.paper.id);
    }
  }
  return result;
});

const draftTotalText = computed(() =>
  (draft.value?.questionScores ?? [])
    .reduce((sum, item) => sum + (Number(item.score) || 0), 0)
    .toFixed(2),
);

// ---- 答卷选择：下拉 + 上一份/下一份 + 当前份（替代 40 个 chips，避免撑宽 tab） ----

const currentPaperIndex = computed(() =>
  entries.value.findIndex((entry) => entry.paper.id === selectedPaperId.value),
);
const currentPaperPosition = computed(() =>
  currentPaperIndex.value >= 0 ? currentPaperIndex.value + 1 : 0,
);
const canPrevPaper = computed(() => currentPaperIndex.value > 0);
const canNextPaper = computed(
  () =>
    currentPaperIndex.value >= 0 &&
    currentPaperIndex.value < entries.value.length - 1,
);

/** 下拉选项：`第 N/总数 份 · paperCode · 已批阅 X 分 · 错 Y 题 · 需复核 Z 题`。 */
function paperOptionLabel(entry: ReviewEntry, index: number): string {
  const code = String(entry.paper.paperCode || entry.paper.id || '').trim();
  const status = statusOf(entry).label;
  const total = entryTotal(entry);
  const wrong = wrongCountOf(entry);
  const pendingReview = reviewCounts.value.get(entry.paper.id) ?? 0;
  const parts = [`第 ${index + 1}/${entries.value.length} 份`];
  if (code) {
    parts.push(code);
  }
  parts.push(total === '—' ? status : `${status} ${total}`);
  if (wrong !== null) {
    parts.push(`错 ${wrong} 题`);
  }
  if (pendingReview > 0) {
    parts.push(`需复核 ${pendingReview} 题`);
  }
  const mark = taskMarks.value[entry.paper.id];
  if (mark) {
    parts.push(mark.label);
  }
  return parts.join(' · ');
}

/**
 * 切卷后把复核面板滚回顶栏下方（标题/答卷下拉/原卡从顶部开始看）。
 * 只滚最近的滚动容器（应用内为 .shell-content），不依赖 window 滚动。
 */
function scrollPanelIntoViewTop(): void {
  void nextTick(() => {
    const root = panelRef.value;
    if (!root) {
      return;
    }
    const isScrollable = (el: HTMLElement): boolean => {
      const style = getComputedStyle(el);
      return (
        /(auto|scroll|overlay)/.test(style.overflowY) &&
        el.scrollHeight > el.clientHeight + 4
      );
    };
    let scroller: HTMLElement | null = root.parentElement;
    while (scroller && scroller !== document.body && !isScrollable(scroller)) {
      scroller = scroller.parentElement;
    }
    if (!scroller || scroller === document.body) {
      root.scrollIntoView({ block: 'start' });
      return;
    }
    const safeRaw = getComputedStyle(document.documentElement)
      .getPropertyValue('--top-bar-safe-space')
      .trim();
    const safe = Number.parseFloat(safeRaw) || 142;
    const top = root.getBoundingClientRect().top + scroller.scrollTop;
    scroller.scrollTo({
      top: Math.max(0, Math.round(top - safe + 6)),
      behavior: 'auto',
    });
  });
}

function handlePaperSelect(event: Event): void {
  const target = event.target as HTMLSelectElement | null;
  const nextId = String(target?.value ?? '').trim();
  if (!nextId || nextId === selectedPaperId.value) {
    return;
  }
  selectPaper(nextId);
  scrollPanelIntoViewTop();
}

function selectAdjacentPaper(step: number): void {
  const list = entries.value;
  const index = currentPaperIndex.value;
  if (index < 0) {
    return;
  }
  const next = list[index + step];
  if (!next) {
    return;
  }
  selectPaper(next.paper.id);
  scrollPanelIntoViewTop();
}

function cloneFinal(result: FinalResult): FinalResult {
  return JSON.parse(JSON.stringify(result)) as FinalResult;
}

function syncDraft(): void {
  const entry = selectedEntry.value;
  draftPaperId.value = entry ? entry.paper.id : '';
  const source = entry?.result?.finalResult ?? entry?.result?.modelResult ?? null;
  draft.value = source ? cloneFinal(source) : null;
}

// ---- 原卷 ↔ 题卡 选中联动 ----

function cleanText(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function normalizeQid(value: unknown): string {
  return String(value ?? '')
    .trim()
    .replace(/\s+/g, '')
    .replace(/[０-９]/g, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
    )
    .replace(/^第/, '')
    .replace(/题$/, '');
}

function regionMatchesQid(region: WenyanRegion, qid: string): boolean {
  const left = String(region.qid ?? '').trim();
  const right = String(qid ?? '').trim();
  if (!left || !right) {
    return false;
  }
  return left === right || normalizeQid(left) === normalizeQid(right);
}

/** 宽松题号 key：全角/半角括号、空白归一，用于 raw 题号 ↔ 草稿行题号匹配。 */
function qidKeyOf(value: unknown): string {
  return normalizeQid(value)
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .toLowerCase();
}

function sameQid(left: unknown, right: unknown): boolean {
  const a = String(left ?? '').trim();
  const b = String(right ?? '').trim();
  if (!a || !b) {
    return false;
  }
  return a === b || qidKeyOf(a) === qidKeyOf(b);
}

const paperQuestionRegions = computed<WenyanRegion[]>(() =>
  (props.regions ?? []).filter(
    (region) =>
      Boolean(region) &&
      region.kind === 'question' &&
      String(region.paperId ?? '') === selectedPaperId.value &&
      String(region.qid ?? '').trim() !== '',
  ),
);

function hasRegionForQuestion(questionId: string): boolean {
  return paperQuestionRegions.value.some((region) =>
    regionMatchesQid(region, String(questionId)),
  );
}

/**
 * 分区保持/兜底：切卷时保留当前分区（若新卷仍有该分区题目），
 * 否则回退：优先主观题分区，没有主观题再落到客观题分区（纯机读卷）。
 */
function ensureSection(): void {
  const hasSub = hasSubjectiveRows.value;
  const hasObj = hasOmrRows.value;
  if (activeSection.value === 'subjective' && hasSub) {
    return;
  }
  if (activeSection.value === 'objective' && hasObj) {
    return;
  }
  activeSection.value = hasSub ? 'subjective' : hasObj ? 'objective' : 'subjective';
}

/** 当前分区里默认选中的题：主观题优先第一道有区域的题；客观题（无区域）选第一道机读题。 */
function defaultSelectionInSection(): string {
  const rows = sectionRows.value;
  if (!rows.length) {
    return '';
  }
  if (activeSection.value === 'subjective') {
    const firstWithRegion = rows.find((item) =>
      hasRegionForQuestion(String(item.questionId)),
    );
    return firstWithRegion ? String(firstWithRegion.questionId) : '';
  }
  return String(rows[0]?.questionId ?? '');
}

/**
 * 选中项保持/兜底：切卷或首次加载时在当前分区内优先选第一道有区域的题
 * （机读题没有区域，客观题分区选第一道机读题）；已选中且在当前分区时保持不动。
 */
function ensureSelection(): void {
  ensureSection();
  const rows = sectionRows.value;
  if (!rows.length) {
    selectedQid.value = '';
    return;
  }
  if (
    selectedQid.value &&
    rows.some((item) => sameQid(item.questionId, selectedQid.value))
  ) {
    return;
  }
  selectedQid.value = defaultSelectionInSection();
}

function scrollQuestionIntoView(
  qid: string,
  block: ScrollLogicalPosition = 'nearest',
): void {
  const root = panelRef.value;
  if (!root || !qid) {
    return;
  }
  const cards = Array.from(
    root.querySelectorAll<HTMLElement>('.question-review[data-qid]'),
  );
  const card = cards.find((item) => item.dataset.qid === qid);
  if (card) {
    card.scrollIntoView({ block });
  }
}

/**
 * 切换二级分区（主观题复核 / 客观题（已复核））。
 * 切到某分区时若当前选中题不在该分区，自动选中该分区首题并滚动到题卡。
 */
function activateSection(section: 'subjective' | 'objective'): void {
  if (section === 'objective' && !hasOmrRows.value) {
    return;
  }
  if (section === 'subjective' && !hasSubjectiveRows.value) {
    return;
  }
  if (activeSection.value === section) {
    return;
  }
  activeSection.value = section;
  const rows = sectionRows.value;
  if (rows.some((item) => sameQid(item.questionId, selectedQid.value))) {
    return;
  }
  if (section === 'subjective') {
    const firstWithRegion = rows.find((item) =>
      hasRegionForQuestion(String(item.questionId)),
    );
    selectedQid.value = firstWithRegion
      ? String(firstWithRegion.questionId)
      : String(rows[0]?.questionId ?? '');
  } else {
    selectedQid.value = String(rows[0]?.questionId ?? '');
  }
  const targetQid = selectedQid.value;
  if (targetQid) {
    void nextTick(() => {
      scrollQuestionIntoView(targetQid);
    });
  }
}

/**
 * 落位「需复核」清单点击的待跳转题号：切卷 watcher 完成 syncDraft / ensureSelection
 * 之后调用；确保目标题所在分区被激活、题卡被选中并滚动到可见位置。
 */
function applyPendingJump(): void {
  const jump = pendingJump.value;
  if (!jump || jump.paperId !== selectedPaperId.value) {
    return;
  }
  if (draftPaperId.value !== selectedPaperId.value) {
    return;
  }
  const rows = draft.value?.questionScores ?? [];
  const target = rows.find((item) => sameQid(item.questionId, jump.qid));
  if (!target) {
    // 题号不在当前卷结果里（如缺判分题）：清掉待跳转，保留分区兜底选中。
    pendingJump.value = null;
    ensureSelection();
    return;
  }
  const targetQid = String(target.questionId);
  activeSection.value = isOmrScoreTitle(target.questionTitle)
    ? 'objective'
    : 'subjective';
  selectedQid.value = targetQid;
  pendingJump.value = null;
  void nextTick(() => {
    scrollQuestionIntoView(targetQid, 'start');
  });
}

/**
 * 点击「需复核」清单项：切到该答卷 → 切到主观题分区 → 选中题号 → 滚动题卡。
 * 与当前答卷相同时直接落位；不同答卷时由 selectedPaperId watcher 在
 * syncDraft / ensureSelection 之后调用 applyPendingJump。
 */
function handleReviewSelect(item: ReviewQueueItem): void {
  const paperId = String(item.paperId ?? '').trim();
  const qid = String(item.qid ?? '').trim();
  if (!paperId || !qid) {
    return;
  }
  if (!entries.value.some((entry) => entry.paper.id === paperId)) {
    return;
  }
  pendingJump.value = { paperId, qid };
  if (selectedPaperId.value !== paperId) {
    selectedQid.value = '';
    selectedPaperId.value = paperId;
    return;
  }
  applyPendingJump();
}

/** 点击原卷题目框：选中右侧题卡并滚动到可见位置（不抢输入焦点）。 */
function handleViewerSelect(qid: string): void {
  const next = String(qid ?? '').trim();
  if (!next) {
    return;
  }
  // 原卷题目区域都是主观题：若当前停在客观题分区，自动切回能定位题卡的分区。
  const rows = draft.value?.questionScores ?? [];
  const target = rows.find((item) => sameQid(item.questionId, next));
  const targetQid = target ? String(target.questionId) : next;
  if (target) {
    activeSection.value = isOmrScoreTitle(target.questionTitle)
      ? 'objective'
      : 'subjective';
  }
  selectedQid.value = targetQid;
  void nextTick(() => {
    scrollQuestionIntoView(targetQid);
  });
}

const CARD_INTERACTIVE_SELECTOR =
  'input, textarea, select, button, a, label, [contenteditable="true"], .n-input, .n-input-number, .n-select, .n-base-selection, .n-button, .n-checkbox, .n-switch';

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  return Boolean(target.closest(CARD_INTERACTIVE_SELECTOR));
}

/**
 * 点击题卡（非输入/按钮区域）选中该题：原卷自动切页并高亮。
 * 输入框、按钮、下拉等交互控件不触发选中，避免打断改分/旁批编辑。
 */
function handleQuestionCardClick(item: ReviewScore, event: MouseEvent): void {
  if (isInteractiveTarget(event.target)) {
    return;
  }
  const qid = String(item.questionId ?? '').trim();
  if (!qid) {
    return;
  }
  selectedQid.value = qid;
  // 即使用户手动翻过页，再点同一题卡也回到该题所在页。
  viewerRef.value?.revealQid?.(qid);
}

function selectPaper(paperId: string): void {
  const next = String(paperId ?? '').trim();
  if (!next || selectedPaperId.value === next) {
    return;
  }
  // 切卷：清空选中；随后的 watcher 会 syncDraft 并 ensureSelection（重选第一道有区域的题）。
  selectedQid.value = '';
  selectedPaperId.value = next;
}

// ---- 第九轮：记住每份「项目 + 模式」上次查看的答卷 ----
/**
 * 键：`gradeflow.review.selectedPaper.<projectId>.<mode>`。
 * 抽样试阅与结果复核各记各的；切到模型中心/设置再回来、或试阅样本刷新后，
 * 仍回到上次查看的那份答卷（若它仍在当前列表里），否则回退默认选择。
 */
const REVIEW_SELECTED_PAPER_KEY_PREFIX = 'gradeflow.review.selectedPaper';

function reviewStorageKey(): string {
  const projectId = String(props.projectId ?? '').trim();
  if (!projectId) {
    return '';
  }
  return `${REVIEW_SELECTED_PAPER_KEY_PREFIX}.${projectId}.${props.mode}`;
}

function readStoredSelectedPaperId(): string {
  const key = reviewStorageKey();
  if (!key) {
    return '';
  }
  try {
    return String(window.localStorage.getItem(key) ?? '').trim();
  } catch {
    return '';
  }
}

function writeStoredSelectedPaperId(paperId: string): void {
  const key = reviewStorageKey();
  if (!key || !paperId) {
    return;
  }
  try {
    window.localStorage.setItem(key, paperId);
  } catch {
    // localStorage 不可用时仅当前会话不记忆。
  }
}

let lastSyncedPaperId = '';

watch(
  () => selectedPaperId.value + '|' + (selectedResult.value?.updatedAt ?? ''),
  () => {
    editingQid.value = null;
    if (lastSyncedPaperId !== selectedPaperId.value) {
      lastSyncedPaperId = selectedPaperId.value;
      selectedQid.value = '';
    }
    syncDraft();
    ensureSelection();
    applyPendingJump();
  },
  { immediate: true },
);

/**
 * 选中答卷恢复 / 兜底（entries 变化或项目 / 模式键变化时触发）：
 * 1. 先恢复「当前项目 + 模式」上次选中的答卷（仍在当前列表时）；
 * 2. 存储缺失 / 失效（如抽样试阅换了样本）时，当前选中仍有效则保留；
 * 3. 否则回退默认：优先第一份已批阅，其次第一份。
 * 不改变已有的需复核跳转、上一份/下一份、原卷自动翻页等交互。
 */
watch(
  [entries, () => reviewStorageKey()],
  ([list]) => {
    if (!list.length) {
      selectedPaperId.value = '';
      syncDraft();
      return;
    }
    const hasPaper = (id: string): boolean =>
      Boolean(id) && list.some((entry) => entry.paper.id === id);
    const storedId = readStoredSelectedPaperId();
    if (hasPaper(storedId)) {
      if (storedId !== selectedPaperId.value) {
        selectedPaperId.value = storedId;
      }
      return;
    }
    if (hasPaper(selectedPaperId.value)) {
      return;
    }
    const preferred =
      list.find((entry) => Boolean(entry.result?.finalResult)) ?? list[0] ?? null;
    selectedPaperId.value = preferred?.paper.id ?? '';
    syncDraft();
  },
  { immediate: true },
);

// 选中变化即写回 localStorage；仅写入当前列表中确实存在的答卷，
// 避免列表切换 / 清空的瞬间把无效值覆盖进去。
watch(
  selectedPaperId,
  (paperId) => {
    if (!paperId || !entries.value.some((entry) => entry.paper.id === paperId)) {
      return;
    }
    writeStoredSelectedPaperId(paperId);
  },
  { immediate: true },
);

// 区域异步到达（或刷新）后补选第一道有区域的题；已选中时保持不动。
watch(
  () => props.regions,
  () => {
    ensureSelection();
  },
);

function statusOf(entry: ReviewEntry): {
  label: string;
  type: 'success' | 'warning' | 'error' | 'default';
} {
  if (entry.result?.finalResult) {
    const scores = entry.result.finalResult.questionScores ?? [];
    const hasObjective = scores.some((item) => isOmrScoreTitle(item.questionTitle));
    const hasSubjective = scores.some((item) => !isOmrScoreTitle(item.questionTitle));
    if (props.expectObjective && !hasObjective) {
      return { label: '半阅·仅主观', type: 'warning' };
    }
    if (props.expectSubjective && !hasSubjective) {
      return { label: '半阅·仅机读', type: 'warning' };
    }
    return { label: '已批阅', type: 'success' };
  }
  if (entry.raw?.status === 'failed' || entry.result?.status === 'failed') {
    return { label: '失败', type: 'error' };
  }
  if (entry.result?.status === 'processing') {
    return { label: '批阅中', type: 'warning' };
  }
  return { label: '未批阅', type: 'default' };
}

function wrongCountOf(entry: ReviewEntry): number | null {
  const scores =
    entry.result?.finalResult?.questionScores ??
    entry.result?.modelResult?.questionScores ??
    null;
  if (!scores || !scores.length) {
    return null;
  }
  return scores.filter(
    (item) => Number(item.score) < Number(item.maxScore) - 1e-9,
  ).length;
}

function entryTotal(entry: ReviewEntry): string {
  const value = entry.result?.finalResult?.manualTotalScore ?? entry.result?.finalResult?.totalScore;
  if (value !== null && value !== undefined) {
    return `${Number(value)} 分`;
  }
  if (entry.result?.modelResult?.totalScore !== undefined) {
    return `${Number(entry.result.modelResult.totalScore)} 分`;
  }
  if (entry.raw?.result.total !== undefined) {
    return `${Number(entry.raw.result.total)} 分`;
  }
  return '—';
}

function rawFor(questionId: string): WenyanQuestionResult | undefined {
  const key = String(questionId ?? '');
  const direct = rawQuestionMap.value.get(key);
  if (direct) {
    return direct;
  }
  // raw 与最终结果的题号括号全角/半角可能不一致：宽松兜底匹配。
  const target = qidKeyOf(key);
  if (!target) {
    return undefined;
  }
  for (const [rawKey, raw] of rawQuestionMap.value) {
    if (qidKeyOf(rawKey) === target) {
      return raw;
    }
  }
  return undefined;
}

function rawAnswerOf(questionId: string): string {
  return String(rawFor(questionId)?.studentAnswer ?? '').trim();
}

function rawStatusOf(questionId: string): string {
  const status = String(rawFor(questionId)?.status ?? '');
  return status === 'correct' || status === 'manual' ? status : 'wrong';
}

function displayAnswer(item: ReviewScore): string {
  return item.studentAnswer !== undefined
    ? item.studentAnswer
    : rawAnswerOf(item.questionId);
}

function toggleCorrection(item: ReviewScore): void {
  if (editingQid.value === item.questionId) {
    editingQid.value = null;
    return;
  }
  if (item.studentAnswer === undefined) {
    item.studentAnswer = rawAnswerOf(item.questionId);
  }
  if (
    item.status !== 'correct' &&
    item.status !== 'wrong' &&
    item.status !== 'manual'
  ) {
    item.status = rawStatusOf(item.questionId);
  }
  if (item.teacherNote === undefined) {
    item.teacherNote = '';
  }
  editingQid.value = item.questionId;
}

function updateAnswer(item: ReviewScore, value: string): void {
  item.studentAnswer = value;
  item.edited = true;
}

function updateStatus(item: ReviewScore, value: string | null): void {
  item.status =
    value === 'correct' || value === 'manual' || value === 'wrong'
      ? value
      : 'wrong';
  item.edited = true;
}

function updateNote(item: ReviewScore, value: string): void {
  item.teacherNote = value;
  item.edited = true;
}

/**
 * 改分也视为人工校正（edited=true）：需复核清单 / 题卡标签 / 原卷叠加即时消项。
 * 未真正改变分值时不置 edited，避免仅聚焦失焦就误消项。
 */
function updateScore(item: ReviewScore, value: number | null): void {
  const next = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  if (next === Number(item.score)) {
    return;
  }
  item.score = next;
  item.edited = true;
}

function restoreOriginal(item: ReviewScore): void {
  item.studentAnswer = rawAnswerOf(item.questionId);
  item.status = rawStatusOf(item.questionId);
  item.teacherNote = '';
  item.edited = false;
}

function breakdownOf(questionId: string) {
  const raw = rawFor(questionId);
  if (raw?.breakdown && raw.breakdown.length) {
    return raw.breakdown;
  }
  return null;
}

interface ReviewFlagState {
  flagged: boolean;
  reason: string;
  cause: string;
}

/** 展示文案清理：raw 备注里的“请留意核对”统一为“请复核核对”，与“需复核”口径一致。 */
function cleanReviewText(value: unknown): string {
  return cleanText(value).replace(/请留意核对/g, '请复核核对');
}

/** 与 review.ts 的 firstReason 口径一致：优先 infoNotes，其次 scoreIssues，再兜底 reason。 */
function reviewReasonFor(raw: WenyanQuestionResult): string {
  const notes = Array.isArray(raw.infoNotes) ? raw.infoNotes : [];
  const issues = Array.isArray(raw.scoreIssues) ? raw.scoreIssues : [];
  const first = [...notes, ...issues]
    .map((entry) => cleanReviewText(entry))
    .find((text) => Boolean(text));
  return first || cleanReviewText(raw.reason) || '需要人工核对';
}

/** 题卡问题/备注 chips：raw 的 infoNotes + scoreIssues + 最终行 issues，去重并清理展示文案。 */
function issueChipsOf(item: ReviewScore): string[] {
  const raw = rawFor(item.questionId);
  return Array.from(
    new Set(
      [
        ...(raw?.infoNotes ?? []),
        ...(raw?.scoreIssues ?? []),
        ...(item.issues ?? []),
      ]
        .map((entry) => cleanReviewText(entry))
        .filter((text) => Boolean(text)),
    ),
  );
}

/** 某一题当前的需复核状态（raw 有 flags 且当前草稿尚未人工校正）。 */
function reviewStateForRow(
  questionId: string,
  edited: boolean,
  teacherNote: string | null | undefined,
): ReviewFlagState {
  const none: ReviewFlagState = { flagged: false, reason: '', cause: '' };
  // 第十四轮：整卷已「保存复核」→ 未改分的题也视为已复核，不再显示黄色“需复核”。
  if (paperReviewed.value) {
    return none;
  }
  const raw = rawFor(questionId);
  if (!raw) {
    return none;
  }
  const rawFlagged = Boolean(
    raw.needsAttention || raw.gradeMissing || raw.uncertain,
  );
  if (!rawFlagged) {
    return none;
  }
  // 当前草稿已人工校正（改分 / 改作答 / 改判定 / 写备注）→ 视为已复核，即时消项。
  if (edited === true || cleanText(teacherNote)) {
    return none;
  }
  return {
    flagged: true,
    reason: reviewReasonFor(raw),
    cause: raw.gradeMissing ? '缺判分' : raw.uncertain ? '不确定' : '',
  };
}

function reviewFlagOf(item: ReviewScore): ReviewFlagState {
  return reviewStateForRow(
    String(item.questionId ?? ''),
    item.edited === true,
    item.teacherNote,
  );
}

/**
 * 逐题状态标签：需复核（原“需留意”改名；缺判分 / 不确定同属需复核，具体原因见题卡提示）。
 * 当前草稿已人工校正或写备注后即返回空，标签随清单即时消失。
 */
function attentionLabel(questionId: string): string {
  const row = (draft.value?.questionScores ?? []).find((item) =>
    sameQid(item.questionId, questionId),
  );
  if (!row) {
    return '';
  }
  return reviewFlagOf(row).flagged ? '需复核' : '';
}

function normalizeDraft(): FinalResult | null {
  if (!draft.value) {
    return null;
  }
  const next = cloneFinal(draft.value);
  let total = 0;
  next.questionScores = next.questionScores.map((item) => {
    const maxScore = Number(item.maxScore) || 0;
    const rawScore = Number(item.score);
    const score = Number.isFinite(rawScore)
      ? Math.min(maxScore, Math.max(0, Math.round(rawScore * 100) / 100))
      : 0;
    total += score;
    return { ...item, score };
  });
  total = Math.round(total * 100) / 100;
  next.totalScore = total;
  next.manualTotalScore = total;
  return next;
}

async function saveReview(): Promise<void> {
  if (!selectedPaperId.value || !selectedResult.value) {
    return;
  }
  const finalResult = normalizeDraft();
  if (!finalResult) {
    message.warning('当前答卷没有可复核的评分结果。');
    return;
  }
  saving.value = true;
  try {
    await projectsStore.saveFinalResult(
      props.projectId,
      selectedPaperId.value,
      finalResult,
    );
    message.success(
      '复核结果已保存，本卷视为已复核；分数、学生作答与改分备注会进入导出。',
    );
  } catch (error) {
    message.error(error instanceof Error ? error.message : '保存复核结果失败。');
  } finally {
    saving.value = false;
  }
}

async function exportExcel(): Promise<void> {
  if (!exportableCount.value) {
    message.warning('还没有已完成的批阅结果可以导出。');
    return;
  }
  exporting.value = true;
  try {
    const targetPath = await window.neuromark.app.selectExcelSavePath(
      `${props.projectName || '考试成绩'}-批阅结果.xlsx`,
    );
    if (!targetPath) {
      return;
    }
    const outputPath = await projectsStore.exportResultsExcel(props.projectId, {
      targetPath,
    });
    lastExportPath.value = outputPath;
    message.success(`Excel 已导出：${outputPath}`);
  } catch (error) {
    message.error(error instanceof Error ? error.message : '导出 Excel 失败。');
  } finally {
    exporting.value = false;
  }
}

async function openExportedFile(): Promise<void> {
  if (!lastExportPath.value) {
    return;
  }
  try {
    await window.neuromark.app.openPath(lastExportPath.value);
  } catch (error) {
    message.error(error instanceof Error ? error.message : '无法打开导出文件。');
  }
}
</script>

<template>
  <div
    ref="panelRef"
    class="review-panel"
    :class="{ 'is-trial': isTrial }"
    :data-mode="isTrial ? 'trial' : 'review'"
    :data-paper-id="selectedPaperId"
  >
    <div class="review-toolbar">
      <div class="review-toolbar-top">
        <div class="review-heading">
          <div class="review-title">{{ pageTitle }}</div>
          <div class="review-subtitle">
            已完成 {{ doneCount }} 份<template v-if="partialCount">（其中半阅 {{ partialCount }} 份）</template>，失败 {{ failedCount }} 份
          </div>
          <div
            v-if="hasTaskMarks"
            class="review-task-marks"
            aria-label="本轮任务标记"
          >
            <span class="task-mark" data-mark="completed">
              本轮已完成 {{ taskMarkCounts.completed }} 份
            </span>
            <span
              v-if="taskMarkCounts.paused"
              class="task-mark"
              data-mark="paused"
            >
              待续 {{ taskMarkCounts.paused }} 份
            </span>
            <span
              v-if="taskMarkCounts.failed"
              class="task-mark"
              data-mark="failed"
            >
              失败·待重试 {{ taskMarkCounts.failed }} 份
            </span>
            <span
              v-if="taskMarkCounts.running"
              class="task-mark"
              data-mark="running"
            >
              处理中 {{ taskMarkCounts.running }} 份
            </span>
            <span
              v-if="taskMarkCounts.pending"
              class="task-mark"
              data-mark="pending"
            >
              待处理 {{ taskMarkCounts.pending }} 份
            </span>
          </div>
        </div>
        <div v-if="!isTrial" class="review-actions">
          <div class="review-mode-switch" role="tablist" aria-label="复核视图模式">
            <button
              type="button"
              role="tab"
              class="review-mode-btn"
              :class="{ 'is-active': reviewLayoutMode === 'paper' }"
              :aria-selected="reviewLayoutMode === 'paper'"
              @click="reviewLayoutMode = 'paper'"
            >
              按卷复核
            </button>
            <button
              type="button"
              role="tab"
              class="review-mode-btn"
              :class="{ 'is-active': reviewLayoutMode === 'question' }"
              :aria-selected="reviewLayoutMode === 'question'"
              @click="reviewLayoutMode = 'question'"
            >
              按题流水线
            </button>
          </div>
          <n-button
            v-if="gradeOnlyCandidates.length"
            size="small"
            secondary
            @click="emit('grade-only', gradeOnlyCandidates)"
          >
            仅补判分（{{ gradeOnlyCandidates.length }} 份）
          </n-button>
          <n-button
            v-if="lastExportPath"
            size="small"
            secondary
            @click="openExportedFile"
          >
            打开导出文件
          </n-button>
          <n-button
            size="small"
            type="primary"
            :loading="exporting"
            :disabled="!exportableCount"
            @click="exportExcel"
          >
            导出 Excel
          </n-button>
        </div>
      </div>

      <div v-if="reviewLayoutMode === 'paper' || isTrial" class="paper-strip">
        <span class="paper-strip-label">答卷</span>
        <select
          class="paper-select"
          :value="selectedPaperId"
          :disabled="!entries.length"
          aria-label="选择答卷"
          @change="handlePaperSelect"
        >
          <option v-if="!entries.length" value="">还没有答卷</option>
          <option
            v-for="(entry, index) in entries"
            :key="entry.paper.id"
            :value="entry.paper.id"
          >
            {{ paperOptionLabel(entry, index) }}
          </option>
        </select>
        <div class="paper-nav" role="group" aria-label="切换答卷">
          <button
            type="button"
            class="paper-prev"
            :disabled="!canPrevPaper"
            title="上一份答卷"
            @click="selectAdjacentPaper(-1)"
          >
            ‹ 上一份
          </button>
          <button
            type="button"
            class="paper-next"
            :disabled="!canNextPaper"
            title="下一份答卷"
            @click="selectAdjacentPaper(1)"
          >
            下一份 ›
          </button>
        </div>
        <span
          v-if="entries.length"
          class="paper-current"
          aria-live="polite"
          title="当前答卷位置"
        >
          第 {{ currentPaperPosition }}/{{ entries.length }} 份
        </span>
        <span v-else class="paper-current">还没有答卷</span>
      </div>
    </div>

    <QuestionPipelineReview
      v-if="!isTrial && reviewLayoutMode === 'question'"
      :project-id="projectId"
      :papers="papers"
      :results="results"
      :raw-results="rawResults"
      :regions="regions"
      :config-questions="configQuestions"
    />

    <template v-else>
    <!-- 第七轮：主观题需复核清单（默认折叠；摘要计数 + 前几项预览常驻，点开可跳转） -->
    <div v-if="showReviewQueue" class="review-queue-wrap">
      <ReviewQueue
        :items="reviewItems"
        title="主观题需复核"
        :default-expanded="false"
        @select="handleReviewSelect"
      />
    </div>

    <template v-if="selectedEntry">
      <div
        class="review-workspace"
        :style="{ '--review-side-w': `${reviewSideWidth}px` }"
      >
        <div class="review-original-col">
          <OriginalCardViewer
            ref="viewerRef"
            :paper="selectedPaper"
            :regions="regions"
            :omr-blocks="omrBlocks"
            :scores="viewerScores"
            :selected-qid="selectedQid"
            @select-qid="handleViewerSelect"
          />
        </div>

        <aside class="review-side" aria-label="复核与改分">
          <!-- 第八轮：复核侧栏左缘拖拽手柄（在 14px 列间隙中，向左拖加宽；≤900 堆叠时隐藏） -->
          <ResizeHandle
            v-model="reviewSideWidth"
            class="review-handle"
            :min="280"
            :max="480"
            :default-value="360"
            storage-key="neuromark.review.sideWidth"
            panel-side="right"
            handle-key="review-side"
            label="调整评分侧栏宽度"
          />

          <div class="detail-head">
            <div class="detail-head-main">
              <div class="detail-title-row">
                <div class="detail-title">
                  {{ selectedPaper?.paperCode || selectedPaperId }}
                </div>
                <n-tag
                  size="small"
                  :type="statusOf(selectedEntry).type"
                  :bordered="false"
                >
                  {{ statusOf(selectedEntry).label }}
                </n-tag>
                <span
                  v-if="selectedTaskMark"
                  class="task-mark detail-task-mark"
                  :data-mark="selectedTaskMark.mark"
                  :title="selectedTaskMark.error || selectedTaskMark.label"
                >
                  {{ selectedTaskMark.label }}
                </span>
                <span class="detail-total">总分 {{ entryTotal(selectedEntry) }}</span>
                <n-tag
                  v-if="currentPaperReviewCount > 0"
                  size="small"
                  type="warning"
                  :bordered="false"
                  class="detail-review-tag"
                  :title="`本卷还有 ${currentPaperReviewCount} 道主观题待复核`"
                >
                  需复核 {{ currentPaperReviewCount }} 题
                </n-tag>
              </div>
              <div class="detail-meta">
                <span v-if="selectedRaw?.result.elapsedMs" class="detail-time">
                  引擎耗时 {{ (selectedRaw.result.elapsedMs / 1000).toFixed(1) }} 秒
                </span>
                <span v-if="selectedRaw?.result.total !== undefined" class="detail-time">
                  {{ selectedOmrRaw ? '主观题引擎' : '引擎总分' }}
                  {{ selectedRaw.result.total }}{{ selectedOmrRaw ? ' 分' : '' }}
                </span>
                <span v-if="selectedOmrRaw?.result.total !== undefined" class="detail-time">
                  机读 {{ selectedOmrRaw.result.total }} /
                  {{ selectedOmrRaw.result.fullScore }} 分
                </span>
                <span
                  v-if="!selectedRaw?.result.elapsedMs && selectedRaw?.result.total === undefined"
                  class="detail-time"
                >
                  逐题复核与改分
                </span>
              </div>
            </div>
            <div class="detail-actions">
              <n-button
                size="small"
                type="primary"
                :loading="saving"
                :disabled="!draft || !selectedResult"
                @click="saveReview"
              >
                保存复核
              </n-button>
            </div>
          </div>

          <n-alert
            v-if="rawError && !draft"
            type="error"
            :show-icon="false"
            class="review-alert"
          >
            这份答卷没有可用于复核的结果：{{ rawError }}
          </n-alert>

          <template v-if="draft">
            <div class="student-card">
              <div class="student-card-title">学生信息</div>
              <div class="student-fields">
                <label class="field">
                  <span class="field-label">姓名</span>
                  <n-input
                    :value="draft.studentInfo.name"
                    placeholder="未识别到姓名时手填"
                    @update:value="draft.studentInfo.name = $event"
                  />
                </label>
                <label class="field">
                  <span class="field-label">考号</span>
                  <n-input
                    :value="draft.studentInfo.studentId"
                    placeholder="考号"
                    @update:value="draft.studentInfo.studentId = $event"
                  />
                </label>
                <label class="field">
                  <span class="field-label">班级</span>
                  <n-input
                    :value="draft.studentInfo.className"
                    placeholder="班级"
                    @update:value="draft.studentInfo.className = $event"
                  />
                </label>
                <div class="total-box">
                  <span class="field-label">当前总分</span>
                  <strong>{{ draftTotalText }}</strong>
                </div>
              </div>
            </div>

            <!-- 第七轮二级菜单：主观题复核（默认）/ 客观题（已复核 N） -->
            <div
              v-if="hasSubjectiveRows || hasOmrRows"
              class="review-section-menu review-section-tabs"
              role="tablist"
              aria-label="复核题目分区"
              :data-active-section="activeSection"
            >
              <button
                v-if="hasSubjectiveRows"
                type="button"
                role="tab"
                class="review-section-tab"
                :class="{ 'is-active': activeSection === 'subjective' }"
                :aria-selected="activeSection === 'subjective'"
                data-section="subjective"
                data-review-section="subjective"
                @click="activateSection('subjective')"
              >
                主观题复核
              </button>
              <button
                v-if="hasOmrRows"
                type="button"
                role="tab"
                class="review-section-tab"
                :class="{ 'is-active': activeSection === 'objective' }"
                :aria-selected="activeSection === 'objective'"
                data-section="objective"
                data-review-section="objective"
                @click="activateSection('objective')"
              >
                客观题（已复核 {{ omrRows.length }}）
              </button>
            </div>

            <!-- 客观题分区：机读题不再计入主观题清单，仅提示可回「选择题批阅」处理 -->
            <div
              v-if="activeSection === 'objective'"
              class="review-objective-hint"
            >
              <span class="review-objective-hint-main">
                机读选择题共 {{ omrRows.length }} 题，按需核对；改动同样点「保存复核」。
              </span>
              <span
                v-if="!isTrial && omrPendingCount > 0"
                class="review-omr-note"
                data-review-omr-note
              >
                机读另有 {{ omrPendingCount }} 题待复核，可回「选择题批阅」处理
              </span>
            </div>

            <div class="question-review-list">
              <article
                v-for="item in sectionRows"
                :key="item.questionId"
                class="question-review"
                :class="{
                  'is-selected': selectedQid === String(item.questionId),
                  'is-flagged': reviewFlagOf(item).flagged,
                  'is-omr': isOmrScoreTitle(item.questionTitle),
                }"
                :data-qid="item.questionId"
                :data-kind="isOmrScoreTitle(item.questionTitle) ? 'omr' : 'subjective'"
                :data-review-flagged="reviewFlagOf(item).flagged ? 'true' : 'false'"
                @click="handleQuestionCardClick(item, $event)"
              >
                <header class="question-review-head">
                  <div class="question-review-title">
                    <span class="qid-badge">{{ item.questionId }}</span>
                    <span>{{ item.questionTitle }}</span>
                    <n-tag
                      v-if="attentionLabel(item.questionId)"
                      size="tiny"
                      type="warning"
                      :bordered="false"
                      class="review-flag-tag"
                    >
                      {{ attentionLabel(item.questionId) }}
                    </n-tag>
                    <n-tag
                      v-if="item.edited || item.teacherNote"
                      size="tiny"
                      type="info"
                      :bordered="false"
                    >
                      已人工校正
                    </n-tag>
                    <n-tag
                      v-else-if="paperReviewed"
                      size="tiny"
                      type="success"
                      :bordered="false"
                    >
                      已复核
                    </n-tag>
                  </div>
                  <div class="score-editor">
                    <n-input-number
                      :value="item.score"
                      size="small"
                      :min="0"
                      :max="item.maxScore"
                      :step="0.5"
                      style="width: 104px"
                      @update:value="updateScore(item, $event)"
                    />
                    <span class="score-divider">/ {{ item.maxScore }} 分</span>
                  </div>
                </header>

                <!-- 需复核提示：题目标签 + 原始 infoNotes 原因 + 消项规则 -->
                <div
                  v-if="reviewFlagOf(item).flagged"
                  class="review-flag-box"
                  role="note"
                >
                  <span class="review-flag-box-label">需复核</span>
                  <span class="review-flag-reason">{{ reviewFlagOf(item).reason }}</span>
                  <span v-if="reviewFlagOf(item).cause" class="review-flag-cause">
                    {{ reviewFlagOf(item).cause }}
                  </span>
                  <span class="review-flag-tip">
                    改分 / 改作答 / 改判定或写备注后，本题即时移出需复核清单
                  </span>
                </div>

                <div
                  v-if="
                    displayAnswer(item) ||
                    item.edited ||
                    item.teacherNote ||
                    rawFor(item.questionId)?.studentAnswer
                  "
                  class="answer-box"
                >
                  <div class="answer-label">
                    学生作答
                    <span v-if="item.edited" class="edited-chip">人工修正</span>
                  </div>
                  <div class="answer-text">
                    {{ displayAnswer(item) || '（空）' }}
                  </div>
                  <div
                    v-if="
                      item.edited &&
                      rawAnswerOf(item.questionId) &&
                      rawAnswerOf(item.questionId) !== displayAnswer(item)
                    "
                    class="original-answer"
                  >
                    识别原文：{{ rawAnswerOf(item.questionId) }}
                  </div>
                </div>

                <div v-if="item.teacherNote" class="note-box">
                  <div class="answer-label">改分备注</div>
                  <div class="reason-text">{{ item.teacherNote }}</div>
                </div>

                <div class="reason-box">
                  <div class="answer-label">判分依据</div>
                  <div class="reason-text">{{ item.reasoning || '—' }}</div>
                </div>

                <div
                  v-if="breakdownOf(item.questionId)?.length"
                  class="breakdown-list"
                >
                  <div class="answer-label">分项明细</div>
                  <div
                    v-for="(part, partIndex) in breakdownOf(item.questionId)"
                    :key="partIndex"
                    class="breakdown-row"
                  >
                    <span class="breakdown-name">{{ part.name || part.note || '评分点' }}</span>
                    <span class="breakdown-score">{{ part.score ?? 0 }} / {{ part.max ?? 0 }}</span>
                  </div>
                </div>

                <div
                  v-if="issueChipsOf(item).length"
                  class="issue-list"
                >
                  <span
                    v-for="(issue, issueIndex) in issueChipsOf(item)"
                    :key="issueIndex"
                    class="issue-chip"
                  >
                    {{ issue }}
                  </span>
                </div>

                <div class="correction-footer">
                  <n-button
                    size="tiny"
                    quaternary
                    @click="toggleCorrection(item)"
                  >
                    {{
                      editingQid === item.questionId
                        ? '收起旁批 / 校正'
                        : '旁批 / 校正'
                    }}
                  </n-button>
                </div>

                <div
                  v-if="editingQid === item.questionId"
                  class="correction-panel"
                >
                  <label class="correction-field">
                    <span>修正后的学生作答</span>
                    <n-input
                      type="textarea"
                      :autosize="{ minRows: 2, maxRows: 6 }"
                      :value="item.studentAnswer ?? ''"
                      placeholder="修正识别原文；留空表示未作答"
                      @update:value="updateAnswer(item, $event)"
                    />
                  </label>
                  <div class="correction-row">
                    <label class="correction-field correction-status">
                      <span>判定状态</span>
                      <n-select
                        :value="item.status || 'wrong'"
                        :options="correctionStatusOptions"
                        @update:value="updateStatus(item, $event)"
                      />
                    </label>
                    <label class="correction-field correction-note">
                      <span>改分备注</span>
                      <n-input
                        :value="item.teacherNote ?? ''"
                        placeholder="例如：涂改处按最终笔迹判定"
                        @update:value="updateNote(item, $event)"
                      />
                    </label>
                  </div>
                  <div class="correction-actions">
                    <n-button
                      size="tiny"
                      secondary
                      @click="restoreOriginal(item)"
                    >
                      恢复识别原文
                    </n-button>
                    <span class="correction-hint">
                      修改后点“保存复核”，保存后进入导出。
                    </span>
                  </div>
                </div>
              </article>
            </div>

            <div v-if="selectedRaw?.result.logs?.length" class="logs-block">
              <n-button
                size="tiny"
                quaternary
                @click="showLogs = !showLogs"
              >
                {{ showLogs ? '收起识别 / 判分日志' : '展开识别 / 判分日志' }}
              </n-button>
              <pre v-if="showLogs" class="logs-content">{{ selectedRaw.result.logs.join('\n') }}</pre>
            </div>
          </template>

          <n-empty
            v-else-if="!rawError"
            description="暂无批阅结果，请先开始批阅。"
            class="review-empty"
          />
        </aside>
      </div>
    </template>

    <n-empty
      v-else-if="!entries.length"
      description="还没有可复核的答卷，请先完成批阅。"
      class="review-empty"
    />

    <n-empty
      v-else
      description="选择上方答卷查看复核。"
      class="review-empty"
    />
    </template>
  </div>
</template>

<style scoped>
/* naive-ui 的 tab 面板默认 overflow: hidden，会让左侧原卷的 sticky 失效；
   仅对包含复核/试阅面板的当前 tab 放开裁剪（两个 tab 都是 display-directive="if"，
   切走即卸载），不影响其他页签。 */
:global(.n-tabs-pane-wrapper:has(.review-panel)) {
  overflow: visible;
}

.review-panel {
  /* 尺寸容器：内部按面板实际宽度自适应（窄面板收窄侧栏）；inline-size containment 同时
     让面板的 min-content 不再由内容撑开，作为“40 份卷把 tab 撑到 10k”的兜底。 */
  container-type: inline-size;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}

/* ---- 顶部工具栏：标题/统计/操作 + 答卷下拉/上一份/下一份 ---- */
.review-toolbar {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  max-width: 100%;
  padding: 14px 18px;
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 18px;
  background: rgba(255, 255, 255, 0.88);
  box-shadow: 0 6px 18px rgba(15, 23, 42, 0.04);
}

.review-mode-switch {
  display: inline-flex;
  padding: 2px;
  border-radius: 10px;
  background: rgba(15, 23, 42, 0.06);
  border: 1px solid rgba(15, 23, 42, 0.08);
}

.review-mode-btn {
  padding: 4px 11px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: #475569;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
  transition: all 0.14s ease;
}

.review-mode-btn.is-active {
  background: #ffffff;
  color: var(--accent-ink, #0f5661);
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.08);
}

.review-toolbar-top {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px 18px;
  min-width: 0;
  max-width: 100%;
}

.review-heading {
  min-width: 0;
}

.review-title {
  font-size: 16px;
  font-weight: 800;
  letter-spacing: -0.01em;
  color: #0f172a;
}

.review-subtitle {
  margin-top: 3px;
  font-size: 12px;
  line-height: 1.6;
  color: #64748b;
}

.review-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.paper-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
  max-width: 100%;
  padding-top: 10px;
  border-top: 1px dashed rgba(15, 23, 42, 0.08);
}

.paper-strip-label {
  flex-shrink: 0;
  color: #64748b;
  font-size: 12px;
  font-weight: 700;
  white-space: nowrap;
}

/* 原生下拉：40 份卷也只占一行；样式与 naive 输入/按钮对齐（圆角/描边/焦点环）。 */
.paper-select {
  flex: 0 1 360px;
  width: 360px;
  min-width: 0;
  max-width: 100%;
  height: 32px;
  padding: 0 30px 0 10px;
  overflow: hidden;
  border: 1px solid rgba(15, 23, 42, 0.12);
  border-radius: 10px;
  background-color: #ffffff;
  background-image: url("data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'%3E%3Cpath d='M2.5 4.5 6 8l3.5-3.5' fill='none' stroke='%2364748b' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right 10px center;
  background-size: 12px 12px;
  color: #1e293b;
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.4;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
  appearance: none;
  -webkit-appearance: none;
  transition:
    border-color 0.14s ease,
    box-shadow 0.14s ease;
}

.paper-select:hover:not(:disabled) {
  border-color: rgba(var(--accent-bright-rgb, 15, 139, 141), 0.5);
}

.paper-select:focus-visible {
  outline: 2px solid var(--accent-bright, #0f8b8d);
  outline-offset: 2px;
}

.paper-select:disabled {
  background-color: #f8fafc;
  color: #94a3b8;
  cursor: not-allowed;
}

.paper-nav {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  gap: 4px;
}

.paper-prev,
.paper-next {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 32px;
  padding: 0 10px;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 10px;
  background: #ffffff;
  color: #334155;
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition:
    border-color 0.14s ease,
    color 0.14s ease,
    background-color 0.14s ease;
}

.paper-prev:hover:not(:disabled),
.paper-next:hover:not(:disabled) {
  border-color: rgba(var(--accent-bright-rgb, 15, 139, 141), 0.55);
  background: rgba(var(--accent-bright-rgb, 15, 139, 141), 0.06);
  color: var(--accent-ink, #0f5661);
}

.paper-prev:focus-visible,
.paper-next:focus-visible {
  outline: 2px solid var(--accent-bright, #0f8b8d);
  outline-offset: 2px;
}

.paper-prev:disabled,
.paper-next:disabled {
  opacity: 0.42;
  background: #f8fafc;
  color: #94a3b8;
  cursor: not-allowed;
}

.paper-current {
  margin-left: auto;
  color: var(--accent-ink, #0f5661);
  font-size: 12px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

/* ---- 主体：左原卷（约 56–60%+） + 右复核侧栏（可拖拽，默认 360 / 280–480） ---- */
.review-workspace {
  display: grid;
  /* 侧栏宽度由拖拽手柄维护（--review-side-w，默认 360），原卡吃掉剩余宽度；
     另加 48% 上限：1467 下 48%≈499 > 480（默认 360 / 最大 480 均原卡更宽：665/360、545/480），
     1052 等窄容器自动收窄（约 344/331），中等宽度拖到 480 也不会让侧栏反超原卡。 */
  grid-template-columns: minmax(0, 1fr) min(var(--review-side-w, 360px), 48%);
  gap: 14px;
  align-items: start;
  width: 100%;
  min-width: 0;
  max-width: 100%;
}

/* 面板较窄时（如 1052 CSS 且侧栏展开：内容区约 689px）侧栏同时受拖拽值与 48% 上限约束，
   并保底 250px；保证“原卡宽 > 侧栏宽”仍然成立（默认 360 时约 344 / 331）。 */
@container (max-width: 800px) {
  .review-workspace {
    grid-template-columns:
      minmax(0, 1fr)
      minmax(250px, min(var(--review-side-w, 360px), 48%));
  }
}

/* 原卷固定在顶栏下方：向下滚动查看长评分列表时原卡始终可见。
   Chromium 实测：sticky 的 top 相对滚动容器内容区顶部生效（.shell-content 还有
   padding-top = --top-bar-safe-space + 24 的顶栏安全区），因此
   top = 94 - safe-space → 实际固定位置 = 94 - safe + (safe + 24) = 118px（顶栏底边约 110px）。
   依赖本文件顶部 :global(.n-tabs-pane-wrapper:has(.review-panel)) 解除祖先 overflow:hidden。 */
.review-original-col {
  position: sticky;
  top: calc(94px - var(--top-bar-safe-space, 142px));
  align-self: start;
  display: flex;
  flex-direction: column;
  min-width: 0;
  max-width: 100%;
  width: 100%;
}

.review-side {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  max-width: 100%;
}

/* 第八轮：复核侧栏左缘拖拽手柄。绝对定位在 14px 列间隙内偏侧栏一侧（left:-7px，
   把手 12px 宽 → [侧栏左缘-7, 侧栏左缘+5]），不随 flex gap 占位；向左拖加宽。
   侧栏含 6 行题卡可达 3000px+，故把手高度封顶 420px（从侧栏顶部起）：
   - 可见抓手落在首屏内（约 y 642），不会埋在长列表中间；
   - 拖拽命中区仍覆盖顶部信息卡/学生信息/前几题，且把手始终小于视口，
     scrollIntoView 后居中可拖（避免超高元素不滚动导致抓取点落到视口外）。 */
.review-side > .review-handle.resize-handle {
  position: absolute;
  top: 0;
  right: auto;
  bottom: auto;
  left: -7px;
  height: min(100%, 420px);
}

.detail-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 14px;
  min-width: 0;
  max-width: 100%;
  padding: 11px 14px;
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.9);
  box-shadow: 0 6px 18px rgba(15, 23, 42, 0.04);
}

.detail-head-main {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
}

.detail-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  min-width: 0;
}

.detail-title {
  max-width: 100%;
  overflow: hidden;
  color: #0f172a;
  font-size: 16px;
  font-weight: 700;
  line-height: 1.3;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.detail-total {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.09);
  color: var(--accent-ink, #0f5661);
  font-size: 12px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.detail-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  font-size: 12px;
  line-height: 1.5;
  color: #64748b;
}

.detail-time {
  color: #94a3b8;
}

.detail-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.review-alert {
  margin: 0;
}

/* ---- 学生信息 / 总分 ---- */
.student-card {
  padding: 12px 14px;
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.9);
  box-shadow: 0 4px 12px rgba(15, 23, 42, 0.03);
}

.student-card-title {
  margin-bottom: 8px;
  color: #475569;
  font-size: 12px;
  font-weight: 700;
}

.student-fields {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  align-items: end;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.field-label {
  color: #64748b;
  font-size: 12px;
  font-weight: 600;
}

.total-box {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 5px 10px;
  border-radius: 10px;
  background: rgba(15, 118, 110, 0.08);
  color: #0f766e;
}

.total-box strong {
  font-size: 20px;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
}

/* ---- 逐题复核列表 ---- */
.question-review-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.question-review {
  position: relative;
  padding: 12px 13px;
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.9);
  box-shadow: 0 2px 8px rgba(15, 23, 42, 0.025);
  cursor: pointer;
  scroll-margin-top: calc(var(--top-bar-safe-space, 142px) + 14px);
  transition:
    border-color 0.14s ease,
    box-shadow 0.14s ease,
    background-color 0.14s ease;
}

.question-review::before {
  content: '';
  position: absolute;
  top: 12px;
  bottom: 12px;
  left: 0;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--accent-bright, #0f8b8d);
  opacity: 0;
  transition: opacity 0.14s ease;
}

.question-review:hover {
  border-color: rgba(var(--accent-bright-rgb, 15, 139, 141), 0.3);
}

.question-review.is-selected {
  border-color: rgba(var(--accent-bright-rgb, 15, 139, 141), 0.68);
  background: #ffffff;
  box-shadow:
    0 0 0 2px rgba(var(--accent-bright-rgb, 15, 139, 141), 0.16),
    0 8px 20px rgba(var(--accent-rgb, 14, 122, 124), 0.12);
}

.question-review.is-selected::before {
  opacity: 1;
}

.question-review-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
}

.question-review-title {
  display: flex;
  flex: 1 1 auto;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: #1e293b;
  font-size: 13px;
  font-weight: 700;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.qid-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 26px;
  height: 22px;
  padding: 0 7px;
  border-radius: 7px;
  background: rgba(79, 70, 229, 0.12);
  color: #4338ca;
  font-size: 12px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.score-editor {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 6px;
}

.score-divider {
  color: #64748b;
  font-size: 12px;
  white-space: nowrap;
}

.answer-box,
.reason-box,
.breakdown-list {
  margin-top: 8px;
  padding: 8px 10px;
  border: 1px solid rgba(15, 23, 42, 0.05);
  border-radius: 10px;
  background: #ffffff;
}

.answer-label {
  margin-bottom: 4px;
  color: #94a3b8;
  font-size: 12px;
  font-weight: 600;
}

.answer-text,
.reason-text {
  color: #334155;
  font-size: 12px;
  line-height: 1.7;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.breakdown-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 3px 0;
  color: #475569;
  font-size: 12px;
}

.breakdown-score {
  flex-shrink: 0;
  color: #0f766e;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.issue-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}

.issue-chip {
  display: inline-block;
  padding: 2px 7px;
  border-radius: 6px;
  background: rgba(245, 158, 11, 0.12);
  color: #92400e;
  font-size: 12px;
  line-height: 1.5;
}

.edited-chip {
  margin-left: 6px;
  padding: 1px 6px;
  border-radius: 6px;
  background: rgba(37, 99, 235, 0.1);
  color: #1d4ed8;
  font-size: 12px;
  font-weight: 600;
}

.original-answer {
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px dashed rgba(15, 23, 42, 0.1);
  color: #94a3b8;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}

.note-box {
  margin-top: 8px;
  padding: 8px 10px;
  border: 1px solid rgba(245, 158, 11, 0.2);
  border-radius: 10px;
  background: #fffbeb;
}

.correction-footer {
  display: flex;
  justify-content: flex-end;
  margin-top: 6px;
}

.correction-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 6px;
  padding: 10px;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 12px;
  background: #f8fafc;
  cursor: default;
}

.correction-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  color: #64748b;
  font-size: 12px;
  font-weight: 600;
}

.correction-row {
  display: grid;
  /* 侧栏 350→360 时“判定状态 + 改分备注”仍能并排；更窄时由下方 760 断点改单列。 */
  grid-template-columns: minmax(110px, 0.8fr) minmax(0, 1.2fr);
  gap: 8px;
}

.correction-status :deep(.n-select) {
  width: 100%;
}

.correction-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.correction-hint {
  color: #94a3b8;
  font-size: 12px;
  line-height: 1.5;
}

.logs-block {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  min-width: 0;
}

.logs-content {
  width: 100%;
  max-width: 100%;
  max-height: 280px;
  margin: 6px 0 0;
  padding: 10px;
  overflow: auto;
  border-radius: 10px;
  background: #0f172a;
  color: #cbd5e1;
  font-family: 'Cascadia Code', Consolas, monospace;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.review-empty {
  padding: 34px 18px;
  border: 1px dashed rgba(15, 23, 42, 0.12);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.7);
}

/* ---- 第七轮：主观题需复核清单（折叠态尽量矮，原卡仍占第一屏） ---- */
.review-queue-wrap {
  min-width: 0;
  max-width: 100%;
  /* 面板 flex gap 12px：上下各收 4px，折叠清单实际只多占约 44px。 */
  margin: -4px 0 -4px;
}

.review-queue-wrap :deep(.review-queue-toggle) {
  padding: 7px 12px;
}

.review-queue-wrap :deep(.review-queue-list) {
  max-height: 260px;
}

.review-queue-wrap :deep(.review-queue-clear) {
  padding-bottom: 8px;
}

@media (max-width: 900px) {
  /* 很窄时摘要（49 题 · 35 人）与预览可能挤，隐藏"展开清单"文字前先保证计数可见。 */
  .review-queue-wrap :deep(.review-queue-preview) {
    display: none;
  }
}

/* ---- 第七轮：二级分区菜单（主观题复核 / 客观题（已复核 N）） ---- */
.review-section-menu {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  min-width: 0;
  max-width: 100%;
  padding: 4px;
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 12px;
  background: rgba(248, 250, 252, 0.94);
}

.review-section-tab {
  display: inline-flex;
  flex: 1 1 auto;
  align-items: center;
  justify-content: center;
  min-width: 0;
  min-height: 32px;
  padding: 6px 10px;
  color: #475569;
  font: inherit;
  font-size: 12.5px;
  font-weight: 650;
  line-height: 1.35;
  text-align: center;
  white-space: normal;
  cursor: pointer;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 9px;
  transition:
    background-color 0.14s ease,
    border-color 0.14s ease,
    color 0.14s ease,
    box-shadow 0.14s ease;
}

.review-section-tab:hover {
  color: var(--accent-ink, #0f5661);
  background: rgba(255, 255, 255, 0.85);
}

.review-section-tab:focus-visible {
  outline: 2px solid var(--accent-bright, #0f8b8d);
  outline-offset: 1px;
}

.review-section-tab.is-active {
  color: var(--accent-ink, #0f5661);
  background: #ffffff;
  border-color: rgba(var(--accent-bright-rgb, 15, 139, 141), 0.38);
  box-shadow: 0 2px 8px rgba(var(--accent-rgb, 14, 122, 124), 0.12);
}

.review-objective-hint {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
  padding: 7px 10px;
  border: 1px dashed rgba(15, 23, 42, 0.12);
  border-radius: 10px;
  background: rgba(248, 250, 252, 0.82);
  color: #64748b;
  font-size: 11.5px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.review-omr-note {
  padding: 5px 8px;
  color: #92400e;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  background: rgba(255, 251, 235, 0.94);
  border: 1px solid rgba(245, 158, 11, 0.32);
  border-radius: 8px;
}

.detail-review-tag {
  flex: none;
  font-variant-numeric: tabular-nums;
}

/* ---- 第十轮：逐份“本轮任务标记” chips（本轮已完成 / 失败·待重试 / 待续 / 处理中） ---- */
.review-task-marks {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  margin-top: 5px;
}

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

.detail-task-mark {
  flex: none;
  margin-left: 1px;
}

/* ---- 第七轮：题卡需复核提示（标签 + 原因 + 消项说明） ---- */
.question-review.is-flagged:not(.is-selected) {
  border-color: rgba(245, 158, 11, 0.32);
}

.review-flag-box {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
  align-items: center;
  padding: 7px 9px;
  margin-top: 8px;
  color: #92400e;
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
  background: rgba(255, 251, 235, 0.94);
  border: 1px solid rgba(245, 158, 11, 0.34);
  border-radius: 10px;
}

.review-flag-box-label {
  flex: none;
  padding: 1px 6px;
  color: #b45309;
  font-size: 11px;
  font-weight: 700;
  white-space: nowrap;
  background: rgba(245, 158, 11, 0.18);
  border-radius: 6px;
}

.review-flag-reason {
  flex: 1 1 120px;
  min-width: 0;
  overflow-wrap: anywhere;
}

.review-flag-cause {
  flex: none;
  padding: 1px 6px;
  color: #92400e;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  background: rgba(254, 243, 199, 0.95);
  border-radius: 999px;
}

.review-flag-tip {
  flex: 1 1 100%;
  color: #a16207;
  font-size: 11.5px;
  line-height: 1.45;
}

/* 断点：仅 ≤900 才上下堆叠；1052 CSS（用户 200% 缩放）仍保持两栏。 */
@media (max-width: 900px) {
  .review-workspace {
    grid-template-columns: minmax(0, 1fr);
  }

  /* 单列堆叠时侧栏占满整行，拖拽无意义 → 隐藏手柄。 */
  .review-side > .review-handle.resize-handle {
    display: none;
  }

  /* 窄屏上下堆叠：原卷在顶部自然滚动，不做 sticky。 */
  .review-original-col {
    position: static;
    top: auto;
  }

  /* 堆叠后侧栏占满整行：学生信息用自适应列（820 时 2 列、更宽时 4 列）。 */
  .student-fields {
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  }
}

@media (max-width: 760px) {
  .correction-row {
    grid-template-columns: minmax(0, 1fr);
  }

  .paper-select {
    flex-basis: 100%;
    width: 100%;
  }

  .paper-current {
    margin-left: 0;
  }
}
</style>
