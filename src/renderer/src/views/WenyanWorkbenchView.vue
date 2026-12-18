<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router';
import type { LocationQueryRaw } from 'vue-router';
import {
  NAlert,
  NButton,
  NCheckbox,
  NEmpty,
  NInput,
  NInputNumber,
  NModal,
  NProgress,
  NSelect,
  NSpin,
  NSwitch,
  NTabPane,
  NTabs,
  NTag,
  useMessage,
} from 'naive-ui';
import type {
  CreateProjectInput,
  ModelRole,
  PaperRecord,
  ProjectSettings,
  ScanImportCommitResult,
  WenyanAssistantEdits,
  WenyanExamConfigInput,
  WenyanGradingJob,
  WenyanIdentityRead,
  WenyanJobItem,
  WenyanOmrBlock,
  WenyanOmrConfigInput,
  WenyanOmrMode,
  WenyanQidDetectionResult,
  WenyanRegion,
  WenyanResumeInfo,
  WenyanRubricChatSuggestion,
} from '@preload/contracts';
import ResizeHandle from '@/components/common/ResizeHandle.vue';
import ModelPicker from '@/components/models/ModelPicker.vue';
import CreateProjectModal from '@/components/CreateProjectModal.vue';
import AnalyticsSettingsPanel from '@/components/settings/AnalyticsSettingsPanel.vue';
import ExamConfigEditor from '@/components/wenyan/ExamConfigEditor.vue';
import ImportEntitiesModal from '@/components/wenyan/ImportEntitiesModal.vue';
import OmrGridTuneModal from '@/components/wenyan/OmrGridTuneModal.vue';
import OmrWorkspace from '@/components/wenyan/OmrWorkspace.vue';
import PaperManagementPanel from '@/components/wenyan/PaperManagementPanel.vue';
import PaperManagerModal from '@/components/wenyan/PaperManagerModal.vue';
import ProjectAnalyticsPanel from '@/components/wenyan/ProjectAnalyticsPanel.vue';
import ProjectSettingsPanel from '@/components/wenyan/ProjectSettingsPanel.vue';
import RegionCanvas from '@/components/wenyan/RegionCanvas.vue';
import ResultReviewPanel from '@/components/wenyan/ResultReviewPanel.vue';
import ResumeTaskDialog from '@/components/wenyan/ResumeTaskDialog.vue';
import RosterPanel from '@/components/wenyan/RosterPanel.vue';
import RubricChatPanel from '@/components/wenyan/RubricChatPanel.vue';
import TaskDock from '@/components/wenyan/TaskDock.vue';
import TrialReviewPanel from '@/components/wenyan/TrialReviewPanel.vue';
import { MODEL_ROLE_META } from '@/utils/models';
import { toImageSrc } from '@/utils/file';
import { countLocatedBoxes, resolveOmrOptionCount } from '@/utils/omrGrid';
import { readStoredWidth } from '@/utils/resizable';
import {
  buildTaskMarkMap,
  taskMarkTagType,
  type TaskMarkInfo,
} from '@/utils/taskMarks';
import { useProjectsStore } from '@/stores/projects';
import {
  configToInput,
  emptyWenyanConfigInput,
  isActiveJob,
  isResumableJob,
  useWenyanStore,
} from '@/stores/wenyan';

const route = useRoute();
const router = useRouter();
const message = useMessage();
const projectsStore = useProjectsStore();
const wenyan = useWenyanStore();

type WorkbenchTab =
  | 'settings'
  | 'papers'
  | 'roster'
  | 'omr'
  | 'workspace'
  | 'config'
  | 'trial'
  | 'results'
  | 'analytics';
/** 页签与路由 `?tab=` 双向同步（合法值白名单；其它值忽略并回退默认）。 */
const WORKBENCH_TABS: readonly WorkbenchTab[] = [
  'settings',
  'papers',
  'roster',
  'omr',
  'workspace',
  'config',
  'trial',
  'results',
  'analytics',
];
const WORKBENCH_TAB_ITEMS: Array<{
  key: WorkbenchTab;
  label: string;
  title: string;
}> = [
  { key: 'settings', label: '设置', title: '项目设置与考试上下文' },
  { key: 'papers', label: '答卷', title: '导入与管理答卷' },
  { key: 'roster', label: '名册', title: '名册识别与身份区框选' },
  { key: 'omr', label: '选择题', title: '选择题批阅与复核' },
  { key: 'workspace', label: '主观题', title: '主观题框选与题号识别' },
  { key: 'config', label: '细则', title: '评分细则与阅卷助手' },
  { key: 'trial', label: '试阅', title: '抽样试阅与校准' },
  { key: 'results', label: '复核', title: '结果复核与标杆例卷' },
  { key: 'analytics', label: '统计', title: '统计分析与导出' },
];
const topBarMounted = ref(false);
const rosterSideCollapsed = ref(false);
function parseWorkbenchTab(raw: unknown): WorkbenchTab | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' &&
    (WORKBENCH_TABS as readonly string[]).includes(value)
    ? (value as WorkbenchTab)
    : null;
}
/** 当前路由 `?tab=` 对应的合法页签（无/非法返回 null）。 */
function routeTab(): WorkbenchTab | null {
  return parseWorkbenchTab(route.query.tab);
}
/**
 * 当前是否仍停留在工作台路由上。
 * 离开工作台（如跳 `/projects`、`/models`、`/settings`）时 route 会先变化、组件稍后才卸载；
 * 页签同步 watcher 必须据此跳过，避免在离开过程中把用户又 replace 回工作台。
 */
function isWorkbenchRoute(): boolean {
  return (
    route.name === 'workbench' ||
    route.path === '/workbench' ||
    route.path.startsWith('/workbench/')
  );
}
/** 主观题框选页工具：只保留题号区 / 主观题区；身份区在「名册识别」，客观题在「选择题批阅」。 */
type WorkbenchTool = 'qid' | 'question';
/** 名册识别页的身份区画布固定使用身份工具（不进主观题工具切换）。 */
const identityTool: 'identity' = 'identity';
/**
 * 识别类功能的即用即选模型（第七轮）：名册身份区 / 主观题框选共用。
 * 一次同时绑定 `vision`（区域/身份识别）与 `omr_qid`（题号定位），选中即对下一次调用生效。
 */
const recognitionRoles: ModelRole[] = ['vision', 'omr_qid'];

/**
 * 第十四轮：识别模型下拉的“功能关系”锁定。
 *
 * - 识别方式 = 本地 PaddleOCR-VL-1.8：
 *   身份区、主观题答题区域都由本地引擎识别；所有「识别模型」下拉置灰，
 *   文案「使用本地PaddleOCR引擎」。机读/定位模型（OMR 定位/手写表）不属于
 *   这条本地 OCR 通道，仍由自己的下拉选择。
 * - 批阅模式 = 单次调用（识别+判分合并）：
 *   主观题答题区域的识别与判分由判分模型一次完成，因此「主观题框选」与
 *   「抽样试阅」的识别模型置灰，文案「与判分同步进行」。
 *   但名册页的身份区识别是独立任务（仍走视觉模型），单次调用并不会把它合并
 *   给判分模型，故身份识别模型保持可选，并改名为「身份识别模型」避免误解。
 */
const recognitionLock = computed<{
  scope: 'none' | 'all' | 'merged';
  text: string;
}>(() => {
  if (String(configDraft.value.recognitionEngine) === 'local') {
    return { scope: 'all', text: '使用本地PaddleOCR引擎' };
  }
  if (String(configDraft.value.passMode) === 'single') {
    return { scope: 'merged', text: '与判分同步进行' };
  }
  return { scope: 'none', text: '' };
});
const identityRecognitionHint = computed(() => {
  if (String(configDraft.value.passMode) === 'single') {
    return '身份区/题号识别是独立任务，不随单次调用合并，仍使用此处的视觉/机读模型；主观题答题区域已由判分模型同步完成。';
  }
  return '';
});
const trialModelHint = computed(() => {
  if (recognitionLock.value.scope === 'all') {
    return '当前为本地 PaddleOCR-VL-1.8：识别由本地引擎完成；判分仍由判分模型负责。';
  }
  if (recognitionLock.value.scope === 'merged') {
    return '当前为单次调用：主观题答题区域的识别+判分由判分模型一次完成，识别模型不再参与。';
  }
  return '试阅与正式批阅共用判分模型；两遍判分时识别先用识别模型抄录，判分用判分模型。';
});
/** 身份区框选在「名册识别」页签内，与主观题框选分离。 */
type PendingQidBox = {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
};

// 初始页签：优先恢复 `?tab=`（来自阅卷项目卡片 / 上次位置 / 侧栏快捷入口），否则默认「名册识别」。
const activeTab = ref<WorkbenchTab>(routeTab() ?? 'roster');
const selectedPaperId = ref('');
const pageIndex = ref(0);
// 主观题框选页：无题目时默认题号区（先批量识别题号），已有题目时默认主观题区。
const activeTool = ref<WorkbenchTool>('qid');
const activeQid = ref('');
const configDraft = ref<WenyanExamConfigInput>(emptyWenyanConfigInput());
const configDirty = ref(false);
// ---- 材料映射校验状态（ExamConfigEditor 上报）：非法 JSON 时禁用/拦截保存，避免静默丢输入 ----
const materialsInvalid = ref(false);
const materialsError = ref('');
// ---- 第八轮：可拖拽侧栏宽度（localStorage 持久化；默认值保持原样式） ----
function defaultRubricSideWidth(): number {
  const viewport = typeof window !== 'undefined' ? window.innerWidth : 1467;
  if (viewport <= 1240) {
    return 310;
  }
  if (viewport <= 1400) {
    return 340;
  }
  return 380;
}
const identitySideWidth = ref(
  readStoredWidth({
    storageKey: 'neuromark.identity.sideWidth',
    defaultWidth: 300,
    min: 280,
    max: 520,
  }),
);
const paperPanelWidth = ref(
  readStoredWidth({
    storageKey: 'neuromark.paper.panelWidth',
    defaultWidth: 212,
    min: 180,
    max: 360,
  }),
);
const regionPanelWidth = ref(
  readStoredWidth({
    storageKey: 'neuromark.region.panelWidth',
    defaultWidth: 268,
    min: 220,
    max: 420,
  }),
);
const rubricSideWidth = ref(
  readStoredWidth({
    storageKey: 'neuromark.rubric.sideWidth',
    defaultWidth: defaultRubricSideWidth(),
    min: 280,
    max: 520,
  }),
);
// ---- 评分细则：chat 主栏 + 评分细则副栏（第九轮：考试上下文已迁到「项目设置」，副栏只保留题目与细则） ----
const rubricSideCollapsed = ref(false);
/** 应用讨论建议后要高亮/滚动的题号；ExamConfigEditor 负责滚动。 */
const highlightQid = ref('');
let highlightTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleHighlightClear(): void {
  if (highlightTimer) {
    clearTimeout(highlightTimer);
  }
  highlightTimer = setTimeout(() => {
    highlightQid.value = '';
    highlightTimer = null;
  }, 7000);
}
const omrDraft = ref<WenyanOmrConfigInput>(emptyOmrConfigInput());
const omrDirty = ref(false);
const locatingOmr = ref(false);
/** 正在单块重新定位的块序号（null 表示没有单块定位在进行）。 */
const locatingOmrBlockIndex = ref<number | null>(null);
/** 第十轮：自动定位单次调用的 operationId（用于停止本次定位）。 */
const omrLocateOpId = ref('');
/** 第十轮：AI 生成细则单次调用的 operationId（用于停止本次生成）。 */
const rubricGenOpId = ref('');
const stoppingRubricGen = ref(false);
/** 手动网格「预览 / 调格」弹窗当前打开的块序号（null 表示关闭）。 */
const tuneOmrBlockIndex = ref<number | null>(null);
/** 客观题画布是否叠加手动网格（默认开；仅旧机读卡脚本保留使用）。 */
const showOmrGrid = ref(true);
const activeOmrBlockIndex = ref<number | null>(null);
/** 新画的客观题块使用的作答方式；选中已有块时同步为该块的 mode。 */
const activeOmrBlockMode = ref<WenyanOmrMode>('bubble');
/** 每块“每列题量”输入框的本地草稿（允许输入过程中的暂时不合法文本）。 */
const omrColumnDraft = ref<Record<string, string>>({});
const initializing = ref(true);
const showCreateModal = ref(false);
const showImportModal = ref(false);
const showPaperManager = ref(false);
const creatingProject = ref(false);
const importing = ref(false);
const refreshing = ref(false);
const deletingRegionId = ref('');
const deletingProject = ref(false);
const analyticsRefreshKey = ref(0);
const detectingQids = ref(false);
/** 第十轮：题号识别单次调用的停止操作 ID。 */
const qidDetectOpId = ref('');
const showQidModal = ref(false);
const savingQidRows = ref(false);
const qidResult = ref<WenyanQidDetectionResult | null>(null);
const qidRows = ref<
  Array<{
    raw: string;
    points: number;
    checked: boolean;
    disabled: boolean;
    pending: boolean;
    isParent: boolean;
    score: number | null;
    conflict: string;
  }>
>([]);
/** 当前页待批量识别的题号框（只在画布上标记，不落库、不调用模型）。 */
const pendingQidBoxes = ref<PendingQidBox[]>([]);
/** 画完/删除区域时是否自动把整套区域复制到全部答卷。 */
const autoApplyRegions = ref(true);
const applyingRegionsToAll = ref(false);
const recognizingIdentityPaperId = ref('');
// 第十轮：身份批量识别已改为任务（kind='identity'）；`recognizingAllIdentities` 由任务状态派生，见下方 computed。
const identityBatchSummary = ref('');
/** 每份答卷最近一次身份读取失败的提示（成功或重新识别时清除）。 */
const identityErrors = ref<Record<string, string>>({});
/** 第十轮：任务操作统一忙碌态（暂停/取消/读取继续信息/继续/重批），用于按钮禁用防抖。 */
const taskActionBusy = ref(false);
/** 读取 `getResumeInfo` 期间（用于头部「继续批阅」loading）。 */
const resumeInfoLoading = ref(false);
/** 继续前变更确认弹窗。 */
const resumeDialogShow = ref(false);
const resumeDialogInfo = ref<WenyanResumeInfo | null>(null);
/** 身份任务运行期间抓取的逐份项快照（任务终态后用于失败原因/标记兜底）。 */
const identityTaskItemsSnapshot = ref<WenyanJobItem[]>([]);
/** 本会话内观察到处于活动态 / 可继续态的身份任务 id（避免启动时把历史已完成任务当成本轮完成弹提示）。 */
let identityJobSeenActive = '';
let identityJobObserved = '';
let lastIdentityTerminalKey = '';
let suppressConfigDirty = false;
let suppressOmrDirty = false;
let suppressLeaveGuard = false;

function emptyOmrConfigInput(): WenyanOmrConfigInput {
  return {
    enabled: false,
    questionCount: 15,
    optionCount: 4,
    scores: Array.from({ length: 15 }, () => 2),
    answerKey: '',
    modes: Array.from({ length: 15 }, () => 'single' as const),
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
    ruleOverrides: [],
    mode: 'bubble',
    alignEnabled: false,
    alignMinCorrelation: 0.85,
    alignMaxSide: 1600,
    alignMotion: 'affine',
  };
}

function cloneOmrInput(value: WenyanOmrConfigInput): WenyanOmrConfigInput {
  return JSON.parse(JSON.stringify(value)) as WenyanOmrConfigInput;
}

function errorText(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message?: unknown }).message ?? error);
  }
  return String(error);
}

function cloneConfigInput(value: WenyanExamConfigInput): WenyanExamConfigInput {
  return JSON.parse(JSON.stringify(value)) as WenyanExamConfigInput;
}

function routeProjectId(): string {
  const raw = route.params.projectId;
  return Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '');
}

/** 保留现有 query（如其它页面带入的参数），按需写入/保留页签。 */
function workbenchQuery(tab?: WorkbenchTab): LocationQueryRaw {
  const query: LocationQueryRaw = { ...route.query };
  if (tab) {
    query.tab = tab;
  }
  return query;
}

const projectOptions = computed(() =>
  projectsStore.projects.map((project) => ({
    label: project.name,
    value: project.id,
  })),
);

const currentProject = computed(
  () =>
    projectsStore.projects.find((project) => project.id === wenyan.projectId) ??
    (projectsStore.detail?.project.id === wenyan.projectId
      ? projectsStore.detail.project
      : null),
);

const papers = computed<PaperRecord[]>(
  () => projectsStore.detail?.originals ?? [],
);
/** 「管理答卷」弹窗所需的最小答卷信息（与 PaperManagerModal 的 papers prop 对齐）。 */
const paperManagerItems = computed(() =>
  papers.value.map((paper) => ({
    id: paper.id,
    paperCode: paper.paperCode,
    pageCount:
      paper.pageCount || paper.originalPages?.length || 0,
  })),
);
/** 当前答卷/页码的本地持久化（按项目隔离）：`gradeflow.workbench.<projectId>`。 */
const WORKBENCH_SELECTION_KEY_PREFIX = 'gradeflow.workbench.';
type StoredWorkbenchSelection = { paperId: string; pageIndex: number };
function workbenchSelectionKey(projectId: string): string {
  return `${WORKBENCH_SELECTION_KEY_PREFIX}${projectId}`;
}
/**
 * 选中状态同时写入 localStorage 与 sessionStorage（同 key）：
 * - localStorage：关闭/重开应用后仍恢复上次阅卷位置（跨会话记忆）；
 * - sessionStorage：兼容“本会话内返回恢复”的旧约定（刷新/切换页面保留）。
 * 读取时优先 localStorage，其次 sessionStorage；两者都不可用时静默降级。
 */
function readSelectionRaw(key: string): string | null {
  try {
    if (typeof localStorage !== 'undefined') {
      const value = localStorage.getItem(key);
      if (value) {
        return value;
      }
    }
  } catch {
    // ignore
  }
  try {
    if (typeof sessionStorage !== 'undefined') {
      return sessionStorage.getItem(key);
    }
  } catch {
    // ignore
  }
  return null;
}
function writeSelectionRaw(key: string, raw: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, raw);
    }
  } catch {
    // ignore
  }
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(key, raw);
    }
  } catch {
    // ignore
  }
}
function readStoredSelection(projectId: string): StoredWorkbenchSelection | null {
  if (!projectId) {
    return null;
  }
  try {
    const raw = readSelectionRaw(workbenchSelectionKey(projectId));
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<StoredWorkbenchSelection> | null;
    if (!parsed || typeof parsed.paperId !== 'string' || !parsed.paperId) {
      return null;
    }
    const page = Number(parsed.pageIndex);
    return {
      paperId: parsed.paperId,
      pageIndex: Number.isFinite(page) ? Math.floor(page) : 0,
    };
  } catch {
    return null;
  }
}
function writeStoredSelection(
  projectId: string,
  selection: StoredWorkbenchSelection,
): void {
  if (!projectId) {
    return;
  }
  writeSelectionRaw(workbenchSelectionKey(projectId), JSON.stringify(selection));
}
/**
 * 校验页码是否落在当前答卷实际页数范围内（0 基）；非法/越界回退第 0 页。
 * 持久化恢复与刷新后校验共用，保证 `pageIndex` 永远指向存在的页。
 */
function normalizePageIndex(
  paper: PaperRecord | null | undefined,
  value: number,
): number {
  const count = paper?.originalPages?.length ?? 0;
  const index = Number.isFinite(value) ? Math.floor(value) : 0;
  return index >= 0 && index < count ? index : 0;
}
const selectedPaper = computed(
  () => papers.value.find((paper) => paper.id === selectedPaperId.value) ?? null,
);
const pages = computed(() => selectedPaper.value?.originalPages ?? []);
const currentPage = computed(() => pages.value[pageIndex.value] ?? null);

