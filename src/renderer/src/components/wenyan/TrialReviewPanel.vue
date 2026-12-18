<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from 'vue';
import { NButton, NInputNumber, useMessage } from 'naive-ui';
import type {
  PaperRecord,
  ProjectDetail,
  ResultRecord,
  WenyanAssistantEdits,
  WenyanExamConfig,
  WenyanGradingJob,
  WenyanOmrBlock,
  WenyanOmrRawResult,
  WenyanRawResult,
  WenyanRegion,
  WenyanRubricChatSuggestion,
  WenyanWorkbenchState,
} from '@preload/contracts';
import ResizeHandle from '@/components/common/ResizeHandle.vue';
import ResultReviewPanel from '@/components/wenyan/ResultReviewPanel.vue';
import RubricChatPanel from '@/components/wenyan/RubricChatPanel.vue';
import { useProjectsStore } from '@/stores/projects';
import { useWenyanStore } from '@/stores/wenyan';
import { readStoredWidth } from '@/utils/resizable';
import {
  buildTaskMarkMap,
  type TaskMarkInfo,
} from '@/utils/taskMarks';

/**
 * 抽样试阅（第五轮）
 *
 * 正式批阅前先抽 N 份答卷试阅：
 * - 顶部试阅条负责抽样（均匀/随机）、开始/重新试阅、取消、正式批阅全部、打开讨论抽屉；
 * - 主体直接复用 ResultReviewPanel（mode="trial"），只传样本答卷及其结果，显示与复核一致
 *   （原卡大图 + 区域/分数叠加 + 逐题评分侧栏）；
 * - 右侧抽屉内嵌 RubricChatPanel（阅卷助手），把样本 paperIds 带入对话；应用建议/设置修改直接
 *   向上 emit，由 Workbench 现有的自动保存 handler 写入并保存；应用后不自动重跑，老师可点「重新试阅」；
 * - 试阅任务沿用 wenyan.startGrading + getState 轮询（~800ms）直到 activeJob 结束；
 *   完成后重新拉 projects.getDetail + getState 并 emit('updated')。
 *
 * 数据自包含：本地 detail/state 通过 IPC 加载；papers/config/regions/omrBlocks 优先取 props，
 * 缺省时回退本地 detail/state。同时只读 root 的 projects/wenyan store：用于感知外部
 * （正式批阅）任务与保存复核后的结果变化，不需要父组件额外传结果。
 */
const props = defineProps<{
  projectId: string;
  projectName: string;
  /** 全部答卷（root 传入）；为空时回退本地 getDetail().originals。 */
  papers: PaperRecord[];
  config?: WenyanExamConfig | null;
  regions?: WenyanRegion[];
  omrBlocks?: WenyanOmrBlock[];
  /** 可选：首次进入时预选的样本答卷 ID（过滤掉不存在的）。 */
  initialSamplePaperIds?: string[];
  /** 第十轮：逐份“本轮任务标记”（来自 utils/taskMarks.buildTaskMarkMap），透传给 ResultReviewPanel。 */
  taskMarks?: Record<string, TaskMarkInfo>;
}>();

const emit = defineEmits<{
  (
    event: 'apply-suggestions',
    suggestions: WenyanRubricChatSuggestion[],
    edits?: WenyanAssistantEdits | null,
  ): void;
  (event: 'start-formal'): void;
  (event: 'updated'): void;
}>();

const TRIAL_POLL_MS = 800;
/** 点击「正式批阅全部」后等待 root 启动任务的观察窗口；超时只解除禁用，不报错（root 会提示原因）。 */
const FORMAL_PENDING_MS = 3000;

const message = useMessage();
const projectsStore = useProjectsStore();
const wenyanStore = useWenyanStore();

/* --------------------------------------------------------------------------
 * 本地数据（自包含）
 * ------------------------------------------------------------------------ */
const detail = ref<ProjectDetail | null>(null);
const state = ref<WenyanWorkbenchState | null>(null);
const loading = ref(true);
const loadError = ref('');
let loadToken = 0;
let unmounted = false;

/* --------------------------------------------------------------------------
 * 抽样状态
 * ------------------------------------------------------------------------ */
const samplePaperIds = ref<string[]>([]);
const sampleCount = ref<number>(1);
const countTouched = ref(false);
const samplesInitialized = ref(false);
/** 样本完成/切换时递增，用于重挂 ResultReviewPanel（仅在这些时机，不在每次轮询）。 */
const sampleEpoch = ref(0);

/* --------------------------------------------------------------------------
 * 试阅任务 / 反馈 / 讨论抽屉
 * ------------------------------------------------------------------------ */
const trialRunning = ref(false);
const trialCancelling = ref(false);
/** 第十轮：暂停请求进行中（'' | 'now' | 'after-current'）；轮询到 paused 后由 finishTrial 复位。 */
const trialPausing = ref<'' | 'now' | 'after-current'>('');
const trialJobId = ref('');
const trialAttempted = ref(false);
const trialProgress = ref({
  total: 0,
  completed: 0,
  failed: 0,
  currentLabel: '',
});
const trialError = ref('');
const trialNotice = ref('');
const formalPending = ref(false);
const chatOpen = ref(false);
const drawerRef = ref<HTMLElement | null>(null);
/** 第八轮：试阅讨论抽屉可拖拽调宽（默认 420，320–640，localStorage 持久化）。 */
const trialChatWidth = ref(
  readStoredWidth({
    storageKey: 'neuromark.trial.chatWidth',
    defaultWidth: 420,
    min: 320,
    max: 640,
  }),
);

let trialPollSeq = 0;
let trialPollTimer: ReturnType<typeof setTimeout> | null = null;
let formalPendingTimer: ReturnType<typeof setTimeout> | null = null;
/** 连续轮询失败次数：偶发一次不立刻判失败，连续 3 次才收尾报错。 */
let trialPollErrorCount = 0;
/** 最近一次由本面板发起的试阅任务 id：用于忽略 root store 对同一任务的状态回声，避免重复刷新/重挂。 */
let lastTrialJobId = '';

/* --------------------------------------------------------------------------
 * 基础工具
 * ------------------------------------------------------------------------ */
function friendlyError(error: unknown, fallback: string): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '';
  const cleaned = raw
    .replace(/^Error invoking remote method '[^']*':\s*/i, '')
    .replace(/^(?:Error:\s*)+/i, '')
    .trim();
  if (!cleaned) {
    return fallback;
  }
  return cleaned.length > 300 ? `${cleaned.slice(0, 300)}…` : cleaned;
}

function roundScore(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return String(rounded);
}

function defaultSampleCount(total: number): number {
  return Math.max(1, Math.min(3, total));
}

function normalizeCount(value: number | null | undefined, total: number): number {
  const max = Math.max(1, total);
  const numeric =
    typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : 1;
  return Math.max(1, Math.min(max, numeric));
}

/**
 * 第十轮：任务仍在推进的状态（含暂停/继续的过渡态）。
 * 其余状态（paused/interrupted/partial/failed/completed/cancelled）都意味着本轮试阅
 * 已停到一个可收尾的检查点，由 finishTrial 统一收尾并刷新结果。
 */
const TRIAL_ACTIVE_STATUSES = new Set([
  'queued',
  'running',
  'pausing',
  'resuming',
  'cancelling',
]);

function isTrialJobActive(job: WenyanGradingJob | null): boolean {
  return Boolean(job && TRIAL_ACTIVE_STATUSES.has(job.status));
}

/** 待续份数：优先用任务返回的 pending；缺失时按 total - completed - failed 兜底。 */
function trialJobPending(job: WenyanGradingJob): number {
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
 * 继续试阅实际还要处理的份数 = 待续 pending + 失败待重试 failed
 * （resumeTask 会把 failed 重置为 pending 重试；partial/failed 的 pending 为 0）。
 */
function trialJobRemaining(job: WenyanGradingJob): number {
  return trialJobPending(job) + Math.max(0, Number(job.failed) || 0);
}

/* --------------------------------------------------------------------------
 * 答卷 / 配置 / 区域解析（props 优先，回退本地 state）
 * ------------------------------------------------------------------------ */
const allPapers = computed<PaperRecord[]>(() => {
  const projectId = props.projectId;
  const belongs = (paper: PaperRecord): boolean =>
    !paper.projectId || paper.projectId === projectId;
  const fromProps = (props.papers ?? []).filter(belongs);
  if (fromProps.length) {
    return fromProps;
  }
  return (detail.value?.originals ?? []).filter(belongs);
});

const paperIndex = computed(() => {
  const map = new Map<string, number>();
  allPapers.value.forEach((paper, index) => map.set(paper.id, index));
  return map;
});

const resolvedConfig = computed<WenyanExamConfig | null>(() => {
  const fromProps = props.config ?? null;
  if (fromProps && fromProps.projectId === props.projectId) {
    return fromProps;
  }
  const fromState = state.value?.config ?? null;
  if (fromState && fromState.projectId === props.projectId) {
    return fromState;
  }
  return fromProps ?? fromState;
});

const resolvedRegions = computed<WenyanRegion[]>(() => {
  const projectId = props.projectId;
  const belongs = (region: WenyanRegion): boolean =>
    !region.projectId || region.projectId === projectId;
  const fromProps = (props.regions ?? []).filter(belongs);
  if (fromProps.length) {
    return fromProps;
  }
  return (state.value?.regions ?? []).filter(belongs);
});

const resolvedOmrBlocks = computed<WenyanOmrBlock[]>(() => {
  const fromProps = props.omrBlocks ?? [];
  if (fromProps.length) {
    return fromProps;
  }
  return state.value?.omr?.regions ?? [];
});

const aiQuestionIds = computed<string[]>(() =>
  (resolvedConfig.value?.questions ?? [])
    .filter((question) => String(question.type) === 'ai')
    .map((question) => String(question.id)),
);
const expectObjective = computed<boolean>(() => resolvedOmrBlocks.value.length > 0);
const expectSubjective = computed<boolean>(
  () => (resolvedConfig.value?.questions ?? []).length > 0,
);

/* --------------------------------------------------------------------------
 * 抽样算法：首次均匀分布；「重新抽样」随机且尽量避免与上次相同
 * ------------------------------------------------------------------------ */
function sortSampleIds(ids: string[]): string[] {
  const index = paperIndex.value;
  return Array.from(new Set(ids))
    .filter((id) => index.has(id))
    .sort((left, right) => (index.get(left) ?? 0) - (index.get(right) ?? 0));
}

/** 均匀抽取：在中点位置取样，保证覆盖头尾与中间；结果按答卷原始顺序排列。 */
function uniformPick(count: number): string[] {
  const list = allPapers.value;
  const total = list.length;
  if (!total) {
    return [];
  }
  const n = Math.max(1, Math.min(Math.round(count) || 1, total));
  if (n >= total) {
    return list.map((paper) => paper.id);
  }
  const picked: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const idx = Math.min(total - 1, Math.floor(((i + 0.5) * total) / n));
    picked.push(list[idx].id);
  }
  // 该公式在 n < total 时严格递增，不会重复；仍做一次保底去重/补齐。
  const unique = Array.from(new Set(picked));
  if (unique.length < n) {
    for (const paper of list) {
      if (unique.length >= n) {
        break;
      }
      if (!unique.includes(paper.id)) {
        unique.push(paper.id);
      }
    }
  }
  return sortSampleIds(unique);
}

