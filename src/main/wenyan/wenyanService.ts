import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { dialog } from 'electron';
import { nanoid } from 'nanoid';
import sharp from 'sharp';
import ExcelJS from 'exceljs';
import { and, desc, eq } from 'drizzle-orm';
import type {
  FinalResult,
  ModelResult,
  PaperRecord,
  ProjectMeta,
  QuestionRegion,
  QuestionScore,
  ResultRecord,
  ScoreBreakdownItem,
  WenyanAnalytics,
  WenyanAnalyticsClass,
  WenyanAnalyticsQuestion,
  WenyanAnalyticsSummary,
  WenyanAnalyticsThresholds,
  WenyanExamConfig,
  WenyanAlignStatus,
  WenyanAssistantAttachment,
  WenyanExamConfigInput,
  WenyanDetectedQid,
  WenyanGradingJob,
  WenyanIdentityBatchResult,
  WenyanIdentityRead,
  WenyanJobItem,
  WenyanJobItemStage,
  WenyanJobItemStatus,
  WenyanJobKind,
  WenyanJobSlot,
  WenyanJobStatus,
  WenyanResumeInfo,
  WenyanTaskChanges,
  WenyanOmrBlock,
  WenyanOmrBox,
  WenyanOmrConfig,
  WenyanOmrConfigInput,
  WenyanOmrLayout,
  WenyanOmrRawResult,
  WenyanOmrRegion,
  WenyanOmrRule,
  WenyanOmrRuleMode,
  WenyanOmrRuleOverride,
  WenyanQidBatchInput,
  WenyanQidBatchRegionInput,
  WenyanQidDetectionResult,
  WenyanQidRegionInput,
  WenyanQuestion,
  WenyanQuestionResult,
  WenyanRawResult,
  WenyanRegion,
  WenyanRegionInput,
  WenyanRosterPreview,
  WenyanRosterPreviewRow,
  WenyanRosterState,
  WenyanRosterStudent,
  WenyanRosterSummary,
  WenyanRubricChatMessage,
  WenyanRubricChatSendResult,
  WenyanRubricChatState,
  WenyanRubricChatSuggestion,
  WenyanSheetResult,
  WenyanWorkbenchState,
} from '@preload/contracts';
import { getDatabase } from '@main/database/client';
import {
  projectsTable,
  wenyanExamConfigsTable,
  wenyanGradingJobsTable,
  wenyanIdentityReadsTable,
  wenyanOmrConfigsTable,
  wenyanOmrResultsTable,
  wenyanRawResultsTable,
  wenyanRegionsTable,
  wenyanRosterLinksTable,
  wenyanRosterProjectStateTable,
  wenyanRostersTable,
  wenyanRubricChatsTable,
  wenyanTaskItemsTable,
} from '@main/database/schema';
import type { LlmClient } from '@main/llm/llmClient';
import type { ModelRegistry } from '@main/llm/registry';
import type { RuntimeTracker } from '@main/llm/runtimeTracker';
import type { ProjectService } from '@main/services/projectService';
import {
  getPromptMemoryInjection,
  getPromptMemoryPrefix,
} from '@main/services/promptMemoryService';
import { getWenyanCore } from './coreBridge';
import { buildWenyanChannel, buildWenyanChannelFromProfile } from './channels';
import {
  LOCAL_OCR_PROFILE_SENTINEL,
  isManualQuestion,
  planSheetOcrReuse,
} from './ocrCache';
import { exportDiagnosticCardsPdf as renderDiagnosticCardsPdf } from './diagnosticCards';
import {
  generateReferenceAnswerFromImages,
  type GenerateReferenceAnswerInput,
  type GenerateReferenceAnswerResult,
} from './referenceAnswer';
import {
  ASSISTANT_MODEL_UNBOUND_MESSAGE,
  buildRubricChatProjectContext,
  generateRubricChatReply,
} from './rubricChat';
import { buildAssistantVisibleText } from './assistantAttachments';
import {
  operationRegistry,
  OperationCancelledError,
} from '@main/services/operationRegistry';

/**
 * 第十轮任务状态：
 * - 活动：queued/running/pausing/resuming/cancelling
 * - 可继续：paused/interrupted/partial/failed
 * - 终态不可继续：cancelled/completed
 */
const ACTIVE_JOB_STATUSES = new Set<WenyanJobStatus>([
  'queued',
  'running',
  'pausing',
  'resuming',
  'cancelling',
]);
const RESUMABLE_JOB_STATUSES = new Set<WenyanJobStatus>([
  'paused',
  'interrupted',
  'partial',
  'failed',
]);
const UNFINISHED_JOB_STATUSES = new Set<WenyanJobStatus>([
  ...ACTIVE_JOB_STATUSES,
  ...RESUMABLE_JOB_STATUSES,
]);
const VALID_QUESTION_TYPES = new Set([
  'ai',
  'exact',
  'numeric',
  'multi',
  'keyword',
  'regex',
  'manual',
  'choice',
]);
const MAX_JOB_LOGS = 300;
const MAX_REGION_IMAGE_SIDE = 2200;

type WenyanJobRow = typeof wenyanGradingJobsTable.$inferSelect;
type WenyanRegionRow = typeof wenyanRegionsTable.$inferSelect;
type WenyanConfigRow = typeof wenyanExamConfigsTable.$inferSelect;
type WenyanRawRow = typeof wenyanRawResultsTable.$inferSelect;
type WenyanOmrConfigRow = typeof wenyanOmrConfigsTable.$inferSelect;
type WenyanOmrResultRow = typeof wenyanOmrResultsTable.$inferSelect;
type WenyanRosterRow = typeof wenyanRostersTable.$inferSelect;
type WenyanRosterLinkRow = typeof wenyanRosterLinksTable.$inferSelect;
type WenyanIdentityReadRow = typeof wenyanIdentityReadsTable.$inferSelect;
type WenyanRubricChatRow = typeof wenyanRubricChatsTable.$inferSelect;

const MAX_ROSTER_FILE_BYTES = 10 * 1024 * 1024;

const OMR_DEFAULT_QUESTION_COUNT = 15;
const OMR_DEFAULT_OPTION_COUNT = 4;
const OMR_DEFAULT_LAYOUT: WenyanOmrLayout = {
  columns: 3,
  rowsPerColumn: 5,
  labelRatio: 0.17,
  topSkip: 0,
  bottomSkip: 0,
  gapRatio: 0.03,
};

interface WenyanCoreModules {
  pipeline: {
    analyzeSheet: (params: {
      sheet: Record<string, unknown>;
      channel: Record<string, unknown>;
      grading: Record<string, unknown>;
      logger?: (message: string) => void;
      signal?: AbortSignal | null;
    }) => Promise<WenyanSheetResult>;
    identityFromText: (text: string) => {
      studentId?: string;
      studentName?: string;
      grade?: string;
      className?: string;
    } | null;
    normalizePlainTranscript: (text: string) => string;
  };
  ocrLocal: {
    ocrDataUrl: (
      dataUrl: string,
      options?: Record<string, unknown>,
    ) => Promise<{
      ok: boolean;
      code?: number;
      items: Array<{ text?: string; score?: number }>;
      message?: string;
    }>;
  };
  prompts: {
    buildIdentityPlainOcrMessages: (
      imageDataUrl: string,
      ignoreRedInk?: boolean,
    ) => unknown[];
  };
  llm: {
    callChat: (
      channel: Record<string, unknown>,
      messages: unknown[],
      options?: Record<string, unknown>,
    ) => Promise<{ content: string; usage?: unknown }>;
  };
  reference: {
    generateReferenceRubrics: (params: {
      channel: Record<string, unknown>;
      questions: WenyanQuestion[];
      referenceText?: string;
      only?: string | null;
      materials?: Record<string, unknown>;
      memory?: unknown;
      subject?: string;
      stage?: string;
      logger?: (message: string) => void;
    }) => Promise<{ items: Array<Record<string, unknown>>; raw?: string; demo?: boolean }>;
  };
  rubric: {
    normalizeRubric: (rubric: unknown) => { text: string };
  };
  qidDetect: {
    detectQids: (params: {
      channel: Record<string, unknown>;
      imageDataUrl: string;
      subMode?: 'split' | 'merge';
      ignoreRedInk?: boolean;
      logger?: (message: string) => void;
    }) => Promise<{ qids: Array<Record<string, unknown>>; raw?: string; demo?: boolean }>;
  };
  qidContext: {
    resolveQidEntries: (input: {
      regionResults: Array<{
        source: number;
        baseHint?: string;
        qids: Array<Record<string, unknown>>;
      }>;
    }) => Array<Record<string, unknown>>;
  };
  qid: {
    normalizeQid: (raw: string) => string;
  };
  roster: {
    parseCsv: (text: string) => WenyanRosterStudent[];
    normName: (value: string) => string;
    nameScore: (recognition: string, rosterName: string) => number;
    idRescue: (recognitionId: string, rosterId: string) => boolean;
    suggestFor: (
      card: { studentId: string; studentName: string; className: string },
      roster: WenyanRosterStudent[],
    ) => {
      studentId?: string;
      studentName?: string;
      kind?: string;
      ambiguous?: number;
      reasons?: string[];
      autoLink?: boolean;
      confidence?: string;
      candidates?: Array<Record<string, unknown>>;
    } | null;
    /** 第十三轮：学号/班级/姓名多信号匹配（auto / suspect / ambiguous）。 */
    matchCard: (
      card: { studentId: string; studentName: string; className: string },
      roster: WenyanRosterStudent[],
    ) => WenyanRosterMatch;
    classKey: (value: string) => string;
  };
  align: {
    getAlignStatus: () => {
      available: boolean;
      templateReady: boolean;
      reason?: string;
      engine?: string;
    };
    saveTemplate: (
      dataUrl: string,
    ) => { ok: boolean; reason?: string; path?: string; size?: number };
    loadTemplate: () => string;
    deleteTemplate: () => boolean;
    alignDataUrls: (
      dataUrls: string[],
      options?: Record<string, unknown>,
    ) => Promise<{
      ok: boolean;
      error?: string;
      items: Array<{
        image?: string;
        status?: string;
        correlation?: number;
        reason?: string;
      }>;
    }>;
  };
  omrLocate: {
    locateOmrBoxes: (params: {
      channel: Record<string, unknown>;
      imageDataUrl: string;
      questionCount?: number;
      optionCount?: number;
      columns?: number;
      questionStart?: number;
      logger?: (message: string) => void;
    }) => Promise<{
      boxes: Array<Array<WenyanOmrBox | null>>;
      raw?: string;
      demo?: boolean;
      coverage?: { total: number; valid: number; ratio: number };
    }>;
  };
  omrHandwrite: {
    recognizeHandTable: (params: {
      channel: Record<string, unknown>;
      imageDataUrl: string;
      questionCount?: number;
      questionStart?: number;
      questionNumbers?: string[];
      optionCount?: number;
      region?: { x: number; y: number; w: number; h: number } | null;
      logger?: (message: string) => void;
    }) => Promise<{
      answers: Array<{
        qid: number | string;
        slotIndex?: number;
        letter: string;
        raw: string;
        flag: string;
        box?: unknown;
      }>;
      covered: number;
      total: number;
      /** 第十二轮：整块为空白答案表（合法未作答，不是识别错误）。 */
      blank?: boolean;
      raw?: string;
    }>;
  };
  omr: {
    blockQuestionRanges: (
      questionCount: number,
      blockCount: number,
      columns?: number,
      rowsPerColumn?: number,
    ) => Array<{ start: number; count: number }>;
    parseAnswerKey: (
      text: string,
      questionCount: number,
    ) => { answers: string[]; explicit: boolean; missing: number[] };
    normalizeLayout: (
      layout: Partial<WenyanOmrLayout> | null | undefined,
      questionCount: number,
    ) => WenyanOmrLayout & { gapRatio?: number };
    detectFromCanvas: (
      canvas: unknown,
      questionCount: number,
      optionCount: number,
      grid: Record<string, unknown>,
      options?: Record<string, unknown>,
    ) => { detections: Array<Record<string, unknown>>; rects: unknown[] };
    locatedComplete: (
      locatedBoxes: Array<Array<WenyanOmrBox | null>> | null | undefined,
      questionCount: number,
      optionCount: number,
    ) => boolean;
    buildOmrResult: (input: Record<string, unknown>) => WenyanSheetResult;
    scoreChoice: (
      answer: string,
      standard: string,
      rule: WenyanOmrRule,
      point: number,
    ) => number;
  };
}

type JobPatch = Partial<
  Pick<
    WenyanJobRow,
    | 'kind'
    | 'status'
    | 'total'
    | 'completed'
    | 'failed'
    | 'progress'
    | 'currentPaperId'
    | 'currentPaperLabel'
    | 'summary'
    | 'logsJson'
    | 'slotsJson'
    | 'cancelRequested'
    | 'pauseRequested'
    | 'pausedAt'
    | 'interruptedAt'
    | 'errorCode'
    | 'snapshotJson'
    | 'optionsJson'
    | 'startedAt'
    | 'finishedAt'
  >
>;

/** 任务开始时冻结的输入快照（不包含任何 API Key）。 */
interface TaskSnapshotRosterLink {
  paperId: string;
  studentId: string;
  studentName: string;
  className: string;
}

interface TaskSnapshot {
  version: 1;
  kind: WenyanJobKind;
  options: {
    paperIds?: string[];
    gradeOnly?: boolean;
    omrOnly?: boolean;
    forceOcr?: boolean;
  };
  config: WenyanExamConfig;
  regions: WenyanRegion[];
  omr: WenyanOmrConfig;
  roster: {
    rosterId: string;
    students: WenyanRosterStudent[];
    links: TaskSnapshotRosterLink[];
  };
  /** 本任务要处理的答卷（有序）。 */
  paperIds: string[];
  /** 任务开始时项目里全部答卷（用于判断“暂停期间新增了答卷”，避免把未选中的旧卷误报为新增）。 */
  projectPaperIds?: string[];
  paperCodes: Record<string, string>;
  memoryPrefix: string;
  roleProfileIds: Record<string, string>;
  hashes: {
    config: string;
    regions: string;
    omr: string;
    roster: string;
    memory: string;
    model: string;
  };
  createdAt: string;
}

interface TaskRunSetup {
  jobId: string;
  projectId: string;
  project: ProjectMeta;
  kind: WenyanJobKind;
  options: TaskSnapshot['options'];
  snapshot: TaskSnapshot;
  config: WenyanExamConfig;
  regions: WenyanRegion[];
  omr: WenyanOmrConfig;
  papers: PaperRecord[];
  targetPapers: PaperRecord[];
  omrActive: boolean;
  subjectiveRequested: boolean;
  needsSubjective: boolean;
  gradeOnly: boolean;
  channel: Record<string, unknown> | null;
  omrChannel: Record<string, unknown> | null;
  questionChannels: Array<{
    qid: string;
    name: string;
    channel: Record<string, unknown>;
  }>;
  questionOcrChannels: Record<
    string,
    {
      engine: 'local' | 'cloud';
      profileId?: string;
      label?: string;
      channel?: Record<string, unknown>;
    }
  >;
  globalVisionKey: string;
  /** v0.5.0: 按归一化题号汇总的教师标杆例卷（每题最多 3 份，用于 Few-shot 校准）。 */
  anchorsByNormQid: Record<
    string,
    Array<{ paperId: string; score: number; maxScore: number; answer: string; note: string }>
  >;
  memoryPrefix: string;
}

type TaskItemOutcome = 'done' | 'paused' | 'cancelled' | 'failed';

type TaskAbortReason = 'pause' | 'cancel' | 'none';

interface TaskPlan {
  kind: WenyanJobKind;
  options: TaskSnapshot['options'];
  targets: PaperRecord[];
  initialStage: WenyanJobItemStage;
  gradeOnly: boolean;
  omrOnly: boolean;
}

/** 用于 hash 的稳定序列化（对象键排序）。 */
function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key])}`)
    .join(',')}}`;
}

function stableHash(value: unknown): string {
  return createHash('sha256').update(stableSerialize(value)).digest('hex').slice(0, 20);
}

/** 把“已识别但未判分”的抄录取成检查点：只保留抄录/身份/区域信息，绝不带判分字段。 */
function makeRecognitionCheckpoint(
  result: WenyanSheetResult,
): WenyanSheetResult {
  const stripKeys = [
    'aiScore',
    'aiReason',
    'aiBreakdown',
    'aiDeduction',
    'aiDeductionReason',
    'aiCertainty',
    'uncertain',
    'reviewIssue',
    'imageIssue',
    'score',
    'grade',
    'gradeMissing',
    'zeroReason',
  ];
  const items = (Array.isArray(result.items) ? result.items : []).map(
    (item) => {
      const clone: Record<string, unknown> = {
        ...(item as unknown as Record<string, unknown>),
      };
      for (const key of stripKeys) {
        delete clone[key];
      }
      return clone;
    },
  );
  return {
    sheetId: result.sheetId,
    name: result.name,
    pageCount: result.pageCount,
    status: 'done',
    recognitionDone: true,
    recognitionEngine: result.recognitionEngine,
    studentId: result.studentId ?? '',
    studentName: result.studentName ?? '',
    grade: result.grade ?? '',
    className: result.className ?? '',
    quality: result.quality ?? null,
    raw: String(result.raw ?? ''),
    items: items as unknown as WenyanSheetResult['items'],
    regionResults: result.regionResults ?? [],
    unassigned: result.unassigned ?? [],
    regions: [],
    results: [],
    logs: [],
    elapsedMs: result.elapsedMs ?? 0,
    error: null,
  } as unknown as WenyanSheetResult;
}

function hasUsableRawItems(raw: WenyanSheetResult | null | undefined): boolean {
  return Boolean(raw && Array.isArray(raw.items) && raw.items.length > 0);
}

function errorText(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message?: unknown }).message ?? error);
  }
  return String(error);
}

/**
 * 解析“细则与助手”模型快照（阅卷助手/长期记忆管理/参考答案生成共用）。
 * 未绑定任何可用模型预设时统一转成通用中文措辞（不承诺模型中心角色绑定 UI）；
 * 其它错误（如缺少 API Key）原样抛出，保留可操作信息。
 */
function resolveAssistantSnapshot(
  registry: ModelRegistry,
): ReturnType<ModelRegistry['resolveRole']> {
  try {
    return registry.resolveRole('rubric_assistant');
  } catch (error) {
    if (/尚未配置|MODEL_ROLE_UNBOUND/.test(errorText(error))) {
      throw new Error(ASSISTANT_MODEL_UNBOUND_MESSAGE);
    }
    throw error;
  }
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) {
    return fallback;
  }
  try {
    const parsed = JSON.parse(text);
    return (parsed ?? fallback) as T;
  } catch {
    return fallback;
  }
}

function stringArray(json: string | null | undefined): string[] {
  const parsed = parseJson<unknown>(json, []);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.map((item) => String(item));
}

function slotArray(json: string | null | undefined): WenyanJobSlot[] {
  const parsed = parseJson<unknown>(json, []);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed
    .filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === 'object',
    )
    .map((item) => ({
      role: item.role as WenyanJobSlot['role'],
      active: Math.max(0, Number(item.active) || 0),
    }))
    .filter((item) => Boolean(item.role));
}

function defaultConfigInput(): WenyanExamConfigInput {
  return {
    subject: '',
    stage: '',
    notes: '',
    referenceText: '',
    materials: {},
    questions: [],
    confidenceThreshold: 0.75,
    rounding: 0.5,
    ignoreRedInk: false,
    recognitionEngine: 'cloud',
    passMode: 'two-pass',
  };
}

function normalizeRegionRect(input: {
  x: number;
  y: number;
  width: number;
  height: number;
}): { x: number; y: number; width: number; height: number } {
  const rawX = Number(input.x);
  const rawY = Number(input.y);
  const rawWidth = Number(input.width);
  const rawHeight = Number(input.height);
  if (
    !Number.isFinite(rawX) ||
    !Number.isFinite(rawY) ||
    !Number.isFinite(rawWidth) ||
    !Number.isFinite(rawHeight)
  ) {
    throw new Error('框选区域坐标无效。');
  }
  const x1 = clamp01(Math.min(rawX, rawX + rawWidth));
  const x2 = clamp01(Math.max(rawX, rawX + rawWidth));
  const y1 = clamp01(Math.min(rawY, rawY + rawHeight));
  const y2 = clamp01(Math.max(rawY, rawY + rawHeight));
  const x = round6(x1);
  const y = round6(y1);
  const width = round6(x2 - x1);
  const height = round6(y2 - y1);
  if (width < 0.004 || height < 0.004) {
    throw new Error('框选区域太小，请重新拖动一个稍大的范围。');
  }
  return { x, y, width, height };
}

function normalizeQuestions(rawQuestions: unknown): WenyanQuestion[] {
  if (!Array.isArray(rawQuestions)) {
    throw new Error('题目配置必须是数组。');
  }
  const seen = new Set<string>();
  const core = getWenyanCore() as unknown as WenyanCoreModules;
  return rawQuestions.map((raw, index) => {
    if (!raw || typeof raw !== 'object') {
      throw new Error(`第 ${index + 1} 道题的配置无效。`);
    }
    const source = raw as Record<string, unknown>;
    const id = String(source.id ?? '').trim();
    if (!id) {
      throw new Error(`第 ${index + 1} 道题缺少题号。`);
    }
    if (seen.has(id)) {
      throw new Error(`题号「${id}」重复，请修改后再保存。`);
    }
    seen.add(id);

    const rawType = String(source.type ?? 'ai').trim() || 'ai';
    const type = rawType === 'essay' ? 'ai' : rawType;
    if (!VALID_QUESTION_TYPES.has(type)) {
      throw new Error(`题目「${id}」的题型无效。`);
    }
    const points = Number(source.points);
    if (!Number.isFinite(points) || points < 0) {
      throw new Error(`题目「${id}」的分值必须是大于等于 0 的数字。`);
    }
    const rubricText =
      source.rubric && typeof source.rubric === 'object'
        ? core.rubric.normalizeRubric(source.rubric).text
        : core.rubric.normalizeRubric(source.rubric).text;

    return {
      ...(source as WenyanQuestion),
      id,
      label: String(source.label ?? '').trim(),
      type,
      points,
      standard: String(source.standard ?? '').trim(),
      rubric: { text: String(rubricText ?? '').trim() },
    };
  });
}

function normalizeConfigInput(
  input: WenyanExamConfigInput,
): WenyanExamConfigInput {
  if (!input || typeof input !== 'object') {
    throw new Error('考试配置无效。');
  }
  const materials =
    input.materials && typeof input.materials === 'object' && !Array.isArray(input.materials)
      ? input.materials
      : {};
  const confidenceThreshold = Number(input.confidenceThreshold);
  const rounding = Number(input.rounding);
  return {
    subject: String(input.subject ?? '').trim(),
    stage: String(input.stage ?? '').trim(),
    notes: String(input.notes ?? '').trim(),
    referenceText: String(input.referenceText ?? '').trim(),
    materials: materials as Record<string, unknown>,
    questions: normalizeQuestions(input.questions),
    confidenceThreshold:
      Number.isFinite(confidenceThreshold) && confidenceThreshold >= 0 && confidenceThreshold <= 1
        ? confidenceThreshold
        : 0.75,
    rounding: Number.isFinite(rounding) && rounding > 0 ? rounding : 0.5,
    ignoreRedInk: Boolean(input.ignoreRedInk),
    recognitionEngine: input.recognitionEngine === 'local' ? 'local' : 'cloud',
    passMode: input.passMode === 'single' ? 'single' : 'two-pass',
  };
}

function questionTitle(question: WenyanQuestion | undefined, qid: string): string {
  const label = question?.label?.trim();
  return label || `第 ${qid} 题`;
}

function verdictFor(
  score: number,
  max: number,
): ScoreBreakdownItem['verdict'] {
  if (!Number.isFinite(max) || max <= 0) {
    return 'unclear';
  }
  if (score >= max - 0.005) {
    return 'earned';
  }
  if (score <= 0.005) {
    return 'missed';
  }
  return 'partial';
}

function mapSheetResult(
  sheetResult: WenyanSheetResult,
  config: WenyanExamConfig,
  questionRegions: WenyanRegion[],
): { modelResult: ModelResult; finalResult: FinalResult } {
  const questions = new Map(config.questions.map((question) => [String(question.id), question]));
  const results = Array.isArray(sheetResult.results) ? sheetResult.results : [];
  const questionScores: QuestionScore[] = results.map((rawResult: WenyanQuestionResult) => {
    const qid = String(rawResult.qid ?? '');
    const question = questions.get(qid);
    const breakdown = Array.isArray(rawResult.breakdown)
      ? rawResult.breakdown
      : [];
    const scoreBreakdown: ScoreBreakdownItem[] = breakdown.map((item, index) => ({
      criterionId: `${qid}-${index + 1}`,
      criterion: String(item.name || item.note || `评分点 ${index + 1}`),
      maxScore: Number(item.max) || 0,
      score: Number(item.score) || 0,
      verdict: verdictFor(Number(item.score) || 0, Number(item.max) || 0),
      evidence: String(item.evidence || item.note || ''),
    }));
    const issues = [
      ...(Array.isArray(rawResult.scoreIssues) ? rawResult.scoreIssues : []),
      ...(Array.isArray(rawResult.infoNotes) ? rawResult.infoNotes : []),
    ]
      .map((item) => String(item))
      .filter(Boolean);
    const uniqueIssues = Array.from(new Set(issues));
    if (rawResult.needsAttention && uniqueIssues.length === 0) {
      uniqueIssues.push('需人工留意核对');
    }
    return {
      questionId: qid,
      questionTitle: questionTitle(question, qid),
      maxScore: Number(rawResult.maxScore) || 0,
      score: Number(rawResult.score) || 0,
      reasoning:
        String(rawResult.reason ?? '').trim() ||
        (rawResult.zeroReason ? String(rawResult.zeroReason) : '') ||
        String(rawResult.studentAnswer ?? '').trim(),
      issues: uniqueIssues,
      scoreBreakdown,
      studentAnswer: String(rawResult.studentAnswer ?? '').trim(),
      status: String(rawResult.status ?? ''),
      edited: false,
    };
  });

  const sumScores = questionScores.reduce((total, item) => total + item.score, 0);
  const totalScore =
    Number.isFinite(Number(sheetResult.total)) && sheetResult.total !== undefined
      ? Number(sheetResult.total)
      : sumScores;

  const questionRegionList: QuestionRegion[] = questionRegions
    .filter((region) => region.kind === 'question' && questions.has(region.qid))
    .map((region) => ({
      questionId: region.qid,
      pageIndex: region.pageIndex,
      x: region.x,
      y: region.y,
      width: region.width,
      height: region.height,
    }));

  const modelResult: ModelResult = {
    studentInfo: {
      className: String(sheetResult.className || sheetResult.grade || '').trim(),
      studentId: String(sheetResult.studentId || '').trim(),
      name: String(sheetResult.studentName || '').trim(),
    },
    questionScores,
    totalScore,
    overallComment: '',
    overallAdvice: {
      summary: '',
      strengths: [],
      priorityKnowledgePoints: [],
      attentionPoints: [],
      encouragement: '',
    },
    questionRegions: questionRegionList,
  };
  const finalResult: FinalResult = { ...modelResult, manualTotalScore: null };
  return { modelResult, finalResult };
}

function emptyOverallAdvice(): ModelResult['overallAdvice'] {
  return {
    summary: '',
    strengths: [],
    priorityKnowledgePoints: [],
    attentionPoints: [],
    encouragement: '',
  };
}