// 不再做扫描/对齐：始终直接使用导入的原始答卷图片。
const currentImageSrc = computed(() => {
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

const allRegions = computed<WenyanRegion[]>(() => wenyan.state?.regions ?? []);
const paperRegions = computed(() =>
  allRegions.value
    .filter((region) => region.paperId === selectedPaperId.value)
    .sort(
      (left, right) =>
        left.pageIndex - right.pageIndex || left.sortOrder - right.sortOrder,
    ),
);
const currentRegions = computed(() =>
  paperRegions.value.filter((region) => region.pageIndex === pageIndex.value),
);
const identityRegionCount = computed(
  () => paperRegions.value.filter((region) => region.kind === 'identity').length,
);
/** 当前答卷的身份区（名册识别页右侧列表用）。 */
const identityRegionsForSelected = computed(() =>
  paperRegions.value.filter((region) => region.kind === 'identity'),
);
/** 当前答卷的主观题区（主观题框选页右侧列表用；身份区在名册识别页维护）。 */
const subjectiveRegionsForSelected = computed(() =>
  paperRegions.value.filter((region) => region.kind === 'question'),
);
/** 当前答卷主观题区覆盖的不同题号数。 */
const subjectiveQidCount = computed(
  () => new Set(subjectiveRegionsForSelected.value.map((region) => region.qid)).size,
);
/** 当前答卷在答卷列表中的序号（0 基；未选中时为 -1）。 */
const identityPaperIndex = computed(() =>
  papers.value.findIndex((paper) => paper.id === selectedPaperId.value),
);

// ---- 名册 / 身份读取 / 区域覆盖 ----
const identityReads = computed<WenyanIdentityRead[]>(
  () => wenyan.state?.identityReads ?? [],
);
const rosterStudents = computed(() => wenyan.state?.roster?.students ?? []);
const hasRoster = computed(() => rosterStudents.value.length > 0);
const currentIdentityRead = computed<WenyanIdentityRead | null>(() => {
  return (
    identityReads.value.find((read) => read.paperId === selectedPaperId.value) ??
    null
  );
});
const currentIdentityError = computed(
  () => identityErrors.value[selectedPaperId.value] ?? '',
);
const hasIdentityRegionForSelected = computed(() =>
  paperRegions.value.some((region) => region.kind === 'identity'),
);
const identityPaperIds = computed(() =>
  papers.value
    .filter((paper) =>
      allRegions.value.some(
        (region) =>
          region.paperId === paper.id && region.kind === 'identity',
      ),
    )
    .map((paper) => paper.id),
);
const identityPaperCount = computed(() => identityPaperIds.value.length);
const identityReadPaperIdSet = computed(
  () => new Set(identityReads.value.map((read) => read.paperId)),
);
/** 已画身份区的答卷中，已有身份读数的份数。 */
const identityDoneCount = computed(
  () =>
    identityPaperIds.value.filter((paperId) =>
      identityReadPaperIdSet.value.has(paperId),
    ).length,
);
/** 还有已画身份区的答卷未读取 → 流程条/身份卡提示批量识别。 */
const identityNeedsBatch = computed(
  () =>
    identityPaperIds.value.length > 0 &&
    identityDoneCount.value < identityPaperIds.value.length,
);
const regionCoverage = computed(() => {
  let covered = 0;
  let questionCovered = 0;
  let identityCovered = 0;
  for (const paper of papers.value) {
    const list = allRegions.value.filter(
      (region) => region.paperId === paper.id,
    );
    if (list.some((region) => region.kind === 'question')) {
      questionCovered += 1;
    }
    if (list.some((region) => region.kind === 'identity')) {
      identityCovered += 1;
    }
    if (list.length) {
      covered += 1;
    }
  }
  return {
    total: papers.value.length,
    covered,
    questionCovered,
    identityCovered,
  };
});
/**
 * “应用到全部答卷”的源答卷：名册识别页优先身份区、主观题框选页优先主观题区；
 * 优先当前答卷，其次第一份已有对应区域的答卷，最后回退任意区域。
 */
const applySourcePaperId = computed(() => {
  const wantKind: WenyanRegion['kind'] =
    activeTab.value === 'roster' ? 'identity' : 'question';
  if (
    selectedPaperId.value &&
    paperRegions.value.some((region) => region.kind === wantKind)
  ) {
    return selectedPaperId.value;
  }
  const firstWithKind = papers.value.find((paper) =>
    allRegions.value.some(
      (region) => region.paperId === paper.id && region.kind === wantKind,
    ),
  );
  if (firstWithKind) {
    return firstWithKind.id;
  }
  if (selectedPaperId.value && paperRegions.value.length) {
    return selectedPaperId.value;
  }
  const firstWithAny = papers.value.find((paper) =>
    allRegions.value.some((region) => region.paperId === paper.id),
  );
  return firstWithAny?.id ?? selectedPaperId.value;
});
const applySourceLabel = computed(() => {
  const paper = papers.value.find((item) => item.id === applySourcePaperId.value);
  return paper?.paperCode ?? '当前答卷';
});
const currentPaperPageLabel = computed(() =>
  selectedPaper.value
    ? `${selectedPaper.value.paperCode} · 第 ${pageIndex.value + 1} 页`
    : '',
);

function identityReadForPaper(paperId: string): WenyanIdentityRead | null {
  return identityReads.value.find((read) => read.paperId === paperId) ?? null;
}

function identityStatusType(
  status: string,
  linked = false,
): 'success' | 'warning' | 'error' | 'default' {
  if (status === '学号匹配' || status === '已关联' || status === '姓名匹配') {
    return 'success';
  }
  // 学号/姓名自动命中但有 OCR 差异：未关联时 warning，已关联后 success。
  if (status.startsWith('学号匹配·') || status.startsWith('姓名匹配·')) {
    return linked ? 'success' : 'warning';
  }
  if (linked) {
    return 'success';
  }
  if (!status || status === '未识别') {
    return 'default';
  }
  if (status === '未匹配' || status === '姓名或班级不符') {
    return 'error';
  }
  return 'warning';
}

function paperIdentitySummary(
  paperId: string,
): {
  name: string;
  state: string;
  type: 'success' | 'warning' | 'error' | 'default';
  linked: boolean;
} | null {
  const read = identityReadForPaper(paperId);
  if (read) {
    // 后端仅在已写入名册关联（linked）时状态为“已关联”；“姓名或班级不符”等
    // 状态虽可能带 matchedStudent*（仅作参考对象），不能当成已关联。
    const linked = Boolean(read.linked);
    const linkedName = linked
      ? [
          read.matchedStudentName || read.studentName,
          read.matchedStudentId || read.studentId,
        ]
          .filter(Boolean)
          .join(' · ')
      : '';
    const name = linked
      ? linkedName || '已关联'
      : [read.studentName, read.studentId].filter(Boolean).join(' · ') ||
        '未识别到';
    return {
      name,
      state: linked ? '已关联' : read.status || '待匹配',
      type: identityStatusType(read.status, linked),
      linked,
    };
  }
  // 兼容旧项目：名册预览已关联但尚无身份读数时，仍展示关联结果。
  const row = wenyan.state?.roster?.preview?.rows?.find(
    (item) => item.paperId === paperId,
  );
  if (row?.linked) {
    return {
      name:
        [row.current.studentName, row.current.studentId]
          .filter(Boolean)
          .join(' · ') || '已关联',
      state: '已关联',
      type: 'success',
      linked: true,
    };
  }
  return null;
}

const paperIdentityMap = computed<
  Record<string, ReturnType<typeof paperIdentitySummary>>
>(() => {
  const map: Record<string, ReturnType<typeof paperIdentitySummary>> = {};
  for (const paper of papers.value) {
    map[paper.id] = paperIdentitySummary(paper.id);
  }
  return map;
});

/** 名册识别页的答卷下拉选项：第 N/总数 份 · code · 身份摘要。 */
const identityPaperOptions = computed(() => {
  const total = papers.value.length;
  return papers.value.map((paper, index) => {
    const info = paperIdentityMap.value[paper.id];
    const suffix = info ? `${info.name} ${info.state}` : '身份待识别';
    return {
      label: `第 ${index + 1}/${total} 份 · ${paper.paperCode} · ${suffix}`,
      value: paper.id,
    };
  });
});

const questionLabels = computed<Record<string, string>>(() => {
  const map: Record<string, string> = {};
  for (const question of configDraft.value.questions) {
    const id = String(question.id);
    map[id] = question.label?.trim() || `第 ${id} 题`;
  }
  return map;
});

const qidOptions = computed(() =>
  configDraft.value.questions.map((question) => {
    const id = String(question.id);
    const label = question.label?.trim();
    return {
      label: label ? `${id} · ${label}` : `第 ${id} 题`,
      value: id,
    };
  }),
);

const activeJob = computed(() => wenyan.state?.activeJob ?? null);
/** 第十轮：可继续任务（暂停/中断/部分失败/失败）；与 activeJob 互斥展示。 */
const resumableJob = computed<WenyanGradingJob | null>(
  () => wenyan.state?.resumableJob ?? null,
);
/** 当前任务条展示的任务：进行中优先，其次可继续任务。 */
const currentTaskJob = computed<WenyanGradingJob | null>(
  () => activeJob.value ?? resumableJob.value,
);
const latestJob = computed<WenyanGradingJob | null>(
  () =>
    activeJob.value ??
    resumableJob.value ??
    wenyan.state?.recentJobs[0] ??
    null,
);
/** 当前任务逐份检查点（state.taskItems）。 */
const taskItems = computed<WenyanJobItem[]>(() => wenyan.taskItems ?? []);
/** 每份答卷的本轮任务标记：paperId → { mark, label, stage, error }。 */
const taskMarks = computed<Record<string, TaskMarkInfo>>(() =>
  buildTaskMarkMap(taskItems.value, currentTaskJob.value),
);
function paperTaskMark(paperId: string): TaskMarkInfo | null {
  return taskMarks.value[paperId] ?? null;
}
/** 当前身份卡上的本轮任务标记（当前选中答卷）。 */
const identityTaskMark = computed<TaskMarkInfo | null>(() => {
  if (!selectedPaperId.value) {
    return null;
  }
  return taskMarks.value[selectedPaperId.value] ?? null;
});
const identityActiveJob = computed<WenyanGradingJob | null>(() =>
  activeJob.value?.kind === 'identity' ? activeJob.value : null,
);
const identityResumableJob = computed<WenyanGradingJob | null>(() =>
  resumableJob.value?.kind === 'identity' ? resumableJob.value : null,
);
const identityTaskJob = computed<WenyanGradingJob | null>(
  () => identityActiveJob.value ?? identityResumableJob.value,
);
/**
 * 最近的身份任务：优先 active/resumable；任务刚结束（activeJob/resumableJob 均为空）时
 * 从 recentJobs[0] 取终态对象，用于汇总本轮结果与失败原因。
 */
const latestIdentityJob = computed<WenyanGradingJob | null>(() => {
  const direct = identityTaskJob.value;
  if (direct) {
    return direct;
  }
  const recent = wenyan.state?.recentJobs?.[0] ?? null;
  return recent?.kind === 'identity' ? recent : null;
});
/** 身份批量识别运行中（由任务状态派生，替代旧本地布尔锁）。 */
const recognizingAllIdentities = computed(() => Boolean(identityActiveJob.value));
/** 身份任务「剩余份数」= 未完成（待续 + 失败，继续时都会重试）。 */
const identityTaskRemaining = computed(() => {
  const job = identityTaskJob.value;
  return job ? Math.max(0, job.total - job.completed) : 0;
});
const identityTaskBusy = computed(
  () => taskActionBusy.value || wenyan.starting || wenyan.cancelling,
);
/** 运行中的身份识别：暂停/完成当前份后暂停按钮是否禁用（正在暂停/继续/取消时禁用防抖）。 */
const identityPauseDisabled = computed(() => {
  const job = identityActiveJob.value;
  return (
    identityTaskBusy.value ||
    !job ||
    ['pausing', 'cancelling', 'resuming'].includes(job.status)
  );
});
/** 身份批量识别区域提示文案：运行中显示进度，可继续时提示剩余，空闲时沿用旧提示。 */
const identityBatchHint = computed(() => {
  const active = identityActiveJob.value;
  if (active) {
    return `正在批量识别身份：已完成 ${active.completed} / 共 ${active.total} 份；可暂停，暂停后已完成份会保留。`;
  }
  const resumable = identityResumableJob.value;
  if (resumable) {
    return `上次身份识别${taskStatusText(resumable)}：已完成 ${resumable.completed} / 共 ${resumable.total} 份，剩余 ${identityTaskRemaining.value} 份；继续只处理剩余 / 失败份。`;
  }
  if (!hasRoster.value) {
    return '导入名册后可批量识别身份。';
  }
  if (!identityPaperCount.value) {
    return '先画身份区并套用到全部答卷，再批量识别。';
  }
  return `已读取 ${identityDoneCount.value} / ${identityPaperCount.value} 份；40 份本地 OCR 可能需要 10–30 秒。`;
});
/** 可继续的正式批阅/试阅任务（头部「开始批阅」变「继续批阅」并走继续流程）。 */
const resumableGradingJob = computed<WenyanGradingJob | null>(() => {
  const job = resumableJob.value;
  return job && (job.kind === 'grading' || job.kind === 'trial') ? job : null;
});
/** 可继续的其它类型任务（身份识别/选择题批改）：点头部「开始批阅」只提示。 */
const resumableOtherJob = computed<WenyanGradingJob | null>(() =>
  resumableJob.value && !resumableGradingJob.value ? resumableJob.value : null,
);
const startGradingLabel = computed(() =>
  resumableGradingJob.value ? '继续批阅' : '开始批阅',
);
const taskDockBusy = computed(
  () =>
    taskActionBusy.value ||
    wenyan.starting ||
    wenyan.cancelling ||
    resumeInfoLoading.value,
);
const resumeDialogBusy = computed(
  () => taskActionBusy.value || wenyan.starting,
);

const gradablePaperCount = computed(() => {
  const qids = new Set(
    configDraft.value.questions.map((question) => String(question.id)),
  );
  return papers.value.filter((paper) =>
    allRegions.value.some(
      (region) =>
        region.paperId === paper.id &&
        region.kind === 'question' &&
        qids.has(region.qid),
    ),
  ).length;
});

const subjectiveReady = computed(
  () =>
    configDraft.value.questions.length > 0 && gradablePaperCount.value > 0,
);
// 客观题分区/配置由「选择题批阅」页签（OmrWorkspace）维护并自动保存；
// 这里以 store 最新状态为准，避免用 workbench 镜像草稿判断或覆盖。
const omrReady = computed(() => {
  const omr = wenyan.state?.omr;
  return Boolean(omr?.enabled) && (omr?.regions?.length ?? 0) > 0;
});
const omrMissingRegion = computed(() => {
  const omr = wenyan.state?.omr;
  return Boolean(omr?.enabled) && (omr?.regions?.length ?? 0) === 0;
});
/** 名册面板“下一步：去框选答题区域”：滚动到本页下方的身份区画布（身份区在「名册识别」内）。 */
async function handleGoWorkspace(): Promise<void> {
  activeTab.value = 'roster';
  await nextTick();
  document
    .querySelector('.identity-workspace')
    ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/** 回到名册区域（导入/选择名册与核对表在身份区上方）。 */
async function scrollToRosterPanel(): Promise<void> {
  activeTab.value = 'roster';
  await nextTick();
  document
    .querySelector('.roster-panel')
    ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/** 滚动到身份区画布（身份工具在名册识别页固定启用）。 */
async function scrollToIdentityCanvas(): Promise<void> {
  activeTab.value = 'roster';
  await nextTick();
  document
    .querySelector('.identity-canvas')
    ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/** 名册识别页：上一份 / 下一份答卷。 */
function stepPaper(delta: number): void {
  const list = papers.value;
  if (!list.length) {
    return;
  }
  const current = list.findIndex((paper) => paper.id === selectedPaperId.value);
  const base = current < 0 ? 0 : current;
  const next = Math.min(list.length - 1, Math.max(0, base + delta));
  const target = list[next];
  if (target) {
    selectPaper(target.id);
  }
}

const aiQuestionIds = computed(() =>
  configDraft.value.questions
    .filter((question) => question.type === 'ai')
    .map((question) => String(question.id)),
);
const expectObjectiveQuestions = computed(() =>
  configDraft.value.questions.some(
    (question) => question.type !== 'ai' && question.type !== 'manual',
  ),
);
const expectSubjectiveQuestions = computed(() =>
  configDraft.value.questions.some(
    (question) => question.type === 'ai' || question.type === 'manual',
  ),
);
const currentOmrBlocks = computed(() =>
  omrDraft.value.regions
    .map((block, index) => ({ block, index }))
    .filter(({ block }) => block.pageIndex === pageIndex.value)
    .map(({ block, index }) => ({
      x: block.x,
      y: block.y,
      width: block.width,
      height: block.height,
      label: `客观题块 ${index + 1}`,
      locatedBoxes: block.locatedBoxes ?? null,
      questionCount: block.questionCount ?? 1,
      columns: block.columns,
      // 传入已解析的选项数（块自身优先，回退全局默认），保证画布网格与采样一致。
      optionCount: resolveOmrOptionCount(block, omrDraft.value.optionCount),
      columnCounts: block.columnCounts,
      labelRatio: block.labelRatio,
      topSkip: block.topSkip,
      bottomSkip: block.bottomSkip,
      gapRatio: block.gapRatio,
      mode: omrBlockMode(block),
      layout: omrDraft.value.layout,
      active: index === activeOmrBlockIndex.value,
      blockIndex: index,
    })),
);
/** 是否存在需要填涂版式/选项框定位的机读填涂块。 */
const hasBubbleBlocks = computed(() =>
  omrDraft.value.regions.length
    ? omrDraft.value.regions.some((block) => omrBlockMode(block) === 'bubble')
    : omrDraft.value.mode === 'bubble',
);
const omrBlockRanges = computed(() => {
  let used = 0;
  return omrDraft.value.regions.map((block, index) => {
    const count = Math.max(1, Math.round(Number(block.questionCount) || 1));
    const range = {
      index,
      start: used + 1,
      end: used + count,
      count,
      block,
    };
    used += count;
    return range;
  });
});
const omrBlockQuestionSum = computed(() =>
  omrBlockRanges.value.reduce((sum, range) => sum + range.count, 0),
);
const omrBlockQuestionDiff = computed(
  () => omrBlockQuestionSum.value - omrDraft.value.questionCount,
);
/** 可自动定位的填涂块：机读填涂且非异形分栏（手写块与异形块跳过定位）。 */
const locatableOmrBlocks = computed(() =>
  omrDraft.value.regions.filter(
    (block) => omrBlockMode(block) === 'bubble' && !block.columnCounts?.length,
  ),
);
const locatedCoverage = computed(() => {
  const blocks = omrDraft.value.regions;
  if (!blocks.length) {
    return null;
  }
  let valid = 0;
  let total = 0;
  let locatedBlocks = 0;
  let completeBlocks = 0;
  let locatableBlocks = 0;
  let skippedBlocks = 0;
  for (const block of blocks) {
    if (omrBlockMode(block) === 'hand' || block.columnCounts?.length) {
      skippedBlocks += 1;
      continue;
    }
    locatableBlocks += 1;
    const located = omrBlockLocated(block);
    valid += located.valid;
    total += located.total;
    if (located.valid > 0) {
      locatedBlocks += 1;
    }
    if (located.complete) {
      completeBlocks += 1;
    }
  }
  return {
    valid,
    total,
    locatedBlocks,
    completeBlocks,
    locatableBlocks,
    skippedBlocks,
    blocks: blocks.length,
    percent: total > 0 ? Math.round((valid / total) * 100) : 0,
    complete: total > 0 && valid === total,
  };
});
const locatedSummaryText = computed(() => {
  const coverage = locatedCoverage.value;
  if (!coverage) {
    return '还没有客观题块。';
  }
  if (coverage.locatableBlocks === 0) {
    return '没有可自动定位的填涂块（异形 / 手写跳过）。';
  }
  const skipped =
    coverage.skippedBlocks > 0 ? ` · 另有 ${coverage.skippedBlocks} 块跳过` : '';
  if (coverage.complete) {
    return `已完整定位 ${coverage.completeBlocks}/${coverage.locatableBlocks} 块 · ${coverage.valid}/${coverage.total} 框；用定位框${skipped}。`;
  }
  return `已定位 ${coverage.locatedBlocks}/${coverage.locatableBlocks} 块 · ${coverage.valid}/${coverage.total} 框；未完整块回退手动网格${skipped}。`;
});
const hasLocatedBoxes = computed(() =>
  omrDraft.value.regions.some((block) => omrBlockLocated(block).valid > 0),
);
const globalLocateTitle = computed(() => {
  if (!wenyan.projectId) {
    return '';
  }
  if (!selectedPaper.value) {
    return '先选择一份答卷作为定位底图';
  }
  if (!omrDraft.value.regions.length) {
    return '先框选客观题区域';
  }
  if (!locatableOmrBlocks.value.length) {
    return '没有可自动定位的填涂块（异形 / 手写跳过）';
  }
  if (activeJob.value) {
    return '批阅中，暂不能定位';
  }
  if (locatingOmr.value || locatingOmrBlockIndex.value !== null) {
    return '正在定位…';
  }
  if (wenyan.savingConfig) {
    return '正在保存机读配置…';
  }
  return '为等宽填涂块自动定位选项框；异形 / 手写跳过';
});
const canLocateOmr = computed(
  () =>
    Boolean(wenyan.projectId) &&
    Boolean(selectedPaper.value) &&
    locatableOmrBlocks.value.length > 0 &&
    !locatingOmr.value &&
    locatingOmrBlockIndex.value === null &&
    !wenyan.savingConfig &&
    !activeJob.value,
);
const omrResults = computed(() => wenyan.state?.omrResults ?? []);

const canStartGrading = computed(
  () =>
    Boolean(wenyan.projectId) &&
    !initializing.value &&
    !activeJob.value &&
    !importing.value &&
    !wenyan.starting &&
    !locatingOmr.value &&
    (Boolean(resumableJob.value) ||
      (!omrMissingRegion.value &&
        (subjectiveReady.value || omrReady.value))),
);

const startDisabledReason = computed(() => {
  if (!wenyan.projectId) {
    return '请先选择考试项目';
  }
  if (activeJob.value) {
    return `当前已有${jobKindLabel(activeJob.value.kind)}任务进行中，请等待完成或先暂停/取消`;
  }
  if (importing.value) {
    return '正在导入答卷，请稍候';
  }
  if (resumableGradingJob.value) {
    return '继续未完成的批阅/试阅任务（沿用任务开始时的配置快照，或按新配置重新批阅全部）';
  }
  if (resumableOtherJob.value) {
    return `当前有未完成的${jobKindLabel(resumableOtherJob.value.kind)}任务，请先在任务条继续或放弃`;
  }
  if (omrMissingRegion.value) {
    return '已启用机读：先到「选择题批阅」新增分区并框选客观题区域';
  }
  if (!subjectiveReady.value && !omrReady.value) {
    return '请先在「评分细则」加题，或在「选择题批阅」启用客观题并分区';
  }
  return '';
});

/** 任务类型标签：批阅 / 试阅 / 选择题批改 / 身份识别。 */
function jobKindLabel(kind: WenyanGradingJob['kind'] | string | null | undefined): string {
  switch (kind) {
    case 'trial':
      return '试阅';
    case 'omr':
      return '选择题批改';
    case 'identity':
      return '身份识别';
    case 'grading':
    default:
      return '批阅';
  }
}

/** 任务坞/身份任务条使用的状态文案（与 TaskDock 保持一致）。 */
function taskStatusText(job: WenyanGradingJob | null | undefined): string {
  if (!job) {
    return '';
  }
  switch (job.status) {
    case 'queued':
    case 'running':
      return '进行中';
    case 'pausing':
      return '正在暂停';
    case 'paused':
      return '已暂停';
    case 'resuming':
      return '正在继续';
    case 'interrupted':
      return '已中断';
    case 'cancelling':
      return '正在取消';
    case 'cancelled':
      return '已取消';
    case 'completed':
      return '已完成';
    case 'partial':
      return '部分失败';
    case 'failed':
      return '失败待重试';
    default:
      return String(job.status);
  }
}

function jobStatusLabel(job: WenyanGradingJob): string {
  const kind = job.kind;
  switch (job.status) {
    case 'queued':
      return '排队中';
    case 'running':
      return kind === 'trial'
        ? '试阅中'
        : kind === 'omr'
          ? '机读批改中'
          : kind === 'identity'
            ? '身份识别中'
            : '批阅中';
    case 'pausing':
      return '正在暂停';
    case 'paused':
      return '已暂停';
    case 'resuming':
      return '正在继续';
    case 'interrupted':
      return '已中断';
    case 'cancelling':
      return '正在取消';
    case 'cancelled':
      return '已取消';
    case 'completed':
      return kind === 'trial'
        ? '试阅完成'
        : kind === 'omr'
          ? '机读批改完成'
          : kind === 'identity'
            ? '身份识别完成'
            : '批阅完成';
    case 'partial':
      return '部分失败';
    case 'failed':
      return kind === 'grading'
        ? '批阅失败'
        : kind === 'trial'
          ? '试阅失败'
          : kind === 'omr'
            ? '机读批改失败'
            : '身份识别失败';
    default:
      return job.status;
  }
}

function jobStatusType(
  job: WenyanGradingJob,
): 'default' | 'info' | 'success' | 'warning' | 'error' {
  switch (job.status) {
    case 'queued':
    case 'running':
    case 'pausing':
    case 'resuming':
      return 'info';
    case 'paused':
    case 'interrupted':
    case 'partial':
    case 'cancelling':
      return 'warning';
    case 'completed':
      return 'success';
    case 'failed':
      return 'error';
    default:
      return 'default';
  }
}

/* --------------------------------------------------------------------------
 * 第十轮：单次模型调用（停止生成 / 停止定位）与继续前变更判断的通用辅助
 * ------------------------------------------------------------------------ */
function newOperationId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now()}-${rand}`;
}

/** 合并 error 的 code/message/name，用于识别操作被取消（含 OPERATION_CANCELLED）。 */
function operationErrorText(error: unknown): string {
  if (error && typeof error === 'object') {
    const record = error as {
      message?: unknown;
      code?: unknown;
      name?: unknown;
    };
    return [record.code, record.message, record.name]
      .filter(
        (part) =>
          part !== undefined &&
          part !== null &&
          String(part).trim() !== '',
      )
      .map((part) => String(part))
      .join(' ');
  }
  return String(error ?? '');
}

/** 单次调用被用户停止（暂停/取消）——不按红色错误处理，保留输入/草稿并提示可继续。 */
function isOperationCancelled(error: unknown): boolean {
  return /已暂停|已停止|已取消|OPERATION_CANCELLED/i.test(
    operationErrorText(error),
  );
}

/** `getResumeInfo` 是否检测到变更（changedFields 或 changed 布尔/数量任一为真）。 */
function resumeInfoHasChanges(info: WenyanResumeInfo | null): boolean {
  if (!info) {
    return false;
  }
  if ((info.changedFields ?? []).length > 0) {
    return true;
  }
  const changed = info.changed;
  if (!changed) {
    return false;
  }
  return Boolean(
    changed.config ||
      changed.regions ||
      changed.omr ||
      changed.roster ||
      changed.memory ||
      changed.model ||
      Number(changed.papersAdded) > 0 ||
      Number(changed.papersRemoved) > 0,
  );
}

/**
 * 暂停期间用户改了配置/机读草稿但还没保存时，后端 getResumeInfo 看不到草稿差异；
 * 这里把未保存草稿也视作“有变更”，保证仍会弹出继续确认弹窗：
 * - 沿用原配置继续：忽略草稿，使用任务快照（不保存草稿）；
 * - 按新配置重新批阅全部：重批前先静默保存草稿，真正按当前所见配置重批。
 */
function withDraftChangeFields(info: WenyanResumeInfo): WenyanResumeInfo {
  const extras: string[] = [];
  const kind = info.job?.kind;
  const affectsConfig = kind === 'grading' || kind === 'trial' || kind === 'omr';
  if (affectsConfig && configDirty.value) {
    extras.push('config');
  }
  if (affectsConfig && omrDirty.value) {
    extras.push('omr');
  }
  if (!extras.length) {
    return info;
  }
  const changed = info.changed ?? {
    config: false,
    regions: false,
    omr: false,
    roster: false,
    memory: false,
    model: false,
    papersAdded: 0,
    papersRemoved: 0,
  };
  return {
    ...info,
    changedFields: [...(info.changedFields ?? []), ...extras],
    changed: {
      ...changed,
      config: Boolean(changed.config) || extras.includes('config'),
      omr: Boolean(changed.omr) || extras.includes('omr'),
    },
  };
}

function jobSlotsText(job: WenyanGradingJob): string {
  if (!job.slots.length) {
    return isActiveJob(job) ? '等待模型请求…' : '—';
  }
  return job.slots
    .map(
      (slot) =>
        `${MODEL_ROLE_META[slot.role]?.label ?? slot.role} ×${slot.active}`,
    )
    .join(' / ');
}

const jobLogTail = computed(() => (latestJob.value?.logs ?? []).slice(-8));

function paperGradingLabel(paper: PaperRecord): string {
  if (paper.gradingStatus === 'completed') {
    return '已批阅';
  }
  if (paper.gradingStatus === 'processing') {
    return '批阅中';
  }
  if (paper.gradingStatus === 'failed') {
    return '批阅失败';
  }
  return '';
}

function omrBlockMode(block: WenyanOmrBlock): WenyanOmrMode {
  return block.mode ?? omrDraft.value.mode;
}

function omrBlockKey(block: WenyanOmrBlock, index: number): string {
  return block.id || `idx-${index}`;
}

function omrBlockOptionCount(block: WenyanOmrBlock): number {
  return resolveOmrOptionCount(block, omrDraft.value.optionCount);
}

function omrBlockLocated(block: WenyanOmrBlock): {
  valid: number;
  total: number;
  complete: boolean;
} {
  return countLocatedBoxes(block, omrBlockOptionCount(block));
}

function hasBlockLocated(block: WenyanOmrBlock): boolean {
  return omrBlockLocated(block).valid > 0;
}

type OmrBlockGridTone = 'complete' | 'manual' | 'hetero' | 'hand';

/** 块行状态 tag：定位完整用定位框；不完整/未定位用手动网格；异形/手写跳过定位。 */
function omrBlockStatus(block: WenyanOmrBlock): {
  label: string;
  tagType: 'default' | 'info' | 'success';
  tone: OmrBlockGridTone;
} {
  if (omrBlockMode(block) === 'hand') {
    return { label: '手写 · 视觉识别', tagType: 'info', tone: 'hand' };
  }
  if (block.columnCounts?.length) {
    return { label: '异形 · 手动网格', tagType: 'default', tone: 'hetero' };
  }
  const located = omrBlockLocated(block);
  if (located.complete) {
    return {
      label: `定位 ${located.valid}/${located.total} · 用定位框`,
      tagType: 'success',
      tone: 'complete',
    };
  }
  return {
    label: `定位 ${located.valid}/${located.total} · 用手动网格`,
    tagType: 'default',
    tone: 'manual',
  };
}

function omrBlockLocateSummary(block: WenyanOmrBlock, index: number): string {
  const prefix = `第 ${index + 1} 块`;
  if (omrBlockMode(block) === 'hand') {
    return `${prefix}：手写答案表，跳过定位（视觉识别）`;
  }
  if (block.columnCounts?.length) {
    return `${prefix}：异形分栏，跳过定位 → 使用手动网格`;
  }
  const located = omrBlockLocated(block);
  if (located.complete) {
    return `${prefix}：${located.valid}/${located.total} 已定位 → 使用定位框`;
  }
  return `${prefix}：${located.valid}/${located.total} 未完整 → 使用手动网格`;
}

function omrBlockLocateDisabledReason(block: WenyanOmrBlock): string {
  if (omrBlockMode(block) === 'hand') {
    return '手写块不需要定位选项框';
  }
  if (block.columnCounts?.length) {
    return '异形分栏块不支持自动定位，请用「预览 / 调格」';
  }
  if (!selectedPaper.value) {
    return '先选择一份答卷作为定位底图';
  }
  if (activeJob.value) {
    return '批阅中，暂不能重新定位';
  }
  if (locatingOmr.value || locatingOmrBlockIndex.value !== null) {
    return '正在定位…';
  }
  if (wenyan.savingConfig) {
    return '正在保存机读配置…';
  }
  return '';
}

function syncOmrColumnDraft(index: number, block: WenyanOmrBlock): void {
  const key = omrBlockKey(block, index);
  omrColumnDraft.value = {
    ...omrColumnDraft.value,
    [key]: block.columnCounts?.length ? block.columnCounts.join(',') : '',
  };
}

function questionRegionCount(paperId: string): number {
  return allRegions.value.filter(
    (region) => region.paperId === paperId && region.kind === 'question',
  ).length;
}

/**
 * 校验/修正当前选中的答卷与页码：
 * - `restore`：项目加载后优先恢复本地持久化的 `{paperId, pageIndex}`（仅当答卷仍存在且页码合法/可夹取）；
 * - 未传 `restore` 时保留当前选择，仅在答卷不存在时回退到第一份、页码越界时夹取；
 * - 无答卷时清空选择。
 */
function ensureSelectedPaper(options: { restore?: boolean } = {}): void {
  const list = projectsStore.detail?.originals ?? [];
  if (!list.length) {
    selectedPaperId.value = '';
    pageIndex.value = 0;
    return;
  }
  if (options.restore && wenyan.projectId) {
    const stored = readStoredSelection(wenyan.projectId);
    const storedPaper = stored
      ? list.find((paper) => paper.id === stored.paperId)
      : null;
    if (stored && storedPaper) {
      selectedPaperId.value = storedPaper.id;
      pageIndex.value = normalizePageIndex(storedPaper, stored.pageIndex);
      return;
    }
  }
  const current = list.find((paper) => paper.id === selectedPaperId.value);
  if (current) {
    pageIndex.value = normalizePageIndex(current, pageIndex.value);
    return;
  }
  selectedPaperId.value = list[0]?.id ?? '';
  pageIndex.value = 0;
}

function ensureActiveQid(): void {
  const ids = configDraft.value.questions.map((question) => String(question.id));
  if (!activeQid.value || !ids.includes(activeQid.value)) {
    activeQid.value = ids[0] ?? '';
  }
}

function applyConfigFromState(): void {
  const config = wenyan.state?.config;
  suppressConfigDirty = true;
  configDraft.value = config
    ? cloneConfigInput(configToInput(config))
    : emptyWenyanConfigInput();
  configDirty.value = false;
  suppressConfigDirty = false;
  ensureActiveQid();
}

function applyOmrFromState(): void {
  const omr = wenyan.state?.omr;
  suppressOmrDirty = true;
  const regions: WenyanOmrBlock[] = omr
    ? omr.regions?.length
      ? (JSON.parse(JSON.stringify(omr.regions)) as WenyanOmrBlock[]).map(
          (block, index) => ({
            ...block,
            id: block.id || `R${index + 1}`,
          }),
        )
      : omr.region
        ? [
            {
              id: 'R1',
              pageIndex: omr.region.pageIndex,
              x: omr.region.x,
              y: omr.region.y,
              width: omr.region.width,
              height: omr.region.height,
              questionCount: omr.questionCount,
              columns: omr.layout.columns,
              optionCount: omr.optionCount,
              locatedBoxes: omr.locatedBoxes ?? null,
            },
          ]
        : []
    : [];
  omrDraft.value = omr
    ? cloneOmrInput({
        enabled: omr.enabled,
        questionCount: omr.questionCount,
        optionCount: omr.optionCount,
        scores: omr.scores,
        answerKey: omr.answerKey,
        modes: omr.modes,
        multiMaxSelect: omr.multiMaxSelect,
        wrongPoint: omr.wrongPoint,
        defaultScore: omr.defaultScore ?? 2,
        defaultMode: omr.defaultMode ?? 'single',
        // 外层手动网格默认值区已下线：未覆盖块/调格弹窗统一回退内置默认
        // 0.17 / 0 / 0 / 0.03（保存后写回后端，与采样回退一致）；列数仍保留兼容。
        layout: {
          ...omr.layout,
          labelRatio: 0.17,
          topSkip: 0,
          bottomSkip: 0,
          gapRatio: 0.03,
        },
        region: omr.region,
        locatedBoxes: omr.locatedBoxes,
        regions,
        ruleOverrides: omr.ruleOverrides ?? [],
        mode: omr.mode,
        alignEnabled: omr.alignEnabled,
        alignMinCorrelation: omr.alignMinCorrelation,
        alignMaxSide: omr.alignMaxSide,
        alignMotion: omr.alignMotion,
      })
    : emptyOmrConfigInput();
  // 回读 state 后块数可能减少；关闭指向已不存在块的调格弹窗。
  if (
    tuneOmrBlockIndex.value !== null &&
    tuneOmrBlockIndex.value >= regions.length
  ) {
    tuneOmrBlockIndex.value = null;
  }
  if (activeOmrBlockIndex.value !== null) {
    if (activeOmrBlockIndex.value >= regions.length) {
      activeOmrBlockIndex.value = regions.length ? 0 : null;
    }
  } else if (regions.length && !omrDirty.value) {
    activeOmrBlockIndex.value = 0;
  }
  const nextColumnDraft: Record<string, string> = {};
  regions.forEach((block, index) => {
    nextColumnDraft[omrBlockKey(block, index)] = block.columnCounts?.length
      ? block.columnCounts.join(',')
      : '';
  });
  omrColumnDraft.value = nextColumnDraft;
  const activeBlock =
    activeOmrBlockIndex.value !== null
      ? regions[activeOmrBlockIndex.value]
      : null;
  activeOmrBlockMode.value = activeBlock
    ? activeBlock.mode ?? omrDraft.value.mode
    : omrDraft.value.mode;
  omrDirty.value = false;
  suppressOmrDirty = false;
}

watch(
  configDraft,
  () => {
    if (!suppressConfigDirty) {
      configDirty.value = true;
    }
  },
  { deep: true, flush: 'sync' },
);

watch(
  omrDraft,
  () => {
    if (!suppressOmrDirty) {
      omrDirty.value = true;
    }
  },
  { deep: true, flush: 'sync' },
);

watch(
  () =>
    configDraft.value.questions.map((question) => String(question.id)).join('|'),
  () => {
    ensureActiveQid();
  },
  { flush: 'sync' },
);

watch(
  () => route.params.projectId,
  async (value) => {
    const id = Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
    if (!id || id === wenyan.projectId) {
      return;
    }
    if (!projectsStore.projects.some((project) => project.id === id)) {
      return;
    }
    await selectProject(id, { updateRoute: false });
  },
);

// 题号区的待识别框只属于当前答卷/当前页/当前工具，任何切换都清空，避免跨页混用。
watch(
  () => [activeTool.value, selectedPaperId.value, pageIndex.value] as const,
  () => {
    pendingQidBoxes.value = [];
  },
);

// 当前答卷/页码变化时写入 `gradeflow.workbench.<projectId>`；仅当答卷仍存在时写入，避免切项目/清空时污染存储。
watch([selectedPaperId, pageIndex], ([paperId, page]) => {
  const projectId = wenyan.projectId;
  if (!projectId || !paperId) {
    return;
  }
  const paper = papers.value.find((item) => item.id === paperId);
  if (!paper) {
    return;
  }
  writeStoredSelection(projectId, {
    paperId,
    pageIndex: normalizePageIndex(paper, page),
  });
});

async function saveDraft(silent = false): Promise<boolean> {
  if (!wenyan.projectId) {
    return false;
  }
  // 材料映射 JSON 非法：保留用户输入与行内错误，拦截所有保存路径（保存配置 / 自动保存 / 开始批阅），
  // 避免把旧值写回后文本框被重置、用户输入“消失”。
  if (materialsInvalid.value) {
    message.error('材料映射 JSON 有误，请先修正');
    return false;
  }
  try {
    await wenyan.saveConfig(wenyan.projectId, cloneConfigInput(configDraft.value));
    applyConfigFromState();
    if (!silent) {
      message.success('评分细则已保存。');
    }
    return true;
  } catch (error) {
    message.error(`保存评分细则失败：${errorText(error)}`);
    return false;
  }
}

async function saveOmrDraft(silent = true): Promise<boolean> {
  if (!wenyan.projectId) {
    return false;
  }
  try {
    syncOmrMirrors();
    await wenyan.saveOmrConfig(
      wenyan.projectId,
      cloneOmrInput(omrDraft.value),
    );
    applyOmrFromState();
    if (!silent) {
      message.success('机读配置已保存。');
    }
    return true;
  } catch (error) {
    message.error(`保存机读配置失败：${errorText(error)}`);
    return false;
  }
}

async function selectProject(
  projectId: string,
  options: { updateRoute?: boolean } = {},
): Promise<boolean> {
  if (!projectId) {
    return false;
  }
  // 材料映射 JSON 非法时不允许切项目，避免未保存的非法文本被新项目配置覆盖而“消失”。
  if (wenyan.projectId && wenyan.projectId !== projectId && materialsInvalid.value) {
    message.error('材料映射 JSON 有误，请先修正');
    // 若本次切换来自路由参数变化（如浏览器前进/后退到另一项目地址），路由已先变；
    // 回退到当前项目 + 当前页签，保持 URL 与内容一致（项目下拉框切换时路由未变，不会走到这里）。
    if (routeProjectId() && routeProjectId() !== wenyan.projectId) {
      void router.replace({
        path: `/workbench/${wenyan.projectId}`,
        query: workbenchQuery(activeTab.value),
      });
    }
    return false;
  }
  if (wenyan.projectId && wenyan.projectId !== projectId) {
    if (configDirty.value) {
      const saved = await saveDraft(true);
      if (!saved) {
        return false;
      }
    }
    if (omrDirty.value) {
      const saved = await saveOmrDraft(true);
      if (!saved) {
        return false;
      }
    }
  }
  initializing.value = true;
  try {
    projectsStore.selectedProjectId = projectId;
    wenyan.clear();
    selectedPaperId.value = '';
    pageIndex.value = 0;
    activeTool.value = 'qid';
    pendingQidBoxes.value = [];
    locatingOmrBlockIndex.value = null;
    tuneOmrBlockIndex.value = null;
    showOmrGrid.value = true;
    identityErrors.value = {};
    identityBatchSummary.value = '';
    identityTaskItemsSnapshot.value = [];
    identityJobSeenActive = '';
    identityJobObserved = '';
    lastIdentityTerminalKey = '';
    resumeDialogShow.value = false;
    resumeDialogInfo.value = null;
    taskActionBusy.value = false;
    resumeInfoLoading.value = false;
    rubricGenOpId.value = '';
    stoppingRubricGen.value = false;
    omrLocateOpId.value = '';
    rubricSideCollapsed.value = false;
    materialsInvalid.value = false;
    materialsError.value = '';
    highlightQid.value = '';
    if (highlightTimer) {
      clearTimeout(highlightTimer);
      highlightTimer = null;
    }
    await Promise.all([
      projectsStore.loadProjectDetail(projectId),
      wenyan.load(projectId),
    ]);
    // 项目加载完成后恢复上次的答卷/页码（校验不存在则回退第一份/第 0 页）。
    ensureSelectedPaper({ restore: true });
    applyConfigFromState();
    applyOmrFromState();
    activeTool.value = configDraft.value.questions.length ? 'question' : 'qid';
    // 页签不再在这里强制重置为「名册识别」：
    // - 初始进入时 activeTab 已由 `?tab=` 初始化（无 tab 即 roster）；
    // - 切换项目时保留当前页签（handleProjectSelect 不改变 activeTab）；
    // - 路由跳转时保留已有 query（含 `?tab=`），仅更新项目路径。
    const requestedTab = routeTab();
    const routeNeedsSync =
      routeProjectId() !== projectId ||
      (requestedTab !== null && requestedTab !== activeTab.value);
    if (options.updateRoute !== false && routeNeedsSync) {
      void router.replace({
        path: `/workbench/${projectId}`,
        query: workbenchQuery(requestedTab !== null ? activeTab.value : undefined),
      });
    }
    return true;
  } catch (error) {
    message.error(`加载考试项目失败：${errorText(error)}`);
    return false;
  } finally {
    initializing.value = false;
  }
}

async function handleProjectSelect(projectId: string): Promise<void> {
  if (!projectId || projectId === wenyan.projectId) {
    return;
  }
  // 切换项目保留当前页签；selectProject 内部把已有 `?tab=` 一并带到新项目地址。
  await selectProject(projectId);
}

// ---- 第九轮：页签 ↔ 路由 `?tab=` 双向同步 ----
// 1) 路由 → 页签：侧栏/项目卡片/浏览器前进后退带 `?tab=trial` 等进入或切换时恢复对应页签。
watch(
  () => route.query.tab,
  (raw) => {
    // 正在离开工作台（跳到其它页面）时不处理 tab；否则会把 activeTab 改掉并触发回跳。
    if (!isWorkbenchRoute()) {
      return;
    }
    // 材料映射非法时路由却已指向另一项目：selectProject 会拦截并回退路由，这里不要改页签/触发回写。
    if (
      materialsInvalid.value &&
      routeProjectId() &&
      routeProjectId() !== wenyan.projectId
    ) {
      return;
    }
    const next = parseWorkbenchTab(raw);
    if (next) {
      if (next !== activeTab.value) {
        activeTab.value = next;
      }
      return;
    }
    // 直接访问不带 tab 的 `/workbench/:id`（或回退到无 tab 地址）→ 默认「名册识别」；
    // 非法值不覆盖当前页签，等待下一次用户操作/导航修正。
    const absent =
      raw === undefined ||
      raw === null ||
      raw === '' ||
      (Array.isArray(raw) && raw.length === 0);
    if (absent && activeTab.value !== 'roster') {
      activeTab.value = 'roster';
    }
  },
);
// 2) 页签 → 路由：在下方 `watch(activeTab)`（含离开页签前的校验/自动保存）里统一处理，
//    保证被拦截的页签切换不会先把 URL 改掉。

function selectPaper(paperId: string): void {
  if (paperId === selectedPaperId.value) {
    return;
  }
  selectedPaperId.value = paperId;
  pageIndex.value = 0;
}

function goPage(delta: number): void {
  const next = Math.min(
    Math.max(0, pageIndex.value + delta),
    Math.max(0, pages.value.length - 1),
  );
  pageIndex.value = next;
}

function setTool(tool: WorkbenchTool): void {
  // 主观题框选只暴露题号区 / 主观题区；身份区在名册识别，客观题在选择题批阅。
  activeTool.value = tool;
}

/** 点击“显示手动网格”文字也能开关；点 n-switch 本身时交给其自身处理，避免双触发。 */
function handleOmrGridToggleClick(event: MouseEvent): void {
  const target = event.target as HTMLElement | null;
  if (target?.closest?.('.n-switch')) {
    return;
  }
  showOmrGrid.value = !showOmrGrid.value;
}

function setActiveOmrBlockMode(value: string): void {
  const mode: WenyanOmrMode = value === 'hand' ? 'hand' : 'bubble';
  activeOmrBlockMode.value = mode;
  if (activeOmrBlockIndex.value !== null) {
    updateOmrBlock(activeOmrBlockIndex.value, { mode });
  }
}

function syncOmrMirrors(): void {
  const first = omrDraft.value.regions[0];
  omrDraft.value.region = first
    ? {
        pageIndex: first.pageIndex,
        x: first.x,
        y: first.y,
        width: first.width,
        height: first.height,
      }
    : null;
  omrDraft.value.locatedBoxes = first?.locatedBoxes ?? null;
}

function updateOmrBlock(
  index: number,
  patch: Partial<WenyanOmrBlock>,
): void {
  const block = omrDraft.value.regions[index];
  if (!block) {
    return;
  }
  const next: WenyanOmrBlock = { ...block, ...patch };
  // 每列题量：写入时以数组长度作为列数；清空则回到按栏数自动均分。
  if ('columnCounts' in patch) {
    if (patch.columnCounts?.length) {
      next.columns = patch.columnCounts.length;
    } else {
      delete next.columnCounts;
    }
  }
  // 题数变化导致每列题量合计不一致时，清空自定义列题量，避免保存坏数据。
  if (patch.questionCount !== undefined && next.columnCounts?.length) {
    const count = Math.max(1, Math.round(Number(next.questionCount) || 1));
    const sum = next.columnCounts.reduce((total, value) => total + value, 0);
    if (sum !== count) {
      delete next.columnCounts;
    }
  }
  // 手动修改栏数视为回到自动均分，清空每列题量避免冲突。
  if (
    patch.columns !== undefined &&
    !('columnCounts' in patch) &&
    next.columnCounts?.length
  ) {
    delete next.columnCounts;
  }
  omrDraft.value.regions[index] = next;
  if (next.mode && activeOmrBlockIndex.value === index) {
    activeOmrBlockMode.value = next.mode;
  }
  if (
    'columnCounts' in patch ||
    patch.questionCount !== undefined ||
    patch.columns !== undefined
  ) {
    syncOmrColumnDraft(index, next);
  }
  syncOmrMirrors();
}

/** 解析“每列题量”：支持中英文逗号、空格、顿号、分号分隔；空串返回 []，非法返回 null。 */
function parseColumnCounts(raw: string): number[] | null {
  const text = String(raw ?? '').trim();
  if (!text) {
    return [];
  }
  const parts = text.split(/[\s,，、;；]+/).filter(Boolean);
  if (!parts.length || parts.length > 20) {
    return null;
  }
  const values: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) {
      return null;
    }
    const value = Number(part);
    if (!Number.isInteger(value) || value < 1 || value > 100) {
      return null;
    }
    values.push(value);
  }
  return values;
}

const COLUMN_COUNTS_WARNING =
  '每列题量需为正整数，且合计等于本块题数（例如 5,5,5,1）';

const omrBlockModeOptions: Array<{ label: string; value: WenyanOmrMode }> = [
  { label: '机读填涂', value: 'bubble' },
  { label: '手写答案表', value: 'hand' },
];

function handleColumnCountsInput(index: number, raw: string): void {
  const block = omrDraft.value.regions[index];
  if (!block) {
    return;
  }
  const key = omrBlockKey(block, index);
  omrColumnDraft.value = { ...omrColumnDraft.value, [key]: raw };
  const parsed = parseColumnCounts(raw);
  if (parsed === null) {
    // 输入过程中暂不合法：保留旧的有效值，等失焦时提示。
    return;
  }
  if (!parsed.length) {
    updateOmrBlock(index, { columnCounts: undefined });
    omrColumnDraft.value = { ...omrColumnDraft.value, [key]: raw };
    return;
  }
  const count = Math.max(1, Math.round(Number(block.questionCount) || 1));
  const sum = parsed.reduce((total, value) => total + value, 0);
  if (sum !== count) {
    return;
  }
  updateOmrBlock(index, { columnCounts: parsed });
  // 保持用户原始输入（如带空格），避免输入过程中被格式化打断。
  omrColumnDraft.value = { ...omrColumnDraft.value, [key]: raw };
}

function handleColumnCountsBlur(index: number): void {
  const block = omrDraft.value.regions[index];
  if (!block) {
    return;
  }
  const key = omrBlockKey(block, index);
  const raw = omrColumnDraft.value[key] ?? '';
  const parsed = parseColumnCounts(raw);
  const count = Math.max(1, Math.round(Number(block.questionCount) || 1));
  if (
    parsed === null ||
    (parsed.length > 0 &&
      parsed.reduce((total, value) => total + value, 0) !== count)
  ) {
    message.warning(COLUMN_COUNTS_WARNING);
    return;
  }
  omrColumnDraft.value = {
    ...omrColumnDraft.value,
    [key]: parsed.join(','),
  };
}

function columnCountsError(index: number): string {
  const block = omrDraft.value.regions[index];
  if (!block) {
    return '';
  }
  const raw = omrColumnDraft.value[omrBlockKey(block, index)] ?? '';
  if (!raw.trim()) {
    return '';
  }
  const parsed = parseColumnCounts(raw);
  if (parsed === null) {
    return '需为正整数，用逗号或空格分隔';
  }
  const count = Math.max(1, Math.round(Number(block.questionCount) || 1));
  const sum = parsed.reduce((total, value) => total + value, 0);
  if (sum !== count) {
    return `合计 ${sum} 题，与本块 ${count} 题不一致`;
  }
  return '';
}

function removeOmrBlock(index: number): void {
  const target = omrDraft.value.regions[index];
  if (!target) {
    return;
  }
  const key = omrBlockKey(target, index);
  omrDraft.value.regions.splice(index, 1);
  if (key in omrColumnDraft.value) {
    const nextDraft = { ...omrColumnDraft.value };
    delete nextDraft[key];
    omrColumnDraft.value = nextDraft;
  }
  if (activeOmrBlockIndex.value !== null) {
    if (activeOmrBlockIndex.value === index) {
      activeOmrBlockIndex.value = omrDraft.value.regions.length
        ? Math.min(index, omrDraft.value.regions.length - 1)
        : null;
    } else if (activeOmrBlockIndex.value > index) {
      activeOmrBlockIndex.value -= 1;
    }
  }
  const active =
    activeOmrBlockIndex.value !== null
      ? omrDraft.value.regions[activeOmrBlockIndex.value]
      : null;
  activeOmrBlockMode.value = active
    ? active.mode ?? omrDraft.value.mode
    : omrDraft.value.mode;
  syncOmrMirrors();
}

function canonicalQidKey(value: string): string {
  return String(value ?? '')
    .trim()
    .replace(/\s+/g, '')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/^第/, '')
    .replace(/题$/, '');
}

function qidRowTagType(
  row: (typeof qidRows.value)[number],
): 'default' | 'success' | 'warning' | 'error' {
  if (row.isParent) {
    return 'default';
  }
  if (row.disabled) {
    return 'default';
  }
  if (row.pending) {
    return 'warning';
  }
  if (row.conflict) {
    return 'warning';
  }
  return 'success';
}

function qidRowTagText(row: (typeof qidRows.value)[number]): string {
  if (row.isParent) {
    return '母题分组，不生成';
  }
  if (row.disabled) {
    return '已存在，跳过';
  }
  if (row.pending) {
    return '待补大题号';
  }
  if (row.conflict) {
    return '题号冲突，请核对';
  }
  return '新题号';
}

function handleQidModalVisibility(value: boolean): void {
  showQidModal.value = value;
  if (!value) {
    qidRows.value = [];
    qidResult.value = null;
  }
}

function applyQidDetectionResult(result: WenyanQidDetectionResult): void {
  const existing = new Set(
    configDraft.value.questions.map((question) =>
      canonicalQidKey(String(question.id)),
    ),
  );
  qidResult.value = result;
  qidRows.value = result.qids.map((entry) => {
    const exists = existing.has(canonicalQidKey(entry.raw));
    const isParent = Boolean(entry.isParent);
    const pending = Boolean(entry.pending);
    const scored = Number(entry.score);
    return {
      raw: entry.raw,
      points:
        entry.score !== null && Number.isFinite(scored) && scored >= 0
          ? scored
          : 10,
      checked: !exists && !isParent && !pending,
      disabled: exists || isParent,
      pending,
      isParent,
      score: entry.score,
      conflict: entry.conflict ?? '',
    };
  });
}

function handleClearPendingQidBoxes(): void {
  pendingQidBoxes.value = [];
}

/** 一次把当前页所有待识别题号框交给模型，合并结果后统一进确认弹窗。 */
async function handleDetectQidBatch(): Promise<void> {
  if (!wenyan.projectId || !selectedPaper.value || detectingQids.value) {
    return;
  }
  if (!pendingQidBoxes.value.length) {
    message.warning('请先在页面上框选至少一个题号区域。');
    return;
  }
  const regions = pendingQidBoxes.value.map((box) => ({
    pageIndex: pageIndex.value,
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height,
  }));
  detectingQids.value = true;
  const operationId = `qid-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  qidDetectOpId.value = operationId;
  try {
    const result = await wenyan.detectQidsBatch(wenyan.projectId, {
      paperId: selectedPaper.value.id,
      regions,
      operationId,
    });
    applyQidDetectionResult(result);
    // 只有识别成功才清空待识别框；失败时保留，方便直接重试。
    pendingQidBoxes.value = [];
    showQidModal.value = true;
  } catch (error) {
    const abort =
      /已暂停|已停止|已取消|ABORTED|OPERATION_CANCELLED/i.test(
        errorText(error),
      );
    if (abort) {
      message.info('已暂停识别题号；已框选的题号区已保留，可再次点击识别继续。');
    } else {
      message.error(
        `识别题号失败：${errorText(error)}。已框选的 ${regions.length} 个题号区已保留，可重试。`,
      );
    }
  } finally {
    detectingQids.value = false;
    if (qidDetectOpId.value === operationId) {
      qidDetectOpId.value = '';
    }
  }
}

/** 第十轮：停止正在进行的题号识别（保留已框选的题号区，可再次点击继续）。 */
async function handleStopQidDetect(): Promise<void> {
  const opId = qidDetectOpId.value;
  if (!opId) {
    return;
  }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const cancelled = await window.neuromark.operations
      .cancel(opId)
      .catch(() => false);
    if (cancelled || !detectingQids.value) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
}

async function handleApplyQidRows(): Promise<void> {
  if (!wenyan.projectId || savingQidRows.value) {
    return;
  }
  const existing = new Set(
    configDraft.value.questions.map((question) =>
      canonicalQidKey(String(question.id)),
    ),
  );
  const added: string[] = [];
  savingQidRows.value = true;
  try {
    for (const row of qidRows.value) {
      if (!row.checked || row.disabled) {
        continue;
      }
      const raw = String(row.raw ?? '').trim();
      const key = canonicalQidKey(raw);
      if (!raw || !key || existing.has(key)) {
        continue;
      }
      existing.add(key);
      const points =
        Number.isFinite(Number(row.points)) && Number(row.points) >= 0
          ? Number(row.points)
          : 10;
      configDraft.value.questions.push({
        id: raw,
        label: '',
        type: 'ai',
        points,
        standard: '',
        rubric: { text: '' },
      });
      added.push(raw);
    }
    if (!added.length) {
      message.warning('没有勾选可新增的题号。');
      return;
    }
    ensureActiveQid();
    const saved = await saveDraft(true);
    if (!saved) {
      return;
    }
    handleQidModalVisibility(false);
    activeTool.value = 'question';
    message.success(
      `已添加 ${added.length} 道题：${added.join('、')}。请继续完善题型、标准答案和评分细则。`,
    );
  } finally {
    savingQidRows.value = false;
  }
}

async function handleSaveOmrRegion(payload: {
  x: number;
  y: number;
  width: number;
  height: number;
}): Promise<void> {
  if (!wenyan.projectId || !selectedPaper.value) {
    return;
  }
  const blocks = omrDraft.value.regions;
  const targetIndex = activeOmrBlockIndex.value;
  if (targetIndex === null || targetIndex < 0 || targetIndex >= blocks.length) {
    const used = blocks.reduce(
      (sum, block) => sum + Math.max(1, Number(block.questionCount) || 1),
      0,
    );
    const remaining = Math.max(1, omrDraft.value.questionCount - used);
    blocks.push({
      id: `R${Date.now()}`,
      pageIndex: pageIndex.value,
      x: payload.x,
      y: payload.y,
      width: payload.width,
      height: payload.height,
      questionCount: remaining,
      columns: omrDraft.value.layout.columns,
      optionCount: omrDraft.value.optionCount,
      mode: activeOmrBlockMode.value,
      locatedBoxes: null,
    });
    activeOmrBlockIndex.value = blocks.length - 1;
  } else {
    const block = blocks[targetIndex];
    blocks[targetIndex] = {
      ...block,
      pageIndex: pageIndex.value,
      x: payload.x,
      y: payload.y,
      width: payload.width,
      height: payload.height,
      // Located boxes are relative to the block crop; geometry changes invalidate them.
      locatedBoxes: null,
    };
  }
  syncOmrMirrors();
  omrDraft.value.enabled = true;
  const saved = await saveOmrDraft(true);
  if (saved) {
    message.success(
      `客观题块已保存（共 ${omrDraft.value.regions.length} 块）并启用机读；请到「选择题批阅」核对题数、作答方式、每列题量与答案键。`,
    );
  }
}

function setIdentityError(paperId: string, text: string): void {
  const next = { ...identityErrors.value };
  if (text) {
    next[paperId] = text;
  } else {
    delete next[paperId];
  }
  identityErrors.value = next;
}

function messageForIdentityRead(read: WenyanIdentityRead): void {
  const name = read.matchedStudentName || read.studentName || '';
  const sid = read.matchedStudentId || read.studentId || '';
  const who = [name, sid].filter(Boolean).join(' · ') || '未识别到身份信息';
  const reasons = read.reasons ?? [];
  const basis = reasons.length ? `；依据：${reasons.join(' + ')}` : '';
  const hasOcrMismatch = reasons.some((item) =>
    /OCR|不符|不一致|无法核对|需人工/.test(item),
  );
  if (
    read.linked ||
    read.status === '学号匹配' ||
    read.status === '姓名匹配'
  ) {
    if (hasOcrMismatch) {
      message.warning(
        `已识别身份并按名册关联：${who}（${read.status || '已关联'}${basis}）。如姓名/班级与印象不符，请到上方名册核对。`,
      );
    } else {
      message.success(
        `已识别身份并匹配名册：${who}（${read.status || '已关联'}${basis}）。`,
      );
    }
    return;
  }
  if (
    read.status.startsWith('学号匹配·') ||
    read.status.startsWith('姓名匹配·')
  ) {
    message.warning(
      `已读取身份：${who}，与名册存在 OCR 差异（${read.status}${basis}）。请到上方名册核对。`,
    );
    return;
  }
  if (read.status === '未识别') {
    message.warning(
      '已保存身份区，但未从该区域识别到姓名/学号；可调整框选范围后重新识别。',
    );
    return;
  }
  if (read.status === '姓名或班级不符') {
    const target = read.matchedStudentName
      ? `（名册中该学号对应：${read.matchedStudentName}）`
      : '';
    message.warning(
      `已读取身份：${who}，与名册中该学号学生的姓名/班级不符${target}。请到上方名册核对后再决定是否关联。`,
    );
    return;
  }
  const candidate = read.matchedStudentName
    ? `；候选：${read.matchedStudentName}`
    : '';
  message.warning(
    `已读取身份：${who}（${read.status || '待匹配'}${candidate}）。可到上方名册核对并调整关联。`,
  );
}

/** 读取当前答卷身份区并与名册模糊匹配；失败只记录提示，不阻断后续框选。 */
async function recognizeIdentityAfterSave(paperId: string): Promise<void> {
  if (!wenyan.projectId) {
    return;
  }
  if (!hasRoster.value) {
    message.warning(
      '已画身份区；请先在上方导入学生名册，再识别身份（身份区已保存并会随区域套用到全部答卷）。',
    );
    return;
  }
  try {
    const state = await wenyan.recognizeIdentity(wenyan.projectId, { paperId });
    await projectsStore
      .loadProjectDetail(wenyan.projectId)
      .catch(() => undefined);
    setIdentityError(paperId, '');
    const read = state.identityReads?.find((item) => item.paperId === paperId);
    if (read) {
      messageForIdentityRead(read);
    } else {
      message.info(
        '身份区已保存并读取，但还没有身份匹配结果；可在身份卡上点“重新识别”。',
      );
    }
  } catch (error) {
    setIdentityError(paperId, errorText(error));
    message.warning(
      `身份区已保存，但读取身份失败：${errorText(error)}。可点击身份卡上的“重新识别”重试。`,
    );
  }
}

async function handleRecognizeIdentity(): Promise<void> {
  if (
    !wenyan.projectId ||
    !selectedPaper.value ||
    recognizingIdentityPaperId.value ||
    recognizingAllIdentities.value ||
    wenyan.savingRegion
  ) {
    return;
  }
  if (!hasRoster.value) {
    message.warning('请先在上方导入学生名册，再识别身份。');
    return;
  }
  if (!hasIdentityRegionForSelected.value) {
    message.warning('当前答卷还没有身份区，请先在下方画布框选身份区。');
    return;
  }
  const paperId = selectedPaper.value.id;
  recognizingIdentityPaperId.value = paperId;
  try {
    await recognizeIdentityAfterSave(paperId);
  } finally {
    if (recognizingIdentityPaperId.value === paperId) {
      recognizingIdentityPaperId.value = '';
    }
  }
}

/* --------------------------------------------------------------------------
 * 第十轮：身份批量识别（kind='identity'）任务化
 * - 启动：wenyan.startIdentityTask；支持暂停 / 完成当前份后暂停 / 继续 / 放弃
 *   （顶部任务条 + 身份区 `.identity-task-controls`）。
 * - 进度：由 activeJob / resumableJob 的 completed/total/failed 派生；不再有旧同步锁。
 * - 终态汇总：identityBatchSummary 来自任务计数 + 失败项错误；identityErrors 来自失败
 *   item.error；完成 / 暂停 / 中断后刷新项目详情与 store，身份卡与名册预览保持同步。
 * ------------------------------------------------------------------------ */
function identityFailedNotes(
  items: WenyanJobItem[],
  job: WenyanGradingJob,
): string[] {
  const notes: string[] = [];
  for (const item of items) {
    if (item.status !== 'failed') {
      continue;
    }
    const who = item.paperCode || item.paperId || '未知答卷';
    const reason = String(item.error ?? '识别失败')
      .replace(/\s+/g, ' ')
      .trim();
    notes.push(
      `${who}：${reason.length > 80 ? `${reason.slice(0, 80)}…` : reason}`,
    );
  }
  if (!notes.length && Number(job.failed) > 0) {
    notes.push(`有 ${job.failed} 份答卷身份识别失败，可在任务条继续重试。`);
  }
  return notes;
}

async function handleIdentityTaskSettled(
  job: WenyanGradingJob,
  options: { toast: boolean },
): Promise<void> {
  const projectId = wenyan.projectId;
  if (!projectId) {
    return;
  }
  const key = `${job.id}:${job.status}:${job.completed}:${job.failed}:${job.updatedAt}`;
  if (lastIdentityTerminalKey === key) {
    return;
  }
  lastIdentityTerminalKey = key;
  // 终态 / 可继续态：刷新项目详情与 store（答卷列表、名册预览、身份卡、taskItems）。
  await Promise.all([
    projectsStore.loadProjectDetail(projectId).catch(() => undefined),
    wenyan.load(projectId).catch(() => undefined),
  ]);
  // 逐份项：优先当前 state.taskItems；其次运行期快照；最后尝试 getResumeInfo。
  let items = (wenyan.taskItems ?? []).filter((item) => item.jobId === job.id);
  if (!items.length) {
    items = identityTaskItemsSnapshot.value.filter(
      (item) => item.jobId === job.id,
    );
  }
  if (!items.length) {
    try {
      const info = await wenyan.getResumeInfo(projectId, job.id);
      items = (info.items ?? []).filter((item) => item.jobId === job.id);
    } catch {
      // 终态任务可能不支持 getResumeInfo；忽略，汇总仍以任务计数为准。
    }
  }
  // 失败项错误写回 identityErrors；成功项清理旧错误。
  const nextErrors = { ...identityErrors.value };
  for (const item of items) {
    if (item.status === 'failed') {
      nextErrors[item.paperId] = item.error || '身份识别失败';
    } else if (item.status === 'completed') {
      delete nextErrors[item.paperId];
    }
  }
  identityErrors.value = nextErrors;

  const linked = identityPaperIds.value.filter(
    (paperId) => identityReadForPaper(paperId)?.linked,
  ).length;
  const completed = job.completed ?? 0;
  const failed = job.failed ?? 0;
  const total = job.total ?? completed + failed;
  const pending = Math.max(0, total - completed - failed);
  const remaining = Math.max(0, total - completed);
  const notes = identityFailedNotes(items, job);
  let summary = '';
  let tone: 'success' | 'warning' | 'info' = 'info';
  switch (job.status) {
    case 'completed':
      summary = `已识别 ${completed} 份，自动关联 ${linked} 份。`;
      tone = 'success';
      break;
    case 'partial':
      summary = `本轮身份识别完成：已识别 ${completed} / 共 ${total} 份，自动关联 ${linked} 份；失败 ${failed} 份，待续 ${pending} 份（可继续剩余 ${remaining} 份）。`;
      tone = 'warning';
      break;
    case 'failed':
      summary = `本轮身份识别失败：已识别 ${completed} 份，失败 ${failed} 份；已完成的 ${completed} 份结果保留，可继续重试剩余 ${remaining} 份。`;
      tone = 'warning';
      break;
    case 'paused':
      summary = `身份识别已暂停：已完成 ${completed} / 共 ${total} 份；待续 ${pending} 份${failed ? `，失败 ${failed} 份` : ''}，可继续剩余 ${remaining} 份。`;
      tone = 'info';
      break;
    case 'interrupted':
      summary = `身份识别已中断：已完成 ${completed} / 共 ${total} 份；待续 ${pending} 份${failed ? `，失败 ${failed} 份` : ''}，可继续剩余 ${remaining} 份。`;
      tone = 'warning';
      break;
    case 'cancelled':
      summary = `已取消身份识别任务：已完成 ${completed} / 共 ${total} 份，已完成结果保留。`;
      tone = 'info';
      break;
    default:
      return;
  }
  const full = notes.length ? `${summary} ${notes.join('；')}` : summary;
  identityBatchSummary.value = full;
  if (!options.toast) {
    return;
  }
  if (tone === 'success') {
    message.success(summary);
  } else if (tone === 'warning') {
    message.warning(full);
  } else {
    message.info(full);
  }
}

async function handleRecognizeAllIdentities(): Promise<void> {
  if (
    !wenyan.projectId ||
    recognizingIdentityPaperId.value ||
    wenyan.savingRegion ||
    taskActionBusy.value
  ) {
    return;
  }
  // 可继续的身份识别任务：点“继续识别”走通用继续流程（getResumeInfo → 变更弹窗 / 直接 snapshot）。
  if (identityResumableJob.value && !activeJob.value) {
    await handleTaskResumeClick(identityResumableJob.value);
    return;
  }
  // 其它任务进行中 / 未完成：不静默取代，提示先去任务条处理。
  if (activeJob.value) {
    if (activeJob.value.kind === 'identity') {
      // 运行中的身份识别：按钮已替换为暂停控件，这里只做兜底。
      return;
    }
    message.warning(
      `当前有正在进行的${jobKindLabel(activeJob.value.kind)}任务，请先在任务条等待完成或取消后再识别身份。`,
    );
    return;
  }
  if (resumableJob.value) {
    message.warning(
      `当前有未完成的${jobKindLabel(resumableJob.value.kind)}任务，请先在任务条继续或放弃，再识别身份。`,
    );
    return;
  }
  if (!hasRoster.value) {
    message.warning('请先在上方导入学生名册，再批量识别身份。');
    return;
  }
  const paperIds = identityPaperIds.value;
  if (!paperIds.length) {
    message.warning(
      '还没有任何答卷框选身份区；请先在下方画布画身份区（可开启“画完自动应用到全部答卷”）。',
    );
    return;
  }
  taskActionBusy.value = true;
  identityBatchSummary.value = '';
  identityTaskItemsSnapshot.value = [];
  lastIdentityTerminalKey = '';
  // 新一轮批量识别：清掉这些答卷上一轮的失败提示。
  const nextErrors = { ...identityErrors.value };
  for (const paperId of paperIds) {
    delete nextErrors[paperId];
  }
  identityErrors.value = nextErrors;
  try {
    const job = await wenyan.startIdentityTask(wenyan.projectId, { paperIds });
    identityJobSeenActive = job.id;
    identityJobObserved = job.id;
    message.info(
      `已开始批量识别身份（共 ${paperIds.length} 份）；可在身份区或顶部任务条暂停、继续或放弃。`,
    );
  } catch (error) {
    message.error(`启动批量识别身份失败：${errorText(error)}`);
  } finally {
    taskActionBusy.value = false;
  }
}

// 运行期抓取身份任务逐份项快照（终态后 state.taskItems 可能为空时用于失败原因兜底）。
watch(
  () => wenyan.taskItems,
  (items) => {
    const job = latestIdentityJob.value;
    if (!job || !isActiveJob(job) || !items?.length) {
      return;
    }
    const scoped = items.filter((item) => item.jobId === job.id);
    if (scoped.length) {
      identityTaskItemsSnapshot.value = scoped;
    }
  },
  { immediate: true, deep: true },
);

// 身份任务终态 / 可继续态：汇总与失败原因。
watch(
  latestIdentityJob,
  (job) => {
    if (!job) {
      return;
    }
    if (isActiveJob(job)) {
      identityJobSeenActive = job.id;
      identityJobObserved = job.id;
      return;
    }
    const wasActive = identityJobSeenActive === job.id;
    const wasObserved = wasActive || identityJobObserved === job.id;
    if (isResumableJob(job)) {
      identityJobObserved = job.id;
      if (wasActive) {
        identityJobSeenActive = '';
        void handleIdentityTaskSettled(job, { toast: true });
      } else {
        void handleIdentityTaskSettled(job, { toast: false });
      }
      return;
    }
    if (job.status === 'completed') {
      if (wasActive) {
        identityJobSeenActive = '';
        identityJobObserved = '';
        void handleIdentityTaskSettled(job, { toast: true });
      }
      return;
    }
    if (job.status === 'cancelled') {
      if (wasObserved) {
        identityJobSeenActive = '';
        identityJobObserved = '';
        void handleIdentityTaskSettled(job, { toast: true });
      }
    }
  },
  { immediate: true },
);

async function handleApplyRegionsToAll(): Promise<void> {
  if (
    !wenyan.projectId ||
    applyingRegionsToAll.value ||
    recognizingAllIdentities.value ||
    wenyan.savingRegion
  ) {
    return;
  }
  if (!papers.value.length) {
    message.warning('还没有答卷，请先导入答卷。');
    return;
  }
  const isIdentityTab = activeTab.value === 'roster';
  if (
    isIdentityTab
      ? !regionCoverage.value.identityCovered
      : !regionCoverage.value.questionCovered
  ) {
    message.warning(
      isIdentityTab
        ? '当前还没有身份区；请先在画布上框选身份区。'
        : '当前还没有主观题区；请先在画布上框选主观题区域。',
    );
    return;
  }
  const sourceId = applySourcePaperId.value;
  if (!sourceId) {
    message.warning('未找到可作为来源的答卷，请先选择一份已有区域的答卷。');
    return;
  }
  applyingRegionsToAll.value = true;
  try {
    await wenyan.applyRegionsToAll(wenyan.projectId, {
      sourcePaperId: sourceId,
    });
    message.success(
      `已将「${applySourceLabel.value}」的${
        isIdentityTab ? '身份区' : '主观题区'
      }（及同一答卷的其它区域）应用到全部 ${papers.value.length} 份答卷。`,
    );
  } catch (error) {
    message.error(`应用到全部答卷失败：${errorText(error)}`);
  } finally {
    applyingRegionsToAll.value = false;
  }
}

async function handleDraw(payload: {
  kind: 'question' | 'identity' | 'qid' | 'omr';
  qid: string;
  x: number;
  y: number;
  width: number;
  height: number;
}): Promise<void> {
  if (!wenyan.projectId || !selectedPaper.value) {
    return;
  }
  // 题号区：只把框加入待识别列表，不调模型、不弹窗；由“识别题号”一次批量提交。
  if (payload.kind === 'qid') {
    if (pendingQidBoxes.value.length >= 24) {
      message.warning('一次最多识别 24 个题号区，请先识别或清空后再继续框选。');
      return;
    }
    pendingQidBoxes.value = [
      ...pendingQidBoxes.value,
      {
        id: `Q${Date.now()}-${pendingQidBoxes.value.length + 1}`,
        x: payload.x,
        y: payload.y,
        width: payload.width,
        height: payload.height,
      },
    ];
    return;
  }
  // 客观题分区/绘制已移到「选择题批阅」（OmrWorkspace）；此处不再处理 omr 拖框。
  if (payload.kind === 'omr') {
    return;
  }
  if (payload.kind === 'question' && !payload.qid) {
    message.warning('请先选择题号再框选主观题区域。');
    return;
  }
  const paperId = selectedPaper.value.id;
  const isIdentity = payload.kind === 'identity';
  if (isIdentity) {
    setIdentityError(paperId, '');
    // 没有名册时只保存区域并提示，不进入 OCR loading（卡片显示“未导入名册”空态）。
    if (hasRoster.value) {
      recognizingIdentityPaperId.value = paperId;
    }
  }
  try {
    await wenyan.saveRegion(wenyan.projectId, {
      paperId,
      pageIndex: pageIndex.value,
      kind: payload.kind,
      qid: payload.qid,
      x: payload.x,
      y: payload.y,
      width: payload.width,
      height: payload.height,
      applyToAll: autoApplyRegions.value,
    });
  } catch (error) {
    message.error(`保存框选区域失败：${errorText(error)}`);
    if (isIdentity && recognizingIdentityPaperId.value === paperId) {
      recognizingIdentityPaperId.value = '';
    }
    return;
  }
  if (!isIdentity) {
    return;
  }
  // 身份区保存成功后立即读取身份并模糊匹配名册；失败只警告，不阻断。
  try {
    await recognizeIdentityAfterSave(paperId);
  } finally {
    if (recognizingIdentityPaperId.value === paperId) {
      recognizingIdentityPaperId.value = '';
    }
  }
}

async function handleDeleteRegion(region: WenyanRegion): Promise<void> {
  if (!wenyan.projectId || deletingRegionId.value) {
    return;
  }
  deletingRegionId.value = region.id;
  try {
    await wenyan.deleteRegion(wenyan.projectId, region.id, {
      applyToAll: autoApplyRegions.value,
    });
  } catch (error) {
    message.error(`删除框选区域失败：${errorText(error)}`);
  } finally {
    deletingRegionId.value = '';
  }
}

/**
 * 第九轮：批量导入由 `ImportEntitiesModal` 完成（选文件 / 分卷预览 / 确认导入）。
 * 弹窗 emit `imported(result)` 后：刷新项目与 Wenyan 状态 → 若导入前已有区域覆盖，
 * 自动套用到新导入的答卷 → 校验/恢复选中答卷 → 提示导入数量。
 */
async function handleImported(result: ScanImportCommitResult): Promise<void> {
  const projectId = wenyan.projectId;
  if (!projectId || importing.value) {
    return;
  }
  importing.value = true;
  // 导入前记录一份已有区域的源答卷（此时 store 仍是导入前状态）；导入成功后自动套用到新答卷。
  const sourceBeforeImport = regionCoverage.value.covered
    ? applySourcePaperId.value
    : '';
  try {
    await Promise.all([
      projectsStore.loadProjectDetail(projectId),
      wenyan.refresh(),
    ]);
    let appliedToImported = false;
    if (sourceBeforeImport) {
      try {
        await wenyan.applyRegionsToAll(projectId, {
          sourcePaperId: sourceBeforeImport,
        });
        appliedToImported = true;
      } catch (applyError) {
        message.warning(
          `答卷已导入，但自动套用已有区域失败：${errorText(applyError)}。可稍后点击“应用到全部答卷”重试。`,
        );
      }
    }
    // 保留当前选择；若此前没有答卷则自动选中第一份新答卷。
    ensureSelectedPaper();
    analyticsRefreshKey.value += 1;
    message.success(
      `已导入 ${result.addedPaperCount} 份答卷，共 ${result.addedPageCount} 页。${
        appliedToImported
          ? '已把已有的身份区/主观题区自动套用到新答卷。'
          : ''
      }`,
    );
  } catch (error) {
    message.error(`导入答卷后刷新失败：${errorText(error)}`);
  } finally {
    importing.value = false;
  }
}

/**
 * 第九轮：「管理答卷」删除后的刷新与选中修正。
 * 弹窗已逐份删除成功（`ids` 仅含成功删除的答卷）；这里刷新项目/状态，
 * 若当前选中的答卷被删除则回退到第一份（页码归 0），否则保留当前选择。
 */
async function handlePapersDeleted(ids: string[]): Promise<void> {
  const projectId = wenyan.projectId;
  if (!projectId || !ids.length) {
    return;
  }
  try {
    await Promise.all([
      projectsStore.loadProjectDetail(projectId),
      wenyan.refresh(),
    ]);
    ensureSelectedPaper();
    analyticsRefreshKey.value += 1;
    message.success(`已删除 ${ids.length} 份答卷`);
  } catch (error) {
    message.error(`删除答卷后刷新失败：${errorText(error)}`);
  }
}

async function handleRefresh(): Promise<void> {
  if (!wenyan.projectId || refreshing.value) {
    return;
  }
  refreshing.value = true;
  try {
    await Promise.all([
      projectsStore.loadProjectDetail(wenyan.projectId),
      wenyan.refresh(),
    ]);
    ensureSelectedPaper();
    if (!configDirty.value) {
      applyConfigFromState();
    }
    if (!omrDirty.value) {
      applyOmrFromState();
    }
    // 如果当前停留在「统计与导出」，同步重新拉取学情统计。
    analyticsRefreshKey.value += 1;
    message.success('已刷新考试项目与批阅数据。');
  } catch (error) {
    message.error(`刷新失败：${errorText(error)}`);
  } finally {
    refreshing.value = false;
  }
}

async function handleSaveConfig(): Promise<void> {
  // 「评分细则」侧栏的「保存配置」与「项目设置」的「保存考试设置」共用同一份 configDraft；
  // 成功提示按当前页签区分，失败提示沿用 saveDraft 内的统一文案。
  const saved = await saveDraft(true);
  if (saved) {
    message.success(
      activeTab.value === 'settings' ? '考试设置已保存。' : '评分细则已保存。',
    );
  }
}

/** ExamConfigEditor 材料映射校验状态：非法时禁用「保存配置」，saveDraft 同步拦截。 */
function handleMaterialsState(payload: {
  valid: boolean;
  error: string;
  usingSample: boolean;
}): void {
  materialsInvalid.value = !payload.valid;
  materialsError.value = payload.error || '';
}

/** 头部「阅卷助手」快捷入口：切到评分细则页并滚动/聚焦聊天输入框。 */
async function focusAssistantComposer(): Promise<void> {
  await nextTick();
  if (typeof requestAnimationFrame !== 'function') {
    const input = document.querySelector<HTMLTextAreaElement>(
      '.rubric-chat-panel .composer-input',
    );
    input?.focus();
    return;
  }
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      const input = document.querySelector<HTMLTextAreaElement>(
        '.rubric-chat-panel .composer-input',
      );
      if (!input) {
        return;
      }
      input.scrollIntoView({ block: 'center', behavior: 'smooth' });
      input.focus({ preventScroll: true });
    });
  });
}