/** 随机抽取 N 份（Fisher–Yates），尽量避开上一次样本集合，保证「重新抽样」有变化。 */
function randomPick(count: number, avoid: string[] = []): string[] {
  const list = allPapers.value;
  const total = list.length;
  if (!total) {
    return [];
  }
  const n = Math.max(1, Math.min(Math.round(count) || 1, total));
  if (n >= total) {
    return list.map((paper) => paper.id);
  }
  const avoidKey = sortSampleIds(avoid.filter((id) => paperIndex.value.has(id))).join('|');
  const fromIndices = (indices: number[]): string[] =>
    sortSampleIds(indices.map((idx) => list[idx].id));

  for (let attempt = 0; attempt < 24; attempt += 1) {
    const indices = list.map((_, idx) => idx);
    for (let i = indices.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [indices[i], indices[j]] = [indices[j], indices[i]];
    }
    const next = fromIndices(indices.slice(0, n));
    if (!avoidKey || next.join('|') !== avoidKey) {
      return next;
    }
  }
  // 极小概率兜底：从上次样本最大下标之后顺延取 n 份（n < total 时必与上次不同）。
  const avoidSet = new Set(avoid);
  const avoidIndices = list
    .map((paper, idx) => (avoidSet.has(paper.id) ? idx : -1))
    .filter((idx) => idx >= 0);
  const start = avoidIndices.length
    ? (Math.max(...avoidIndices) + 1) % total
    : 0;
  const fallback: number[] = [];
  for (let step = 0; step < total && fallback.length < n; step += 1) {
    fallback.push((start + step) % total);
  }
  return fromIndices(fallback);
}

/** 在保留既有样本的基础上，把其余名额均匀补到未选答卷里。 */
function fillEvenly(existing: string[], target: number): string[] {
  const list = allPapers.value;
  const total = list.length;
  const targetN = Math.max(0, Math.min(target, total));
  const base = sortSampleIds(existing.filter((id) => paperIndex.value.has(id)));
  if (base.length >= targetN) {
    return base.slice(0, targetN);
  }
  const candidates = list
    .filter((paper) => !base.includes(paper.id))
    .map((paper) => paper.id);
  const need = targetN - base.length;
  if (need >= candidates.length) {
    return sortSampleIds([...base, ...candidates]);
  }
  const picked: string[] = [];
  for (let i = 0; i < need; i += 1) {
    const idx = Math.min(
      candidates.length - 1,
      Math.floor(((i + 0.5) * candidates.length) / need),
    );
    if (!picked.includes(candidates[idx])) {
      picked.push(candidates[idx]);
    }
  }
  for (const id of candidates) {
    if (picked.length >= need) {
      break;
    }
    if (!picked.includes(id)) {
      picked.push(id);
    }
  }
  return sortSampleIds([...base, ...picked]);
}

function ensureSamples(): void {
  const list = allPapers.value;
  const total = list.length;
  if (trialRunning.value) {
    return;
  }
  if (!total) {
    samplePaperIds.value = [];
    sampleCount.value = 1;
    return;
  }
  const idSet = new Set(list.map((paper) => paper.id));
  const valid = sortSampleIds(samplePaperIds.value.filter((id) => idSet.has(id)));

  if (!samplesInitialized.value) {
    const initial = sortSampleIds(
      (props.initialSamplePaperIds ?? []).filter((id) => idSet.has(id)),
    );
    if (initial.length) {
      samplePaperIds.value = initial;
      sampleCount.value = Math.max(1, Math.min(initial.length, total));
      countTouched.value = true;
    } else {
      sampleCount.value = defaultSampleCount(total);
      samplePaperIds.value = uniformPick(sampleCount.value);
    }
    samplesInitialized.value = true;
    return;
  }

  // 答卷列表变化（导入/删除）：移除失效样本，按当前份数补齐；用户未改过份数时跟随默认值。
  const target = countTouched.value
    ? normalizeCount(sampleCount.value, total)
    : defaultSampleCount(total);
  sampleCount.value = target;
  if (valid.length === target) {
    samplePaperIds.value = valid;
    return;
  }
  if (valid.length > target) {
    samplePaperIds.value = valid.slice(0, target);
    return;
  }
  if (!valid.length) {
    samplePaperIds.value = uniformPick(target);
    return;
  }
  samplePaperIds.value = fillEvenly(valid, target);
}

/**
 * 第十轮：让样本集合跟随试阅任务的逐份项（任务开始时的样本快照）。
 * 重启/切页签回来后默认抽样可能与原任务不同；继续/接管时以任务项为准，保证
 * 样本 chips、逐份标记与恢复结果一一对应。无任务项时保持当前样本不变。
 */
function adoptTrialSampleIds(job: WenyanGradingJob): void {
  if (!job || job.kind !== 'trial') {
    return;
  }
  const items = (state.value?.taskItems ?? []).filter(
    (item) => item.jobId === job.id,
  );
  const ids = sortSampleIds(items.map((item) => item.paperId));
  if (!ids.length) {
    return;
  }
  if (ids.join('|') === samplePaperIds.value.join('|')) {
    return;
  }
  samplePaperIds.value = ids;
  sampleCount.value = ids.length;
  countTouched.value = true;
  samplesInitialized.value = true;
  sampleEpoch.value += 1;
}

function applyCountToSamples(nextCount: number): void {
  const total = allPapers.value.length;
  if (!total) {
    samplePaperIds.value = [];
    return;
  }
  const target = normalizeCount(nextCount, total);
  const current = sortSampleIds(
    samplePaperIds.value.filter((id) => paperIndex.value.has(id)),
  );
  if (current.length === target) {
    samplePaperIds.value = current;
    return;
  }
  if (current.length > target) {
    samplePaperIds.value = current.slice(0, target);
    return;
  }
  samplePaperIds.value = fillEvenly(current, target);
}

function clearFeedback(): void {
  trialError.value = '';
  trialNotice.value = '';
}

/* --------------------------------------------------------------------------
 * 样本 / 结果映射
 * ------------------------------------------------------------------------ */
const sampleIdSet = computed(() => new Set(samplePaperIds.value));

const samplePapers = computed<PaperRecord[]>(() => {
  const index = paperIndex.value;
  return allPapers.value
    .filter((paper) => sampleIdSet.value.has(paper.id))
    .sort((left, right) => (index.get(left.id) ?? 0) - (index.get(right.id) ?? 0));
});

const sampleTotal = computed(() => samplePapers.value.length);

const resultsByPaper = computed(() => {
  const map = new Map<string, ResultRecord>();
  for (const item of detail.value?.results ?? []) {
    map.set(item.paperId, item);
  }
  return map;
});
const rawByPaper = computed(() => {
  const map = new Map<string, WenyanRawResult>();
  for (const item of state.value?.results ?? []) {
    map.set(item.paperId, item);
  }
  return map;
});
const omrByPaper = computed(() => {
  const map = new Map<string, WenyanOmrRawResult>();
  for (const item of state.value?.omrResults ?? []) {
    map.set(item.paperId, item);
  }
  return map;
});

const sampleResults = computed<ResultRecord[]>(() =>
  samplePaperIds.value
    .map((id) => resultsByPaper.value.get(id))
    .filter((item): item is ResultRecord => Boolean(item)),
);
const sampleRawResults = computed<WenyanRawResult[]>(() =>
  samplePaperIds.value
    .map((id) => rawByPaper.value.get(id))
    .filter((item): item is WenyanRawResult => Boolean(item)),
);
const sampleOmrResults = computed<WenyanOmrRawResult[]>(() =>
  samplePaperIds.value
    .map((id) => omrByPaper.value.get(id))
    .filter((item): item is WenyanOmrRawResult => Boolean(item)),
);

interface SampleOutcome {
  state: 'done' | 'failed' | 'none';
  score: string;
}

function outcomeFor(paperId: string): SampleOutcome {
  const result = resultsByPaper.value.get(paperId) ?? null;
  const raw = rawByPaper.value.get(paperId) ?? null;
  const final = result?.finalResult ?? null;
  const model = result?.modelResult ?? null;
  if (final || model) {
    const total = final?.manualTotalScore ?? final?.totalScore ?? model?.totalScore;
    if (total !== null && total !== undefined && Number.isFinite(Number(total))) {
      return { state: 'done', score: `${roundScore(Number(total))} 分` };
    }
    return { state: 'done', score: '已出分' };
  }
  if (raw?.status === 'failed' || result?.status === 'failed') {
    return { state: 'failed', score: '失败' };
  }
  return { state: 'none', score: '' };
}

const sampleOutcomeMap = computed(() => {
  const map = new Map<string, SampleOutcome>();
  for (const paper of samplePapers.value) {
    map.set(paper.id, outcomeFor(paper.id));
  }
  return map;
});

const sampleDoneCount = computed(
  () =>
    samplePapers.value.filter(
      (paper) => sampleOutcomeMap.value.get(paper.id)?.state === 'done',
    ).length,
);
const sampleFailedCount = computed(
  () =>
    samplePapers.value.filter(
      (paper) => sampleOutcomeMap.value.get(paper.id)?.state === 'failed',
    ).length,
);
const hasSampleResults = computed(() => sampleDoneCount.value > 0);

