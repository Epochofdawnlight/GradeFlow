export type ImageDetailLevel = 'low' | 'high' | 'auto';
export type JobKind =
  | 'scan'
  | 'grading'
  | 'answer-generation'
  | 'result-pdf-export';
export type NameMatchStatus = 'unverified' | 'verified';
export type JobStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';
export type PaperStageStatus =
  | 'pending'
  | 'ready'
  | 'processing'
  | 'completed'
  | 'skipped'
  | 'failed';

export interface DebugLogEntry {
  id: string;
  text: string;
  timestamp: string;
  stream: 'stdout' | 'stderr';
}

export interface ProjectSettings {
  gradingConcurrency: number;
  drawRegions: boolean;
  defaultImageDetail: ImageDetailLevel;
  enableScanPostProcess: boolean;
  skipScanProcessing: boolean;
  scanMarginRatio: number;
  studentRoster: StudentRosterData | null;
  /** Per-project preview overlay toggles (migrated from localStorage). */
  previewDisplayOptions?: PreviewDisplayOptions;
  /** Per-project analytics thresholds (pass/excellent/weak lines, min questions). */
  analytics?: WenyanAnalyticsThresholds;
}

export interface ProjectStats {
  importedPaperCount: number;
  scannedPaperCount: number;
  gradedPaperCount: number;
  averageScore: number;
  pageCount: number;
  lastTaskSummary: string;
}

export interface ProjectMeta {
  id: string;
  name: string;
  rootPath: string;
  referenceAnswerVersion: number;
  createdAt: string;
  updatedAt: string;
  stats: ProjectStats;
  settings: ProjectSettings;
}

export interface CornerPoint {
  x: number;
  y: number;
}

export interface PaperPage {
  pageIndex: number;
  originalPath: string;
  originalVersion?: number;
  scannedPath?: string;
  scannedVersion?: number;
  debugPreviewPath?: string;
  debugPreviewVersion?: number;
  corners?: CornerPoint[];
}

export interface PaperRecord {
  id: string;
  projectId: string;
  paperCode: string;
  pageCount: number;
  originalPages: PaperPage[];
  scanStatus: PaperStageStatus;
  gradingStatus: PaperStageStatus;
  gradingReferenceAnswerVersion?: number;
  gradingUpdatedAt?: string;
  gradingError?: string | null;
}

export interface StudentInfo {
  className: string;
  studentId: string;
  name: string;
}

export type StudentRosterField = keyof StudentInfo;
export type StudentRosterColumnField = StudentRosterField | 'ignore';

export interface StudentRosterEntry extends StudentInfo {
  id: string;
}

export interface StudentRosterData {
  rawText: string;
  columnFields: StudentRosterColumnField[];
  entries: StudentRosterEntry[];
}

export interface ScoreBreakdownItem {
  criterionId: string;
  criterion: string;
  maxScore: number;
  score: number;
  verdict: 'earned' | 'partial' | 'missed' | 'unclear';
  evidence: string;
}

export interface QuestionScore {
  questionId: string;
  questionTitle: string;
  maxScore: number;
  score: number;
  reasoning: string;
  issues: string[];
  scoreBreakdown: ScoreBreakdownItem[];
  /** Corrected teacher-visible student answer (falls back to raw recognition). */
  studentAnswer?: string;
  /** Teacher override: correct | wrong | manual. */
  status?: string;
  /** Teacher note written while correcting / reviewing. */
  teacherNote?: string;
  /** True when the answer/status/note was manually edited. */
  edited?: boolean;
  /** v0.5.0: True when marked as a calibration anchor (标杆例卷) for this question. */
  isAnchor?: boolean;
}