async function openAssistant(): Promise<void> {
  if (!wenyan.projectId) {
    return;
  }
  activeTab.value = 'config';
  await focusAssistantComposer();
}

async function handleSaveOmrConfig(): Promise<void> {
  await saveOmrDraft(false);
}

async function handleLocateOmr(): Promise<void> {
  if (
    !wenyan.projectId ||
    !selectedPaper.value ||
    locatingOmr.value ||
    locatingOmrBlockIndex.value !== null
  ) {
    return;
  }
  if (!omrDraft.value.regions.length) {
    message.warning('请先框选客观题区域。');
    return;
  }
  if (!locatableOmrBlocks.value.length) {
    message.warning(
      '当前没有可自动定位的填涂块；手写答案表与异形分栏块分别按视觉识别 / 手动网格处理。',
    );
    return;
  }
  locatingOmr.value = true;
  // 第十轮：单次模型调用；带 operationId 以便停止本次自动定位（中止后不写入本次部分定位）。
  const opId = newOperationId('omr-locate');
  omrLocateOpId.value = opId;
  try {
    const saved = await saveOmrDraft(true);
    if (!saved) {
      return;
    }
    const state = await wenyan.locateOmrBoxes(wenyan.projectId, {
      paperId: selectedPaper.value.id,
      operationId: opId,
    });
    applyOmrFromState();
    let valid = 0;
    let total = 0;
    let locatedBlocks = 0;
    let completeBlocks = 0;
    let locatable = 0;
    for (const block of state.omr.regions ?? []) {
      const mode = block.mode ?? state.omr.mode;
      if (mode === 'hand' || block.columnCounts?.length) {
        continue;
      }
      locatable += 1;
      const located = countLocatedBoxes(
        block,
        resolveOmrOptionCount(block, state.omr.optionCount),
      );
      valid += located.valid;
      total += located.total;
      if (located.valid > 0) {
        locatedBlocks += 1;
      }
      if (located.complete) {
        completeBlocks += 1;
      }
    }
    if (locatable > 0 && completeBlocks === locatable) {
      message.success(
        `已完整定位 ${completeBlocks}/${locatable} 块 · ${valid}/${total} 框；用定位框。`,
      );
    } else if (locatedBlocks > 0) {
      message.warning(
        `已定位 ${locatedBlocks}/${locatable} 块 · ${valid}/${total} 框；未完整块回退手动网格，点“预览 / 调格”微调。`,
      );
    } else {
      message.warning(
        '没有返回可用选项框；继续用手动网格，或点“预览 / 调格”调整。',
      );
    }
  } catch (error) {
    if (isOperationCancelled(error)) {
      // 被“停止定位”中止：不写本次部分定位，不按错误处理；再次点击即可重试。
      message.info('已暂停自动定位；可再次点击继续');
    } else {
      message.error(`自动定位失败：${errorText(error)}`);
    }
  } finally {
    if (omrLocateOpId.value === opId) {
      omrLocateOpId.value = '';
    }
    locatingOmr.value = false;
  }
}