const chipSamples = computed(() =>
  samplePapers.value.map((paper) => {
    const outcome: SampleOutcome = sampleOutcomeMap.value.get(paper.id) ?? {
      state: 'none',
      score: '',
    };
    const position = (paperIndex.value.get(paper.id) ?? 0) + 1;
    const meta =
      outcome.state === 'done'
        ? outcome.score || '已出分'
        : outcome.state === 'failed'
          ? '失败'
          : '未试阅';
    return {
      paper,
      outcome,
      position,
      mark: taskMarkFor(paper.id),
      title: `第 ${position} 份 · ${paper.paperCode} · ${meta}`,
    };
  }),
);

/**
 * 带入阅卷助手对话的样本：仅包含已生成最终结果的样本（与后端试阅摘要读取的
 * finalResult 对齐）。未试阅/无结果时不传，避免把「尚未出分」塞进 prompt。
 */
const chatSamplePaperIds = computed<string[]>(() =>
  samplePaperIds.value.filter((id) => {
    const final = resultsByPaper.value.get(id)?.finalResult;
    return Boolean(
      final && Array.isArray(final.questionScores) && final.questionScores.length,
    );
  }),
);

const sampleKey = computed(
  () => `${props.projectId}|${samplePaperIds.value.join(',')}|${sampleEpoch.value}`,
);

/* --------------------------------------------------------------------------
 * 任务状态：本地试阅任务 + root store 中正在进行的批阅任务
 * ------------------------------------------------------------------------ */
const storeActiveJob = computed<WenyanGradingJob | null>(() => {
  if (!props.projectId || wenyanStore.projectId !== props.projectId) {
    return null;
  }
  return wenyanStore.state?.activeJob ?? null;
});

const activeJob = computed<WenyanGradingJob | null>(
  () => storeActiveJob.value ?? state.value?.activeJob ?? null,
);

/**
 * 第十轮：可继续的试阅任务（paused/interrupted/partial/failed，kind='trial'）。
 * root store 已加载（Workbench 订阅任务事件）时以 store 为准——任务条「放弃任务」/外部 API
 * 取消后 resumableJob 会立刻清空，不残留旧的继续按钮；store 未加载或项目不一致时回退本地 state。
 */
const resumableTrialJob = computed<WenyanGradingJob | null>(() => {
  if (trialRunning.value || !props.projectId) {
    return null;
  }
  const storeReady =
    wenyanStore.projectId === props.projectId && Boolean(wenyanStore.state);
  const storeJob = storeReady
    ? (wenyanStore.state?.resumableJob ?? null)
    : null;
  if (storeJob) {
    // store 明确指向某个可继续任务：是试阅才显示继续；其他 kind 不误用本地旧值。
    return storeJob.kind === 'trial' ? storeJob : null;
  }
  // store 暂未给出可继续任务（store 尚未加载，或外部取消后本地 state 尚待同步）：
  // 回退本地 state；外部取消由下方 store 同步 watcher 刷新本地 state 后自动清掉。
  const localJob = state.value?.resumableJob ?? null;
  return localJob && localJob.kind === 'trial' ? localJob : null;
});

const resumablePendingCount = computed(() => {
  const job = resumableTrialJob.value;
  return job ? trialJobRemaining(job) : 0;
});

/** 当前与试阅相关的任务（运行中的 trial 优先，其次可继续的 trial）：用于推导逐份标记。 */
const trialTaskJob = computed<WenyanGradingJob | null>(() => {
  if (trialRunning.value) {
    const running = activeJob.value;
    return running && running.kind === 'trial' ? running : null;
  }
  // 非运行态：可继续任务优先（以本地 state 的 paused/interrupted 为准），
  // 避免 root store 延迟回声里的 pausing 等过渡态把“待续”误标成“待处理”。
  return resumableTrialJob.value;
});

/**
 * 第十轮：逐份任务标记。存在试阅任务（运行中/可继续）时按本地 state.taskItems + 该任务推导
 * （与 Workbench 传入的 taskMarks 同源，且不会混入其他 kind 任务的标记）；否则沿用
 * Workbench 传入的 taskMarks（如正式批阅暂停时在样本上显示本轮标记）。
 */
const resolvedTaskMarks = computed<Record<string, TaskMarkInfo>>(() => {
  const job = trialTaskJob.value;
  const items = state.value?.taskItems ?? [];
  if (job && items.length && items.every((item) => item.jobId === job.id)) {
    return buildTaskMarkMap(items, job);
  }
  return props.taskMarks ?? {};
});

/** 取某份样本的“本轮任务标记”（样本 chips / 选中卷）。 */
function taskMarkFor(paperId: string): TaskMarkInfo | null {
  return resolvedTaskMarks.value[paperId] ?? null;
}

/**
 * 是否有「外部任务」在跑（用于状态文案/进度显示）。
 * 本轮试阅已由本地收尾、只是 root store 的 activeJob 回声尚未清掉时不算，
 * 避免完成瞬间状态在「批阅中」与「已试阅」之间闪一下。
 */
const externalJobActive = computed(() => {
  const job = activeJob.value;
  if (!job) {
    return false;
  }
  if (!trialRunning.value && job.id === lastTrialJobId) {
    // 本轮试阅已由本地收尾：忽略 root store 里同一条任务的延迟回声。
    return false;
  }
  return true;
});

const gradingBusy = computed(
  () => trialRunning.value || formalPending.value || externalJobActive.value,
);

const controlsLocked = computed(
  () => !allPapers.value.length || loading.value || gradingBusy.value,
);

const maxSamples = computed(() => Math.max(1, allPapers.value.length));

const isRetry = computed(
  () =>
    trialAttempted.value ||
    sampleDoneCount.value > 0 ||
    sampleFailedCount.value > 0 ||
    Boolean(resumableTrialJob.value),
);

const startLabel = computed(() => {
  if (trialRunning.value) {
    return '试阅中…';
  }
  // 第十四轮：主按钮始终叫「开始试阅」；「重新试阅」是独立按钮，只在已试阅/有结果后出现。
  return '开始试阅';
});
const showRetry = computed(() => isRetry.value && !trialRunning.value);

const resampleDisabled = computed(() => controlsLocked.value);
const countDisabled = computed(() => controlsLocked.value);
const startDisabled = computed(
  () => controlsLocked.value || !samplePaperIds.value.length,
);
const formalDisabled = computed(() => controlsLocked.value);

/** 第十轮：暂停/完成当前份后暂停按钮仅在试阅进行中可用，防抖禁用。 */
const pauseDisabled = computed(
  () =>
    !trialRunning.value ||
    trialPausing.value !== '' ||
    trialCancelling.value ||
    !trialJobId.value,
);
const resumeDisabled = computed(() => controlsLocked.value);
const resumeTitle = computed(() => {
  if (!allPapers.value.length) {
    return '先导入答卷';
  }
  if (loading.value) {
    return '正在加载试阅数据…';
  }
  if (formalPending.value) {
    return '正在启动正式批阅…';
  }
  if (externalJobActive.value) {
    return '批阅进行中，请等待完成';
  }
  const job = resumableTrialJob.value;
  if (!job) {
    return '没有可继续的试阅任务';
  }
  return `沿用试阅开始时的配置继续剩余 ${resumablePendingCount.value} 份（已完成 ${job.completed} / 共 ${job.total} 份）`;
});

const resampleDisabledReason = computed(() => {
  if (!allPapers.value.length) {
    return '先导入答卷';
  }
  if (loading.value) {
    return '正在加载试阅数据…';
  }
  if (trialRunning.value) {
    return '正在试阅，请等待完成';
  }
  if (formalPending.value) {
    return '正在启动正式批阅…';
  }
  if (externalJobActive.value) {
    return '批阅进行中，请等待完成';
  }
  return '从全部答卷重新随机抽取样本';
});

const startTitle = computed(() => {
  if (!allPapers.value.length) {
    return '先导入答卷';
  }
  if (loading.value) {
    return '正在加载试阅数据…';
  }
  if (trialRunning.value) {
    return '正在试阅，请等待完成';
  }
  if (formalPending.value) {
    return '正在启动正式批阅…';
  }
  if (externalJobActive.value) {
    return '批阅进行中，请等待完成';
  }
  if (!samplePaperIds.value.length) {
    return '请先选择试阅样本';
  }
  return isRetry.value ? '按当前评分细则重新试阅样本' : '按当前评分细则试阅样本';
});

const formalDisabledReason = computed(() => {
  if (!allPapers.value.length) {
    return '先导入答卷';
  }
  if (loading.value) {
    return '正在加载试阅数据…';
  }
  if (trialRunning.value) {
    return '正在试阅，完成后可正式批阅全部';
  }
  if (formalPending.value) {
    return '正在启动正式批阅…';
  }
  if (externalJobActive.value) {
    return '批阅进行中，请等待完成';
  }
  return '按当前评分细则批阅全部答卷';
});

const runningStatusText = computed(() => {
  const total = Math.max(
    1,
    trialProgress.value.total || samplePaperIds.value.length || 1,
  );
  const processed = Math.min(
    total,
    Math.max(0, trialProgress.value.completed + trialProgress.value.failed),
  );
  const base = `正在试阅 ${processed}/${total} 份…`;
  if (trialCancelling.value) {
    return `${base} 正在取消…`;
  }
  if (trialPausing.value === 'after-current') {
    return `${base} 完成当前份后暂停`;
  }
  if (trialPausing.value === 'now') {
    return `正在暂停试阅（已处理 ${processed}/${total} 份）…`;
  }
  return base;
});

function jobProgressText(job: WenyanGradingJob): string {
  const total = Math.max(1, Number(job.total) || 0);
  const processed = Math.min(
    total,
    Math.max(0, Number(job.completed ?? 0) + Number(job.failed ?? 0)),
  );
  if (job.status === 'cancelling') {
    return `正在取消批阅（已处理 ${processed}/${total} 份）…`;
  }
  if (job.status === 'queued') {
    return `批阅排队中 0/${total} 份…`;
  }
  return `批阅中 ${processed}/${total} 份…`;
}