export interface QuestionRegion {
  questionId: string;
  pageIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PreviewDisplayOptions {
  showQuestionTags: boolean;
  showQuestionBoxes: boolean;
  showQuestionScores: boolean;
}

export interface OverallAdvice {
  summary: string;
  strengths: string[];
  priorityKnowledgePoints: string[];
  attentionPoints: string[];
  encouragement: string;
}

export interface ModelResult {
  studentInfo: StudentInfo;
  questionScores: QuestionScore[];
  totalScore: number;
  overallComment: string;
  overallAdvice: OverallAdvice;
  questionRegions?: QuestionRegion[];
}

export interface FinalResult extends ModelResult {
  manualTotalScore?: number | null;
}

export interface ResultRecord {
  id: string;
  projectId: string;
  paperId: string;
  filePath: string;
  status: Extract<PaperStageStatus, 'processing' | 'completed' | 'failed'>;
  errorMessage?: string | null;
  referenceAnswerVersion: number;
  modelResult: ModelResult | null;
  finalResult: FinalResult | null;
  nameMatchStatus: NameMatchStatus;
  nameMatchUpdatedAt?: string | null;
  nameMatchSource?: string | null;
  /** 第十轮：人工复核标记（继续/暂停不会覆盖已完成；重新批阅全部会覆盖并清空）。 */
  reviewedAt?: string | null;
  updatedAt: string;
}

export interface SaveFinalResultOptions {
  nameMatchStatus?: NameMatchStatus;
  nameMatchUpdatedAt?: string | null;
  nameMatchSource?: string | null;
  /** 第十轮：是否标记为人工复核；名册/身份关联等非复核保存传 false。 */
  reviewed?: boolean;
}

export interface BackgroundJob {
  id: string;
  kind: JobKind;
  projectId: string;
  projectName: string;
  referenceAnswerVersion?: number;
  status: JobStatus;
  progress: number;
  speed: number;
  eta: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  abortable: boolean;
  currentPaperLabel?: string;
  summary: string;
  runtimeLogs: string[];
  streamPreviewText: string;
  streamReasoningText: string;
}

export type LlmUsageSource =
  | 'answer-generation'
  | 'grading-paper'
  | 'grading-rubric'
  | 'settings-test'
  | 'smart-name-match'
  | 'score-postprocess-ai-script'
  | 'wenyan-grading'
  | 'wenyan-rubric'
  | 'wenyan-knowledge'
  | 'wenyan-omr'
  | 'wenyan-vision'
  | 'wenyan-reference';

/**
 * Per-provider price table. Stored as plain configuration (`pricing_json` on
 * `model_providers`), never as a secret. `null`/absent means "do not estimate
 * cost for this provider" — usage is still recorded and counted.
 */
export interface LlmPricingSettings {
  currency: string;
  /**
   * 计费方式（第八轮）：
   * - `token`：按输入/输出/缓存/思考 Token 单价估算（默认，缺省即 token）；
   * - `electricity`：本地模型按电费估算——平均功耗(W) × 调用耗时(h) ÷ 1000 × 电价(元/度)。
   */
  mode?: 'token' | 'electricity';
  inputPerMillion: number;
  outputPerMillion: number;
  cacheReadPerMillion: number;
  cacheWritePerMillion: number;
  reasoningPerMillion: number;
  /** 电价（每 kWh，币种同 currency）；mode=electricity 时必填。 */
  electricityPerKwh?: number;
  /** 平均功耗（瓦）；mode=electricity 时必填。 */
  averagePowerW?: number;
}

export interface LlmUsageRecord {
  id: string;
  source: LlmUsageSource;
  /** Human-readable label for the source bucket (from getSourceLabel). */
  sourceLabel: string;
  label: string;
  model: string;
  /** 本次调用关联的答卷 / 学生（如“陈逸涵(65分)1面”）；全局调用为 null。 */
  paperId: string | null;
  paperLabel: string | null;
  /** 本次调用关联的题目（如“37（1）”或“第37（1）、37（2）题”）；无题目上下文为 null。 */
  questionId: string | null;
  questionLabel: string | null;
  /** Snapshot metadata captured at call time; null for legacy records. */
  providerId: string | null;
  providerName: string | null;
  profileId: string | null;
  /** True when the record's provider currently has pricing configured. */
  hasPricing: boolean;
  /** Effective provider pricing used for the estimate, or null when unpriced. */
  pricing: LlmPricingSettings | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  billableInputTokens: number;
  billableOutputTokens: number;
  totalTokens: number;
  /** 本次调用耗时（ms）；旧记录/无法测量时为 null。电费估算依赖它。 */
  durationMs: number | null;
  /** 电费计费时的预估耗电量（kWh）；非电费计费/缺耗时时为 null。 */
  estimatedEnergyKwh: number | null;
  estimatedCost: number;
  createdAt: string;
}

export interface LlmUsageRecordPage {
  page: number;
  pageSize: number;
  total: number;
  records: LlmUsageRecord[];
}

export interface LlmUsageBreakdownItem {
  source: LlmUsageSource;
  label: string;
  requestCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  estimatedCost: number;
  /** Estimated cost grouped by currency; empty when every request is unpriced. */
  estimatedCostByCurrency: Record<string, number>;
  pricedRequestCount: number;
  unpricedRequestCount: number;
}

export interface LlmUsageSummary {
  requestCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  billableInputTokens: number;
  billableOutputTokens: number;
  totalTokens: number;
  /** Numeric sum of estimates; use estimatedCostByCurrency when currencies mix. */
  estimatedCost: number;
  estimatedCostByCurrency: Record<string, number>;
  /** Requests whose provider has pricing configured. */
  pricedRequestCount: number;
  /** Requests that were recorded without a priced provider (no estimate). */
  unpricedRequestCount: number;
  breakdown: LlmUsageBreakdownItem[];
}

export interface ProjectDetail {
  project: ProjectMeta;
  referenceAnswerMarkdown: string;
  originals: PaperRecord[];
  scans: PaperRecord[];
  results: ResultRecord[];
  recentJobs: BackgroundJob[];
}

export interface ProjectRubricDebug {
  projectId: string;
  referenceAnswerVersion: number;
  rubricPath: string;
  exists: boolean;
  updatedAt: string | null;
  rubricJson: string;
  rubricData: unknown | null;
}

export type ResultExportScope = 'graded' | 'graded-and-verified';

export interface ExportResultsOptions {
  scope?: ResultExportScope;
  targetPath?: string;
}

export interface ExportResultsExcelOptions {
  targetPath?: string;
}

export interface ExportQuestionAccuracyExcelOptions {
  targetPath?: string;
}

export interface CreateProjectInput {
  name: string;
  basePath: string;
  gradingConcurrency?: number;
  drawRegions?: boolean;
  defaultImageDetail?: ImageDetailLevel;
  enableScanPostProcess?: boolean;
  skipScanProcessing?: boolean;
  scanMarginRatio?: number;
}

export interface CreateProjectValidationResult {
  available: boolean;
  message: string | null;
  targetRootPath: string;
}

export interface ImportOriginalImagesResult {
  projectId: string;
  addedPaperCount: number;
  addedPageCount: number;
}

/**
 * 第九轮：批量扫描导入（多页答题卡 / 文印室 PDF）。
 * - 每个 PDF 渲染为若干页；图片为 1 页；
 * - `pagesPerPaper` 固定每份答卷页数（1..20）；
 * - `order`：`student-major` 学生连续（A 第1..N页 → B 第1..N页）；
 *   `page-major` 按页先扫（所有学生第1页 → 所有第2页 → …）；
 * - `scope`：`per-file` 每个 PDF/文件独立分卷（扫描批次通常完整包含若干学生）；
 *   `combined` 所有 PDF 合并为一个页流后再分卷。
 */
export type ScanImportOrder = 'student-major' | 'page-major';
export type ScanImportScope = 'per-file' | 'combined';
export interface ScanImportOptions {
  pagesPerPaper: number;
  order: ScanImportOrder;
  scope: ScanImportScope;
}
export interface ScanImportSource {
  index: number;
  name: string;
  kind: 'pdf' | 'image';
  pageCount: number;
}
export interface ScanImportPageRef {
  sourceIndex: number;
  /** 0-based page index inside the source PDF (images always 0). */
  pageInSource: number;
  /** 人可读标签，如 `1班.pdf · 第 2 页`。 */
  label: string;
}
export interface ScanImportGroup {
  index: number;
  paperCode: string;
  pages: ScanImportPageRef[];
}
export interface ScanImportPreview {
  sources: ScanImportSource[];
  pages: ScanImportPageRef[];
  groups: ScanImportGroup[];
  totalPages: number;
  pagesPerPaper: number;
  order: ScanImportOrder;
  scope: ScanImportScope;
  /** 每份页数/总页数不能整除、源文件读取失败等提示。 */
  warnings: string[];
  /** 是否按当前规则可自动分卷（每份页数能整除；每份 1 页时始终可）。 */
  canCommit: boolean;
  /** 仅用于 E2E/排查：分卷规则摘要。 */
  summary: string;
}
export interface ScanImportPreviewInput {
  filePaths: string[];
  options: ScanImportOptions;
}
export interface ScanImportCommitInput {
  filePaths: string[];
  /** 预览返回/用户确认后的分组；页码引用按 (sourceIndex, pageInSource)。 */
  groups: Array<{
    paperCode?: string;
    pages: Array<{ sourceIndex: number; pageInSource: number }>;
  }>;
  options?: ScanImportOptions;
}
export interface ScanImportCommitResult {
  projectId: string;
  addedPaperCount: number;
  addedPageCount: number;
  paperCodes: string[];
  warnings: string[];
}

export interface StartJobOptions {
  skipCompleted?: boolean;
}

export type TaskUpdateHandler = (tasks: BackgroundJob[]) => void;
export type ProjectUpdateHandler = (projects: ProjectMeta[]) => void;
export type DebugLogHandler = (entry: DebugLogEntry) => void;

export type ModelProtocol = 'openai-compatible' | 'strata';
export type ModelAuthType = 'bearer' | 'x-api-key' | 'none';
export type ModelRole = 'grader' | 'vision' | 'omr_qid' | 'rubric_assistant';
export type ModelReasoningEffort = 'none' | 'low' | 'medium' | 'high';
export type ApiKeyStorage = 'safeStorage' | 'plaintext' | 'none';

export interface RemoteModelItem {
  id: string;
  ownedBy?: string;
  label?: string;
}

export interface ProviderView {
  id: string;
  name: string;
  protocol: ModelProtocol;
  baseUrl: string;
  authType: ModelAuthType;
  hasApiKey: boolean;
  apiKeyStorage: ApiKeyStorage;
  models: RemoteModelItem[];
  modelsFetchedAt: string | null;
  /** Optional cost-estimation price table; null means "do not estimate". */
  pricing: LlmPricingSettings | null;
  createdAt: string;
  updatedAt: string;
}

export interface SaveProviderInput {
  id?: string;
  name: string;
  protocol: ModelProtocol;
  baseUrl: string;
  authType: ModelAuthType;
  apiKey?: string;
  clearApiKey?: boolean;
  allowPlaintextSecret?: boolean;
  /**
   * Optional cost-estimation price table (plain configuration, not a secret).
   * `null` or omitted clears/disables estimation for this provider.
   */
  pricing?: LlmPricingSettings | null;
}

export interface ModelProfileView {
  id: string;
  providerId: string;
  modelId: string;
  alias: string;
  contextLimit: number;
  defaultConcurrency: number;
  timeoutMs: number;
  supportsVision: boolean;
  reasoningEffort: ModelReasoningEffort;
  /**
   * 第十四轮：最大思考预算（token；0 = 不限制）。
   * 本地 Strata/兼容网关会作为 `reasoning_budget_tokens` 发送；Qwen4 会据此在
   * 思考达到预算后收束并留出答案空间。云端供应商不自动发送该非标准字段。
   */
  reasoningBudgetTokens: number;
  extraBody: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface SaveModelProfileInput {
  id?: string;
  providerId: string;
  modelId: string;
  alias: string;
  contextLimit: number;
  defaultConcurrency: number;
  timeoutMs: number;
  supportsVision: boolean;
  reasoningEffort: ModelReasoningEffort;
  /** 最大思考预算（token；0 = 不限制）；不传时更新保留旧值、新建默认 0。 */
  reasoningBudgetTokens?: number;
  extraBody: Record<string, unknown>;
}

export interface RoleBindingView {
  role: ModelRole;
  profileId: string | null;
  effectiveProfileId: string | null;
  updatedAt: string | null;
}

export interface ModelCenterNotice {
  code: string;
  message: string;
}

export interface ModelCenterState {
  providers: ProviderView[];
  profiles: ModelProfileView[];
  bindings: Record<ModelRole, RoleBindingView>;
  secretStorageAvailable: boolean;
  notices: ModelCenterNotice[];
  migration: { migrated: boolean; migratedAt: string | null };
}

export interface ProviderModelCatalog {
  providerId: string;
  models: RemoteModelItem[];
  fetchedAt: string;
}

export interface ConnectionTestResult {
  ok: boolean;
  providerId: string;
  profileId: string;
  modelId: string;
  endpoint: string;
  latencyMs: number;
  message: string;
  httpStatus?: number;
}

export interface StrataGatewayStatus {
  providerId: string;
  reachable: boolean;
  loadedModel: string | null;
  activityState: string | null;
  phase: string | null;
  tokPerSecond: number | null;
  prefillTokPerSecond: number | null;
  queued: number;
  gatewayModels: string[];
  gatewayActiveModel: string | null;
  activeSlots: ModelRole[];
  polledAt: string;
  error: string | null;
}

/* ---------------------------------------------------------------------------
 * 模型实时监控（模型中心顶部监控面板）
 * 应用内调用由主进程追踪；prefill/decode 实测来自本机 Strata 网关 /metrics。
 * ------------------------------------------------------------------------- */

export interface ModelMonitorGatewayActivity {
  state: string | null;
  phase: string | null;
  promptTokens: number | null;
  promptRead: number | null;
  promptTotal: number | null;
  generated: number | null;
  maxTokens: number | null;
  elapsedSeconds: number | null;
  /** 当前 decode 速度（tokens/s）。 */
  decodeTokPerSecond: number | null;
  /** 本次调用的平均 decode 速度（tokens/s）。 */
  decodeTokPerSecondMean: number | null;
  /** 当前 prompt 预填充速度（tokens/s）。 */
  prefillTokPerSecond: number | null;
  reusedTokens: number | null;
  parallel: number | null;
  running: number | null;
  queued: number | null;
  waiting: number | null;
  slots: Array<{ slot: number; state: string; heldTokens: number | null }>;
}

export interface ModelMonitorGatewayRequest {
  id: string;
  startedAt: string;
  durationMs: number | null;
  promptTokens: number | null;
  reusedTokens: number | null;
  outputTokens: number | null;
  prefillMs: number | null;
  decodeMs: number | null;
  /** prefill 速度：新读入 token / prefill 时间（tokens/s）。 */
  prefillTokPerSecond: number | null;
  /** decode 速度（tokens/s）。 */
  decodeTokPerSecond: number | null;
  firstTokenSeconds: number | null;
  finish: string | null;
}

export interface ModelMonitorCall {
  id: string;
  status: 'running' | 'completed' | 'failed';
  source: string;
  sourceLabel: string;
  label: string;
  model: string;
  providerName: string | null;
  role: ModelRole | null;
  paperId: string | null;
  paperLabel: string | null;
  questionId: string | null;
  questionLabel: string | null;
  startedAt: string;
  durationMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  /** 与该调用匹配的 Strata 引擎实测；未匹配/非本机 Strata 时为 null。 */
  engine: ModelMonitorGatewayRequest | null;
  /** 无引擎实测时的整体估算（output / 总耗时），仅供兜底显示。 */
  estimatedDecodeTokPerSecond: number | null;
}

export interface ModelMonitorSnapshot {
  sampledAt: string;
  gateway: {
    available: boolean;
    baseUrl: string | null;
    providerName: string | null;
    model: string | null;
    activity: ModelMonitorGatewayActivity | null;
    recentRequests: ModelMonitorGatewayRequest[];
    cache: {
      requests: number;
      requestsReused: number;
      reusedTokens: number;
      promptTokens: number;
      reuseRate: number;
    } | null;
    totals: {
      requests: number;
      promptTokens: number;
      reusedTokens: number;
      outputTokens: number;
      promptMs: number;
      decodeMs: number;
    } | null;
    hardware: {
      gpuUtil: number | null;
      gpuTemp: number | null;
      gpuPower: number | null;
      ramUsedGb: number | null;
      ramTotalGb: number | null;
    } | null;
    error: string | null;
  };
  /** 应用内正在进行的模型调用（含学生/题号/任务上下文）。 */
  activeCalls: ModelMonitorCall[];
  /** 应用内最近完成的调用（新→旧，含引擎实测匹配）。 */
  recentCalls: ModelMonitorCall[];
  /** 网关最近请求里没有匹配到应用调用的部分（外部客户端/未知来源）。 */
  externalRequests: ModelMonitorGatewayRequest[];
}

/* ---------------------------------------------------------------------------
 * 文砚判阅卷工作台（阶段 2）
 * 考试复用 projects，答卷复用 paper_records；以下为文砚判专用数据。
 * ------------------------------------------------------------------------- */

export type WenyanQuestionType =
  | 'ai'
  | 'exact'
  | 'numeric'
  | 'multi'
  | 'keyword'
  | 'regex'
  | 'manual'
  | 'choice';

export interface WenyanQuestion {
  id: string;
  label?: string;
  type: WenyanQuestionType | string;
  points: number;
  standard?: string;
  rubric: { text: string };
  /** 以下为文砚判引擎可选字段，工作台原样透传。 */
  keywords?: string[] | string;
  keywordPoints?: unknown;
  tolerance?: number;
  regex?: string;
  caseSensitive?: boolean;
  allOrNothing?: boolean;
  visual?: boolean | string;
  pointPlan?: unknown;
  /** 单题独立批阅方式覆盖：inherit=跟随全局，manual=仅人工（跳过OCR与判分），two-pass=两步阅卷，single=单次调用。 */
  passModeOverride?: 'inherit' | 'manual' | 'two-pass' | 'single';
  /** 单题独立判分模型预设 ID（空串/未设表示跟随全局判分模型）。 */
  graderProfileId?: string;
  /** 单题独立识别方式/模型预设 ID（仅两步阅卷生效：空串跟随全局，'__local__' 强制本地 PaddleOCR，其余为指定视觉模型预设 ID）。 */
  ocrProfileId?: string;
  [key: string]: unknown;
}

export interface WenyanExamConfig {
  projectId: string;
  subject: string;
  stage: string;
  notes: string;
  referenceText: string;
  materials: Record<string, unknown>;
  questions: WenyanQuestion[];
  confidenceThreshold: number;
  rounding: number;
  ignoreRedInk: boolean;
  recognitionEngine: 'cloud' | 'local' | string;
  passMode: 'two-pass' | 'single' | string;
  updatedAt: string | null;
}

export type WenyanExamConfigInput = Omit<
  WenyanExamConfig,
  'projectId' | 'updatedAt'
>;

export type WenyanRegionKind = 'identity' | 'question';

export interface WenyanRegion {
  id: string;
  projectId: string;
  paperId: string;
  pageIndex: number;
  kind: WenyanRegionKind;
  qid: string;
  /** 相对于该页图片宽高的归一化坐标，范围 0–1。 */
  x: number;
  y: number;
  width: number;
  height: number;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface WenyanRegionInput {
  id?: string;
  paperId: string;
  pageIndex: number;
  kind: WenyanRegionKind;
  qid?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** 画完/保存后把当前答卷的整套区域复制到全部答卷。 */
  applyToAll?: boolean;
}

export interface WenyanQuestionResult {
  qid: string;
  label?: string;
  type?: string;
  points?: number;
  studentAnswer?: string;
  standard?: string;
  score: number;
  maxScore: number;
  zeroReason?: string | null;
  scoreIssues?: string[];
  gradeMissing?: boolean;
  uncertain?: boolean;
  visual?: string;
  status?: 'correct' | 'wrong' | string;
  needsAttention?: boolean;
  infoNotes?: string[];
  reason?: string;
  confidence?: number | null;
  breakdown?: Array<{
    name?: string;
    max?: number;
    score?: number;
    evidence?: string;
    note?: string;
  }> | null;
  deduction?: unknown;
  pages?: number[] | null;
  [key: string]: unknown;
}

export interface WenyanSheetResult {
  sheetId: string;
  name: string;
  pageCount?: number;
  status: 'done' | 'error' | string;
  error?: { code?: string; message: string; details?: unknown } | null;
  studentId?: string;
  studentName?: string;
  grade?: string;
  className?: string;
  items?: unknown[];
  raw?: string;
  logs?: string[];
  results?: WenyanQuestionResult[];
  total?: number;
  fullScore?: number;
  counts?: { total: number; correct: number; wrong: number; review?: number };
  wrong?: string[];
  elapsedMs?: number;
  omrMode?: 'bubble' | 'hand' | 'mixed';
  alignment?: unknown;
  handBoxes?: unknown;
  /** 按归一化题号存储的 OCR 缓存指纹，用于两步阅卷自动复用抄录结果。 */
  ocrFingerprints?: Record<string, string>;
  [key: string]: unknown;
}

export interface WenyanRawResult {
  projectId: string;
  paperId: string;
  status: 'completed' | 'failed' | string;
  result: WenyanSheetResult;
  errorMessage: string | null;
  updatedAt: string;
}

/**
 * 第十轮：模型任务体系。
 * - `kind` 区分批阅/试阅/仅客观题/身份识别；所有批处理模型调用共用任务表与暂停/继续控制。
 * - `paused / interrupted / partial / failed` 可继续；`cancelled / completed` 不可继续。
 */
export type WenyanJobKind = 'grading' | 'trial' | 'omr' | 'identity';

export type WenyanJobStatus =
  | 'queued'
  | 'running'
  | 'pausing'
  | 'paused'
  | 'resuming'
  | 'interrupted'
  | 'cancelling'
  | 'cancelled'
  | 'completed'
  | 'partial'
  | 'failed';

/** 单份答卷在任务中的检查点阶段（`stage` = 已完成的最远阶段）。 */
export type WenyanJobItemStage =
  | 'pending'
  | 'identity'
  | 'omr'
  | 'recognize'
  | 'grade'
  | 'done';

export type WenyanJobItemStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed';

export interface WenyanJobItem {
  jobId: string;
  projectId: string;
  paperId: string;
  paperCode: string;
  stage: WenyanJobItemStage;
  status: WenyanJobItemStatus;
  attempt: number;
  error: string | null;
  updatedAt: string;
}

export interface WenyanJobSlot {
  role: ModelRole;
  active: number;
}

export interface WenyanGradingJob {
  id: string;
  projectId: string;
  kind: WenyanJobKind;
  status: WenyanJobStatus;
  total: number;
  completed: number;
  failed: number;
  /** 尚未完成且未失败（含暂停/中断后待续）的份数：total - completed - failed。 */
  pending: number;
  progress: number;
  currentPaperId: string | null;
  currentPaperLabel: string | null;
  summary: string;
  logs: string[];
  slots: WenyanJobSlot[];
  pausedAt: string | null;
  interruptedAt: string | null;
  errorCode: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/** 继续任务前检测到的变更（快照 vs 当前项目）。 */
export interface WenyanTaskChanges {
  config: boolean;
  regions: boolean;
  omr: boolean;
  roster: boolean;
  memory: boolean;
  model: boolean;
  papersAdded: number;
  papersRemoved: number;
}

export interface WenyanResumeInfo {
  job: WenyanGradingJob;
  items: WenyanJobItem[];
  changed: WenyanTaskChanges;
  changedFields: string[];
  pendingPaperIds: string[];
  completedPaperIds: string[];
  failedPaperIds: string[];
  /** 已完成结果中带人工复核标记的份数（重新批阅全部会覆盖，需要确认）。 */
  manualReviewedCount: number;
}

export type WenyanOmrRuleMode = 'single' | 'partial' | 'exact';
export type WenyanOmrMode = 'bubble' | 'hand';
export type WenyanOmrAlignMotion = 'affine' | 'homography';

export interface WenyanAlignStatus {
  available: boolean;
  templateReady: boolean;
  reason: string;
  engine?: string;
}

export interface WenyanOmrRule {
  mode: WenyanOmrRuleMode;
  maxSelect?: number;
  correctPoint?: number;
  wrongPoint?: number;
}

/** Per-question overrides for multi-select scoring; absent fields inherit globals. */
export interface WenyanOmrRuleOverride {
  maxSelect?: number;
  correctPoint?: number;
  wrongPoint?: number;
}

export interface WenyanOmrLayout {
  columns: number;
  rowsPerColumn: number;
  labelRatio: number;
  topSkip: number;
  bottomSkip: number;
  /** 选项格之间的水平间距比例；默认 0.03。 */
  gapRatio?: number;
}

export interface WenyanOmrRegion {
  pageIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WenyanOmrBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * One OMR block. Multiple blocks can live on the same page or on different
 * pages; question numbers are assigned cumulatively in blocks order.
 */
export interface WenyanOmrBlock extends WenyanOmrRegion {
  id?: string;
  questionCount?: number;
  /** 可选自定义题号列表（用于语文等非连续、穿插在主观题间的选择题，如 ["1","2","3"] 或 ["6","7","10"]）；省略时按顺延编号。 */
  questionNumbers?: string[];
  columns?: number;
  optionCount?: number;
  /**
   * 异形分栏：按列给出每列题数，例如 [5,5,5,1]。与 questionCount 之和一致；
   * 省略时按 columns 自动均分。提供后 columns 以数组长度为准。
   */
  columnCounts?: number[];
  /** 本块作答方式；省略时跟随全局 omr.mode。 */
  mode?: WenyanOmrMode;
  /**
   * 手动网格逐块覆盖（均相对于本块裁剪图；省略时继承全局 layout）。
   * 用于自动定位不完整或版式与默认值不同的块。
   */
  labelRatio?: number;
  topSkip?: number;
  bottomSkip?: number;
  gapRatio?: number;
  locatedBoxes?: Array<Array<WenyanOmrBox | null>> | null;
}

export interface WenyanOmrConfigInput {
  enabled: boolean;
  questionCount: number;
  optionCount: number;
  scores: number[];
  answerKey: string;
  modes: WenyanOmrRuleMode[];
  multiMaxSelect: number;
  wrongPoint: number;
  /** 总题数增加时新增题的默认分值与判分方式；已有题目不受影响。 */
  defaultScore?: number;
  defaultMode?: WenyanOmrRuleMode;
  layout: WenyanOmrLayout;
  /** Legacy single-block geometry; mirrored from regions[0] when saving. */
  region: WenyanOmrRegion | null;
  /** Legacy first-block located boxes; mirrored from regions[0] when saving. */
  locatedBoxes: Array<Array<WenyanOmrBox | null>> | null;
  /** Canonical multi-block list; when empty/omitted at IPC level, region is used. */
  regions: WenyanOmrBlock[];
  /** Per-question multi-select overrides; empty/omitted fields fall back to globals. */
  ruleOverrides?: WenyanOmrRuleOverride[];
  mode: WenyanOmrMode;
  alignEnabled: boolean;
  alignMinCorrelation: number;
  alignMaxSide: number;
  alignMotion: WenyanOmrAlignMotion;
}

export interface WenyanOmrConfig extends WenyanOmrConfigInput {
  regions: WenyanOmrBlock[];
  ruleOverrides: WenyanOmrRuleOverride[];
  projectId: string;
  rules: WenyanOmrRule[];
  updatedAt: string | null;
}

export interface WenyanOmrRawResult {
  projectId: string;
  paperId: string;
  status: 'completed' | 'failed' | string;
  result: WenyanSheetResult;
  errorMessage: string | null;
  updatedAt: string;
}

export interface WenyanRosterStudent {
  studentId: string;
  studentName: string;
  className: string;
}

export interface WenyanRosterSummary {
  id: string;
  name: string;
  fileName: string;
  count: number;
  createdAt: string;
  updatedAt: string;
}

export interface WenyanRosterPreviewRow {
  paperId: string;
  paperCode: string;
  current: WenyanRosterStudent;
  status: string;
  suggested: string;
  linked: boolean;
  suggest: {
    studentId: string;
    studentName: string;
    kind: string;
    /** 第十三轮：匹配依据（学号一致/班级一致/姓名 OCR 相近/学号片段…）。 */
    reasons?: string[];
    autoLink?: boolean;
  } | null;
  /** 第十三轮：本行匹配依据（精确学号冲突、多候选、已关联等也展示）。 */
  reasons?: string[];
  /** 第十三轮：多候选/精确冲突时的候选列表，供人工核对。 */
  candidates?: Array<{
    studentId: string;
    studentName: string;
    className?: string;
    score?: number;
    reasons?: string;
  }>;
}

export interface WenyanRosterPreview {
  rows: WenyanRosterPreviewRow[];
  absent: WenyanRosterStudent[];
  suspect: number;
  ambiguous: number;
}

export interface WenyanRosterState {
  rosters: WenyanRosterSummary[];
  activeRosterId: string;
  autoAdopt: boolean;
  students: WenyanRosterStudent[];
  preview: WenyanRosterPreview | null;
}

export interface WenyanAnalyticsThresholds {
  passLine: number;
  excellentLine: number;
}

export interface WenyanAnalyticsSummary {
  count: number;
  excluded: number;
  absent: number;
  average: number;
  max: number;
  min: number;
  passRate: number;
  excellentRate: number;
}

export interface WenyanAnalyticsClass {
  className: string;
  count: number;
  average: number;
  max: number;
  min: number;
  averageRate: number;
  passRate: number;
  excellentRate: number;
  objectiveAverage: number;
  subjectiveAverage: number;
}

export interface WenyanAnalyticsQuestion {
  qid: string;
  title: string;
  category: 'objective' | 'subjective';
  count: number;
  average: number;
  fullScore: number;
  /** 得分率（0..1），数值越高越容易。 */
  difficulty: number;
  /** 前后 27% 得分率之差；两组总分重叠时为空。 */
  discrimination: number | null;
}

export interface WenyanAnalytics {
  projectId: string;
  generatedAt: string;
  thresholds: WenyanAnalyticsThresholds;
  summary: WenyanAnalyticsSummary;
  scoreDistribution: Array<{ score: number; count: number }>;
  classes: WenyanAnalyticsClass[];
  questions: WenyanAnalyticsQuestion[];
}

/** 身份区读取与名册模糊匹配结果（每份答卷一条）。 */
export interface WenyanIdentityRead {
  paperId: string;
  pageIndex: number;
  rawText: string;
  studentId: string;
  studentName: string;
  className: string;
  source: 'local' | 'cloud' | 'manual' | string;
  /**
   * 学号匹配 / 学号匹配·姓名不符 / 学号匹配·班级不符 / 疑似·学号形近 /
   * 疑似·学号+班级命中 / 疑似·姓名命中 / 需核对·候选 N 人 / 未匹配 /
   * 姓名或班级不符 / 未识别
   */
  status: string;
  matchKind: string;
  matchedStudentId: string;
  matchedStudentName: string;
  linked: boolean;
  /** 第十三轮：匹配依据（如“学号一致 + 班级一致 + 姓名 OCR 不符”）。 */
  reasons?: string[];
  updatedAt: string;
}

export interface WenyanIdentityBatchResult {
  processed: number;
  linked: number;
  failed: number;
  notes: string[];
}

export interface WenyanWorkbenchState {
  config: WenyanExamConfig;
  regions: WenyanRegion[];
  identityReads: WenyanIdentityRead[];
  results: WenyanRawResult[];
  omr: WenyanOmrConfig;
  omrResults: WenyanOmrRawResult[];
  alignStatus: WenyanAlignStatus;
  roster: WenyanRosterState;
  activeJob: WenyanGradingJob | null;
  /** 暂停/中断/部分失败的可继续任务（若有；与 activeJob 互斥展示）。 */
  resumableJob: WenyanGradingJob | null;
  /** 当前 activeJob 或 resumableJob 的逐份检查点/完成标记。 */
  taskItems: WenyanJobItem[];
  recentJobs: WenyanGradingJob[];
}

export type WenyanJobUpdateHandler = (job: WenyanGradingJob) => void;

export interface WenyanQidRegionInput {
  paperId: string;
  pageIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
  baseHint?: string;
  subMode?: 'split' | 'merge';
  /** 第十轮：单次调用停止/暂停操作 ID。 */
  operationId?: string;
}

export interface WenyanDetectedQid {
  raw: string;
  base: string;
  sub: string;
  score: number | null;
  source: number;
  baseSource?: string;
  pending?: boolean;
  isParent?: boolean;
  conflict?: string;
}

export interface WenyanQidDetectionResult {
  qids: WenyanDetectedQid[];
  raw: string;
  notes: string[];
}

export interface WenyanQidBatchRegionInput {
  pageIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
  baseHint?: string;
  subMode?: 'split' | 'merge';
}

export interface WenyanQidBatchInput {
  paperId: string;
  regions: WenyanQidBatchRegionInput[];
  /** 第十轮：单次调用停止/暂停操作 ID。 */
  operationId?: string;
}

/**
 * 阅卷助手附件（第八轮）。渲染层读取用户选择的图片/文档后传入：
 * - 图片：`dataUrl`（webp/jpeg/png data URL，前端已压缩）；
 * - 文本类（txt/md/json/csv/jsonl/yaml/yml/html/xml/log）：`text`；
 * - PDF / Word(.docx) 等二进制：`base64`（不含 data: 前缀），由主进程解析成文本或页面图片。
 */
export interface WenyanAssistantAttachment {
  name: string;
  mimeType: string;
  /** image data URL（含 data:image/... 前缀）。 */
  dataUrl?: string;
  /** 纯文本内容（文本类附件）。 */
  text?: string;
  /** 二进制 base64（PDF / docx 等）。 */
  base64?: string;
}

/** 阅卷助手对项目设置的结构化修改（除题目 suggestions 外的通用设置）。 */
export interface WenyanAssistantEdits {
  /** 考试配置：subject / stage / notes / referenceText / confidenceThreshold / rounding / ignoreRedInk / recognitionEngine / passMode 的任意子集。 */
  examConfig?: Record<string, unknown>;
  /** 材料映射整表替换；null 表示清空。 */
  materials?: Record<string, unknown> | null;
  /** 项目设置：name / gradingConcurrency / defaultImageDetail / scanMarginRatio / enableScanPostProcess / skipScanProcessing / drawRegions 的任意子集。 */
  projectSettings?: Record<string, unknown>;
  /** 机读设置：enabled / questionCount / optionCount / answerKey / scores / modes / multiMaxSelect / wrongPoint 的任意子集。 */
  omrConfig?: Record<string, unknown>;
  /** 新增题目（不填 id 时由前端分配）。 */
  addQuestions?: Array<{
    id?: string;
    label?: string;
    type?: string;
    points?: number;
    standard?: string;
    rubric?: string;
  }>;
  /** 删除题目 id 列表。 */
  deleteQuestionIds?: string[];
}

/** 阅卷助手（原评分细则讨论 chatbot；第八轮升级为可改项目设置、可收图片/文档的通用 agent）。 */
export interface WenyanRubricChatSuggestion {
  qid: string;
  label?: string;
  type?: string;
  points?: number;
  standard?: string;
  rubric?: string;
  reason?: string;
}

export interface WenyanRubricChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  suggestions?: WenyanRubricChatSuggestion[];
  createdAt: string;
}

export interface WenyanRubricChatState {
  projectId: string;
  messages: WenyanRubricChatMessage[];
}

export interface WenyanRubricChatSendResult {
  messages: WenyanRubricChatMessage[];
  assistant: WenyanRubricChatMessage;
  /** 本次回复里除题目 suggestions 外的项目设置修改；无则 null/缺省。 */
  edits?: WenyanAssistantEdits | null;
}

export interface WenyanReferenceAnswerInput {
  /** Data URLs selected by the renderer. */
  images?: string[];
  /** Local image paths (for scripts/tests). */
  imagePaths?: string[];
  /** Optional teacher instructions. */
  prompt?: string;
  /** 第十轮：单次调用暂停/停止用的操作 ID（由渲染层生成）；省略时不可单独取消。 */
  operationId?: string;
}

export interface WenyanReferenceAnswerResult {
  markdown: string;
  summary: string;
  assumptions: string[];
}

/** 全局设置（外观、统计口径）——只作用于本机，不改项目成绩。 */
export type AppAccentTheme = 'teal' | 'ocean' | 'indigo' | 'rose' | 'violet';
export type AppRadiusStyle = 'standard' | 'round';
export type AppSurfaceStyle = 'glass' | 'plain';
export type AppMotionStyle = 'standard' | 'reduced';

export interface AppAppearanceSettings {
  accent: AppAccentTheme;
  radius: AppRadiusStyle;
  surface: AppSurfaceStyle;
  motion: AppMotionStyle;
  /** 自定义背景图片（压缩后的 data URL；空串表示不启用自己的图片）。 */
  backgroundImage: string;
  /** 背景图片上的柔光/遮罩强度 0..0.9，越大文字越清晰。 */
  backgroundDim: number;
}

export interface AppAnalyticsSettings {
  /** 及格线（整卷得分率 0..1）。 */
  passLine: number;
  /** 优秀线（整卷得分率 0..1）。 */
  excellentLine: number;
}

export interface AppSettings {
  appearance: AppAppearanceSettings;
  analytics: AppAnalyticsSettings;
  updatedAt: string | null;
}

export interface AppSettingsInput {
  appearance?: Partial<AppAppearanceSettings>;
  analytics?: Partial<AppAnalyticsSettings>;
}

/**
 * 第九轮：关于本程序 / 检查更新 / 提交反馈。
 * 品牌名为「阅流（GradeFlow）」；版本号继续沿用 NeuroMark 的版本序列。
 * 更新源与反馈链接在 `src/main/services/aboutService.ts` 的 `GRADE_FLOW_LINKS` 中配置，
 * 尚未发布前保持空值并返回 `configured=false`，发布后只填链接即可。
 */
export interface AppAboutAcknowledgement {
  name: string;
  role: string;
  url: string | null;
}
export interface AppAboutInfo {
  name: string;
  englishName: string;
  version: string;
  description: string;
  acknowledgements: AppAboutAcknowledgement[];
  projectUrl: string | null;
  releasesUrl: string | null;
  updateConfigured: boolean;
  feedbackConfigured: boolean;
  license: string;
  copyright: string;
}
export interface AppUpdateResult {
  checkedAt: string;
  /** 是否配置了至少一个更新源（GitHub Release 或国内镜像）。 */
  configured: boolean;
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  /** 本次最新版本信息来源；未配置/未取到时为 `none`。 */
  source: 'github' | 'mirror' | 'none';
  releaseUrl: string | null;
  notes: string | null;
  publishedAt: string | null;
  /** GitHub / 国内镜像下载地址（可分别缺失）；发布后由更新源返回。 */
  downloads: {
    github: string | null;
    mirror: string | null;
  };
  message: string;
  error: string | null;
}
export interface AppFeedbackInfo {
  configured: boolean;
  url: string | null;
  message: string;
}
export interface AppFeedbackOpenResult {
  opened: boolean;
  message: string;
}

/** 全局「提示词管理」：老师长期阅卷习惯的 Markdown 记忆文档。 */
export interface PromptMemoryDocument {
  id: string;
  title: string;
  /** Markdown 正文。 */
  content: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PromptMemoryDocumentInput {
  id?: string;
  title: string;
  content: string;
  enabled?: boolean;
}

export interface PromptMemoryMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
}

export interface PromptMemoryState {
  documents: PromptMemoryDocument[];
  messages: PromptMemoryMessage[];
  /** 由已启用文档拼出的完整前缀（供设置页预览）；未启用任何文档时为空串。 */
  prefixPreview: string;
}

export interface PromptMemoryChatInput {
  message: string;
  /** 阅卷助手（长期记忆）也支持图片/文档附件；解析方式同 WenyanAssistantAttachment。 */
  attachments?: WenyanAssistantAttachment[];
  /** 第十轮：单次调用暂停/停止用的操作 ID（由渲染层生成）。 */
  operationId?: string;
}

export interface PromptMemoryChatResult {
  state: PromptMemoryState;
  reply: string;
  /** 本次对话自动应用的操作摘要（如 `新建《…》` / `更新《…》` / `删除《…》`）。 */
  applied: string[];
}

export interface LocalOcrVulkanDevice {
  id: string;
  name: string;
  totalMiB: number;
  freeMiB: number;
  isIntegrated: boolean;
}

export interface LocalOcrSettings {
  deviceMode: 'auto' | 'cpu' | 'vulkan';
  vulkanDevice: string;
  parallel: number;
  threads: number;
}

export interface LocalOcrDownloadProgress {
  active: boolean;
  target: 'all' | 'runtime' | 'model' | null;
  phase: 'idle' | 'downloading' | 'extracting' | 'verifying' | 'done' | 'error' | 'cancelled';
  currentFile: string;
  fileIndex: number;
  fileCount: number;
  receivedBytes: number;
  totalBytes: number;
  percent: number;
  speedBytesPerSec: number;
  source: string;
  message: string;
  error?: string;
}

export interface LocalOcrStatus {
  rootDir: string;
  runtimeInstalled: boolean;
  modelInstalled: boolean;
  ready: boolean;
  running: boolean;
  port: number;
  activeDevice: string;
  reason: string;
  missing: string[];
  sizes: {
    exe: number;
    model: number;
    mmproj: number;
    template: number;
  };
  settings: LocalOcrSettings;
  devices: LocalOcrVulkanDevice[];
  system: {
    platform: string;
    totalMemBytes: number;
    freeMemBytes: number;
    freeDiskBytes: number;
    cpuCount: number;
  };
  download: LocalOcrDownloadProgress;
  sources: {
    modelRepo: string;
    runtimeTag: string;
    runtimeAsset: string;
  };
  /** 第十四轮：模型中心监控侧栏用（引擎日志路径 + 进程内运行统计）。 */
  logPath?: string;
  stats?: {
    requests: number;
    succeeded: number;
    failed: number;
    active: number;
    totalMs: number;
    lastMs: number;
    lastAt: string;
    lastError: string;
  };
}

export type LocalOcrProgressHandler = (progress: LocalOcrDownloadProgress) => void;

export interface NeuromarkApi {
  app: {
    getPathForFile?: (file: File) => string;
    getVersion: () => Promise<string>;
    getSettings: () => Promise<AppSettings>;
    saveSettings: (input: AppSettingsInput) => Promise<AppSettings>;
    /** 第九轮：关于本程序（品牌/版本/致谢/链接/更新与反馈可用性）。 */
    getAboutInfo: () => Promise<AppAboutInfo>;
    /** 检查更新：GitHub Release + 国内镜像；未配置更新源时返回 configured=false。 */
    checkForUpdates: () => Promise<AppUpdateResult>;
    /** 提交反馈入口状态（链接尚未配置时 configured=false）。 */
    getFeedbackInfo: () => Promise<AppFeedbackInfo>;
    /** 打开反馈链接（未配置时返回 opened=false 与说明，不报错）。 */
    openFeedback: () => Promise<AppFeedbackOpenResult>;
    /** 提示词管理：长期阅卷记忆（Markdown 文档）与记忆助手。 */
    getPromptMemory: () => Promise<PromptMemoryState>;
    savePromptMemoryDocument: (
      input: PromptMemoryDocumentInput,
    ) => Promise<PromptMemoryState>;
    deletePromptMemoryDocument: (id: string) => Promise<PromptMemoryState>;
    clearPromptMemoryMessages: () => Promise<PromptMemoryState>;
    sendPromptMemoryChat: (
      input: PromptMemoryChatInput,
    ) => Promise<PromptMemoryChatResult>;
    getDefaultProjectBasePath: () => Promise<string>;
    setMainWindowTitle: (title: string) => Promise<void>;
    selectDirectory: () => Promise<string | null>;
    selectExportDirectory: () => Promise<string | null>;
    selectImages: () => Promise<string[]>;
    selectPaperImageDirectory: () => Promise<string | null>;
    selectJsonSavePath: (defaultFileName: string) => Promise<string | null>;
    selectExcelSavePath: (defaultFileName: string) => Promise<string | null>;
    openPath: (targetPath: string) => Promise<void>;
    /** 在系统浏览器打开 http(s) 链接（关于页 GitHub / 更新下载 / 反馈）。 */
    openExternal: (url: string) => Promise<boolean>;
    openDevTools: () => Promise<void>;
    enableDebugPanel: () => Promise<void>;
    getDebugLogs: () => Promise<DebugLogEntry[]>;
    onDebugLog: (handler: DebugLogHandler) => () => void;
  };
  projects: {
    create: (input: CreateProjectInput) => Promise<ProjectMeta>;
    validateCreate: (
      input: Pick<CreateProjectInput, 'name' | 'basePath'>,
    ) => Promise<CreateProjectValidationResult>;
    list: () => Promise<ProjectMeta[]>;
    getDetail: (projectId: string) => Promise<ProjectDetail>;
    delete: (projectId: string) => Promise<void>;
    exportBundle: (
      projectId: string,
      options?: { includePapers?: boolean },
    ) => Promise<{ outputPath: string; canceled?: boolean; fileCount: number }>;
    importBundle: () => Promise<{ project: ProjectMeta | null; canceled?: boolean }>;
    updateName: (projectId: string, name: string) => Promise<ProjectMeta>;
    removePaper: (projectId: string, paperId: string) => Promise<ProjectDetail>;
    importOriginalImages: (
      projectId: string,
      filePaths: string[],
    ) => Promise<ImportOriginalImagesResult>;
    importOriginalImageDirectory: (
      projectId: string,
      directoryPath: string,
    ) => Promise<ImportOriginalImagesResult>;
    /** 第九轮：批量扫描导入预览（多页/多 PDF 分卷，不落盘）。 */
    previewImport: (
      projectId: string,
      input: ScanImportPreviewInput,
    ) => Promise<ScanImportPreview>;
    /** 第九轮：按确认后的分卷分组导入，落盘为多页答卷。 */
    commitImport: (
      projectId: string,
      input: ScanImportCommitInput,
    ) => Promise<ScanImportCommitResult>;
    updateSettings: (
      projectId: string,
      settings: ProjectSettings,
    ) => Promise<ProjectMeta>;
    onUpdated: (handler: ProjectUpdateHandler) => () => void;
  };
  scan: {
    start: (
      projectId: string,
      options?: StartJobOptions,
    ) => Promise<BackgroundJob>;
    cancel: (jobId: string) => Promise<void>;
    list: (projectId: string) => Promise<PaperRecord[]>;
  };
  results: {
    list: (projectId: string) => Promise<ResultRecord[]>;
    get: (projectId: string, paperId: string) => Promise<ResultRecord | null>;
    saveFinal: (
      projectId: string,
      paperId: string,
      finalResult: FinalResult,
      options?: SaveFinalResultOptions,
    ) => Promise<ResultRecord>;
    delete: (projectId: string, paperId: string) => Promise<void>;
    exportJson: (
      projectId: string,
      options?: ExportResultsOptions,
    ) => Promise<string>;
    exportExcel: (
      projectId: string,
      options?: ExportResultsExcelOptions,
    ) => Promise<string>;
    exportQuestionAccuracyExcel: (
      projectId: string,
      options?: ExportQuestionAccuracyExcelOptions,
    ) => Promise<string>;
  };
  llmUsage: {
    getSummary: () => Promise<LlmUsageSummary>;
    getRecordPage: (
      page?: number,
      pageSize?: number,
    ) => Promise<LlmUsageRecordPage>;
  };
  tasks: {
    list: () => Promise<BackgroundJob[]>;
    onUpdated: (handler: TaskUpdateHandler) => () => void;
  };
  models: {
    getState: () => Promise<ModelCenterState>;
    saveProvider: (input: SaveProviderInput) => Promise<ModelCenterState>;
    deleteProvider: (providerId: string) => Promise<ModelCenterState>;
    fetchRemoteModels: (providerId: string) => Promise<ProviderModelCatalog>;
    saveProfile: (input: SaveModelProfileInput) => Promise<ModelCenterState>;
    deleteProfile: (profileId: string) => Promise<ModelCenterState>;
    testProfile: (profileId: string) => Promise<ConnectionTestResult>;
    setRoleBinding: (
      role: ModelRole,
      profileId: string | null,
    ) => Promise<ModelCenterState>;
    /** 模型中心实时监控：应用内调用 + Strata 网关 prefill/decode/缓存实测。 */
    getModelMonitor: () => Promise<ModelMonitorSnapshot>;
    getGatewayStatuses: () => Promise<StrataGatewayStatus[]>;
    refreshGatewayStatuses: () => Promise<StrataGatewayStatus[]>;
    onStateUpdated: (
      handler: (state: ModelCenterState) => void,
    ) => () => void;
    onGatewayStatusesUpdated: (
      handler: (statuses: StrataGatewayStatus[]) => void,
    ) => () => void;
  };
  /** 第十轮：单次模型调用（助手/参考答案/细则/自动定位）的暂停/停止操作注册表。 */
  operations: {
    cancel: (operationId: string) => Promise<boolean>;
    cancelAll: () => Promise<number>;
  };
  wenyan: {
    getState: (projectId: string) => Promise<WenyanWorkbenchState>;
    getAnalytics: (projectId: string) => Promise<WenyanAnalytics>;
    saveConfig: (
      projectId: string,
      input: WenyanExamConfigInput,
    ) => Promise<WenyanWorkbenchState>;
    generateRubrics: (
      projectId: string,
      options?: { operationId?: string },
    ) => Promise<WenyanWorkbenchState>;
    generateReferenceAnswer: (
      projectId: string,
      input: WenyanReferenceAnswerInput,
    ) => Promise<WenyanReferenceAnswerResult>;
    saveOmrConfig: (
      projectId: string,
      input: WenyanOmrConfigInput,
    ) => Promise<WenyanWorkbenchState>;
    saveAlignTemplate: (
      projectId: string,
      input: { paperId: string; pageIndex: number },
    ) => Promise<WenyanWorkbenchState>;
    clearAlignTemplate: (projectId: string) => Promise<WenyanWorkbenchState>;
    locateOmrBoxes: (
      projectId: string,
      input: { paperId: string; blockIndex?: number; operationId?: string },
    ) => Promise<WenyanWorkbenchState>;
    importRoster: (
      projectId: string,
      input: { fileName: string; contentBase64: string },
    ) => Promise<WenyanWorkbenchState>;
    setRosterState: (
      projectId: string,
      input: { rosterId?: string; autoAdopt?: boolean },
    ) => Promise<WenyanWorkbenchState>;
    renameRoster: (
      projectId: string,
      rosterId: string,
      name: string,
    ) => Promise<WenyanWorkbenchState>;
    deleteRoster: (
      projectId: string,
      rosterId: string,
    ) => Promise<WenyanWorkbenchState>;
    applyRoster: (
      projectId: string,
      choices: Array<{ paperId: string; studentId: string }>,
    ) => Promise<WenyanWorkbenchState>;
    saveRegion: (
      projectId: string,
      input: WenyanRegionInput,
    ) => Promise<WenyanWorkbenchState>;
    deleteRegion: (
      projectId: string,
      regionId: string,
      options?: { applyToAll?: boolean },
    ) => Promise<WenyanWorkbenchState>;
    applyRegionsToAll: (
      projectId: string,
      input?: { sourcePaperId?: string },
    ) => Promise<WenyanWorkbenchState>;
    recognizeIdentity: (
      projectId: string,
      input: { paperId: string },
    ) => Promise<WenyanWorkbenchState>;
    recognizeIdentities: (
      projectId: string,
      input?: { paperIds?: string[] },
    ) => Promise<WenyanIdentityBatchResult>;
    startGrading: (
      projectId: string,
      options?: {
        paperIds?: string[];
        gradeOnly?: boolean;
        omrOnly?: boolean;
        /** 两步阅卷时强制重跑 OCR，忽略已有抄录缓存。 */
        forceOcr?: boolean;
        /** 第十轮：试阅任务显式标记 kind='trial'（缺省 grading）。 */
        kind?: 'grading' | 'trial';
      },
    ) => Promise<WenyanGradingJob>;
    /** 第十轮：身份识别批处理任务（可暂停/继续/中断恢复）。 */
    startIdentityTask: (
      projectId: string,
      input?: { paperIds?: string[] },
    ) => Promise<WenyanGradingJob>;
    /** 暂停任务：`now` 立即中止在途模型请求；`after-current` 等当前份完成落盘后暂停。 */
    pauseTask: (
      projectId: string,
      jobId: string,
      options?: { mode?: 'now' | 'after-current' },
    ) => Promise<WenyanGradingJob>;
    /** 继续任务：`snapshot` 沿用任务开始快照；`regrade` 按当前配置重新批阅全部。 */
    resumeTask: (
      projectId: string,
      jobId: string,
      options?: { mode?: 'snapshot' | 'regrade'; forceOcr?: boolean },
    ) => Promise<WenyanGradingJob>;
    /** 继续前检查：返回逐份状态、已完成/待续/失败清单与配置变更项。 */
    getResumeInfo: (
      projectId: string,
      jobId: string,
    ) => Promise<WenyanResumeInfo>;
    /** 选择题批阅专区：人工改判某题机读答案，重算该题分数并同步最终结果。 */
    reviewOmrAnswer: (
      projectId: string,
      input: { paperId: string; qid: string; answer: string },
    ) => Promise<WenyanWorkbenchState>;
    /** v0.5.0 按题横向流水线复核：单题原子保存分数、备注与标杆标记，不误标整卷已复核。 */
    reviewQuestionScore: (
      projectId: string,
      input: {
        paperId: string;
        questionId: string;
        score: number;
        status?: string;
        teacherNote?: string;
        isAnchor?: boolean;
      },
    ) => Promise<ResultRecord>;
    /** v0.8.0 导出横向 A4 班级成绩与失分反馈表 PDF（默认仅显示学号，可勾选含姓名）。 */
    exportDiagnosticCardsPdf: (
      projectId: string,
      options?: { includeStudentName?: boolean },
    ) => Promise<{
      outputPath: string;
      cardCount: number;
      pageCount: number;
      canceled?: boolean;
    }>;
    /** 取消/放弃任务（任何可继续或运行中的任务）；已完成的答卷结果保留。 */
    cancelGrading: (
      projectId: string,
      jobId: string,
    ) => Promise<WenyanGradingJob>;
    detectQids: (
      projectId: string,
      input: WenyanQidRegionInput,
    ) => Promise<WenyanQidDetectionResult>;
    detectQidsBatch: (
      projectId: string,
      input: WenyanQidBatchInput,
    ) => Promise<WenyanQidDetectionResult>;
    getRubricChat: (projectId: string) => Promise<WenyanRubricChatState>;
    sendRubricChat: (
      projectId: string,
      input: {
        message: string;
        samplePaperIds?: string[];
        attachments?: WenyanAssistantAttachment[];
        /** 第十轮：单次调用暂停/停止用的操作 ID（由渲染层生成）。 */
        operationId?: string;
      },
    ) => Promise<WenyanRubricChatSendResult>;
    clearRubricChat: (projectId: string) => Promise<WenyanRubricChatState>;
    onJobUpdated: (handler: WenyanJobUpdateHandler) => () => void;
    getLocalOcrStatus: (includeDevices?: boolean) => Promise<LocalOcrStatus>;
    downloadLocalOcr: (
      target?: 'all' | 'runtime' | 'model',
    ) => Promise<LocalOcrStatus>;
    cancelLocalOcrDownload: () => Promise<LocalOcrDownloadProgress>;
    saveLocalOcrSettings: (
      input: Partial<LocalOcrSettings>,
    ) => Promise<LocalOcrStatus>;
    stopLocalOcr: () => Promise<LocalOcrStatus>;
    removeLocalOcr: (
      target?: 'all' | 'runtime' | 'model',
    ) => Promise<LocalOcrStatus>;
    importLocalOcrRuntime: () => Promise<{
      canceled: boolean;
      status: LocalOcrStatus;
    }>;
    importLocalOcrModel: () => Promise<{
      canceled: boolean;
      status: LocalOcrStatus;
    }>;
    onLocalOcrProgress: (handler: LocalOcrProgressHandler) => () => void;
  };
  agent: {
    listSessions: (projectId: string) => Promise<
      Array<{
        id: string;
        projectId: string;
        title: string;
        createdAt: string;
        updatedAt: string;
      }>
    >;
    createSession: (
      projectId: string,
      title?: string,
    ) => Promise<{
      id: string;
      projectId: string;
      title: string;
      createdAt: string;
      updatedAt: string;
    }>;
    deleteSession: (sessionId: string) => Promise<void>;
    listMessages: (sessionId: string) => Promise<
      Array<{
        id: string;
        sessionId: string;
        role: 'user' | 'assistant';
        content: string;
        toolSteps: Array<{
          id: string;
          action: string;
          riskLevel: 'read' | 'write' | 'destructive';
          args: Record<string, unknown>;
          status: 'running' | 'done' | 'error' | 'awaiting_approval' | 'rejected';
          summary: string;
          deepLinks?: Array<{ label: string; uri: string }>;
        }>;
        pendingApproval: {
          id: string;
          action: string;
          args: Record<string, unknown>;
          summary: string;
          resolved?: 'approved' | 'rejected';
        } | null;
        attachments: Array<{ name: string; filePath?: string }>;
        createdAt: string;
      }>
    >;
    send: (payload: {
      sessionId: string;
      projectId: string;
      content: string;
      attachments?: Array<{
        name: string;
        filePath?: string;
        mimeType?: string;
        dataUrl?: string;
        text?: string;
      }>;
    }) => Promise<unknown>;
    abort: (sessionId: string) => Promise<void>;
    resolveApproval: (payload: {
      sessionId: string;
      messageId: string;
      approvalId: string;
      approved: boolean;
    }) => Promise<unknown>;
    getWorkflowStatus: (projectId: string) => Promise<{
      ok: boolean;
      data?: Record<string, unknown>;
      summary: string;
    }>;
    listActions: () => Promise<
      Array<{
        name: string;
        description: string;
        riskLevel: 'read' | 'write' | 'destructive';
      }>
    >;
    onEvent: (handler: (event: any) => void) => () => void;
  };
}