/** 只重新定位指定块；其它块已有定位框由后端保留。 */
async function handleLocateOmrBlock(index: number): Promise<void> {
  if (
    !wenyan.projectId ||
    locatingOmr.value ||
    locatingOmrBlockIndex.value !== null
  ) {
    return;
  }
  const block = omrDraft.value.regions[index];
  if (!block) {
    return;
  }
  if (omrBlockMode(block) === 'hand') {
    message.warning('手写块不需要定位选项框（整块交视觉模型）。');
    return;
  }
  if (block.columnCounts?.length) {
    message.warning('异形分栏块不支持自动定位，请用「预览 / 调格」。');
    return;
  }
  if (!selectedPaper.value) {
    message.warning('先选择一份答卷作为定位底图。');
    return;
  }
  locatingOmrBlockIndex.value = index;
  locatingOmr.value = true;
  // 第十轮：单次模型调用；带 operationId 以便停止本次自动定位（中止后不写入本次部分定位）。
  const opId = newOperationId('omr-locate');
  omrLocateOpId.value = opId;
  try {
    const saved = await saveOmrDraft(true);
    if (!saved) {
      return;
    }
    const payload: {
      paperId: string;
      blockIndex?: number;
      operationId?: string;
    } = {
      paperId: selectedPaper.value.id,
      blockIndex: index,
      operationId: opId,
    };
    const state = await wenyan.locateOmrBoxes(wenyan.projectId, payload);
    applyOmrFromState();
    const target =
      state.omr.regions?.[index] ?? omrDraft.value.regions[index] ?? block;
    const located = countLocatedBoxes(
      target,
      resolveOmrOptionCount(target, state.omr.optionCount),
    );
    if (located.complete) {
      message.success(
        `第 ${index + 1} 块已定位 ${located.valid}/${located.total} 框，用定位框。`,
      );
    } else {
      message.warning(
        `第 ${index + 1} 块定位 ${located.valid}/${located.total} 框，不完整；采样回退手动网格，可点“预览 / 调格”微调。`,
      );
    }
  } catch (error) {
    if (isOperationCancelled(error)) {
      // 被“停止定位”中止：不写本次部分定位，不按错误处理；再次点击即可重试。
      message.info('已暂停自动定位；可再次点击继续');
    } else {
      message.error(`第 ${index + 1} 块自动定位失败：${errorText(error)}`);
    }
  } finally {
    if (omrLocateOpId.value === opId) {
      omrLocateOpId.value = '';
    }
    locatingOmrBlockIndex.value = null;
    locatingOmr.value = false;
  }
}

async function handleClearOmrBlockLocate(index: number): Promise<void> {
  if (
    !wenyan.projectId ||
    locatingOmr.value ||
    locatingOmrBlockIndex.value !== null ||
    wenyan.savingConfig
  ) {
    return;
  }
  const block = omrDraft.value.regions[index];
  if (!block) {
    return;
  }
  updateOmrBlock(index, { locatedBoxes: null });
  const saved = await saveOmrDraft(true);
  if (saved) {
    message.success(`已清除第 ${index + 1} 块定位，改用手动网格。`);
  }
}

async function handleClearOmrLocate(): Promise<void> {
  if (
    !wenyan.projectId ||
    locatingOmr.value ||
    locatingOmrBlockIndex.value !== null
  ) {
    return;
  }
  for (const block of omrDraft.value.regions) {
    block.locatedBoxes = null;
  }
  syncOmrMirrors();
  const saved = await saveOmrDraft(true);
  if (saved) {
    message.success('已清除全部定位，改用手动网格。');
  }
}