const statusText = computed(() => {
  if (trialRunning.value) {
    return runningStatusText.value;
  }
  if (externalJobActive.value && activeJob.value) {
    return jobProgressText(activeJob.value);
  }
  if (formalPending.value) {
    return '正在启动正式批阅…';
  }
  const resumable = resumableTrialJob.value;
  if (resumable) {
    const completed = Math.max(0, Number(resumable.completed) || 0);
    const total = Math.max(0, Number(resumable.total) || 0);
    const failed = Math.max(0, Number(resumable.failed) || 0);
    const pending = trialJobPending(resumable);
    const failedPart = failed > 0 ? ` · 失败 ${failed}` : '';
    if (resumable.status === 'partial') {
      return `部分失败 · 已完成 ${completed} / 共 ${total}${failedPart}`;
    }
    if (resumable.status === 'failed') {
      return `失败待重试 · 已完成 ${completed} / 共 ${total}${failedPart}`;
    }
    const label = resumable.status === 'interrupted' ? '已中断' : '已暂停';
    return `${label} · 已完成 ${completed} / 共 ${total} · 待续 ${pending}${failedPart}`;
  }
  if (loading.value && !allPapers.value.length) {
    return '正在加载试阅数据…';
  }
  if (!allPapers.value.length) {
    return '先导入答卷';
  }
  const done = sampleDoneCount.value;
  const total = sampleTotal.value;
  if (done > 0) {
    return `已试阅 ${done} / ${total} 份`;
  }
  if (sampleFailedCount.value > 0) {
    return `已试阅 0 / ${total} 份`;
  }
  return '尚未试阅';
});

const statusRunning = computed(
  () =>
    trialRunning.value ||
    formalPending.value ||
    externalJobActive.value ||
    (loading.value && !allPapers.value.length),
);

/* --------------------------------------------------------------------------
 * 数据加载 / 刷新
 * ------------------------------------------------------------------------ */
async function loadData(options: { silent?: boolean } = {}): Promise<void> {
  const projectId = props.projectId;
  if (!projectId) {
    loading.value = false;
    return;
  }
  const token = ++loadToken;
  if (!options.silent) {
    loading.value = true;
  }
  const [detailRes, stateRes] = await Promise.allSettled([
    window.neuromark.projects.getDetail(projectId),
    window.neuromark.wenyan.getState(projectId),
  ]);
  if (token !== loadToken || unmounted || props.projectId !== projectId) {
    return;
  }
  let failures = 0;
  if (detailRes.status === 'fulfilled') {
    detail.value = detailRes.value;
  } else {
    failures += 1;
  }
  if (stateRes.status === 'fulfilled') {
    state.value = stateRes.value;
  } else {
    failures += 1;
  }
  if (failures === 2) {
    const reason =
      detailRes.status === 'rejected'
        ? detailRes.reason
        : stateRes.status === 'rejected'
          ? stateRes.reason
          : null;
    loadError.value = friendlyError(reason, '加载试阅数据失败，请重试。');
  } else {
    loadError.value = '';
  }
  if (token === loadToken) {
    loading.value = false;
  }
  // 第十轮：若已有运行中/可继续的试阅任务，样本先对齐任务项（重启/切页签后仍显示原样本）。
  const knownTrialJob =
    state.value?.activeJob?.kind === 'trial'
      ? state.value.activeJob
      : state.value?.resumableJob?.kind === 'trial'
        ? state.value.resumableJob
        : null;
  if (knownTrialJob) {
    adoptTrialSampleIds(knownTrialJob);
  }
  ensureSamples();
  // 第十轮：首次加载/刷新时若已有运行中的 trial 任务（如切走页签再回来），接管轮询与暂停控制。
  const runningTrial = state.value?.activeJob ?? storeActiveJob.value;
  if (
    runningTrial &&
    runningTrial.kind === 'trial' &&
    isTrialJobActive(runningTrial) &&
    !trialRunning.value
  ) {
    attachRunningTrial(runningTrial);
  } else if (state.value?.resumableJob?.kind === 'trial') {
    // 第十轮：重启/切页签回来时若已有暂停/中断的试阅任务，给出与收尾一致的提示（可继续剩余）。
    const resumable = state.value.resumableJob;
    const total = Math.max(0, Number(resumable.total) || 0);
    const completed = Math.max(0, Number(resumable.completed) || 0);
    if (resumable.status === 'paused') {
      trialError.value = '';
      trialNotice.value = `试阅已暂停：已完成 ${completed} / 共 ${total}；可继续剩余。`;
    } else if (resumable.status === 'interrupted') {
      trialError.value = '';
      trialNotice.value = `试阅已中断：已完成 ${completed} / 共 ${total}；可继续剩余。`;
    }
  }
}

function retryLoad(): void {
  if (loading.value) {
    return;
  }
  void loadData();
}

/** 重新拉取本地 detail/state；bumpEpoch=true 时让 ResultReviewPanel 重挂并自动选中第一份。 */
async function refreshLocal(projectId: string, bumpEpoch = false): Promise<void> {
  if (!projectId || unmounted || props.projectId !== projectId) {
    return;
  }
  const [detailRes, stateRes] = await Promise.allSettled([
    window.neuromark.projects.getDetail(projectId),
    window.neuromark.wenyan.getState(projectId),
  ]);
  if (unmounted || props.projectId !== projectId) {
    return;
  }
  if (detailRes.status === 'fulfilled') {
    detail.value = detailRes.value;
  }
  if (stateRes.status === 'fulfilled') {
    state.value = stateRes.value;
  }
  if (bumpEpoch) {
    sampleEpoch.value += 1;
  }
}

/* --------------------------------------------------------------------------
 * 试阅轮询 / 完成 / 取消
 * ------------------------------------------------------------------------ */
function clearTrialTimer(): void {
  if (trialPollTimer) {
    clearTimeout(trialPollTimer);
    trialPollTimer = null;
  }
}

function stopTrialPoll(): void {
  trialPollSeq += 1;
  clearTrialTimer();
}

function findTrialJob(
  current: WenyanWorkbenchState,
  jobId: string,
): WenyanGradingJob | null {
  const inRecent = current.recentJobs.find((job) => job.id === jobId);
  if (inRecent) {
    return inRecent;
  }
  if (current.activeJob?.id === jobId) {
    return current.activeJob;
  }
  if (current.resumableJob?.id === jobId) {
    return current.resumableJob;
  }
  return null;
}

function scheduleTrialPoll(
  projectId: string,
  jobId: string,
  seq: number,
  delay = TRIAL_POLL_MS,
): void {
  clearTrialTimer();
  if (seq !== trialPollSeq || unmounted) {
    return;
  }
  trialPollTimer = setTimeout(() => {
    void trialPollOnce(projectId, jobId, seq);
  }, delay);
}

async function trialPollOnce(
  projectId: string,
  jobId: string,
  seq: number,
): Promise<void> {
  trialPollTimer = null;
  if (seq !== trialPollSeq || unmounted || props.projectId !== projectId) {
    return;
  }
  let next: WenyanWorkbenchState;
  try {
    next = await window.neuromark.wenyan.getState(projectId);
  } catch (error) {
    if (seq !== trialPollSeq || unmounted || props.projectId !== projectId) {
      return;
    }
    trialPollErrorCount += 1;
    if (trialPollErrorCount < 3) {
      // 偶发 IPC 抖动：稍后重试，不打断正在进行的试阅。
      scheduleTrialPoll(projectId, jobId, seq, 1200);
      return;
    }
    clearTrialTimer();
    trialRunning.value = false;
    trialCancelling.value = false;
    trialPausing.value = '';
    trialJobId.value = '';
    // 轮询通道连续失败：把这条任务交回 root store 的 activeJob 观察（若任务仍在跑，
    // 会显示「批阅中」；结束后由 watcher 刷新），并内联提示失败原因。
    lastTrialJobId = '';
    trialError.value = `获取试阅进度失败：${friendlyError(
      error,
      '请稍后重试。',
    )}`;
    trialNotice.value = '';
    message.error(trialError.value);
    void refreshLocal(projectId, true);
    emit('updated');
    return;
  }
  if (seq !== trialPollSeq || unmounted || props.projectId !== projectId) {
    return;
  }
  trialPollErrorCount = 0;
  state.value = next;
  const job = findTrialJob(next, jobId);
  if (job) {
    trialProgress.value = {
      total: job.total ?? trialProgress.value.total,
      completed: job.completed ?? 0,
      failed: job.failed ?? 0,
      currentLabel: job.currentPaperLabel ?? '',
    };
  }
  // 第十轮：运行态（含 pausing/resuming）继续轮询；paused/interrupted/partial/failed/
  // completed/cancelled 都进入收尾，由 finishTrial 按状态给出提示并刷新结果。
  if (job && isTrialJobActive(job)) {
    scheduleTrialPoll(projectId, jobId, seq);
    return;
  }
  // 任务结束，或已不在最近任务列表里（被后续任务挤掉）：收尾并刷新结果。
  await finishTrial(projectId, job, seq);
}