function omrDefaultInput(): WenyanOmrConfigInput {
  return {
    enabled: false,
    questionCount: OMR_DEFAULT_QUESTION_COUNT,
    optionCount: OMR_DEFAULT_OPTION_COUNT,
    scores: Array.from({ length: OMR_DEFAULT_QUESTION_COUNT }, () => 2),
    answerKey: '',
    modes: Array.from(
      { length: OMR_DEFAULT_QUESTION_COUNT },
      () => 'single' as WenyanOmrRuleMode,
    ),
    multiMaxSelect: 3,
    wrongPoint: 0,
    defaultScore: 2,
    defaultMode: 'single',
    layout: { ...OMR_DEFAULT_LAYOUT },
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

function normalizeOmrRuleOverrides(
  value: unknown,
  questionCount: number,
): WenyanOmrRuleOverride[] {
  const list = Array.isArray(value) ? value : [];
  return Array.from({ length: questionCount }, (_, index) => {
    const raw = list[index];
    const out: WenyanOmrRuleOverride = {};
    if (!raw || typeof raw !== 'object') {
      return out;
    }
    const item = raw as Record<string, unknown>;
    const maxSelect = Number(item.maxSelect);
    if (Number.isFinite(maxSelect)) {
      out.maxSelect = Math.min(7, Math.max(2, Math.round(maxSelect)));
    }
    const correctPoint = Number(item.correctPoint);
    if (Number.isFinite(correctPoint) && correctPoint >= 0) {
      out.correctPoint = Math.round(correctPoint * 100) / 100;
    }
    const wrongPoint = Number(item.wrongPoint);
    if (Number.isFinite(wrongPoint)) {
      out.wrongPoint = wrongPoint;
    }
    return out;
  });
}

function buildOmrRules(
  scores: number[],
  modes: WenyanOmrRuleMode[],
  answerKey: string,
  multiMaxSelect: number,
  wrongPoint: number,
  overrides: WenyanOmrRuleOverride[] = [],
): WenyanOmrRule[] {
  const core = getWenyanCore() as unknown as WenyanCoreModules;
  const parsed = core.omr.parseAnswerKey(String(answerKey || ''), scores.length);
  const maxSelect = Math.min(7, Math.max(2, Math.round(Number(multiMaxSelect)) || 3));
  const wrong = Number.isFinite(Number(wrongPoint)) ? Number(wrongPoint) : 0;
  return scores.map((points, index) => {
    const mode: WenyanOmrRuleMode =
      modes[index] === 'partial' ||
      modes[index] === 'exact' ||
      modes[index] === 'single'
        ? modes[index]
        : 'single';
    if (mode === 'single') {
      return { mode };
    }
    const override = overrides[index] ?? {};
    const letters = String(parsed.answers[index] || '').replace(/[^A-Z]/g, '');
    const defaultCorrectPoint =
      letters.length > 0
        ? Math.round((points / letters.length) * 100) / 100
        : 0;
    const overrideMax = Number(override.maxSelect);
    const overrideCorrect = Number(override.correctPoint);
    const overrideWrong = Number(override.wrongPoint);
    return {
      mode,
      maxSelect: Number.isFinite(overrideMax)
        ? Math.min(7, Math.max(2, Math.round(overrideMax)))
        : maxSelect,
      correctPoint:
        Number.isFinite(overrideCorrect) && overrideCorrect >= 0
          ? Math.round(overrideCorrect * 100) / 100
          : defaultCorrectPoint,
      wrongPoint: Number.isFinite(overrideWrong) ? overrideWrong : wrong,
    };
  });
}

function normalizeLocatedBoxes(
  value: unknown,
  questionCount: number,
  optionCount: number,
): Array<Array<WenyanOmrBox | null>> | null {
  if (!Array.isArray(value)) {
    return null;
  }
  let valid = 0;
  const rows = Array.from({ length: questionCount }, (_, questionIndex) => {
    const rawRow = Array.isArray(value[questionIndex])
      ? (value[questionIndex] as unknown[])
      : [];
    return Array.from({ length: optionCount }, (_, optionIndex) => {
      const candidate = rawRow[optionIndex];
      if (!candidate || typeof candidate !== 'object') {
        return null;
      }
      const item = candidate as Record<string, unknown>;
      const x = Number(item.x);
      const y = Number(item.y);
      const w = Number(item.w);
      const h = Number(item.h);
      if (
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        !Number.isFinite(w) ||
        !Number.isFinite(h) ||
        w <= 0 ||
        h <= 0
      ) {
        return null;
      }
      valid += 1;
      return { x: clamp01(x), y: clamp01(y), w: clamp01(w), h: clamp01(h) };
    });
  });
  return valid > 0 ? rows : null;
}

/**
 * 统计口径归一化（项目级）：0–1 得分率保留 3 位小数；缺省 / 非法 / 及格线
 * 不低于优秀线时回退默认口径（60% / 85%），避免脏项目数据算出异常及格率。
 */
function normalizeAnalyticsThresholds(
  value?: Partial<WenyanAnalyticsThresholds> | null,
): WenyanAnalyticsThresholds {
  const ratio = (input: unknown, fallback: number): number => {
    const num = Number(input);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(1, Math.max(0, Math.round(num * 1000) / 1000));
  };
  const passLine = ratio(value?.passLine, 0.6);
  const excellentLine = ratio(value?.excellentLine, 0.85);
  if (!(passLine < excellentLine)) {
    return { passLine: 0.6, excellentLine: 0.85 };
  }
  return { passLine, excellentLine };
}

function roundAnalytics(value: number, digits = 3): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function omrFallbackBlockRanges(
  questionCount: number,
  blockCount: number,
  layout: WenyanOmrLayout,
): Array<{ start: number; count: number }> {
  const core = getWenyanCore() as unknown as WenyanCoreModules;
  try {
    if (typeof core.omr.blockQuestionRanges === 'function') {
      return core.omr.blockQuestionRanges(
        questionCount,
        blockCount,
        layout.columns,
        layout.rowsPerColumn,
      );
    }
  } catch {
    // Fall through to the simple split below.
  }
  const blocks = Math.max(1, Math.min(questionCount, blockCount));
  const out: Array<{ start: number; count: number }> = [];
  let used = 0;
  for (let index = 0; index < blocks; index += 1) {
    const count = Math.floor(questionCount / blocks) + (index < questionCount % blocks ? 1 : 0);
    if (count <= 0) break;
    out.push({ start: used + 1, count });
    used += count;
  }
  return out;
}

/**
 * Normalize raw blocks and fill explicit per-block layout fields. Legacy
 * single-region configs are represented as one block with the legacy grid.
 */
function normalizeOmrBlocks(
  rawBlocks: unknown[],
  questionCount: number,
  optionCount: number,
  layout: WenyanOmrLayout,
): WenyanOmrBlock[] {
  if (!rawBlocks.length) {
    return [];
  }
  const fallback = omrFallbackBlockRanges(
    questionCount,
    rawBlocks.length,
    layout,
  );
  return rawBlocks.map((raw, index) => {
    if (!raw || typeof raw !== 'object') {
      throw new Error(`第 ${index + 1} 块机读区无效。`);
    }
    const item = raw as Record<string, unknown>;
    const pageIndex = Number(item.pageIndex);
    if (!Number.isInteger(pageIndex) || pageIndex < 0) {
      throw new Error(`第 ${index + 1} 块机读区页码无效。`);
    }
    const rect = normalizeRegionRect({
      x: Number(item.x),
      y: Number(item.y),
      width: Number(item.width),
      height: Number(item.height),
    });
    const rawQuestionCount = Math.round(Number(item.questionCount));
    const fallbackCount = fallback[index]?.count ?? 1;
    const count =
      Number.isFinite(rawQuestionCount) && rawQuestionCount >= 1
        ? Math.min(100, rawQuestionCount)
        : Math.max(1, Math.min(100, fallbackCount));
    // 异形分栏：每列题量（如 [5,5,5,1]），必须覆盖本块全部题目。
    let columnCounts: number[] | undefined;
    if (Array.isArray(item.columnCounts) && item.columnCounts.length) {
      const parsed = item.columnCounts
        .slice(0, 20)
        .map((value) => Math.round(Number(value)));
      if (
        parsed.length &&
        parsed.every((value) => Number.isInteger(value) && value >= 1) &&
        parsed.reduce((sum, value) => sum + value, 0) === count
      ) {
        columnCounts = parsed;
      }
    }
    const rawColumns = Math.round(Number(item.columns));
    const columns = columnCounts
      ? columnCounts.length
      : Number.isFinite(rawColumns) && rawColumns >= 1
        ? Math.min(20, rawColumns)
        : layout.columns;
    const rawOptionCount = Math.round(Number(item.optionCount));
    const blockOptionCount =
      Number.isFinite(rawOptionCount) && rawOptionCount >= 2
        ? Math.min(8, rawOptionCount)
        : optionCount;
    const blockMode =
      item.mode === 'hand' || item.mode === 'bubble' ? item.mode : undefined;
    // 手动网格逐块覆盖：题号宽度 / 上下留空 / 选项间距；非法或缺失则继承全局。
    const optionalRatio = (
      raw: unknown,
      min: number,
      max: number,
    ): number | undefined => {
      if (raw === undefined || raw === null || raw === '') return undefined;
      const num = Number(raw);
      if (!Number.isFinite(num)) return undefined;
      return Math.min(max, Math.max(min, Math.round(num * 1000) / 1000));
    };
    const labelRatio = optionalRatio(item.labelRatio, 0, 0.6);
    const topSkip = optionalRatio(item.topSkip, 0, 0.4);
    const bottomSkip = optionalRatio(item.bottomSkip, 0, 0.4);
    const gapRatio = optionalRatio(item.gapRatio, 0, 0.25);
    const id =
      String(item.id ?? '').trim().slice(0, 64) || `R${index + 1}`;
    let questionNumbers: string[] | undefined;
    if (Array.isArray(item.questionNumbers) && item.questionNumbers.length) {
      const cleaned = item.questionNumbers
        .slice(0, 100)
        .map((v) => String(v ?? '').trim())
        .filter(Boolean);
      if (cleaned.length === count) {
        questionNumbers = cleaned;
      }
    }
    return {
      id,
      pageIndex,
      ...rect,
      questionCount: count,
      ...(questionNumbers ? { questionNumbers } : {}),
      columns,
      optionCount: blockOptionCount,
      ...(columnCounts ? { columnCounts } : {}),
      ...(blockMode ? { mode: blockMode } : {}),
      ...(labelRatio !== undefined ? { labelRatio } : {}),
      ...(topSkip !== undefined ? { topSkip } : {}),
      ...(bottomSkip !== undefined ? { bottomSkip } : {}),
      ...(gapRatio !== undefined ? { gapRatio } : {}),
      locatedBoxes: normalizeLocatedBoxes(
        item.locatedBoxes,
        count,
        blockOptionCount,
      ),
    };
  });
}

interface OmrBlockRange {
  block: WenyanOmrBlock;
  blockIndex: number;
  start: number;
  count: number;
  columns: number;
  optionCount: number;
  pageIndex: number;
  columnCounts?: number[];
  mode: 'bubble' | 'hand';
  /** 本块生效的手动网格参数（已合并逐块覆盖与全局默认）。 */
  layout: WenyanOmrLayout;
}

function omrBlockMode(
  block: WenyanOmrBlock,
  fallback: 'bubble' | 'hand',
): 'bubble' | 'hand' {
  return block.mode === 'hand' || block.mode === 'bubble' ? block.mode : fallback;
}

/** 只要任一机读块是手写答案表，就需要视觉模型通道。 */
function omrUsesHandMode(omr: WenyanOmrConfig): boolean {
  if (omr.regions.length) {
    return omr.regions.some((block) => omrBlockMode(block, omr.mode) === 'hand');
  }
  return omr.mode === 'hand';
}

function buildOmrBlockRanges(
  blocks: WenyanOmrBlock[],
  fallbackMode: 'bubble' | 'hand' = 'bubble',
  globalLayout: Partial<WenyanOmrLayout> | null = null,
): OmrBlockRange[] {
  let used = 0;
  const baseLayout: WenyanOmrLayout = {
    ...OMR_DEFAULT_LAYOUT,
    ...(globalLayout ?? {}),
  };
  return blocks.map((block, blockIndex) => {
    const count = Math.max(
      1,
      Math.min(100, Math.round(Number(block.questionCount) || 1)),
    );
    const rawCounts = Array.isArray(block.columnCounts)
      ? block.columnCounts
          .slice(0, 20)
          .map((value) => Math.round(Number(value)))
      : [];
    const columnCounts =
      rawCounts.length &&
      rawCounts.every((value) => Number.isInteger(value) && value >= 1) &&
      rawCounts.reduce((sum, value) => sum + value, 0) === count
        ? rawCounts
        : undefined;
    const columns = columnCounts
      ? columnCounts.length
      : Math.max(1, Math.round(Number(block.columns) || baseLayout.columns || 1));
    const rowsPerColumn = columnCounts
      ? Math.max(...columnCounts)
      : Math.max(1, Math.ceil(count / columns));
    const rangeLayout: WenyanOmrLayout = {
      columns,
      rowsPerColumn,
      labelRatio: block.labelRatio ?? baseLayout.labelRatio,
      topSkip: block.topSkip ?? baseLayout.topSkip,
      bottomSkip: block.bottomSkip ?? baseLayout.bottomSkip,
      gapRatio: block.gapRatio ?? baseLayout.gapRatio ?? 0.03,
    };
    const range: OmrBlockRange = {
      block,
      blockIndex,
      start: used + 1,
      count,
      columns,
      optionCount: Math.min(
        8,
        Math.max(2, Math.round(Number(block.optionCount) || 4)),
      ),
      pageIndex: Math.max(0, Math.round(Number(block.pageIndex) || 0)),
      ...(columnCounts ? { columnCounts } : {}),
      mode: omrBlockMode(block, fallbackMode),
      layout: rangeLayout,
    };
    used += count;
    return range;
  });
}

function omrBlocksFromLegacy(
  region: WenyanOmrRegion | null,
  locatedBoxes: Array<Array<WenyanOmrBox | null>> | null,
  questionCount: number,
  optionCount: number,
  layout: WenyanOmrLayout,
): WenyanOmrBlock[] {
  if (!region) {
    return [];
  }
  return normalizeOmrBlocks(
    [
      {
        ...region,
        questionCount,
        columns: layout.columns,
        optionCount,
        locatedBoxes,
      },
    ],
    questionCount,
    optionCount,
    layout,
  );
}

function omrConfigMirrors(blocks: WenyanOmrBlock[]): {
  region: WenyanOmrRegion | null;
  locatedBoxes: Array<Array<WenyanOmrBox | null>> | null;
} {
  const first = blocks[0];
  return {
    region: first
      ? {
          pageIndex: first.pageIndex,
          x: first.x,
          y: first.y,
          width: first.width,
          height: first.height,
        }
      : null,
    locatedBoxes: first?.locatedBoxes ?? null,
  };
}

function normalizeOmrConfigInput(input: WenyanOmrConfigInput): {
  input: WenyanOmrConfigInput;
  rules: WenyanOmrRule[];
} {
  if (!input || typeof input !== 'object') {
    throw new Error('机读配置无效。');
  }
  const core = getWenyanCore() as unknown as WenyanCoreModules;
  const questionCount = Math.min(
    100,
    Math.max(1, Math.round(Number(input.questionCount) || OMR_DEFAULT_QUESTION_COUNT)),
  );
  const optionCount = Math.min(
    8,
    Math.max(2, Math.round(Number(input.optionCount) || OMR_DEFAULT_OPTION_COUNT)),
  );
  const scores = Array.from({ length: questionCount }, (_, index) => {
    const value = Number(input.scores?.[index]);
    return Number.isFinite(value) && value >= 0 ? value : 2;
  });
  const modes = Array.from({ length: questionCount }, (_, index) => {
    const mode = input.modes?.[index];
    return mode === 'partial' || mode === 'exact' ? mode : 'single';
  });
  const rawLayout = core.omr.normalizeLayout(input.layout, questionCount);
  // 手动网格「默认值」已下线：未单独覆盖的块（以及旧项目里残留的 layout 位置参数）
  // 一律回退内置 0.17 / 0 / 0 / 0.03；列数保留用于旧单块兼容，位置参数不再读旧值。
  const layout: WenyanOmrLayout = {
    columns: rawLayout.columns,
    rowsPerColumn: rawLayout.rowsPerColumn,
    labelRatio: 0.17,
    topSkip: 0,
    bottomSkip: 0,
    gapRatio: 0.03,
  };
  let rawBlocks: unknown[] = Array.isArray(input.regions)
    ? input.regions
    : [];
  if (!rawBlocks.length && input.region) {
    rawBlocks = [
      { ...input.region, locatedBoxes: input.locatedBoxes ?? null },
    ];
  }
  const blocks = normalizeOmrBlocks(
    rawBlocks,
    questionCount,
    optionCount,
    layout,
  );
  const { region, locatedBoxes } = omrConfigMirrors(blocks);
  const answerKey = String(input.answerKey ?? '').slice(0, 4000);
  const multiMaxSelect = Math.min(
    7,
    Math.max(2, Math.round(Number(input.multiMaxSelect)) || 3),
  );
  const wrongPoint = Number.isFinite(Number(input.wrongPoint))
    ? Number(input.wrongPoint)
    : 0;
  const rawDefaultScore = Number(input.defaultScore);
  const defaultScore =
    Number.isFinite(rawDefaultScore) && rawDefaultScore >= 0
      ? Math.round(rawDefaultScore * 100) / 100
      : 2;
  const defaultMode: WenyanOmrRuleMode =
    input.defaultMode === 'partial' || input.defaultMode === 'exact'
      ? input.defaultMode
      : 'single';
  // 扫描 / 对齐已下线：即使旧配置里 alignEnabled 为 true，也不再执行对齐。
  const alignEnabled = false;
  const alignMinCorrelation = Math.min(
    0.99,
    Math.max(0.5, Number(input.alignMinCorrelation) || 0.85),
  );
  const alignMaxSide = Math.min(
    4000,
    Math.max(600, Math.round(Number(input.alignMaxSide) || 1600)),
  );
  const alignMotion = input.alignMotion === 'homography' ? 'homography' : 'affine';
  const ruleOverrides = normalizeOmrRuleOverrides(
    input.ruleOverrides,
    questionCount,
  );
  const rules = buildOmrRules(
    scores,
    modes,
    answerKey,
    multiMaxSelect,
    wrongPoint,
    ruleOverrides,
  );
  return {
    input: {
      enabled: Boolean(input.enabled),
      questionCount,
      optionCount,
      scores,
      answerKey,
      modes,
      ruleOverrides,
      multiMaxSelect,
      wrongPoint,
      defaultScore,
      defaultMode,
      layout,
      region,
      locatedBoxes,
      regions: blocks,
      mode: input.mode === 'hand' ? 'hand' : 'bubble',
      alignEnabled,
      alignMinCorrelation,
      alignMaxSide,
      alignMotion,
    },
    rules,
  };
}

function omrConfigFromRow(
  projectId: string,
  row: WenyanOmrConfigRow | null,
): WenyanOmrConfig {
  const defaults = omrDefaultInput();
  if (!row) {
    return {
      ...defaults,
      regions: [],
      ruleOverrides: [],
      projectId,
      rules: buildOmrRules(
        defaults.scores,
        defaults.modes,
        defaults.answerKey,
        defaults.multiMaxSelect,
        defaults.wrongPoint,
        [],
      ),
      updatedAt: null,
    };
  }
  const scores = parseJson<number[]>(row.scoresJson, defaults.scores);
  const safeScores = Array.from({ length: row.questionCount }, (_, index) => {
    const value = Number(scores[index]);
    return Number.isFinite(value) && value >= 0 ? value : 2;
  });
  const storedModes = parseJson<WenyanOmrRuleMode[]>(row.modesJson, []);
  const modes = Array.from(
    { length: row.questionCount },
    (_, index) =>
      (storedModes[index] === 'partial' || storedModes[index] === 'exact'
        ? storedModes[index]
        : 'single') as WenyanOmrRuleMode,
  );
  const rawLayout = parseJson<Partial<WenyanOmrLayout>>(row.layoutJson, {});
  const core = getWenyanCore() as unknown as WenyanCoreModules;
  const normalizedLayout = core.omr.normalizeLayout(rawLayout, row.questionCount);
  // 手动网格默认值已下线：旧库 layout 的位置参数忽略，回退内置默认；逐块覆盖仍优先生效。
  const layout: WenyanOmrLayout = {
    columns: normalizedLayout.columns,
    rowsPerColumn: normalizedLayout.rowsPerColumn,
    labelRatio: 0.17,
    topSkip: 0,
    bottomSkip: 0,
    gapRatio: 0.03,
  };
  const region = parseJson<WenyanOmrRegion | null>(row.regionJson, null);
  const safeRegion =
    region &&
    Number.isInteger(Number(region.pageIndex)) &&
    Number(region.pageIndex) >= 0
      ? {
          pageIndex: Number(region.pageIndex),
          x: clamp01(Number(region.x)),
          y: clamp01(Number(region.y)),
          width: clamp01(Number(region.width)),
          height: clamp01(Number(region.height)),
        }
      : null;
  const legacyLocatedBoxes = normalizeLocatedBoxes(
    parseJson<unknown>(row.locatedBoxesJson, null),
    row.questionCount,
    row.optionCount,
  );
  let blocks: WenyanOmrBlock[] = [];
  const rawRegions = parseJson<unknown>(row.regionsJson, []);
  try {
    if (Array.isArray(rawRegions) && rawRegions.length) {
      blocks = normalizeOmrBlocks(
        rawRegions,
        row.questionCount,
        row.optionCount,
        layout,
      );
    } else {
      blocks = omrBlocksFromLegacy(
        safeRegion,
        legacyLocatedBoxes,
        row.questionCount,
        row.optionCount,
        layout,
      );
    }
  } catch {
    blocks = omrBlocksFromLegacy(
      safeRegion,
      legacyLocatedBoxes,
      row.questionCount,
      row.optionCount,
      layout,
    );
  }
  const { region: mirrorRegion, locatedBoxes: mirrorLocatedBoxes } =
    omrConfigMirrors(blocks);
  const ruleOverrides = normalizeOmrRuleOverrides(
    parseJson<unknown>(row.ruleOverridesJson, []),
    row.questionCount,
  );
  return {
    projectId,
    enabled: row.enabled,
    questionCount: row.questionCount,
    optionCount: row.optionCount,
    scores: safeScores,
    answerKey: row.answerKey,
    modes,
    ruleOverrides,
    multiMaxSelect: row.multiMaxSelect,
    wrongPoint: row.wrongPoint,
    defaultScore:
      Number.isFinite(Number(row.defaultScore)) && Number(row.defaultScore) >= 0
        ? Number(row.defaultScore)
        : 2,
    defaultMode:
      row.defaultMode === 'partial' || row.defaultMode === 'exact'
        ? row.defaultMode
        : 'single',
    layout,
    region: mirrorRegion,
    locatedBoxes: mirrorLocatedBoxes,
    regions: blocks,
    mode: row.mode === 'hand' ? 'hand' : 'bubble',
    // 扫描 / 对齐已下线：旧库里的 alignEnabled 不再生效。
    alignEnabled: false,
    alignMinCorrelation: Number.isFinite(Number(row.alignMinCorrelation))
      ? Number(row.alignMinCorrelation)
      : 0.85,
    alignMaxSide: Number.isFinite(Number(row.alignMaxSide))
      ? Number(row.alignMaxSide)
      : 1600,
    alignMotion: row.alignMotion === 'homography' ? 'homography' : 'affine',
    rules: buildOmrRules(
      safeScores,
      modes,
      row.answerKey,
      row.multiMaxSelect,
      row.wrongPoint,
      ruleOverrides,
    ),
    updatedAt: row.updatedAt,
  };
}

function mapOmrResult(engineResult: WenyanSheetResult): ModelResult {
  const results = Array.isArray(engineResult.results) ? engineResult.results : [];
  const questionScores: QuestionScore[] = results.map((rawResult) => {
    const qid = String(rawResult.qid ?? '');
    const issues = [
      ...(Array.isArray(rawResult.scoreIssues) ? rawResult.scoreIssues : []),
      ...(Array.isArray(rawResult.infoNotes) ? rawResult.infoNotes : []),
    ]
      .map((item) => String(item))
      .filter(Boolean);
    if (rawResult.needsAttention && issues.length === 0) {
      issues.push('需人工留意核对');
    }
    return {
      questionId: qid,
      questionTitle: `机读第 ${qid} 题`,
      maxScore: Number(rawResult.maxScore ?? rawResult.points) || 0,
      score: Number(rawResult.score) || 0,
      reasoning:
        String(rawResult.reason ?? '').trim() ||
        (rawResult.zeroReason ? String(rawResult.zeroReason) : ''),
      issues: Array.from(new Set(issues)),
      scoreBreakdown: [],
      studentAnswer: String(rawResult.studentAnswer ?? '').trim(),
      status: String(rawResult.status ?? ''),
      edited: Boolean(rawResult.edited),
      ...(rawResult.teacherNote
        ? { teacherNote: String(rawResult.teacherNote) }
        : {}),
    };
  });
  const totalScore = Math.round(
    questionScores.reduce((sum, item) => sum + item.score, 0) * 100,
  ) / 100;
  return {
    studentInfo: {
      className: String(engineResult.className || engineResult.grade || '').trim(),
      studentId: String(engineResult.studentId || '').trim(),
      name: String(engineResult.studentName || '').trim(),
    },
    questionScores,
    totalScore,
    overallComment: '',
    overallAdvice: emptyOverallAdvice(),
  };
}

function mergeModelResults(
  objective: ModelResult | null,
  subjective: ModelResult | null,
): { modelResult: ModelResult; finalResult: FinalResult } {
  if (!objective && !subjective) {
    throw new Error('没有可用的评分结果。');
  }
  if (!objective) {
    return {
      modelResult: subjective!,
      finalResult: { ...subjective!, manualTotalScore: null },
    };
  }
  if (!subjective) {
    return {
      modelResult: objective,
      finalResult: { ...objective, manualTotalScore: null },
    };
  }
  const subjectiveHasIdentity = Object.values(subjective.studentInfo).some(
    (value) => String(value || '').trim().length > 0,
  );
  const studentInfo = subjectiveHasIdentity
    ? { ...subjective.studentInfo }
    : { ...objective.studentInfo };
  const questionScores = [
    ...objective.questionScores,
    ...subjective.questionScores,
  ];
  const totalScore =
    Math.round(
      questionScores.reduce((sum, item) => sum + (Number(item.score) || 0), 0) *
        100,
    ) / 100;
  const modelResult: ModelResult = {
    studentInfo,
    questionScores,
    totalScore,
    overallComment: subjective.overallComment || '',
    overallAdvice: subjective.overallAdvice ?? emptyOverallAdvice(),
    questionRegions: subjective.questionRegions,
  };
  return {
    modelResult,
    finalResult: { ...modelResult, manualTotalScore: null },
  };
}

/**
 * Sharp raw RGBA -> minimal canvas-like adapter for the upstream OMR sampler.
 * The upstream `cellSample()` only calls `getImageData` on a 2d context.
 */
async function loadOmrPageCanvas(imageSource: string | Buffer): Promise<{
  width: number;
  height: number;
  getContext: (type: string) => {
    getImageData: (
      x: number,
      y: number,
      width: number,
      height: number,
    ) => { data: Uint8ClampedArray; width: number; height: number };
  } | null;
}> {
  const { data, info } = await sharp(imageSource, { limitInputPixels: false })
    .rotate()
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== 4) {
    throw new Error(`无法把页面转换为 RGBA 像素（channels=${info.channels}）。`);
  }
  const width = info.width;
  const height = info.height;
  const pixels = data;
  return {
    width,
    height,
    getContext(type: string) {
      if (type !== '2d') {
        return null;
      }
      return {
        getImageData(x: number, y: number, w: number, h: number) {
          const sx = Math.max(0, Math.floor(x));
          const sy = Math.max(0, Math.floor(y));
          const sw = Math.max(1, Math.floor(w));
          const sh = Math.max(1, Math.floor(h));
          // Return exactly the requested dimensions; upstream indexes the
          // buffer with its requested sw/sh. Out-of-bounds pixels are white.
          const out = new Uint8ClampedArray(sw * sh * 4);
          out.fill(255);
          const copyW = Math.max(0, Math.min(sw, width - sx));
          for (let row = 0; row < sh; row += 1) {
            const sourceY = sy + row;
            if (sourceY < 0 || sourceY >= height || copyW <= 0) {
              continue;
            }
            const srcStart = (sourceY * width + sx) * 4;
            out.set(
              pixels.subarray(srcStart, srcStart + copyW * 4),
              row * sw * 4,
            );
          }
          return { data: out, width: sw, height: sh };
        },
      };
    },
  };
}

async function pageImageToJpegDataUrl(
  imagePath: string,
  maxSide = 1600,
): Promise<string> {
  const buffer = await sharp(imagePath, { limitInputPixels: false })
    .rotate()
    .resize({
      width: maxSide,
      height: maxSide,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .jpeg({ quality: 92 })
    .toBuffer();
  return `data:image/jpeg;base64,${buffer.toString('base64')}`;
}

function currentAlignStatus(): WenyanAlignStatus {
  const core = getWenyanCore() as unknown as WenyanCoreModules;
  const status = core.align.getAlignStatus();
  return {
    available: Boolean(status.available),
    templateReady: Boolean(status.templateReady),
    reason: String(status.reason || ''),
    engine: String(status.engine || ''),
  };
}

function rosterTrim(value: unknown): string {
  return String(value ?? '').trim();
}

/**
 * Round 7: paper/student context for model usage + monitor, attached to
 * `channel.__neuromarkMeta` for upstream helpers that call `callChat` without
 * their own meta (qid detection, OMR locate, handwrite tables, identity OCR).
 * `LlmClient` transport maps it into paperId/paperLabel/questionId/questionLabel.
 */
function buildPaperUsageContext(
  paper: { id?: string; paperCode?: string; name?: string } | null | undefined,
  studentName?: unknown,
): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  const paperId = rosterTrim(paper?.id);
  const paperLabel = rosterTrim(paper?.paperCode || paper?.name) || paperId;
  const name = rosterTrim(studentName);
  if (paperId) meta.paperId = paperId;
  if (paperLabel) meta.paperLabel = paperLabel;
  if (name) meta.studentName = name;
  return meta;
}

/** 机读/手写块题号区间（如 `1-5` / `第1–5题`；单题 `3` / `第3题`）。 */
function buildOmrUsageContext(
  paper: { id?: string; paperCode?: string; name?: string } | null | undefined,
  start: unknown,
  count: unknown,
  studentName?: unknown,
): Record<string, unknown> {
  const meta = buildPaperUsageContext(paper, studentName);
  const first = Math.round(Number(start));
  const total = Math.round(Number(count));
  if (!Number.isFinite(first) || !Number.isFinite(total) || total <= 0) {
    return meta;
  }
  const last = first + total - 1;
  meta.questionId = last > first ? `${first}-${last}` : String(first);
  meta.questionLabel = last > first ? `第${first}–${last}题` : `第${first}题`;
  return meta;
}

function rosterStudentsFromRow(row: WenyanRosterRow | null): WenyanRosterStudent[] {
  if (!row) {
    return [];
  }
  const parsed = parseJson<Array<Record<string, unknown>>>(row.studentsJson, []);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed
    .map((item) => ({
      studentId: rosterTrim(item?.studentId),
      studentName: rosterTrim(item?.studentName),
      className: rosterTrim(item?.className),
    }))
    .filter((item) => item.studentId && item.studentName);
}

function rosterSummary(row: WenyanRosterRow): WenyanRosterSummary {
  return {
    id: row.id,
    name: row.name,
    fileName: row.fileName,
    count: row.count,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function rosterNameFromFile(fileName: string, existingCount: number): string {
  const base = String(fileName || '')
    .replace(/\.(csv|xlsx)$/i, '')
    .trim()
    .slice(0, 40);
  return base || `名册 ${existingCount + 1}`;
}

function csvEscape(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

async function parseRosterFile(
  fileName: string,
  buffer: Buffer,
): Promise<WenyanRosterStudent[]> {
  if (buffer.length > MAX_ROSTER_FILE_BYTES) {
    throw new Error('名册超过 10 MB，请仅保留学生信息列。');
  }
  const core = getWenyanCore() as unknown as WenyanCoreModules;
  const lower = String(fileName || '').toLowerCase();
  const isZip = buffer.length >= 2 && buffer[0] === 0x50 && buffer[1] === 0x4b;
  if (lower.endsWith('.xlsx') || isZip) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
    const sheet = workbook.worksheets[0];
    if (!sheet) {
      throw new Error('工作簿里没有可读取的工作表。');
    }
    const rows: string[][] = [];
    sheet.eachRow({ includeEmpty: false }, (row) => {
      const values: string[] = [];
      row.eachCell({ includeEmpty: true }, (cell, columnNumber) => {
        values[Math.max(0, columnNumber - 1)] = rosterTrim(cell.text);
      });
      if (values.some((value) => value.length > 0)) {
        rows.push(Array.from({ length: values.length }, (_, index) => values[index] ?? ''));
      }
    });
    const csv = rows.map((row) => row.map(csvEscape).join(',')).join('\n');
    return core.roster.parseCsv(csv);
  }
  if (
    lower.endsWith('.xls') ||
    (buffer.length >= 2 && buffer[0] === 0xd0 && buffer[1] === 0xcf)
  ) {
    throw new Error('不支持旧版 .xls，请另存为 .xlsx 或 CSV 后再导入。');
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    text = new TextDecoder('gb18030').decode(buffer);
  }
  return core.roster.parseCsv(text);
}

function buildRosterPreview(
  roster: WenyanRosterStudent[],
  papers: PaperRecord[],
  links: Map<string, WenyanRosterLinkRow>,
  resultByPaper: Map<string, ResultRecord>,
  autoAdopt: boolean,
  identityReads: Map<string, WenyanIdentityReadRow> = new Map(),
): WenyanRosterPreview {
  const core = getWenyanCore() as unknown as WenyanCoreModules;
  const byId = new Map(roster.map((student) => [student.studentId, student]));
  const cards = papers.map((paper) => {
    const link = links.get(paper.id);
    const result = resultByPaper.get(paper.id);
    const read = identityReads.get(paper.id);
    const info = link
      ? {
          studentId: link.studentId,
          name: link.studentName,
          className: link.className,
        }
      : result?.finalResult?.studentInfo ??
        result?.modelResult?.studentInfo ??
        (read
          ? {
              studentId: read.studentId,
              name: read.studentName,
              className: read.className,
            }
          : null);
    return {
      paperId: paper.id,
      paperCode: paper.paperCode,
      linked: Boolean(link),
      linkId: link?.studentId ?? '',
      current: {
        studentId: rosterTrim(info?.studentId),
        studentName: rosterTrim(info?.name),
        className: rosterTrim(info?.className),
      },
    };
  });
  const counts = new Map<string, number>();
  for (const card of cards) {
    if (card.current.studentId) {
      counts.set(
        card.current.studentId,
        (counts.get(card.current.studentId) ?? 0) + 1,
      );
    }
  }
  let suspect = 0;
  let ambiguous = 0;
  const claimed = new Set<string>();
  const claim = (id: string): boolean => {
    if (!id || claimed.has(id)) {
      return false;
    }
    claimed.add(id);
    return true;
  };
  const rows: WenyanRosterPreviewRow[] = cards.map((card) => {
    const c = card.current;
    const linked = card.linked;
    let status = '未匹配';
    let suggested = '';
    let suggest: WenyanRosterPreviewRow['suggest'] = null;
    let reasons: string[] = [];
    let candidates: WenyanRosterPreviewRow['candidates'] = undefined;

    // 已关联 / 重复学号：保留既有语义，不重新自动改绑。
    if (linked) {
      claim(card.linkId || c.studentId);
      return {
        paperId: card.paperId,
        paperCode: card.paperCode,
        current: c,
        status: '已关联',
        suggested: '',
        linked: true,
        suggest: null,
        reasons: [],
      };
    }
    if ((counts.get(c.studentId) ?? 0) > 1) {
      return {
        paperId: card.paperId,
        paperCode: card.paperCode,
        current: c,
        status: '答卷学号重复',
        suggested: '',
        linked: false,
        suggest: null,
        reasons: ['同一学号出现在多份答卷，需人工核对'],
      };
    }

    let match: WenyanRosterMatch | null = null;
    try {
      match = core.roster.matchCard(c, roster);
    } catch {
      match = null;
    }
    if (!match || (!match.studentId && !match.ambiguous)) {
      return {
        paperId: card.paperId,
        paperCode: card.paperCode,
        current: c,
        status: !c.studentId ? '缺少学号' : '未匹配',
        suggested: '',
        linked: false,
        suggest: null,
        reasons: match?.reasons ?? [],
      };
    }
    reasons = match.reasons ?? [];
    candidates = (match.candidates ?? []).map((candidate) => ({
      studentId: candidate.studentId,
      studentName: candidate.studentName,
      className: candidate.className,
      score: candidate.score,
      reasons: candidate.reasons,
    }));

    if (match.ambiguous) {
      ambiguous += 1;
      status = `需核对·候选 ${match.ambiguous} 人`;
      return {
        paperId: card.paperId,
        paperCode: card.paperCode,
        current: c,
        status,
        suggested: '',
        linked: false,
        suggest: null,
        reasons,
        candidates,
      };
    }

    const baseSuggest = {
      studentId: match.studentId,
      studentName: match.studentName || '',
      kind: match.kind || '',
      reasons,
      autoLink: Boolean(match.autoLink),
    };

    if (match.exactId) {
      if (match.autoLink) {
        // 学号精确命中且有班级/姓名支撑（含“学号+班级一致但姓名 OCR 不符”）：
        // 直接预填精确学号，不再要求先去人工确认；状态用 warning 提示 OCR 差异。
        if (claim(match.studentId)) {
          suggested = match.studentId;
          status = match.statusHint || '学号匹配';
        } else {
          status = '需核对·该学号已关联其他答卷';
        }
        // 干净学号匹配且姓名/班级一致时不额外显示 suggest；有 OCR 差异时把依据挂上。
        suggest = status === '学号匹配' ? null : baseSuggest;
        return {
          paperId: card.paperId,
          paperCode: card.paperCode,
          current: c,
          status,
          suggested,
          linked: false,
          suggest,
          reasons,
          candidates,
        };
      }
      // 学号精确但姓名远且班级无法印证：保留人工；展示候选学号+原因供核对。
      status = '姓名或班级不符';
      return {
        paperId: card.paperId,
        paperCode: card.paperCode,
        current: c,
        status,
        suggested: '',
        linked: false,
        suggest: baseSuggest,
        reasons,
        candidates,
      };
    }

    // 非精确学号：姓名/学号片段/班级多信号候选。
    // 第十四轮：autoAdopt 开启且高置信（autoLink）候选已预填时，状态显示
    // 「姓名匹配 / 姓名匹配·OCR 相近」并计入“已匹配”，不再伪装成“疑似”；
    // autoAdopt 关闭或弱相近（不 autoLink）时仍按「疑似」提示，保持人工可干预。
    const adopted = Boolean(
      autoAdopt && match.autoLink && claim(match.studentId),
    );
    if (!adopted) {
      suspect += 1;
    }
    if (adopted) {
      suggested = match.studentId;
      const why = (match.reasons || []).join('+');
      status =
        match.kind === '姓名'
          ? /姓名 OCR 相近/.test(why)
            ? '姓名匹配·OCR 相近'
            : '姓名匹配'
          : match.statusHint || '疑似·学号+班级命中';
    } else {
      status =
        match.statusHint ||
        (match.kind === '姓名' ? '疑似·姓名命中' : '疑似·学号形近');
    }
    return {
      paperId: card.paperId,
      paperCode: card.paperCode,
      current: c,
      status,
      suggested,
      linked: false,
      suggest: baseSuggest,
      reasons,
      candidates,
    };
  });
  return {
    rows,
    absent: roster.filter((student) => !counts.has(student.studentId)),
    suspect,
    ambiguous,
  };
}

interface WenyanRosterMatchCandidate {
  studentId: string;
  studentName: string;
  className: string;
  score: number;
  reasons: string;
}

/** 第十三轮：core.roster.matchCard 的返回结构。 */
interface WenyanRosterMatch {
  studentId: string;
  studentName: string;
  kind: string;
  confidence: 'auto' | 'suspect' | 'none';
  autoLink: boolean;
  statusHint: string;
  reasons: string[];
  ambiguous: number;
  candidates: WenyanRosterMatchCandidate[];
  exactId: boolean;
}

interface WenyanIdentityMatch {
  status: string;
  matchKind: string;
  matchedStudentId: string;
  matchedStudentName: string;
  autoLink: boolean;
  /** 第十三轮：匹配依据（学号一致/班级一致/姓名 OCR 相近/学号片段…），只用于展示与审计。 */
  reasons?: string[];
  /** 第十三轮：多候选时的候选列表（供人工核对）。 */
  candidates?: WenyanRosterMatchCandidate[];
}

/**
 * 身份区识别结果与当前名册做精确 + 模糊匹配。
 * 精确学号且姓名不冲突、或唯一的形近学号/姓名命中 → 自动关联；候选多人或冲突 → 仅提示。
 */
function matchIdentityToRoster(
  identity: { studentId?: string; studentName?: string; className?: string },
  roster: WenyanRosterStudent[],
): WenyanIdentityMatch {
  const studentId = rosterTrim(identity.studentId);
  const studentName = rosterTrim(identity.studentName);
  const className = rosterTrim(identity.className);
  const empty: WenyanIdentityMatch = {
    status: '未识别',
    matchKind: '',
    matchedStudentId: '',
    matchedStudentName: '',
    autoLink: false,
    reasons: [],
    candidates: [],
  };
  if (!studentId && !studentName) {
    return empty;
  }
  if (!roster.length) {
    return { ...empty, status: '未匹配' };
  }
  const core = getWenyanCore() as unknown as WenyanCoreModules;
  let match: WenyanRosterMatch;
  try {
    match = core.roster.matchCard({ studentId, studentName, className }, roster);
  } catch {
    return { ...empty, status: '未匹配' };
  }
  if (match.ambiguous) {
    return {
      ...empty,
      status: `需核对·候选 ${match.ambiguous} 人`,
      reasons: match.reasons || [],
      candidates: match.candidates || [],
    };
  }
  if (!match.studentId) {
    return { ...empty, status: '未匹配', reasons: match.reasons || [] };
  }
  // 学号精确但姓名远且班级无法印证：保留「姓名或班级不符」人工状态，不给自动关联。
  let status = match.statusHint || '未匹配';
  if (match.exactId && !match.autoLink) {
    status = '姓名或班级不符';
  }
  return {
    status,
    matchKind: match.kind || '',
    matchedStudentId: match.studentId,
    matchedStudentName: match.studentName || '',
    autoLink: Boolean(match.autoLink),
    reasons: match.reasons || [],
    candidates: match.candidates || [],
  };
}

async function cropRegionToDataUrl(
  imageSource: string | Buffer,
  region: { x: number; y: number; width: number; height: number },
): Promise<string> {
  const metadata = await sharp(imageSource, { limitInputPixels: false }).metadata();
  const swapAxes =
    (metadata.orientation ?? 1) >= 5 && (metadata.orientation ?? 1) <= 8;
  const imageWidth = swapAxes ? metadata.height : metadata.width;
  const imageHeight = swapAxes ? metadata.width : metadata.height;
  if (!imageWidth || !imageHeight) {
    throw new Error(
      `无法读取图片尺寸：${
        typeof imageSource === 'string' ? path.basename(imageSource) : '页面图片'
      }`,
    );
  }

  const left = Math.max(
    0,
    Math.min(imageWidth - 1, Math.floor(region.x * imageWidth)),
  );
  const top = Math.max(
    0,
    Math.min(imageHeight - 1, Math.floor(region.y * imageHeight)),
  );
  const cropWidth = Math.max(
    1,
    Math.min(imageWidth - left, Math.round(region.width * imageWidth)),
  );
  const cropHeight = Math.max(
    1,
    Math.min(imageHeight - top, Math.round(region.height * imageHeight)),
  );

  const buffer = await sharp(imageSource, { limitInputPixels: false })
    .rotate()
    .extract({ left, top, width: cropWidth, height: cropHeight })
    .resize({
      width: MAX_REGION_IMAGE_SIDE,
      height: MAX_REGION_IMAGE_SIDE,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .jpeg({ quality: 90 })
    .toBuffer();

  return `data:image/jpeg;base64,${buffer.toString('base64')}`;
}

/**
 * 阅流阅卷工作台的后端服务：配置、区域、细则生成、并发批阅、取消与结果落库。
 * 结果同时写入现有结果中心（便于复用统计/Excel 导出/人工改分），原始引擎结果另存。
 */
export class WenyanService {
  private readonly listeners = new Set<(job: WenyanGradingJob) => void>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly slotTimers = new Map<string, NodeJS.Timeout>();
  /** 串行化身份自动关联的“查重 + 写名册关联”，避免批量识别时两份答卷抢同一学生。 */
  private identityLock: Promise<void> = Promise.resolve();

  constructor(
    private readonly projects: ProjectService,
    private readonly registry: ModelRegistry,
    private readonly tracker: RuntimeTracker,
    private readonly llmClient?: LlmClient,
  ) {}

  onJobUpdated(handler: (job: WenyanGradingJob) => void): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  private emit(job: WenyanGradingJob): void {
    for (const listener of this.listeners) {
      try {
        listener(job);
      } catch {
        // IPC broadcast failures must never interrupt grading.
      }
    }
  }

  // -------------------------------------------------------------------------
  // Config
  // -------------------------------------------------------------------------

  private async ensureConfigRow(projectId: string): Promise<WenyanConfigRow> {
    const project = await this.projects.getProjectById(projectId);
    const db = getDatabase();
    const existing = db
      .select()
      .from(wenyanExamConfigsTable)
      .where(eq(wenyanExamConfigsTable.projectId, project.id))
      .get();
    if (existing) {
      return existing;
    }
    const now = new Date().toISOString();
    const defaults = defaultConfigInput();
    db.insert(wenyanExamConfigsTable)
      .values({
        projectId: project.id,
        subject: defaults.subject,
        stage: defaults.stage,
        notes: defaults.notes,
        referenceText: defaults.referenceText,
        materialsJson: JSON.stringify(defaults.materials),
        questionsJson: JSON.stringify(defaults.questions),
        confidenceThreshold: defaults.confidenceThreshold,
        rounding: defaults.rounding,
        ignoreRedInk: defaults.ignoreRedInk,
        recognitionEngine: defaults.recognitionEngine,
        passMode: defaults.passMode,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return db
      .select()
      .from(wenyanExamConfigsTable)
      .where(eq(wenyanExamConfigsTable.projectId, project.id))
      .get()!;
  }

  private configFromRow(row: WenyanConfigRow): WenyanExamConfig {
    return {
      projectId: row.projectId,
      subject: row.subject,
      stage: row.stage,
      notes: row.notes,
      referenceText: row.referenceText,
      materials: parseJson<Record<string, unknown>>(row.materialsJson, {}),
      questions: parseJson<WenyanQuestion[]>(row.questionsJson, []),
      confidenceThreshold: row.confidenceThreshold,
      rounding: row.rounding,
      ignoreRedInk: row.ignoreRedInk,
      recognitionEngine: row.recognitionEngine,
      passMode: row.passMode,
      updatedAt: row.updatedAt,
    };
  }

  private async persistConfig(
    projectId: string,
    input: WenyanExamConfigInput,
  ): Promise<WenyanConfigRow> {
    const db = getDatabase();
    const now = new Date().toISOString();
    const existing = db
      .select()
      .from(wenyanExamConfigsTable)
      .where(eq(wenyanExamConfigsTable.projectId, projectId))
      .get();
    if (existing) {
      db.update(wenyanExamConfigsTable)
        .set({
          subject: input.subject,
          stage: input.stage,
          notes: input.notes,
          referenceText: input.referenceText,
          materialsJson: JSON.stringify(input.materials),
          questionsJson: JSON.stringify(input.questions),
          confidenceThreshold: input.confidenceThreshold,
          rounding: input.rounding,
          ignoreRedInk: input.ignoreRedInk,
          recognitionEngine: input.recognitionEngine,
          passMode: input.passMode,
          updatedAt: now,
        })
        .where(eq(wenyanExamConfigsTable.projectId, projectId))
        .run();
    } else {
      db.insert(wenyanExamConfigsTable)
        .values({
          projectId,
          subject: input.subject,
          stage: input.stage,
          notes: input.notes,
          referenceText: input.referenceText,
          materialsJson: JSON.stringify(input.materials),
          questionsJson: JSON.stringify(input.questions),
          confidenceThreshold: input.confidenceThreshold,
          rounding: input.rounding,
          ignoreRedInk: input.ignoreRedInk,
          recognitionEngine: input.recognitionEngine,
          passMode: input.passMode,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }
    return db
      .select()
      .from(wenyanExamConfigsTable)
      .where(eq(wenyanExamConfigsTable.projectId, projectId))
      .get()!;
  }

  async saveConfig(
    projectId: string,
    rawInput: WenyanExamConfigInput,
  ): Promise<WenyanWorkbenchState> {
    await this.ensureConfigRow(projectId);
    const input = normalizeConfigInput(rawInput);
    await this.persistConfig(projectId, input);
    return this.getState(projectId);
  }

  // -------------------------------------------------------------------------
  // OMR (机读卡)
  // -------------------------------------------------------------------------

  private getOmrConfig(projectId: string): WenyanOmrConfig {
    const row =
      getDatabase()
        .select()
        .from(wenyanOmrConfigsTable)
        .where(eq(wenyanOmrConfigsTable.projectId, projectId))
        .get() ?? null;
    return omrConfigFromRow(projectId, row);
  }

  async saveOmrConfig(
    projectId: string,
    rawInput: WenyanOmrConfigInput,
  ): Promise<WenyanWorkbenchState> {
    await this.projects.getProjectById(projectId);
    const { input, rules } = normalizeOmrConfigInput(rawInput);
    const db = getDatabase();
    const now = new Date().toISOString();
    const existing = db
      .select()
      .from(wenyanOmrConfigsTable)
      .where(eq(wenyanOmrConfigsTable.projectId, projectId))
      .get();
    const values = {
      enabled: input.enabled,
      questionCount: input.questionCount,
      optionCount: input.optionCount,
      scoresJson: JSON.stringify(input.scores),
      answerKey: input.answerKey,
      modesJson: JSON.stringify(input.modes),
      ruleOverridesJson: JSON.stringify(input.ruleOverrides ?? []),
      multiMaxSelect: input.multiMaxSelect,
      wrongPoint: input.wrongPoint,
      defaultScore: input.defaultScore ?? 2,
      defaultMode: input.defaultMode ?? 'single',
      layoutJson: JSON.stringify(input.layout),
      regionJson: JSON.stringify(input.region),
      regionsJson: JSON.stringify(input.regions ?? []),
      locatedBoxesJson: JSON.stringify(input.locatedBoxes),
      mode: input.mode,
      alignEnabled: input.alignEnabled,
      alignMinCorrelation: input.alignMinCorrelation,
      alignMaxSide: input.alignMaxSide,
      alignMotion: input.alignMotion,
      updatedAt: now,
    };
    if (existing) {
      db.update(wenyanOmrConfigsTable)
        .set(values)
        .where(eq(wenyanOmrConfigsTable.projectId, projectId))
        .run();
    } else {
      db.insert(wenyanOmrConfigsTable)
        .values({ projectId, createdAt: now, ...values })
        .run();
    }
    // Computed rules are deterministic from the stored inputs; keep this call
    // so a malformed key is validated symmetrically on save.
    void rules;
    return this.getState(projectId);
  }

  async saveAlignTemplate(
    projectId: string,
    input: { paperId: string; pageIndex: number },
  ): Promise<WenyanWorkbenchState> {
    await this.projects.getProjectById(projectId);
    const paperId = String(input?.paperId ?? '').trim();
    const pageIndex = Number(input?.pageIndex);
    if (!paperId || !Number.isInteger(pageIndex) || pageIndex < 0) {
      throw new Error('请先在答题卡上选择要设为空白模板的页面。');
    }
    const papers = await this.projects.listProjectPapers(projectId);
    const paper = papers.find((item) => item.id === paperId);
    const page = paper?.originalPages.find((item) => item.pageIndex === pageIndex);
    const sourcePath = page?.originalPath || page?.scannedPath;
    if (!sourcePath) {
      throw new Error('当前页面没有可用图片，无法设为空白模板。');
    }
    const dataUrl = await pageImageToJpegDataUrl(sourcePath, 1800);
    const core = getWenyanCore() as unknown as WenyanCoreModules;
    const saved = core.align.saveTemplate(dataUrl);
    if (!saved.ok) {
      throw new Error(`保存空白模板失败：${saved.reason || '未知错误'}`);
    }
    return this.getState(projectId);
  }

  async clearAlignTemplate(projectId: string): Promise<WenyanWorkbenchState> {
    await this.projects.getProjectById(projectId);
    const core = getWenyanCore() as unknown as WenyanCoreModules;
    core.align.deleteTemplate();
    const db = getDatabase();
    const existing = db
      .select()
      .from(wenyanOmrConfigsTable)
      .where(eq(wenyanOmrConfigsTable.projectId, projectId))
      .get();
    if (existing) {
      db.update(wenyanOmrConfigsTable)
        .set({ alignEnabled: false, updatedAt: new Date().toISOString() })
        .where(eq(wenyanOmrConfigsTable.projectId, projectId))
        .run();
    }
    return this.getState(projectId);
  }

  async locateOmrBoxes(
    projectId: string,
    input: { paperId: string; blockIndex?: number; operationId?: string },
  ): Promise<WenyanWorkbenchState> {
    await this.projects.getProjectById(projectId);
    const omr = this.getOmrConfig(projectId);
    const blocks = omr.regions.length
      ? omr.regions
      : omrBlocksFromLegacy(
          omr.region,
          omr.locatedBoxes,
          omr.questionCount,
          omr.optionCount,
          omr.layout,
        );
    if (!blocks.length) {
      throw new Error('请先框选机读区，再自动定位选项框。');
    }
    const paperId = String(input?.paperId ?? '').trim();
    const papers = await this.projects.listProjectPapers(projectId);
    const paper = papers.find((item) => item.id === paperId);
    if (!paper) {
      throw new Error('当前答卷不存在，可能已被删除。');
    }
    // Round 7: 自动定位的模型调用按块带答卷/题号区间上下文（用量与模型监控）。
    const locateStudentName = this.readRosterLink(projectId, paper.id)?.studentName;
    const ranges = buildOmrBlockRanges(blocks, omr.mode, omr.layout);
    const rawBlockIndex = input?.blockIndex;
    const targetBlockIndex =
      rawBlockIndex === undefined || rawBlockIndex === null
        ? null
        : Math.round(Number(rawBlockIndex));
    if (
      targetBlockIndex !== null &&
      (!Number.isInteger(targetBlockIndex) ||
        targetBlockIndex < 0 ||
        targetBlockIndex >= ranges.length)
    ) {
      throw new Error('要重新定位的机读块不存在，请刷新后重试。');
    }
    if (targetBlockIndex !== null) {
      const target = ranges[targetBlockIndex];
      if (target.mode !== 'bubble') {
        throw new Error(
          `第 ${target.blockIndex + 1} 块是手写答案表，不需要定位选项框。`,
        );
      }
      if (target.columnCounts) {
        throw new Error(
          `第 ${target.blockIndex + 1} 块是异形分栏（每列题量 ${target.columnCounts.join(',')}），不支持自动定位；请在“预览 / 调格”里使用手动网格。`,
        );
      }
    } else if (!ranges.some((range) => range.mode === 'bubble')) {
      throw new Error('自动定位只适用于填涂框块；当前机读块是手写答案表，无需定位选项框。');
    }
    const handle = operationRegistry.begin(input?.operationId);
    const signal = handle.signal;
    try {
      const channel = buildWenyanChannel(
        this.registry,
        'omr_qid',
        {},
      ) as unknown as Record<string, unknown>;
      const core = getWenyanCore() as unknown as WenyanCoreModules;
      const failures: string[] = [];
      let anyBoxes = false;
      const nextBlocks: WenyanOmrBlock[] = [];
      for (const range of ranges) {
        if (signal.aborted) {
          throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
        }
        const block = range.block;
        if (targetBlockIndex !== null && range.blockIndex !== targetBlockIndex) {
          // 单块重定位：其它块及其已有定位框原样保留。
          nextBlocks.push({ ...block });
          continue;
        }
        if (range.mode !== 'bubble') {
          nextBlocks.push({ ...block });
          continue;
        }
        if (range.columnCounts) {
          if (targetBlockIndex === null) {
            failures.push(
              `第 ${range.blockIndex + 1} 块：异形分栏块不支持自动定位，请使用手动网格（或按列拆成等宽块后再定位）`,
            );
          }
          nextBlocks.push({ ...block });
          continue;
        }
        try {
          const page = paper.originalPages.find(
            (item) => item.pageIndex === block.pageIndex,
          );
          const sourcePath = page?.originalPath || page?.scannedPath;
          if (!page || !sourcePath) {
            throw new Error(`缺少第 ${block.pageIndex + 1} 页图片`);
          }
          const imageDataUrl = await cropRegionToDataUrl(sourcePath, {
            x: block.x,
            y: block.y,
            width: block.width,
            height: block.height,
          });
          if (signal.aborted) {
            throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
          }
          const out = (await core.omrLocate.locateOmrBoxes({
            // 每块题号区间不同：在通道副本上挂 __neuromarkMeta（llm.js 桥接兜底读取）。
            channel: {
              ...channel,
              __neuromarkMeta: buildOmrUsageContext(
                paper,
                range.start,
                range.count,
                locateStudentName,
              ),
            },
            imageDataUrl,
            questionCount: range.count,
            optionCount: range.optionCount,
            columns: range.columns,
            questionStart: range.start,
            signal,
          } as never)) as { boxes: unknown };
          if (signal.aborted) {
            throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
          }
          const boxes = normalizeLocatedBoxes(
            out.boxes,
            range.count,
            range.optionCount,
          );
          if (!boxes) {
            throw new Error(
              '模型没有返回可用的选项框坐标；请确认图片清晰、机读区框选完整，或继续使用手动网格。',
            );
          }
          nextBlocks.push({ ...block, locatedBoxes: boxes });
          anyBoxes = true;
        } catch (error) {
          if (signal.aborted || /已暂停|已停止|已取消|ABORTED/i.test(errorText(error))) {
            throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
          }
          failures.push(`第 ${range.blockIndex + 1} 块：${errorText(error)}`);
          nextBlocks.push({ ...block, locatedBoxes: null });
        }
      }
      if (signal.aborted) {
        throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
      }
      if (!anyBoxes) {
        throw new Error(
          `自动定位失败：${failures.join('；') || '模型没有返回可用的选项框坐标'}`,
        );
      }
      return await this.saveOmrConfig(projectId, {
        enabled: omr.enabled,
        questionCount: omr.questionCount,
        optionCount: omr.optionCount,
        scores: omr.scores,
        answerKey: omr.answerKey,
        modes: omr.modes,
        multiMaxSelect: omr.multiMaxSelect,
        wrongPoint: omr.wrongPoint,
        defaultScore: omr.defaultScore,
        defaultMode: omr.defaultMode,
        layout: omr.layout,
        region: null,
        locatedBoxes: null,
        regions: nextBlocks,
        ruleOverrides: omr.ruleOverrides,
        mode: omr.mode,
        alignEnabled: omr.alignEnabled,
        alignMinCorrelation: omr.alignMinCorrelation,
        alignMaxSide: omr.alignMaxSide,
        alignMotion: omr.alignMotion,
      });
    } catch (error) {
      if (
        signal.aborted ||
        /已暂停|已停止|已取消|ABORTED|OPERATION_CANCELLED/i.test(errorText(error))
      ) {
        throw new OperationCancelledError('已暂停自动定位；可再次点击继续');
      }
      throw error;
    } finally {
      handle.end();
    }
  }

  /**
   * 选择题批阅专区：人工改判某题机读答案。
   * 按当前判分规则重算该题分数，更新 OMR 原始结果/模型结果，并同步最终成绩。
   */
  async reviewOmrAnswer(
    projectId: string,
    input: { paperId: string; qid: string; answer: string },
  ): Promise<WenyanWorkbenchState> {
    await this.projects.getProjectById(projectId);
    const paperId = String(input?.paperId ?? '').trim();
    const rawQid = String(input?.qid ?? '').trim();
    if (!paperId) {
      throw new Error('缺少答卷标识，无法改判。');
    }
    const omr = this.getOmrConfig(projectId);
    const db = getDatabase();
    const row = db
      .select()
      .from(wenyanOmrResultsTable)
      .where(
        and(
          eq(wenyanOmrResultsTable.projectId, projectId),
          eq(wenyanOmrResultsTable.paperId, paperId),
        ),
      )
      .get();
    if (!row || row.status !== 'completed') {
      throw new Error('这份答卷还没有机读结果，请先识别并批改。');
    }
    const engineResult = parseJson<WenyanSheetResult | null>(row.rawJson, null);
    if (!engineResult || !Array.isArray(engineResult.results)) {
      throw new Error('机读结果数据不完整，无法改判。');
    }
    let index = engineResult.results.findIndex(
      (r) => String(r?.qid ?? '').trim() === rawQid,
    );
    if (index < 0) {
      const numericIdx = Math.round(Number(rawQid)) - 1;
      if (Number.isInteger(numericIdx) && numericIdx >= 0 && numericIdx < engineResult.results.length) {
        index = numericIdx;
      }
    }
    if (index < 0 || index >= engineResult.results.length) {
      throw new Error('要改判的题号不在本次机读结果中。');
    }
    const item = engineResult.results[index] as WenyanQuestionResult &
      Record<string, unknown>;
    const optionCount = Math.min(8, Math.max(2, Number(omr.optionCount) || 4));
    const letters = 'ABCDEFGH'.slice(0, optionCount).split('');
    const normalized = Array.from(
      new Set(
        String(input?.answer ?? '')
          .toUpperCase()
          .replace(/[^A-Z]/g, '')
          .split(''),
      ),
    )
      .sort()
      .join('');
    if (normalized && normalized.split('').some((ch) => !letters.includes(ch))) {
      throw new Error(`答案只能填 ${letters.join(' / ')} 或留空。`);
    }
    const core = getWenyanCore() as unknown as WenyanCoreModules;
    const standard = String(item.standard ?? '').trim();
    const rule: WenyanOmrRule = omr.rules[index] ?? { mode: 'single' };
    const point = Math.max(
      0,
      Number(omr.scores[index] ?? item.points ?? item.maxScore ?? 0),
    );
    const score = normalized
      ? Number(core.omr.scoreChoice(normalized, standard, rule, point)) || 0
      : 0;
    const stdNorm = standard
      .toUpperCase()
      .replace(/[^A-Z]/g, '')
      .split('')
      .filter((ch, i, arr) => arr.indexOf(ch) === i)
      .sort()
      .join('');
    const correct =
      normalized.length > 0 &&
      (rule.mode === 'partial'
        ? score >= point - 1e-6
        : normalized === stdNorm);
    const status = correct ? 'correct' : 'wrong';
    const note = '在选择题批阅专区改判';
    item.studentAnswer = normalized;
    item.score = Math.round(score * 100) / 100;
    item.status = status;
    item.edited = true;
    item.manual = true;
    item.teacherNote = note;
    item.needsAttention = false;
    item.reason =
      `机读 ${normalized || '未作答'}，标准 ${stdNorm || '未填'}` +
      (normalized
        ? `（${rule.mode === 'partial' ? `部分给分 ${item.score}/${point}` : `得 ${item.score}/${point} 分`}）`
        : '') +
      ' · 人工复核改判';
    if (Array.isArray(item.infoNotes)) {
      item.infoNotes = [];
    }
    // 重新汇总整卷机读结果。
    let total = 0;
    let fullScore = 0;
    let correctCount = 0;
    let wrongCount = 0;
    const wrong: string[] = [];
    engineResult.results.forEach((entry) => {
      const qid = String(entry.qid ?? '');
      const entryPoint = Math.max(0, Number(entry.points ?? entry.maxScore ?? 0));
      const entryScore = Math.max(0, Number(entry.score) || 0);
      total += entryScore;
      fullScore += entryPoint;
      if (String(entry.status ?? '') === 'correct') {
        correctCount += 1;
      } else {
        wrongCount += 1;
        wrong.push(qid);
      }
    });
    engineResult.total = Math.round(total * 100) / 100;
    engineResult.fullScore = Math.round(fullScore * 100) / 100;
    engineResult.counts = {
      total: engineResult.results.length,
      correct: correctCount,
      wrong: wrongCount,
      review: 0,
    };
    engineResult.wrong = wrong;
    engineResult.logs = [
      ...(engineResult.logs ?? []),
      `第 ${rawQid} 题人工改判为 ${normalized || '未作答'}（${item.score} 分）`,
    ];
    const modelResult = mapOmrResult(engineResult);
    this.saveOmrResult(projectId, paperId, 'completed', engineResult, modelResult, null);

    // 同步最终成绩（若已有成绩记录）：只替换这道机读题的分数/答案，保留主观题与人工改分。
    const current = await this.projects
      .getResult(projectId, paperId)
      .catch(() => null);
    const targetTitle = `机读第 ${rawQid} 题`;
    if (current?.finalResult) {
      const finalResult = JSON.parse(
        JSON.stringify(current.finalResult),
      ) as FinalResult;
      let touched = false;
      for (const scoreRow of finalResult.questionScores) {
        if (
          String(scoreRow.questionTitle ?? '') === targetTitle ||
          (String(scoreRow.questionTitle ?? '').startsWith('机读第 ') &&
            String(scoreRow.questionId) === String(rawQid))
        ) {
          scoreRow.studentAnswer = normalized;
          scoreRow.score = item.score;
          scoreRow.status = status;
          scoreRow.edited = true;
          scoreRow.teacherNote = note;
          scoreRow.reasoning = item.reason;
          scoreRow.issues = [];
          touched = true;
        }
      }
      if (touched) {
        const nextTotal =
          Math.round(
            finalResult.questionScores.reduce(
              (sum, entry) => sum + (Number(entry.score) || 0),
              0,
            ) * 100,
          ) / 100;
        finalResult.totalScore = nextTotal;
        if (
          finalResult.manualTotalScore !== null &&
          finalResult.manualTotalScore !== undefined
        ) {
          finalResult.manualTotalScore = nextTotal;
        }
        await this.projects.saveFinalResult(projectId, paperId, finalResult);
      }
    } else {
      const project = await this.projects.getProjectById(projectId);
      await this.projects.saveComputedResult(projectId, paperId, {
        referenceAnswerVersion: project.referenceAnswerVersion,
        modelResult,
        finalResult: { ...modelResult, manualTotalScore: null },
      });
    }
    return this.getState(projectId);
  }

  // -------------------------------------------------------------------------
  // Roster library (名册库) + per-exam matching
  // -------------------------------------------------------------------------

  private readRosterLink(
    projectId: string,
    paperId: string,
  ): WenyanRosterLinkRow | null {
    return (
      getDatabase()
        .select()
        .from(wenyanRosterLinksTable)
        .where(
          and(
            eq(wenyanRosterLinksTable.projectId, projectId),
            eq(wenyanRosterLinksTable.paperId, paperId),
          ),
        )
        .get() ?? null
    );
  }

  private async buildRosterState(
    projectId: string,
  ): Promise<WenyanRosterState> {
    const db = getDatabase();
    const rows = db
      .select()
      .from(wenyanRostersTable)
      .orderBy(desc(wenyanRostersTable.updatedAt))
      .all();
    const rosters = rows.map(rosterSummary);
    const stateRow = db
      .select()
      .from(wenyanRosterProjectStateTable)
      .where(eq(wenyanRosterProjectStateTable.projectId, projectId))
      .get();
    const activeId = stateRow?.rosterId || '';
    const activeRow = activeId
      ? rows.find((row) => row.id === activeId) ?? null
      : null;
    const autoAdopt = Boolean(stateRow?.autoAdopt);
    if (!activeRow) {
      return { rosters, activeRosterId: '', autoAdopt, students: [], preview: null };
    }
    const students = rosterStudentsFromRow(activeRow);
    const linkRows = db
      .select()
      .from(wenyanRosterLinksTable)
      .where(eq(wenyanRosterLinksTable.projectId, projectId))
      .all();
    const links = new Map(linkRows.map((row) => [row.paperId, row]));
    const identityRows = db
      .select()
      .from(wenyanIdentityReadsTable)
      .where(eq(wenyanIdentityReadsTable.projectId, projectId))
      .all();
    const identityReads = new Map(
      identityRows.map((row) => [row.paperId, row]),
    );
    const papers = await this.projects.listProjectPapers(projectId);
    const results = await this.projects.listResults(projectId);
    const resultByPaper = new Map(results.map((row) => [row.paperId, row]));
    return {
      rosters,
      activeRosterId: activeRow.id,
      autoAdopt,
      students,
      preview: buildRosterPreview(
        students,
        papers,
        links,
        resultByPaper,
        autoAdopt,
        identityReads,
      ),
    };
  }

  async importRoster(
    projectId: string,
    input: { fileName: string; contentBase64: string },
  ): Promise<WenyanWorkbenchState> {
    await this.projects.getProjectById(projectId);
    const fileName = String(input?.fileName ?? '').trim().slice(0, 200);
    const rawBase64 = String(input?.contentBase64 ?? '');
    const contentBase64 = rawBase64.includes(',')
      ? rawBase64.slice(rawBase64.indexOf(',') + 1)
      : rawBase64;
    if (!fileName || !contentBase64) {
      throw new Error('请选择有效的名册文件（CSV 或 XLSX）。');
    }
    let buffer: Buffer;
    try {
      buffer = Buffer.from(contentBase64, 'base64');
    } catch {
      throw new Error('名册文件内容无法解码。');
    }
    const students = await parseRosterFile(fileName, buffer);
    if (!students.length) {
      throw new Error('名册中没有可用的学生记录。');
    }
    const db = getDatabase();
    const now = new Date().toISOString();
    const existingState = db
      .select()
      .from(wenyanRosterProjectStateTable)
      .where(eq(wenyanRosterProjectStateTable.projectId, projectId))
      .get();
    const rosterCount = db.select().from(wenyanRostersTable).all().length;
    const id = nanoid(10);
    const name = rosterNameFromFile(fileName, rosterCount);
    db.insert(wenyanRostersTable)
      .values({
        id,
        name,
        fileName,
        count: students.length,
        studentsJson: JSON.stringify(students),
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const autoAdopt = Boolean(existingState?.autoAdopt);
    if (existingState) {
      db.update(wenyanRosterProjectStateTable)
        .set({ rosterId: id, autoAdopt, updatedAt: now })
        .where(eq(wenyanRosterProjectStateTable.projectId, projectId))
        .run();
    } else {
      db.insert(wenyanRosterProjectStateTable)
        .values({ projectId, rosterId: id, autoAdopt, updatedAt: now })
        .run();
    }
    return this.getState(projectId);
  }

  async setRosterState(
    projectId: string,
    input: { rosterId?: string; autoAdopt?: boolean },
  ): Promise<WenyanWorkbenchState> {
    await this.projects.getProjectById(projectId);
    const db = getDatabase();
    const existing = db
      .select()
      .from(wenyanRosterProjectStateTable)
      .where(eq(wenyanRosterProjectStateTable.projectId, projectId))
      .get();
    const nextRosterId =
      input?.rosterId !== undefined
        ? String(input.rosterId || '').trim()
        : existing?.rosterId || '';
    if (nextRosterId) {
      const roster = db
        .select()
        .from(wenyanRostersTable)
        .where(eq(wenyanRostersTable.id, nextRosterId))
        .get();
      if (!roster) {
        throw new Error('名册不存在，可能已被删除。');
      }
    }
    const nextAutoAdopt =
      input?.autoAdopt !== undefined
        ? Boolean(input.autoAdopt)
        : Boolean(existing?.autoAdopt);
    const now = new Date().toISOString();
    if (existing) {
      db.update(wenyanRosterProjectStateTable)
        .set({ rosterId: nextRosterId, autoAdopt: nextAutoAdopt, updatedAt: now })
        .where(eq(wenyanRosterProjectStateTable.projectId, projectId))
        .run();
    } else {
      db.insert(wenyanRosterProjectStateTable)
        .values({
          projectId,
          rosterId: nextRosterId,
          autoAdopt: nextAutoAdopt,
          updatedAt: now,
        })
        .run();
    }
    return this.getState(projectId);
  }

  async renameRoster(
    projectId: string,
    rosterId: string,
    name: string,
  ): Promise<WenyanWorkbenchState> {
    await this.projects.getProjectById(projectId);
    const trimmed = String(name ?? '').trim().slice(0, 60);
    if (!trimmed) {
      throw new Error('名册名称不能为空。');
    }
    const db = getDatabase();
    const existing = db
      .select()
      .from(wenyanRostersTable)
      .where(eq(wenyanRostersTable.id, rosterId))
      .get();
    if (!existing) {
      throw new Error('名册不存在，可能已被删除。');
    }
    db.update(wenyanRostersTable)
      .set({ name: trimmed, updatedAt: new Date().toISOString() })
      .where(eq(wenyanRostersTable.id, rosterId))
      .run();
    return this.getState(projectId);
  }

  async deleteRoster(
    projectId: string,
    rosterId: string,
  ): Promise<WenyanWorkbenchState> {
    await this.projects.getProjectById(projectId);
    const db = getDatabase();
    db.delete(wenyanRostersTable)
      .where(eq(wenyanRostersTable.id, rosterId))
      .run();
    const stateRow = db
      .select()
      .from(wenyanRosterProjectStateTable)
      .where(eq(wenyanRosterProjectStateTable.projectId, projectId))
      .get();
    if (stateRow && stateRow.rosterId === rosterId) {
      db.update(wenyanRosterProjectStateTable)
        .set({ rosterId: '', updatedAt: new Date().toISOString() })
        .where(eq(wenyanRosterProjectStateTable.projectId, projectId))
        .run();
    }
    return this.getState(projectId);
  }

  async applyRoster(
    projectId: string,
    rawChoices: Array<{ paperId: string; studentId: string }>,
  ): Promise<WenyanWorkbenchState> {
    await this.projects.getProjectById(projectId);
    const db = getDatabase();
    const stateRow = db
      .select()
      .from(wenyanRosterProjectStateTable)
      .where(eq(wenyanRosterProjectStateTable.projectId, projectId))
      .get();
    const rosterRow = stateRow?.rosterId
      ? db
          .select()
          .from(wenyanRostersTable)
          .where(eq(wenyanRostersTable.id, stateRow.rosterId))
          .get()
      : null;
    if (!rosterRow) {
      throw new Error('还没有选择名册，请先导入或选择一份名册。');
    }
    const roster = rosterStudentsFromRow(rosterRow);
    const byId = new Map(roster.map((student) => [student.studentId, student]));
    const papers = await this.projects.listProjectPapers(projectId);
    const paperMap = new Map(papers.map((paper) => [paper.id, paper]));
    const choices = new Map<string, string>();
    for (const choice of rawChoices ?? []) {
      const paperId = String(choice?.paperId ?? '').trim();
      const studentId = String(choice?.studentId ?? '').trim();
      if (!paperId || !studentId) {
        continue;
      }
      if (!paperMap.has(paperId)) {
        throw new Error('答卷不存在，可能已被删除。');
      }
      if (!byId.has(studentId)) {
        throw new Error(`名册中找不到学号 ${studentId}。`);
      }
      choices.set(paperId, studentId);
    }
    if (!choices.size) {
      throw new Error('还没有选择要关联的学生。');
    }
    const linkRows = db
      .select()
      .from(wenyanRosterLinksTable)
      .where(eq(wenyanRosterLinksTable.projectId, projectId))
      .all();
    const linkByPaper = new Map(linkRows.map((row) => [row.paperId, row]));
    const results = await this.projects.listResults(projectId);
    const resultByPaper = new Map(results.map((row) => [row.paperId, row]));
    const taken = new Set<string>();
    for (const paper of papers) {
      if (choices.has(paper.id)) {
        continue;
      }
      const link = linkByPaper.get(paper.id);
      const result = resultByPaper.get(paper.id);
      const currentId = rosterTrim(
        link?.studentId ??
          result?.finalResult?.studentInfo?.studentId ??
          result?.modelResult?.studentInfo?.studentId,
      );
      if (currentId) {
        taken.add(currentId);
      }
    }
    for (const [paperId, studentId] of choices) {
      if (taken.has(studentId)) {
        throw new Error(`关联学号重复，请核对答卷：${studentId}。`);
      }
      taken.add(studentId);
    }
    const now = new Date().toISOString();
    for (const [paperId, studentId] of choices) {
      const rosterStudent = byId.get(studentId)!;
      const existingLink = linkByPaper.get(paperId);
      const currentResult = resultByPaper.get(paperId);
      const currentInfo =
        existingLink ??
        currentResult?.finalResult?.studentInfo ??
        currentResult?.modelResult?.studentInfo ??
        null;
      const className =
        rosterStudent.className || rosterTrim(currentInfo?.className);
      if (existingLink) {
        db.update(wenyanRosterLinksTable)
          .set({
            studentId,
            studentName: rosterStudent.studentName,
            className,
            updatedAt: now,
          })
          .where(
            and(
              eq(wenyanRosterLinksTable.projectId, projectId),
              eq(wenyanRosterLinksTable.paperId, paperId),
            ),
          )
          .run();
      } else {
        db.insert(wenyanRosterLinksTable)
          .values({
            projectId,
            paperId,
            studentId,
            studentName: rosterStudent.studentName,
            className,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }
      if (currentResult?.finalResult) {
        const finalResult: FinalResult = {
          ...currentResult.finalResult,
          studentInfo: {
            className,
            studentId,
            name: rosterStudent.studentName,
          },
        };
        // 第十轮：名册关联不是人工复核，不设置 reviewedAt。
        await this.projects.saveFinalResult(projectId, paperId, finalResult, {
          reviewed: false,
        });
      }
    }
    return this.getState(projectId);
  }

  private saveOmrResult(
    projectId: string,
    paperId: string,
    status: 'completed' | 'failed',
    engineResult: WenyanSheetResult,
    modelResult: ModelResult | null,
    errorMessage: string | null,
  ): void {
    const db = getDatabase();
    const now = new Date().toISOString();
    const existing = db
      .select()
      .from(wenyanOmrResultsTable)
      .where(
        and(
          eq(wenyanOmrResultsTable.projectId, projectId),
          eq(wenyanOmrResultsTable.paperId, paperId),
        ),
      )
      .get();
    const rawJson = JSON.stringify(engineResult);
    const modelResultJson = JSON.stringify(modelResult ?? {});
    if (existing) {
      db.update(wenyanOmrResultsTable)
        .set({ status, rawJson, modelResultJson, errorMessage, updatedAt: now })
        .where(
          and(
            eq(wenyanOmrResultsTable.projectId, projectId),
            eq(wenyanOmrResultsTable.paperId, paperId),
          ),
        )
        .run();
    } else {
      db.insert(wenyanOmrResultsTable)
        .values({
          projectId,
          paperId,
          status,
          rawJson,
          modelResultJson,
          errorMessage,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }
  }

  private readExistingOmrModel(
    projectId: string,
    paperId: string,
  ): ModelResult | null {
    const row = getDatabase()
      .select()
      .from(wenyanOmrResultsTable)
      .where(
        and(
          eq(wenyanOmrResultsTable.projectId, projectId),
          eq(wenyanOmrResultsTable.paperId, paperId),
        ),
      )
      .get();
    if (!row || row.status !== 'completed') {
      return null;
    }
    return parseJson<ModelResult | null>(row.modelResultJson, null);
  }

  /** 读已有机读结果的状态与时间，用于“正式批阅/试阅不重复改客观题”的复用判断。 */
  private readOmrResultMeta(
    projectId: string,
    paperId: string,
  ): { status: string; updatedAt: string } | null {
    const row = getDatabase()
      .select()
      .from(wenyanOmrResultsTable)
      .where(
        and(
          eq(wenyanOmrResultsTable.projectId, projectId),
          eq(wenyanOmrResultsTable.paperId, paperId),
        ),
      )
      .get();
    if (!row) {
      return null;
    }
    return { status: row.status, updatedAt: row.updatedAt };
  }

  /**
   * 已有机读结果是否仍对应当前机读配置：机读配置（答案键/区域/模式/分值等）保存后会更新
   * `wenyan_omr_configs.updated_at`；结果写入时间不早于它才算未过期。
   */
  private isOmrResultFresh(
    resultUpdatedAt: string | null | undefined,
    omrUpdatedAt: string | null | undefined,
  ): boolean {
    const resultAt = Date.parse(String(resultUpdatedAt || ''));
    const configAt = Date.parse(String(omrUpdatedAt || ''));
    if (!Number.isFinite(resultAt)) {
      return false;
    }
    if (!Number.isFinite(configAt)) {
      return true;
    }
    return resultAt >= configAt;
  }

  private readRawResult(
    projectId: string,
    paperId: string,
  ): WenyanSheetResult | null {
    const row = getDatabase()
      .select()
      .from(wenyanRawResultsTable)
      .where(
        and(
          eq(wenyanRawResultsTable.projectId, projectId),
          eq(wenyanRawResultsTable.paperId, paperId),
        ),
      )
      .get();
    if (!row) {
      return null;
    }
    return parseJson<WenyanSheetResult | null>(row.resultJson, null);
  }

  private readExistingSubjectiveModel(
    projectId: string,
    paperId: string,
    config: WenyanExamConfig,
    allRegions: WenyanRegion[],
  ): ModelResult | null {
    const row = getDatabase()
      .select()
      .from(wenyanRawResultsTable)
      .where(
        and(
          eq(wenyanRawResultsTable.projectId, projectId),
          eq(wenyanRawResultsTable.paperId, paperId),
        ),
      )
      .get();
    if (!row || row.status !== 'completed') {
      return null;
    }
    const raw = parseJson<WenyanSheetResult | null>(row.resultJson, null);
    if (!raw || !Array.isArray(raw.results) || raw.results.length === 0) {
      return null;
    }
    return mapSheetResult(
      raw,
      config,
      allRegions.filter(
        (region) => region.paperId === paperId && region.kind === 'question',
      ),
    ).modelResult;
  }

  private async detectOmrForPaper(
    paper: PaperRecord,
    omr: WenyanOmrConfig,
    identity: { className: string; studentId: string; name: string } | null,
    signal?: AbortSignal,
    omrChannel?: Record<string, unknown> | null,
  ): Promise<{ engineResult: WenyanSheetResult; modelResult: ModelResult }> {
    const blocks = omr.regions.length
      ? omr.regions
      : omrBlocksFromLegacy(
          omr.region,
          omr.locatedBoxes,
          omr.questionCount,
          omr.optionCount,
          omr.layout,
        );
    if (!blocks.length) {
      throw new Error('还没有框选机读区。');
    }
    if (signal?.aborted) {
      throw Object.assign(new Error('已取消'), { code: 'ABORTED' });
    }
    const ranges = buildOmrBlockRanges(blocks, omr.mode, omr.layout);
    const core = getWenyanCore() as unknown as WenyanCoreModules;
    interface OmrPageAlignment {
      enabled: boolean;
      applied: boolean;
      status: string;
      correlation: number;
      reason: string;
      threshold: number;
      motion: string;
    }
    interface OmrRegionTransform {
      sx: number;
      sy: number;
      ox: number;
      oy: number;
    }
    interface OmrPageState {
      source: string | Buffer;
      alignment: OmrPageAlignment | null;
      /** Maps original-page normalized coordinates into the aligned image. */
      transform: OmrRegionTransform;
      transformNote: string;
    }
    const identityTransform: OmrRegionTransform = {
      sx: 1,
      sy: 1,
      ox: 0,
      oy: 0,
    };
    const mapBlockRect = (
      rect: { x: number; y: number; width: number; height: number },
      transform: OmrRegionTransform,
    ): { x: number; y: number; width: number; height: number } => {
      if (
        transform.sx === 1 &&
        transform.sy === 1 &&
        transform.ox === 0 &&
        transform.oy === 0
      ) {
        return rect;
      }
      const x = clamp01((rect.x - transform.ox) / transform.sx);
      const y = clamp01((rect.y - transform.oy) / transform.sy);
      return {
        x,
        y,
        width: Math.max(
          0.001,
          Math.min(1 - x, rect.width / transform.sx),
        ),
        height: Math.max(
          0.001,
          Math.min(1 - y, rect.height / transform.sy),
        ),
      };
    };
    const pageStates = new Map<number, OmrPageState>();
    const pageIndexes = Array.from(
      new Set(ranges.map((range) => range.pageIndex)),
    );
    // The align engine rectifies to the template's registration-marker box,
    // which is usually slightly smaller than the full page. Remember the
    // template size so region rectangles can be mapped into the aligned image.
    let templateDims: { width: number; height: number } | null = null;
    if (omr.alignEnabled) {
      try {
        const templateDataUrl = core.align.loadTemplate();
        const comma = templateDataUrl.indexOf(',');
        if (comma > 0) {
          const meta = await sharp(
            Buffer.from(templateDataUrl.slice(comma + 1), 'base64'),
          ).metadata();
          if (meta.width && meta.height) {
            templateDims = { width: meta.width, height: meta.height };
          }
        }
      } catch {
        templateDims = null;
      }
    }
    for (const pageIndex of pageIndexes) {
      const page = paper.originalPages.find(
        (item) => item.pageIndex === pageIndex,
      );
      if (!page) {
        throw new Error(
          `答卷 ${paper.paperCode} 缺少机读区对应的第 ${pageIndex + 1} 页。`,
        );
      }
      const sourcePath = page.originalPath || page.scannedPath;
      if (!sourcePath) {
        throw new Error(
          `答卷 ${paper.paperCode} 第 ${pageIndex + 1} 页没有可用图片。`,
        );
      }
      const state: OmrPageState = {
        source: sourcePath,
        alignment: null,
        transform: { ...identityTransform },
        transformNote: '',
      };
      if (omr.alignEnabled) {
        try {
          const dataUrl = await pageImageToJpegDataUrl(
            sourcePath,
            omr.alignMaxSide,
          );
          const out = await core.align.alignDataUrls([dataUrl], {
            minCorrelation: omr.alignMinCorrelation,
            maxSide: omr.alignMaxSide,
            motion: omr.alignMotion,
          });
          const item = out.items?.[0];
          const status = String(item?.status || 'fallback');
          const correlation = Number(item?.correlation ?? 0);
          const image = String(item?.image || '');
          const comma = image.indexOf(',');
          if (item && status !== 'fallback' && comma > 0) {
            state.source = Buffer.from(image.slice(comma + 1), 'base64');
            state.alignment = {
              enabled: true,
              applied: true,
              status,
              correlation: Math.round(correlation * 10000) / 10000,
              reason: String(item.reason || ''),
              threshold: omr.alignMinCorrelation,
              motion: omr.alignMotion,
            };
            try {
              const meta = await sharp(state.source).metadata();
              if (
                templateDims &&
                meta.width &&
                meta.height &&
                meta.width > 0 &&
                meta.height > 0
              ) {
                const sx = meta.width / templateDims.width;
                const sy = meta.height / templateDims.height;
                if (
                  Number.isFinite(sx) &&
                  Number.isFinite(sy) &&
                  sx > 0.05 &&
                  sy > 0.05 &&
                  (Math.abs(sx - 1) > 0.004 || Math.abs(sy - 1) > 0.004)
                ) {
                  state.transform = {
                    sx,
                    sy,
                    ox: (1 - sx) / 2,
                    oy: (1 - sy) / 2,
                  };
                  const prefix =
                    pageIndexes.length === 1
                      ? ''
                      : `第 ${pageIndex + 1} 页`;
                  state.transformNote = `${prefix}对齐图已按模板裁边（${meta.width}×${meta.height}，模板 ${templateDims.width}×${templateDims.height}），机读区坐标已换算`;
                }
              }
            } catch {
              // Keep identity mapping when the aligned image cannot be inspected.
            }
          } else {
            state.alignment = {
              enabled: true,
              applied: false,
              status: 'fallback',
              correlation: Math.round(correlation * 10000) / 10000,
              reason: String(
                item?.reason || out.error || '对齐未完成，使用原图采样',
              ),
              threshold: omr.alignMinCorrelation,
              motion: omr.alignMotion,
            };
          }
        } catch (error) {
          if (signal?.aborted) {
            throw Object.assign(new Error('已取消'), { code: 'ABORTED' });
          }
          state.alignment = {
            enabled: true,
            applied: false,
            status: 'fallback',
            correlation: 0,
            reason: `对齐异常：${errorText(error)}`,
            threshold: omr.alignMinCorrelation,
            motion: omr.alignMotion,
          };
        }
      }
      if (signal?.aborted) {
        throw Object.assign(new Error('已取消'), { code: 'ABORTED' });
      }
      pageStates.set(pageIndex, state);
    }

    let alignment:
      | (OmrPageAlignment & {
          pages?: Array<OmrPageAlignment & { pageIndex: number }>;
        })
      | null = null;
    const alignmentLogs: string[] = [];
    if (omr.alignEnabled) {
      const pageAlignments = pageIndexes
        .map((pageIndex) => pageStates.get(pageIndex)?.alignment)
        .filter((item): item is OmrPageAlignment => Boolean(item));
      const singlePage = pageIndexes.length === 1;
      for (let index = 0; index < pageIndexes.length; index += 1) {
        const current = pageStates.get(pageIndexes[index])?.alignment;
        if (!current) continue;
        if (current.applied) {
          if (current.status === 'ok') {
            alignmentLogs.push(
              `${singlePage ? '' : `第 ${pageIndexes[index] + 1} 页`}模板对齐完成（相关系数 ${current.correlation.toFixed(2)}）`,
            );
          } else {
            alignmentLogs.push(
              `模板对齐完成但相关度偏低（${singlePage ? '' : `第 ${pageIndexes[index] + 1} 页，`}系数 ${current.correlation.toFixed(2)}，阈值 ${current.threshold.toFixed(2)}），已使用对齐图采样，建议核对`,
            );
          }
        } else {
          alignmentLogs.push(
            `${singlePage ? '' : `第 ${pageIndexes[index] + 1} 页`}模板对齐未生效，使用原图采样`,
          );
        }
      }
      for (const pageIndex of pageIndexes) {
        const note = pageStates.get(pageIndex)?.transformNote;
        if (note) {
          alignmentLogs.push(note);
        }
      }
      if (singlePage && pageAlignments.length) {
        alignment = { ...pageAlignments[0] };
      } else if (pageAlignments.length) {
        const appliedPages = pageAlignments.filter((item) => item.applied);
        const reviewPages = pageAlignments.filter(
          (item) => item.applied && item.status !== 'ok',
        );
        const failedPages = pageAlignments.filter((item) => !item.applied);
        const applied = appliedPages.length > 0;
        const status = !applied
          ? 'fallback'
          : failedPages.length || reviewPages.length
            ? 'review'
            : 'ok';
        const correlation =
          Math.round(
            (pageAlignments.reduce((sum, item) => sum + item.correlation, 0) /
              pageAlignments.length) *
              10000,
          ) / 10000;
        alignment = {
          enabled: true,
          applied,
          status,
          correlation,
          reason: failedPages.length
            ? `部分页面模板对齐未生效（${failedPages.length}/${pageAlignments.length} 页），使用原图采样`
            : reviewPages.length
              ? `部分页面相关度偏低（${reviewPages.length}/${pageAlignments.length} 页），建议核对`
              : '',
          threshold: omr.alignMinCorrelation,
          motion: omr.alignMotion,
          pages: pageAlignments.map((item, index) => ({
            pageIndex: pageIndexes[index],
            ...item,
          })),
        };
      }
    }
    const parsed = core.omr.parseAnswerKey(omr.answerKey, omr.questionCount);
    const layout = core.omr.normalizeLayout(omr.layout, omr.questionCount);
    const recognitionLogs: string[] = [];
    const detections: Array<Record<string, unknown> | null> = new Array(
      omr.questionCount,
    ).fill(null);
    const handBoxes: unknown[] = new Array(omr.questionCount).fill(null);
    let anyHandBox = false;
    const singleBlock = blocks.length === 1;
    const blockLogPrefix = (blockIndex: number): string =>
      singleBlock ? '' : `第 ${blockIndex + 1} 块`;
    const canvasCache = new Map<number, unknown>();

    for (const range of ranges) {
      const block = range.block;
      const pageState = pageStates.get(range.pageIndex);
      if (!pageState) {
        throw new Error(
          `答卷 ${paper.paperCode} 缺少机读区对应的第 ${range.pageIndex + 1} 页。`,
        );
      }
      if (signal?.aborted) {
        throw Object.assign(new Error('已取消'), { code: 'ABORTED' });
      }
      const prefix = blockLogPrefix(range.blockIndex);
      const blockRect = mapBlockRect(
        {
          x: block.x,
          y: block.y,
          width: block.width,
          height: block.height,
        },
        pageState.transform,
      );
      if (range.mode === 'hand') {
        if (!omrChannel) {
          throw new Error('手写答案表识别需要先绑定“机读与题号定位”模型。');
        }
        const imageDataUrl = await cropRegionToDataUrl(
          pageState.source,
          blockRect,
        );
        if (signal?.aborted) {
          throw Object.assign(new Error('已取消'), { code: 'ABORTED' });
        }
        const hand = await core.omrHandwrite.recognizeHandTable({
          // Round 7: 手写答案表按机读块带答卷/题号区间上下文（omrChannel 可能是共享对象，复制后挂 meta）。
          channel: {
            ...(omrChannel as Record<string, unknown>),
            __neuromarkMeta: buildOmrUsageContext(
              paper,
              range.start,
              range.count,
              identity?.name,
            ),
          },
          imageDataUrl,
          questionCount: range.count,
          questionStart: range.start,
          questionNumbers: block.questionNumbers,
          optionCount: range.optionCount,
          region: {
            x: blockRect.x,
            y: blockRect.y,
            w: blockRect.width,
            h: blockRect.height,
          },
        });
        if (signal?.aborted) {
          throw Object.assign(new Error('已取消'), { code: 'ABORTED' });
        }
        const handBlank = hand.blank === true;
        const byQidStr = new Map<string, (typeof hand.answers)[number]>();
        for (const answer of hand.answers ?? []) {
          const key = String(answer?.qid ?? '').trim();
          if (key && !byQidStr.has(key)) {
            byQidStr.set(key, answer);
          }
        }
        for (let local = 0; local < range.count; local += 1) {
          const globalIndex = range.start - 1 + local;
          if (globalIndex < 0 || globalIndex >= omr.questionCount) {
            continue;
          }
          const expectedQid =
            block.questionNumbers && block.questionNumbers[local]
              ? String(block.questionNumbers[local]).trim()
              : String(range.start + local);
          const answer =
            (hand.answers ?? [])[local] ??
            byQidStr.get(expectedQid) ??
            byQidStr.get(String(range.start + local));
          const letter = answer?.letter ? String(answer.letter) : '';
          const raw = answer ? String(answer.raw || '') : '';
          const flag = answer ? String(answer.flag || '') : '空缺';
          handBoxes[globalIndex] = answer?.box ?? null;
          if (answer?.box) {
            anyHandBox = true;
          }
          detections[globalIndex] = {
            qid: String(globalIndex + 1),
            answer: letter,
            answers: letter ? [letter] : [],
            status: '',
            confidence: letter ? (flag ? 0.6 : 1) : 0,
            blank: handBlank,
            reason: letter
              ? ''
              : handBlank
                ? '未作答（客观题白卷），按 0 分计'
                : flag === '越界'
                  ? `手写内容「${raw || '？'}」不在选项范围内，按 0 分计，请核对`
                  : '这一格没认到内容（可能未作答，也可能框选偏了），按 0 分计，请核对',
            handNote:
              letter && flag === '改涂'
                ? `这一格有多处笔迹，已按最后写的「${letter}」计`
                : letter && flag === '形近'
                  ? `手写更像「${raw}」，已按「${letter}」计，请核对`
                  : '',
            scores: [],
            solidities: [],
          };
        }
        recognitionLogs.push(
          handBlank
            ? `${prefix}手写答案表未检测到作答（空白答案表）：${Number(hand.total) || range.count} 题按未作答/0 分计，不记为识别错误`
            : `${prefix}手写答案表识别完成：${Number(hand.covered) || 0}/${Number(hand.total) || range.count} 题有答案`,
        );
      } else {
        let canvas = canvasCache.get(range.pageIndex);
        if (!canvas) {
          canvas = await loadOmrPageCanvas(pageState.source);
          canvasCache.set(range.pageIndex, canvas);
          if (signal?.aborted) {
            throw Object.assign(new Error('已取消'), { code: 'ABORTED' });
          }
        }
        const multiFlags = omr.rules
          .map((rule) => rule.mode === 'partial' || rule.mode === 'exact')
          .slice(range.start - 1, range.start - 1 + range.count);
        const usingLocated = core.omr.locatedComplete(
          block.locatedBoxes,
          range.count,
          range.optionCount,
        );
        const customColumns = range.columnCounts;
        if (customColumns && customColumns.length > 1 && !usingLocated) {
          // 异形分栏：按列切子区域分别采样。每列顶部对齐，行高按最多的一列，
          // 因此 5,5,5,1 的最后一题仍位于第 1 行，而不是被拉伸到整块高度。
          const maxRows = Math.max(...customColumns);
          const colWidth = blockRect.width / customColumns.length;
          let localOffset = 0;
          for (let column = 0; column < customColumns.length; column += 1) {
            const colCount = customColumns[column];
            const colRect = {
              x: blockRect.x + column * colWidth,
              y: blockRect.y,
              w: colWidth,
              h: blockRect.height,
            };
            const colDetected = core.omr.detectFromCanvas(
              canvas,
              colCount,
              range.optionCount,
              colRect,
              {
                layout: {
                  ...range.layout,
                  columns: 1,
                  rowsPerColumn: maxRows,
                },
                multiFlags: multiFlags.slice(localOffset, localOffset + colCount),
                locatedBoxes: undefined,
              },
            );
            (colDetected.detections || []).forEach((detection, localInColumn) => {
              const globalIndex =
                range.start - 1 + localOffset + localInColumn;
              if (globalIndex < 0 || globalIndex >= omr.questionCount) {
                return;
              }
              detections[globalIndex] = {
                ...detection,
                qid: String(globalIndex + 1),
              };
            });
            localOffset += colCount;
          }
          recognitionLogs.push(
            `${prefix}异形分栏采样（每列题量 ${customColumns.join(',')}）`,
          );
        } else {
          const blockLayout = {
            ...range.layout,
            columns: range.columns,
            rowsPerColumn: customColumns
              ? Math.max(...customColumns)
              : Math.max(1, Math.ceil(range.count / range.columns)),
          };
          const detected = core.omr.detectFromCanvas(
            canvas,
            range.count,
            range.optionCount,
            {
              x: blockRect.x,
              y: blockRect.y,
              w: blockRect.width,
              h: blockRect.height,
            },
            {
              layout: blockLayout,
              multiFlags,
              locatedBoxes: block.locatedBoxes ?? undefined,
            },
          );
          (detected.detections || []).forEach((detection, local) => {
            const globalIndex = range.start - 1 + local;
            if (globalIndex < 0 || globalIndex >= omr.questionCount) {
              return;
            }
            detections[globalIndex] = {
              ...detection,
              qid: String(globalIndex + 1),
            };
          });
          if (usingLocated) {
            recognitionLogs.push(`${prefix}使用视觉定位的选项框采样`);
          } else if (block.locatedBoxes) {
            recognitionLogs.push(`${prefix}定位框不完整，改用手动网格采样`);
          }
        }
      }
    }
    if (signal?.aborted) {
      throw Object.assign(new Error('已取消'), { code: 'ABORTED' });
    }
    const anyHandBlock = ranges.some((range) => range.mode === 'hand');
    const anyBubbleBlock = ranges.some((range) => range.mode === 'bubble');
    const finalDetections = Array.from(
      { length: omr.questionCount },
      (_, index) => {
        const detection = detections[index];
        return (
          detection ?? {
            qid: String(index + 1),
            answer: '',
            answers: [],
            status: '',
            confidence: 0,
            reason:
              anyHandBlock && !anyBubbleBlock
                ? '该题答案表未框选'
                : '该题填涂区未框选',
            scores: [],
            solidities: [],
          }
        );
      },
    );
    const engineResult = core.omr.buildOmrResult({
      sheetId: paper.id,
      name: paper.paperCode,
      pageCount: paper.pageCount,
      keyAnswers: parsed.answers,
      detections: finalDetections,
      points: omr.scores,
      rules: omr.rules,
      optionCount: omr.optionCount,
      identity: {
        studentId: identity?.studentId || '',
        studentName: identity?.name || '',
        grade: identity?.className || '',
        className: identity?.className || '',
      },
      failReason: '',
      layout,
    });
    // 支持非连续自定义客观题题号（如语文 1-3 选择、4-5 主观、6-7 选择）：
    // 将槽位顺序结果映射到各块声明的真实 questionNumbers，避免与主观题题号冲突。
    if (blocks.some((b) => Array.isArray(b.questionNumbers) && b.questionNumbers.length > 0)) {
      const customQids: string[] = [];
      let seqCursor = 1;
      for (const range of ranges) {
        const nums = range.block.questionNumbers;
        for (let local = 0; local < range.count; local += 1) {
          const custom = nums && nums[local] ? String(nums[local]).trim() : '';
          if (custom) {
            customQids.push(custom);
            const asNum = Number(custom);
            if (Number.isInteger(asNum) && asNum >= seqCursor) {
              seqCursor = asNum + 1;
            }
          } else {
            customQids.push(String(seqCursor++));
          }
        }
      }
      if (Array.isArray(engineResult.results)) {
        engineResult.results.forEach((item, idx) => {
          const mapped = customQids[idx];
          if (mapped && item && typeof item === 'object') {
            (item as unknown as Record<string, unknown>).qid = mapped;
            if ('id' in item) {
              (item as unknown as Record<string, unknown>).id = mapped;
            }
          }
        });
      }
    }
    engineResult.omrMode =
      anyHandBlock && anyBubbleBlock ? 'mixed' : anyHandBlock ? 'hand' : 'bubble';
    if (anyHandBlock || anyHandBox) {
      engineResult.handBoxes = handBoxes;
    }
    const logs: string[] = [];
    if (alignment) {
      engineResult.alignment = alignment;
      logs.push(...alignmentLogs);
    }
    logs.push(...recognitionLogs);
    const blockQuestionSum = ranges.reduce(
      (sum, range) => sum + range.count,
      0,
    );
    if (blockQuestionSum !== omr.questionCount) {
      logs.push(
        `机读块题量合计 ${blockQuestionSum} 题，与总题数 ${omr.questionCount} 不一致；未覆盖题目按 0 分计`,
      );
    }
    const missingKeyNotes = (parsed.missing ?? []).length
      ? `答案键缺少第 ${parsed.missing.join('、')} 题，将按 0 分计`
      : '';
    if (missingKeyNotes) {
      logs.push(missingKeyNotes);
    }
    if (logs.length) {
      engineResult.logs = [...logs, ...(engineResult.logs ?? [])];
    }
    return { engineResult, modelResult: mapOmrResult(engineResult) };
  }

  // -------------------------------------------------------------------------
  // Question-number detection (omr_qid)
  // -------------------------------------------------------------------------

  async detectQuestionNumbers(
    projectId: string,
    input: WenyanQidRegionInput,
  ): Promise<WenyanQidDetectionResult> {
    const configRow = await this.ensureConfigRow(projectId);
    const config = this.configFromRow(configRow);
    const paperId = String(input.paperId ?? '').trim();
    if (!paperId) {
      throw new Error('缺少答卷编号。');
    }
    const pageIndex = Number(input.pageIndex);
    if (!Number.isInteger(pageIndex) || pageIndex < 0) {
      throw new Error('页码无效。');
    }
    const rect = normalizeRegionRect(input);
    const papers = await this.projects.listProjectPapers(projectId);
    const paper = papers.find((item) => item.id === paperId);
    if (!paper) {
      throw new Error('答卷不存在，可能已被删除。');
    }
    const page = paper.originalPages.find((item) => item.pageIndex === pageIndex);
    if (!page) {
      throw new Error(`答卷 ${paper.paperCode} 缺少第 ${pageIndex + 1} 页图片。`);
    }
    const sourcePath = page.scannedPath || page.originalPath;
    if (!sourcePath) {
      throw new Error(`答卷 ${paper.paperCode} 第 ${pageIndex + 1} 页没有可用图片。`);
    }
    const imageDataUrl = await cropRegionToDataUrl(sourcePath, rect);
    const channel = buildWenyanChannel(this.registry, 'omr_qid', {
      passMode: config.passMode,
      recognitionEngine: config.recognitionEngine,
    }) as unknown as Record<string, unknown>;
    // Round 7: 题号识别带答卷/学生上下文（题号本身尚在识别中，不填题号）。
    channel.__neuromarkMeta = buildPaperUsageContext(
      paper,
      this.readRosterLink(projectId, paper.id)?.studentName,
    );
    const core = getWenyanCore() as unknown as WenyanCoreModules;
    let detected: { qids: Array<Record<string, unknown>>; raw?: string; demo?: boolean };
    const handle = operationRegistry.begin(
      (input as unknown as { operationId?: string })?.operationId,
    );
    try {
      detected = (await core.qidDetect.detectQids({
        channel,
        imageDataUrl,
        subMode: input.subMode === 'merge' ? 'merge' : 'split',
        ignoreRedInk: config.ignoreRedInk,
        signal: handle.signal,
      } as never)) as { qids: Array<Record<string, unknown>>; raw?: string; demo?: boolean };
    } catch (error) {
      if (
        handle.signal.aborted ||
        /已暂停|已停止|已取消|ABORTED|OPERATION_CANCELLED/i.test(errorText(error))
      ) {
        throw new OperationCancelledError('已暂停识别题号；已框选的题号区已保留，可重试');
      }
      throw new Error(`识别题号失败：${errorText(error)}`);
    } finally {
      handle.end();
    }
    let entries: Array<Record<string, unknown>> = [];
    try {
      entries = core.qidContext.resolveQidEntries({
        regionResults: [
          {
            source: 1,
            baseHint: String(input.baseHint ?? '').trim(),
            qids: detected.qids ?? [],
          },
        ],
      });
    } catch (error) {
      throw new Error(`题号上下文归并失败：${errorText(error)}`);
    }
    const qids: WenyanDetectedQid[] = entries
      .map((entry) => ({
        raw: String(entry.raw ?? '').trim(),
        base: String(entry.base ?? '').trim(),
        sub: String(entry.sub ?? '').trim(),
        score:
          entry.score === null || entry.score === undefined
            ? null
            : Number(entry.score),
        source: Number(entry.source) || 1,
        baseSource: entry.baseSource ? String(entry.baseSource) : '',
        pending: Boolean(entry.pending),
        isParent: Boolean(entry.isParent),
        conflict: entry.conflict ? String(entry.conflict) : '',
      }))
      .filter((entry) => Boolean(entry.raw));
    const notes: string[] = [];
    if (!qids.length) {
      notes.push('没有识别到题号。可以调整框选范围后重试，或手动添加题目。');
    } else {
      notes.push(`识别到 ${qids.length} 个题号；分值来自模型参考，可在添加前修改。`);
      const pendingCount = qids.filter((entry) => entry.pending).length;
      const conflictCount = qids.filter((entry) => entry.conflict).length;
      if (pendingCount) {
        notes.push(`有 ${pendingCount} 个裸小问缺少大题号，请补全题号后再勾选。`);
      }
      if (conflictCount) {
        notes.push(`有 ${conflictCount} 处题号与框选提示冲突，请核对。`);
      }
      if (detected.demo) {
        notes.push('当前为演示模式，未发起真实模型请求。');
      }
    }
    return {
      qids,
      raw: String(detected.raw ?? '').slice(0, 5000),
      notes,
    };
  }

  /**
   * 一次提交多个题号区：逐区裁剪并调用模型（最多 3 路并发），再统一归并题号。
   * 这样老师可以连续框完所有题号区后只点一次“识别题号”，而不是框一个调一次。
   */
  async detectQuestionNumbersBatch(
    projectId: string,
    input: WenyanQidBatchInput,
  ): Promise<WenyanQidDetectionResult> {
    const configRow = await this.ensureConfigRow(projectId);
    const config = this.configFromRow(configRow);
    const paperId = String(input?.paperId ?? '').trim();
    if (!paperId) {
      throw new Error('缺少答卷编号。');
    }
    const regions = Array.isArray(input?.regions) ? input.regions : [];
    if (!regions.length) {
      throw new Error('请先在答题卡上框选至少一个题号区域。');
    }
    if (regions.length > 24) {
      throw new Error('一次最多识别 24 个题号区域，请分页或分批框选。');
    }
    const papers = await this.projects.listProjectPapers(projectId);
    const paper = papers.find((item) => item.id === paperId);
    if (!paper) {
      throw new Error('答卷不存在，可能已被删除。');
    }
    const channel = buildWenyanChannel(this.registry, 'omr_qid', {
      passMode: config.passMode,
      recognitionEngine: config.recognitionEngine,
    }) as unknown as Record<string, unknown>;
    // Round 7: 批量题号识别带答卷/学生上下文（题号本身尚在识别中，不填题号）。
    channel.__neuromarkMeta = buildPaperUsageContext(
      paper,
      this.readRosterLink(projectId, paper.id)?.studentName,
    );
    const core = getWenyanCore() as unknown as WenyanCoreModules;
    const handle = operationRegistry.begin(
      (input as unknown as { operationId?: string })?.operationId,
    );
    const qidSignal = handle.signal;
    try {
    const rawParts: string[] = [];
    const failures: string[] = [];
    const regionResults: Array<{
      source: number;
      baseHint?: string;
      qids: Array<Record<string, unknown>>;
    }> = [];
    let anyDemo = false;
    const prepared = regions.map((region, index) => {
      const pageIndex = Number(region?.pageIndex);
      if (!Number.isInteger(pageIndex) || pageIndex < 0) {
        throw new Error(`第 ${index + 1} 个题号区页码无效。`);
      }
      const page = paper.originalPages.find(
        (item) => item.pageIndex === pageIndex,
      );
      const sourcePath = page?.originalPath || page?.scannedPath;
      if (!page || !sourcePath) {
        throw new Error(
          `答卷 ${paper.paperCode} 缺少第 ${pageIndex + 1} 页图片。`,
        );
      }
      return {
        index,
        region,
        pageIndex,
        sourcePath,
        rect: normalizeRegionRect(region),
        baseHint: String(region?.baseHint ?? '').trim(),
        subMode: region?.subMode === 'merge' ? ('merge' as const) : ('split' as const),
      };
    });
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < prepared.length) {
        const item = prepared[cursor];
        cursor += 1;
        try {
          const imageDataUrl = await cropRegionToDataUrl(
            item.sourcePath,
            item.rect,
          );
          if (qidSignal.aborted) {
            throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
          }
          const detected = (await core.qidDetect.detectQids({
            channel,
            imageDataUrl,
            subMode: item.subMode,
            ignoreRedInk: config.ignoreRedInk,
            signal: qidSignal,
          } as never)) as { qids: Array<Record<string, unknown>>; raw?: string; demo?: boolean };
          if (qidSignal.aborted) {
            throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
          }
          if (detected.demo) {
            anyDemo = true;
          }
          regionResults.push({
            source: item.index + 1,
            baseHint: item.baseHint,
            qids: detected.qids ?? [],
          });
          rawParts.push(
            `--- 题号区 ${item.index + 1}（第 ${item.pageIndex + 1} 页）---\n${String(detected.raw ?? '').slice(0, 2000)}`,
          );
        } catch (error) {
          if (qidSignal.aborted || /已暂停|已停止|已取消|ABORTED/i.test(errorText(error))) {
            throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
          }
          failures.push(`题号区 ${item.index + 1}：${errorText(error)}`);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(3, prepared.length) }, () => worker()),
    );
    if (qidSignal.aborted) {
      throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
    }
    if (!regionResults.length) {
      throw new Error(
        `识别题号失败：${failures.join('；') || '没有识别到可用题号'}`,
      );
    }
    regionResults.sort((left, right) => left.source - right.source);
    let entries: Array<Record<string, unknown>> = [];
    try {
      entries = core.qidContext.resolveQidEntries({ regionResults });
    } catch (error) {
      throw new Error(`题号上下文归并失败：${errorText(error)}`);
    }
    const qids: WenyanDetectedQid[] = entries
      .map((entry) => ({
        raw: String(entry.raw ?? '').trim(),
        base: String(entry.base ?? '').trim(),
        sub: String(entry.sub ?? '').trim(),
        score:
          entry.score === null || entry.score === undefined
            ? null
            : Number(entry.score),
        source: Number(entry.source) || 1,
        baseSource: entry.baseSource ? String(entry.baseSource) : '',
        pending: Boolean(entry.pending),
        isParent: Boolean(entry.isParent),
        conflict: entry.conflict ? String(entry.conflict) : '',
      }))
      .filter((entry) => Boolean(entry.raw));
    const notes: string[] = [];
    if (!qids.length) {
      notes.push('没有识别到题号。可以调整框选范围后重试，或手动添加题目。');
    } else {
      notes.push(
        `从 ${regionResults.length} 个题号区共识别到 ${qids.length} 个题号；分值来自模型参考，可在添加前修改。`,
      );
      const pendingCount = qids.filter((entry) => entry.pending).length;
      const conflictCount = qids.filter((entry) => entry.conflict).length;
      if (pendingCount) {
        notes.push(`有 ${pendingCount} 个裸小问缺少大题号，请补全题号后再勾选。`);
      }
      if (conflictCount) {
        notes.push(`有 ${conflictCount} 处题号与框选提示冲突，请核对。`);
      }
      if (anyDemo) {
        notes.push('当前为演示模式，未发起真实模型请求。');
      }
    }
    if (failures.length) {
      notes.push(...failures);
    }
    return {
      qids,
      raw: rawParts.join('\n\n').slice(0, 5000),
      notes,
    };
    } catch (error) {
      if (
        qidSignal.aborted ||
        /已暂停|已停止|已取消|ABORTED|OPERATION_CANCELLED/i.test(errorText(error))
      ) {
        throw new OperationCancelledError('已暂停识别题号；已框选的题号区已保留，可重试');
      }
      throw error;
    } finally {
      handle.end();
    }
  }

  // -------------------------------------------------------------------------
  // Regions
  // -------------------------------------------------------------------------

  private regionFromRow(row: WenyanRegionRow): WenyanRegion {
    return {
      id: row.id,
      projectId: row.projectId,
      paperId: row.paperId,
      pageIndex: row.pageIndex,
      kind: row.kind === 'identity' ? 'identity' : 'question',
      qid: row.qid,
      x: row.x,
      y: row.y,
      width: row.width,
      height: row.height,
      sortOrder: row.sortOrder,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private async listRegionRows(
    projectId: string,
    paperId?: string,
  ): Promise<WenyanRegionRow[]> {
    const db = getDatabase();
    const rows = db
      .select()
      .from(wenyanRegionsTable)
      .where(
        paperId
          ? and(
              eq(wenyanRegionsTable.projectId, projectId),
              eq(wenyanRegionsTable.paperId, paperId),
            )
          : eq(wenyanRegionsTable.projectId, projectId),
      )
      .orderBy(wenyanRegionsTable.sortOrder)
      .all();
    return rows;
  }

  async saveRegion(
    projectId: string,
    rawInput: WenyanRegionInput,
  ): Promise<WenyanWorkbenchState> {
    const configRow = await this.ensureConfigRow(projectId);
    const config = this.configFromRow(configRow);
    const kind = rawInput.kind === 'identity' ? 'identity' : 'question';
    const paperId = String(rawInput.paperId ?? '').trim();
    if (!paperId) {
      throw new Error('缺少答卷编号。');
    }
    const qid = kind === 'question' ? String(rawInput.qid ?? '').trim() : '';
    if (kind === 'question' && !qid) {
      throw new Error('请先为题目区域选择题号。');
    }
    if (kind === 'question' && !config.questions.some((q) => String(q.id) === qid)) {
      throw new Error(`题号「${qid}」不在当前题目配置中，请刷新后再框选。`);
    }
    const rect = normalizeRegionRect(rawInput);
    const pageIndex = Number(rawInput.pageIndex);
    if (!Number.isInteger(pageIndex) || pageIndex < 0) {
      throw new Error('页码无效。');
    }
    const papers = await this.projects.listProjectPapers(projectId);
    const paper = papers.find((item) => item.id === paperId);
    if (!paper) {
      throw new Error('答卷不存在，可能已被删除。');
    }
    if (pageIndex >= paper.pageCount) {
      throw new Error('页码超出该答卷的页数。');
    }

    const db = getDatabase();
    const existing = rawInput.id
      ? db
          .select()
          .from(wenyanRegionsTable)
          .where(
            and(
              eq(wenyanRegionsTable.id, rawInput.id),
              eq(wenyanRegionsTable.projectId, projectId),
            ),
          )
          .get()
      : null;
    if (rawInput.id && !existing) {
      throw new Error('要修改的框选区域不存在。');
    }

    const now = new Date().toISOString();
    let id = existing?.id ?? '';
    if (existing) {
      db.update(wenyanRegionsTable)
        .set({
          paperId,
          pageIndex,
          kind,
          qid,
          ...rect,
          updatedAt: now,
        })
        .where(eq(wenyanRegionsTable.id, existing.id))
        .run();
    } else {
      const samePaperRegions = await this.listRegionRows(projectId, paperId);
      if (kind === 'identity') {
        // One identity area per answer sheet: replace any previous one.
        for (const old of samePaperRegions.filter((row) => row.kind === 'identity')) {
          db.delete(wenyanRegionsTable)
            .where(eq(wenyanRegionsTable.id, old.id))
            .run();
        }
      }
      const maxOrder = samePaperRegions.reduce(
        (max, row) => Math.max(max, row.sortOrder),
        -1,
      );
      id = nanoid(14);
      db.insert(wenyanRegionsTable)
        .values({
          id,
          projectId,
          paperId,
          pageIndex,
          kind,
          qid,
          ...rect,
          sortOrder: maxOrder + 1,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }
    if (rawInput.applyToAll) {
      await this.copyRegionsToAllPapers(projectId, paperId);
    }
    return this.getState(projectId);
  }

  /**
   * 把源答卷的整套身份区/主观题区复制到全部其他答卷（替换目标答卷原有框选）。
   * 页面不足的目标答卷跳过超出页数的区域；区域按相同 sortOrder 写入，便于批量删除。
   */
  private async copyRegionsToAllPapers(
    projectId: string,
    sourcePaperId: string,
  ): Promise<void> {
    const papers = await this.projects.listProjectPapers(projectId);
    const sourcePaper = papers.find((paper) => paper.id === sourcePaperId);
    if (!sourcePaper) {
      throw new Error('源答卷不存在，可能已被删除。');
    }
    const sourceRegions = await this.listRegionRows(projectId, sourcePaperId);
    if (!sourceRegions.length) {
      throw new Error('当前答卷还没有框选区域，无法应用到全部答卷。');
    }
    const db = getDatabase();
    const now = new Date().toISOString();
    for (const paper of papers) {
      if (paper.id === sourcePaperId) {
        continue;
      }
      db.delete(wenyanRegionsTable)
        .where(
          and(
            eq(wenyanRegionsTable.projectId, projectId),
            eq(wenyanRegionsTable.paperId, paper.id),
          ),
        )
        .run();
      for (const region of sourceRegions) {
        if (region.pageIndex >= paper.pageCount) {
          continue;
        }
        db.insert(wenyanRegionsTable)
          .values({
            id: nanoid(14),
            projectId,
            paperId: paper.id,
            pageIndex: region.pageIndex,
            kind: region.kind,
            qid: region.qid,
            x: region.x,
            y: region.y,
            width: region.width,
            height: region.height,
            sortOrder: region.sortOrder,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }
    }
  }

  async applyRegionsToAll(
    projectId: string,
    input?: { sourcePaperId?: string },
  ): Promise<WenyanWorkbenchState> {
    await this.projects.getProjectById(projectId);
    const papers = await this.projects.listProjectPapers(projectId);
    if (!papers.length) {
      throw new Error('还没有答卷，请先导入答卷图片。');
    }
    const requested = String(input?.sourcePaperId ?? '').trim();
    let sourcePaperId = requested;
    if (sourcePaperId && !papers.some((paper) => paper.id === sourcePaperId)) {
      throw new Error('要应用的答卷不存在，可能已被删除。');
    }
    const allRows = await this.listRegionRows(projectId);
    if (!sourcePaperId) {
      const score = new Map<string, number>();
      for (const row of allRows) {
        score.set(row.paperId, (score.get(row.paperId) ?? 0) + 1);
      }
      const ranked = [...score.entries()].sort((left, right) => right[1] - left[1]);
      sourcePaperId = ranked[0]?.[0] ?? '';
    }
    if (!sourcePaperId) {
      throw new Error('还没有任何框选区域，请先在某份答卷上框选身份区或主观题区。');
    }
    await this.copyRegionsToAllPapers(projectId, sourcePaperId);
    return this.getState(projectId);
  }

  async deleteRegion(
    projectId: string,
    regionId: string,
    options?: { applyToAll?: boolean },
  ): Promise<WenyanWorkbenchState> {
    const db = getDatabase();
    const row = db
      .select()
      .from(wenyanRegionsTable)
      .where(
        and(
          eq(wenyanRegionsTable.id, regionId),
          eq(wenyanRegionsTable.projectId, projectId),
        ),
      )
      .get();
    if (!row) {
      throw new Error('框选区域不存在。');
    }
    if (options?.applyToAll) {
      // 复制到全部答卷时保留了相同的 kind/page/qid/sortOrder；按此删除同源区域。
      db.delete(wenyanRegionsTable)
        .where(
          and(
            eq(wenyanRegionsTable.projectId, projectId),
            eq(wenyanRegionsTable.kind, row.kind),
            eq(wenyanRegionsTable.pageIndex, row.pageIndex),
            eq(wenyanRegionsTable.qid, row.qid),
            eq(wenyanRegionsTable.sortOrder, row.sortOrder),
          ),
        )
        .run();
    } else {
      db.delete(wenyanRegionsTable)
        .where(eq(wenyanRegionsTable.id, regionId))
        .run();
    }
    return this.getState(projectId);
  }

  // -------------------------------------------------------------------------
  // Identity-area reading + fuzzy roster matching
  // -------------------------------------------------------------------------

  private async readActiveRoster(
    projectId: string,
  ): Promise<WenyanRosterStudent[]> {
    const db = getDatabase();
    const stateRow = db
      .select()
      .from(wenyanRosterProjectStateTable)
      .where(eq(wenyanRosterProjectStateTable.projectId, projectId))
      .get();
    if (!stateRow?.rosterId) {
      return [];
    }
    const row = db
      .select()
      .from(wenyanRostersTable)
      .where(eq(wenyanRostersTable.id, stateRow.rosterId))
      .get();
    return row ? rosterStudentsFromRow(row) : [];
  }

  private async buildIdentityReads(
    projectId: string,
  ): Promise<WenyanIdentityRead[]> {
    const db = getDatabase();
    const rows = db
      .select()
      .from(wenyanIdentityReadsTable)
      .where(eq(wenyanIdentityReadsTable.projectId, projectId))
      .all();
    const linkRows = db
      .select()
      .from(wenyanRosterLinksTable)
      .where(eq(wenyanRosterLinksTable.projectId, projectId))
      .all();
    const links = new Map(linkRows.map((row) => [row.paperId, row]));
    const roster = await this.readActiveRoster(projectId);
    return rows.map((row) => {
      const link = links.get(row.paperId);
      const match = matchIdentityToRoster(row, roster);
      const linked = Boolean(link);
      const sameAsMatch = linked && link?.studentId === match.matchedStudentId;
      return {
        paperId: row.paperId,
        pageIndex: row.pageIndex,
        rawText: row.rawText,
        studentId: row.studentId,
        studentName: row.studentName,
        className: row.className,
        source: row.source,
        status: linked ? '已关联' : match.status,
        matchKind: match.matchKind || (linked ? '名册' : ''),
        matchedStudentId: link?.studentId || match.matchedStudentId,
        matchedStudentName: link?.studentName || match.matchedStudentName,
        linked,
        // 已关联时只在人工关联对象与当前匹配一致时展示匹配依据，避免人工改绑后误导。
        reasons: sameAsMatch ? match.reasons || [] : [],
        updatedAt: row.updatedAt,
      };
    });
  }

  private async upsertRosterLink(
    projectId: string,
    paperId: string,
    student: WenyanRosterStudent,
    fallbackClassName: string,
  ): Promise<void> {
    const db = getDatabase();
    const now = new Date().toISOString();
    const existing = db
      .select()
      .from(wenyanRosterLinksTable)
      .where(
        and(
          eq(wenyanRosterLinksTable.projectId, projectId),
          eq(wenyanRosterLinksTable.paperId, paperId),
        ),
      )
      .get();
    const className = student.className || fallbackClassName;
    if (existing) {
      db.update(wenyanRosterLinksTable)
        .set({
          studentId: student.studentId,
          studentName: student.studentName,
          className,
          updatedAt: now,
        })
        .where(
          and(
            eq(wenyanRosterLinksTable.projectId, projectId),
            eq(wenyanRosterLinksTable.paperId, paperId),
          ),
        )
        .run();
    } else {
      db.insert(wenyanRosterLinksTable)
        .values({
          projectId,
          paperId,
          studentId: student.studentId,
          studentName: student.studentName,
          className,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }
    const existingResult = await this.projects
      .getResult(projectId, paperId)
      .catch(() => null);
    if (existingResult?.finalResult) {
      const finalResult: FinalResult = {
        ...existingResult.finalResult,
        studentInfo: {
          className,
          studentId: student.studentId,
          name: student.studentName,
        },
      };
      // 第十轮：身份关联不是人工复核，不设置 reviewedAt。
      await this.projects.saveFinalResult(projectId, paperId, finalResult, {
        reviewed: false,
      });
    }
  }

  private async withIdentityLock<T>(task: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.identityLock;
    this.identityLock = previous.then(() => gate);
    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  }

  private async recognizeIdentityImage(
    imageDataUrl: string,
    config: WenyanExamConfig,
    /** Round 7: 答卷/学生上下文（用量与模型监控）。 */
    usageMeta?: Record<string, unknown>,
    /** 第十轮：暂停/取消信号（云端请求立即中止；本地 OCR 返回后检查）。 */
    signal?: AbortSignal,
  ): Promise<{
    rawText: string;
    identity: {
      studentId: string;
      studentName: string;
      className: string;
    };
    source: 'local' | 'cloud';
  }> {
    const core = getWenyanCore() as unknown as WenyanCoreModules;
    // 真实答题卡常写“学号/准考证号”，也常出现“姓名：李小明班级：…”的连写；
    // 在交给上游 identityFromText 前做最小归一化，避免字段名差异导致整条身份丢失。
    const parseIdentity = (raw: string) => {
      const text = String(raw || '')
        .replace(/准考证号\s*[:：]?/g, '考号：')
        .replace(/学号\s*[:：]?/g, '考号：');
      const parsed = core.pipeline.identityFromText(text);
      const cleanName = rosterTrim(parsed?.studentName).replace(
        /(班级|年级|考号|学号|姓名)$/,
        '',
      );
      return {
        studentId: rosterTrim(parsed?.studentId),
        studentName: cleanName,
        className: rosterTrim(parsed?.className || parsed?.grade),
      };
    };
    const normalize = (raw: string, identity: ReturnType<typeof parseIdentity>) => ({
      rawText: String(raw || '').slice(0, 4000),
      identity,
    });
    let cloudError: unknown = null;
    if (signal?.aborted) {
      throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
    }
    if (config.recognitionEngine !== 'local') {
      try {
        const channel = buildWenyanChannel(this.registry, 'vision', {
          passMode: config.passMode,
          recognitionEngine: config.recognitionEngine,
        }) as unknown as Record<string, unknown>;
        const messages = core.prompts.buildIdentityPlainOcrMessages(
          imageDataUrl,
          config.ignoreRedInk,
        );
        const response = await core.llm.callChat(channel, messages, {
          timeoutMs: Number(channel.timeoutMs) || 90000,
          maxRetries: 0,
          logger: () => undefined,
          label: '单图抄录 身份信息',
          meta: usageMeta,
          ...(signal ? { signal } : {}),
        });
        if (signal?.aborted) {
          throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
        }
        const rawText = core.pipeline.normalizePlainTranscript(
          String(response?.content ?? ''),
        );
        const identity = parseIdentity(rawText);
        if (identity.studentId || identity.studentName || identity.className) {
          return { ...normalize(rawText, identity), source: 'cloud' };
        }
      } catch (error) {
        // 暂停/取消导致的云端中止：不再回退本地 OCR，直接把中止上抛。
        if (signal?.aborted || /已暂停|已取消|ABORTED/.test(errorText(error))) {
          throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
        }
        cloudError = error;
      }
    }
    if (signal?.aborted) {
      throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
    }
    try {
      // 本地 OCR 子进程不支持中途取消：单次耗时短，返回后立刻检查暂停信号。
      const out = await core.ocrLocal.ocrDataUrl(imageDataUrl);
      if (signal?.aborted) {
        throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
      }
      if (!out.ok) {
        throw new Error(out.message || '本地 OCR 不可用');
      }
      const rawText = (out.items ?? [])
        .map((item) => String(item?.text ?? ''))
        .filter(Boolean)
        .join(' ');
      const identity = parseIdentity(rawText);
      return { ...normalize(rawText, identity), source: 'local' };
    } catch (error) {
      if (signal?.aborted || /已暂停|已取消|ABORTED/.test(errorText(error))) {
        throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
      }
      if (cloudError) {
        throw new Error(
          `身份区识别失败：${errorText(cloudError)}；本地 OCR 也不可用（${errorText(error)}）`,
        );
      }
      throw new Error(`身份区识别失败：${errorText(error)}`);
    }
  }

  private async recognizeIdentityForPaper(
    projectId: string,
    paper: PaperRecord,
    config: WenyanExamConfig,
    roster: WenyanRosterStudent[],
    signal?: AbortSignal,
  ): Promise<{ status: string; linked: boolean }> {
    if (signal?.aborted) {
      throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
    }
    const rows = await this.listRegionRows(projectId, paper.id);
    const identityRegions = rows
      .filter((row) => row.kind === 'identity')
      .sort((left, right) => left.sortOrder - right.sortOrder);
    const region = identityRegions[identityRegions.length - 1];
    if (!region) {
      throw new Error('还没有框选身份区，请先在「名册」页签中框选身份区。');
    }
    const page = paper.originalPages.find(
      (item) => item.pageIndex === region.pageIndex,
    );
    const sourcePath = page?.originalPath || page?.scannedPath;
    if (!page || !sourcePath) {
      throw new Error(`答卷 ${paper.paperCode} 缺少身份区对应的页面图片。`);
    }
    const imageDataUrl = await cropRegionToDataUrl(sourcePath, {
      x: region.x,
      y: region.y,
      width: region.width,
      height: region.height,
    });
    if (signal?.aborted) {
      throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
    }
    const recognized = await this.recognizeIdentityImage(
      imageDataUrl,
      config,
      buildPaperUsageContext(
        paper,
        this.readRosterLink(projectId, paper.id)?.studentName,
      ),
      signal,
    );
    if (signal?.aborted) {
      throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
    }
    const match = matchIdentityToRoster(recognized.identity, roster);
    const db = getDatabase();
    const now = new Date().toISOString();
    const existingRead = db
      .select()
      .from(wenyanIdentityReadsTable)
      .where(
        and(
          eq(wenyanIdentityReadsTable.projectId, projectId),
          eq(wenyanIdentityReadsTable.paperId, paper.id),
        ),
      )
      .get();
    const readValues = {
      pageIndex: region.pageIndex,
      rawText: recognized.rawText,
      studentId: recognized.identity.studentId,
      studentName: recognized.identity.studentName,
      className: recognized.identity.className,
      source: recognized.source,
      updatedAt: now,
    };
    if (existingRead) {
      db.update(wenyanIdentityReadsTable)
        .set(readValues)
        .where(
          and(
            eq(wenyanIdentityReadsTable.projectId, projectId),
            eq(wenyanIdentityReadsTable.paperId, paper.id),
          ),
        )
        .run();
    } else {
      db.insert(wenyanIdentityReadsTable)
        .values({ projectId, paperId: paper.id, ...readValues })
        .run();
    }
    return this.withIdentityLock(async () => {
      const existingLink = this.readRosterLink(projectId, paper.id);
      let linked = Boolean(existingLink);
      let status = linked ? '已关联' : match.status;
      // 第十三轮：人工/已确认的名册关联永不被自动匹配覆盖；自动关联只补未关联的卷。
      if (!existingLink && match.autoLink && match.matchedStudentId) {
        const otherLinks = db
          .select()
          .from(wenyanRosterLinksTable)
          .where(eq(wenyanRosterLinksTable.projectId, projectId))
          .all();
        const claimedByOther = otherLinks.find(
          (link) =>
            link.paperId !== paper.id &&
            link.studentId === match.matchedStudentId,
        );
        if (claimedByOther) {
          if (!linked) {
            status = '需核对·该学号已关联其他答卷';
          }
        } else {
          const student = roster.find(
            (item) => item.studentId === match.matchedStudentId,
          );
          if (student) {
            await this.upsertRosterLink(
              projectId,
              paper.id,
              student,
              recognized.identity.className,
            );
            linked = true;
            status = '已关联';
          }
        }
      }
      return { status, linked };
    });
  }

  async recognizeIdentity(
    projectId: string,
    input: { paperId: string },
  ): Promise<WenyanWorkbenchState> {
    await this.projects.getProjectById(projectId);
    const configRow = await this.ensureConfigRow(projectId);
    const config = this.configFromRow(configRow);
    const paperId = String(input?.paperId ?? '').trim();
    if (!paperId) {
      throw new Error('缺少答卷编号。');
    }
    const papers = await this.projects.listProjectPapers(projectId);
    const paper = papers.find((item) => item.id === paperId);
    if (!paper) {
      throw new Error('答卷不存在，可能已被删除。');
    }
    const roster = await this.readActiveRoster(projectId);
    await this.recognizeIdentityForPaper(projectId, paper, config, roster);
    return this.getState(projectId);
  }

  // -------------------------------------------------------------------------
  // Rubric generation
  // -------------------------------------------------------------------------

  async generateReferenceAnswer(
    projectId: string,
    input: GenerateReferenceAnswerInput,
  ): Promise<GenerateReferenceAnswerResult> {
    await this.projects.getProjectById(projectId);
    if (!this.llmClient) {
      throw new Error('模型网关未初始化，无法生成参考答案。');
    }
    const snapshot = resolveAssistantSnapshot(this.registry);
    const handle = operationRegistry.begin(
      (input as unknown as { operationId?: string })?.operationId,
    );
    try {
      return await generateReferenceAnswerFromImages({
        llmClient: this.llmClient,
        snapshot,
        images: input?.images,
        imagePaths: input?.imagePaths,
        prompt: input?.prompt,
        // Round 7: 可选试卷/题目上下文（默认整卷生成 → 全 null，用量里标为全局）。
        paperId: input?.paperId ?? null,
        paperLabel: input?.paperLabel ?? null,
        questionId: input?.questionId ?? null,
        questionLabel: input?.questionLabel ?? null,
        // 长期阅卷记忆前缀：放 system content 最前（与批阅/讨论共享同一份可复用前缀）。
        teacherMemoryPrefix: getPromptMemoryPrefix(),
        signal: handle.signal,
      });
    } catch (error) {
      if (
        handle.signal.aborted ||
        /已暂停|已停止|已取消|ABORTED|OPERATION_CANCELLED/i.test(errorText(error))
      ) {
        throw new OperationCancelledError('已暂停本次生成');
      }
      throw error;
    } finally {
      handle.end();
    }
  }

  // -------------------------------------------------------------------------
  // Rubric discussion chatbot
  // -------------------------------------------------------------------------

  private rubricChatMessages(projectId: string): WenyanRubricChatMessage[] {
    const row = getDatabase()
      .select()
      .from(wenyanRubricChatsTable)
      .where(eq(wenyanRubricChatsTable.projectId, projectId))
      .get();
    if (!row) {
      return [];
    }
    const parsed = parseJson<WenyanRubricChatMessage[]>(row.messagesJson, []);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .filter(
        (item) =>
          item &&
          typeof item === 'object' &&
          (item.role === 'user' || item.role === 'assistant') &&
          typeof item.content === 'string',
      )
      .map((item) => ({
        id: String(item.id || nanoid(10)),
        role: item.role,
        content: String(item.content || ''),
        ...(Array.isArray(item.suggestions) && item.suggestions.length
          ? { suggestions: item.suggestions }
          : {}),
        createdAt: String(item.createdAt || new Date().toISOString()),
      }));
  }

  private saveRubricChatMessages(
    projectId: string,
    messages: WenyanRubricChatMessage[],
  ): void {
    const db = getDatabase();
    const now = new Date().toISOString();
    const existing = db
      .select()
      .from(wenyanRubricChatsTable)
      .where(eq(wenyanRubricChatsTable.projectId, projectId))
      .get();
    if (existing) {
      db.update(wenyanRubricChatsTable)
        .set({ messagesJson: JSON.stringify(messages), updatedAt: now })
        .where(eq(wenyanRubricChatsTable.projectId, projectId))
        .run();
    } else {
      db.insert(wenyanRubricChatsTable)
        .values({ projectId, messagesJson: JSON.stringify(messages), updatedAt: now })
        .run();
    }
  }

  async getRubricChat(projectId: string): Promise<WenyanRubricChatState> {
    await this.projects.getProjectById(projectId);
    return { projectId, messages: this.rubricChatMessages(projectId) };
  }

  /**
   * 抽样试阅结果摘要：把试阅答卷的逐题得分/作答/判分依据/问题压缩成文本，
   * 供评分细则 agent 根据试阅暴露的问题修改细则。
   */
  private async buildTrialReviewSummary(
    projectId: string,
    paperIds?: string[],
  ): Promise<string> {
    const ids = Array.from(
      new Set((paperIds ?? []).map((id) => String(id ?? '').trim())),
    )
      .filter(Boolean)
      .slice(0, 8);
    if (!ids.length) {
      return '';
    }
    const papers = await this.projects.listProjectPapers(projectId);
    const paperById = new Map(papers.map((paper) => [paper.id, paper]));
    const chunks: string[] = [];
    for (const paperId of ids) {
      const paper = paperById.get(paperId);
      const result = await this.projects
        .getResult(projectId, paperId)
        .catch(() => null);
      const final = result?.finalResult;
      if (!final || !Array.isArray(final.questionScores) || !final.questionScores.length) {
        chunks.push(`【试阅 ${paper?.paperCode ?? paperId}】尚未出分`);
        continue;
      }
      const info = [
        final.studentInfo?.className,
        final.studentInfo?.name,
        final.studentInfo?.studentId,
      ]
        .map((item) => String(item ?? '').trim())
        .filter(Boolean)
        .join(' / ');
      const total = final.questionScores.reduce(
        (sum, q) => sum + (Number(q.score) || 0),
        0,
      );
      const full = final.questionScores.reduce(
        (sum, q) => sum + (Number(q.maxScore) || 0),
        0,
      );
      const round2 = (value: number): number => Math.round(value * 100) / 100;
      const lines = [
        `【试阅 ${paper?.paperCode ?? paperId}${info ? ` · ${info}` : ''}】总分 ${round2(total)} / ${round2(full)}`,
      ];
      for (const q of final.questionScores) {
        const answer = String(q.studentAnswer ?? '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 100);
        const reason = String(q.reasoning ?? '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 140);
        const issues = Array.from(
          new Set([
            ...(Array.isArray(q.issues) ? q.issues : []),
            ...(q.teacherNote ? [`教师备注：${String(q.teacherNote)}`] : []),
            ...(q.edited ? ['已人工改判'] : []),
          ]),
        )
          .map((item) => String(item).trim())
          .filter(Boolean)
          .slice(0, 4)
          .join('；');
        lines.push(
          `- ${q.questionTitle || q.questionId}（题号 ${q.questionId}） ${round2(Number(q.score) || 0)}/${round2(Number(q.maxScore) || 0)}` +
            `${answer ? `｜作答：${answer}` : '｜作答：空'}` +
            `${issues ? `｜问题：${issues}` : ''}` +
            `${reason ? `｜依据：${reason}` : ''}`,
        );
      }
      chunks.push(lines.join('\n'));
      if (chunks.join('\n\n').length > 6500) {
        break;
      }
    }
    return chunks.join('\n\n');
  }

  async sendRubricChat(
    projectId: string,
    input: {
      message: string;
      samplePaperIds?: string[];
      attachments?: WenyanAssistantAttachment[];
      /** 第十轮：单次调用停止/暂停操作 ID。 */
      operationId?: string;
    },
  ): Promise<WenyanRubricChatSendResult> {
    const project = await this.projects.getProjectById(projectId);
    const message = String(input?.message ?? '').trim();
    const attachments = Array.isArray(input?.attachments)
      ? input.attachments
      : [];
    // 第八轮：允许“仅附件、不写文字”发送；两者都空才报错。
    if (!message && !attachments.length) {
      throw new Error('请先输入要讨论的内容，或添加至少一个附件。');
    }
    if (message.length > 6000) {
      throw new Error('单条讨论内容请控制在 6000 字以内。');
    }
    if (!this.llmClient) {
      throw new Error('模型网关未初始化，无法使用阅卷助手。');
    }
    const configRow = await this.ensureConfigRow(projectId);
    const config = this.configFromRow(configRow);
    const omr = this.getOmrConfig(projectId);
    // 第八轮：把完整项目上下文（考试配置/题目/材料映射/项目设置/机读摘要）注入
    // 阅卷助手 system prompt；模型据此输出 suggestions + edits。
    const projectContext = buildRubricChatProjectContext({
      project,
      config,
      omr,
    });
    const history = this.rubricChatMessages(projectId);
    const snapshot = resolveAssistantSnapshot(this.registry);
    const trialSummary = await this.buildTrialReviewSummary(
      projectId,
      input?.samplePaperIds,
    );
    // Round 7/8: 用量/监控上下文。阅卷助手是项目级调用（questionLabel 为语义标签
    // `评分细则讨论`）；若本次只带 1 份试阅样卷，则把该卷作为关联试卷，便于用量页
    // 按学生/试卷追溯；多份样卷或未带样卷时保持全局（paper 为 null）。
    let chatPaper: { paperId: string | null; paperLabel: string | null } = {
      paperId: null,
      paperLabel: null,
    };
    const sampleIds = (input?.samplePaperIds ?? [])
      .map((id) => String(id ?? '').trim())
      .filter(Boolean);
    if (sampleIds.length === 1) {
      try {
        const papers = await this.projects.listProjectPapers(projectId);
        const paper = papers.find(
          (item) => item.id === sampleIds[0] || item.paperCode === sampleIds[0],
        );
        if (paper) {
          chatPaper = {
            paperId: paper.id,
            paperLabel: paper.paperCode || paper.id,
          };
        }
      } catch {
        // 上下文只影响用量展示，读取失败不阻塞阅卷助手对话。
      }
    }
    const handle = operationRegistry.begin(input?.operationId);
    let generated: Awaited<ReturnType<typeof generateRubricChatReply>>;
    try {
      generated = await generateRubricChatReply({
        llmClient: this.llmClient,
        snapshot,
        config,
        projectContext,
        history,
        message,
        attachments,
        trialSummary,
        // 长期阅卷记忆前缀：放 system prompt 最前（在“你是阅流阅卷助手”之前）。
        teacherMemoryPrefix: getPromptMemoryPrefix(),
        ...chatPaper,
        questionLabel: '评分细则讨论',
        signal: handle.signal,
      });
    } catch (error) {
      if (
        handle.signal.aborted ||
        /已暂停|已停止|已取消|ABORTED|OPERATION_CANCELLED/i.test(errorText(error))
      ) {
        // 暂停/停止：不落库 user/assistant，不返回 edits；渲染层保留输入与附件后重发。
        throw new OperationCancelledError('已暂停本次生成');
      }
      throw error;
    } finally {
      handle.end();
    }
    const now = new Date().toISOString();
    // 附件不落库：用户消息只保留原消息 + `[附件：文件名…]`，不写入附件正文/base64。
    const userMessage: WenyanRubricChatMessage = {
      id: nanoid(12),
      role: 'user',
      content: buildAssistantVisibleText(message, attachments),
      createdAt: now,
    };
    const assistant: WenyanRubricChatMessage = {
      id: nanoid(12),
      role: 'assistant',
      content: generated.reply,
      ...(generated.suggestions?.length
        ? { suggestions: generated.suggestions }
        : {}),
      createdAt: new Date().toISOString(),
    };
    const messages = [...history, userMessage, assistant];
    this.saveRubricChatMessages(projectId, messages);
    // edits 只在本次结果里返回（不落库），由渲染层 Workbench 应用并保存。
    return { messages, assistant, edits: generated.edits ?? null };
  }

  async clearRubricChat(projectId: string): Promise<WenyanRubricChatState> {
    await this.projects.getProjectById(projectId);
    const db = getDatabase();
    db.delete(wenyanRubricChatsTable)
      .where(eq(wenyanRubricChatsTable.projectId, projectId))
      .run();
    return { projectId, messages: [] };
  }

  async generateRubrics(
    projectId: string,
    options: { operationId?: string } = {},
  ): Promise<WenyanWorkbenchState> {
    const configRow = await this.ensureConfigRow(projectId);
    const config = this.configFromRow(configRow);
    if (!config.questions.length) {
      throw new Error('请先添加至少一道题目，再生成评分细则。');
    }
    const questions = normalizeQuestions(config.questions);
    const referenceText =
      config.referenceText.trim() ||
      questions
        .map((q) => {
          const standard = String(q.standard ?? '').trim();
          return standard ? `【${q.label || q.id}】\n${standard}` : '';
        })
        .filter(Boolean)
        .join('\n\n');
    if (!referenceText.trim()) {
      throw new Error('请先填写参考答案原文，或在题目中填写标准答案，再生成细则。');
    }

    let channel: Record<string, unknown>;
    try {
      channel = buildWenyanChannel(this.registry, 'rubric_assistant', {
        passMode: config.passMode,
        recognitionEngine: config.recognitionEngine,
      }) as unknown as Record<string, unknown>;
    } catch (error) {
      if (/尚未配置|MODEL_ROLE_UNBOUND/.test(errorText(error))) {
        throw new Error(ASSISTANT_MODEL_UNBOUND_MESSAGE);
      }
      throw error;
    }
    const core = getWenyanCore() as unknown as WenyanCoreModules;
    let result: Array<Record<string, unknown>>;
    const handle = operationRegistry.begin(options?.operationId);
    try {
      const generated = (await core.reference.generateReferenceRubrics({
        channel,
        questions: JSON.parse(JSON.stringify(questions)) as WenyanQuestion[],
        referenceText,
        materials: config.materials,
        subject: config.subject,
        stage: config.stage,
        signal: handle.signal,
      } as never)) as { items: Array<Record<string, unknown>> };
      result = generated.items;
    } catch (error) {
      if (
        handle.signal.aborted ||
        /已暂停|已停止|已取消|ABORTED|OPERATION_CANCELLED/i.test(errorText(error))
      ) {
        throw new OperationCancelledError('已暂停生成评分细则；可再次点击继续');
      }
      throw new Error(`生成评分细则失败：${errorText(error)}`);
    } finally {
      handle.end();
    }

    const byQid = new Map(
      (result ?? []).map((item) => [String(item.qid ?? item.id ?? ''), item]),
    );
    let updatedCount = 0;
    const nextQuestions = config.questions.map((question) => {
      const item = byQid.get(String(question.id));
      if (!item) {
        return question;
      }
      const next: WenyanQuestion = { ...question };
      if (!String(next.standard ?? '').trim() && item.standard) {
        next.standard = String(item.standard).trim();
      }
      const rubricText = String(item.rubric ?? item.text ?? '').trim();
      if (rubricText) {
        next.rubric = { text: rubricText };
        updatedCount += 1;
      }
      return next;
    });
    if (!updatedCount) {
      throw new Error('模型没有返回可用的评分细则，请检查参考答案内容后重试。');
    }

    const input: WenyanExamConfigInput = {
      subject: config.subject,
      stage: config.stage,
      notes: config.notes,
      referenceText: config.referenceText,
      materials: config.materials,
      questions: normalizeQuestions(nextQuestions),
      confidenceThreshold: config.confidenceThreshold,
      rounding: config.rounding,
      ignoreRedInk: config.ignoreRedInk,
      recognitionEngine: config.recognitionEngine,
      passMode: config.passMode,
    };
    await this.persistConfig(projectId, input);
    return this.getState(projectId);
  }

  // -------------------------------------------------------------------------
  // Grading job persistence
  // -------------------------------------------------------------------------

  private jobFromRow(row: WenyanJobRow): WenyanGradingJob {
    const live = ACTIVE_JOB_STATUSES.has(row.status as WenyanJobStatus)
      ? this.tracker.getActiveSlotCounts()
      : slotArray(row.slotsJson);
    const pending = Math.max(0, row.total - row.completed - row.failed);
    return {
      id: row.id,
      projectId: row.projectId,
      kind: ((row.kind || 'grading') as WenyanJobKind),
      status: row.status as WenyanJobStatus,
      total: row.total,
      completed: row.completed,
      failed: row.failed,
      pending,
      progress: row.progress,
      currentPaperId: row.currentPaperId,
      currentPaperLabel: row.currentPaperLabel,
      summary: row.summary,
      logs: stringArray(row.logsJson),
      slots: live,
      pausedAt: row.pausedAt ?? null,
      interruptedAt: row.interruptedAt ?? null,
      errorCode: row.errorCode ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
    };
  }

  private readJobRow(jobId: string): WenyanJobRow | null {
    return (
      getDatabase()
        .select()
        .from(wenyanGradingJobsTable)
        .where(eq(wenyanGradingJobsTable.id, jobId))
        .get() ?? null
    );
  }

  private patchJob(jobId: string, patch: JobPatch): WenyanGradingJob | null {
    const db = getDatabase();
    const current = this.readJobRow(jobId);
    if (!current) {
      return null;
    }
    const now = new Date().toISOString();
    db.update(wenyanGradingJobsTable)
      .set({ ...patch, updatedAt: now })
      .where(eq(wenyanGradingJobsTable.id, jobId))
      .run();
    const job = this.jobFromRow(this.readJobRow(jobId)!);
    this.emit(job);
    return job;
  }

  private appendJobLog(jobId: string, message: unknown): void {
    const current = this.readJobRow(jobId);
    if (
      !current ||
      !UNFINISHED_JOB_STATUSES.has(current.status as WenyanJobStatus)
    ) {
      return;
    }
    const logs = stringArray(current.logsJson);
    logs.push(String(message ?? '').slice(0, 2000));
    const trimmed = logs.slice(-MAX_JOB_LOGS);
    this.patchJob(jobId, { logsJson: JSON.stringify(trimmed) });
  }

  private syncJobSlots(jobId: string): void {
    const current = this.readJobRow(jobId);
    if (!current || !ACTIVE_JOB_STATUSES.has(current.status as WenyanJobStatus)) {
      return;
    }
    const live = this.tracker.getActiveSlotCounts();
    const stored = slotArray(current.slotsJson);
    if (JSON.stringify(live) !== JSON.stringify(stored)) {
      this.patchJob(jobId, { slotsJson: JSON.stringify(live) });
    }
  }

  private updateProgress(
    jobId: string,
    completed: number,
    failed: number,
    total: number,
    extra: JobPatch = {},
  ): void {
    const processed = completed + failed;
    this.patchJob(jobId, {
      completed,
      failed,
      progress: total > 0 ? Math.min(1, processed / total) : 1,
      ...extra,
    });
  }

  private async activeJobRow(projectId: string): Promise<WenyanJobRow | null> {
    const rows = getDatabase()
      .select()
      .from(wenyanGradingJobsTable)
      .where(eq(wenyanGradingJobsTable.projectId, projectId))
      .orderBy(desc(wenyanGradingJobsTable.createdAt))
      .all();
    return (
      rows.find((row) =>
        ACTIVE_JOB_STATUSES.has(row.status as WenyanJobStatus),
      ) ?? null
    );
  }

  private resumableJobRow(projectId: string): WenyanJobRow | null {
    const rows = getDatabase()
      .select()
      .from(wenyanGradingJobsTable)
      .where(eq(wenyanGradingJobsTable.projectId, projectId))
      .orderBy(desc(wenyanGradingJobsTable.createdAt))
      .all();
    return (
      rows.find(
        (row) =>
          RESUMABLE_JOB_STATUSES.has(row.status as WenyanJobStatus) &&
          String(row.snapshotJson || '').trim() !== '{}' &&
          String(row.snapshotJson || '').trim() !== '',
      ) ?? null
    );
  }

  private unfinishedJobRow(projectId: string): WenyanJobRow | null {
    const rows = getDatabase()
      .select()
      .from(wenyanGradingJobsTable)
      .where(eq(wenyanGradingJobsTable.projectId, projectId))
      .orderBy(desc(wenyanGradingJobsTable.createdAt))
      .all();
    return (
      rows.find((row) =>
        UNFINISHED_JOB_STATUSES.has(row.status as WenyanJobStatus),
      ) ?? null
    );
  }

  private listTaskItems(
    jobId: string,
    order?: string[],
  ): WenyanJobItem[] {
    const rows = getDatabase()
      .select()
      .from(wenyanTaskItemsTable)
      .where(eq(wenyanTaskItemsTable.jobId, jobId))
      .all();
    const orderIndex = new Map((order ?? []).map((id, index) => [id, index]));
    const mapped = rows.map((row) => ({
      jobId: row.jobId,
      projectId: row.projectId,
      paperId: row.paperId,
      paperCode: row.paperCode,
      stage: row.stage as WenyanJobItemStage,
      status: row.status as WenyanJobItemStatus,
      attempt: row.attempt,
      error: row.error ?? null,
      updatedAt: row.updatedAt,
    }));
    if (orderIndex.size) {
      mapped.sort((left, right) => {
        const li = orderIndex.get(left.paperId) ?? Number.MAX_SAFE_INTEGER;
        const ri = orderIndex.get(right.paperId) ?? Number.MAX_SAFE_INTEGER;
        return li - ri || left.paperId.localeCompare(right.paperId);
      });
    } else {
      mapped.sort((left, right) => left.paperId.localeCompare(right.paperId));
    }
    return mapped;
  }

  private createTaskItems(
    jobId: string,
    projectId: string,
    targets: PaperRecord[],
    initialStage: WenyanJobItemStage,
  ): void {
    const db = getDatabase();
    const base = Date.now();
    targets.forEach((paper, index) => {
      const now = new Date(base + index).toISOString();
      db.insert(wenyanTaskItemsTable)
        .values({
          jobId,
          projectId,
          paperId: paper.id,
          paperCode: paper.paperCode,
          stage: initialStage,
          status: 'pending',
          attempt: 0,
          error: null,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    });
  }

  private patchTaskItem(
    jobId: string,
    paperId: string,
    patch: Partial<
      Pick<
        typeof wenyanTaskItemsTable.$inferInsert,
        'stage' | 'status' | 'attempt' | 'error'
      >
    >,
  ): void {
    getDatabase()
      .update(wenyanTaskItemsTable)
      .set({ ...patch, updatedAt: new Date().toISOString() })
      .where(
        and(
          eq(wenyanTaskItemsTable.jobId, jobId),
          eq(wenyanTaskItemsTable.paperId, paperId),
        ),
      )
      .run();
  }

  private refreshTaskCounts(
    jobId: string,
    extra: JobPatch = {},
  ): WenyanGradingJob | null {
    const items = this.listTaskItems(jobId);
    const total = items.length;
    const completed = items.filter((item) => item.status === 'completed').length;
    const failed = items.filter((item) => item.status === 'failed').length;
    const processed = completed + failed;
    return this.patchJob(jobId, {
      total,
      completed,
      failed,
      progress: total > 0 ? Math.min(1, processed / total) : 1,
      ...extra,
    });
  }

  // -------------------------------------------------------------------------
  // Sheet construction
  // -------------------------------------------------------------------------

  private async buildSheetData(
    paper: PaperRecord,
    config: WenyanExamConfig,
    allRegions: WenyanRegion[],
    signal: AbortSignal,
    /** Round 7: 名册姓名（供模型用量/监控的 paperLabel 补充；paperCode 已含姓名时不会重复）。 */
    studentName = '',
    /**
     * 第十四轮：已绑定名册时的权威身份。传入后跳过身份区裁剪与发图（消除冗余的
     * 裁剪 + CPU 视觉编码），并用名册学号/姓名/班级作为 sheet 的已知身份。
     */
    rosterIdentity?: {
      studentId?: string;
      studentName?: string;
      className?: string;
    } | null,
  ): Promise<{ sheet: Record<string, unknown>; questionRegions: WenyanRegion[]; identitySkipped: boolean }> {
    const paperRegions = allRegions
      .filter((region) => region.paperId === paper.id)
      .sort((left, right) => left.sortOrder - right.sortOrder);
    const qids = new Set(
      config.questions
        .filter((q) => !isManualQuestion(q))
        .map((q) => String(q.id)),
    );
    const warnings: string[] = [];
    const pageSource = (pageIndex: number): string => {
      const page = paper.originalPages.find((item) => item.pageIndex === pageIndex);
      if (!page) {
        throw new Error(`答卷 ${paper.paperCode} 缺少第 ${pageIndex + 1} 页图片。`);
      }
      const source = page.originalPath || page.scannedPath;
      if (!source) {
        throw new Error(`答卷 ${paper.paperCode} 第 ${pageIndex + 1} 页没有可用图片。`);
      }
      return source;
    };

    const linkedStudentId = rosterTrim(rosterIdentity?.studentId);
    const linkedStudentName = rosterTrim(rosterIdentity?.studentName);
    const linkedClassName = rosterTrim(rosterIdentity?.className);
    const identitySkipped = Boolean(
      rosterIdentity && (linkedStudentId || linkedStudentName),
    );
    const identityRegions = paperRegions
      .filter((region) => region.kind === 'identity')
      .sort((left, right) => left.sortOrder - right.sortOrder);
    let identityDataUrl = '';
    // 已绑定名册：不再裁剪/发送身份区图片；用名册身份作为 sheet 已知信息。
    if (!identitySkipped && identityRegions.length) {
      const identityRegion = identityRegions[identityRegions.length - 1];
      if (signal.aborted) {
        throw Object.assign(new Error('已取消'), { code: 'ABORTED' });
      }
      identityDataUrl = await cropRegionToDataUrl(
        pageSource(identityRegion.pageIndex),
        identityRegion,
      );
    }

    const validQuestionRegions: WenyanRegion[] = [];
    for (const region of paperRegions.filter((item) => item.kind === 'question')) {
      if (!qids.has(region.qid)) {
        warnings.push(`忽略未知题号区域「${region.qid || '未填'}」`);
        continue;
      }
      validQuestionRegions.push(region);
    }
    if (!validQuestionRegions.length) {
      throw new Error(
        `答卷 ${paper.paperCode} 还没有框选任何有效题目区域，请先完成框选。`,
      );
    }

    const regions: Array<Record<string, unknown>> = [];
    for (const region of validQuestionRegions) {
      if (signal.aborted) {
        throw Object.assign(new Error('已取消'), { code: 'ABORTED' });
      }
      const dataUrl = await cropRegionToDataUrl(
        pageSource(region.pageIndex),
        region,
      );
      regions.push({
        regionId: region.id,
        qid: region.qid,
        pageIndex: region.pageIndex,
        dataUrl,
      });
    }

    const sheet: Record<string, unknown> = {
      id: paper.id,
      name: paper.paperCode,
      pageCount: paper.pageCount,
      pageCountUsed: new Set(validQuestionRegions.map((r) => r.pageIndex)).size,
      columnMode: 'region',
      columnCount: regions.length,
      regions,
      identityDataUrl,
    };
    if (rosterTrim(studentName)) {
      sheet.studentName = rosterTrim(studentName);
    }
    if (linkedStudentId) {
      sheet.studentId = linkedStudentId;
    }
    if (linkedStudentName) {
      sheet.studentName = linkedStudentName;
    }
    if (linkedClassName) {
      sheet.className = linkedClassName;
    }
    if (warnings.length) {
      sheet.warnings = warnings;
    }
    return { sheet, questionRegions: validQuestionRegions, identitySkipped };
  }

  // -------------------------------------------------------------------------
  // Raw results
  // -------------------------------------------------------------------------

  private saveRawResult(
    projectId: string,
    paperId: string,
    status: 'completed' | 'failed' | 'recognized',
    result: WenyanSheetResult,
    errorMessage: string | null,
  ): void {
    const db = getDatabase();
    const now = new Date().toISOString();
    const existing = db
      .select()
      .from(wenyanRawResultsTable)
      .where(
        and(
          eq(wenyanRawResultsTable.projectId, projectId),
          eq(wenyanRawResultsTable.paperId, paperId),
        ),
      )
      .get();
    const resultJson = JSON.stringify(result);
    if (existing) {
      db.update(wenyanRawResultsTable)
        .set({ status, resultJson, errorMessage, updatedAt: now })
        .where(
          and(
            eq(wenyanRawResultsTable.projectId, projectId),
            eq(wenyanRawResultsTable.paperId, paperId),
          ),
        )
        .run();
    } else {
      db.insert(wenyanRawResultsTable)
        .values({
          projectId,
          paperId,
          status,
          resultJson,
          errorMessage,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }
  }

  private rawResultFromRow(row: WenyanRawRow): WenyanRawResult {
    return {
      projectId: row.projectId,
      paperId: row.paperId,
      status: row.status,
      result: parseJson<WenyanSheetResult>(row.resultJson, {
        sheetId: row.paperId,
        name: row.paperId,
        status: 'error',
        error: { code: 'BAD_RAW_RESULT', message: '原始结果无法读取' },
      }),
      errorMessage: row.errorMessage,
      updatedAt: row.updatedAt,
    };
  }

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  async getState(projectId: string): Promise<WenyanWorkbenchState> {
    const configRow = await this.ensureConfigRow(projectId);
    const db = getDatabase();
    const regions = (
      await this.listRegionRows(projectId)
    ).map((row) => this.regionFromRow(row));
    const rawRows = db
      .select()
      .from(wenyanRawResultsTable)
      .where(eq(wenyanRawResultsTable.projectId, projectId))
      .orderBy(desc(wenyanRawResultsTable.updatedAt))
      .all();
    const jobRows = db
      .select()
      .from(wenyanGradingJobsTable)
      .where(eq(wenyanGradingJobsTable.projectId, projectId))
      .orderBy(desc(wenyanGradingJobsTable.createdAt))
      .all();
    const omrResultRows = db
      .select()
      .from(wenyanOmrResultsTable)
      .where(eq(wenyanOmrResultsTable.projectId, projectId))
      .orderBy(desc(wenyanOmrResultsTable.updatedAt))
      .all();
    const activeRow = jobRows.find((row) =>
      ACTIVE_JOB_STATUSES.has(row.status as WenyanJobStatus),
    );
    const resumableRow =
      jobRows.find(
        (row) =>
          RESUMABLE_JOB_STATUSES.has(row.status as WenyanJobStatus) &&
          String(row.snapshotJson || '').trim() !== '{}' &&
          String(row.snapshotJson || '').trim() !== '',
      ) ?? null;
    const taskJobRow = activeRow ?? resumableRow;
    return {
      config: this.configFromRow(configRow),
      regions,
      identityReads: await this.buildIdentityReads(projectId),
      results: rawRows.map((row) => this.rawResultFromRow(row)),
      omr: this.getOmrConfig(projectId),
      alignStatus: currentAlignStatus(),
      roster: await this.buildRosterState(projectId),
      omrResults: omrResultRows.map((row) => ({
        projectId: row.projectId,
        paperId: row.paperId,
        status: row.status,
        result: parseJson<WenyanSheetResult>(row.rawJson, {
          sheetId: row.paperId,
          name: row.paperId,
          status: 'error',
          error: { code: 'BAD_OMR_RESULT', message: '机读原始结果无法读取' },
        }),
        errorMessage: row.errorMessage,
        updatedAt: row.updatedAt,
      })),
      activeJob: activeRow ? this.jobFromRow(activeRow) : null,
      resumableJob: resumableRow ? this.jobFromRow(resumableRow) : null,
      taskItems: taskJobRow
        ? this.listTaskItems(
            taskJobRow.id,
            parseJson<{ paperIds?: string[] }>(taskJobRow.snapshotJson, {})
              .paperIds,
          )
        : [],
      recentJobs: jobRows.slice(0, 6).map((row) => this.jobFromRow(row)),
    };
  }

  async getAnalytics(projectId: string): Promise<WenyanAnalytics> {
    const project = await this.projects.getProjectById(projectId);
    const state = await this.getState(projectId);
    const [results, papers] = await Promise.all([
      this.projects.listResults(projectId),
      this.projects.listProjectPapers(projectId),
    ]);
    // 统计口径来自「项目设置 → 统计口径」：每个项目单独保存在
    // project.settings.analytics，全局 app_settings 的 analytics 不再影响学情。
    const thresholds = normalizeAnalyticsThresholds(
      project.settings?.analytics,
    );
    const config = state.config;

    interface AnalyticsRow {
      qid: string;
      title: string;
      score: number;
      full: number;
      category: 'objective' | 'subjective';
    }
    interface AnalyticsEntry {
      paperId: string;
      total: number;
      full: number;
      objective: number;
      subjective: number;
      className: string;
      scores: AnalyticsRow[];
    }
    const entries: AnalyticsEntry[] = [];
    for (const result of results) {
      const final = result.finalResult;
      if (!final) continue;
      const scores = Array.isArray(final.questionScores)
        ? final.questionScores
        : [];
      const full = scores.reduce(
        (sum, item) => sum + (Number(item.maxScore) || 0),
        0,
      );
      const total = Number(final.totalScore);
      if (!Number.isFinite(total) || full <= 0) continue;
      let objective = 0;
      let subjective = 0;
      const rows: AnalyticsRow[] = scores.map((item) => {
        const isObjective = String(item.questionTitle ?? '').startsWith('机读第 ');
        const score = Number(item.score) || 0;
        const maxScore = Number(item.maxScore) || 0;
        if (isObjective) {
          objective += score;
        } else {
          subjective += score;
        }
        return {
          qid: String(item.questionId),
          title: String(item.questionTitle || item.questionId || ''),
          score,
          full: maxScore,
          category: isObjective ? 'objective' : 'subjective',
        };
      });
      entries.push({
        paperId: result.paperId,
        total,
        full,
        objective,
        subjective,
        className:
          String(final.studentInfo?.className ?? '').trim() || '未分班',
        scores: rows,
      });
    }

    const averageOf = (values: number[]): number =>
      values.length
        ? values.reduce((sum, value) => sum + value, 0) / values.length
        : 0;
    const count = entries.length;
    const totals = entries.map((entry) => entry.total);
    const summary: WenyanAnalyticsSummary = {
      count,
      excluded: Math.max(0, papers.length - count),
      absent: state.roster?.preview?.absent?.length ?? 0,
      average: roundAnalytics(averageOf(totals)),
      max: count ? roundAnalytics(Math.max(...totals)) : 0,
      min: count ? roundAnalytics(Math.min(...totals)) : 0,
      passRate: count
        ? roundAnalytics(
            entries.filter(
              (entry) => entry.total / entry.full >= thresholds.passLine,
            ).length / count,
          )
        : 0,
      excellentRate: count
        ? roundAnalytics(
            entries.filter(
              (entry) => entry.total / entry.full >= thresholds.excellentLine,
            ).length / count,
          )
        : 0,
    };

    const bucketMap = new Map<number, number>();
    for (const entry of entries) {
      const bucket = Math.round(entry.total);
      bucketMap.set(bucket, (bucketMap.get(bucket) ?? 0) + 1);
    }
    const scoreDistribution = [...bucketMap.entries()]
      .map(([score, bucketCount]) => ({ score, count: bucketCount }))
      .sort((left, right) => left.score - right.score);

    const classMap = new Map<string, AnalyticsEntry[]>();
    for (const entry of entries) {
      const list = classMap.get(entry.className) ?? [];
      list.push(entry);
      classMap.set(entry.className, list);
    }
    const classes: WenyanAnalyticsClass[] = [...classMap.entries()]
      .map(([className, list]) => {
        const classTotals = list.map((entry) => entry.total);
        const fullSum = list.reduce((sum, entry) => sum + entry.full, 0);
        return {
          className,
          count: list.length,
          average: roundAnalytics(averageOf(classTotals)),
          max: roundAnalytics(Math.max(...classTotals)),
          min: roundAnalytics(Math.min(...classTotals)),
          averageRate:
            fullSum > 0
              ? roundAnalytics(
                  list.reduce((sum, entry) => sum + entry.total, 0) / fullSum,
                )
              : 0,
          passRate: roundAnalytics(
            list.filter(
              (entry) => entry.total / entry.full >= thresholds.passLine,
            ).length / list.length,
          ),
          excellentRate: roundAnalytics(
            list.filter(
              (entry) => entry.total / entry.full >= thresholds.excellentLine,
            ).length / list.length,
          ),
          objectiveAverage: roundAnalytics(
            averageOf(list.map((entry) => entry.objective)),
          ),
          subjectiveAverage: roundAnalytics(
            averageOf(list.map((entry) => entry.subjective)),
          ),
        };
      })
      .sort((left, right) => left.className.localeCompare(right.className, 'zh-CN'));

    interface Sample {
      total: number;
      score: number;
      full: number;
    }
    const questionMap = new Map<
      string,
      {
        qid: string;
        title: string;
        category: 'objective' | 'subjective';
        samples: Sample[];
      }
    >();
    for (const entry of entries) {
      for (const row of entry.scores) {
        const key = `${row.category}:${row.qid}`;
        const item = questionMap.get(key) ?? {
          qid: row.qid,
          title: row.title,
          category: row.category,
          samples: [],
        };
        item.samples.push({
          total: entry.total,
          score: row.score,
          full: row.full,
        });
        if (!item.title && row.title) {
          item.title = row.title;
        }
        questionMap.set(key, item);
      }
    }
    const questionRows = [...questionMap.values()]
      .map((item) => {
        const samples = item.samples;
        const sampleCount = samples.length;
        const fullSum = samples.reduce((sum, sample) => sum + sample.full, 0);
        const got = samples.reduce((sum, sample) => sum + sample.score, 0);
        const difficulty = fullSum > 0 ? got / fullSum : 0;
        const sorted = [...samples].sort((left, right) => right.total - left.total);
        const groupSize = Math.max(1, Math.round(sampleCount * 0.27));
        let discrimination: number | null = null;
        if (
          sampleCount >= 2 &&
          sorted[groupSize - 1].total > sorted[sampleCount - groupSize].total
        ) {
          const rateOf = (group: Sample[]): number => {
            const full = group.reduce((sum, sample) => sum + sample.full, 0);
            return full > 0
              ? group.reduce((sum, sample) => sum + sample.score, 0) / full
              : 0;
          };
          discrimination = roundAnalytics(
            rateOf(sorted.slice(0, groupSize)) -
              rateOf(sorted.slice(sampleCount - groupSize)),
          );
        }
        return {
          qid: item.qid,
          title: item.title,
          category: item.category,
          count: sampleCount,
          average: roundAnalytics(sampleCount ? got / sampleCount : 0),
          fullScore: roundAnalytics(sampleCount ? fullSum / sampleCount : 0),
          difficulty: roundAnalytics(difficulty),
          discrimination,
          got: roundAnalytics(got),
          full: roundAnalytics(fullSum),
        };
      })
      .sort(
        (left, right) =>
          left.category.localeCompare(right.category) ||
          left.qid.localeCompare(right.qid, 'zh-CN', { numeric: true }),
      );
    const questions: WenyanAnalyticsQuestion[] = questionRows.map(
      ({ got: _got, full: _full, ...question }) => question,
    );

    return {
      projectId,
      generatedAt: new Date().toISOString(),
      thresholds,
      summary,
      scoreDistribution,
      classes,
      questions,
    };
  }

  // -------------------------------------------------------------------------
  // Grading
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Round 10: model task planning / snapshot / checkpoints / pause-resume
  // -------------------------------------------------------------------------

  private parseTaskSnapshot(row: WenyanJobRow): TaskSnapshot | null {
    const parsed = parseJson<TaskSnapshot | null>(row.snapshotJson, null);
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    if (
      !parsed.config ||
      !Array.isArray(parsed.regions) ||
      !parsed.omr ||
      !Array.isArray(parsed.paperIds)
    ) {
      return null;
    }
    return parsed;
  }

  private roleProfileIds(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const role of [
      'grader',
      'vision',
      'omr_qid',
      'rubric_assistant',
    ] as const) {
      try {
        const snapshot = this.registry.resolveRole(role);
        out[role] = [
          String(snapshot?.profile?.id ?? ''),
          String(snapshot?.provider?.id ?? ''),
          String(snapshot?.profile?.modelId ?? ''),
        ].join('|');
      } catch {
        // 未绑定的角色不写入；继续时由当前绑定重建。
      }
    }
    return out;
  }

  private async captureRosterSnapshot(projectId: string): Promise<TaskSnapshot['roster']> {
    const state = await this.buildRosterState(projectId);
    const linkRows = getDatabase()
      .select()
      .from(wenyanRosterLinksTable)
      .where(eq(wenyanRosterLinksTable.projectId, projectId))
      .all();
    return {
      rosterId: state.activeRosterId || '',
      students: state.students,
      links: linkRows.map((row) => ({
        paperId: row.paperId,
        studentId: row.studentId,
        studentName: row.studentName,
        className: row.className,
      })),
    };
  }

  private taskFingerprint(input: {
    config: WenyanExamConfig;
    regions: WenyanRegion[];
    omr: WenyanOmrConfig;
    roster: TaskSnapshot['roster'];
    memoryPrefix: string;
    roleProfileIds: Record<string, string>;
  }): TaskSnapshot['hashes'] {
    const regions = [...input.regions]
      .map((region) => ({
        paperId: region.paperId,
        pageIndex: region.pageIndex,
        kind: region.kind,
        qid: region.qid,
        x: region.x,
        y: region.y,
        width: region.width,
        height: region.height,
        sortOrder: region.sortOrder,
      }))
      .sort((left, right) => {
        return (
          left.paperId.localeCompare(right.paperId) ||
          left.kind.localeCompare(right.kind) ||
          left.qid.localeCompare(right.qid) ||
          left.sortOrder - right.sortOrder ||
          left.pageIndex - right.pageIndex
        );
      });
    return {
      config: stableHash({
        subject: input.config.subject,
        stage: input.config.stage,
        notes: input.config.notes,
        referenceText: input.config.referenceText,
        materials: input.config.materials,
        questions: input.config.questions,
        confidenceThreshold: input.config.confidenceThreshold,
        rounding: input.config.rounding,
        ignoreRedInk: input.config.ignoreRedInk,
        recognitionEngine: input.config.recognitionEngine,
        passMode: input.config.passMode,
      }),
      regions: stableHash(regions),
      omr: stableHash(input.omr),
      roster: stableHash(input.roster),
      memory: stableHash(input.memoryPrefix),
      model: stableHash(input.roleProfileIds),
    };
  }

  private async readTaskInputs(projectId: string): Promise<{
    project: ProjectMeta;
    config: WenyanExamConfig;
    regions: WenyanRegion[];
    omr: WenyanOmrConfig;
    papers: PaperRecord[];
  }> {
    const project = await this.projects.getProjectById(projectId);
    const configRow = await this.ensureConfigRow(projectId);
    const config = this.configFromRow(configRow);
    const regions = (await this.listRegionRows(projectId)).map((row) =>
      this.regionFromRow(row),
    );
    const omr = this.getOmrConfig(projectId);
    const papers = await this.projects.listProjectPapers(projectId);
    return { project, config, regions, omr, papers };
  }

  private async buildTaskSnapshot(input: {
    projectId: string;
    kind: WenyanJobKind;
    options: TaskSnapshot['options'];
    config: WenyanExamConfig;
    regions: WenyanRegion[];
    omr: WenyanOmrConfig;
    targetPapers: PaperRecord[];
    /** 当前项目全部答卷（缺省时按目标答卷集合处理）。 */
    projectPapers?: PaperRecord[];
    memoryPrefix?: string;
    roleProfileIds?: Record<string, string>;
  }): Promise<TaskSnapshot> {
    const roster = await this.captureRosterSnapshot(input.projectId);
    const memoryPrefix = input.memoryPrefix ?? getPromptMemoryPrefix();
    const roleProfileIds = input.roleProfileIds ?? this.roleProfileIds();
    const hashes = this.taskFingerprint({
      config: input.config,
      regions: input.regions,
      omr: input.omr,
      roster,
      memoryPrefix,
      roleProfileIds,
    });
    const paperCodes: Record<string, string> = {};
    for (const paper of input.targetPapers) {
      paperCodes[paper.id] = paper.paperCode;
    }
    return {
      version: 1,
      kind: input.kind,
      options: input.options,
      config: input.config,
      regions: input.regions,
      omr: input.omr,
      roster,
      paperIds: input.targetPapers.map((paper) => paper.id),
      projectPaperIds: (input.projectPapers ?? input.targetPapers).map(
        (paper) => paper.id,
      ),
      paperCodes,
      memoryPrefix,
      roleProfileIds,
      hashes,
      createdAt: new Date().toISOString(),
    };
  }

  private async planTask(
    kind: WenyanJobKind,
    options: TaskSnapshot['options'],
    inputs: {
      project: ProjectMeta;
      config: WenyanExamConfig;
      regions: WenyanRegion[];
      omr: WenyanOmrConfig;
      papers: PaperRecord[];
    },
  ): Promise<TaskPlan> {
    const { project, config, regions, omr, papers } = inputs;
    const requested = options.paperIds?.length
      ? new Set(options.paperIds)
      : null;
    if (kind === 'identity') {
      const roster = await this.readActiveRoster(project.id);
      if (!roster.length) {
        throw new Error('还没有选择学生名册，请先到「名册」导入并选择名册。');
      }
      const identityPaperIds = new Set(
        regions
          .filter((region) => region.kind === 'identity')
          .map((region) => region.paperId),
      );
      const targets = papers.filter((paper) =>
        requested ? requested.has(paper.id) : identityPaperIds.has(paper.id),
      );
      if (!targets.length) {
        throw new Error(
          '还没有答卷框选身份区。请先画身份区并“应用到全部答卷”，再批量识别身份。',
        );
      }
      return {
        kind,
        options: { ...options, paperIds: options.paperIds },
        targets,
        initialStage: 'identity',
        gradeOnly: false,
        omrOnly: false,
      };
    }
    if (kind === 'omr') {
      if (!omr.regions.length) {
        throw new Error(
          '还没有客观题区域：请先在「选择题批阅」专区框选填涂区或答案表区，再识别并批改。',
        );
      }
      const targets = papers.filter(
        (paper) => !requested || requested.has(paper.id),
      );
      if (!targets.length) {
        throw new Error('没有可批阅的答卷：请先导入答卷。');
      }
      return {
        kind,
        options: { ...options, omrOnly: true },
        targets,
        initialStage: 'pending',
        gradeOnly: false,
        omrOnly: true,
      };
    }
    // grading / trial
    const gradeOnly = Boolean(options.gradeOnly);
    const questions = normalizeQuestions(config.questions);
    const subjectiveRequested = questions.length > 0;
    const omrActive = Boolean(omr.enabled && omr.regions.length > 0);
    if (gradeOnly) {
      if (!subjectiveRequested) {
        throw new Error('还没有配置主观题，无法只补判分。');
      }
      const rawRows = getDatabase()
        .select()
        .from(wenyanRawResultsTable)
        .where(eq(wenyanRawResultsTable.projectId, project.id))
        .all();
      const rawReady = new Set<string>();
      for (const row of rawRows) {
        const raw = parseJson<WenyanSheetResult | null>(row.resultJson, null);
        if (raw && Array.isArray(raw.items) && raw.items.length) {
          rawReady.add(row.paperId);
        }
      }
      const targets = papers.filter(
        (paper) =>
          (!requested || requested.has(paper.id)) && rawReady.has(paper.id),
      );
      if (!targets.length) {
        throw new Error(
          '没有可补判分的答卷：还没有上一轮抄录，或所选答卷都已经判分完成。',
        );
      }
      return {
        kind,
        options: { ...options, gradeOnly: true },
        targets,
        initialStage: 'recognize',
        gradeOnly: true,
        omrOnly: false,
      };
    }
    if (omrActive && !requested && kind !== 'trial') {
      // 全量批阅同样受既有保护：启用对齐时校验引擎与模板（试阅只评主观题，不做机读，无需对齐）。
      const core = getWenyanCore() as unknown as WenyanCoreModules;
      if (omr.alignEnabled) {
        const alignStatus = core.align.getAlignStatus();
        if (!alignStatus.available) {
          throw new Error(
            `已启用模板对齐，但对齐引擎不可用：${alignStatus.reason || '请检查 align_engine.exe 是否就绪。'}`,
          );
        }
        if (!alignStatus.templateReady) {
          throw new Error(
            '已启用模板对齐，但还没有保存空白模板。请先到「机读卡」把一张空白答题卡的页面设为模板。',
          );
        }
      }
    }
    if (omrActive && subjectiveRequested) {
      const framedQids = new Set(
        regions
          .filter((region) => region.kind === 'question')
          .map((region) => String(region.qid)),
      );
      // 汇总真实的机读题号集合（优先使用各分区保存的非连续 questionNumbers，留空时再顺延）
      const omrQidList: string[] = [];
      const omrBlocks = Array.isArray(omr.regions) && omr.regions.length ? omr.regions : [];
      if (omrBlocks.length) {
        let seqCursor = 1;
        for (const block of omrBlocks) {
          const count = Math.max(1, Math.round(Number(block.questionCount) || 1));
          const nums = Array.isArray(block.questionNumbers) ? block.questionNumbers : [];
          for (let i = 0; i < count; i += 1) {
            const custom = nums[i] ? String(nums[i]).trim() : '';
            if (custom) {
              omrQidList.push(custom);
              const asNum = Number(custom);
              if (Number.isInteger(asNum) && asNum >= seqCursor) {
                seqCursor = asNum + 1;
              }
            } else {
              omrQidList.push(String(seqCursor++));
            }
          }
        }
      } else {
        for (let i = 1; i <= omr.questionCount; i += 1) {
          omrQidList.push(String(i));
        }
      }
      const omrQidSet = new Set(omrQidList);
      const overlaps = questions
        .filter((question) => framedQids.has(String(question.id)))
        .map((question) => String(question.id).trim())
        .filter((key) => omrQidSet.has(key));
      if (overlaps.length) {
        const unique = Array.from(new Set(overlaps)).sort((left, right) =>
          left.localeCompare(right, 'zh-CN', { numeric: true }),
        );
        const omrSummary =
          omrQidList.length <= 12
            ? omrQidList.join('、')
            : `${omrQidList[0]}…${omrQidList[omrQidList.length - 1]}（共 ${omrQidList.length} 题）`;
        throw new Error(
          `机读题号（${omrSummary}）与已框选的主观题号重叠：${unique.join('、')}。请调整已框选的题号，避免同一题重复计分。`,
        );
      }
    }
    const qids = new Set(questions.map((question) => String(question.id)));
    const hasValidSubjectiveRegion = (paper: PaperRecord): boolean =>
      regions.some(
        (region) =>
          region.paperId === paper.id &&
          region.kind === 'question' &&
          qids.has(region.qid),
      );
    let targets: PaperRecord[] = [];
    if (omrActive) {
      if (requested) {
        targets = papers.filter((paper) => requested.has(paper.id));
      } else {
        // 试阅/显式 paperIds 只处理指定答卷；全量批阅处理全部（含无主观题区的卷，仅机读/半阅）。
        targets = papers;
      }
      if (kind === 'trial' && !requested) {
        targets = papers.filter((paper) => hasValidSubjectiveRegion(paper));
      }
    } else if (requested) {
      targets = papers.filter(
        (paper) => requested.has(paper.id) && hasValidSubjectiveRegion(paper),
      );
    } else {
      targets = papers.filter(hasValidSubjectiveRegion);
    }
    if (!targets.length) {
      throw new Error(
        requested || omrActive
          ? omrActive
            ? '没有可批阅的答卷：请先导入答卷。'
            : '没有可批阅的答卷：请先为所选答卷框选至少一个题目区域。'
          : '没有可批阅的答卷：请先为答卷框选至少一个题目区域。',
      );
    }
    return {
      kind,
      options: { ...options },
      targets,
      initialStage: 'pending',
      gradeOnly: false,
      omrOnly: false,
    };
  }

  private resolveTaskSetup(
    snapshot: TaskSnapshot,
    project: ProjectMeta,
    papers: PaperRecord[],
    jobId = '',
  ): TaskRunSetup {
    const { kind, options, config, regions, omr } = snapshot;
    const byId = new Map(papers.map((paper) => [paper.id, paper]));
    const targetPapers = snapshot.paperIds
      .map((id) => byId.get(id))
      .filter((paper): paper is PaperRecord => Boolean(paper));
    const gradeOnly = Boolean(options.gradeOnly);
    const omrOnly = Boolean(options.omrOnly) || kind === 'omr';
    const questions = normalizeQuestions(config.questions);
    const subjectiveRequested =
      kind !== 'omr' && kind !== 'identity' && questions.length > 0;
    const omrActive =
      kind === 'omr' ||
      (kind !== 'identity' && Boolean(omr.enabled && omr.regions.length > 0));
    const qids = new Set(questions.map((question) => String(question.id)));
    const hasValidSubjectiveRegion = (paper: PaperRecord): boolean =>
      regions.some(
        (region) =>
          region.paperId === paper.id &&
          region.kind === 'question' &&
          qids.has(region.qid),
      );
    let needsSubjective = false;
    if (kind === 'grading' || kind === 'trial') {
      needsSubjective = gradeOnly
        ? true
        : subjectiveRequested && targetPapers.some(hasValidSubjectiveRegion);
    }
    let channel: Record<string, unknown> | null = null;
    let omrChannel: Record<string, unknown> | null = null;
    const questionChannels: TaskRunSetup['questionChannels'] = [];
    const questionOcrChannels: TaskRunSetup['questionOcrChannels'] = {};
    let globalVisionKey = 'cloud:default';
    if (needsSubjective) {
      channel = buildWenyanChannel(this.registry, 'grader', {
        passMode: config.passMode,
        recognitionEngine: config.recognitionEngine,
      }) as unknown as Record<string, unknown>;
      const recogMeta = (
        channel.recognition as
          | { model?: string; __neuromark?: { profileId?: string } }
          | undefined
      );
      globalVisionKey = recogMeta?.__neuromark?.profileId
        ? `profile:${recogMeta.__neuromark.profileId}`
        : recogMeta?.model
          ? `model:${recogMeta.model}`
          : 'cloud:default';

      const core = getWenyanCore() as unknown as WenyanCoreModules;
      const profileChanCache = new Map<string, Record<string, unknown>>();
      const getProfileChan = (
        profileId: string,
        role: 'grader' | 'vision',
      ): Record<string, unknown> => {
        const key = `${role}:${profileId}`;
        const hit = profileChanCache.get(key);
        if (hit) {
          return hit;
        }
        const built = buildWenyanChannelFromProfile(
          this.registry,
          profileId,
          role,
          {
            passMode: config.passMode,
            recognitionEngine: config.recognitionEngine,
          },
        ) as unknown as Record<string, unknown>;
        profileChanCache.set(key, built);
        return built;
      };

      for (const q of questions) {
        if (isManualQuestion(q)) {
          continue;
        }
        const qid = String(q.id || '').trim();
        const normQid = core.qid.normalizeQid(qid);
        if (!qid || !normQid) {
          continue;
        }
        const graderPid = String(q.graderProfileId || '').trim();
        if (graderPid) {
          const customChan = getProfileChan(graderPid, 'grader');
          const snap = (
            customChan.__neuromarkSnapshots as
              | { primary?: { profile?: { alias?: string; modelId?: string } } }
              | undefined
          )?.primary?.profile;
          questionChannels.push({
            qid,
            name: snap?.alias || snap?.modelId || graderPid,
            channel: customChan,
          });
        }
        const ocrPid = String(q.ocrProfileId || '').trim();
        if (ocrPid === LOCAL_OCR_PROFILE_SENTINEL) {
          questionOcrChannels[normQid] = { engine: 'local', label: '本地 PaddleOCR' };
        } else if (ocrPid) {
          const customOcr = getProfileChan(ocrPid, 'vision');
          const snap = (
            customOcr.__neuromarkSnapshots as
              | { primary?: { profile?: { alias?: string; modelId?: string } } }
              | undefined
          )?.primary?.profile;
          questionOcrChannels[normQid] = {
            engine: 'cloud',
            profileId: ocrPid,
            label: snap?.alias || snap?.modelId || ocrPid,
            channel: customOcr,
          };
        }
      }
    }
    // 试阅只评主观题、正式批阅默认复用已有机读，只有 OMR 专项/正式批阅补做机读才需要机读模型与对齐校验。
    if (
      !gradeOnly &&
      omrActive &&
      omrUsesHandMode(omr) &&
      (kind === 'omr' || kind === 'grading')
    ) {
      omrChannel = buildWenyanChannel(this.registry, 'omr_qid', {}) as unknown as Record<string, unknown>;
    }
    if (
      !gradeOnly &&
      omrActive &&
      omr.alignEnabled &&
      (kind === 'omr' || kind === 'grading')
    ) {
      const core = getWenyanCore() as unknown as WenyanCoreModules;
      const alignStatus = core.align.getAlignStatus();
      if (!alignStatus.available) {
        throw new Error(
          `已启用模板对齐，但对齐引擎不可用：${alignStatus.reason || '请检查 align_engine.exe 是否就绪。'}`,
        );
      }
      if (!alignStatus.templateReady) {
        throw new Error(
          '已启用模板对齐，但还没有保存空白模板。请先到「机读卡」把一张空白答题卡的页面设为模板。',
        );
      }
    }
    return {
      jobId,
      projectId: project.id,
      project,
      kind,
      options,
      snapshot,
      config,
      regions,
      omr,
      papers,
      targetPapers,
      omrActive,
      subjectiveRequested,
      needsSubjective,
      gradeOnly,
      channel,
      omrChannel,
      questionChannels,
      questionOcrChannels,
      globalVisionKey,
      anchorsByNormQid: {},
      memoryPrefix: snapshot.memoryPrefix || '',
    };
  }

  private taskKindLabel(kind: WenyanJobKind, gradeOnly = false): string {
    if (kind === 'identity') {
      return '身份识别';
    }
    if (kind === 'trial') {
      return '试阅';
    }
    // 仅客观题与完整批阅在日志/摘要中沿用“批阅”措辞，兼容既有验收与用户习惯；
    // 任务坞/页面上的 kind 标签由渲染层单独显示（选择题批改）。
    return gradeOnly ? '补判分' : '批阅';
  }

  /** 显式新任务会放弃未完成的可继续任务（历史保留），避免同一项目堆叠多个暂停任务。 */
  private supersedeResumableJobs(projectId: string): void {
    const db = getDatabase();
    const rows = db
      .select()
      .from(wenyanGradingJobsTable)
      .where(eq(wenyanGradingJobsTable.projectId, projectId))
      .all();
    const now = new Date().toISOString();
    for (const row of rows) {
      if (!RESUMABLE_JOB_STATUSES.has(row.status as WenyanJobStatus)) {
        continue;
      }
      this.patchJob(row.id, {
        status: 'cancelled',
        cancelRequested: false,
        pauseRequested: false,
        pausedAt: null,
        interruptedAt: null,
        summary: '已被新任务取代，未完成部分不再继续',
        slotsJson: '[]',
        currentPaperId: null,
        currentPaperLabel: null,
        finishedAt: now,
      });
    }
  }

  private async computeTaskChanges(
    snapshot: TaskSnapshot,
    inputs: {
      project: ProjectMeta;
      config: WenyanExamConfig;
      regions: WenyanRegion[];
      omr: WenyanOmrConfig;
      papers: PaperRecord[];
    },
  ): Promise<{ changed: WenyanTaskChanges; changedFields: string[] }> {
    const roster = await this.captureRosterSnapshot(inputs.project.id);
    const memoryPrefix = getPromptMemoryPrefix();
    const roleProfileIds = this.roleProfileIds();
    const hashes = this.taskFingerprint({
      config: inputs.config,
      regions: inputs.regions,
      omr: inputs.omr,
      roster,
      memoryPrefix,
      roleProfileIds,
    });
    const currentIds = new Set(inputs.papers.map((paper) => paper.id));
    // “新增答卷”以任务开始时项目内全部答卷为基线；只选了部分答卷的任务（试阅/单份/仅补判分）
    // 不会把未选中的旧卷误报成新增。旧快照没有 projectPaperIds 时退回目标集合。
    const knownIds = new Set(snapshot.projectPaperIds ?? snapshot.paperIds);
    const papersAdded = inputs.papers.filter(
      (paper) => !knownIds.has(paper.id),
    ).length;
    const papersRemoved = snapshot.paperIds.filter(
      (id) => !currentIds.has(id),
    ).length;
    // 身份识别任务本身会写入名册关联（wenyan_roster_links）；这属于任务产出，不是用户改名册。
    // 因此 identity 的名册变更只比较“当前名册 ID + 学生名单”，避免每次暂停后都误报名册变更。
    const rosterChanged =
      snapshot.kind === 'identity'
        ? stableHash({
            rosterId: roster.rosterId,
            students: roster.students,
          }) !==
          stableHash({
            rosterId: snapshot.roster?.rosterId ?? '',
            students: snapshot.roster?.students ?? [],
          })
        : hashes.roster !== snapshot.hashes.roster;
    const changed: WenyanTaskChanges = {
      config: hashes.config !== snapshot.hashes.config,
      regions: hashes.regions !== snapshot.hashes.regions,
      omr: hashes.omr !== snapshot.hashes.omr,
      roster: rosterChanged,
      memory: hashes.memory !== snapshot.hashes.memory,
      model: hashes.model !== snapshot.hashes.model,
      papersAdded,
      papersRemoved,
    };
    const relevant: Array<keyof Omit<WenyanTaskChanges, 'papersAdded' | 'papersRemoved'>> =
      snapshot.kind === 'identity'
        ? ['config', 'regions', 'roster', 'model']
        : snapshot.kind === 'omr'
          ? ['regions', 'omr', 'model']
          : ['config', 'regions', 'omr', 'roster', 'memory', 'model'];
    const changedFields: string[] = [];
    for (const key of relevant) {
      if (changed[key]) {
        // 身份识别不关心机读/记忆；未列入 relevant 的标记置为 false，避免弹窗误导。
        changedFields.push(key);
      }
    }
    if (snapshot.kind === 'identity') {
      changed.omr = false;
      changed.memory = false;
      changed.papersAdded = papersAdded;
    } else if (snapshot.kind === 'omr') {
      changed.config = false;
      changed.roster = false;
      changed.memory = false;
    }
    if (papersAdded > 0 || papersRemoved > 0) {
      changedFields.push('papers');
    }
    return { changed, changedFields };
  }

  /**
   * 继续前把“已写完成果但任务项还没标完成”的窗口补齐：
   * - 最终结果 updatedAt >= 任务 startedAt → completed；
   * - 原始抄录（recognized/completed）→ 至少 recognize；机读结果 → 至少 omr；
   * - 身份读数 → identity completed。
   */
  private async reconcileTaskArtifacts(
    jobId: string,
    snapshot: TaskSnapshot,
    jobStartedAt: string | null,
  ): Promise<void> {
    const startedAt = jobStartedAt || '';
    if (!startedAt) {
      return;
    }
    const items = this.listTaskItems(jobId, snapshot.paperIds);
    if (!items.length) {
      return;
    }
    const projectId = items[0].projectId;
    const db = getDatabase();
    const rawRows = db
      .select()
      .from(wenyanRawResultsTable)
      .where(eq(wenyanRawResultsTable.projectId, projectId))
      .all();
    const rawByPaper = new Map(rawRows.map((row) => [row.paperId, row]));
    const omrRows = db
      .select()
      .from(wenyanOmrResultsTable)
      .where(eq(wenyanOmrResultsTable.projectId, projectId))
      .all();
    const omrByPaper = new Map(omrRows.map((row) => [row.paperId, row]));
    const results = await this.projects.listResults(projectId).catch(() => []);
    const resultByPaper = new Map(results.map((row) => [row.paperId, row]));
    const reads = snapshot.kind === 'identity'
      ? await this.buildIdentityReads(projectId).catch(() => [])
      : [];
    const readByPaper = new Map(reads.map((row) => [row.paperId, row]));
    const stageRank: Record<WenyanJobItemStage, number> = {
      pending: 0,
      identity: 1,
      omr: 1,
      recognize: 2,
      grade: 3,
      done: 4,
    };
    const later = (
      current: WenyanJobItemStage,
      candidate: WenyanJobItemStage,
    ): WenyanJobItemStage =>
      stageRank[candidate] > stageRank[current] ? candidate : current;
    for (const item of items) {
      if (item.status === 'completed') {
        continue;
      }
      let stage = item.stage;
      let completed = false;
      if (snapshot.kind === 'identity') {
        const read = readByPaper.get(item.paperId);
        if (read && read.updatedAt >= startedAt) {
          stage = 'done';
          completed = true;
        }
      } else {
        const result = resultByPaper.get(item.paperId) as
          | (ResultRecord & { updatedAt?: string; reviewedAt?: string })
          | undefined;
        const resultAt = String(result?.updatedAt ?? result?.reviewedAt ?? '');
        if (result && resultAt && resultAt >= startedAt) {
          stage = 'done';
          completed = true;
        } else {
          const raw = rawByPaper.get(item.paperId);
          if (
            raw &&
            raw.updatedAt >= startedAt &&
            (raw.status === 'completed' || raw.status === 'recognized')
          ) {
            const rawResult = parseJson<WenyanSheetResult | null>(
              raw.resultJson,
              null,
            );
            if (rawResult && Array.isArray(rawResult.items) && rawResult.items.length) {
              stage = later(stage, 'recognize');
            }
          }
          const omr = omrByPaper.get(item.paperId);
          if (
            omr &&
            omr.updatedAt >= startedAt &&
            omr.status === 'completed'
          ) {
            stage = later(stage, 'omr');
          }
        }
      }
      if (completed) {
        this.patchTaskItem(jobId, item.paperId, {
          status: 'completed',
          stage: 'done',
          error: null,
        });
      } else if (stage !== item.stage || item.status === 'running') {
        this.patchTaskItem(jobId, item.paperId, {
          status: item.status === 'failed' ? 'failed' : 'pending',
          stage,
          error: item.status === 'failed' ? item.error : null,
        });
      }
    }
    this.refreshTaskCounts(jobId);
  }

  /** 删除目标中已不存在的答卷项（并同步 total）；返回剩余项数。 */
  private reconcileMissingItems(
    jobId: string,
    snapshot: TaskSnapshot,
    papers: PaperRecord[],
  ): number {
    const exists = new Set(papers.map((paper) => paper.id));
    const items = this.listTaskItems(jobId, snapshot.paperIds);
    const missing = items.filter((item) => !exists.has(item.paperId));
    if (!missing.length) {
      return items.length;
    }
    const db = getDatabase();
    for (const item of missing) {
      db.delete(wenyanTaskItemsTable)
        .where(
          and(
            eq(wenyanTaskItemsTable.jobId, jobId),
            eq(wenyanTaskItemsTable.paperId, item.paperId),
          ),
        )
        .run();
    }
    this.appendJobLog(
      jobId,
      `已跳过 ${missing.length} 份已删除/不存在的答卷：${missing
        .map((item) => item.paperCode || item.paperId)
        .join('、')}`,
    );
    this.refreshTaskCounts(jobId);
    return items.length - missing.length;
  }

  private abortReason(jobId: string, signal: AbortSignal): TaskAbortReason {
    const row = this.readJobRow(jobId);
    if (!row) {
      return 'cancel';
    }
    if (row.cancelRequested) {
      return 'cancel';
    }
    if (row.pauseRequested && signal.aborted) {
      return 'pause';
    }
    return 'none';
  }

  private isAbortError(error: unknown, signal: AbortSignal): boolean {
    if (signal.aborted) {
      return true;
    }
    if (!error || typeof error !== 'object') {
      return false;
    }
    const anyError = error as { code?: unknown; name?: unknown; message?: unknown };
    return (
      anyError.code === 'ABORTED' ||
      anyError.code === 'PAUSED' ||
      anyError.name === 'AbortError' ||
      /已暂停|已取消|已停止|aborted/i.test(String(anyError.message ?? ''))
    );
  }

  private async waitForTaskTerminal(
    jobId: string,
    timeoutMs = 10 * 60 * 1000,
  ): Promise<WenyanGradingJob> {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const row = this.readJobRow(jobId);
      if (!row) {
        throw new Error('任务不存在。');
      }
      if (!ACTIVE_JOB_STATUSES.has(row.status as WenyanJobStatus)) {
        return this.jobFromRow(row);
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error('等待任务结束超时。');
  }

  // -------------------------------------------------------------------------
  // Round 10: task start / pause / resume / cancel
  // -------------------------------------------------------------------------

  async startGrading(
    projectId: string,
    options: {
      paperIds?: string[];
      gradeOnly?: boolean;
      omrOnly?: boolean;
      forceOcr?: boolean;
      kind?: 'grading' | 'trial';
    } = {},
  ): Promise<WenyanGradingJob> {
    const project = await this.projects.getProjectById(projectId);
    const active = await this.activeJobRow(projectId);
    if (active) {
      throw new Error('当前考试已有正在进行的阅卷任务，请等待完成或先暂停/取消。');
    }
    const inputs = await this.readTaskInputs(projectId);
    const kind: WenyanJobKind = options.omrOnly
      ? 'omr'
      : options.kind === 'trial'
        ? 'trial'
        : 'grading';
    const planOptions: TaskSnapshot['options'] = {
      paperIds: options.paperIds,
      gradeOnly: Boolean(options.gradeOnly),
      omrOnly: Boolean(options.omrOnly) || kind === 'omr',
      forceOcr: Boolean(options.forceOcr),
    };
    const plan = await this.planTask(kind, planOptions, inputs);
    const memoryPrefix = getPromptMemoryPrefix();
    const roleProfileIds = this.roleProfileIds();
    const snapshot = await this.buildTaskSnapshot({
      projectId,
      kind,
      options: planOptions,
      config: inputs.config,
      regions: inputs.regions,
      omr: inputs.omr,
      targetPapers: plan.targets,
      projectPapers: inputs.papers,
      memoryPrefix,
      roleProfileIds,
    });
    // 先建 runs setup 校验模型/对齐/模板；失败时不产生任务、不放弃旧任务。
    this.resolveTaskSetup(snapshot, project, inputs.papers);
    this.supersedeResumableJobs(projectId);
    const jobId = nanoid(14);
    const now = new Date().toISOString();
    const label = this.taskKindLabel(kind, plan.gradeOnly);
    const logs = [
      `${kind === 'grading' && !plan.gradeOnly ? '开始批阅' : `开始${label}`}：共 ${plan.targets.length} 份答卷，并发 ${Math.max(1, Math.min(8, Number(project.settings?.gradingConcurrency) || 1))}${snapshot.omr.enabled && snapshot.omr.regions.length ? `；机读 ${snapshot.omr.questionCount} 题` : ''}${plan.kind !== 'omr' && normalizeQuestions(inputs.config.questions).length ? '；含主观题' : ''}`,
      `已注入长期阅卷记忆（可复用前缀，${memoryPrefix ? 1 : 0} 篇）`,
    ];
    const summary =
      plan.gradeOnly
        ? `正在补判分 ${plan.targets.length} 份答卷`
        : `正在${label} ${plan.targets.length} 份答卷${snapshot.omr.enabled && snapshot.omr.regions.length ? '（含机读）' : ''}`;
    getDatabase()
      .insert(wenyanGradingJobsTable)
      .values({
        id: jobId,
        projectId,
        kind,
        status: 'running',
        total: plan.targets.length,
        completed: 0,
        failed: 0,
        progress: 0,
        currentPaperId: null,
        currentPaperLabel: null,
        summary,
        logsJson: JSON.stringify(logs),
        slotsJson: '[]',
        cancelRequested: false,
        pauseRequested: false,
        pausedAt: null,
        interruptedAt: null,
        errorCode: null,
        snapshotJson: JSON.stringify(snapshot),
        optionsJson: JSON.stringify(planOptions),
        createdAt: now,
        updatedAt: now,
        startedAt: now,
        finishedAt: null,
      })
      .run();
    this.createTaskItems(jobId, projectId, plan.targets, plan.initialStage);
    const controller = new AbortController();
    this.controllers.set(jobId, controller);
    const initial = this.jobFromRow(this.readJobRow(jobId)!);
    this.emit(initial);
    void this.runTask(jobId).catch((error) =>
      this.handleTaskRunnerFailure(jobId, error),
    );
    return initial;
  }

  async startIdentityTask(
    projectId: string,
    input: { paperIds?: string[] } = {},
  ): Promise<WenyanGradingJob> {
    const project = await this.projects.getProjectById(projectId);
    const active = await this.activeJobRow(projectId);
    if (active) {
      throw new Error('当前考试已有正在进行的阅卷/识别任务，请等待完成或先暂停/取消。');
    }
    const inputs = await this.readTaskInputs(projectId);
    const planOptions: TaskSnapshot['options'] = {
      paperIds: input?.paperIds,
    };
    const plan = await this.planTask('identity', planOptions, inputs);
    const memoryPrefix = getPromptMemoryPrefix();
    const roleProfileIds = this.roleProfileIds();
    const snapshot = await this.buildTaskSnapshot({
      projectId,
      kind: 'identity',
      options: planOptions,
      config: inputs.config,
      regions: inputs.regions,
      omr: inputs.omr,
      targetPapers: plan.targets,
      projectPapers: inputs.papers,
      memoryPrefix,
      roleProfileIds,
    });
    this.resolveTaskSetup(snapshot, project, inputs.papers);
    this.supersedeResumableJobs(projectId);
    const jobId = nanoid(14);
    const now = new Date().toISOString();
    const summary = `正在识别身份 ${plan.targets.length} 份答卷`;
    getDatabase()
      .insert(wenyanGradingJobsTable)
      .values({
        id: jobId,
        projectId,
        kind: 'identity',
        status: 'running',
        total: plan.targets.length,
        completed: 0,
        failed: 0,
        progress: 0,
        currentPaperId: null,
        currentPaperLabel: null,
        summary,
        logsJson: JSON.stringify([
          `开始识别身份：共 ${plan.targets.length} 份答卷（并发 3；本地 OCR + 名册模糊匹配）`,
        ]),
        slotsJson: '[]',
        cancelRequested: false,
        pauseRequested: false,
        pausedAt: null,
        interruptedAt: null,
        errorCode: null,
        snapshotJson: JSON.stringify(snapshot),
        optionsJson: JSON.stringify(planOptions),
        createdAt: now,
        updatedAt: now,
        startedAt: now,
        finishedAt: null,
      })
      .run();
    this.createTaskItems(jobId, projectId, plan.targets, plan.initialStage);
    const controller = new AbortController();
    this.controllers.set(jobId, controller);
    const initial = this.jobFromRow(this.readJobRow(jobId)!);
    this.emit(initial);
    void this.runTask(jobId).catch((error) =>
      this.handleTaskRunnerFailure(jobId, error),
    );
    return initial;
  }

  async pauseTask(
    projectId: string,
    jobId: string,
    options: { mode?: 'now' | 'after-current' } = {},
  ): Promise<WenyanGradingJob> {
    const row = this.readJobRow(jobId);
    if (!row || row.projectId !== projectId) {
      throw new Error('任务不存在。');
    }
    if (RESUMABLE_JOB_STATUSES.has(row.status as WenyanJobStatus)) {
      return this.jobFromRow(row);
    }
    if (!ACTIVE_JOB_STATUSES.has(row.status as WenyanJobStatus)) {
      throw new Error('任务已结束，无法暂停。');
    }
    if (row.cancelRequested || row.status === 'cancelling') {
      throw new Error('任务正在取消，无法暂停。');
    }
    const mode = options.mode === 'after-current' ? 'after-current' : 'now';
    if (row.status === 'pausing' && row.pauseRequested) {
      return this.jobFromRow(row);
    }
    this.patchJob(jobId, {
      status: 'pausing',
      pauseRequested: true,
      summary:
        mode === 'after-current'
          ? '完成当前份后暂停…'
          : '正在暂停…',
    });
    this.appendJobLog(
      jobId,
      mode === 'after-current'
        ? '收到暂停请求：完成当前份并落盘后暂停（不再领取新答卷）'
        : '收到暂停请求：中止在途模型请求，保留已完成/检查点，不领取新答卷',
    );
    const controller = this.controllers.get(jobId);
    if (!controller) {
      // 没有活动控制器（极端情况：进程内状态丢失）：直接落到可继续态。
      this.patchJob(jobId, {
        status: 'paused',
        pauseRequested: false,
        pausedAt: new Date().toISOString(),
        summary: '已暂停',
        currentPaperId: null,
        currentPaperLabel: null,
        slotsJson: '[]',
      });
      return this.jobFromRow(this.readJobRow(jobId)!);
    }
    if (mode === 'now') {
      controller.abort(Object.assign(new Error('已暂停'), { code: 'PAUSED' }));
    }
    return this.jobFromRow(this.readJobRow(jobId)!);
  }

  async resumeTask(
    projectId: string,
    jobId: string,
    options: { mode?: 'snapshot' | 'regrade'; forceOcr?: boolean } = {},
  ): Promise<WenyanGradingJob> {
    const row = this.readJobRow(jobId);
    if (!row || row.projectId !== projectId) {
      throw new Error('任务不存在。');
    }
    if (ACTIVE_JOB_STATUSES.has(row.status as WenyanJobStatus)) {
      throw new Error('任务正在进行中，无需继续。');
    }
    if (!RESUMABLE_JOB_STATUSES.has(row.status as WenyanJobStatus)) {
      throw new Error('该任务当前状态不可继续；请重新开始任务。');
    }
    const project = await this.projects.getProjectById(projectId);
    if (options.mode === 'regrade') {
      return this.regradeTask(row, project, {
        forceOcr: Boolean(options.forceOcr),
      });
    }
    const snapshot = this.parseTaskSnapshot(row);
    if (!snapshot) {
      throw new Error('该任务缺少任务快照，无法继续；请重新开始任务。');
    }
    const papers = await this.projects.listProjectPapers(projectId);
    this.reconcileMissingItems(jobId, snapshot, papers);
    // 校验当前模型/模板仍可用；失败时保持原可继续状态，不破坏检查点。
    this.resolveTaskSetup(snapshot, project, papers);
    await this.reconcileTaskArtifacts(jobId, snapshot, row.startedAt ?? row.createdAt);
    const items = this.listTaskItems(jobId, snapshot.paperIds);
    const db = getDatabase();
    const now = new Date().toISOString();
    for (const item of items) {
      if (item.status === 'failed' || item.status === 'running') {
        this.patchTaskItem(jobId, item.paperId, {
          status: 'pending',
          error: null,
        });
      }
    }
    const refreshed = this.refreshTaskCounts(jobId);
    const completed = refreshed?.completed ?? 0;
    const failed = refreshed?.failed ?? 0;
    const pending = refreshed?.pending ?? 0;
    if (pending === 0 && failed === 0) {
      const finalStatus: WenyanJobStatus =
        completed > 0 ? 'completed' : 'failed';
      this.patchJob(jobId, {
        status: finalStatus,
        summary:
          finalStatus === 'completed'
            ? `${this.taskKindLabel(snapshot.kind, Boolean(snapshot.options.gradeOnly))}完成：共 ${completed} 份答卷`
            : '没有可继续的答卷',
        progress: 1,
        currentPaperId: null,
        currentPaperLabel: null,
        slotsJson: '[]',
        pauseRequested: false,
        cancelRequested: false,
        pausedAt: null,
        interruptedAt: null,
        finishedAt: new Date().toISOString(),
      });
      return this.jobFromRow(this.readJobRow(jobId)!);
    }
    const controller = new AbortController();
    this.controllers.set(jobId, controller);
    this.patchJob(jobId, {
      status: 'running',
      pauseRequested: false,
      cancelRequested: false,
      pausedAt: null,
      interruptedAt: null,
      errorCode: null,
      finishedAt: null,
      currentPaperId: null,
      currentPaperLabel: null,
      slotsJson: '[]',
      summary: `继续${this.taskKindLabel(snapshot.kind, Boolean(snapshot.options.gradeOnly))}：已完成 ${completed} 份，剩余 ${pending} 份`,
    });
    this.appendJobLog(
      jobId,
      `继续任务（沿用任务开始时的配置/区域/机读/名册快照）：已完成 ${completed} 份，待续 ${pending} 份${failed ? `（失败 ${failed} 份将重试）` : ''}`,
    );
    const current = this.jobFromRow(this.readJobRow(jobId)!);
    this.emit(current);
    void this.runTask(jobId).catch((error) =>
      this.handleTaskRunnerFailure(jobId, error),
    );
    return current;
  }

  private async regradeTask(
    row: WenyanJobRow,
    project: ProjectMeta,
    regradeOptions: { forceOcr?: boolean } = {},
  ): Promise<WenyanGradingJob> {
    const projectId = row.projectId;
    const jobId = row.id;
    const kind = (row.kind || 'grading') as WenyanJobKind;
    const oldOptions = parseJson<TaskSnapshot['options']>(row.optionsJson, {});
    const inputs = await this.readTaskInputs(projectId);
    // 身份识别“重新批阅全部”按当前全部有身份区的答卷（包含新导入的）；试阅沿用原样本集合。
    const planOptions: TaskSnapshot['options'] =
      kind === 'identity' || kind === 'omr'
        ? { ...oldOptions, paperIds: undefined, forceOcr: Boolean(regradeOptions.forceOcr) }
        : kind === 'grading' && oldOptions.gradeOnly
          ? { ...oldOptions, gradeOnly: true, forceOcr: Boolean(regradeOptions.forceOcr) }
          : { ...oldOptions, forceOcr: Boolean(regradeOptions.forceOcr) };
    const plan = await this.planTask(kind, planOptions, inputs);
    const memoryPrefix = getPromptMemoryPrefix();
    const roleProfileIds = this.roleProfileIds();
    const snapshot = await this.buildTaskSnapshot({
      projectId,
      kind,
      options: planOptions,
      config: inputs.config,
      regions: inputs.regions,
      omr: inputs.omr,
      targetPapers: plan.targets,
      projectPapers: inputs.papers,
      memoryPrefix,
      roleProfileIds,
    });
    this.resolveTaskSetup(snapshot, project, inputs.papers);
    const db = getDatabase();
    db.delete(wenyanTaskItemsTable)
      .where(eq(wenyanTaskItemsTable.jobId, jobId))
      .run();
    this.createTaskItems(jobId, projectId, plan.targets, plan.initialStage);
    const oldLogs = stringArray(row.logsJson);
    const label = this.taskKindLabel(kind, plan.gradeOnly);
    const now = new Date().toISOString();
    const controller = new AbortController();
    this.controllers.set(jobId, controller);
    this.patchJob(jobId, {
      kind,
      status: 'running',
      total: plan.targets.length,
      completed: 0,
      failed: 0,
      progress: 0,
      currentPaperId: null,
      currentPaperLabel: null,
      summary: `正在按当前配置重新${label}：共 ${plan.targets.length} 份答卷`,
      logsJson: JSON.stringify(
        [
          ...oldLogs.slice(-MAX_JOB_LOGS + 2),
          `重新${label}全部：按当前配置重批 ${plan.targets.length} 份答卷（重置已完成 ${row.completed} 份；人工复核结果将按新结果覆盖）`,
        ].slice(-MAX_JOB_LOGS),
      ),
      slotsJson: '[]',
      cancelRequested: false,
      pauseRequested: false,
      pausedAt: null,
      interruptedAt: null,
      errorCode: null,
      snapshotJson: JSON.stringify(snapshot),
      optionsJson: JSON.stringify(planOptions),
      startedAt: now,
      finishedAt: null,
    });
    const current = this.jobFromRow(this.readJobRow(jobId)!);
    this.emit(current);
    void this.runTask(jobId).catch((error) =>
      this.handleTaskRunnerFailure(jobId, error),
    );
    return current;
  }

  async getResumeInfo(
    projectId: string,
    jobId: string,
  ): Promise<WenyanResumeInfo> {
    const row = this.readJobRow(jobId);
    if (!row || row.projectId !== projectId) {
      throw new Error('任务不存在。');
    }
    const snapshot = this.parseTaskSnapshot(row);
    if (!snapshot) {
      throw new Error('该任务没有可用的继续快照；请重新开始任务。');
    }
    const inputs = await this.readTaskInputs(projectId);
    const items = this.listTaskItems(jobId, snapshot.paperIds);
    const { changed, changedFields } = await this.computeTaskChanges(
      snapshot,
      inputs,
    );
    const pendingPaperIds = items
      .filter((item) => item.status === 'pending' || item.status === 'running')
      .map((item) => item.paperId);
    const completedPaperIds = items
      .filter((item) => item.status === 'completed')
      .map((item) => item.paperId);
    const failedPaperIds = items
      .filter((item) => item.status === 'failed')
      .map((item) => item.paperId);
    let manualReviewedCount = 0;
    try {
      const results = await this.projects.listResults(projectId);
      const completedSet = new Set(completedPaperIds);
      manualReviewedCount = results.filter(
        (result) =>
          completedSet.has(result.paperId) &&
          Boolean(
            (result as unknown as { reviewedAt?: string | null }).reviewedAt,
          ),
      ).length;
    } catch {
      manualReviewedCount = 0;
    }
    return {
      job: this.jobFromRow(row),
      items,
      changed,
      changedFields,
      pendingPaperIds,
      completedPaperIds,
      failedPaperIds,
      manualReviewedCount,
    };
  }

  async cancelGrading(
    projectId: string,
    jobId: string,
  ): Promise<WenyanGradingJob> {
    const row = this.readJobRow(jobId);
    if (!row || row.projectId !== projectId) {
      throw new Error('任务不存在。');
    }
    if (!UNFINISHED_JOB_STATUSES.has(row.status as WenyanJobStatus)) {
      return this.jobFromRow(row);
    }
    const controller = this.controllers.get(jobId);
    const now = new Date().toISOString();
    if (!controller) {
      const items = this.listTaskItems(jobId);
      const completed = items.filter((item) => item.status === 'completed').length;
      const failed = items.filter((item) => item.status === 'failed').length;
      const pending = items.length - completed - failed;
      this.patchJob(jobId, {
        status: 'cancelled',
        cancelRequested: true,
        pauseRequested: false,
        pausedAt: null,
        interruptedAt: null,
        summary: `已放弃任务：已完成 ${completed} / ${items.length} 份，未完成 ${pending} 份不再继续`,
        progress: items.length > 0 ? (completed + failed) / items.length : 1,
        finishedAt: now,
        slotsJson: '[]',
        currentPaperId: null,
        currentPaperLabel: null,
      });
      return this.jobFromRow(this.readJobRow(jobId)!);
    }
    this.patchJob(jobId, {
      status: 'cancelling',
      cancelRequested: true,
      pauseRequested: false,
      summary: '正在取消任务…',
    });
    controller.abort(Object.assign(new Error('已取消'), { code: 'CANCELLED' }));
    return this.jobFromRow(this.readJobRow(jobId)!);
  }

  // -------------------------------------------------------------------------
  // Round 10: task runner
  // -------------------------------------------------------------------------

  private cleanupJob(jobId: string): void {
    this.controllers.delete(jobId);
    const timer = this.slotTimers.get(jobId);
    if (timer) {
      clearInterval(timer);
      this.slotTimers.delete(jobId);
    }
  }

  private handleTaskRunnerFailure(jobId: string, error: unknown): void {
    try {
      const row = this.readJobRow(jobId);
      if (!row || !ACTIVE_JOB_STATUSES.has(row.status as WenyanJobStatus)) {
        return;
      }
      const message = errorText(error);
      const pause = Boolean(row.pauseRequested) && !row.cancelRequested;
      const now = new Date().toISOString();
      this.appendJobLog(jobId, `任务运行异常：${message}`);
      this.patchJob(jobId, {
        status: pause ? 'paused' : 'failed',
        pausedAt: pause ? now : null,
        interruptedAt: null,
        errorCode: pause ? 'TASK_PAUSED' : 'TASK_RUNNER_ERROR',
        summary: pause
          ? `已暂停（运行异常）：${message}`.slice(0, 300)
          : `任务运行异常：${message}`.slice(0, 300),
        finishedAt: pause ? null : now,
        slotsJson: '[]',
        currentPaperId: null,
        currentPaperLabel: null,
        pauseRequested: false,
        cancelRequested: false,
      });
    } catch {
      // ignore
    } finally {
      this.cleanupJob(jobId);
    }
  }

  private async runTask(jobId: string): Promise<void> {
    const row = this.readJobRow(jobId);
    if (!row || !ACTIVE_JOB_STATUSES.has(row.status as WenyanJobStatus)) {
      this.cleanupJob(jobId);
      return;
    }
    const snapshot = this.parseTaskSnapshot(row);
    if (!snapshot) {
      this.patchJob(jobId, {
        status: 'failed',
        errorCode: 'MISSING_SNAPSHOT',
        summary: '任务缺少快照，无法执行。',
        finishedAt: new Date().toISOString(),
        slotsJson: '[]',
      });
      this.cleanupJob(jobId);
      return;
    }
    const controller = this.controllers.get(jobId) ?? new AbortController();
    this.controllers.set(jobId, controller);
    const jobStartedAt = row.startedAt ?? row.createdAt;
    let setup: TaskRunSetup;
    try {
      const project = await this.projects.getProjectById(row.projectId);
      const papers = await this.projects.listProjectPapers(row.projectId);
      setup = this.resolveTaskSetup(snapshot, project, papers, jobId);
      if (setup.needsSubjective) {
        const core = getWenyanCore() as unknown as WenyanCoreModules;
        const existingResults = await this.projects.listResults(row.projectId);
        const byNorm: TaskRunSetup['anchorsByNormQid'] = {};
        let anchorTotal = 0;
        for (const res of existingResults) {
          const scores = res.finalResult?.questionScores ?? [];
          for (const item of scores) {
            if (!item.isAnchor) continue;
            const nk = core.qid.normalizeQid(item.questionId);
            if (!nk) continue;
            const raw = this.readRawResult(row.projectId, res.paperId);
            const rawMatch = (raw?.results ?? []).find(
              (r) => core.qid.normalizeQid(r.qid) === nk,
            );
            const answer = String(
              item.studentAnswer ?? rawMatch?.studentAnswer ?? '',
            ).trim();
            if (!answer) continue;
            if (!byNorm[nk]) byNorm[nk] = [];
            byNorm[nk].push({
              paperId: res.paperId,
              score: Number(item.score) || 0,
              maxScore: Number(item.maxScore) || 0,
              answer,
              note: String(item.teacherNote || item.reasoning || '').trim(),
            });
          }
        }
        // 每题按分数从高到低排序，最多取 4 条留存（执行时排除本卷自身再取前 3 条），覆盖高低档位
        for (const [nk, list] of Object.entries(byNorm)) {
          list.sort((a, b) => b.score - a.score);
          if (list.length > 4) {
            const picked = [
              list[0],
              list[Math.floor(list.length / 2)],
              list[list.length - 1],
              list[1],
            ];
            byNorm[nk] = picked;
          }
          anchorTotal += Math.min(3, byNorm[nk].length);
        }
        setup.anchorsByNormQid = byNorm;
        const qCount = Object.keys(byNorm).length;
        if (qCount > 0) {
          this.appendJobLog(
            jobId,
            `已注入 ${qCount} 道题的 ${anchorTotal} 份教师标杆例卷（Few-shot 尺度校准）`,
          );
        }
      }
      this.reconcileMissingItems(jobId, snapshot, papers);
      await this.reconcileTaskArtifacts(jobId, snapshot, jobStartedAt);
    } catch (error) {
      const message = errorText(error);
      const pause = Boolean(row.pauseRequested) && !row.cancelRequested;
      const now = new Date().toISOString();
      this.appendJobLog(jobId, `无法执行任务：${message}`);
      this.patchJob(jobId, {
        status: pause ? 'paused' : 'failed',
        errorCode: pause ? 'TASK_SETUP_PAUSED' : 'TASK_SETUP_FAILED',
        summary: pause
          ? `已暂停（等待条件就绪）：${message}`.slice(0, 300)
          : `无法执行任务：${message}`.slice(0, 300),
        pausedAt: pause ? now : null,
        finishedAt: pause ? null : now,
        slotsJson: '[]',
        currentPaperId: null,
        currentPaperLabel: null,
        pauseRequested: false,
      });
      this.cleanupJob(jobId);
      return;
    }
    const total = setup.targetPapers.length;
    const concurrency =
      setup.kind === 'identity'
        ? 3
        : Math.max(
            1,
            Math.min(8, Number(setup.project.settings?.gradingConcurrency) || 1),
          );
    const queued = this.listTaskItems(jobId, snapshot.paperIds).filter(
      (item) => item.status === 'pending' || item.status === 'failed',
    );
    let nextIndex = 0;
    const shouldStop = (): boolean => {
      const current = this.readJobRow(jobId);
      return (
        controller.signal.aborted ||
        Boolean(current?.pauseRequested) ||
        Boolean(current?.cancelRequested)
      );
    };
    const worker = async (): Promise<void> => {
      while (!shouldStop()) {
        const index = nextIndex;
        nextIndex += 1;
        const item = queued[index];
        if (!item) {
          return;
        }
        if (shouldStop()) {
          return;
        }
        await this.runTaskItem(jobId, setup, item, controller.signal);
      }
    };
    try {
      await Promise.all(
        Array.from(
          { length: Math.min(concurrency, Math.max(1, queued.length)) },
          () => worker(),
        ),
      );
      // 收口：以 DB 中的 items 为准（可能包含并发完成的最后一项）。
      const finalRow = this.readJobRow(jobId);
      if (!finalRow) {
        return;
      }
      const finalItems = this.listTaskItems(jobId, snapshot.paperIds);
      const itemsTotal = finalItems.length;
      const completed = finalItems.filter(
        (item) => item.status === 'completed',
      ).length;
      const failed = finalItems.filter((item) => item.status === 'failed').length;
      const pending = itemsTotal - completed - failed;
      const cancelRequested = Boolean(finalRow.cancelRequested);
      const pauseRequested = Boolean(finalRow.pauseRequested);
      const label = this.taskKindLabel(
        snapshot.kind,
        Boolean(snapshot.options.gradeOnly),
      );
      const now = new Date().toISOString();
      let status: WenyanJobStatus;
      let summary: string;
      if (cancelRequested) {
        status = 'cancelled';
        summary = `已取消：已处理 ${completed + failed}/${itemsTotal} 份（成功 ${completed}，失败 ${failed}，待续 ${pending}）`;
      } else if (pending > 0 && pauseRequested) {
        status = 'paused';
        summary = `已暂停：已完成 ${completed} / ${itemsTotal} 份，待续 ${pending} 份${failed ? `，失败 ${failed} 份` : ''}`;
      } else if (pending > 0) {
        // 正常情况下不应出现（worker 提前退出且未请求暂停）：保留为可继续的暂停态，避免丢进度。
        status = 'paused';
        summary = `已停止：已完成 ${completed} / ${itemsTotal} 份，待续 ${pending} 份${failed ? `，失败 ${failed} 份` : ''}`;
      } else if (failed > 0 && completed > 0) {
        status = 'partial';
        summary = `${label}结束：成功 ${completed} 份，失败 ${failed} 份，共 ${itemsTotal} 份`;
      } else if (failed > 0) {
        status = 'failed';
        summary = `${label}结束：成功 0 份，失败 ${failed} 份，共 ${itemsTotal} 份`;
      } else {
        status = 'completed';
        summary = `${label}完成：共 ${itemsTotal} 份答卷`;
      }
      const finished = status !== 'paused';
      this.patchJob(jobId, {
        status,
        total: itemsTotal,
        completed,
        failed,
        progress: pending > 0 ? (completed + failed) / Math.max(1, itemsTotal) : 1,
        summary,
        currentPaperId: null,
        currentPaperLabel: null,
        slotsJson: '[]',
        pauseRequested: false,
        cancelRequested: status === 'cancelled' ? true : false,
        pausedAt: status === 'paused' ? now : null,
        interruptedAt: null,
        errorCode: null,
        finishedAt: finished ? now : null,
      });
    } catch (error) {
      this.handleTaskRunnerFailure(jobId, error);
    } finally {
      this.cleanupJob(jobId);
    }
  }

  private async runTaskItem(
    jobId: string,
    setup: TaskRunSetup,
    queuedItem: WenyanJobItem,
    signal: AbortSignal,
  ): Promise<void> {
    const current = this.listTaskItems(jobId).find(
      (item) => item.paperId === queuedItem.paperId,
    );
    if (!current || current.status === 'completed') {
      return;
    }
    const paper = setup.papers.find((item) => item.id === current.paperId);
    if (!paper) {
      this.patchTaskItem(jobId, current.paperId, {
        status: 'failed',
        error: '答卷不存在或已删除',
      });
      this.refreshTaskCounts(jobId);
      return;
    }
    // E2E-only：给每份处理前加一个可配置延时，便于确定性地测试暂停/中断（生产不设置时为 0）。
    const e2eUnitDelay = Number(
      process.env.GRADEFLOW_E2E_TASK_UNIT_DELAY_MS ?? process.env.NEUROMARK_E2E_TASK_UNIT_DELAY_MS ?? 0,
    );
    if (Number.isFinite(e2eUnitDelay) && e2eUnitDelay > 0) {
      await new Promise((resolve) => setTimeout(resolve, e2eUnitDelay));
    }
    this.patchTaskItem(jobId, paper.id, {
      status: 'running',
      attempt: current.attempt + 1,
      error: null,
    });
    this.patchJob(jobId, {
      currentPaperId: paper.id,
      currentPaperLabel: paper.paperCode,
    });
    // 第十轮：处理中标记写到独立 .processing.json，不覆盖旧最终结果；成功后由 saveComputedResult 清掉。
    // 身份识别不写批阅结果，无需 processing 标记。
    if (setup.kind !== 'identity') {
      await this.projects
        .writeProcessingResult(
          setup.projectId,
          paper.id,
          setup.project.referenceAnswerVersion,
        )
        .catch(() => undefined);
    }
    try {
      const stageBefore = current.stage;
      if (setup.kind === 'identity') {
        await this.executeIdentityItem(setup, paper, signal);
      } else if (setup.kind === 'omr') {
        await this.executeOmrOnlyItem(setup, paper, stageBefore, signal);
      } else {
        await this.executeGradingItem(setup, paper, stageBefore, signal);
      }
      // 工作已真正完成（结果/读数已落库）：即使此时收到暂停/取消，也按已完成收尾，避免重复处理。
      this.patchTaskItem(jobId, paper.id, {
        status: 'completed',
        stage: 'done',
        error: null,
      });
      this.refreshTaskCounts(jobId);
    } catch (error) {
      const latest = this.listTaskItems(jobId).find(
        (item) => item.paperId === paper.id,
      );
      const stage = latest?.stage ?? current.stage;
      const reason = this.abortReason(jobId, signal);
      if (reason !== 'none' && this.isAbortError(error, signal)) {
        await this.projects
          .clearProcessingResult(setup.projectId, paper.id)
          .catch(() => undefined);
        this.patchTaskItem(jobId, paper.id, {
          status: 'pending',
          stage,
          error: null,
        });
        this.refreshTaskCounts(jobId);
        this.appendJobLog(
          jobId,
          `${paper.paperCode} · ${reason === 'pause' ? '已暂停' : '已取消'}（保留检查点：${stage}）`,
        );
        return;
      }
      const message = errorText(error);
      this.patchTaskItem(jobId, paper.id, {
        status: 'failed',
        stage,
        error: message,
      });
      this.refreshTaskCounts(jobId);
      this.appendJobLog(
        jobId,
        `${paper.paperCode} · ${setup.kind === 'identity' ? '身份识别' : setup.kind === 'omr' ? '机读' : '批阅'}异常：${message}`,
      );
      if (setup.kind !== 'identity') {
        await this.projects
          .writeFailedResult(
            setup.projectId,
            paper.id,
            setup.project.referenceAnswerVersion,
            message,
          )
          .catch(() => undefined);
      }
    }
  }

  private async executeIdentityItem(
    setup: TaskRunSetup,
    paper: PaperRecord,
    signal: AbortSignal,
  ): Promise<void> {
    const roster = setup.snapshot.roster.students;
    await this.recognizeIdentityForPaper(
      setup.projectId,
      paper,
      setup.config,
      roster,
      signal,
    );
    if (signal.aborted) {
      throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
    }
  }

  private async executeOmrOnlyItem(
    setup: TaskRunSetup,
    paper: PaperRecord,
    stageBefore: WenyanJobItemStage,
    signal: AbortSignal,
  ): Promise<void> {
    const projectId = setup.projectId;
    const jobId = setup.jobId;
    let objectiveModel: ModelResult | null = null;
    if (stageBefore === 'omr') {
      objectiveModel = this.readExistingOmrModel(projectId, paper.id);
      this.appendJobLog(jobId, `${paper.paperCode} · 沿用已完成的机读结果，补齐最终结果`);
    }
    if (!objectiveModel) {
      const rosterLink = this.readRosterLink(projectId, paper.id);
      const existingResult = await this.projects
        .getResult(projectId, paper.id)
        .catch(() => null);
      const identity = rosterLink
        ? {
            studentId: rosterLink.studentId,
            name: rosterLink.studentName,
            className: rosterLink.className,
          }
        : existingResult?.finalResult?.studentInfo ??
          existingResult?.modelResult?.studentInfo ??
          null;
      const omrOut = await this.detectOmrForPaper(
        paper,
        setup.omr,
        identity,
        signal,
        setup.omrChannel,
      );
      for (const line of omrOut.engineResult.logs ?? []) {
        this.appendJobLog(jobId, `${paper.paperCode} · ${line}`);
      }
      if (signal.aborted) {
        throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
      }
      this.saveOmrResult(
        projectId,
        paper.id,
        'completed',
        omrOut.engineResult,
        omrOut.modelResult,
        null,
      );
      this.patchTaskItem(jobId, paper.id, { stage: 'omr' });
      this.refreshTaskCounts(jobId);
      this.appendJobLog(
        jobId,
        `${paper.paperCode} · 机读：${setup.omr.questionCount} 题，${Number(
          omrOut.engineResult.total ?? 0,
        )} / ${Number(omrOut.engineResult.fullScore ?? 0)} 分`,
      );
      objectiveModel = omrOut.modelResult;
    }
    if (signal.aborted) {
      throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
    }
    const subjectiveModel = this.readExistingSubjectiveModel(
      projectId,
      paper.id,
      setup.config,
      setup.regions,
    );
    const rosterLink = this.readRosterLink(projectId, paper.id);
    const { modelResult } = await this.saveTaskFinalResult(
      setup,
      paper,
      objectiveModel,
      subjectiveModel,
      rosterLink,
    );
    this.appendJobLog(
      jobId,
      `${paper.paperCode} · 批阅完成：${modelResult.totalScore} 分（含机读）`,
    );
  }

  private async saveTaskFinalResult(
    setup: TaskRunSetup,
    paper: PaperRecord,
    objectiveModel: ModelResult | null,
    subjectiveModel: ModelResult | null,
    rosterLink: WenyanRosterLinkRow | null,
  ): Promise<{ modelResult: ModelResult; finalResult: FinalResult }> {
    const { modelResult, finalResult } = mergeModelResults(
      objectiveModel,
      subjectiveModel,
    );
    if (rosterLink) {
      const linkedStudent = {
        className: rosterLink.className,
        studentId: rosterLink.studentId,
        name: rosterLink.studentName,
      };
      modelResult.studentInfo = { ...linkedStudent };
      finalResult.studentInfo = { ...linkedStudent };
    }
    await this.projects.saveComputedResult(setup.projectId, paper.id, {
      referenceAnswerVersion: setup.project.referenceAnswerVersion,
      modelResult,
      finalResult,
    });
    return { modelResult, finalResult };
  }

  private async executeGradingItem(
    setup: TaskRunSetup,
    paper: PaperRecord,
    stageBefore: WenyanJobItemStage,
    signal: AbortSignal,
  ): Promise<void> {
    const projectId = setup.projectId;
    const jobId = setup.jobId;
    const core = getWenyanCore() as unknown as WenyanCoreModules;
    const qids = new Set(
      normalizeQuestions(setup.config.questions).map((question) =>
        String(question.id),
      ),
    );
    const paperQuestionRegions = setup.regions.filter(
      (region) =>
        region.paperId === paper.id &&
        region.kind === 'question' &&
        qids.has(region.qid),
    );
    const hasSubjectiveRegions = paperQuestionRegions.length > 0;
    const usesOmrConfig =
      setup.kind === 'omr' ||
      Boolean(setup.omr?.enabled) ||
      Boolean(setup.options.omrOnly);
    const rosterLink = this.readRosterLink(projectId, paper.id);
    let stage: WenyanJobItemStage = stageBefore;
    let freshOmrModel: ModelResult | null = null;
    let freshOmrEngine: WenyanSheetResult | null = null;
    let freshSubjectiveModel: ModelResult | null = null;

    // 阶段 1：机读（第十二轮）
    // - 试阅（trial）只评主观题，绝不重跑/覆盖客观题；有已有机读结果就沿用它计入总分；
    // - 正式批阅（grading）复用已有机读结果，只有缺失/失败/机读配置已更新（结果过期）时才补做机读；
    // - 仅补判分（gradeOnly）、已处于 omr/recognize 阶段的续跑不走这里；OMR 专项任务走 executeOmrOnlyItem。
    const omrStageKind: 'grading' | 'trial' | 'none' =
      setup.kind === 'grading'
        ? 'grading'
        : setup.kind === 'trial'
          ? 'trial'
          : 'none';
    const omrReuseCandidate =
      !setup.gradeOnly &&
      setup.omrActive &&
      stage === 'pending' &&
      omrStageKind !== 'none';
    if (omrReuseCandidate) {
      const existingMeta = this.readOmrResultMeta(projectId, paper.id);
      const trialReuse = omrStageKind === 'trial';
      const canReuseExisting =
        existingMeta?.status === 'completed' &&
        (trialReuse ||
          this.isOmrResultFresh(existingMeta.updatedAt, setup.omr.updatedAt));
      if (canReuseExisting) {
        // 沿用已有机读结果：不调用模型、不改写 wenyan_omr_results；只把 item 进度推进到 omr。
        stage = 'omr';
        this.patchTaskItem(jobId, paper.id, { stage: 'omr' });
        this.refreshTaskCounts(jobId);
        const existingModel = this.readExistingOmrModel(projectId, paper.id);
        const existingTotal = Number(existingModel?.totalScore ?? 0);
        if (trialReuse) {
          const staleNote =
            existingMeta && !this.isOmrResultFresh(existingMeta.updatedAt, setup.omr.updatedAt)
              ? '（机读配置在上次机读后有变更；试阅不重跑客观题，如需更新请到「选择题批阅」重批）'
              : '';
          this.appendJobLog(
            jobId,
            `${paper.paperCode} · 试阅仅评主观题，沿用已有机读结果（${existingTotal} 分），不重跑客观题${staleNote}`,
          );
        } else {
          this.appendJobLog(
            jobId,
            `${paper.paperCode} · 沿用已有机读结果（${existingTotal} 分），不重跑客观题`,
          );
        }
      } else if (trialReuse) {
        // 试阅没有可复用的机读也不补做：试阅只关心主观题。
        this.appendJobLog(
          jobId,
          `${paper.paperCode} · 试阅仅评主观题，未找到可沿用的已有机读结果，跳过客观题（不计客观题分）`,
        );
      } else {
        // 正式批阅：仅缺失/失败/过期（机读配置已更新）的答卷补做机读。
        if (
          existingMeta?.status === 'completed' &&
          !this.isOmrResultFresh(existingMeta.updatedAt, setup.omr.updatedAt)
        ) {
          this.appendJobLog(jobId, `${paper.paperCode} · 机读配置已更新，重新机读`);
        } else {
          this.appendJobLog(jobId, `${paper.paperCode} · 未找到可复用的已有机读结果，补做机读`);
        }
        const existingResult = await this.projects
          .getResult(projectId, paper.id)
          .catch(() => null);
        const identity = rosterLink
          ? {
              studentId: rosterLink.studentId,
              name: rosterLink.studentName,
              className: rosterLink.className,
            }
          : existingResult?.finalResult?.studentInfo ??
            existingResult?.modelResult?.studentInfo ??
            null;
        const omrOut = await this.detectOmrForPaper(
          paper,
          setup.omr,
          identity,
          signal,
          setup.omrChannel,
        );
        for (const line of omrOut.engineResult.logs ?? []) {
          this.appendJobLog(jobId, `${paper.paperCode} · ${line}`);
        }
        if (signal.aborted) {
          throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
        }
        // 关键：机读完成立即单独落库，后续主观题暂停/失败/崩溃时不丢机读。
        this.saveOmrResult(
          projectId,
          paper.id,
          'completed',
          omrOut.engineResult,
          omrOut.modelResult,
          null,
        );
        stage = 'omr';
        this.patchTaskItem(jobId, paper.id, { stage: 'omr' });
        this.refreshTaskCounts(jobId);
        this.appendJobLog(
          jobId,
          `${paper.paperCode} · 机读：${setup.omr.questionCount} 题，${Number(
            omrOut.engineResult.total ?? 0,
          )} / ${Number(omrOut.engineResult.fullScore ?? 0)} 分`,
        );
        freshOmrEngine = omrOut.engineResult;
        freshOmrModel = omrOut.modelResult;
        if (signal.aborted) {
          throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
        }
      }
    }

    const normalizedQuestions = normalizeQuestions(setup.config.questions).map((q) => {
      const nk = core.qid.normalizeQid(String(q.id ?? ''));
      const rawAnchors = setup.anchorsByNormQid[nk] ?? [];
      const usableAnchors = rawAnchors
        .filter((a) => a.paperId !== paper.id)
        .slice(0, 3)
        .map(({ score, maxScore, answer, note }) => ({ score, maxScore, answer, note }));
      return usableAnchors.length ? { ...q, anchors: usableAnchors } : q;
    });
    const hasAutoSubjectiveQuestions = normalizedQuestions.some(
      (q) => !isManualQuestion(q),
    );
    const subjectiveWanted =
      setup.subjectiveRequested &&
      (setup.gradeOnly || hasSubjectiveRegions || !hasAutoSubjectiveQuestions);
    const gradingPayload = {
      questions: JSON.parse(JSON.stringify(normalizedQuestions)),
      materials: setup.config.materials,
      notes: setup.config.notes,
      confidenceThreshold: setup.config.confidenceThreshold,
      rounding: setup.config.rounding,
      subject: setup.config.subject,
      stage: setup.config.stage,
      ignoreRedInk: setup.config.ignoreRedInk,
      memoryPrefix: setup.memoryPrefix,
    };
    const buildGradingForAnalyze = (): Record<string, unknown> => ({
      ...JSON.parse(JSON.stringify(gradingPayload)),
      questionChannels: setup.questionChannels,
      questionOcrChannels: setup.questionOcrChannels,
    });
    const attachOcrFingerprints = (
      rawOut: WenyanSheetResult,
      fingerprints: Record<string, string>,
    ): void => {
      if (!Object.keys(fingerprints).length) {
        return;
      }
      const failedNormQids = new Set<string>();
      for (const item of (rawOut.items ?? []) as Array<Record<string, unknown>>) {
        if (item && (item.failed || item.missing)) {
          const nk = core.qid.normalizeQid(String(item.qid ?? ''));
          if (nk) {
            failedNormQids.add(nk);
          }
        }
      }
      const validFps: Record<string, string> = {};
      for (const [nk, fp] of Object.entries(fingerprints)) {
        if (!failedNormQids.has(nk)) {
          validFps[nk] = fp;
        }
      }
      if (Object.keys(validFps).length) {
        rawOut.ocrFingerprints = validFps;
      }
    };

    // 阶段 2：抄录/判分
    if (subjectiveWanted) {
      const previousRaw = this.readRawResult(projectId, paper.id);
      const paperRegions = setup.regions.filter(
        (region) => region.paperId === paper.id,
      );
      const ocrPlan = planSheetOcrReuse({
        previousRaw,
        questions: normalizedQuestions,
        regions: paperRegions,
        globalPassMode: setup.config.passMode,
        globalEngine: setup.config.recognitionEngine,
        globalVisionKey: setup.globalVisionKey,
        ignoreRedInk: setup.config.ignoreRedInk,
        forceOcr: Boolean(setup.options.forceOcr),
        normalizeQid: core.qid.normalizeQid,
      });

      const autoReuseAll =
        !setup.gradeOnly &&
        stage !== 'recognize' &&
        ocrPlan.allTwoPassReused &&
        Boolean(previousRaw && hasUsableRawItems(previousRaw));

      if (setup.gradeOnly || stage === 'recognize' || autoReuseAll) {
        // 复用已落库抄录，只判分（不重新识别、不重跑机读）。
        if (!previousRaw || !hasUsableRawItems(previousRaw)) {
          throw new Error('没有上一轮抄录，无法只补判分。');
        }
        this.appendJobLog(
          jobId,
          `${paper.paperCode} · ${
            setup.gradeOnly
              ? '仅补判分'
              : autoReuseAll
                ? '两步阅卷自动复用抄录'
                : '继续判分'
          }：沿用上一轮抄录（${(previousRaw.items ?? []).length} 题），跳过重复 OCR，直接调用判分模型`,
        );
        const sheet = {
          id: paper.id,
          name: paper.paperCode,
          pageCount: paper.pageCount,
          studentId: rosterLink?.studentId || previousRaw.studentId || '',
          studentName: rosterLink?.studentName || previousRaw.studentName || '',
          className: rosterLink?.className || previousRaw.className || '',
          regions: [],
          columnMode: 'region',
          reuseItems: JSON.parse(JSON.stringify(previousRaw.items)),
          reuseSheet: {
            student_id: previousRaw.studentId || '',
            student_name: previousRaw.studentName || '',
            grade: previousRaw.grade || '',
            class_name: previousRaw.className || '',
            quality: previousRaw.quality || null,
          },
          reuseRaw: String(previousRaw.raw || ''),
          reuseRegionResults: JSON.parse(
            JSON.stringify(previousRaw.regionResults || []),
          ),
          reuseUnassigned: JSON.parse(
            JSON.stringify(previousRaw.unassigned || []),
          ),
        };
        const rawOut = await core.pipeline.analyzeSheet({
          sheet,
          channel: { ...(setup.channel ?? {}) },
          grading: buildGradingForAnalyze(),
          logger: (message) => this.appendJobLog(jobId, message),
          signal,
        });
        if (
          rawOut.status !== 'done' ||
          !Array.isArray(rawOut.results) ||
          rawOut.results.length === 0
        ) {
          if (this.abortReason(jobId, signal) !== 'none' || signal.aborted) {
            throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
          }
          throw new Error(
            String(rawOut.error?.message || '阅流引擎没有返回有效评分结果。'),
          );
        }
        attachOcrFingerprints(
          rawOut,
          Object.keys(ocrPlan.fingerprints).length
            ? ocrPlan.fingerprints
            : (previousRaw.ocrFingerprints ?? {}),
        );
        this.saveRawResult(projectId, paper.id, 'completed', rawOut, null);
        this.patchTaskItem(jobId, paper.id, { stage: 'recognize' });
        this.refreshTaskCounts(jobId);
        freshSubjectiveModel = mapSheetResult(rawOut, setup.config, []).modelResult;
        if (signal.aborted) {
          // 判分已完整完成且 raw 已落库；这里抛出让外层走暂停，继续时只需重新判分（raw 复用）。
          throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
        }
      } else {
        // 首次抄录 + 判分（analyzeSheet 内部先识别后判分；识别完成后若暂停/失败可提取抄录检查点）。
        const { sheet, questionRegions, identitySkipped } =
          await this.buildSheetData(
            paper,
            setup.config,
            setup.regions,
            signal,
            rosterLink?.studentName || '',
            rosterLink
              ? {
                  studentId: rosterLink.studentId,
                  studentName: rosterLink.studentName,
                  className: rosterLink.className,
                }
              : null,
          );
        if (ocrPlan.cachedItems.length) {
          (sheet as Record<string, unknown>).cachedItems = ocrPlan.cachedItems;
        }
        if (signal.aborted) {
          throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
        }
        this.appendJobLog(
          jobId,
          `${paper.paperCode} · 已裁切 ${questionRegions.length} 个题目区域${
            sheet.identityDataUrl
              ? ' + 身份区'
              : identitySkipped
                ? '（名册已关联，跳过身份区）'
                : ''
          }${ocrPlan.cachedItems.length ? `（其中 ${ocrPlan.cachedItems.length} 题命中 OCR 缓存将复用）` : ''}，开始识别与判分`,
        );
        const rawOut = await core.pipeline.analyzeSheet({
          sheet,
          channel: { ...(setup.channel ?? {}) },
          grading: buildGradingForAnalyze(),
          logger: (message) => this.appendJobLog(jobId, message),
          signal,
        });
        const done =
          rawOut.status === 'done' &&
          Array.isArray(rawOut.results) &&
          rawOut.results.length > 0;
        if (done) {
          attachOcrFingerprints(rawOut, ocrPlan.fingerprints);
          this.saveRawResult(projectId, paper.id, 'completed', rawOut, null);
          this.patchTaskItem(jobId, paper.id, { stage: 'recognize' });
          this.refreshTaskCounts(jobId);
          freshSubjectiveModel = mapSheetResult(
            rawOut,
            setup.config,
            questionRegions,
          ).modelResult;
        } else {
          const checkpointable =
            Boolean((rawOut as unknown as { recognitionDone?: boolean }).recognitionDone) &&
            Array.isArray(rawOut.items) &&
            rawOut.items.length > 0;
          if (checkpointable) {
            attachOcrFingerprints(rawOut, ocrPlan.fingerprints);
            const checkpoint = makeRecognitionCheckpoint(rawOut);
            if (rawOut.ocrFingerprints) {
              checkpoint.ocrFingerprints = rawOut.ocrFingerprints;
            }
            this.saveRawResult(projectId, paper.id, 'recognized', checkpoint, null);
            this.patchTaskItem(jobId, paper.id, { stage: 'recognize' });
            this.refreshTaskCounts(jobId);
            this.appendJobLog(
              jobId,
              `${paper.paperCode} · 已保存抄录检查点（${(checkpoint.items ?? []).length} 题），继续时只判分、不重新识别`,
            );
            if (
              signal.aborted ||
              this.abortReason(jobId, signal) !== 'none' ||
              Boolean(this.readJobRow(jobId)?.pauseRequested)
            ) {
              throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
            }
            throw new Error(
              String(rawOut.error?.message || '阅流引擎没有返回有效评分结果。'),
            );
          }
          if (
            signal.aborted ||
            this.abortReason(jobId, signal) !== 'none' ||
            Boolean(this.readJobRow(jobId)?.pauseRequested)
          ) {
            throw Object.assign(new Error('已暂停'), { code: 'ABORTED' });
          }
          throw new Error(
            String(rawOut.error?.message || '阅流引擎没有返回有效评分结果。'),
          );
        }
      }
    } else {
      this.appendJobLog(jobId, `${paper.paperCode} · 未框选题目区，跳过主观题`);
    }

    // 阶段 3：合并（机读 + 主观题）并原子保存最终结果
    const objectiveModel =
      freshOmrModel ??
      (usesOmrConfig ? this.readExistingOmrModel(projectId, paper.id) : null);
    const subjectiveModel =
      freshSubjectiveModel ??
      (usesOmrConfig
        ? this.readExistingSubjectiveModel(
            projectId,
            paper.id,
            setup.config,
            setup.regions,
          )
        : null);
    const { modelResult } = await this.saveTaskFinalResult(
      setup,
      paper,
      objectiveModel,
      subjectiveModel,
      rosterLink,
    );
    this.appendJobLog(
      jobId,
      `${paper.paperCode} · ${setup.gradeOnly ? '补判分完成' : '批阅完成'}：${
        modelResult.totalScore
      } 分${setup.kind !== 'omr' && setup.omrActive && !setup.gradeOnly && objectiveModel ? '（含机读）' : ''}`,
    );
  }

  /**
   * 兼容旧调用：识别身份批量（工作台新 UI 走 startIdentityTask/pauseTask/resumeTask）。
   * 这里创建同一套身份任务并等待结束，返回旧 WenyanIdentityBatchResult 形状。
   */
  async recognizeIdentities(
    projectId: string,
    input?: { paperIds?: string[] },
  ): Promise<WenyanIdentityBatchResult> {
    const job = await this.startIdentityTask(projectId, {
      paperIds: input?.paperIds,
    });
    const finalJob = await this.waitForTaskTerminal(job.id);
    const snapshot = this.parseTaskSnapshot(this.readJobRow(job.id)!);
    const items = this.listTaskItems(job.id, snapshot?.paperIds);
    const reads = await this.buildIdentityReads(projectId);
    const readByPaper = new Map(reads.map((read) => [read.paperId, read]));
    const linked = items.filter((item) => readByPaper.get(item.paperId)?.linked).length;
    const failed = items.filter((item) => item.status === 'failed').length;
    const notes = items
      .filter((item) => item.status === 'failed' && item.error)
      .map((item) => `${item.paperCode || item.paperId}：${item.error}`)
      .slice(0, 20);
    return {
      processed: items.filter((item) => item.status === 'completed').length,
      linked,
      failed,
      notes,
    };
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * 启动恢复（第十轮）：
   * - 运行/暂停中/继续中/正在取消 的任务：
   *   - 正在取消 → cancelled（不可继续）；
   *   - 用户已请求暂停 → paused（可继续）；
   *   - 其余（崩溃/强杀/正常退出时仍在跑）→ interrupted（可继续，不自动开跑）；
   * - 在途任务项回 pending（保留最后检查点 stage），并与成果表对账；
   * - 已完成的结果/抄录/机读/身份读数一律保留；只清理 processing 占位。
   */
  async recoverInterruptedJobs(): Promise<void> {
    const db = getDatabase();
    const rows = db
      .select()
      .from(wenyanGradingJobsTable)
      .all()
      .filter((row) => ACTIVE_JOB_STATUSES.has(row.status as WenyanJobStatus));
    if (!rows.length) {
      return;
    }
    const now = new Date().toISOString();
    const projectIds = new Set<string>();
    const resumableJobIds: string[] = [];
    for (const row of rows) {
      projectIds.add(row.projectId);
      const wasCancelling = row.status === 'cancelling' || row.cancelRequested;
      const wasPausing =
        !wasCancelling &&
        (row.status === 'pausing' || Boolean(row.pauseRequested));
      const snapshot = this.parseTaskSnapshot(row);
      const label = this.taskKindLabel(
        snapshot?.kind ?? ((row.kind || 'grading') as WenyanJobKind),
        Boolean(snapshot?.options?.gradeOnly),
      );
      // 在途 item → pending（保留 stage 检查点）。
      const items = this.listTaskItems(row.id);
      for (const item of items) {
        if (item.status === 'running') {
          this.patchTaskItem(row.id, item.paperId, {
            status: 'pending',
            error: null,
          });
        }
      }
      if (wasCancelling) {
        this.patchJob(row.id, {
          status: 'cancelled',
          cancelRequested: true,
          pauseRequested: false,
          pausedAt: null,
          interruptedAt: null,
          errorCode: null,
          summary: '应用退出时任务正在取消，已标记为已取消',
          finishedAt: now,
          slotsJson: '[]',
          currentPaperId: null,
          currentPaperLabel: null,
        });
        continue;
      }
      this.patchJob(row.id, {
        status: wasPausing ? 'paused' : 'interrupted',
        cancelRequested: false,
        pauseRequested: false,
        pausedAt: wasPausing ? now : null,
        interruptedAt: wasPausing ? null : now,
        errorCode: wasPausing ? 'APP_QUIT_PAUSED' : 'APP_INTERRUPTED',
        summary: wasPausing
          ? `应用退出时任务正在暂停，已保存进度；可继续剩余答卷`
          : `应用上次退出，${label}任务中断；已完成部分已保留，可继续剩余答卷`,
        finishedAt: null,
        slotsJson: '[]',
        currentPaperId: null,
        currentPaperLabel: null,
      });
      resumableJobIds.push(row.id);
    }
    for (const projectId of projectIds) {
      await this.projects
        .resetProcessingResults(projectId)
        .catch(() => undefined);
    }
    // 与成果表对账（写完成果但任务项未标完成的窗口），再刷新计数与摘要。
    for (const jobId of resumableJobIds) {
      const row = this.readJobRow(jobId);
      if (!row) {
        continue;
      }
      const snapshot = this.parseTaskSnapshot(row);
      if (snapshot) {
        try {
          await this.reconcileTaskArtifacts(
            jobId,
            snapshot,
            row.startedAt ?? row.createdAt,
          );
        } catch {
          // 对账失败不阻塞启动；继续时还会再对账一次。
        }
      }
      const refreshed = this.refreshTaskCounts(jobId);
      if (!refreshed) {
        continue;
      }
      const label = this.taskKindLabel(
        snapshot?.kind ?? ((row.kind || 'grading') as WenyanJobKind),
        Boolean(snapshot?.options?.gradeOnly),
      );
      if (refreshed.pending === 0) {
        const finalStatus: WenyanJobStatus =
          refreshed.failed > 0
            ? refreshed.completed > 0
              ? 'partial'
              : 'failed'
            : 'completed';
        this.patchJob(jobId, {
          status: finalStatus,
          summary:
            finalStatus === 'completed'
              ? `${label}完成：共 ${refreshed.total} 份答卷`
              : `${label}结束：成功 ${refreshed.completed} 份，失败 ${refreshed.failed} 份，共 ${refreshed.total} 份`,
          pausedAt: null,
          interruptedAt: null,
          errorCode: null,
          finishedAt: now,
        });
      } else {
        const wasPausing = row.status === 'paused';
        this.patchJob(jobId, {
          summary: wasPausing
            ? `已暂停：已完成 ${refreshed.completed} / ${refreshed.total} 份，待续 ${refreshed.pending} 份${refreshed.failed ? `，失败 ${refreshed.failed} 份` : ''}`
            : `应用上次退出，${label}任务中断；已完成 ${refreshed.completed} / ${refreshed.total} 份，可继续剩余 ${refreshed.pending} 份${refreshed.failed ? `，失败 ${refreshed.failed} 份` : ''}`,
        });
      }
    }
  }

  /**
   * v0.5.0 按题横向流水线复核：单题原子保存分数、备注与标杆标记。
   * 仅更新该题并标记 edited=true，只有当整卷全部主观题均已复核时才写入整卷 reviewedAt，
   * 防止横批一道题后把同卷其他未看的题目误标为已复核。
   */
  async reviewQuestionScore(
    projectId: string,
    input: {
      paperId: string;
      questionId: string;
      score: number;
      status?: string;
      teacherNote?: string;
      isAnchor?: boolean;
    },
  ): Promise<ResultRecord> {
    const core = getWenyanCore() as unknown as WenyanCoreModules;
    const current = await this.projects.getResult(projectId, input.paperId);
    if (!current) {
      throw new Error('未找到该答卷的评分结果，请先完成批阅或试阅。');
    }
    const base = current.finalResult ?? current.modelResult;
    if (!base) {
      throw new Error('该答卷缺少评分数据，无法保存单题复核。');
    }
    const targetNorm = core.qid.normalizeQid(input.questionId);
    const nextFinal: FinalResult = JSON.parse(
      JSON.stringify({
        ...base,
        manualTotalScore: current.finalResult?.manualTotalScore ?? null,
      }),
    );

    let matched = false;
    nextFinal.questionScores = (nextFinal.questionScores ?? []).map((item) => {
      if (core.qid.normalizeQid(item.questionId) !== targetNorm) {
        return item;
      }
      matched = true;
      const maxScore = Number(item.maxScore) || 0;
      const clamped = Math.min(
        maxScore,
        Math.max(0, Math.round(Number(input.score) * 100) / 100),
      );
      const nextItem: QuestionScore = {
        ...item,
        score: clamped,
        edited: true,
      };
      if (input.status !== undefined) {
        nextItem.status = input.status;
      }
      if (input.teacherNote !== undefined) {
        nextItem.teacherNote = input.teacherNote;
      }
      if (input.isAnchor !== undefined) {
        nextItem.isAnchor = input.isAnchor;
      }
      return nextItem;
    });

    if (!matched) {
      throw new Error(`该答卷结果中未找到第 ${input.questionId} 题。`);
    }

    const total =
      Math.round(
        nextFinal.questionScores.reduce(
          (sum, item) => sum + (Number(item.score) || 0),
          0,
        ) * 100,
      ) / 100;
    nextFinal.totalScore = total;
    nextFinal.manualTotalScore = total;

    const subjectiveRows = nextFinal.questionScores.filter(
      (item) => !String(item.questionTitle ?? '').startsWith('机读第 '),
    );
    const allSubjectiveReviewed =
      subjectiveRows.length > 0 &&
      subjectiveRows.every(
        (item) => Boolean(item.edited) || Boolean(String(item.teacherNote ?? '').trim()),
      );

    return this.projects.saveFinalResult(projectId, input.paperId, nextFinal, {
      reviewed: allSubjectiveReviewed,
    });
  }

  async exportDiagnosticCardsPdf(
    projectId: string,
    explicitOutputPath?: string,
    options?: { includeStudentName?: boolean },
  ): Promise<{
    outputPath: string;
    cardCount: number;
    pageCount: number;
    canceled?: boolean;
  }> {
    const project = await this.projects.getProjectById(projectId);
    const papers = await this.projects.listProjectPapers(projectId);
    const results = await this.projects.listResults(projectId);
    let targetPath = String(explicitOutputPath ?? '').trim();
    if (!targetPath) {
      const defaultName = `${project.name || '考试'}-班级成绩与失分反馈表.pdf`.replace(
        /[\\/:*?"<>|]/g,
        '_',
      );
      const picked = await dialog.showSaveDialog({
        title: '导出班级成绩与失分反馈表（横向 A4）',
        defaultPath: defaultName,
        filters: [{ name: 'PDF 文档', extensions: ['pdf'] }],
      });
      if (picked.canceled || !picked.filePath) {
        return { outputPath: '', cardCount: 0, pageCount: 0, canceled: true };
      }
      targetPath = picked.filePath;
    }
    return renderDiagnosticCardsPdf({
      projectName: project.name,
      papers,
      results,
      outputPath: targetPath,
      includeStudentName: Boolean(options?.includeStudentName),
    });
  }

  shutdown(): void {
    // 第十轮：正常退出时请求“暂停并落盘”，而不是取消；下次启动按 paused/interrupted 恢复。
    for (const [jobId, controller] of this.controllers) {
      try {
        this.patchJob(jobId, {
          status: 'pausing',
          pauseRequested: true,
          cancelRequested: false,
          summary: '应用退出，正在保存任务进度…',
        });
        controller.abort(Object.assign(new Error('已暂停'), { code: 'PAUSED' }));
      } catch {
        // Best effort while the app is quitting.
      }
    }
    for (const timer of this.slotTimers.values()) {
      clearInterval(timer);
    }
    this.slotTimers.clear();
  }
}