// ---- 手动网格「预览 / 调格」弹窗 ----
const omrTuneBlock = computed<WenyanOmrBlock | null>(() =>
  tuneOmrBlockIndex.value !== null
    ? (omrDraft.value.regions[tuneOmrBlockIndex.value] ?? null)
    : null,
);
const omrTuneQuestionStart = computed(() => {
  const index = tuneOmrBlockIndex.value;
  if (index === null) {
    return 1;
  }
  return omrBlockRanges.value[index]?.start ?? 1;
});
const omrTuneOptionCount = computed(() =>
  resolveOmrOptionCount(omrTuneBlock.value, omrDraft.value.optionCount),
);
/** 弹窗底图：固定取「该块所在页」，而不是当前画布页；无对应页/图片时由弹窗显示空态。 */
const omrTuneImageSrc = computed(() => {
  const block = omrTuneBlock.value;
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

function openOmrTune(index: number): void {
  if (!omrDraft.value.regions[index]) {
    return;
  }
  tuneOmrBlockIndex.value = index;
}

function handleTuneModalVisibility(value: boolean): void {
  if (!value) {
    tuneOmrBlockIndex.value = null;
  }
}

/** 写入本块手动网格草稿（不自动保存配置；用户回「机读卡」点“保存机读配置”）。 */
function handleTuneOmrGridSave(payload: {
  labelRatio?: number;
  topSkip?: number;
  bottomSkip?: number;
  gapRatio?: number;
}): void {
  const index = tuneOmrBlockIndex.value;
  if (index === null) {
    return;
  }
  if (!omrDraft.value.regions[index]) {
    tuneOmrBlockIndex.value = null;
    return;
  }
  updateOmrBlock(index, {
    labelRatio: payload.labelRatio,
    topSkip: payload.topSkip,
    bottomSkip: payload.bottomSkip,
    gapRatio: payload.gapRatio,
  });
  tuneOmrBlockIndex.value = null;
  message.success(
    `第 ${index + 1} 块手动网格已写入草稿；记得在「选择题批阅」保存机读配置。`,
  );
}

function omrAttentionCount(paperId: string): number {
  const raw = omrResults.value.find((item) => item.paperId === paperId);
  const results = raw?.result.results ?? [];
  return results.filter((item) => Boolean(item.needsAttention)).length;
}

async function handleGenerateRubrics(): Promise<void> {
  if (!wenyan.projectId || wenyan.generating || stoppingRubricGen.value) {
    return;
  }
  const saved = await saveDraft(true);
  if (!saved) {
    return;
  }
  // 第十轮：单次模型调用 = 本次生成；带 operationId 以便“停止生成”中止本次请求（不做 token 级续传）。
  const opId = newOperationId('rubric-generate');
  rubricGenOpId.value = opId;
  try {
    const state = await wenyan.generateRubrics(wenyan.projectId, {
      operationId: opId,
    });
    applyConfigFromState();
    const firstRubric = state.config.questions.find(
      (question) => question.rubric?.text?.trim(),
    );
    if (firstRubric) {
      ensureActiveQid();
    }
    message.success('已根据参考答案生成评分细则，请检查后使用。');
  } catch (error) {
    if (isOperationCancelled(error)) {
      // 被“停止生成”中止：保留当前配置草稿与输入，不按错误处理；再次点击即可重发。
      message.info('已暂停生成评分细则；可再次点击继续');
    } else {
      message.error(`生成评分细则失败：${errorText(error)}`);
    }
  } finally {
    if (rubricGenOpId.value === opId) {
      rubricGenOpId.value = '';
    }
    stoppingRubricGen.value = false;
  }
}

/** 停止本次 AI 生成细则（单次模型调用）；草稿保留，可再次点击「AI 生成细则」继续。 */
async function handleRubricGenerateStop(): Promise<void> {
  if (stoppingRubricGen.value) {
    return;
  }
  const opId = rubricGenOpId.value;
  if (!opId) {
    return;
  }
  stoppingRubricGen.value = true;
  try {
    const cancelled = await window.neuromark.operations.cancel(opId);
    if (!cancelled) {
      stoppingRubricGen.value = false;
    }
  } catch (error) {
    stoppingRubricGen.value = false;
    message.warning(`停止生成评分细则失败：${errorText(error)}`);
  }
}

/* --------------------------------------------------------------------------
 * 阅卷助手自动应用（第八轮升级）
 *
 * 模型返回两类修改：
 * - suggestions：题目修改（label/type/points/standard/rubric，qid 须已存在）；
 * - edits：examConfig / materials / projectSettings / omrConfig / addQuestions /
 *   deleteQuestionIds（通用项目修改）。
 *
 * 应用顺序（与后端校验口径一致）：删除题目 → 新增题目 → 题目修改 → 考试配置/材料映射 →
 * 项目设置 → 机读设置；配置统一保存一次。每部分独立容错：失败保留草稿并给出警告，
 * 不静默丢失；全部成功后切副栏、高亮首个变化题号并提示摘要。
 * ------------------------------------------------------------------------ */
const ASSISTANT_QUESTION_TYPES = new Set([
  'ai',
  'exact',
  'numeric',
  'multi',
  'keyword',
  'regex',
  'manual',
  'choice',
]);
const ASSISTANT_IMAGE_DETAILS = new Set(['low', 'high', 'auto']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** 为缺省 id 的新增题目分配唯一数字题号（当前最大数字 id + 1，避开已占用 id）。 */
function nextAssistantQuestionId(taken: Set<string>): string {
  const numeric = configDraft.value.questions
    .map((question) => Number(question.id))
    .filter((value) => Number.isFinite(value) && value > 0);
  let next = numeric.length ? Math.floor(Math.max(...numeric)) + 1 : 1;
  while (taken.has(String(next))) {
    next += 1;
  }
  return String(next);
}

async function handleApplyRubricSuggestions(
  suggestions: WenyanRubricChatSuggestion[],
  edits?: WenyanAssistantEdits | null,
): Promise<void> {
  const projectId = wenyan.projectId;
  if (!projectId) {
    return;
  }
  // 材料映射文本框里有非法 JSON：先不应用任何修改，保留用户输入并提示修正。
  if (materialsInvalid.value) {
    message.error('材料映射 JSON 有误，请先修正后再应用阅卷助手的修改。');
    return;
  }
  const incomingSuggestions = Array.isArray(suggestions) ? suggestions : [];
  const incomingEdits: WenyanAssistantEdits | null =
    edits && typeof edits === 'object' ? edits : null;
  const summaryParts: string[] = [];
  const warnings: string[] = [];
  const updatedQids: string[] = [];
  const addedQids: string[] = [];
  const deletedQids: string[] = [];
  let configChanged = false;
  let omrChanged = false;
  let projectChanged = false;

  // ---- 1) 删除题目（不存在的跳过并记录警告） ----
  const deleteIds = Array.isArray(incomingEdits?.deleteQuestionIds)
    ? incomingEdits!.deleteQuestionIds
    : [];
  if (deleteIds.length) {
    const seen = new Set<string>();
    for (const rawId of deleteIds) {
      const qid = String(rawId ?? '').trim();
      if (!qid || seen.has(qid)) {
        continue;
      }
      seen.add(qid);
      const index = configDraft.value.questions.findIndex(
        (question) => String(question.id) === qid,
      );
      if (index < 0) {
        warnings.push(`当前草稿中找不到要删除的题号 ${qid}，已跳过。`);
        continue;
      }
      configDraft.value.questions.splice(index, 1);
      deletedQids.push(qid);
      configChanged = true;
    }
    if (deletedQids.length) {
      summaryParts.push(`删除 ${deletedQids.length} 题`);
    }
  }

  // ---- 2) 新增题目（最多 20 道；缺 id 时生成唯一数字题号） ----
  const rawAdds = Array.isArray(incomingEdits?.addQuestions)
    ? incomingEdits!.addQuestions
    : [];
  if (rawAdds.length) {
    if (rawAdds.length > 20) {
      warnings.push('新增题目最多 20 道，超出部分未添加。');
    }
    const taken = new Set(
      configDraft.value.questions.map((question) => String(question.id)),
    );
    for (const rawItem of rawAdds.slice(0, 20)) {
      if (!isRecord(rawItem)) {
        continue;
      }
      const rawId = rawItem.id == null ? '' : String(rawItem.id).trim();
      if (rawId && taken.has(rawId)) {
        warnings.push(`题目 ${rawId} 已存在，已跳过新增。`);
        continue;
      }
      const id = rawId || nextAssistantQuestionId(taken);
      if (taken.has(id)) {
        warnings.push(`新增题目 id ${id} 冲突，已跳过。`);
        continue;
      }
      const typeRaw = typeof rawItem.type === 'string' ? rawItem.type.trim() : '';
      const type = ASSISTANT_QUESTION_TYPES.has(typeRaw) ? typeRaw : 'ai';
      const rawPoints = finiteNumber(rawItem.points);
      const points =
        rawPoints == null ? 10 : clampNumber(round2(rawPoints), 0.5, 1000);
      const standard =
        typeof rawItem.standard === 'string' ? rawItem.standard.trim() : '';
      const rubricText =
        typeof rawItem.rubric === 'string' ? rawItem.rubric.trim() : '';
      const label = typeof rawItem.label === 'string' ? rawItem.label.trim() : '';
      configDraft.value.questions.push({
        id,
        label,
        type,
        points,
        standard,
        rubric: { text: rubricText },
      });
      taken.add(id);
      addedQids.push(id);
      configChanged = true;
    }
    if (addedQids.length) {
      summaryParts.push(`新增 ${addedQids.length} 题`);
    }
  }

  // ---- 3) 题目修改建议（扩展字段：label/type/points/standard/rubric；仅提供且有效时写入） ----
  if (incomingSuggestions.length) {
    for (const suggestion of incomingSuggestions) {
      const qid = String(suggestion?.qid ?? '').trim();
      if (!qid) {
        continue;
      }
      const question = configDraft.value.questions.find(
        (item) => String(item.id) === qid,
      );
      if (!question) {
        warnings.push(
          `当前草稿中找不到题号 ${qid}（可能题目已被修改或删除），未写入。`,
        );
        continue;
      }
      let changed = false;

      if (typeof suggestion.label === 'string') {
        const label = suggestion.label.trim();
        if (label && question.label !== label) {
          question.label = label.slice(0, 200);
          changed = true;
        }
      }
      if (typeof suggestion.type === 'string' && suggestion.type.trim()) {
        const type = suggestion.type.trim();
        if (ASSISTANT_QUESTION_TYPES.has(type)) {
          if (question.type !== type) {
            question.type = type;
            changed = true;
          }
        } else {
          warnings.push(`第 ${qid} 题题型“${type}”无效，未修改。`);
        }
      }
      if (suggestion.points != null) {
        const rawPoints = finiteNumber(suggestion.points);
        if (rawPoints == null) {
          warnings.push(`第 ${qid} 题分值无效，未修改。`);
        } else {
          // clamp 到 >0（最小 0.5，最大 1000，保留两位小数）。
          const points = clampNumber(round2(rawPoints), 0.5, 1000);
          if (question.points !== points) {
            question.points = points;
            changed = true;
          }
        }
      }
      if (typeof suggestion.standard === 'string') {
        const standard = suggestion.standard.trim();
        if (standard && question.standard !== standard) {
          question.standard = standard;
          changed = true;
        }
      }
      if (typeof suggestion.rubric === 'string') {
        const rubricText = suggestion.rubric.trim();
        if (rubricText) {
          const currentText =
            question.rubric && typeof question.rubric === 'object'
              ? String(question.rubric.text ?? '')
              : '';
          if (currentText !== rubricText) {
            question.rubric = {
              ...(question.rubric && typeof question.rubric === 'object'
                ? question.rubric
                : { text: '' }),
              text: rubricText,
            };
            changed = true;
          }
        }
      }
      if (changed) {
        configChanged = true;
        if (!updatedQids.includes(qid)) {
          updatedQids.push(qid);
        }
      }
    }
    if (updatedQids.length) {
      summaryParts.push(`更新 ${updatedQids.length} 题`);
    }
  }

  // ---- 4) 考试配置（白名单 subject/stage/notes/referenceText/confidenceThreshold/
  //         rounding/ignoreRedInk/recognitionEngine/passMode；校验并夹取） ----
  const rawExam = incomingEdits?.examConfig;
  if (isRecord(rawExam)) {
    const labels: string[] = [];
    if (typeof rawExam.subject === 'string') {
      // 与后端一致：允许空串（清空学科）。
      const value = rawExam.subject.trim();
      if (value.length <= 100) {
        if (configDraft.value.subject !== value) {
          configDraft.value.subject = value;
          labels.push('学科');
        }
      } else {
        warnings.push('学科最多 100 个字符，未修改。');
      }
    }
    if (typeof rawExam.stage === 'string') {
      const value = rawExam.stage.trim();
      if (value.length <= 100) {
        if (configDraft.value.stage !== value) {
          configDraft.value.stage = value;
          labels.push('学段');
        }
      } else {
        warnings.push('学段最多 100 个字符，未修改。');
      }
    }
    if (typeof rawExam.notes === 'string') {
      const value = rawExam.notes.trim();
      if (configDraft.value.notes !== value) {
        configDraft.value.notes = value;
        labels.push('备注');
      }
    }
    if (typeof rawExam.referenceText === 'string') {
      const value = rawExam.referenceText.trim();
      if (configDraft.value.referenceText !== value) {
        configDraft.value.referenceText = value;
        labels.push('参考答案');
      }
    }
    if (rawExam.confidenceThreshold != null) {
      const raw = finiteNumber(rawExam.confidenceThreshold);
      if (raw == null) {
        warnings.push('识别把握阈值无效，未修改。');
      } else {
        const value = clampNumber(raw, 0, 1);
        if (configDraft.value.confidenceThreshold !== value) {
          configDraft.value.confidenceThreshold = value;
          labels.push('识别阈值');
        }
      }
    }
    if (rawExam.rounding != null) {
      const raw = finiteNumber(rawExam.rounding);
      if (raw == null) {
        warnings.push('分值取整粒度无效，未修改。');
      } else {
        // 与后端 schema 对齐：>0 且 ≤100（前端输入框常规范围 0.01–10）。
        const value = clampNumber(round2(raw), 0.01, 100);
        if (configDraft.value.rounding !== value) {
          configDraft.value.rounding = value;
          labels.push('取整粒度');
        }
      }
    }
    if (typeof rawExam.ignoreRedInk === 'boolean') {
      if (configDraft.value.ignoreRedInk !== rawExam.ignoreRedInk) {
        configDraft.value.ignoreRedInk = rawExam.ignoreRedInk;
        labels.push('忽略红笔');
      }
    }
    if (typeof rawExam.recognitionEngine === 'string') {
      const value = rawExam.recognitionEngine.trim();
      if (value === 'cloud' || value === 'local') {
        if (configDraft.value.recognitionEngine !== value) {
          configDraft.value.recognitionEngine = value;
          labels.push('识别方式');
        }
      } else {
        warnings.push(`识别方式“${value}”无效，未修改。`);
      }
    }
    if (typeof rawExam.passMode === 'string') {
      const value = rawExam.passMode.trim();
      if (value === 'two-pass' || value === 'single') {
        if (configDraft.value.passMode !== value) {
          configDraft.value.passMode = value;
          labels.push('批阅模式');
        }
      } else {
        warnings.push(`批阅模式“${value}”无效，未修改。`);
      }
    }
    if (labels.length) {
      configChanged = true;
      summaryParts.push(`考试配置（${labels.join('、')}）`);
    }
  }

  // ---- 5) 材料映射（整表替换；null / 空对象 = 清空） ----
  if (
    incomingEdits &&
    Object.prototype.hasOwnProperty.call(incomingEdits, 'materials') &&
    incomingEdits.materials !== undefined
  ) {
    const raw = incomingEdits.materials;
    let nextMaterials: Record<string, unknown> | null = null;
    if (raw === null) {
      nextMaterials = {};
    } else if (isRecord(raw)) {
      try {
        nextMaterials = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>;
      } catch {
        nextMaterials = null;
      }
    }
    if (nextMaterials) {
      const beforeKey = JSON.stringify(configDraft.value.materials ?? {});
      const afterKey = JSON.stringify(nextMaterials);
      if (beforeKey !== afterKey) {
        configDraft.value.materials = nextMaterials;
        configChanged = true;
        summaryParts.push('材料映射');
      }
    } else {
      warnings.push('材料映射格式无效，未应用。');
    }
  }

  // ---- 6) 项目设置：name 走 updateProjectName；其余白名单字段合并进完整 ProjectSettings ----
  const rawProject = incomingEdits?.projectSettings;
  if (isRecord(rawProject)) {
    const currentMeta =
      (projectsStore.detail?.project.id === projectId
        ? projectsStore.detail?.project
        : null) ??
      projectsStore.projects.find((project) => project.id === projectId) ??
      null;
    const currentSettings: ProjectSettings = currentMeta?.settings ?? {
      gradingConcurrency: 1,
      drawRegions: false,
      defaultImageDetail: 'high',
      enableScanPostProcess: false,
      skipScanProcessing: false,
      scanMarginRatio: 1,
      studentRoster: null,
    };
    const nextSettings: ProjectSettings = { ...currentSettings };
    const labels: string[] = [];
    let nextName: string | null = null;

    if (typeof rawProject.name === 'string') {
      const name = rawProject.name.trim();
      if (!name || name.length > 120) {
        warnings.push('项目名称需为 1–120 个字符，未修改。');
      } else if (name !== currentMeta?.name) {
        nextName = name;
        labels.push('项目名称');
      }
    }
    if (rawProject.gradingConcurrency != null) {
      const raw = finiteNumber(rawProject.gradingConcurrency);
      if (raw == null) {
        warnings.push('批阅并发无效，未修改。');
      } else {
        const value = clampInt(raw, 1, 8);
        if (nextSettings.gradingConcurrency !== value) {
          nextSettings.gradingConcurrency = value;
          labels.push('批阅并发');
        }
      }
    }
    if (typeof rawProject.defaultImageDetail === 'string') {
      const value = rawProject.defaultImageDetail.trim();
      if (ASSISTANT_IMAGE_DETAILS.has(value)) {
        if (nextSettings.defaultImageDetail !== value) {
          nextSettings.defaultImageDetail =
            value as ProjectSettings['defaultImageDetail'];
          labels.push('图像细节');
        }
      } else {
        warnings.push(`图像细节“${value}”无效，未修改。`);
      }
    }
    if (rawProject.scanMarginRatio != null) {
      const raw = finiteNumber(rawProject.scanMarginRatio);
      if (raw == null) {
        warnings.push('扫描裕度无效，未修改。');
      } else {
        const value = clampNumber(round2(raw), 1, 10);
        if (nextSettings.scanMarginRatio !== value) {
          nextSettings.scanMarginRatio = value;
          labels.push('扫描裕度');
        }
      }
    }
    if (typeof rawProject.enableScanPostProcess === 'boolean') {
      if (nextSettings.enableScanPostProcess !== rawProject.enableScanPostProcess) {
        nextSettings.enableScanPostProcess = rawProject.enableScanPostProcess;
        labels.push('扫描后处理');
      }
    }
    if (typeof rawProject.skipScanProcessing === 'boolean') {
      if (nextSettings.skipScanProcessing !== rawProject.skipScanProcessing) {
        nextSettings.skipScanProcessing = rawProject.skipScanProcessing;
        labels.push('跳过扫描处理');
      }
    }
    if (typeof rawProject.drawRegions === 'boolean') {
      if (nextSettings.drawRegions !== rawProject.drawRegions) {
        nextSettings.drawRegions = rawProject.drawRegions;
        labels.push('绘制批阅区域');
      }
    }
    if (labels.length) {
      try {
        if (nextName) {
          await projectsStore.updateProjectName(projectId, nextName);
        }
        const settingsChanged =
          JSON.stringify(nextSettings) !== JSON.stringify(currentSettings);
        if (settingsChanged) {
          await projectsStore.updateProjectSettings(projectId, nextSettings);
        }
        await projectsStore.loadProjectDetail(projectId);
        projectChanged = true;
        summaryParts.push(`项目设置（${labels.join('、')}）`);
      } catch (error) {
        warnings.push(`项目设置保存失败：${errorText(error)}`);
      }
    }
  }

  // ---- 7) 机读设置：白名单字段合并进当前 state.omr（保留区域/版式/定位框/规则覆盖等），
  //         通过 wenyan.saveOmrConfig 保存；失败给出警告、不改动现有配置。 ----
  const rawOmr = incomingEdits?.omrConfig;
  if (isRecord(rawOmr)) {
    const currentOmr = wenyan.state?.omr;
    if (!currentOmr) {
      warnings.push('当前项目没有可用的机读配置，机读设置未应用。');
    } else {
      const base: WenyanOmrConfigInput = cloneOmrInput({
        enabled: currentOmr.enabled,
        questionCount: currentOmr.questionCount,
        optionCount: currentOmr.optionCount,
        scores: [...currentOmr.scores],
        answerKey: currentOmr.answerKey,
        modes: [...currentOmr.modes],
        multiMaxSelect: currentOmr.multiMaxSelect,
        wrongPoint: currentOmr.wrongPoint,
        defaultScore: currentOmr.defaultScore ?? 2,
        defaultMode: currentOmr.defaultMode ?? 'single',
        layout: { ...currentOmr.layout },
        region: currentOmr.region ? { ...currentOmr.region } : null,
        locatedBoxes: currentOmr.locatedBoxes
          ? (JSON.parse(JSON.stringify(currentOmr.locatedBoxes)) as WenyanOmrConfigInput['locatedBoxes'])
          : null,
        regions: JSON.parse(
          JSON.stringify(currentOmr.regions ?? []),
        ) as WenyanOmrBlock[],
        ruleOverrides: JSON.parse(
          JSON.stringify(currentOmr.ruleOverrides ?? []),
        ) as WenyanOmrConfigInput['ruleOverrides'],
        mode: currentOmr.mode,
        alignEnabled: currentOmr.alignEnabled,
        alignMinCorrelation: currentOmr.alignMinCorrelation,
        alignMaxSide: currentOmr.alignMaxSide,
        alignMotion: currentOmr.alignMotion,
      });
      const labels: string[] = [];

      if (typeof rawOmr.enabled === 'boolean') {
        if (base.enabled !== rawOmr.enabled) {
          base.enabled = rawOmr.enabled;
          labels.push('启用机读');
        }
      }
      if (rawOmr.questionCount != null) {
        const raw = finiteNumber(rawOmr.questionCount);
        if (raw == null) {
          warnings.push('机读题量无效，未修改。');
        } else {
          const value = clampInt(raw, 1, 100);
          if (base.questionCount !== value) {
            base.questionCount = value;
            labels.push('题量');
          }
        }
      }
      if (rawOmr.optionCount != null) {
        const raw = finiteNumber(rawOmr.optionCount);
        if (raw == null) {
          warnings.push('机读选项数无效，未修改。');
        } else {
          const value = clampInt(raw, 2, 8);
          if (base.optionCount !== value) {
            base.optionCount = value;
            labels.push('选项数');
          }
        }
      }
      if (typeof rawOmr.answerKey === 'string') {
        let value = rawOmr.answerKey.trim();
        if (value.length > 4000) {
          value = value.slice(0, 4000);
          warnings.push('机读答案键过长，已截断为 4000 字符。');
        }
        if (base.answerKey !== value) {
          base.answerKey = value;
          labels.push('答案键');
        }
      }
      if (Array.isArray(rawOmr.scores)) {
        const nextScores: number[] = [];
        let invalid = false;
        const fallbackScore = clampNumber(round2(base.defaultScore ?? 2), 0, 1000);
        for (const item of rawOmr.scores.slice(0, 100)) {
          const raw = finiteNumber(item);
          if (raw == null) {
            invalid = true;
            nextScores.push(fallbackScore);
          } else {
            nextScores.push(clampNumber(round2(raw), 0, 1000));
          }
        }
        if (invalid) {
          warnings.push('部分机读分值无效，已用默认分值替代。');
        }
        base.scores = nextScores;
        labels.push('每题分值');
      }
      if (Array.isArray(rawOmr.modes)) {
        const nextModes: WenyanOmrConfigInput['modes'] = [];
        for (const item of rawOmr.modes.slice(0, 100)) {
          const mode = typeof item === 'string' ? item.trim() : '';
          nextModes.push(mode === 'partial' || mode === 'exact' ? mode : 'single');
        }
        base.modes = nextModes;
        labels.push('判分方式');
      }
      if (rawOmr.multiMaxSelect != null) {
        const raw = finiteNumber(rawOmr.multiMaxSelect);
        if (raw == null) {
          warnings.push('多选上限无效，未修改。');
        } else {
          const value = clampInt(raw, 2, 7);
          if (base.multiMaxSelect !== value) {
            base.multiMaxSelect = value;
            labels.push('多选上限');
          }
        }
      }
      if (rawOmr.wrongPoint != null) {
        const raw = finiteNumber(rawOmr.wrongPoint);
        if (raw == null) {
          warnings.push('错选扣分无效，未修改。');
        } else {
          const value = clampNumber(round2(raw), -1000, 1000);
          if (base.wrongPoint !== value) {
            base.wrongPoint = value;
            labels.push('错选扣分');
          }
        }
      }

      // 对齐 scores / modes 长度到 questionCount（后端会再规范化；先保证结构完整）。
      const targetCount = clampInt(base.questionCount, 1, 100);
      base.questionCount = targetCount;
      const fallbackScore = clampNumber(round2(base.defaultScore ?? 2), 0, 1000);
      while (base.scores.length < targetCount) {
        base.scores.push(fallbackScore);
      }
      base.scores.length = targetCount;
      const fallbackMode: WenyanOmrConfigInput['modes'][number] =
        base.defaultMode === 'partial' || base.defaultMode === 'exact'
          ? base.defaultMode
          : 'single';
      while (base.modes.length < targetCount) {
        base.modes.push(fallbackMode);
      }
      base.modes.length = targetCount;

      if (labels.length) {
        try {
          await wenyan.saveOmrConfig(projectId, base);
          await wenyan.refresh();
          applyOmrFromState();
          omrChanged = true;
          summaryParts.push(`机读设置（${labels.join('、')}）`);
        } catch (error) {
          warnings.push(`机读设置保存失败：${errorText(error)}`);
        }
      }
    }
  }

  // ---- 8) 配置统一保存（题目增删改 + 考试配置 + 材料映射） ----
  let configSaved = true;
  if (configChanged) {
    configDirty.value = true;
    configSaved = await saveDraft(true);
    if (!configSaved) {
      warnings.push('配置自动保存失败：已保留草稿，请检查后点“保存配置”。');
    }
  }

  // 保存后的最终一致状态（失败不阻塞提示）。
  if (configChanged || projectChanged || omrChanged) {
    await Promise.allSettled([
      wenyan.refresh(),
      projectsStore.loadProjectDetail(projectId),
    ]);
  }

  // ---- 9) 副栏展开 / 高亮首个变化题号 / 提示摘要与警告 ----
  // 第九轮：考试上下文已迁到「项目设置」，副栏只展示题目与细则；无论改的是题目、考试配置还是材料，都展开副栏。
  const hasQuestionChange =
    updatedQids.length > 0 || addedQids.length > 0 || deletedQids.length > 0;
  rubricSideCollapsed.value = false;

  const targetQid = hasQuestionChange
    ? (updatedQids[0] ?? addedQids[0] ?? '')
    : '';
  if (targetQid) {
    await nextTick();
    highlightQid.value = '';
    await nextTick();
    highlightQid.value = targetQid;
    scheduleHighlightClear();
  }

  if (warnings.length) {
    const warningText = warnings.join(' ');
    message.warning(
      warningText.length > 360 ? `${warningText.slice(0, 360)}…` : warningText,
    );
  }
  if (summaryParts.length) {
    const summary = `已应用：${summaryParts.join(' · ')}`;
    if (configChanged && !configSaved) {
      message.warning(`${summary}（配置自动保存失败，请检查后点“保存配置”）`);
    } else {
      message.success(summary);
    }
  } else if (!warnings.length) {
    message.info('这条建议没有可应用的修改。');
  }
}

/** 试阅讨论抽屉里 agent 自动应用后的刷新（保存由 handleApplyRubricSuggestions 完成）。 */
async function handleTrialUpdated(): Promise<void> {
  if (!wenyan.projectId) {
    return;
  }
  await Promise.all([
    wenyan.refresh().catch(() => undefined),
    projectsStore.loadProjectDetail(wenyan.projectId).catch(() => undefined),
  ]);
}

/* --------------------------------------------------------------------------
 * 第十轮：任务暂停 / 继续 / 重新批阅全部 / 取消
 * 入口：顶部 TaskDock、主观题框选任务卡、头部「开始/继续批阅」、身份区任务控件、继续确认弹窗。
 * 说明：
 * - 继续（snapshot）：先 getResumeInfo 检测变更；有变更 → 弹窗；无变更 → 直接用任务快照继续。
 *   沿用原配置继续不会保存当前未保存的配置/机读草稿（避免改动任务快照），草稿保留。
 * - 重新批阅全部（regrade）：始终先打开确认弹窗（展示变更项、待续/已完成/人工复核数量与覆盖警告）；
 *   真正重批前会静默保存未保存的配置/机读草稿，确保按当前所见的新配置重批。
 * ------------------------------------------------------------------------ */
function openResumeDialog(info: WenyanResumeInfo): void {
  resumeDialogInfo.value = info;
  resumeDialogShow.value = true;
}

function closeResumeDialog(): void {
  resumeDialogShow.value = false;
  resumeDialogInfo.value = null;
}

/** 继续任务：getResumeInfo → 有变更弹窗 / 无变更直接 snapshot。 */
async function handleTaskResumeClick(
  target?: WenyanGradingJob | null,
): Promise<void> {
  if (
    !wenyan.projectId ||
    taskActionBusy.value ||
    resumeInfoLoading.value ||
    wenyan.starting ||
    wenyan.cancelling
  ) {
    return;
  }
  if (activeJob.value && isActiveJob(activeJob.value)) {
    message.warning(
      '当前已有任务在进行中，请等待完成或先暂停后再继续未完成任务。',
    );
    return;
  }
  const job = target ?? resumableJob.value;
  if (!job) {
    return;
  }
  resumeInfoLoading.value = true;
  try {
    const raw = await wenyan.getResumeInfo(wenyan.projectId, job.id);
    const info = withDraftChangeFields(raw);
    if (resumeInfoHasChanges(info)) {
      openResumeDialog(info);
      return;
    }
    await doResumeTask(job, 'snapshot');
  } catch (error) {
    message.error(`读取继续任务信息失败：${errorText(error)}`);
  } finally {
    resumeInfoLoading.value = false;
  }
}

/** 重新批阅全部：始终先打开确认弹窗，再由弹窗的 `.resume-regrade-btn` 触发实际重批。 */
async function handleTaskRegrade(): Promise<void> {
  if (
    !wenyan.projectId ||
    taskActionBusy.value ||
    resumeInfoLoading.value ||
    wenyan.starting ||
    wenyan.cancelling
  ) {
    return;
  }
  if (activeJob.value && isActiveJob(activeJob.value)) {
    message.warning(
      '当前已有任务在进行中，请等待完成或先暂停后再重新批阅。',
    );
    return;
  }
  const job = resumableJob.value;
  if (!job) {
    return;
  }
  resumeInfoLoading.value = true;
  try {
    const raw = await wenyan.getResumeInfo(wenyan.projectId, job.id);
    openResumeDialog(withDraftChangeFields(raw));
  } catch (error) {
    message.error(`读取继续任务信息失败：${errorText(error)}`);
  } finally {
    resumeInfoLoading.value = false;
  }
}

/** 实际执行继续：`snapshot` 沿用快照；`regrade` 先保存未保存的配置/机读草稿，再按新配置重批全部。 */
async function doResumeTask(
  job: WenyanGradingJob,
  mode: 'snapshot' | 'regrade',
  extra: { forceOcr?: boolean } = {},
): Promise<boolean> {
  const projectId = wenyan.projectId;
  if (!projectId) {
    return false;
  }
  taskActionBusy.value = true;
  try {
    if (mode === 'regrade') {
      // 「按新配置重新批阅全部」：先保存未保存的配置/机读草稿，确保使用当前所见的新配置。
      if (configDirty.value) {
        const saved = await saveDraft(true);
        if (!saved) {
          return false;
        }
      }
      if (omrDirty.value) {
        const savedOmr = await saveOmrDraft(true);
        if (!savedOmr) {
          return false;
        }
      }
    }
    const updated = await wenyan.resumeTask(projectId, job.id, {
      mode,
      forceOcr: extra.forceOcr,
    });
    if (updated.kind === 'identity') {
      identityJobSeenActive = updated.id;
      identityJobObserved = updated.id;
    }
    if (mode === 'regrade') {
      message.success(
        `已按新配置重新批阅全部（共 ${updated.total} 份）；已完成与人工复核结果将被覆盖。`,
      );
    } else if (updated.status === 'completed' || updated.status === 'failed') {
      message.info(
        updated.status === 'completed'
          ? `${jobKindLabel(updated.kind)}任务已全部完成（共 ${updated.total} 份），无需继续。`
          : `${jobKindLabel(updated.kind)}任务没有可继续的答卷；已完成 ${updated.completed} / 共 ${updated.total} 份。`,
      );
    } else {
      const dirtyNote =
        configDirty.value || omrDirty.value
          ? '未保存的配置/机读草稿不会生效；'
          : '';
      message.success(
        `已继续${jobKindLabel(updated.kind)}任务：沿用任务开始时的配置快照，只处理待续/失败答卷（已完成 ${updated.completed} / 共 ${updated.total} 份）。${dirtyNote}`,
      );
    }
    return true;
  } catch (error) {
    message.error(`继续任务失败：${errorText(error)}`);
    return false;
  } finally {
    taskActionBusy.value = false;
  }
}

async function handleResumeDialogSnapshot(): Promise<void> {
  const info = resumeDialogInfo.value;
  if (!info || taskActionBusy.value || wenyan.starting) {
    return;
  }
  const ok = await doResumeTask(info.job, 'snapshot');
  if (ok) {
    closeResumeDialog();
  }
}

async function handleResumeDialogRegrade(
  options?: { forceOcr?: boolean },
): Promise<void> {
  const info = resumeDialogInfo.value;
  if (!info || taskActionBusy.value || wenyan.starting) {
    return;
  }
  // 覆盖保护由 ResumeTaskDialog 负责（manualReviewedCount>0 时需勾选 `.resume-regrade-confirm-check`）。
  const ok = await doResumeTask(info.job, 'regrade', {
    forceOcr: Boolean(options?.forceOcr),
  });
  if (ok) {
    closeResumeDialog();
  }
}

function handleResumeDialogCancel(): void {
  if (taskActionBusy.value || wenyan.starting) {
    return;
  }
  closeResumeDialog();
}

/** 暂停当前任务：`now` 立即中止在途请求；`after-current` 完成当前份后暂停。 */
async function handleTaskPause(
  mode: 'now' | 'after-current' = 'now',
): Promise<void> {
  if (
    !wenyan.projectId ||
    taskActionBusy.value ||
    wenyan.cancelling ||
    wenyan.starting
  ) {
    return;
  }
  const job = activeJob.value;
  if (!job || !isActiveJob(job)) {
    return;
  }
  if (['pausing', 'cancelling', 'resuming'].includes(job.status)) {
    return;
  }
  taskActionBusy.value = true;
  try {
    const updated = await wenyan.pauseTask(wenyan.projectId, job.id, { mode });
    const kind = jobKindLabel(updated.kind);
    const pending = Math.max(
      0,
      updated.total - updated.completed - updated.failed,
    );
    if (updated.status === 'paused') {
      message.info(
        `${kind}任务已暂停：已完成 ${updated.completed} / 共 ${updated.total} 份，待续 ${pending} 份；可在任务条继续。`,
      );
    } else if (
      updated.status === 'completed' ||
      updated.status === 'partial' ||
      updated.status === 'failed'
    ) {
      message.info(`${kind}任务已结束，无需暂停。`);
    } else if (mode === 'after-current') {
      message.info(
        `将在当前份完成后暂停${kind}任务；已完成的 ${updated.completed} 份会保留。`,
      );
    } else {
      message.info(
        `正在暂停${kind}任务：将中止在途请求；已完成的 ${updated.completed} 份会保留。`,
      );
    }
  } catch (error) {
    message.error(`暂停任务失败：${errorText(error)}`);
  } finally {
    taskActionBusy.value = false;
  }
}

/** 取消运行中任务 / 放弃可继续任务；已完成结果保留。 */
async function handleTaskCancel(): Promise<void> {
  if (!wenyan.projectId || taskActionBusy.value || wenyan.cancelling) {
    return;
  }
  const job = activeJob.value ?? resumableJob.value;
  if (!job) {
    return;
  }
  const wasResumable = !isActiveJob(job);
  const kind = jobKindLabel(job.kind);
  taskActionBusy.value = true;
  try {
    const updated = await wenyan.cancelGrading(wenyan.projectId, job.id);
    if (wasResumable) {
      message.info(
        `已放弃未完成的${kind}任务；已完成的 ${updated.completed} 份结果保留。`,
      );
    } else if (updated.status === 'cancelled') {
      message.info(
        `已取消${kind}任务；已完成的 ${updated.completed} 份结果保留。`,
      );
    } else {
      message.info(
        `已请求取消${kind}任务，正在等待当前模型请求安全结束；已完成结果会保留。`,
      );
    }
  } catch (error) {
    message.error(`取消任务失败：${errorText(error)}`);
  } finally {
    taskActionBusy.value = false;
  }
}

/** 试阅确认后「正式批阅全部」：若有可继续的正式批阅任务则继续；否则启动新的正式批阅任务
 *  （显式开始正式批阅时，后端会按约定放弃旧的可继续试阅任务）。 */
async function handleTrialStartFormal(): Promise<void> {
  await handleStartGrading({ trialFormal: true });
}

async function handleStartGrading(
  options: { trialFormal?: boolean } = {},
): Promise<void> {
  if (
    !wenyan.projectId ||
    activeJob.value ||
    wenyan.starting ||
    taskActionBusy.value ||
    resumeInfoLoading.value
  ) {
    return;
  }
  // 第十轮：有可继续任务时优先走继续流程（不保存草稿、不覆盖任务快照）。
  const resumable = resumableJob.value;
  if (resumable) {
    if (
      resumable.kind === 'grading' ||
      (resumable.kind === 'trial' && !options.trialFormal)
    ) {
      await handleTaskResumeClick(resumable);
      return;
    }
    if (resumable.kind !== 'trial') {
      message.warning(
        `当前有未完成的${jobKindLabel(resumable.kind)}任务，请先在任务条继续或放弃。`,
      );
      return;
    }
    // options.trialFormal && resumable.kind === 'trial'：显式“正式批阅全部”，按新任务启动。
  }
  if (locatingOmr.value) {
    message.warning('正在自动定位选项框，请等待完成后再开始批阅。');
    return;
  }
  if (materialsInvalid.value) {
    message.error('材料映射 JSON 有误，请先修正');
    return;
  }
  if (omrMissingRegion.value) {
    message.warning(
      '已启用机读，请先到「选择题批阅」新增分区并框选客观题区域。',
    );
    return;
  }
  if (!subjectiveReady.value && !omrReady.value) {
    message.warning(
      '请先在「评分细则」中添加题目，或在「选择题批阅」中启用机读并分区。',
    );
    return;
  }
  if (configDirty.value || configDraft.value.questions.length) {
    const saved = await saveDraft(true);
    if (!saved) {
      return;
    }
  }
  // 客观题分区/配置由内嵌「选择题批阅」自行保存；这里只同步 workbench 镜像，
  // 不拿旧草稿回写，避免覆盖刚在选择题批阅里做的修改。
  if (omrDirty.value) {
    const savedOmr = await saveOmrDraft(true);
    if (!savedOmr) {
      return;
    }
  } else {
    applyOmrFromState();
  }
  if (
    configDraft.value.questions.length > 0 &&
    !gradablePaperCount.value &&
    !omrReady.value
  ) {
    message.warning('请先在「主观题框选」为至少一份答卷框选主观题区域。');
    return;
  }
  try {
    await wenyan.startGrading(wenyan.projectId);
    message.success(
      omrReady.value
        ? '已开始批阅（含机读），进度会实时更新。'
        : '已开始批阅，进度和活动槽位会实时更新。',
    );
  } catch (error) {
    message.error(`启动批阅失败：${errorText(error)}`);
  }
}

async function handleGradeOnly(paperIds: string[]): Promise<void> {
  if (
    !wenyan.projectId ||
    activeJob.value ||
    wenyan.starting ||
    !paperIds.length
  ) {
    return;
  }
  if (configDirty.value) {
    const saved = await saveDraft(true);
    if (!saved) {
      return;
    }
  }
  try {
    await wenyan.startGrading(wenyan.projectId, {
      gradeOnly: true,
      paperIds,
    });
    message.success('已开始仅补判分：沿用上一轮抄录，不重新识别。');
  } catch (error) {
    message.error(`启动补判分失败：${errorText(error)}`);
  }
}

/** 兼容旧任务卡取消入口：统一委托给 handleTaskCancel（运行中取消 / 可继续放弃）。 */
async function handleCancelGrading(): Promise<void> {
  await handleTaskCancel();
}

async function handleCreateProject(input: CreateProjectInput): Promise<void> {
  // 材料映射非法时不能切到新项目（与 selectProject 的拦截保持一致），避免“项目已创建但仍停在旧项目”。
  if (wenyan.projectId && materialsInvalid.value) {
    message.error('材料映射 JSON 有误，请先修正');
    return;
  }
  if (wenyan.projectId && configDirty.value) {
    const saved = await saveDraft(true);
    if (!saved) {
      return;
    }
  }
  if (wenyan.projectId && omrDirty.value) {
    const saved = await saveOmrDraft(true);
    if (!saved) {
      return;
    }
  }
  creatingProject.value = true;
  try {
    const project = await projectsStore.createProject(input);
    showCreateModal.value = false;
    await selectProject(project.id);
    message.success('考试项目已创建，请先导入学生名册，再导入答卷并框选。');
  } catch (error) {
    message.error(`创建考试失败：${errorText(error)}`);
  } finally {
    creatingProject.value = false;
  }
}

async function handleDeleteProject(): Promise<void> {
  if (!wenyan.projectId || deletingProject.value) {
    return;
  }
  const projectId = wenyan.projectId;
  deletingProject.value = true;
  // 删除项目后离开工作台时不再尝试保存评分细则/机读卡草稿，否则保存会失败
  // 并把用户留在已删除的项目里。
  suppressLeaveGuard = true;
  configDirty.value = false;
  omrDirty.value = false;
  try {
    await projectsStore.deleteProject(projectId);
    wenyan.clear();
    message.success('项目已删除。');
    await router.replace('/projects');
  } catch (error) {
    suppressLeaveGuard = false;
    message.error(`删除项目失败：${errorText(error)}`);
  } finally {
    deletingProject.value = false;
  }
}

/**
 * 内嵌「选择题批阅」（OmrWorkspace）保存/定位/识别/改判后：
 * 同步 workbench 的机读镜像与项目详情（结果复核/统计会用到最新 results/omrResults）。
 */
function handleOmrZoneUpdated(): void {
  applyOmrFromState();
  if (wenyan.projectId) {
    void projectsStore
      .loadProjectDetail(wenyan.projectId)
      .catch(() => undefined);
  }
}

watch(activeTab, async (next, previous) => {
  // ---- 1) 离开页签前的保护 ----
  // 第九轮：材料映射在「项目设置」，题目与细则在「评分细则」，两处共用 configDraft。
  // 离开任一处前：材料非法则拦截（保留用户输入，避免组件卸载导致文本丢失）；有未保存修改则自动保存。
  const leavingConfigTab =
    (previous === 'config' || previous === 'settings') &&
    next !== previous &&
    Boolean(wenyan.projectId);
  // 若本次是路由切到另一个项目（`/workbench/<other>`），由 selectProject / 路由参数监听统一做
  // 保存与材料校验，避免这里与 selectProject 并发保存同一份草稿。
  const projectSwitching =
    Boolean(routeProjectId()) && routeProjectId() !== wenyan.projectId;
  if (leavingConfigTab && !projectSwitching) {
    if (materialsInvalid.value) {
      activeTab.value = previous;
      message.error('材料映射 JSON 有误，请先修正');
      return;
    }
    if (configDirty.value) {
      const saved = await saveDraft(true);
      if (!saved) {
        activeTab.value = previous;
        return;
      }
    }
  }

  // ---- 2) 进入「结果复核」时把复核面板滚到顶栏下方 ----
  // 原卡与评分侧栏从第一屏就完整可见，不被工作台头部占掉大半屏（原卡 sticky 固定后继续向下看题卡）。
  if (next === 'results' && next !== previous) {
    void nextTick(() => {
      requestAnimationFrame(() => {
        const panel = document.querySelector<HTMLElement>('.review-panel');
        const scroller = document.querySelector<HTMLElement>('.shell-content');
        if (!panel) {
          return;
        }
        if (scroller) {
          // 第十轮：有 sticky 任务坞时，让复核面板的【内容区】落在任务坞下方。
          // 任务坞实际固定在 ~128px（见 TaskDock sticky 注释）；`.review-panel` 在
          // has-task-dock 时带 padding-top（见样式），所以按内容区计算，避免多留空白。
          const dock = document.querySelector<HTMLElement>('.task-dock');
          const dockHeight = dock
            ? Math.min(200, Math.ceil(dock.getBoundingClientRect().height))
            : 0;
          const paddingTop =
            Number.parseFloat(getComputedStyle(panel).paddingTop) || 0;
          const contentTop =
            panel.getBoundingClientRect().top + paddingTop;
          const desiredTop = dock ? 128 + dockHeight + 12 : 118;
          const top = contentTop + scroller.scrollTop - desiredTop;
          scroller.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
        } else {
          panel.scrollIntoView({ block: 'start' });
        }
      });
    });
  }

  // ---- 3) 页签 → 路由：保留其它 query，仅改写 `?tab=`；路由已一致时不重复 replace ----
  // 正在离开工作台（跳到其它页面）时绝不回写工作台路由。
  if (!isWorkbenchRoute()) {
    return;
  }
  // 材料映射非法 + 路由已指向另一项目（会被 selectProject 拦截回退）：不把别的项目写进 URL。
  if (
    materialsInvalid.value &&
    routeProjectId() &&
    routeProjectId() !== wenyan.projectId
  ) {
    return;
  }
  const projectId = routeProjectId() || wenyan.projectId;
  if (!projectId) {
    return;
  }
  const targetPath = `/workbench/${projectId}`;
  if (route.path === targetPath && routeTab() === next) {
    return;
  }
  void router.replace({ path: targetPath, query: workbenchQuery(next) });
});

onBeforeRouteLeave(async () => {
  if (suppressLeaveGuard) {
    suppressLeaveGuard = false;
    return true;
  }
  if (wenyan.projectId && materialsInvalid.value) {
    message.error('材料映射 JSON 有误，请先修正');
    return false;
  }
  if (wenyan.projectId && configDirty.value) {
    const saved = await saveDraft(true);
    if (!saved) {
      message.warning('评分细则还有未保存的修改，暂时无法离开本页。');
      return false;
    }
  }
  return true;
});

onMounted(async () => {
  topBarMounted.value = true;
  await projectsStore.bootstrap();
  wenyan.subscribeJobs();
  try {
    const routeId = routeProjectId();
    const candidates = [
      routeId,
      projectsStore.selectedProjectId,
      projectsStore.projects[0]?.id ?? '',
    ].filter(Boolean);
    const target = candidates.find((id) =>
      projectsStore.projects.some((project) => project.id === id),
    );
    if (target) {
      await selectProject(target);
    } else {
      initializing.value = false;
    }
  } catch (error) {
    initializing.value = false;
    message.error(`初始化阅卷工作台失败：${errorText(error)}`);
  }
});

onBeforeUnmount(() => {
  if (highlightTimer) {
    clearTimeout(highlightTimer);
    highlightTimer = null;
  }
  wenyan.unsubscribeJobs();
});
</script>

<template>
  <div class="workbench-page">
    <Teleport v-if="topBarMounted" to="#top-bar-left">
      <div class="top-project-bar">
        <n-select
          :value="wenyan.projectId || null"
          :options="projectOptions"
          :disabled="!projectsStore.projects.length || initializing"
          size="small"
          filterable
          placeholder="选择项目"
          style="width: 164px"
          @update:value="handleProjectSelect"
        />
        <n-button
          size="small"
          quaternary
          title="新建考试项目"
          :disabled="creatingProject"
          @click="showCreateModal = true"
        >
          +
        </n-button>
      </div>
    </Teleport>

    <Teleport v-if="topBarMounted" to="#top-bar-center">
      <nav v-if="wenyan.projectId" class="top-bar-nav" aria-label="阅卷流程导航">
        <button
          v-for="item in WORKBENCH_TAB_ITEMS"
          :key="item.key"
          type="button"
          class="top-bar-tab"
          :class="{ 'is-active': activeTab === item.key }"
          :title="item.title"
          @click="activeTab = item.key"
        >
          <span>{{ item.label }}</span>
          <span
            v-if="item.key === 'papers'"
            class="top-bar-tab-badge"
          >
            {{ papers.length }}
          </span>
        </button>
      </nav>
    </Teleport>

    <Teleport v-if="topBarMounted" to="#top-bar-right">
      <n-button
        size="small"
        quaternary
        :loading="refreshing"
        :disabled="!wenyan.projectId"
        title="刷新当前项目数据"
        @click="handleRefresh"
      >
        刷新
      </n-button>
      <n-button
        class="start-grading-btn"
        size="small"
        type="primary"
        :loading="wenyan.starting || resumeInfoLoading"
        :disabled="!canStartGrading || taskActionBusy || resumeInfoLoading"
        :title="startDisabledReason || undefined"
        @click="handleStartGrading()"
      >
        {{ startGradingLabel }}
      </n-button>
    </Teleport>

    <n-alert
      v-if="recognizingAllIdentities"
      type="info"
      :show-icon="false"
      class="workflow-alert"
    >
      正在识别全部答卷身份（本地 OCR + 名册模糊匹配）：已完成
      {{ identityActiveJob?.completed ?? 0 }} / 共
      {{ identityActiveJob?.total ?? identityPaperCount }} 份，请稍候…
    </n-alert>

    <n-alert
      v-if="detectingQids"
      type="warning"
      :show-icon="false"
      class="workflow-alert"
    >
      正在调用「机读与题号定位」模型批量识别题号（已框
      {{ pendingQidBoxes.length }} 个题号区），请稍候…
    </n-alert>

    <div
      v-if="initializing || (wenyan.loading && !wenyan.state)"
      class="workbench-loading glass-panel"
    >
      <n-spin size="medium" />
      <span>正在加载考试项目与答卷数据…</span>
    </div>

    <template v-else-if="!wenyan.projectId">
      <div class="workbench-empty glass-panel">
        <n-empty description="还没有选择考试项目">
          <template #extra>
            <n-button type="primary" @click="showCreateModal = true">
              新建考试项目
            </n-button>
          </template>
        </n-empty>
      </div>
    </template>

    <template v-else>
      <!-- 第十轮：任务坞放在页签外层（所有页签可见、sticky）；与页签同处一个非 grid 容器以便 sticky 生效。 -->
      <div
        class="workbench-body"
        :class="{ 'has-task-dock': Boolean(currentTaskJob) }"
      >
        <TaskDock
          v-if="currentTaskJob"
          :job="currentTaskJob"
          :items="taskItems"
          :busy="taskDockBusy"
          @pause="handleTaskPause('now')"
          @pause-after="handleTaskPause('after-current')"
          @resume="handleTaskResumeClick()"
          @regrade="handleTaskRegrade()"
          @cancel="handleTaskCancel()"
        />
        <div class="workbench-stage">
        <div v-if="activeTab === 'settings'" class="tab-pane-scroll">
          <div class="tab-content project-settings-tab">
            <ProjectSettingsPanel
              :project-id="wenyan.projectId"
              :project-name="currentProject?.name ?? ''"
              :deleting="deletingProject"
              @delete-project="handleDeleteProject"
            />

            <!-- 第九轮：原「评分细则」副栏的考试上下文迁到项目设置，拆成独立卡片；
                 与「评分细则」共用 configDraft（卡片标题由 ExamConfigEditor 自带 h3 提供）。 -->
            <section class="project-context-group" aria-label="考试上下文">
              <div class="project-context-group-head">
                <div>
                  <h3 class="project-context-group-title">考试上下文</h3>
                  <p class="project-context-group-copy">
                    考试与学情、参考答案原文、材料映射与「评分细则」共用同一份配置；改完点下方「保存考试设置」。
                  </p>
                </div>
              </div>

              <div
                class="project-context-card glass-panel"
                data-context="exam"
                aria-label="考试与学情"
              >
                <ExamConfigEditor
                  :key="`${wenyan.projectId}-exam`"
                  :config="configDraft"
                  :disabled="wenyan.generating || wenyan.savingConfig"
                  section="exam"
                />
              </div>

              <div
                class="project-context-card glass-panel"
                data-context="reference"
                aria-label="参考答案原文"
              >
                <ExamConfigEditor
                  :key="`${wenyan.projectId}-reference`"
                  :config="configDraft"
                  :disabled="wenyan.generating || wenyan.savingConfig"
                  section="reference"
                />
              </div>

              <div
                class="project-context-card glass-panel"
                data-context="materials"
                aria-label="材料映射"
              >
                <ExamConfigEditor
                  :key="`${wenyan.projectId}-materials`"
                  :config="configDraft"
                  :disabled="wenyan.generating || wenyan.savingConfig"
                  section="materials"
                  @materials-state="handleMaterialsState"
                />
              </div>

              <div class="project-config-save-bar glass-panel">
                <div class="project-config-save-info">
                  <span
                    v-if="materialsInvalid"
                    class="project-config-save-error"
                    role="alert"
                  >
                    {{ materialsError || '材料映射 JSON 有误，请先修正' }}
                  </span>
                  <span v-else-if="configDirty" class="project-config-dirty">
                    考试设置 / 题目 / 材料有未保存修改
                  </span>
                  <span v-else class="project-config-saved">
                    当前配置已保存
                  </span>
                  <span class="project-config-save-hint">
                    保存后与「评分细则」同步生效；材料映射有误时无法保存。
                  </span>
                </div>
                <n-button
                  class="project-config-save"
                  type="primary"
                  :loading="wenyan.savingConfig"
                  :disabled="wenyan.savingConfig || materialsInvalid"
                  :title="
                    materialsInvalid
                      ? materialsError || '材料映射 JSON 有误，请先修正'
                      : undefined
                  "
                  @click="handleSaveConfig"
                >
                  保存考试设置
                </n-button>
              </div>
            </section>

            <!-- 第九轮：统计口径改为每项目单独设置（组件自带「统计口径 / 本项目」标题）。 -->
            <div class="project-analytics-card" aria-label="统计口径（本项目）">
              <AnalyticsSettingsPanel :project-id="wenyan.projectId" />
            </div>
          </div>
        </div>

        <div v-if="activeTab === 'papers'" class="tab-pane-locked">
          <PaperManagementPanel
            :project-id="wenyan.projectId"
            :papers="papers"
            :importing="importing"
            @open-import="showImportModal = true"
            @deleted="handlePapersDeleted"
            @go-roster="activeTab = 'roster'"
          />
        </div>

        <div v-show="activeTab === 'roster'" class="tab-pane-locked">
          <div
            class="roster-split-layout"
            :class="{ 'is-roster-collapsed': rosterSideCollapsed }"
          >
            <!-- 左主区（约 65%）：优先突出身份区框选与识别画布 -->
            <section
              class="identity-workspace glass-panel roster-identity-main"
              aria-label="身份区框选与识别"
            >
              <div class="identity-workspace-head">
                <div class="identity-workspace-heading">
                  <div class="identity-workspace-eyebrow">名册识别 · 身份区</div>
                  <div class="identity-workspace-title">
                    框选身份区并读取学生身份
                  </div>
                  <div class="identity-workspace-sub">
                    框选姓名 / 学号 / 班级区域，画完自动读取并匹配名册；开启“自动应用到全部答卷”后其余答卷共用同一身份区。
                  </div>
                </div>
                <div class="identity-workspace-stats">
                  <span class="identity-stat">
                    身份区覆盖
                    <strong>{{ regionCoverage.identityCovered }}</strong> /
                    {{ regionCoverage.total }} 份
                  </span>
                  <span class="identity-stat">
                    已识别
                    <strong>{{ identityDoneCount }}</strong> /
                    {{ identityPaperCount }} 份
                  </span>
                </div>
              </div>

              <div class="identity-toolbar">
                <div class="identity-toolbar-left">
                  <span class="toolbar-label">当前答卷</span>
                  <n-select
                    class="identity-paper-select"
                    size="small"
                    filterable
                    :value="selectedPaperId || null"
                    :options="identityPaperOptions"
                    :disabled="!papers.length || recognizingAllIdentities"
                    placeholder="先导入答卷"
                    style="width: 340px; max-width: 100%"
                    @update:value="selectPaper($event ?? '')"
                  />
                  <div
                    class="identity-paper-nav"
                    role="group"
                    aria-label="切换答卷"
                  >
                    <n-button
                      class="identity-paper-prev"
                      size="tiny"
                      secondary
                      :disabled="identityPaperIndex <= 0 || !papers.length"
                      @click="stepPaper(-1)"
                    >
                      上一份
                    </n-button>
                    <span class="identity-paper-current">
                      第
                      {{ papers.length ? identityPaperIndex + 1 : 0 }} /
                      {{ papers.length }} 份
                    </span>
                    <n-button
                      class="identity-paper-next"
                      size="tiny"
                      secondary
                      :disabled="
                        identityPaperIndex < 0 ||
                        identityPaperIndex >= papers.length - 1
                      "
                      @click="stepPaper(1)"
                    >
                      下一份
                    </n-button>
                  </div>
                  <div
                    v-if="selectedPaper && pages.length > 1"
                    class="page-nav identity-page-nav"
                  >
                    <n-button
                      size="tiny"
                      secondary
                      :disabled="pageIndex <= 0"
                      @click="goPage(-1)"
                    >
                      上一页
                    </n-button>
                    <span class="page-indicator">
                      第 {{ pageIndex + 1 }} / {{ Math.max(pages.length, 1) }} 页
                    </span>
                    <n-button
                      size="tiny"
                      secondary
                      :disabled="pageIndex >= pages.length - 1"
                      @click="goPage(1)"
                    >
                      下一页
                    </n-button>
                  </div>
                </div>
                <!-- 第七轮：即用即选——名册身份区识别模型（同时绑定 vision + omr_qid）。 -->
                <div class="identity-toolbar-right">
                  <ModelPicker
                    role="vision"
                    :bind-roles="recognitionRoles"
                    picker-key="roster-recognition"
                    label="身份识别模型"
                    :disabled="recognitionLock.scope === 'all'"
                    :disabled-text="recognitionLock.text"
                    :hint="identityRecognitionHint"
                  />
                </div>
              </div>

              <div class="region-apply-bar identity-apply-bar">
                <div class="region-apply-switch">
                  <n-switch
                    :value="autoApplyRegions"
                    size="small"
                    aria-label="画完自动应用到全部答卷"
                    @update:value="autoApplyRegions = $event"
                  />
                  <span class="region-apply-copy">
                    <span class="region-apply-label">
                      画完自动应用到全部答卷
                    </span>
                    <span class="region-apply-hint">
                      在同一份答卷上画好的身份区会复制到全部答卷；关闭后只改当前答卷。
                    </span>
                  </span>
                </div>
                <div class="region-apply-side">
                  <span
                    class="region-apply-coverage"
                    :title="`身份区覆盖 ${regionCoverage.identityCovered} / ${regionCoverage.total} 份`"
                  >
                    身份区覆盖
                    <strong>{{ regionCoverage.identityCovered }}</strong> /
                    {{ regionCoverage.total }} 份答卷
                  </span>
                  <n-button
                    class="identity-apply-all"
                    size="tiny"
                    secondary
                    :loading="applyingRegionsToAll"
                    :disabled="
                      !papers.length ||
                      !regionCoverage.identityCovered ||
                      applyingRegionsToAll ||
                      wenyan.savingRegion ||
                      recognizingAllIdentities ||
                      Boolean(activeJob)
                    "
                    :title="
                      regionCoverage.identityCovered
                        ? `以「${applySourceLabel}」为源答卷把身份区复制到全部答卷`
                        : '当前还没有身份区可套用'
                    "
                    @click="handleApplyRegionsToAll"
                  >
                    应用到全部答卷
                  </n-button>
                </div>
              </div>

              <div
                v-if="selectedPaper"
                class="identity-grid"
                :style="{ '--identity-side-w': `${identitySideWidth}px` }"
              >
                <div class="identity-canvas glass-panel">
                  <div class="identity-canvas-head">
                    <div class="canvas-paper-name">
                      {{ selectedPaper.paperCode }} · 第 {{ pageIndex + 1 }} 页
                    </div>
                    <span class="identity-canvas-tip">
                      拖动框选姓名 / 学号 / 班级区域，画完自动读取并匹配名册
                    </span>
                  </div>
                  <RegionCanvas
                    :image-src="currentImageSrc"
                    :regions="currentRegions"
                    :active-tool="identityTool"
                    :active-qid="''"
                    :question-labels="questionLabels"
                    :disabled="
                      !selectedPaper ||
                      wenyan.savingRegion ||
                      recognizingAllIdentities
                    "
                    @draw="handleDraw"
                  />
                </div>

                <aside class="identity-side" aria-label="身份识别与关联">
                  <ResizeHandle
                    v-model="identitySideWidth"
                    class="identity-side-handle"
                    :min="280"
                    :max="520"
                    :default-value="300"
                    storage-key="neuromark.identity.sideWidth"
                    panel-side="right"
                    handle-key="identity-side"
                    label="调整身份识别侧栏宽度"
                  />
                  <div class="panel-heading">
                    <span>身份识别与关联</span>
                    <span class="panel-count">{{ identityRegionCount }}</span>
                  </div>

                  <section
                    class="identity-read-card"
                    :class="{
                      'is-loading':
                        recognizingIdentityPaperId === selectedPaperId &&
                        Boolean(selectedPaperId),
                      'is-matched': Boolean(currentIdentityRead?.linked),
                    }"
                    aria-live="polite"
                    aria-label="当前答卷身份识别结果"
                  >
                    <div class="identity-read-head">
                      <span class="identity-read-title">身份识别</span>
                      <div class="identity-read-tags">
                        <n-tag
                          v-if="identityTaskMark"
                          class="identity-task-mark"
                          size="tiny"
                          :type="taskMarkTagType(identityTaskMark.mark)"
                          :bordered="false"
                          :data-mark="identityTaskMark.mark"
                          :title="identityTaskMark.error || undefined"
                        >
                          {{ identityTaskMark.label }}
                        </n-tag>
                        <n-tag
                          v-if="
                            recognizingIdentityPaperId === selectedPaperId &&
                            Boolean(selectedPaperId)
                          "
                          size="tiny"
                          type="info"
                          :bordered="false"
                        >
                          识别中
                        </n-tag>
                        <n-tag
                          v-else-if="currentIdentityRead"
                          size="tiny"
                          :type="
                            identityStatusType(
                              currentIdentityRead.status,
                              currentIdentityRead.linked,
                            )
                          "
                          :bordered="false"
                        >
                          {{
                            currentIdentityRead.linked
                              ? '已关联'
                              : currentIdentityRead.status || '待匹配'
                          }}
                        </n-tag>
                        <n-tag v-else size="tiny" :bordered="false">
                          未识别
                        </n-tag>
                      </div>
                    </div>

                    <div
                      v-if="
                        recognizingIdentityPaperId === selectedPaperId &&
                        Boolean(selectedPaperId)
                      "
                      class="identity-read-loading"
                      role="status"
                    >
                      <n-spin size="small" />
                      <span>正在读取身份区并与名册模糊匹配…</span>
                    </div>

                    <template v-else-if="!hasRoster">
                      <div class="identity-read-empty">
                        还没有导入学生名册；身份识别需要先有名册才能模糊匹配。
                      </div>
                      <div class="identity-read-actions">
                        <n-button
                          size="tiny"
                          type="primary"
                          @click="scrollToRosterPanel"
                        >
                          去导入名册
                        </n-button>
                      </div>
                    </template>

                    <template v-else-if="currentIdentityRead">
                      <dl class="identity-read-grid">
                        <div class="identity-read-item">
                          <dt>姓名</dt>
                          <dd>
                            {{ currentIdentityRead.studentName || '未识别到' }}
                          </dd>
                        </div>
                        <div class="identity-read-item">
                          <dt>学号</dt>
                          <dd>
                            {{ currentIdentityRead.studentId || '未识别到' }}
                          </dd>
                        </div>
                        <div class="identity-read-item">
                          <dt>班级</dt>
                          <dd>
                            {{ currentIdentityRead.className || '未识别到' }}
                          </dd>
                        </div>
                        <div class="identity-read-item">
                          <dt>名册匹配</dt>
                          <dd>{{ currentIdentityRead.status || '待匹配' }}</dd>
                        </div>
                        <div
                          class="identity-read-item identity-read-item-wide"
                        >
                          <dt>
                            {{
                              currentIdentityRead.linked
                                ? '已关联'
                                : '匹配对象'
                            }}
                          </dt>
                          <dd>
                            <template
                              v-if="
                                currentIdentityRead.matchedStudentName ||
                                currentIdentityRead.matchedStudentId
                              "
                            >
                              {{
                                currentIdentityRead.matchedStudentName || '—'
                              }}
                              <span
                                v-if="currentIdentityRead.matchedStudentId"
                                class="identity-read-sub"
                              >
                                · {{ currentIdentityRead.matchedStudentId }}
                              </span>
                              <span
                                v-if="!currentIdentityRead.linked"
                                class="identity-read-sub"
                              >
                                （尚未关联，请到上方名册核对）
                              </span>
                            </template>
                            <template v-else>
                              {{
                                currentIdentityRead.linked
                                  ? '未关联'
                                  : '未匹配到名册学生'
                              }}
                            </template>
                          </dd>
                        </div>
                        <div
                          v-if="currentIdentityRead.reasons?.length"
                          class="identity-read-item identity-read-item-wide"
                        >
                          <dt>匹配依据</dt>
                          <dd>
                            {{ currentIdentityRead.reasons.join(' + ') }}
                          </dd>
                        </div>
                        <div
                          v-if="currentIdentityRead.rawText"
                          class="identity-read-item identity-read-item-wide"
                        >
                          <dt>识别原文</dt>
                          <dd class="identity-read-raw">
                            {{ currentIdentityRead.rawText }}
                          </dd>
                        </div>
                      </dl>
                      <div
                        v-if="currentIdentityError"
                        class="identity-read-error"
                        role="alert"
                      >
                        最近一次识别失败：{{ currentIdentityError }}
                      </div>
                      <div class="identity-read-actions">
                        <n-button
                          size="tiny"
                          secondary
                          :loading="
                            recognizingIdentityPaperId === selectedPaperId
                          "
                          :disabled="
                            !hasIdentityRegionForSelected ||
                            recognizingIdentityPaperId !== '' ||
                            recognizingAllIdentities ||
                            wenyan.savingRegion
                          "
                          @click="handleRecognizeIdentity"
                        >
                          重新识别
                        </n-button>
                        <n-button
                          size="tiny"
                          quaternary
                          @click="scrollToRosterPanel"
                        >
                          去名册调整
                        </n-button>
                      </div>
                    </template>

                    <template v-else>
                      <div class="identity-read-empty">
                        <template v-if="hasIdentityRegionForSelected">
                          已框选身份区，尚未读取。点击“重新识别”读取身份并与名册模糊匹配。
                        </template>
                        <template v-else>
                          当前答卷还没有框选身份区。在画布上拖动框选姓名 / 学号 / 班级所在区域，画完会自动读取。
                        </template>
                      </div>
                      <div
                        v-if="currentIdentityError"
                        class="identity-read-error"
                        role="alert"
                      >
                        最近一次识别失败：{{ currentIdentityError }}
                      </div>
                      <div class="identity-read-actions">
                        <n-button
                          v-if="hasIdentityRegionForSelected"
                          size="tiny"
                          type="primary"
                          :loading="
                            recognizingIdentityPaperId === selectedPaperId
                          "
                          :disabled="
                            recognizingIdentityPaperId !== '' ||
                            recognizingAllIdentities ||
                            wenyan.savingRegion
                          "
                          @click="handleRecognizeIdentity"
                        >
                          重新识别
                        </n-button>
                        <n-button
                          v-else
                          size="tiny"
                          secondary
                          @click="scrollToIdentityCanvas"
                        >
                          去画身份区
                        </n-button>
                        <n-button
                          size="tiny"
                          quaternary
                          @click="scrollToRosterPanel"
                        >
                          去名册调整
                        </n-button>
                      </div>
                    </template>
                  </section>

                  <div class="identity-batch">
                    <!-- 第十轮：身份批量识别任务化。运行中显示进度 + 暂停；可继续时显示“继续识别”。 -->
                    <div
                      v-if="identityActiveJob"
                      class="identity-task-controls"
                      data-task-status="active"
                    >
                      <div class="identity-task-progress">
                        <span class="identity-task-state">
                          {{ taskStatusText(identityActiveJob) }}
                        </span>
                        <span class="identity-task-count">
                          已完成 {{ identityActiveJob.completed }} /
                          {{ identityActiveJob.total }} 份
                        </span>
                        <span
                          v-if="identityActiveJob.failed"
                          class="identity-task-failed"
                        >
                          失败 {{ identityActiveJob.failed }} 份
                        </span>
                      </div>
                      <div class="identity-task-actions">
                        <n-button
                          class="identity-pause-btn"
                          size="tiny"
                          secondary
                          :loading="identityActiveJob.status === 'pausing'"
                          :disabled="identityPauseDisabled"
                          @click="handleTaskPause('now')"
                        >
                          暂停
                        </n-button>
                        <n-button
                          class="identity-pause-after-btn"
                          size="tiny"
                          secondary
                          :disabled="identityPauseDisabled"
                          @click="handleTaskPause('after-current')"
                        >
                          完成当前份后暂停
                        </n-button>
                      </div>
                      <div class="identity-task-hint">
                        已完成的 {{ identityActiveJob.completed }}
                        份会保留；暂停后可继续剩余
                        {{ identityTaskRemaining }} 份。取消 /
                        放弃任务在顶部任务条。
                      </div>
                    </div>

                    <div
                      v-else-if="identityResumableJob"
                      class="identity-task-controls is-resumable"
                      :class="{
                        'is-paused': identityResumableJob.status === 'paused',
                        'is-interrupted':
                          identityResumableJob.status === 'interrupted',
                        'is-partial': identityResumableJob.status === 'partial',
                        'is-failed': identityResumableJob.status === 'failed',
                      }"
                      data-task-status="resumable"
                    >
                      <div class="identity-task-progress">
                        <span class="identity-task-state">
                          {{ taskStatusText(identityResumableJob) }}
                        </span>
                        <span class="identity-task-count">
                          已完成 {{ identityResumableJob.completed }} /
                          {{ identityResumableJob.total }} 份
                        </span>
                        <span
                          v-if="identityResumableJob.failed"
                          class="identity-task-failed"
                        >
                          失败 {{ identityResumableJob.failed }} 份
                        </span>
                      </div>
                      <div class="identity-task-actions">
                        <n-button
                          class="identity-resume-btn"
                          size="small"
                          type="primary"
                          :loading="resumeInfoLoading || taskActionBusy"
                          :disabled="identityTaskBusy"
                          @click="handleTaskResumeClick()"
                        >
                          继续识别（剩余 {{ identityTaskRemaining }} 份）
                        </n-button>
                        <n-button
                          class="identity-cancel-btn"
                          size="small"
                          secondary
                          :disabled="identityTaskBusy"
                          @click="handleTaskCancel"
                        >
                          放弃任务
                        </n-button>
                      </div>
                      <div class="identity-task-hint">
                        已完成的 {{ identityResumableJob.completed }}
                        份结果会保留；继续只处理剩余 / 失败份；按新配置重批请用顶部任务条的“重新批阅全部”。
                      </div>
                    </div>

                    <n-button
                      v-else
                      class="identity-batch-btn"
                      size="small"
                      secondary
                      block
                      :loading="taskActionBusy"
                      :disabled="
                        !hasRoster ||
                        !identityPaperCount ||
                        wenyan.savingRegion ||
                        taskActionBusy
                      "
                      :title="
                        !hasRoster
                          ? '请先在上方导入学生名册'
                          : !identityPaperCount
                            ? '请先为至少一份答卷框选身份区'
                            : '批量读取有身份区的答卷并与名册模糊匹配'
                      "
                      @click="handleRecognizeAllIdentities"
                    >
                      识别全部答卷身份（{{ identityPaperCount }} 份）
                    </n-button>

                    <div class="identity-batch-hint">
                      {{ identityBatchHint }}
                    </div>
                    <div
                      v-if="identityBatchSummary"
                      class="identity-batch-summary"
                      role="status"
                    >
                      {{ identityBatchSummary }}
                    </div>
                  </div>

                  <div
                    v-if="identityRegionsForSelected.length"
                    class="identity-region-list"
                  >
                    <div
                      v-for="region in identityRegionsForSelected"
                      :key="region.id"
                      class="region-row"
                    >
                      <div class="region-row-main">
                        <span class="region-kind region-kind-identity">
                          身份区
                        </span>
                        <span class="region-page">
                          第 {{ region.pageIndex + 1 }} 页
                        </span>
                      </div>
                      <n-button
                        size="tiny"
                        quaternary
                        type="error"
                        :loading="deletingRegionId === region.id"
                        :title="
                          autoApplyRegions
                            ? '删除身份区（按当前设置同步到全部答卷）'
                            : '只删除当前答卷上的身份区'
                        "
                        @click="handleDeleteRegion(region)"
                      >
                        删除
                      </n-button>
                    </div>
                  </div>
                  <div v-else class="panel-empty identity-region-empty">
                    当前答卷还没有身份区；在左侧画布拖动框选，画完自动读取。
                  </div>

                  <div class="region-help">
                    <div class="region-help-title">身份识别小贴士</div>
                    <p>
                      每份答卷保留一个身份区；开启“画完自动应用到全部答卷”时，画一次即可复制到全部答卷，再点“识别全部答卷身份”批量读取。
                    </p>
                    <p>
                      识别结果会与名册模糊匹配；匹配存疑或需调整关联时，到上方名册核对表确认保存。主观题框选在「主观题框选」页签，客观题分区与机读批改在「选择题批阅」页签。
                    </p>
                  </div>
                </aside>
              </div>
              <n-empty
                v-else
                description="还没有答卷：请先前往「答卷」页签导入答卷，再在这里框选身份区。"
                class="canvas-empty"
              >
                <template #extra>
                  <n-button size="small" type="primary" @click="activeTab = 'papers'">
                    前往导入答卷 →
                  </n-button>
                </template>
              </n-empty>
            </section>

            <!-- 右侧副栏（约 35%，可一键收起）：名册导入与对应关系核对 -->
            <aside
              v-show="!rosterSideCollapsed"
              class="roster-side-dock"
              aria-label="名册与对应关系"
            >
              <div class="roster-side-dock-head">
                <span class="roster-side-dock-title">名册对应核对</span>
                <n-button
                  size="tiny"
                  quaternary
                  @click="rosterSideCollapsed = true"
                >
                  收起 ▸
                </n-button>
              </div>
              <div class="roster-side-dock-body">
                <RosterPanel
                  :project-id="wenyan.projectId"
                  compact
                  @go-workspace="handleGoWorkspace"
                />
              </div>
            </aside>

            <button
              v-if="rosterSideCollapsed"
              type="button"
              class="roster-side-reopen"
              aria-label="展开名册核对栏"
              @click="rosterSideCollapsed = false"
            >
              <span>◂ 名册核对</span>
            </button>
          </div>
        </div>

        <!-- 选择题批阅：内嵌 OmrWorkspace -->
        <div v-if="activeTab === 'omr'" class="tab-pane-locked">
          <div class="tab-content omr-tab-content">
            <!-- key 跟随项目/当前答卷：若在选择题批阅页删除/替换了当前答卷，重建内嵌面板以同步选中卷 -->
            <OmrWorkspace
              :key="`${wenyan.projectId}-omr-${selectedPaperId || 'none'}`"
              :project-id="wenyan.projectId"
              :initial-paper-id="selectedPaperId"
              :task-marks="taskMarks"
              @updated="handleOmrZoneUpdated"
            />
          </div>
        </div>

        <div v-show="activeTab === 'workspace'" class="tab-pane-scroll">
          <div class="tab-content">
            <section v-if="latestJob" class="job-card glass-panel">
              <div class="job-head">
                <div class="job-heading">
                  <div class="job-title-row">
                    <span class="job-title">
                      {{ jobKindLabel(latestJob.kind) }}任务
                    </span>
                    <n-tag
                      size="small"
                      :type="jobStatusType(latestJob)"
                      :bordered="false"
                    >
                      {{ jobStatusLabel(latestJob) }}
                    </n-tag>
                  </div>
                  <div class="job-summary">{{ latestJob.summary }}</div>
                  <div class="job-meta">
                    <span>
                      当前答卷：{{ latestJob.currentPaperLabel || '—' }}
                    </span>
                    <span>成功 {{ latestJob.completed }}</span>
                    <span>失败 {{ latestJob.failed }}</span>
                    <span>共 {{ latestJob.total }}</span>
                    <span v-if="latestJob.pending">待续 {{ latestJob.pending }}</span>
                  </div>
                  <div v-if="isActiveJob(latestJob)" class="job-slots">
                    活动槽位：{{ jobSlotsText(latestJob) }}
                  </div>
                </div>
                <div class="job-actions">
                  <template v-if="isActiveJob(latestJob)">
                    <n-button
                      class="job-pause-btn"
                      size="small"
                      secondary
                      :loading="latestJob.status === 'pausing'"
                      :disabled="
                        taskDockBusy ||
                        ['pausing', 'cancelling', 'resuming'].includes(
                          latestJob.status,
                        )
                      "
                      @click="handleTaskPause('now')"
                    >
                      暂停
                    </n-button>
                    <n-button
                      class="job-pause-after-btn"
                      size="small"
                      secondary
                      :disabled="
                        taskDockBusy ||
                        ['pausing', 'cancelling', 'resuming'].includes(
                          latestJob.status,
                        )
                      "
                      @click="handleTaskPause('after-current')"
                    >
                      完成当前份后暂停
                    </n-button>
                    <n-button
                      class="job-cancel-btn"
                      size="small"
                      type="error"
                      secondary
                      :loading="latestJob.status === 'cancelling'"
                      :disabled="taskDockBusy || latestJob.status === 'cancelling'"
                      @click="handleCancelGrading"
                    >
                      {{ latestJob.kind === 'grading' ? '取消批阅' : '取消任务' }}
                    </n-button>
                  </template>
                  <template v-else-if="isResumableJob(latestJob)">
                    <n-button
                      class="job-resume-btn"
                      size="small"
                      type="primary"
                      :loading="resumeInfoLoading || taskActionBusy"
                      :disabled="taskDockBusy"
                      @click="handleTaskResumeClick()"
                    >
                      继续
                    </n-button>
                    <n-button
                      class="job-cancel-btn"
                      size="small"
                      type="error"
                      secondary
                      :disabled="taskDockBusy"
                      @click="handleCancelGrading"
                    >
                      放弃任务
                    </n-button>
                  </template>
                </div>
              </div>
              <n-progress
                type="line"
                :percentage="Math.round((latestJob.progress ?? 0) * 100)"
                :height="8"
                :border-radius="6"
              />
              <div v-if="jobLogTail.length" class="job-logs">
                <div class="job-logs-title">最近日志</div>
                <div
                  v-for="(line, index) in jobLogTail"
                  :key="index"
                  class="job-log-line"
                >
                  {{ line }}
                </div>
              </div>
            </section>

            <div
              class="workspace-grid"
              :style="{
                '--paper-w': `${paperPanelWidth}px`,
                '--region-w': `${regionPanelWidth}px`,
              }"
            >
              <aside class="paper-panel glass-panel">
                <ResizeHandle
                  v-model="paperPanelWidth"
                  class="paper-panel-handle"
                  :min="180"
                  :max="360"
                  :default-value="212"
                  storage-key="neuromark.paper.panelWidth"
                  panel-side="left"
                  handle-key="paper-panel"
                  label="调整答卷轨道宽度"
                />
                <div class="panel-heading">
                  <span>答卷</span>
                  <span class="panel-count">{{ papers.length }}</span>
                </div>
                <div v-if="!papers.length" class="panel-empty">
                  还没有答卷。点右上角“导入答卷”选择图片或 PDF。
                </div>
                <div v-else class="paper-list">
                  <button
                    v-for="paper in papers"
                    :key="paper.id"
                    type="button"
                    class="paper-row"
                    :class="{ active: paper.id === selectedPaperId }"
                    :aria-pressed="paper.id === selectedPaperId"
                    :title="`查看 ${paper.paperCode}（${paper.pageCount} 页）`"
                    @click="selectPaper(paper.id)"
                  >
                    <div class="paper-row-top">
                      <span class="paper-code">{{ paper.paperCode }}</span>
                      <span class="paper-row-tags">
                        <span
                          v-if="paperGradingLabel(paper)"
                          class="paper-grading-tag"
                        >
                          {{ paperGradingLabel(paper) }}
                        </span>
                        <span
                          v-if="paperTaskMark(paper.id)"
                          class="paper-task-mark"
                          :class="`is-${paperTaskMark(paper.id)?.mark}`"
                          :data-mark="paperTaskMark(paper.id)?.mark"
                          :title="paperTaskMark(paper.id)?.error || undefined"
                        >
                          {{ paperTaskMark(paper.id)?.label }}
                        </span>
                      </span>
                    </div>
                    <div class="paper-identity-line">
                      <template v-if="paperIdentityMap[paper.id]">
                        <span class="paper-identity-name">
                          {{ paperIdentityMap[paper.id]?.name }}
                        </span>
                        <span
                          class="paper-identity-state"
                          :class="`is-${paperIdentityMap[paper.id]?.type}`"
                        >
                          {{ paperIdentityMap[paper.id]?.state }}
                        </span>
                      </template>
                      <span v-else class="paper-identity-empty">
                        身份待识别
                      </span>
                    </div>
                    <div class="paper-row-meta">
                      <span>{{ paper.pageCount }} 页</span>
                      <span>已框 {{ questionRegionCount(paper.id) }} 题</span>
                    </div>
                  </button>
                </div>
              </aside>

              <section class="canvas-panel glass-panel">
                <template v-if="selectedPaper">
                  <div class="canvas-toolbar">
                    <div class="toolbar-left">
                      <div class="canvas-paper-name">
                        {{ selectedPaper.paperCode }}
                      </div>
                      <div class="page-nav">
                        <n-button
                          size="tiny"
                          secondary
                          :disabled="pageIndex <= 0"
                          @click="goPage(-1)"
                        >
                          上一页
                        </n-button>
                        <span class="page-indicator">
                          第 {{ pageIndex + 1 }} / {{ Math.max(pages.length, 1) }} 页
                        </span>
                        <n-button
                          size="tiny"
                          secondary
                          :disabled="pageIndex >= pages.length - 1"
                          @click="goPage(1)"
                        >
                          下一页
                        </n-button>
                      </div>
                    </div>
                    <div class="toolbar-right">
                      <div
                        class="tool-switch"
                        role="group"
                        aria-label="主观题框选工具"
                      >
                        <n-button
                          size="small"
                          :type="activeTool === 'qid' ? 'primary' : 'default'"
                          :secondary="activeTool !== 'qid'"
                          :aria-pressed="activeTool === 'qid'"
                          title="题号区：连续框选多个区域后一次批量识别"
                          @click="setTool('qid')"
                        >
                          题号区
                        </n-button>
                        <n-button
                          size="small"
                          :type="activeTool === 'question' ? 'primary' : 'default'"
                          :secondary="activeTool !== 'question'"
                          :aria-pressed="activeTool === 'question'"
                          title="主观题区：先选择题号，再框选作答区域"
                          @click="setTool('question')"
                        >
                          主观题区
                        </n-button>
                      </div>
                      <div v-if="activeTool === 'question'" class="qid-picker">
                        <span class="qid-label">当前题号</span>
                        <n-select
                          size="small"
                          :value="activeQid || null"
                          :options="qidOptions"
                          placeholder="先添加题目"
                          style="width: 180px"
                          @update:value="activeQid = $event ?? ''"
                        />
                      </div>
                      <!-- 第七轮：即用即选——主观题框选识别模型（题号→omr_qid，区域→vision）。 -->
                      <ModelPicker
                        role="vision"
                        :bind-roles="recognitionRoles"
                        picker-key="subjective-recognition"
                        label="识别模型"
                        :disabled="recognitionLock.scope !== 'none'"
                        :disabled-text="recognitionLock.text"
                      />
                    </div>
                  </div>

                  <div
                    v-if="activeTool === 'qid'"
                    class="qid-batch-bar"
                  >
                    <div class="qid-batch-main">
                      <span
                        class="qid-batch-count"
                        aria-live="polite"
                      >
                        已框 <strong>{{ pendingQidBoxes.length }}</strong> 个题号区
                      </span>
                      <span class="qid-batch-hint">
                        连续框选多个题号区域，再点“识别题号”一次批量识别；识别结果会先进入确认弹窗，不会直接保存为区域。
                      </span>
                    </div>
                    <div class="qid-batch-actions">
                      <n-button
                        size="small"
                        type="primary"
                        :loading="detectingQids"
                        :disabled="!pendingQidBoxes.length || detectingQids"
                        :title="
                          pendingQidBoxes.length
                            ? `一次识别 ${pendingQidBoxes.length} 个题号区`
                            : '请先在页面上框选题号区域'
                        "
                        @click="handleDetectQidBatch"
                      >
                        {{
                          detectingQids
                            ? `正在识别 ${pendingQidBoxes.length} 个题号区…`
                            : `识别题号（${pendingQidBoxes.length} 区）`
                        }}
                      </n-button>
                      <n-button
                        v-if="detectingQids"
                        size="small"
                        class="qid-detect-stop-btn"
                        secondary
                        type="warning"
                        @click="handleStopQidDetect"
                      >
                        停止识别
                      </n-button>
                      <n-button
                        size="small"
                        secondary
                        :disabled="!pendingQidBoxes.length || detectingQids"
                        @click="handleClearPendingQidBoxes"
                      >
                        清空
                      </n-button>
                    </div>
                  </div>

                  <div class="region-apply-bar">
                    <div class="region-apply-switch">
                      <n-switch
                        :value="autoApplyRegions"
                        size="small"
                        aria-label="画完自动应用到全部答卷"
                        @update:value="autoApplyRegions = $event"
                      />
                      <span class="region-apply-copy">
                        <span class="region-apply-label">
                          画完自动应用到全部答卷
                        </span>
                        <span class="region-apply-hint">
                          在同一份答卷上画好的主观题区会复制到全部答卷；关闭后只改当前答卷。
                        </span>
                      </span>
                    </div>
                    <div class="region-apply-side">
                      <span
                        class="region-apply-coverage"
                        :title="`主观题区覆盖 ${regionCoverage.questionCovered} / ${regionCoverage.total} 份，身份区覆盖 ${regionCoverage.identityCovered} / ${regionCoverage.total} 份`"
                      >
                        主观题覆盖
                        <strong>{{ regionCoverage.questionCovered }}</strong> /
                        {{ regionCoverage.total }} 份答卷
                      </span>
                      <n-button
                        size="tiny"
                        secondary
                        :loading="applyingRegionsToAll"
                        :disabled="
                          !papers.length ||
                          !regionCoverage.questionCovered ||
                          applyingRegionsToAll ||
                          wenyan.savingRegion ||
                          recognizingAllIdentities ||
                          Boolean(activeJob)
                        "
                        :title="
                          regionCoverage.questionCovered
                            ? `以「${applySourceLabel}」为源答卷复制到全部答卷`
                            : '当前还没有主观题区可套用'
                        "
                        @click="handleApplyRegionsToAll"
                      >
                        应用到全部答卷
                      </n-button>
                    </div>
                  </div>

                  <RegionCanvas
                    :image-src="currentImageSrc"
                    :regions="currentRegions"
                    :active-tool="activeTool"
                    :active-qid="activeQid"
                    :question-labels="questionLabels"
                    :qid-boxes="pendingQidBoxes"
                    :disabled="
                      !selectedPaper ||
                      wenyan.savingRegion ||
                      detectingQids ||
                      recognizingAllIdentities
                    "
                    @draw="handleDraw"
                  />
                </template>
                <n-empty
                  v-else
                  description="请先从左侧选择一份答卷，或先导入答卷"
                  class="canvas-empty"
                />
              </section>

              <aside class="region-panel glass-panel">
                <ResizeHandle
                  v-model="regionPanelWidth"
                  class="region-panel-handle"
                  :min="220"
                  :max="420"
                  :default-value="268"
                  storage-key="neuromark.region.panelWidth"
                  panel-side="right"
                  handle-key="region-panel"
                  label="调整主观题区侧栏宽度"
                />
                <div class="panel-heading">
                  <span>当前答卷主观题框选</span>
                  <span class="panel-count">
                    {{ subjectiveRegionsForSelected.length }}
                  </span>
                </div>
                <div class="region-summary">
                  <span>主观题区 {{ subjectiveRegionsForSelected.length }}</span>
                  <span>已框题号 {{ subjectiveQidCount }}</span>
                </div>
                <div
                  v-if="!subjectiveRegionsForSelected.length"
                  class="panel-empty"
                >
                  先在「题号区」连续框选题号并识别生成题目，再切到「主观题区」选题号框选作答区。
                </div>
                <div v-else class="region-list">
                  <div
                    v-for="region in subjectiveRegionsForSelected"
                    :key="region.id"
                    class="region-row"
                  >
                    <div class="region-row-main">
                      <span class="region-kind">第 {{ region.qid }} 题</span>
                      <span class="region-page">
                        第 {{ region.pageIndex + 1 }} 页
                      </span>
                    </div>
                    <n-button
                      size="tiny"
                      quaternary
                      type="error"
                      :loading="deletingRegionId === region.id"
                      :title="
                        autoApplyRegions
                          ? '删除该区域（并按当前设置同步到全部答卷）'
                          : '只删除当前答卷上的该区域'
                      "
                      @click="handleDeleteRegion(region)"
                    >
                      删除
                    </n-button>
                  </div>
                </div>
                <div class="region-help">
                  <div class="region-help-title">框选小贴士</div>
                  <p>
                    题号区：连续框选多个题号区，再点“识别题号”批量识别并生成题目。
                  </p>
                  <p>
                    主观题区：先选题号再框选作答区，同一题可框多块；开启“画完自动应用到全部答卷”时一次复制到全部答卷。
                  </p>
                  <p>
                    身份区在「名册识别」；客观题分区与机读批改在「选择题批阅」。
                  </p>
                </div>
              </aside>
            </div>
          </div>
        </div>

        <div v-show="activeTab === 'config'" class="tab-pane-locked">
          <div class="tab-content rubric-tab-content">
            <div
              class="rubric-workspace"
              :class="{ 'is-side-collapsed': rubricSideCollapsed }"
              :style="{ '--rubric-side-w': `${rubricSideWidth}px` }"
            >
              <!-- 主栏：阅卷助手是这一页的绝对主题 -->
              <div class="rubric-chat-main">
                <RubricChatPanel
                  :project-id="wenyan.projectId"
                  :disabled="wenyan.generating || wenyan.savingConfig"
                  @apply-suggestions="handleApplyRubricSuggestions"
                />
              </div>

              <!-- 副栏宽度手柄：位于聊天主栏与副栏的间隙；副栏收起时隐藏。 -->
              <ResizeHandle
                v-if="!rubricSideCollapsed"
                v-model="rubricSideWidth"
                class="rubric-side-handle"
                :min="280"
                :max="520"
                :default-value="defaultRubricSideWidth()"
                storage-key="neuromark.rubric.sideWidth"
                panel-side="right"
                handle-key="rubric-side"
                label="调整评分细则副栏宽度"
              />

              <!-- 副栏：讨论后的题目与评分细则（第九轮：考试上下文已迁到「项目设置」）；可收起让聊天全宽 -->
              <aside
                v-show="!rubricSideCollapsed"
                class="rubric-side-panel"
                aria-label="评分细则副栏"
              >
                <header class="rubric-side-head">
                  <div class="rubric-side-heading">
                    <div class="rubric-side-eyebrow">评分细则</div>
                    <div class="rubric-side-title">题目与细则</div>
                  </div>
                  <n-button
                    size="tiny"
                    quaternary
                    aria-label="收起评分细则副栏"
                    @click="rubricSideCollapsed = true"
                  >
                    收起
                  </n-button>
                </header>

                <div
                  class="rubric-side-tabs"
                  role="tablist"
                  aria-label="评分细则副栏"
                >
                  <button
                    type="button"
                    role="tab"
                    class="rubric-side-tab active"
                    aria-selected="true"
                  >
                    评分细则
                  </button>
                  <span v-if="configDirty" class="rubric-side-dirty">
                    未保存
                  </span>
                </div>

                <div class="rubric-side-toolbar">
                  <span class="rubric-side-meta">
                    {{ configDraft.questions.length }} 题
                  </span>
                  <div class="rubric-side-toolbar-actions">
                    <n-button
                      size="tiny"
                      :loading="wenyan.savingConfig"
                      :disabled="
                        wenyan.generating || wenyan.savingConfig || materialsInvalid
                      "
                      :title="
                        materialsInvalid
                          ? materialsError || '材料映射 JSON 有误，请先修正'
                          : undefined
                      "
                      @click="handleSaveConfig"
                    >
                      保存配置
                    </n-button>
                    <n-button
                      size="tiny"
                      type="primary"
                      :loading="wenyan.generating"
                      :disabled="
                        wenyan.savingConfig || !configDraft.questions.length
                      "
                      @click="handleGenerateRubrics"
                    >
                      AI 生成细则
                    </n-button>
                    <!-- 第十轮：单次模型调用可停止；停止后草稿与输入保留，再次点击「AI 生成细则」继续。 -->
                    <n-button
                      v-if="wenyan.generating"
                      class="rubric-generate-stop-btn"
                      size="tiny"
                      secondary
                      :loading="stoppingRubricGen"
                      :disabled="stoppingRubricGen"
                      @click="handleRubricGenerateStop"
                    >
                      停止生成
                    </n-button>
                  </div>
                </div>

                <div class="rubric-side-body">
                  <!-- 第九轮：副栏只保留题目与评分细则；考试上下文/材料映射在「项目设置」。 -->
                  <ExamConfigEditor
                    :key="`${wenyan.projectId}-rubric`"
                    :config="configDraft"
                    :disabled="wenyan.generating || wenyan.savingConfig"
                    section="rubric"
                    :highlight-qid="highlightQid"
                    compact
                  />
                </div>
              </aside>

              <button
                v-if="rubricSideCollapsed"
                type="button"
                class="rubric-side-reopen"
                aria-label="展开评分细则副栏"
                @click="rubricSideCollapsed = false"
              >
                <span class="rubric-side-reopen-mark" aria-hidden="true">
                  细则
                </span>
                <span>展开评分细则</span>
              </button>
            </div>
          </div>
        </div>

        <div v-if="activeTab === 'trial'" class="tab-pane-scroll">
          <div class="tab-content trial-tab-content">
            <!-- 第七轮：即用即选——试阅判分模型（与顶栏「主判分」/ 开始批阅同步）。 -->
            <div class="pane-model-bar trial-model-bar">
              <ModelPicker
                role="grader"
                picker-key="trial-grader"
                label="试阅判分模型"
                :include-follow="false"
              />
              <!-- 第十一轮：试阅面板同时显示识别模型（两遍判分时先用它抄录；单次调用合并时由判分模型一次完成）。 -->
              <ModelPicker
                role="vision"
                :bind-roles="recognitionRoles"
                picker-key="trial-recognition"
                label="识别模型"
                :disabled="recognitionLock.scope !== 'none'"
                :disabled-text="recognitionLock.text"
              />
              <span class="pane-model-hint">
                {{ trialModelHint }}
              </span>
            </div>
            <TrialReviewPanel
              :project-id="wenyan.projectId"
              :project-name="currentProject?.name ?? ''"
              :papers="papers"
              :config="wenyan.state?.config ?? null"
              :regions="wenyan.state?.regions ?? []"
              :omr-blocks="wenyan.state?.omr?.regions ?? []"
              :task-marks="taskMarks"
              @apply-suggestions="handleApplyRubricSuggestions"
              @start-formal="handleTrialStartFormal"
              @updated="handleTrialUpdated"
            />
          </div>
        </div>

        <div v-if="activeTab === 'results'" class="tab-pane-scroll">
          <div class="tab-content">
            <ResultReviewPanel
              :project-id="wenyan.projectId"
              :project-name="currentProject?.name ?? ''"
              :papers="papers"
              :results="projectsStore.detail?.results ?? []"
              :raw-results="wenyan.state?.results ?? []"
              :omr-results="wenyan.state?.omrResults ?? []"
              :regions="wenyan.state?.regions ?? []"
              :omr-blocks="wenyan.state?.omr?.regions ?? []"
              :config-questions="configDraft.questions"
              :ai-question-ids="aiQuestionIds"
              :expect-objective="expectObjectiveQuestions"
              :expect-subjective="expectSubjectiveQuestions"
              :task-marks="taskMarks"
              @grade-only="handleGradeOnly"
            />
          </div>
        </div>

        <div v-if="activeTab === 'analytics'" class="tab-pane-scroll">
          <div class="tab-content">
            <ProjectAnalyticsPanel
              :project-id="wenyan.projectId"
              :project-name="currentProject?.name ?? ''"
              :refresh-key="analyticsRefreshKey"
              @open-project-settings="activeTab = 'settings'"
            />
          </div>
        </div>

        </div>
      </div>
    </template>

    <n-modal
      :show="showQidModal"
      preset="card"
      title="识别到的题号"
      :bordered="false"
      :mask-closable="false"
      style="width: 780px; max-width: 94vw"
      @update:show="handleQidModalVisibility"
    >
      <div class="qid-modal">
        <n-alert
          v-for="(note, index) in qidResult?.notes ?? []"
          :key="index"
          type="info"
          :show-icon="false"
          class="qid-note"
        >
          {{ note }}
        </n-alert>

        <div v-if="!qidRows.length" class="qid-empty">
          没有识别到可用的题号。可以关闭后重新框选，或到「评分细则」手动添加题目。
        </div>

        <div v-else class="qid-rows">
          <div class="qid-header">
            <span />
            <span>题号</span>
            <span>分值</span>
            <span>状态</span>
          </div>
          <div
            v-for="(row, index) in qidRows"
            :key="index"
            class="qid-row"
            :class="{ 'qid-row-disabled': row.disabled }"
          >
            <n-checkbox v-model:checked="row.checked" :disabled="row.disabled" />
            <div class="qid-raw">
              <n-input
                :value="row.raw"
                size="small"
                :disabled="row.disabled"
                placeholder="请输入完整题号"
                @update:value="row.raw = $event"
              />
              <span v-if="row.conflict" class="qid-conflict">{{ row.conflict }}</span>
            </div>
            <n-input-number
              :value="row.points"
              size="small"
              :min="0"
              :max="1000"
              :step="0.5"
              style="width: 100px"
              :disabled="row.disabled"
              @update:value="row.points = $event ?? 0"
            />
            <n-tag
              size="tiny"
              :type="qidRowTagType(row)"
              :bordered="false"
            >
              {{ qidRowTagText(row) }}
            </n-tag>
          </div>
        </div>

        <div class="qid-actions">
          <n-button
            size="small"
            :disabled="savingQidRows"
            @click="handleQidModalVisibility(false)"
          >
            取消
          </n-button>
          <n-button
            size="small"
            type="primary"
            :loading="savingQidRows"
            :disabled="!qidRows.length || savingQidRows"
            @click="handleApplyQidRows"
          >
            添加所选题目
          </n-button>
        </div>
      </div>
    </n-modal>

    <OmrGridTuneModal
      :show="tuneOmrBlockIndex !== null"
      :image-src="omrTuneImageSrc"
      :block="omrTuneBlock"
      :block-index="tuneOmrBlockIndex ?? 0"
      :layout="omrDraft.layout"
      :question-start="omrTuneQuestionStart"
      :option-count="omrTuneOptionCount"
      @update:show="handleTuneModalVisibility"
      @save="handleTuneOmrGridSave"
    />

    <CreateProjectModal
      :show="showCreateModal"
      :submitting="creatingProject"
      @close="showCreateModal = false"
      @submit="handleCreateProject"
    />

    <!-- 第九轮：批量导入（选文件/分卷预览/确认导入）与管理答卷（删除）弹窗；组件自行调用 preload API。 -->
    <ImportEntitiesModal
      :show="showImportModal"
      :project-id="wenyan.projectId"
      @update:show="showImportModal = $event"
      @imported="handleImported"
    />

    <PaperManagerModal
      :show="showPaperManager"
      :project-id="wenyan.projectId"
      :papers="paperManagerItems"
      @update:show="showPaperManager = $event"
      @deleted="handlePapersDeleted"
    />

    <!-- 第十轮：继续任务前的变更确认弹窗（snapshot / regrade / 取消）。 -->
    <ResumeTaskDialog
      :show="resumeDialogShow"
      :info="resumeDialogInfo"
      :busy="resumeDialogBusy"
      @snapshot="handleResumeDialogSnapshot"
      @regrade="handleResumeDialogRegrade"
      @cancel="handleResumeDialogCancel"
    />
  </div>