async function finishTrial(
  projectId: string,
  job: WenyanGradingJob | null,
  seq: number,
): Promise<void> {
  if (seq !== trialPollSeq || unmounted || props.projectId !== projectId) {
    return;
  }
  clearTrialTimer();
  const endedJobId = trialJobId.value;
  const lookupJob = (
    source: WenyanWorkbenchState | null,
  ): WenyanGradingJob | null => {
    if (!source || !endedJobId) {
      return null;
    }
    return (
      source.recentJobs?.find((item) => item.id === endedJobId) ??
      (source.activeJob?.id === endedJobId ? source.activeJob : null) ??
      (source.resumableJob?.id === endedJobId ? source.resumableJob : null)
    );
  };
  let resolvedJob = job ?? lookupJob(state.value);

  const [detailRes, stateRes] = await Promise.allSettled([
    window.neuromark.projects.getDetail(projectId),
    window.neuromark.wenyan.getState(projectId),
  ]);
  if (seq !== trialPollSeq || unmounted || props.projectId !== projectId) {
    return;
  }
  if (detailRes.status === 'fulfilled') {
    detail.value = detailRes.value;
  }
  if (stateRes.status === 'fulfilled') {
    state.value = stateRes.value;
  }
  if (!resolvedJob && stateRes.status === 'fulfilled') {
    resolvedJob = lookupJob(stateRes.value);
  }
  const total = Math.max(
    0,
    Number(resolvedJob?.total ?? trialProgress.value.total),
  );
  const completed = Math.max(
    0,
    Number(resolvedJob?.completed ?? trialProgress.value.completed),
  );
  const failed = Math.max(
    0,
    Number(resolvedJob?.failed ?? trialProgress.value.failed),
  );
  trialRunning.value = false;
  trialCancelling.value = false;
  trialPausing.value = '';
  trialJobId.value = '';
  trialProgress.value = { total, completed, failed, currentLabel: '' };
  // 结果已刷新：重挂 ResultReviewPanel，自动选中第一份样本。
  sampleEpoch.value += 1;

  const status = resolvedJob?.status ?? '';
  const processed = completed + failed;
  const doneNow = sampleDoneCount.value;
  if (status === 'paused') {
    // 第十轮：暂停不是失败；不显示红色错误，提示可继续剩余。
    trialError.value = '';
    trialNotice.value = `试阅已暂停：已完成 ${completed} / 共 ${total}；可继续剩余。`;
    message.info('试阅已暂停，可继续剩余样本。');
  } else if (status === 'interrupted' || isTrialJobActive(resolvedJob)) {
    // 被迫中断（应用重启/异常退出）或任务在 state 中缺失：保留已完成结果，提示可继续。
    trialError.value = '';
    trialNotice.value = `试阅已中断：已完成 ${completed} / 共 ${total}；可继续剩余。`;
    message.info('试阅已中断，可继续剩余样本。');
  } else if (status === 'cancelled') {
    trialError.value = `试阅已取消：已处理 ${processed}/${total} 份。可重新试阅。`;
    trialNotice.value = '';
    message.info('试阅已取消。');
  } else if (status === 'failed' || (failed > 0 && completed === 0)) {
    trialError.value = failed
      ? `试阅失败：${failed} 份答卷未能完成。请检查评分细则、框选区域或模型后重试。`
      : '试阅失败：没有生成可用结果。请检查评分细则、框选区域或模型后重试。';
    trialNotice.value = '';
    message.error(trialError.value);
  } else if (status === 'partial' || failed > 0) {
    trialError.value = `试阅完成，但有 ${failed} 份失败（成功 ${completed} 份）。可查看样本结果或重新试阅。`;
    trialNotice.value = '';
    message.warning('试阅完成，但部分答卷失败。');
  } else if (status === 'completed' && total > 0) {
    trialError.value = '';
    trialNotice.value = `试阅完成：已试阅 ${completed}/${total} 份。可查看结果，或和阅卷助手讨论后再正式批阅。`;
    message.success('试阅完成，可查看样本结果。');
  } else if (doneNow > 0 || processed > 0) {
    trialError.value = '';
    trialNotice.value = '试阅结果已更新。';
  } else {
    trialError.value = '未获取到试阅结果，请重新试阅。';
    trialNotice.value = '';
    message.error(trialError.value);
  }
  emit('updated');
}

async function startTrial(): Promise<void> {
  if (trialRunning.value || loading.value) {
    return;
  }
  const projectId = props.projectId;
  if (!projectId) {
    return;
  }
  if (!allPapers.value.length) {
    trialError.value = '先导入答卷，再开始试阅。';
    trialNotice.value = '';
    return;
  }
  const ids = sortSampleIds(
    samplePaperIds.value.filter((id) => paperIndex.value.has(id)),
  );
  if (!ids.length) {
    trialError.value = '请先选择至少 1 份试阅样本。';
    trialNotice.value = '';
    return;
  }
  clearFormalPending();
  stopTrialPoll();
  clearFeedback();
  trialPollErrorCount = 0;
  trialRunning.value = true;
  trialCancelling.value = false;
  trialPausing.value = '';
  trialJobId.value = '';
  trialProgress.value = {
    total: ids.length,
    completed: 0,
    failed: 0,
    currentLabel: '',
  };
  const seq = trialPollSeq;
  try {
    // 第十轮：显式标记 kind='trial'，任务条/任务标记/继续恢复都按试阅任务处理；
    // 走 store 以便 root 的 activeJob/resumableJob 立即同步（TaskDock 可见）。
    const job = await wenyanStore.startGrading(projectId, {
      paperIds: ids,
      kind: 'trial',
    });
    if (seq !== trialPollSeq || unmounted || props.projectId !== projectId) {
      // 已切项目/卸载：由 reset / unmount 清理状态，不再轮询。
      return;
    }
    trialAttempted.value = true;
    trialJobId.value = job.id;
    lastTrialJobId = job.id;
    trialProgress.value = {
      total: job.total ?? ids.length,
      completed: job.completed ?? 0,
      failed: job.failed ?? 0,
      currentLabel: job.currentPaperLabel ?? '',
    };
    // 本地 state 可能还保留旧的 resumableJob（新任务已取代旧任务）：清掉避免继续按钮闪回。
    if (state.value) {
      state.value = { ...state.value, activeJob: job, resumableJob: null };
    }
    scheduleTrialPoll(projectId, job.id, seq);
  } catch (error) {
    if (seq !== trialPollSeq || unmounted || props.projectId !== projectId) {
      return;
    }
    trialRunning.value = false;
    trialCancelling.value = false;
    trialPausing.value = '';
    trialJobId.value = '';
    trialProgress.value = {
      total: ids.length,
      completed: 0,
      failed: 0,
      currentLabel: '',
    };
    trialError.value = friendlyError(error, '启动试阅失败，请稍后重试。');
    trialNotice.value = '';
    message.error(trialError.value);
    // 可能已有其他任务在跑：刷新本地状态，让「批阅中」禁用态与 root 对齐。
    await refreshLocal(projectId, false);
  }
}

async function cancelTrial(): Promise<void> {
  if (!trialRunning.value || trialCancelling.value) {
    return;
  }
  const projectId = props.projectId;
  const jobId = trialJobId.value;
  if (!projectId || !jobId) {
    return;
  }
  trialCancelling.value = true;
  trialError.value = '';
  try {
    await window.neuromark.wenyan.cancelGrading(projectId, jobId);
    if (unmounted || props.projectId !== projectId) {
      return;
    }
    message.info('已请求取消试阅，正在等待当前答卷安全结束。');
    // 轮询会继续，直到任务进入 cancelled 后由 finishTrial 收尾并恢复按钮。
  } catch (error) {
    if (unmounted || props.projectId !== projectId) {
      return;
    }
    trialCancelling.value = false;
    trialError.value = friendlyError(error, '取消试阅失败，请稍后重试。');
  }
}

/** 第十轮：暂停试阅（立即暂停＝中止在途请求；完成当前份后暂停＝等当前份落盘）。 */
async function pauseTrial(mode: 'now' | 'after-current'): Promise<void> {
  if (!trialRunning.value || trialPausing.value || trialCancelling.value) {
    return;
  }
  const projectId = props.projectId;
  const jobId = trialJobId.value;
  if (!projectId || !jobId) {
    return;
  }
  trialPausing.value = mode;
  trialError.value = '';
  try {
    await wenyanStore.pauseTask(projectId, jobId, { mode });
    if (stillHere(projectId)) {
      message.info(
        mode === 'after-current'
          ? '将在当前份完成后暂停试阅。'
          : '已请求暂停试阅，正在中止在途请求…',
      );
    }
    // 轮询继续，直到任务进入 paused（或完成当前份后直接 completed/partial）由 finishTrial 收尾。
  } catch (error) {
    if (!stillHere(projectId)) {
      return;
    }
    trialPausing.value = '';
    // 任务可能在暂停请求到达前已收尾（完成/失败/取消）：终态提示已由轮询给出，不再报红。
    if (!trialRunning.value) {
      return;
    }
    trialError.value = friendlyError(error, '暂停试阅失败，请稍后重试。');
    message.error(trialError.value);
  }
}

/** 异步返回后仍停留在当前项目且组件未卸载。 */
function stillHere(projectId: string): boolean {
  return !unmounted && props.projectId === projectId;
}

/**
 * 第十轮：继续试阅（沿用任务开始快照；仅处理未完成/失败样本，已完成跳过）。
 * 继续后复用同一套轮询，直到任务再次停到 paused/interrupted/partial/failed/completed。
 */
async function resumeTrial(): Promise<void> {
  if (trialRunning.value || loading.value || formalPending.value) {
    return;
  }
  const projectId = props.projectId;
  const job = resumableTrialJob.value;
  if (!projectId || !job) {
    return;
  }
  if (externalJobActive.value) {
    return;
  }
  clearFormalPending();
  stopTrialPoll();
  clearFeedback();
  trialPollErrorCount = 0;
  trialRunning.value = true;
  trialCancelling.value = false;
  trialPausing.value = '';
  trialAttempted.value = true;
  // 继续请求返回前先不给暂停/取消绑定旧 jobId，避免用户在“继续中”误点暂停（后端仍处于可继续态）。
  trialJobId.value = '';
  lastTrialJobId = job.id;
  trialProgress.value = {
    total: job.total ?? trialProgress.value.total,
    completed: job.completed ?? 0,
    failed: job.failed ?? 0,
    currentLabel: job.currentPaperLabel ?? '',
  };
  const seq = trialPollSeq;
  try {
    // 继续仍按任务快照中的样本执行；先按任务项校准样本（重启/切页签后默认抽样可能已不同）。
    try {
      const info = await wenyanStore.getResumeInfo(projectId, job.id);
      const items = Array.isArray(info?.items) ? info.items : [];
      if (items.length) {
        const ids = sortSampleIds(items.map((item) => item.paperId));
        if (ids.length) {
          const changed =
            ids.join('|') !== samplePaperIds.value.join('|');
          samplePaperIds.value = ids;
          sampleCount.value = ids.length;
          countTouched.value = true;
          samplesInitialized.value = true;
          if (changed) {
            sampleEpoch.value += 1;
          }
        }
      }
    } catch {
      // 校准失败不阻塞继续：仍按快照执行，完成后刷新结果。
    }
    if (seq !== trialPollSeq || !stillHere(projectId)) {
      return;
    }
    const resumed = await wenyanStore.resumeTask(projectId, job.id, {
      mode: 'snapshot',
    });
    if (seq !== trialPollSeq || !stillHere(projectId)) {
      return;
    }
    trialJobId.value = resumed.id;
    lastTrialJobId = resumed.id;
    trialProgress.value = {
      total: resumed.total ?? job.total ?? 0,
      completed: resumed.completed ?? job.completed ?? 0,
      failed: resumed.failed ?? job.failed ?? 0,
      currentLabel: resumed.currentPaperLabel ?? '',
    };
    if (state.value) {
      state.value = {
        ...state.value,
        activeJob: resumed,
        resumableJob: null,
      };
    }
    if (!isTrialJobActive(resumed)) {
      // 已无可继续项时 resumeTask 直接返回 completed/failed：立即收尾，不再多等一轮轮询。
      await finishTrial(projectId, resumed, seq);
      return;
    }
    scheduleTrialPoll(projectId, resumed.id, seq);
  } catch (error) {
    if (seq !== trialPollSeq || !stillHere(projectId)) {
      return;
    }
    trialRunning.value = false;
    trialCancelling.value = false;
    trialPausing.value = '';
    trialJobId.value = '';
    trialError.value = friendlyError(error, '继续试阅失败，请稍后重试。');
    trialNotice.value = '';
    message.error(trialError.value);
    await refreshLocal(projectId, false);
  }
}

/**
 * 第十轮：回到试阅页时若已有运行中的 trial 任务（离开期间/从任务条继续），
 * 自动接管轮询与暂停/取消控制，避免只显示「批阅中」却无法暂停。
 */
function attachRunningTrial(job: WenyanGradingJob): void {
  if (trialRunning.value || unmounted || !job || job.kind !== 'trial') {
    return;
  }
  const projectId = props.projectId;
  if (!projectId) {
    return;
  }
  // 样本对齐任务项（若本地 state 已有该任务的 taskItems）。
  adoptTrialSampleIds(job);
  stopTrialPoll();
  clearFeedback();
  trialPollErrorCount = 0;
  trialRunning.value = true;
  trialCancelling.value = false;
  trialPausing.value = '';
  trialAttempted.value = true;
  trialJobId.value = job.id;
  lastTrialJobId = job.id;
  trialProgress.value = {
    total: job.total ?? trialProgress.value.total,
    completed: job.completed ?? 0,
    failed: job.failed ?? 0,
    currentLabel: job.currentPaperLabel ?? '',
  };
  const seq = trialPollSeq;
  scheduleTrialPoll(projectId, job.id, seq);
}

/* --------------------------------------------------------------------------
 * 正式批阅全部：emit 给 Workbench，并观察 root store 的 activeJob
 * ------------------------------------------------------------------------ */
function clearFormalPending(): void {
  formalPending.value = false;
  if (formalPendingTimer) {
    clearTimeout(formalPendingTimer);
    formalPendingTimer = null;
  }
}

function markFormalPending(): void {
  clearFormalPending();
  formalPending.value = true;
  formalPendingTimer = setTimeout(() => {
    formalPendingTimer = null;
    if (unmounted) {
      return;
    }
    formalPending.value = false;
    // root 可能因校验未启动任务，也可能任务已瞬间结束：刷新一次本地兜底。
    void refreshLocal(props.projectId, false);
  }, FORMAL_PENDING_MS);
}

function handleStartFormal(): void {
  if (formalDisabled.value) {
    return;
  }
  clearFeedback();
  emit('start-formal');
  markFormalPending();
}

/* --------------------------------------------------------------------------
 * 抽样交互
 * ------------------------------------------------------------------------ */
function handleCountUpdate(value: number | null): void {
  const total = allPapers.value.length;
  if (!total) {
    return;
  }
  const next = normalizeCount(value, total);
  const changed = next !== sampleCount.value;
  sampleCount.value = next;
  countTouched.value = true;
  if (!changed || gradingBusy.value) {
    return;
  }
  applyCountToSamples(next);
  clearFeedback();
  sampleEpoch.value += 1;
}

function handleResample(): void {
  if (resampleDisabled.value) {
    return;
  }
  const total = allPapers.value.length;
  const target = normalizeCount(sampleCount.value, total);
  sampleCount.value = target;
  samplePaperIds.value = randomPick(target, samplePaperIds.value);
  clearFeedback();
  sampleEpoch.value += 1;
}

/* --------------------------------------------------------------------------
 * 讨论抽屉
 * ------------------------------------------------------------------------ */
function toggleChat(): void {
  chatOpen.value = !chatOpen.value;
}

function closeChat(): void {
  chatOpen.value = false;
}

function handleDrawerKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && !event.isComposing) {
    event.stopPropagation();
    closeChat();
  }
}

function handleApplySuggestions(
  suggestions: WenyanRubricChatSuggestion[],
  edits?: WenyanAssistantEdits | null,
): void {
  // 试阅讨论与正式评分细则页共用同一套自动应用：suggestions + edits 一并交给 Workbench。
  emit('apply-suggestions', suggestions, edits ?? null);
}

/* --------------------------------------------------------------------------
 * 监听 / 生命周期
 * ------------------------------------------------------------------------ */
// 答卷列表变化（props 或本地 detail 回退）：初始化 / 修正样本。
watch(
  () => allPapers.value.map((paper) => paper.id).join('|'),
  () => {
    ensureSamples();
  },
  { immediate: true },
);

// initialSamplePaperIds 若晚于首次渲染才传入（例如 root 异步准备），且用户还没动过样本，
// 则采用它作为初始样本；用户手动改过份数 / 重新抽样 / 已试阅后不再覆盖。
watch(
  () => (props.initialSamplePaperIds ?? []).join('|'),
  () => {
    if (
      !samplesInitialized.value ||
      trialRunning.value ||
      trialAttempted.value ||
      countTouched.value
    ) {
      return;
    }
    const initial = sortSampleIds(
      (props.initialSamplePaperIds ?? []).filter((id) =>
        paperIndex.value.has(id),
      ),
    );
    if (!initial.length || initial.join('|') === samplePaperIds.value.join('|')) {
      return;
    }
    samplePaperIds.value = initial;
    sampleCount.value = Math.max(1, Math.min(initial.length, allPapers.value.length));
    countTouched.value = true;
    sampleEpoch.value += 1;
  },
);

// 切项目：清理轮询/反馈/样本，重新加载本地数据。
watch(
  () => props.projectId,
  (next, previous) => {
    if (next === previous) {
      return;
    }
    resetForProject();
  },
);

function resetForProject(): void {
  stopTrialPoll();
  clearFormalPending();
  trialRunning.value = false;
  trialCancelling.value = false;
  trialPausing.value = '';
  trialJobId.value = '';
  trialAttempted.value = false;
  lastTrialJobId = '';
  trialPollErrorCount = 0;
  trialProgress.value = { total: 0, completed: 0, failed: 0, currentLabel: '' };
  trialError.value = '';
  trialNotice.value = '';
  detail.value = null;
  state.value = null;
  loadError.value = '';
  loading.value = true;
  samplePaperIds.value = [];
  sampleCount.value = 1;
  countTouched.value = false;
  samplesInitialized.value = false;
  sampleEpoch.value += 1;
  chatOpen.value = false;
  void loadData();
}

// 保存复核 / root 刷新后，同步 root store 的结果（仅更新数据，不重挂面板，避免输入丢失）。
watch(
  () =>
    projectsStore.detail?.project.id === props.projectId
      ? (projectsStore.detail?.results ?? [])
          .map(
            (item) =>
              `${item.paperId}:${item.updatedAt}:${item.finalResult ? 1 : 0}:${
                item.finalResult?.manualTotalScore ??
                item.finalResult?.totalScore ??
                item.modelResult?.totalScore ??
                ''
              }`,
          )
          .join('|')
      : '',
  (signature) => {
    if (!signature) {
      return;
    }
    const storeDetail = projectsStore.detail;
    if (!storeDetail || storeDetail.project.id !== props.projectId) {
      return;
    }
    detail.value = storeDetail;
  },
);

// 观察 root 的批阅任务（试阅由本地轮询负责，这里只处理外部/正式批阅）：
// - 任务出现：解除「启动中」，刷新本地状态以显示进度；
// - 任务结束：刷新本地结果并让复核面板重选第一份，同时通知 root。
watch(
  () => {
    const job = storeActiveJob.value;
    return job ? `${job.id}|${job.status}` : '';
  },
  (next, previous) => {
    if (trialRunning.value || unmounted) {
      return;
    }
    const nextId = next ? next.split('|')[0] ?? '' : '';
    const previousId = previous ? previous.split('|')[0] ?? '' : '';
    // 本次试阅任务在 store 里的回声：结果与轮询由 finishTrial 统一收尾，这里不重复处理，
    // 否则会在试阅完成后再次重挂 ResultReviewPanel / 重复 emit('updated')。
    if (nextId && nextId === lastTrialJobId) {
      return;
    }
    if (previousId && previousId === lastTrialJobId) {
      return;
    }
    if (next) {
      // 外部（正式）批阅刚启动：解除「启动中」，刷新本地状态以显示进度。
      clearFormalPending();
      void refreshLocal(props.projectId, false);
      return;
    }
    if (previous) {
      // 外部（正式）批阅结束：刷新本地结果、重挂面板自动选中第一份，并通知 root。
      void refreshLocal(props.projectId, true).then(() => {
        if (unmounted) {
          return;
        }
        // 兜底：若刷新失败、本地 state 仍残留已结束的 activeJob，手动清掉避免一直「批阅中」。
        if (state.value?.activeJob?.id === previousId) {
          state.value = { ...state.value, activeJob: null };
        }
        emit('updated');
      });
    }
  },
);

// 第十轮：运行中的 trial 任务（回到试阅页 / 从任务条继续）自动接管轮询与暂停/取消控制。
// 本面板自己发起/继续的试阅在调用前已置 trialRunning=true，不会被这里重复接管。
watch(
  () => {
    const job = activeJob.value;
    return job && job.kind === 'trial' ? `${job.id}|${job.status}` : '';
  },
  (next) => {
    if (!next || trialRunning.value || unmounted || loading.value) {
      return;
    }
    const job = activeJob.value;
    if (job && job.kind === 'trial' && isTrialJobActive(job)) {
      attachRunningTrial(job);
    }
  },
  { immediate: true },
);