</template>

<style scoped>
.workbench-page {
  flex: 1 1 auto;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 10px;
  overflow: hidden;
  padding-bottom: 0;
}

.top-project-bar {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.workbench-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
  padding: 20px 24px;
  border-radius: 22px;
}

.workbench-heading {
  min-width: 0;
  /* 第九轮：操作区新增「管理答卷」后，宽屏下标题不被压缩换行；空间不足时由媒体查询改为上下排布。 */
  flex: 0 0 auto;
}

.workbench-title {
  margin: 3px 0 6px;
  font-size: 24px;
  font-weight: 800;
  letter-spacing: -0.02em;
  color: #0f172a;
  white-space: nowrap;
}

.workbench-copy {
  margin: 0;
  max-width: 680px;
  font-size: 13px;
  line-height: 1.7;
  color: #64748b;
}

.workbench-controls {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 12px;
  flex-shrink: 0;
}

.project-picker {
  display: flex;
  align-items: center;
  gap: 8px;
}

.picker-label {
  font-size: 12px;
  font-weight: 600;
  color: #64748b;
  white-space: nowrap;
}

.workbench-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
}

.workbench-loading,
.workbench-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  min-height: 320px;
  border-radius: 20px;
  color: #64748b;
  font-size: 13px;
}

.workflow-alert {
  border-radius: 14px;
}

/* 防撑宽（40 份答卷等长内容不再把页签/pane 撑到 10k px）：
   .page-stack 是 grid，grid item 默认 min-width:auto；tabs 及其 pane 链全部允许收缩。 */
/* 第十轮：任务坞 + 页签同处一个非 grid 容器——sticky 任务坞的包含块足够高，滚动时才能吸顶。 */
.workbench-body {
  --task-dock-space: 0px;
  flex: 1 1 auto;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  overflow: hidden;
}

.workbench-stage {
  flex: 1 1 auto;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.tab-pane-locked {
  flex: 1 1 auto;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.tab-pane-scroll {
  flex: 1 1 auto;
  min-height: 0;
  height: 100%;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 2px 2px 24px;
}

.omr-tab-content,
.rubric-tab-content {
  flex: 1 1 auto;
  min-height: 0;
  height: 100%;
  padding-top: 0;
  overflow: hidden;
}

/* 名册识别左右分栏：左侧 65% 突出身份区框选画布，右侧 35% 可折叠名册核对 */
.roster-split-layout {
  flex: 1 1 auto;
  min-height: 0;
  height: 100%;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 390px;
  gap: 12px;
  overflow: hidden;
}

.roster-split-layout.is-roster-collapsed {
  grid-template-columns: minmax(0, 1fr) auto;
}

.roster-identity-main {
  min-width: 0;
  min-height: 0;
  height: 100%;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
}

.roster-side-dock {
  min-width: 0;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: rgba(255, 255, 255, 0.92);
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 16px;
  overflow: hidden;
}

.roster-side-dock-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  border-bottom: 1px solid rgba(15, 23, 42, 0.07);
  background: rgba(248, 250, 252, 0.9);
}

.roster-side-dock-title {
  font-size: 13px;
  font-weight: 800;
  color: #0f172a;
}

.roster-side-dock-body {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  padding: 10px;
}

.roster-side-reopen {
  align-self: flex-start;
  writing-mode: vertical-rl;
  padding: 14px 8px;
  border-radius: 12px;
  border: 1px solid rgba(15, 23, 42, 0.1);
  background: rgba(255, 255, 255, 0.92);
  color: #334155;
  font-size: 12.5px;
  font-weight: 700;
  cursor: pointer;
}

.roster-side-reopen:hover {
  border-color: var(--accent-bright, #0e7a7c);
  color: var(--accent-ink, #0f5661);
}

.workbench-body.has-task-dock {
  --task-dock-space: 112px;
}

/* 结果复核/试阅页的原卡 sticky 列在有任务坞时同步下移，避免被任务坞遮住。 */
.workbench-body.has-task-dock :deep(.review-original-col) {
  top: calc(
    94px - var(--top-bar-safe-space, 142px) + var(--task-dock-space, 0px)
  );
}

/* 结果复核/试阅面板：切卷时 ResultReviewPanel 会把面板顶边滚到 ~136px（顶栏下沿），
   有 sticky 任务坞（~128–213px）时会盖住工具栏/答卷下拉/上一份下一份按钮。
   这里给面板加顶部留白，让滚动后工具栏落在任务坞下方；进页滚动由 watch(activeTab)
   按内容区对齐（无任务坞时不生效，旧布局不受影响）。 */
.workbench-body.has-task-dock :deep(.review-panel) {
  padding-top: 112px;
}

.workbench-tabs {
  margin-top: 2px;
  min-width: 0;
  max-width: 100%;
}

.workbench-tabs :deep(.n-tabs-nav),
.workbench-tabs :deep(.n-tabs-pane-wrapper),
.workbench-tabs :deep(.n-tab-pane) {
  min-width: 0;
  max-width: 100%;
}

.workbench-tabs :deep(.n-tabs-pane-wrapper) {
  min-width: 0;
}

/* 复核/试阅页的 sticky 原卡依赖祖先不裁剪（ResultReviewPanel 内已有同名规则，这里兜底）。 */
:global(.n-tabs-pane-wrapper:has(.review-panel)) {
  overflow: visible;
}

.tab-content {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
  padding-top: 6px;
}

/* ===== 第九轮：项目设置页（项目级设置 + 考试上下文卡片 + 保存条 + 统计口径） ===== */
.project-settings-tab {
  gap: 16px;
}

.project-context-group {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

.project-context-group-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 2px 4px 0;
}

.project-context-group-title {
  margin: 0;
  font-size: 16px;
  font-weight: 800;
  color: #0f172a;
}

.project-context-group-copy {
  margin: 4px 0 0;
  max-width: 760px;
  font-size: 12.5px;
  line-height: 1.65;
  color: #64748b;
}

.project-context-card {
  min-width: 0;
  padding: 20px 22px;
  border-radius: 20px;
}

/* ExamConfigEditor 单 section 自带卡片外观；外层已是玻璃卡：去掉内层重复的边框/底色/内边距，
   只保留内容（标题 h3 即卡片标题），避免“卡中卡”。 */
.project-settings-tab .project-context-card :deep(.exam-config) {
  margin-top: 0;
  gap: 0;
}

.project-settings-tab .project-context-card :deep(.exam-config .config-section) {
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}

.project-settings-tab .project-context-card :deep(.exam-config .section-heading) {
  margin-bottom: 14px;
}

.project-settings-tab .project-context-card :deep(.exam-config .section-heading h3) {
  font-size: 16px;
  font-weight: 800;
}

.project-settings-tab .project-context-card :deep(.exam-config .section-heading p) {
  font-size: 12.5px;
}

.project-config-save-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px 18px;
  padding: 14px 18px;
  border-radius: 18px;
}

.project-config-save-info {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  min-width: 0;
}

.project-config-save-hint {
  font-size: 12px;
  line-height: 1.55;
  color: #64748b;
}

.project-config-dirty {
  display: inline-flex;
  align-items: center;
  padding: 2px 9px;
  font-size: 12px;
  font-weight: 700;
  color: #92400e;
  background: #fffbeb;
  border: 1px solid rgba(146, 64, 14, 0.2);
  border-radius: 999px;
}

.project-config-saved {
  display: inline-flex;
  align-items: center;
  padding: 2px 9px;
  font-size: 12px;
  font-weight: 600;
  color: #166534;
  background: #f0fdf4;
  border: 1px solid rgba(22, 101, 52, 0.16);
  border-radius: 999px;
}

.project-config-save-error {
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.55;
  color: #b45309;
  overflow-wrap: anywhere;
}

.project-config-save {
  flex: 0 0 auto;
}

.project-analytics-card {
  min-width: 0;
}

@media (max-width: 720px) {
  .project-context-card {
    padding: 16px 14px;
  }
}

/* 第七轮：功能旁即用即选模型条（评分细则 / 抽样试阅页顶部的紧凑条）。 */
.pane-model-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 12px;
  align-items: center;
  min-width: 0;
  padding: 8px 12px;
  background: rgba(255, 255, 255, 0.8);
  border: 1px solid rgba(15, 23, 42, 0.06);
  border-radius: 14px;
}

.pane-model-hint {
  min-width: 0;
  color: #64748b;
  font-size: 11.5px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.pane-model-bar :deep(.model-picker) {
  flex: 0 1 auto;
  min-width: 0;
}

.job-card {
  padding: 18px 22px;
  border-radius: 18px;
}

.job-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 18px;
  margin-bottom: 12px;
}

.job-heading {
  min-width: 0;
}

.job-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.job-title {
  font-size: 14px;
  font-weight: 700;
  color: #0f172a;
}

.job-summary {
  margin-top: 4px;
  font-size: 12px;
  color: #475569;
}

.job-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  margin-top: 7px;
  font-size: 11px;
  color: #64748b;
}