// 第十轮：root store 的 active/resumable 变化（任务条继续/放弃、外部 API 暂停/取消）时静默同步
// 本地 state 与样本，保证非本面板发起的操作也能及时反映到按钮、样本 chips 与 marks。
watch(
  () => {
    if (wenyanStore.projectId !== props.projectId || !wenyanStore.state) {
      return '';
    }
    const active = wenyanStore.state.activeJob;
    const resumable = wenyanStore.state.resumableJob;
    return `${active?.id ?? ''}|${active?.status ?? ''}|${resumable?.id ?? ''}|${resumable?.status ?? ''}`;
  },
  (next, previous) => {
    if ((!next && !previous) || unmounted || loading.value || trialRunning.value) {
      return;
    }
    if (next === previous) {
      return;
    }
    // 含“可继续任务被取消/清空”（next=''）：刷新本地 state，让旧 resumable/标记及时消失。
    void refreshLocal(props.projectId, false);
  },
);

// 第十轮：可继续的试阅任务从外部被放弃/取代（任务条「放弃任务」、显式正式批阅等）时，
// 清掉残留的“已暂停/已中断”提示；本面板自己的轮询收尾（run:… → ''）不在清理范围，
// 以免覆盖 finishTrial 刚刚给出的完成/取消/失败/暂停提示。
watch(
  () => {
    if (trialRunning.value) {
      return `run:${trialJobId.value || 'pending'}`;
    }
    const resumable = resumableTrialJob.value;
    return resumable ? `resumable:${resumable.id}:${resumable.status}` : '';
  },
  (next, previous) => {
    if (
      next ||
      !previous ||
      !previous.startsWith('resumable:') ||
      trialRunning.value ||
      unmounted
    ) {
      return;
    }
    clearFeedback();
  },
);

watch(chatOpen, async (open) => {
  if (!open || unmounted) {
    return;
  }
  await nextTick();
  if (!unmounted) {
    drawerRef.value?.focus({ preventScroll: true });
  }
});

onMounted(() => {
  void loadData();
});

onBeforeUnmount(() => {
  unmounted = true;
  loadToken += 1;
  stopTrialPoll();
  clearFormalPending();
});
</script>

<template>
  <section class="trial-panel" aria-label="抽样试阅">
    <header class="trial-bar">
      <div class="trial-bar-top">
        <div class="trial-heading">
          <h2 class="trial-title">抽样试阅</h2>
          <p class="trial-subtitle">
            先抽几份试阅，和阅卷助手讨论后再正式批阅。
          </p>
        </div>

        <div class="trial-actions">
          <label class="trial-count">
            <span class="trial-count-label">试阅份数</span>
            <n-input-number
              class="trial-count-input"
              size="small"
              :value="sampleCount"
              :min="1"
              :max="maxSamples"
              :step="1"
              :show-button="false"
              :disabled="countDisabled"
              :input-props="{
                class: 'trial-count-native',
                'aria-label': '试阅份数',
              }"
              @update:value="handleCountUpdate"
            />
          </label>

          <n-button
            class="trial-resample"
            size="small"
            secondary
            :disabled="resampleDisabled"
            :title="resampleDisabledReason"
            @click="handleResample"
          >
            重新抽样
          </n-button>

          <!-- 第十轮：存在可继续试阅任务时，主按钮为「继续试阅（剩余 K 份）」；重新试阅保留为次要按钮 -->
          <n-button
            v-if="resumableTrialJob"
            class="trial-resume-btn"
            size="small"
            type="primary"
            :disabled="resumeDisabled"
            :title="resumeTitle"
            @click="resumeTrial"
          >
            继续试阅（剩余 {{ resumablePendingCount }} 份）
          </n-button>

          <!-- 第十四轮：「开始试阅」始终存在并与「正式批阅全部」同样主题高亮；
               「重新试阅」独立成按钮，仅在已试阅/已有结果后显示，避免首次使用被误导。 -->
          <n-button
            class="trial-start"
            size="small"
            type="primary"
            :loading="trialRunning"
            :disabled="startDisabled"
            :title="startTitle"
            @click="startTrial"
          >
            {{ startLabel }}
          </n-button>

          <n-button
            v-if="showRetry"
            class="trial-retry-btn"
            size="small"
            secondary
            :disabled="startDisabled"
            :title="startTitle"
            @click="startTrial"
          >
            重新试阅
          </n-button>

          <!-- 第十轮：试阅运行中可暂停（立即 / 完成当前份后），取消保留 -->
          <n-button
            v-if="trialRunning"
            class="trial-pause-btn"
            size="small"
            secondary
            :disabled="pauseDisabled"
            title="立即暂停试阅（中止在途请求；继续时重做在途份当前阶段）"
            @click="pauseTrial('now')"
          >
            暂停
          </n-button>

          <n-button
            v-if="trialRunning"
            class="trial-pause-after-btn"
            size="small"
            secondary
            :disabled="pauseDisabled"
            title="完成当前份后暂停试阅"
            @click="pauseTrial('after-current')"
          >
            完成当前份后暂停
          </n-button>

          <n-button
            v-if="trialRunning"
            class="trial-cancel"
            size="small"
            secondary
            :loading="trialCancelling"
            :disabled="trialCancelling || !trialJobId"
            title="取消本次试阅（等待当前答卷安全结束）"
            @click="cancelTrial"
          >
            取消
          </n-button>

          <n-button
            class="trial-formal"
            size="small"
            type="primary"
            :secondary="!hasSampleResults"
            :loading="formalPending"
            :disabled="formalDisabled"
            :title="formalDisabledReason"
            @click="handleStartFormal"
          >
            正式批阅全部
          </n-button>

          <n-button
            class="trial-chat-toggle"
            size="small"
            secondary
            :type="chatOpen ? 'primary' : 'default'"
            :aria-expanded="chatOpen"
            aria-controls="trial-chat-drawer"
            title="打开 / 收起阅卷助手讨论抽屉（试阅结果会带入对话）"
            @click="toggleChat"
          >
            和阅卷助手讨论
          </n-button>
        </div>
      </div>

      <div class="trial-bar-meta">
        <ul
          v-if="chipSamples.length"
          class="trial-samples"
          aria-label="试阅样本"
        >
          <li
            v-for="chip in chipSamples"
            :key="chip.paper.id"
            class="trial-sample-chip"
            :data-paper-id="chip.paper.id"
            :data-sample-state="chip.outcome.state"
            :title="chip.title"
          >
            <span class="trial-sample-pos">第 {{ chip.position }} 份</span>
            <span class="trial-sample-sep" aria-hidden="true">·</span>
            <span class="trial-sample-code">{{ chip.paper.paperCode }}</span>
            <!-- 第十轮：样本逐份“本轮任务标记”（本轮已完成 / 失败·待重试 / 待续 / 处理中） -->
            <span
              v-if="chip.mark"
              class="task-mark trial-sample-mark"
              :data-mark="chip.mark.mark"
              :title="chip.mark.error || chip.mark.label"
            >
              {{ chip.mark.label }}
            </span>
            <span
              v-if="chip.outcome.state === 'done'"
              class="trial-sample-meta is-done"
            >
              {{ chip.outcome.score || '已出分' }}
            </span>
            <span
              v-else-if="chip.outcome.state === 'failed'"
              class="trial-sample-meta is-failed"
            >
              失败
            </span>
            <span v-else-if="trialRunning" class="trial-sample-meta">
              试阅中
            </span>
            <span v-else class="trial-sample-meta">未试阅</span>
          </li>
        </ul>
        <span v-else class="trial-samples-empty">暂无样本</span>

        <div
          class="trial-status"
          :class="{ 'is-running': statusRunning }"
          role="status"
          aria-live="polite"
        >
          <span
            v-if="statusRunning"
            class="trial-spinner"
            aria-hidden="true"
          ></span>
          <span class="trial-status-text">{{ statusText }}</span>
          <span
            v-if="trialRunning && trialProgress.currentLabel"
            class="trial-status-current"
          >
            当前 {{ trialProgress.currentLabel }}
          </span>
        </div>
      </div>

      <div v-if="trialError" class="trial-error" role="alert">
        <span class="trial-feedback-icon" aria-hidden="true">!</span>
        <span class="trial-feedback-text">{{ trialError }}</span>
      </div>
      <div v-else-if="trialNotice" class="trial-notice" role="status">
        <span class="trial-feedback-icon trial-feedback-icon--ok" aria-hidden="true"
          >✓</span
        >
        <span class="trial-feedback-text">{{ trialNotice }}</span>
      </div>
    </header>

    <div v-if="loadError" class="trial-load-error" role="alert">
      <span class="trial-load-error-text">{{ loadError }}</span>
      <n-button size="tiny" secondary @click="retryLoad">重试</n-button>
    </div>
    <div
      v-else-if="
        !loading &&
        !gradingBusy &&
        !trialError &&
        !resumableTrialJob &&
        !hasSampleResults &&
        allPapers.length
      "
      class="trial-guide"
    >
      <span class="trial-guide-dot" aria-hidden="true"></span>
      <span>
        还没有试阅结果：点上方「开始试阅」，样本会按当前细则批阅并展示原卷与评分。
      </span>
    </div>

    <div class="trial-body">
      <ResultReviewPanel
        :key="sampleKey"
        mode="trial"
        :project-id="projectId"
        :project-name="projectName"
        :papers="samplePapers"
        :results="sampleResults"
        :raw-results="sampleRawResults"
        :omr-results="sampleOmrResults"
        :regions="resolvedRegions"
        :omr-blocks="resolvedOmrBlocks"
        :ai-question-ids="aiQuestionIds"
        :expect-objective="expectObjective"
        :expect-subjective="expectSubjective"
        :task-marks="resolvedTaskMarks"
      />
    </div>

    <aside
      v-if="chatOpen"
      id="trial-chat-drawer"
      ref="drawerRef"
      class="trial-chat-drawer"
      :style="{ '--trial-chat-w': `${trialChatWidth}px` }"
      role="dialog"
      aria-modal="false"
      aria-label="阅卷助手 · 试阅讨论"
      tabindex="-1"
      @keydown="handleDrawerKeydown"
    >
      <ResizeHandle
        v-model="trialChatWidth"
        class="trial-chat-handle"
        :min="320"
        :max="640"
        :default-value="420"
        storage-key="neuromark.trial.chatWidth"
        panel-side="right"
        handle-key="trial-chat"
        label="调整试阅讨论抽屉宽度"
      />
      <header class="trial-drawer-head">
        <div class="trial-drawer-heading">
          <h3 class="trial-drawer-title">阅卷助手 · 试阅讨论</h3>
          <p class="trial-drawer-hint">
            试阅结果已带入对话；应用后自动保存，可重新试阅。
          </p>
          <p v-if="!hasSampleResults" class="trial-drawer-note">
            尚未试阅：当前对话暂不带试阅摘要。
          </p>
        </div>
        <n-button
          class="trial-close-chat"
          size="small"
          quaternary
          circle
          aria-label="关闭试阅讨论"
          title="关闭试阅讨论"
          @click="closeChat"
        >
          <svg
            viewBox="0 0 20 20"
            width="14"
            height="14"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            aria-hidden="true"
          >
            <path d="M5 5l10 10M15 5L5 15" />
          </svg>
        </n-button>
      </header>
      <div class="trial-drawer-body">
        <RubricChatPanel
          :project-id="projectId"
          :sample-paper-ids="chatSamplePaperIds"
          :disabled="trialRunning"
          @apply-suggestions="handleApplySuggestions"
        />
      </div>
    </aside>
  </section>