.job-slots {
  margin-top: 6px;
  font-size: 11px;
  color: #4f46e5;
}

.job-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex-shrink: 0;
}

.job-logs {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px dashed rgba(15, 23, 42, 0.09);
}

.job-logs-title {
  margin-bottom: 5px;
  font-size: 11px;
  font-weight: 600;
  color: #94a3b8;
}

.job-log-line {
  overflow: hidden;
  font-size: 11px;
  line-height: 1.8;
  color: #64748b;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workspace-grid {
  display: grid;
  /* 第八轮：答卷轨道 / 主观题区侧栏可拖拽调宽（默认 212 / 268，180–360 / 220–420）。 */
  grid-template-columns: var(--paper-w, 212px) minmax(0, 1fr) var(--region-w, 268px);
  gap: 14px;
  align-items: start;
}

.paper-panel,
.canvas-panel,
.region-panel {
  min-width: 0;
  padding: 16px;
  border-radius: 18px;
}

.paper-panel,
.region-panel {
  position: relative;
}

/* 侧栏调宽手柄：贴在面板边缘外侧的间隙里（不占布局宽度）。
   选择器带 `.resize-handle` 以提高优先级，覆盖 ResizeHandle 自带的 `position: relative`。 */
.paper-panel > .paper-panel-handle.resize-handle,
.region-panel > .region-panel-handle.resize-handle {
  position: absolute;
  top: 0;
  bottom: 0;
  z-index: 20;
  height: auto;
}

.paper-panel > .paper-panel-handle.resize-handle {
  right: -14px;
  left: auto;
}

.region-panel > .region-panel-handle.resize-handle {
  left: -14px;
  right: auto;
}

.panel-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
  font-size: 13px;
  font-weight: 700;
  color: #0f172a;
}

.panel-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 24px;
  height: 20px;
  padding: 0 7px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.06);
  font-size: 11px;
  color: #64748b;
}

.panel-empty {
  padding: 18px 6px;
  font-size: 12px;
  line-height: 1.7;
  color: #94a3b8;
}

.paper-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 62vh;
  overflow-y: auto;
}

.paper-row {
  display: flex;
  flex-direction: column;
  gap: 5px;
  width: 100%;
  padding: 9px 10px;
  border: 1px solid transparent;
  border-radius: 11px;
  background: transparent;
  text-align: left;
  cursor: pointer;
  transition:
    background 0.16s ease,
    border-color 0.16s ease;
}

.paper-row:hover {
  background: rgba(99, 102, 241, 0.06);
}

.paper-row:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

.paper-row.active {
  border-color: rgba(79, 70, 229, 0.32);
  background: rgba(99, 102, 241, 0.1);
}

.paper-row-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.paper-code {
  overflow: hidden;
  font-size: 12px;
  font-weight: 700;
  color: #1e293b;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.paper-grading-tag {
  flex: 0 0 auto;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(var(--accent-rgb), 0.12);
  color: var(--accent-ink);
  font-size: 11px;
  font-weight: 700;
  line-height: 1.5;
  white-space: nowrap;
}

/* 第十轮：本轮任务完成/失败/待续标记（与旧「已批阅」标签并存）。 */
.paper-row-tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  min-width: 0;
}

.paper-task-mark {
  flex: 0 0 auto;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.07);
  color: #475569;
  font-size: 10.5px;
  font-weight: 700;
  line-height: 1.5;
  white-space: nowrap;
}

.paper-task-mark[data-mark='completed'] {
  background: rgba(22, 163, 74, 0.13);
  color: #15803d;
}

.paper-task-mark[data-mark='failed'] {
  background: rgba(220, 38, 38, 0.12);
  color: #b91c1c;
}

.paper-task-mark[data-mark='paused'] {
  background: rgba(217, 119, 6, 0.15);
  color: #92400e;
}

.paper-task-mark[data-mark='running'] {
  background: rgba(37, 99, 235, 0.12);
  color: #1d4ed8;
}

.paper-task-mark[data-mark='pending'] {
  background: rgba(15, 23, 42, 0.07);
  color: #64748b;
}

.paper-identity-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
  min-width: 0;
  font-size: 12px;
  line-height: 1.45;
}

.paper-identity-name {
  min-width: 0;
  overflow: hidden;
  color: #1e293b;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.paper-identity-state {
  flex: 0 0 auto;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.07);
  color: #475569;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.5;
  white-space: nowrap;
}

.paper-identity-state.is-success {
  background: rgba(var(--accent-rgb), 0.12);
  color: var(--accent-ink);
}

.paper-identity-state.is-warning {
  background: rgba(217, 119, 6, 0.14);
  color: #92400e;
}

.paper-identity-state.is-error {
  background: rgba(190, 18, 60, 0.1);
  color: #9f1239;
}

.paper-identity-empty {
  color: #94a3b8;
  font-size: 12px;
}

.paper-row-meta {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  color: #64748b;
}

.canvas-panel {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 12px;
  padding: 16px 18px 18px;
}

.canvas-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.toolbar-left,
.toolbar-right {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.canvas-paper-name {
  max-width: 200px;
  overflow: hidden;
  font-size: 13px;
  font-weight: 700;
  color: #0f172a;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.page-nav {
  display: flex;
  align-items: center;
  gap: 8px;
}

.page-indicator {
  font-size: 11px;
  color: #64748b;
  white-space: nowrap;
}

.tool-switch {
  display: flex;
  gap: 6px;
}

.qid-picker {
  display: flex;
  align-items: center;
  gap: 6px;
}

.qid-label {
  font-size: 11px;
  color: #64748b;
  white-space: nowrap;
}

/* ---- 题号区批量识别条 ---- */
.qid-batch-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 14px;
  padding: 9px 14px;
  border: 1px solid rgba(180, 83, 9, 0.22);
  border-radius: 13px;
  background: rgba(255, 247, 237, 0.85);
}

.qid-batch-main {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 10px;
  min-width: 0;
  flex: 1 1 320px;
}

.qid-batch-count {
  color: #7c2d12;
  font-size: 12px;
  white-space: nowrap;
}

.qid-batch-count strong {
  font-size: 14px;
  font-weight: 800;
  color: #9a3412;
}

.qid-batch-hint {
  font-size: 12px;
  line-height: 1.55;
  color: #7c2d12;
}

.qid-batch-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

/* ---- 客观题作答方式切换 ---- */
.omr-type-switch {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 10px;
  padding: 8px 14px;
  border: 1px solid rgba(194, 65, 12, 0.2);
  border-radius: 13px;
  background: rgba(255, 247, 237, 0.6);
}

.omr-type-label {
  font-size: 12px;
  font-weight: 700;
  color: #9a3412;
  white-space: nowrap;
}

.omr-type-hint {
  flex: 1 1 240px;
  min-width: 0;
  font-size: 12px;
  line-height: 1.55;
  color: #7c2d12;
}

/* ---- 客观题画布：手动网格显示开关 ---- */
.omr-grid-toggle-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  padding: 7px 12px;
  border: 1px solid rgba(var(--accent-bright-rgb), 0.18);
  border-radius: 12px;
  background: rgba(240, 253, 250, 0.72);
}

.omr-grid-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}

.omr-grid-toggle-label {
  font-size: 12px;
  font-weight: 700;
  color: var(--accent-ink);
  white-space: nowrap;
}

.omr-grid-toggle-hint {
  flex: 1 1 260px;
  min-width: 0;
  font-size: 11.5px;
  line-height: 1.55;
  color: #0f766e;
}

.omr-grid-toggle-hint strong {
  color: var(--accent-ink);
}

/* ---- 机读卡：块行定位/手动状态 tag ---- */
.omr-grid-status-tag {
  font-weight: 700;
  letter-spacing: 0.01em;
}

.omr-grid-status-tag.is-complete {
  background: rgba(var(--accent-bright-rgb), 0.14);
  color: var(--accent-ink);
}

.omr-grid-status-tag.is-manual {
  background: rgba(148, 163, 184, 0.16);
  color: #475569;
}

.omr-grid-status-tag.is-hetero {
  background: rgba(194, 65, 12, 0.12);
  color: #9a3412;
}

.omr-grid-status-tag.is-hand {
  background: rgba(79, 70, 229, 0.1);
  color: #4338ca;
}

/* 标题旁的短徽标（如“多区域 · 多页 · 每块独立”“可选 · 仅等宽填涂块”） */
.omr-inline-badge {
  display: inline-flex;
  align-items: center;
  margin-left: 6px;
  padding: 1px 7px;
  border-radius: 999px;
  background: rgba(var(--accent-bright-rgb), 0.1);
  color: var(--accent-ink);
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1.5;
  letter-spacing: 0.01em;
  vertical-align: middle;
  white-space: nowrap;
}

/* ---- 机读卡：自动定位每块状态 ---- */
.omr-locate-summary {
  font-weight: 600;
}

.omr-locate-block-list {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 6px;
  margin-top: 6px;
}

.omr-locate-block-chip {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid rgba(148, 163, 184, 0.2);
  background: rgba(255, 255, 255, 0.82);
  color: #64748b;
  font-size: 11px;
  line-height: 1.5;
  white-space: nowrap;
}

.omr-locate-block-chip.is-complete {
  border-color: rgba(var(--accent-bright-rgb), 0.24);
  background: rgba(240, 253, 250, 0.9);
  color: var(--accent-ink);
}

.omr-locate-block-chip.is-manual {
  border-color: rgba(100, 116, 139, 0.22);
  background: rgba(248, 250, 252, 0.95);
  color: #475569;
}

.omr-locate-block-chip.is-hetero {
  border-color: rgba(194, 65, 12, 0.24);
  background: rgba(255, 247, 237, 0.94);
  color: #9a3412;
}

.omr-locate-block-chip.is-hand {
  border-color: rgba(79, 70, 229, 0.22);
  background: rgba(238, 242, 255, 0.94);
  color: #4338ca;
}

.omr-block-grid-hint {
  color: #64748b;
}

/* ---- 区域应用到全部答卷 ---- */
.region-apply-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 14px;
  padding: 9px 12px;
  border: 1px solid rgba(var(--accent-rgb), 0.18);
  border-radius: 13px;
  background: rgba(var(--accent-rgb), 0.045);
}

.region-apply-switch {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
  flex: 1 1 380px;
}

.region-apply-copy {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.region-apply-label {
  font-size: 12px;
  font-weight: 700;
  color: #0f172a;
}

.region-apply-hint {
  font-size: 12px;
  line-height: 1.5;
  color: #64748b;
}

.region-apply-side {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.region-apply-coverage {
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(var(--accent-rgb), 0.1);
  color: var(--accent-ink);
  font-size: 12px;
  line-height: 1.6;
  white-space: nowrap;
}

.region-apply-coverage strong {
  font-weight: 800;
}

.canvas-empty {
  padding: 70px 20px;
}

/* ---- 名册识别：身份区框选与识别（内嵌在名册页下方，取代旧 workspace 的身份工具） ---- */
.identity-workspace {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  padding: 16px 18px 18px;
  border-radius: 18px;
  /* 滚动定位时避开顶部悬浮项目栏 */
  scroll-margin-top: 120px;
}

/* 名册面板“下一步”滚动定位时同样避开顶部悬浮栏 */
.roster-panel {
  scroll-margin-top: 120px;
}

.identity-workspace-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px 16px;
}

.identity-workspace-heading {
  min-width: 0;
}

.identity-workspace-eyebrow {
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

.identity-workspace-title {
  margin-bottom: 4px;
  font-size: 16px;
  font-weight: 800;
  color: #0f172a;
}

.identity-workspace-sub {
  max-width: 880px;
  font-size: 12px;
  line-height: 1.7;
  color: #64748b;
}

.identity-workspace-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  flex-shrink: 0;
}

.identity-stat {
  padding: 3px 9px;
  border-radius: 999px;
  background: rgba(var(--accent-rgb), 0.1);
  color: var(--accent-ink);
  font-size: 12px;
  line-height: 1.6;
  white-space: nowrap;
}

.identity-stat strong {
  font-weight: 800;
}

.identity-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 14px;
  min-width: 0;
}

.identity-toolbar-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

/* 第七轮：名册识别的即用即选识别模型（与左侧答卷选择同排，放不下时自动换行）。 */
.identity-toolbar-right {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
  max-width: 100%;
}

.identity-toolbar-right :deep(.model-picker) {
  min-width: 0;
  max-width: 100%;
}

.identity-toolbar .toolbar-label {
  font-size: 12px;
  font-weight: 600;
  color: #64748b;
  white-space: nowrap;
}

.identity-paper-nav {
  display: flex;
  align-items: center;
  gap: 6px;
}

.identity-paper-current {
  font-size: 12px;
  color: #64748b;
  white-space: nowrap;
}

.identity-apply-bar {
  margin: 0;
}

.identity-grid {
  display: grid;
  /* 第八轮：身份识别侧栏可拖拽调宽（默认 300，280–520）。 */
  grid-template-columns: minmax(0, 1fr) var(--identity-side-w, 300px);
  gap: 14px;
  align-items: start;
  min-width: 0;
}

.identity-canvas {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding: 14px 16px 16px;
  border-radius: 16px;
  scroll-margin-top: 120px;
}

.identity-canvas-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 4px 10px;
  min-width: 0;
}

.identity-canvas-tip {
  font-size: 12px;
  line-height: 1.5;
  color: #64748b;
}

.identity-side {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.identity-side > .identity-side-handle.resize-handle {
  position: absolute;
  top: 0;
  bottom: 0;
  left: -14px;
  right: auto;
  z-index: 20;
  height: auto;
}

.identity-side .panel-heading {
  margin-bottom: 0;
}

.identity-side .identity-read-card {
  margin-bottom: 0;
}

.identity-side .identity-batch {
  margin-bottom: 0;
  padding-bottom: 8px;
}

.identity-region-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.identity-region-empty {
  padding: 6px 2px;
}

.identity-side .region-help {
  margin-top: 0;
}

/* ---- 当前答卷身份识别结果卡 ---- */
.identity-read-card {
  margin-bottom: 10px;
  padding: 10px 11px;
  border: 1px solid rgba(var(--accent-rgb), 0.2);
  border-radius: 13px;
  background: rgba(255, 255, 255, 0.82);
}

.identity-read-card.is-loading {
  border-color: rgba(var(--accent-rgb), 0.4);
  background: rgba(var(--accent-rgb), 0.05);
}

.identity-read-card.is-matched {
  border-color: rgba(var(--accent-rgb), 0.36);
  background: rgba(var(--accent-rgb), 0.06);
}

.identity-read-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 7px;
}

.identity-read-title {
  font-size: 13px;
  font-weight: 800;
  color: #0f172a;
}

.identity-read-tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  min-width: 0;
}

.identity-task-mark {
  flex: 0 0 auto;
}

.identity-read-loading {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--accent-ink);
}

.identity-read-empty {
  font-size: 12px;
  line-height: 1.65;
  color: #64748b;
}

.identity-read-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px 10px;
  margin: 0;
}

.identity-read-item {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.identity-read-item-wide {
  grid-column: 1 / -1;
}

.identity-read-item dt {
  font-size: 11px;
  font-weight: 600;
  color: #64748b;
}

.identity-read-item dd {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.5;
  color: #1e293b;
  overflow-wrap: anywhere;
}

.identity-read-sub {
  font-size: 12px;
  font-weight: 500;
  color: #64748b;
}

.identity-read-raw {
  font-weight: 500 !important;
  font-size: 12px !important;
  color: #475569 !important;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 64px;
  overflow-y: auto;
}

.identity-read-error {
  margin-top: 7px;
  padding: 6px 8px;
  border-radius: 8px;
  background: rgba(217, 119, 6, 0.1);
  color: #92400e;
  font-size: 12px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.identity-read-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 9px;
}

.identity-batch {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin-bottom: 12px;
  padding-bottom: 11px;
  border-bottom: 1px dashed rgba(15, 23, 42, 0.09);
}

/* 第十轮：身份批量识别任务控件（运行中/可继续）。 */
.identity-task-controls {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 9px;
  border: 1px solid rgba(var(--accent-rgb), 0.28);
  border-radius: 11px;
  background: rgba(var(--accent-rgb), 0.05);
}

.identity-task-controls.is-paused {
  border-color: rgba(217, 119, 6, 0.34);
  background: rgba(254, 243, 199, 0.42);
}

.identity-task-controls.is-interrupted {
  border-color: rgba(234, 88, 12, 0.34);
  background: rgba(255, 237, 213, 0.46);
}

.identity-task-controls.is-partial,
.identity-task-controls.is-failed {
  border-color: rgba(220, 38, 38, 0.3);
  background: rgba(254, 226, 226, 0.46);
}

.identity-task-progress {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  min-width: 0;
}

.identity-task-state {
  font-size: 12px;
  font-weight: 800;
  color: #0f172a;
}

.identity-task-count {
  font-size: 12px;
  font-weight: 700;
  color: #334155;
}

.identity-task-failed {
  font-size: 11.5px;
  font-weight: 700;
  color: #b91c1c;
}

.identity-task-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.identity-task-hint {
  font-size: 11.5px;
  line-height: 1.55;
  color: #64748b;
}

.identity-batch-hint {
  font-size: 12px;
  line-height: 1.55;
  color: #64748b;
}

.identity-batch-summary {
  padding: 6px 8px;
  border-radius: 8px;
  background: rgba(var(--accent-rgb), 0.08);
  color: var(--accent-ink);
  font-size: 12px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.region-summary {
  display: flex;
  gap: 10px;
  margin-bottom: 10px;
  font-size: 12px;
  color: #64748b;
}

.region-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 42vh;
  overflow-y: auto;
}

.region-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  border: 1px solid rgba(15, 23, 42, 0.06);
  border-radius: 9px;
  background: #fbfdff;
}

.region-row-main {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.region-kind {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 6px;
  background: rgba(79, 70, 229, 0.11);
  color: #4338ca;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.region-kind-identity {
  background: rgba(15, 118, 110, 0.11);
  color: #0f766e;
}

.region-page {
  font-size: 11px;
  color: #94a3b8;
  white-space: nowrap;
}

.region-help {
  margin-top: 14px;
  padding: 11px 12px;
  border-radius: 11px;
  background: rgba(15, 118, 110, 0.05);
}

.region-help-title {
  margin-bottom: 4px;
  font-size: 12px;
  font-weight: 700;
  color: #0f766e;
}

.region-help p {
  margin: 0;
  font-size: 12px;
  line-height: 1.65;
  color: #64748b;
}

.region-help p + p {
  margin-top: 5px;
}

.config-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 16px 20px;
  border-radius: 18px;
}

.config-action-title {
  font-size: 14px;
  font-weight: 700;
  color: #0f172a;
}

.config-action-sub {
  margin-top: 3px;
  font-size: 12px;
  line-height: 1.6;
  color: #64748b;
}

.config-action-buttons {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
  flex-shrink: 0;
}

.dirty-hint {
  margin-right: 4px;
  font-size: 11px;
  color: #b45309;
}

.qid-modal {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.qid-note {
  border-radius: 10px;
}

.qid-empty {
  padding: 26px 16px;
  border: 1px dashed rgba(180, 83, 9, 0.3);
  border-radius: 12px;
  background: rgba(245, 158, 11, 0.05);
  color: #64748b;
  font-size: 13px;
  line-height: 1.7;
  text-align: center;
}

.qid-rows {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 46vh;
  overflow-y: auto;
  padding-right: 4px;
}

.qid-header,
.qid-row {
  display: grid;
  grid-template-columns: 28px minmax(0, 1fr) 104px 112px;
  align-items: center;
  gap: 12px;
}

.qid-header {
  padding: 0 4px 4px;
  font-size: 11px;
  font-weight: 600;
  color: #94a3b8;
}

.qid-row {
  padding: 8px 10px;
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 10px;
  background: #fbfdff;
}

.qid-row-disabled {
  background: #f8fafc;
  opacity: 0.72;
}

.qid-raw {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.qid-conflict {
  font-size: 10px;
  line-height: 1.4;
  color: #b45309;
}

.qid-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 4px;
}

.omr-locate-status {
  margin-top: 6px;
  font-size: 12px;
  line-height: 1.6;
  color: #b45309;
}

.omr-locate-complete {
  color: #0f766e;
}

.omr-result-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 10px;
}

.omr-result-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 10px;
  border: 1px solid rgba(15, 23, 42, 0.06);
  border-radius: 9px;
  background: #fbfdff;
}

.omr-result-paper {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  font-size: 12px;
  font-weight: 600;
  color: #1e293b;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.omr-result-score {
  font-size: 12px;
  font-weight: 700;
  color: #0f766e;
  white-space: nowrap;
}

.omr-result-note {
  margin-top: 10px;
  font-size: 12px;
  line-height: 1.65;
  color: #64748b;
}

/* 桌面 1200–1500px：右栏移到画布下方（右对齐），避免三栏挤压画布到不可用；
   仍可通过手柄拖拽调宽（宽度 = --region-w），并保持右对齐。 */
@media (max-width: 1500px) {
  .workspace-grid {
    grid-template-columns: var(--paper-w, 212px) minmax(0, 1fr);
  }

  .region-panel {
    grid-column: 1 / -1;
    justify-self: end;
    width: var(--region-w, 268px);
    max-width: 100%;
  }

  .region-list {
    max-height: 200px;
  }
}

/* 名册识别的身份区：窄屏上下堆叠（画布在上、识别结果在下）；手柄隐藏。 */
@media (max-width: 1100px) {
  .identity-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .identity-side > .identity-side-handle.resize-handle {
    display: none;
  }
}

/* 第七轮：头部新增“判分模型”即用即选下拉后，窄内容宽（含 1052 CSS）改为上下排布，
   避免把“智能阅卷工作台”标题挤成竖排；操作按钮 / 下拉在下方自然换行。
   第九轮：再新增「管理答卷」按钮，宽屏阈值提高到 1440，1467 宽仍保持单行标题 + 右侧控制区。 */
@media (max-width: 1440px) {
  .workbench-header {
    flex-direction: column;
    gap: 14px;
  }

  .workbench-controls {
    align-items: flex-start;
    width: 100%;
  }

  .workbench-actions {
    justify-content: flex-start;
  }
}

@media (max-width: 1020px) {
  .workbench-header {
    flex-direction: column;
  }

  .workbench-controls {
    align-items: flex-start;
    width: 100%;
  }

  .workbench-actions {
    justify-content: flex-start;
  }

  .workspace-grid {
    grid-template-columns: 1fr;
  }

  /* 上下堆叠时左右侧栏占满整行，不再提供宽度拖拽。 */
  .paper-panel,
  .region-panel {
    width: 100%;
    max-width: 100%;
    justify-self: stretch;
  }

  .paper-panel > .paper-panel-handle.resize-handle,
  .region-panel > .region-panel-handle.resize-handle {
    display: none;
  }

  .paper-list {
    flex-direction: row;
    max-height: 180px;
    overflow-x: auto;
  }

  .paper-row {
    min-width: 170px;
  }

  .identity-read-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

.omr-block-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  border-bottom: 1px solid rgba(15, 23, 42, 0.06);
  background: rgba(255, 247, 237, 0.72);
  font-size: 12px;
  color: #7c2d12;
}

.omr-block-bar-label {
  font-weight: 700;
  color: #9a3412;
}

.omr-block-chip {
  padding: 3px 9px;
  border: 1px solid rgba(194, 65, 12, 0.25);
  border-radius: 999px;
  background: #ffffff;
  color: #9a3412;
  font-size: 12px;
  line-height: 1.5;
  cursor: pointer;
}

.omr-block-chip:hover {
  border-color: rgba(194, 65, 12, 0.55);
}

.omr-block-chip:focus-visible {
  outline: 2px solid #c2410c;
  outline-offset: 2px;
}

.omr-block-chip.is-active {
  border-color: #c2410c;
  background: #c2410c;
  color: #ffffff;
}

.omr-block-bar-hint {
  font-size: 12px;
  color: #b45309;
}

.omr-blocks-panel {
  flex-direction: column;
  align-items: stretch;
}

.omr-blocks-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
}

.omr-block-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 10px;
}

.omr-block-row {
  padding: 10px 12px;
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 10px;
  background: #ffffff;
}

.omr-block-row-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  font-size: 12px;
  color: #334155;
}

.omr-block-range {
  color: #9a3412;
  font-weight: 600;
}

.omr-block-page {
  color: #64748b;
}

.omr-blocks-help {
  margin-top: 10px;
  border-radius: 11px;
  font-size: 12px;
  line-height: 1.65;
}

.omr-block-fields {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 12px;
  margin-top: 8px;
  font-size: 12px;
  color: #64748b;
}

.omr-block-fields label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}

.omr-column-field {
  flex-wrap: nowrap;
}

.omr-block-column-hint {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 10px;
  margin-top: 6px;
  font-size: 12px;
  line-height: 1.55;
  color: #64748b;
}

.omr-column-error {
  color: #b45309;
  font-weight: 600;
}

.omr-column-ok {
  color: var(--accent-ink);
  font-weight: 600;
}

.omr-block-empty {
  margin-top: 8px;
  padding: 12px;
  border: 1px dashed rgba(15, 23, 42, 0.12);
  border-radius: 10px;
  font-size: 12px;
  color: #94a3b8;
  text-align: center;
}

/* 评分细则：阅卷助手主栏 + 评分细则副栏（可收起、可拖拽调宽）；副栏独立滚动，聊天固定高度内部滚动。 */
.rubric-workspace {
  position: relative;
  flex: 1 1 auto;
  display: grid;
  /* 副栏可拖拽调宽（默认 380；280–520）。窄窗口用 calc 兜底，保证聊天主栏 ≥300px。 */
  grid-template-columns: minmax(0, 1fr) min(var(--rubric-side-w, 380px), calc(100% - 300px));
  gap: 14px;
  align-items: stretch;
  height: 100%;
  min-height: 0;
  overflow: hidden;
}

.rubric-workspace.is-side-collapsed {
  grid-template-columns: minmax(0, 1fr);
}

/* 副栏宽度手柄：绝对定位在聊天主栏与副栏之间的 16px 间隙里；收起时 v-if 不渲染。
   选择器带 `.resize-handle` 以提高优先级，覆盖 ResizeHandle 自带的 `position: relative`。 */
.rubric-workspace > .rubric-side-handle.resize-handle {
  position: absolute;
  top: 0;
  bottom: 0;
  right: calc(min(var(--rubric-side-w, 380px), calc(100% - 300px)) + 2px);
  left: auto;
  z-index: 20;
  height: auto;
}

.rubric-chat-main {
  display: flex;
  min-width: 0;
  min-height: 0;
  height: 100%;
}

.rubric-chat-main > :deep(*) {
  flex: 1 1 auto;
  min-width: 0;
}

.rubric-side-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  min-height: 0;
  height: 100%;
  padding: 14px;
  overflow-y: auto;
  background: rgba(255, 255, 255, 0.92);
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 18px;
  box-shadow: 0 6px 18px rgba(15, 23, 42, 0.04);
}

.rubric-side-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.rubric-side-heading {
  min-width: 0;
}

.rubric-side-eyebrow {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: var(--accent-ink, var(--accent-ink));
  text-transform: uppercase;
}

.rubric-side-title {
  margin-top: 3px;
  font-size: 16px;
  font-weight: 800;
  color: #0f172a;
}

.rubric-side-sub {
  margin-top: 4px;
  font-size: 12px;
  line-height: 1.55;
  color: #64748b;
}

.rubric-side-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px;
  border-radius: 12px;
  background: rgba(15, 23, 42, 0.04);
}

.rubric-side-tab {
  flex: 1;
  height: 30px;
  padding: 0 8px;
  font-size: 12.5px;
  font-weight: 600;
  color: #64748b;
  cursor: pointer;
  background: transparent;
  border: 0;
  border-radius: 9px;
  transition:
    background-color 0.16s ease,
    color 0.16s ease;
}

.rubric-side-tab:hover {
  color: #0f172a;
}

.rubric-side-tab.active {
  color: var(--accent-ink, var(--accent-ink));
  background: #ffffff;
  box-shadow: 0 2px 6px rgba(15, 23, 42, 0.08);
}

.rubric-side-tab:focus-visible {
  outline: 2px solid var(--accent, var(--accent));
  outline-offset: 2px;
}

.rubric-side-dirty {
  flex: none;
  margin-right: 6px;
  padding: 2px 6px;
  font-size: 11px;
  font-weight: 600;
  color: #92400e;
  background: #fffbeb;
  border: 1px solid rgba(146, 64, 14, 0.2);
  border-radius: 999px;
}

.rubric-side-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.rubric-side-meta {
  font-size: 12px;
  color: #64748b;
}

.rubric-side-toolbar-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.rubric-side-body {
  min-width: 0;
  min-height: 0;
}

.rubric-side-body :deep(.exam-config) {
  margin-top: 0;
}

.rubric-side-reopen {
  position: absolute;
  top: 12px;
  right: 14px;
  z-index: 3;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 34px;
  padding: 0 12px 0 6px;
  font-size: 12px;
  font-weight: 700;
  color: #0f172a;
  cursor: pointer;
  background: rgba(255, 255, 255, 0.96);
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 999px;
  box-shadow: 0 4px 14px rgba(15, 23, 42, 0.08);
}

.rubric-side-reopen:hover {
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.35);
}

.rubric-side-reopen:focus-visible {
  outline: 2px solid var(--accent, var(--accent));
  outline-offset: 2px;
}

.rubric-side-reopen-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  font-size: 10px;
  font-weight: 800;
  color: var(--accent-ink, var(--accent-ink));
  background: var(--accent-soft, var(--accent-soft));
  border-radius: 999px;
}

/* 说明：评分细则副栏的默认宽度按视口在 JS 里初始化（>1400: 380；1241–1400: 340；≤1240: 310），
   用户拖拽后由 localStorage 持久化；这里不再用媒体查询覆盖列宽，保证拖拽结果一致。 */
</style>