</template>

<style scoped>
.trial-panel {
  flex: 1 1 0;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  overflow: hidden;
}

/* 顶部试阅条 ------------------------------------------------------------- */
.trial-bar {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 14px;
  border: 1px solid rgba(var(--accent-rgb), 0.16);
  border-radius: 14px;
  background:
    radial-gradient(
      120% 160% at 0% 0%,
      rgba(var(--accent-rgb), 0.08),
      transparent 55%
    ),
    rgba(255, 255, 255, 0.94);
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.045);
}

.trial-bar-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 16px;
  min-width: 0;
}

.trial-heading {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 10px;
  min-width: 0;
}

.trial-title {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  line-height: 1.3;
  letter-spacing: 0.01em;
  color: #0f172a;
  white-space: nowrap;
}

.trial-title::before {
  content: '';
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb), 0.14);
}

.trial-subtitle {
  margin: 0;
  font-size: 12px;
  line-height: 1.55;
  color: #64748b;
}

.trial-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-left: auto;
  min-width: 0;
}

.trial-count {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: #475569;
  white-space: nowrap;
}

.trial-count-label {
  font-size: 12px;
  font-weight: 600;
  color: #64748b;
}

.trial-count-input {
  width: 68px;
}

.trial-count-input :deep(.trial-count-native) {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  text-align: center;
}

.trial-bar-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 14px;
  min-width: 0;
}

.trial-samples {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
  margin: 0;
  padding: 0;
  list-style: none;
}

.trial-samples-empty {
  font-size: 12px;
  line-height: 1.5;
  color: #94a3b8;
}

.trial-sample-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  min-height: 26px;
  padding: 3px 10px;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 999px;
  background: #ffffff;
  color: #334155;
  font-size: 12px;
  line-height: 1.5;
  transition:
    border-color 0.15s ease,
    background-color 0.15s ease;
}

.trial-sample-chip[data-sample-state='done'] {
  border-color: rgba(var(--accent-rgb), 0.28);
  background: rgba(var(--accent-rgb), 0.07);
  color: var(--accent-ink);
}

.trial-sample-chip[data-sample-state='failed'] {
  border-color: rgba(220, 38, 38, 0.24);
  background: #fef2f2;
  color: #b91c1c;
}

/* 第十轮：样本/选中卷的“本轮任务标记” chips */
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

.trial-sample-chip .trial-sample-mark {
  flex: none;
  height: 18px;
  padding: 0 6px;
  font-size: 10px;
}

.trial-sample-pos {
  flex: none;
  font-weight: 600;
  color: #64748b;
  font-variant-numeric: tabular-nums;
}

.trial-sample-chip[data-sample-state='done'] .trial-sample-pos {
  color: var(--accent-ink);
}

.trial-sample-chip[data-sample-state='failed'] .trial-sample-pos {
  color: #b91c1c;
}

.trial-sample-sep {
  flex: none;
  color: #94a3b8;
}

.trial-sample-code {
  min-width: 0;
  max-width: 168px;
  overflow: hidden;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.trial-sample-meta {
  flex: none;
  margin-left: 1px;
  padding-left: 6px;
  border-left: 1px solid rgba(15, 23, 42, 0.08);
  color: #64748b;
  font-variant-numeric: tabular-nums;
}

.trial-sample-meta.is-done {
  border-left-color: rgba(var(--accent-rgb), 0.2);
  color: var(--accent-ink);
  font-weight: 600;
}

.trial-sample-meta.is-failed {
  border-left-color: rgba(220, 38, 38, 0.2);
  color: #b91c1c;
  font-weight: 600;
}

.trial-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
  min-width: 0;
  font-size: 12px;
  line-height: 1.5;
  color: #475569;
}

.trial-status.is-running {
  color: var(--accent-ink);
}

.trial-status-text {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.trial-status-current {
  min-width: 0;
  overflow: hidden;
  color: #94a3b8;
  font-weight: 400;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.trial-spinner {
  flex: none;
  width: 12px;
  height: 12px;
  border: 2px solid rgba(var(--accent-rgb), 0.22);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: trial-spin 0.8s linear infinite;
}

@keyframes trial-spin {
  to {
    transform: rotate(360deg);
  }
}

/* 内联反馈 --------------------------------------------------------------- */
.trial-error,
.trial-notice {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 8px 11px;
  border-radius: 11px;
  font-size: 12.5px;
  line-height: 1.6;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.trial-error {
  border: 1px solid #fecaca;
  background: #fef2f2;
  color: #b91c1c;
}

.trial-notice {
  border: 1px solid rgba(var(--accent-rgb), 0.2);
  background: rgba(var(--accent-rgb), 0.06);
  color: var(--accent-ink);
}

.trial-feedback-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 16px;
  height: 16px;
  margin-top: 2px;
  border-radius: 50%;
  background: #dc2626;
  color: #ffffff;
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
}

.trial-feedback-icon--ok {
  background: var(--accent);
}

.trial-feedback-text {
  min-width: 0;
}

.trial-load-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  border: 1px solid #fecaca;
  border-radius: 12px;
  background: #fef2f2;
  color: #b91c1c;
  font-size: 12.5px;
  line-height: 1.6;
}

.trial-load-error-text {
  min-width: 0;
  overflow-wrap: anywhere;
}

.trial-guide {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 12px;
  border: 1px dashed rgba(var(--accent-rgb), 0.28);
  border-radius: 12px;
  background: rgba(var(--accent-rgb), 0.045);
  color: #475569;
  font-size: 12px;
  line-height: 1.6;
}

.trial-guide-dot {
  flex: none;
  width: 6px;
  height: 6px;
  margin-top: 6px;
  border-radius: 50%;
  background: var(--accent-bright);
}

.trial-body {
  flex: 1 1 0;
  min-height: 0;
  height: 100%;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* 讨论抽屉 --------------------------------------------------------------- */
.trial-chat-drawer {
  position: fixed;
  top: 96px;
  right: 20px;
  bottom: 20px;
  z-index: 70;
  display: flex;
  flex-direction: column;
  /* 第八轮：可拖拽调宽（默认 420，320–640）；窄屏仍按 92vw / 全屏收敛。 */
  width: min(var(--trial-chat-w, 420px), 92vw);
  min-height: 0;
  overflow: hidden;
  border: 1px solid rgba(var(--accent-rgb), 0.2);
  border-radius: 20px;
  background: #fbfdfd;
  box-shadow:
    0 24px 64px rgba(15, 23, 42, 0.2),
    0 4px 16px rgba(15, 23, 42, 0.08);
}

.trial-chat-drawer:focus {
  outline: none;
}

/* 抽屉左侧边缘的调宽手柄（位于抽屉内部左缘，避免被 overflow:hidden 裁剪）。
   选择器带 `.resize-handle` 以提高优先级，覆盖 ResizeHandle 自带的 `position: relative`。 */
.trial-chat-drawer > .trial-chat-handle.resize-handle {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  right: auto;
  z-index: 8;
  height: auto;
}

.trial-drawer-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex: none;
  gap: 10px;
  padding: 13px 12px 10px 16px;
  border-bottom: 1px solid rgba(var(--accent-rgb), 0.12);
  background:
    radial-gradient(
      120% 140% at 0% 0%,
      rgba(var(--accent-rgb), 0.1),
      transparent 60%
    ),
    #f6fbfa;
}

.trial-drawer-heading {
  min-width: 0;
}

.trial-drawer-title {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  line-height: 1.4;
  letter-spacing: 0.01em;
  color: #0f172a;
}

.trial-drawer-hint {
  margin: 4px 0 0;
  font-size: 12px;
  line-height: 1.55;
  color: #64748b;
  overflow-wrap: anywhere;
}

.trial-drawer-note {
  margin: 3px 0 0;
  font-size: 12px;
  line-height: 1.55;
  color: #b45309;
  overflow-wrap: anywhere;
}

.trial-close-chat {
  flex: none;
}

.trial-drawer-body {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  padding: 10px;
  background: #f4f9f9;
}

.trial-drawer-body :deep(.rubric-chat-panel) {
  flex: 1 1 auto;
  width: 100%;
  height: 100%;
  min-height: 0;
  border-color: rgba(15, 23, 42, 0.07);
  border-radius: 15px;
  box-shadow: 0 2px 10px rgba(15, 23, 42, 0.04);
}

/* 键盘焦点（Naive UI 按钮在 Windows 下可见） ----------------------------- */
.trial-panel :deep(.n-button:focus-visible) {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

/* 响应式 ---------------------------------------------------------------- */
@media (max-width: 1180px) {
  .trial-bar {
    padding: 12px 14px;
  }

  .trial-actions {
    margin-left: 0;
  }

  .trial-status {
    margin-left: 0;
  }
}

@media (max-width: 720px) {
  .trial-chat-drawer {
    top: 8px;
    right: 8px;
    bottom: 8px;
    left: 8px;
    width: auto;
    border-radius: 16px;
  }

  .trial-chat-drawer > .trial-chat-handle.resize-handle {
    display: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .trial-spinner {
    animation: none;
  }

  .trial-sample-chip {
    transition: none;
  }
}
</style>
