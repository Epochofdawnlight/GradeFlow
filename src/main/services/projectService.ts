import { randomUUID } from 'node:crypto';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import fs from 'fs-extra';
import ExcelJS from 'exceljs';
import { and, desc, eq, isNull } from 'drizzle-orm';
import PQueue from 'p-queue';
import { pdf } from 'pdf-to-img';
import sharp from 'sharp';
import type {
  CreateProjectValidationResult,
  CreateProjectInput,
  ExportQuestionAccuracyExcelOptions,
  ExportResultsExcelOptions,
  ExportResultsOptions,
  FinalResult,
  ModelResult,
  NameMatchStatus,
  PaperPage,
  PaperRecord,
  ProjectDetail,
  ProjectMeta,
  StudentInfo,
  StudentRosterData,
  StudentRosterColumnField,
  StudentRosterEntry,
  PreviewDisplayOptions,
  WenyanAnalyticsThresholds,
  ProjectSettings,
  ProjectStats,
  ResultRecord,
  ResultExportScope,
  SaveFinalResultOptions,
  ProjectRubricDebug,
  ScanImportCommitInput,
  ScanImportCommitResult,
  ScanImportPreview,
  ScanImportPreviewInput,
} from '@preload/contracts';
import { getDatabase } from '@main/database/client';
import {
  paperRecordsTable,
  projectsTable,
  resultRecordsTable,
  tasksTable,
  wenyanGradingJobsTable,
  wenyanIdentityReadsTable,
  wenyanOmrResultsTable,
  wenyanRawResultsTable,
  wenyanRegionsTable,
  wenyanRosterLinksTable,
  wenyanTaskItemsTable,
} from '@main/database/schema';
import { commitScanImport, previewScanImport } from './batchImportService';
import { processDocumentImage } from './documentScanService';

type ProjectListener = (projects: ProjectMeta[]) => void;

const SUPPORTED_IMAGE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.bmp',
  '.tif',
  '.tiff',
  '.webp',
  '.svg',
]);

const SUPPORTED_IMPORT_EXTENSIONS = new Set([
  ...SUPPORTED_IMAGE_EXTENSIONS,
  '.pdf',
]);

const PDF_RENDER_SCALE = 1.65;
const IMPORT_GROUP_CONCURRENCY = Math.min(
  4,
  Math.max(1, availableParallelism() - 1),
);

const DEFAULT_PROJECT_SETTINGS: ProjectSettings = {
  gradingConcurrency: 1,
  drawRegions: false,
  defaultImageDetail: 'high',
  enableScanPostProcess: true,
  skipScanProcessing: false,
  scanMarginRatio: 1,
  studentRoster: null,
  previewDisplayOptions: {
    showQuestionTags: true,
    showQuestionBoxes: true,
    showQuestionScores: false,
  },
  analytics: {
    passLine: 0.6,
    excellentLine: 0.85,
  },
};

function normalizeStudentInfoText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function computeDisplayedTotal(result: FinalResult): number {
  return result.manualTotalScore ?? result.totalScore;
}

function normalizeStudentRosterEntry(
  entry: unknown,
  index: number,
): StudentRosterEntry | null {
  if (!entry || typeof entry !== 'object') {
    return null;
  }

  const candidate = entry as Record<string, unknown>;
  const studentInfo: StudentInfo = {
    className: normalizeStudentInfoText(candidate.className),
    studentId: normalizeStudentInfoText(candidate.studentId),
    name: normalizeStudentInfoText(candidate.name),
  };

  if (!studentInfo.className && !studentInfo.studentId && !studentInfo.name) {
    return null;
  }

  const rawId = normalizeStudentInfoText(candidate.id);
  return {
    id:
      rawId ||
      `${studentInfo.studentId}::${studentInfo.name}::${studentInfo.className}::${index}`,
    ...studentInfo,
  };
}

function normalizeStudentRosterColumnField(
  value: unknown,
): StudentRosterColumnField {
  if (
    value === 'studentId' ||
    value === 'name' ||
    value === 'className' ||
    value === 'ignore'
  ) {
    return value;
  }

  return 'ignore';
}

function normalizeStudentRoster(
  roster?: Partial<StudentRosterData> | null,
): StudentRosterData | null {
  if (!roster || typeof roster !== 'object') {
    return null;
  }

  const rawText = typeof roster.rawText === 'string' ? roster.rawText : '';
  const columnFields = Array.isArray(roster.columnFields)
    ? roster.columnFields.map((field) =>
        normalizeStudentRosterColumnField(field),
      )
    : [];
  const entries = Array.isArray(roster.entries)
    ? roster.entries
        .map((entry, index) => normalizeStudentRosterEntry(entry, index))
        .filter((entry): entry is StudentRosterEntry => Boolean(entry))
    : [];

  if (!rawText.trim() && entries.length === 0) {
    return null;
  }

  return {
    rawText,
    columnFields,
    entries,
  };
}

function normalizeScanMarginRatio(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_PROJECT_SETTINGS.scanMarginRatio;
  }

  return Math.max(1, value);
}

function createEmptyStats(): ProjectStats {
  return {
    importedPaperCount: 0,
    scannedPaperCount: 0,
    gradedPaperCount: 0,
    averageScore: 0,
    pageCount: 0,
    lastTaskSummary: '尚未启动任务',
  };
}

function toSafeFolderName(name: string): string {
  return name
    .trim()
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, '-');
}

function normalizeProjectName(name: string): string {
  return name.trim();
}

function getProjectTargetRootPath(
  basePath: string,
  projectName: string,
): string {
  return path.join(basePath, toSafeFolderName(projectName));
}

function parseJson<T>(value: string): T {
  return JSON.parse(value) as T;
}

function normalizeAnalyticsThresholds(
  value?: Partial<WenyanAnalyticsThresholds> | null,
): WenyanAnalyticsThresholds {
  const ratio = (input: unknown, fallback: number): number => {
    const num = Number(input);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(1, Math.max(0, Math.round(num * 1000) / 1000));
  };
  return {
    passLine: ratio(value?.passLine, 0.6),
    excellentLine: ratio(value?.excellentLine, 0.85),
  };
}

function normalizePreviewDisplayOptions(
  value?: Partial<PreviewDisplayOptions> | null,
): PreviewDisplayOptions {
  return {
    showQuestionTags: value?.showQuestionTags ?? true,
    showQuestionBoxes: value?.showQuestionBoxes ?? true,
    showQuestionScores: value?.showQuestionScores ?? false,
  };
}

function normalizeProjectSettings(
  settings?: Partial<ProjectSettings> | null,
): ProjectSettings {
  return {
    gradingConcurrency:
      settings?.gradingConcurrency ??
      DEFAULT_PROJECT_SETTINGS.gradingConcurrency,
    drawRegions: settings?.drawRegions ?? DEFAULT_PROJECT_SETTINGS.drawRegions,
    defaultImageDetail:
      settings?.defaultImageDetail ??
      DEFAULT_PROJECT_SETTINGS.defaultImageDetail,
    enableScanPostProcess:
      settings?.enableScanPostProcess ??
      DEFAULT_PROJECT_SETTINGS.enableScanPostProcess,
    skipScanProcessing:
      settings?.skipScanProcessing ??
      DEFAULT_PROJECT_SETTINGS.skipScanProcessing,
    scanMarginRatio: normalizeScanMarginRatio(settings?.scanMarginRatio),
    studentRoster: normalizeStudentRoster(settings?.studentRoster),
    previewDisplayOptions: normalizePreviewDisplayOptions(
      settings?.previewDisplayOptions,
    ),
    analytics: normalizeAnalyticsThresholds(settings?.analytics),
  };
}

function getProjectStructure(rootPath: string) {
  return {
    rootPath,
    originalsDir: path.join(rootPath, 'originals'),
    scannedDir: path.join(rootPath, 'scanned'),
    scanDebugDir: path.join(rootPath, 'scan-debug'),
    referenceDir: path.join(rootPath, 'reference-answer'),
    resultsDir: path.join(rootPath, 'results'),
    exportsDir: path.join(rootPath, 'exports'),
    projectJsonPath: path.join(rootPath, 'project.json'),
    referenceAnswerPath: path.join(
      rootPath,
      'reference-answer',
      'answer_and_score_rule.md',
    ),
  };
}

async function getFileVersion(filePath: string): Promise<number | undefined> {
  if (!(await fs.pathExists(filePath))) {
    return undefined;
  }

  const stats = await fs.stat(filePath);
  return Math.trunc(stats.mtimeMs);
}

async function ensureProjectDirectories(rootPath: string): Promise<void> {
  const structure = getProjectStructure(rootPath);
  await Promise.all([
    fs.ensureDir(structure.originalsDir),
    fs.ensureDir(structure.scannedDir),
    fs.ensureDir(structure.scanDebugDir),
    fs.ensureDir(structure.referenceDir),
    fs.ensureDir(structure.resultsDir),
    fs.ensureDir(structure.exportsDir),
  ]);
}

async function writeProjectManifest(project: ProjectMeta): Promise<void> {
  const structure = getProjectStructure(project.rootPath);
  await fs.writeJson(
    structure.projectJsonPath,
    {
      id: project.id,
      name: project.name,
      referenceAnswerVersion: project.referenceAnswerVersion,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      settings: project.settings,
    },
    { spaces: 2 },
  );
}

function toProjectMeta(row: typeof projectsTable.$inferSelect): ProjectMeta {
  return {
    id: row.id,
    name: row.name,
    rootPath: row.rootPath,
    referenceAnswerVersion: row.referenceAnswerVersion ?? 1,
    stats: parseJson<ProjectStats>(row.statsJson),
    settings: normalizeProjectSettings(
      parseJson<Partial<ProjectSettings>>(row.settingsJson),
    ),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function isSupportedImage(filePath: string): boolean {
  return SUPPORTED_IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function isSupportedImportFile(filePath: string): boolean {
  return SUPPORTED_IMPORT_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function isPdf(filePath: string): boolean {
  return path.extname(filePath).toLowerCase() === '.pdf';
}

async function listSortedFiles(targetDir: string): Promise<string[]> {
  if (!(await fs.pathExists(targetDir))) {
    return [];
  }

  const entries = await fs.readdir(targetDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(targetDir, entry.name))
    .filter(isSupportedImage)
    .sort((left, right) => left.localeCompare(right, 'zh-Hans-CN'));
}

async function listSortedImportFiles(targetDir: string): Promise<string[]> {
  if (!(await fs.pathExists(targetDir))) {
    return [];
  }

  const entries = await fs.readdir(targetDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(targetDir, entry.name))
    .filter(isSupportedImportFile)
    .sort((left, right) => left.localeCompare(right, 'zh-Hans-CN'));
}

async function listSortedSubDirectories(targetDir: string): Promise<string[]> {
  if (!(await fs.pathExists(targetDir))) {
    return [];
  }

  const entries = await fs.readdir(targetDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right, 'zh-Hans-CN'));
}

function normalizeResultPayload(payload: unknown): {
  status: ResultRecord['status'];
  errorMessage?: string | null;
  modelResult: ModelResult;
  finalResult: FinalResult;
  referenceAnswerVersion: number;
  nameMatchStatus: NameMatchStatus;
  nameMatchUpdatedAt?: string | null;
  nameMatchSource?: string | null;
  /** 第十轮：人工复核标记（旧结果/自动计算结果为 null）。 */
  reviewedAt: string | null;
} | null {
  if (!payload || typeof payload !== 'object') {
    return null;
  }

  const candidate = payload as Record<string, unknown>;
  const status =
    candidate.status === 'processing' ||
    candidate.status === 'failed' ||
    candidate.status === 'completed'
      ? candidate.status
      : 'completed';
  const errorMessage =
    typeof candidate.errorMessage === 'string' ? candidate.errorMessage : null;
  if (candidate.modelResult && candidate.finalResult) {
    const referenceAnswerVersion =
      typeof candidate.referenceAnswerVersion === 'number' &&
      Number.isFinite(candidate.referenceAnswerVersion) &&
      candidate.referenceAnswerVersion > 0
        ? Math.trunc(candidate.referenceAnswerVersion)
        : 1;
    return {
      status,
      errorMessage,
      modelResult: candidate.modelResult as ModelResult,
      finalResult: candidate.finalResult as FinalResult,
      referenceAnswerVersion,
      nameMatchStatus:
        candidate.nameMatchStatus === 'verified' ? 'verified' : 'unverified',
      nameMatchUpdatedAt:
        typeof candidate.nameMatchUpdatedAt === 'string'
          ? candidate.nameMatchUpdatedAt
          : null,
      nameMatchSource:
        typeof candidate.nameMatchSource === 'string'
          ? candidate.nameMatchSource
          : null,
      reviewedAt:
        typeof candidate.reviewedAt === 'string' && candidate.reviewedAt
          ? candidate.reviewedAt
          : null,
    };
  }

  if (candidate.studentInfo || candidate.student_info) {
    const legacy = candidate as Record<string, any>;
    const studentInfo = legacy.studentInfo ?? legacy.student_info;
    const questionScores =
      legacy.questionScores ?? legacy.question_scores ?? [];
    const totalScore = legacy.totalScore ?? legacy.total_score ?? 0;
    const overallComment =
      legacy.overallComment ?? legacy.overall_comment ?? '';
    const questionRegions = legacy.questionRegions ?? legacy.question_regions;
    const overallAdviceStrengths =
      legacy.overallAdvice?.strengths ?? legacy.overall_advice?.strengths;
    const overallAdvicePriorityKnowledgePoints =
      legacy.overallAdvice?.priorityKnowledgePoints ??
      legacy.overall_advice?.priority_knowledge_points;
    const overallAdviceAttentionPoints =
      legacy.overallAdvice?.attentionPoints ??
      legacy.overall_advice?.attention_points;

    const modelResult: ModelResult = {
      studentInfo: {
        className: studentInfo.className ?? studentInfo.class_name ?? '',
        studentId: studentInfo.studentId ?? studentInfo.student_id ?? '',
        name: studentInfo.name ?? '',
      },
      questionScores: questionScores.map((item: Record<string, any>) => ({
        questionId: item.questionId ?? item.question_id ?? '',
        questionTitle: item.questionTitle ?? item.question_title ?? '',
        maxScore: Number(item.maxScore ?? item.max_score ?? 0),
        score: Number(item.score ?? 0),
        reasoning: String(item.reasoning ?? ''),
        issues: Array.isArray(item.issues)
          ? item.issues.map((issue) => String(issue))
          : [],
        scoreBreakdown: Array.isArray(item.scoreBreakdown)
          ? item.scoreBreakdown.map((point: Record<string, any>) => ({
              criterionId: String(point.criterionId ?? ''),
              criterion: String(point.criterion ?? ''),
              maxScore: Number(point.maxScore ?? 0),
              score: Number(point.score ?? 0),
              verdict:
                point.verdict === 'earned' ||
                point.verdict === 'partial' ||
                point.verdict === 'missed' ||
                point.verdict === 'unclear'
                  ? point.verdict
                  : 'partial',
              evidence: String(point.evidence ?? ''),
            }))
          : [],
      })),
      totalScore: Number(totalScore),
      overallComment: String(overallComment),
      overallAdvice: {
        summary: String(
          legacy.overallAdvice?.summary ?? legacy.overall_advice?.summary ?? '',
        ),
        strengths: Array.isArray(overallAdviceStrengths)
          ? overallAdviceStrengths.map((item: unknown) => String(item))
          : [],
        priorityKnowledgePoints: Array.isArray(
          overallAdvicePriorityKnowledgePoints,
        )
          ? overallAdvicePriorityKnowledgePoints.map((item: unknown) =>
              String(item),
            )
          : [],
        attentionPoints: Array.isArray(overallAdviceAttentionPoints)
          ? overallAdviceAttentionPoints.map((item: unknown) => String(item))
          : [],
        encouragement: String(
          legacy.overallAdvice?.encouragement ??
            legacy.overall_advice?.encouragement ??
            '',
        ),
      },
      questionRegions: Array.isArray(questionRegions)
        ? questionRegions.map((item: Record<string, any>) => ({
            questionId: item.questionId ?? item.question_id ?? '',
            pageIndex: Number(item.pageIndex ?? item.page_index ?? 0),
            x: Number(item.x ?? 0),
            y: Number(item.y ?? 0),
            width: Number(item.width ?? 0),
            height: Number(item.height ?? 0),
          }))
        : undefined,
    };

    return {
      status: 'completed',
      errorMessage: null,
      modelResult,
      finalResult: {
        ...modelResult,
      },
      referenceAnswerVersion: 1,
      nameMatchStatus: 'unverified',
      nameMatchUpdatedAt: null,
      nameMatchSource: null,
      reviewedAt: null,
    };
  }

  return null;
}

function getFileNameWithoutExtension(filePath: string): string {
  return path.basename(filePath, path.extname(filePath));
}

function getResultFilePath(rootPath: string, paperId: string): string {
  return path.join(getProjectStructure(rootPath).resultsDir, `${paperId}.json`);
}

/**
 * 第十轮：处理中标记文件。任务开始处理某份答卷时只写 `<paperId>.processing.json`，
 * 绝不覆盖 `<paperId>.json` 最终结果（旧结果在任务进行中仍可查看/复核）。
 * 标记在完成、失败、取消/暂停、崩溃恢复时清理。
 */
function getProcessingMarkerPath(rootPath: string, paperId: string): string {
  return path.join(
    getProjectStructure(rootPath).resultsDir,
    `${paperId}.processing.json`,
  );
}

/** 原子写 JSON：先写同目录临时文件 `.<base>.<rand>.tmp`，再 rename 覆盖目标。 */
async function writeJsonAtomic(
  filePath: string,
  payload: unknown,
): Promise<void> {
  const directory = path.dirname(filePath);
  await fs.ensureDir(directory);
  const baseName = path.basename(filePath, path.extname(filePath));
  const tempPath = path.join(
    directory,
    `.${baseName}.${randomUUID().replace(/-/g, '').slice(0, 10)}.tmp`,
  );
  try {
    await fs.writeJson(tempPath, payload, { spaces: 2 });
    // Windows 上目标文件可能被短暂的读取/杀毒扫描占用，rename 会偶发 EPERM/EACCES/EBUSY；
    // 同目录 rename 是原子的，短暂重试即可（避免一次抢占就把人工复核保存变成失败）。
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        await fs.rename(tempPath, filePath);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        const code = String((error as { code?: unknown })?.code ?? '');
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(code) || attempt === 5) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 35 * (attempt + 1)));
      }
    }
    if (lastError) {
      throw lastError;
    }
  } catch (error) {
    await fs.remove(tempPath).catch(() => undefined);
    throw error;
  }
}

/** 读取 JSON 对象；文件不存在/损坏/非对象时返回 null（不抛错）。 */
async function readJsonRecord(
  filePath: string,
): Promise<Record<string, unknown> | null> {
  try {
    if (!(await fs.pathExists(filePath))) {
      return null;
    }
    const parsed = (await fs.readJson(filePath)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * 最终结果是否已是 completed（含旧版无 status、只有 studentInfo 的结果）。
 * `writeFailedResult` 用它保护旧结果不被失败覆盖。
 */
function isCompletedResultPayload(
  payload: Record<string, unknown> | null,
): boolean {
  if (!payload) {
    return false;
  }
  if (payload.status === 'completed') {
    return true;
  }
  return normalizeResultPayload(payload)?.status === 'completed';
}

/** 未完成任务状态：active 一律阻塞删除；resumable 仅当带有效快照时阻塞（旧版 failed 行无快照）。 */
const ACTIVE_WENYAN_JOB_STATUSES = new Set([
  'queued',
  'running',
  'pausing',
  'resuming',
  'cancelling',
]);
const RESUMABLE_WENYAN_JOB_STATUSES = new Set([
  'paused',
  'interrupted',
  'partial',
  'failed',
]);

/** 第十轮任务的 snapshot_json 是否非空（旧库 ensureColumn 后默认 '{}'）。 */
function hasTaskSnapshot(snapshotJson: unknown): boolean {
  const text = String(snapshotJson ?? '').trim();
  if (!text || text === '{}' || text === 'null') {
    return false;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    return (
      Boolean(parsed) &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Object.keys(parsed as Record<string, unknown>).length > 0
    );
  } catch {
    return false;
  }
}

/**
 * 项目是否存在“未完成/可继续”的模型任务（第十轮任务表）：
 * - active（queued/running/pausing/resuming/cancelling）一律算未完成；
 * - resumable（paused/interrupted/partial/failed）仅当带有效快照（新任务）才算；
 *   旧版遗留的 failed 行没有快照，不应阻塞删除答卷/结果。
 */
function hasUnfinishedWenyanModelTask(projectId: string): boolean {
  const db = getDatabase();
  const rows = db
    .select({
      status: wenyanGradingJobsTable.status,
      snapshotJson: wenyanGradingJobsTable.snapshotJson,
    })
    .from(wenyanGradingJobsTable)
    .where(eq(wenyanGradingJobsTable.projectId, projectId))
    .all();
  return rows.some((row) => {
    if (ACTIVE_WENYAN_JOB_STATUSES.has(row.status)) {
      return true;
    }
    return (
      RESUMABLE_WENYAN_JOB_STATUSES.has(row.status) &&
      hasTaskSnapshot(row.snapshotJson)
    );
  });
}

function toRelativeAssetName(filePath?: string): string | null {
  if (!filePath) {
    return null;
  }

  return path.basename(filePath);
}

function buildExportFileName(
  projectName: string,
  scope: ResultExportScope,
): string {
  const safeName = toSafeFolderName(projectName);
  return scope === 'graded-and-verified'
    ? `${safeName}-verified-results.json`
    : `${safeName}-results.json`;
}

function buildExcelExportFileName(projectName: string): string {
  const safeName = toSafeFolderName(projectName);
  return `${safeName}-scores.xlsx`;
}

function buildQuestionAccuracyExcelExportFileName(projectName: string): string {
  const safeName = toSafeFolderName(projectName);
  return `${safeName}-question-accuracy.xlsx`;
}

interface PaperGradingSnapshot {
  status: PaperRecord['gradingStatus'];
  referenceAnswerVersion?: number;
  updatedAt?: string;
  errorMessage?: string | null;
}

function getPaperPageAssetPaths(
  rootPath: string,
  paperCode: string,
  originalPath: string,
) {
  const structure = getProjectStructure(rootPath);
  const baseName = getFileNameWithoutExtension(originalPath);
  return {
    scannedPath: path.join(structure.scannedDir, paperCode, `${baseName}.png`),
    debugPreviewPath: path.join(
      structure.scanDebugDir,
      paperCode,
      `${baseName}_debug.jpg`,
    ),
    cornersPath: path.join(
      structure.scanDebugDir,
      paperCode,
      `${baseName}.json`,
    ),
  };
}

function extractPaperCode(stem: string): string {
  const patterns = [
    /^(?<base>.+?)[\s_-]+(?<page>[1-9]\d{0,2})$/i,
    /^(?<base>.+?)[\s_-]+p(?:age)?[\s_-]*(?<page>[1-9]\d{0,2})$/i,
    /^(?<base>.+?)第(?<page>[1-9]\d{0,2})[页面张]?$/i,
  ];

  for (const pattern of patterns) {
    const matched = stem.match(pattern);
    const base = matched?.groups?.base?.trim().replace(/[\s_-]+$/, '');
    if (base) {
      return base;
    }
  }

  return stem.trim();
}

function getImportPaperCode(filePath: string): string {
  const stem = getFileNameWithoutExtension(filePath);
  if (isPdf(filePath)) {
    return stem.trim();
  }

  return extractPaperCode(stem);
}

function appendGroupedImportFile(
  groups: Map<string, string[]>,
  paperCode: string,
  filePath: string,
): void {
  const normalizedPaperCode = paperCode.trim() || 'untitled';
  const list = groups.get(normalizedPaperCode) ?? [];
  list.push(filePath);
  groups.set(normalizedPaperCode, list);
}

function buildGroupedImportMap(filePaths: string[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const filePath of filePaths.filter(isSupportedImportFile)) {
    appendGroupedImportFile(groups, getImportPaperCode(filePath), filePath);
  }

  for (const [paperCode, files] of groups.entries()) {
    files.sort((left, right) => left.localeCompare(right, 'zh-Hans-CN'));
    groups.set(paperCode, files);
  }

  return groups;
}

async function buildGroupedImportMapFromDirectory(
  directoryPath: string,
): Promise<Map<string, string[]>> {
  if (!(await fs.pathExists(directoryPath))) {
    throw new Error('所选文件夹不存在。');
  }

  const entries = await fs.readdir(directoryPath, { withFileTypes: true });
  const subDirectories = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right, 'zh-Hans-CN'));

  const groups = new Map<string, string[]>();
  const topLevelFiles = await listSortedImportFiles(directoryPath);
  for (const filePath of topLevelFiles) {
    appendGroupedImportFile(groups, getImportPaperCode(filePath), filePath);
  }

  if (subDirectories.length === 0) {
    if (groups.size === 0) {
      throw new Error('所选文件夹下没有可导入的图片或 PDF。');
    }
    return groups;
  }

  for (const subDirectoryName of subDirectories) {
    const sourceDir = path.join(directoryPath, subDirectoryName);
    const files = await listSortedImportFiles(sourceDir);
    if (files.length === 0) {
      continue;
    }

    const paperCode =
      toSafeFolderName(subDirectoryName) || subDirectoryName.trim();
    for (const filePath of files) {
      appendGroupedImportFile(groups, paperCode, filePath);
    }
  }

  if (groups.size === 0) {
    throw new Error('所选文件夹中没有可导入的图片或 PDF。');
  }

  return groups;
}

async function renderPdfToOriginalPages(
  sourcePath: string,
  paperDir: string,
  paperCode: string,
  nextPageIndex: number,
): Promise<number> {
  let document: Awaited<ReturnType<typeof pdf>>;
  try {
    document = await pdf(sourcePath, { scale: PDF_RENDER_SCALE });
  } catch (error) {
    throw new Error(
      `PDF「${path.basename(sourcePath)}」读取失败：${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }

  if (document.length === 0) {
    throw new Error(`PDF「${path.basename(sourcePath)}」没有可导入页面。`);
  }

  let renderedPageCount = 0;
  const writtenPaths: string[] = [];
  try {
    for await (const imageBuffer of document) {
      nextPageIndex += 1;
      renderedPageCount += 1;
      const targetPath = path.join(
        paperDir,
        `${paperCode}_${String(nextPageIndex).padStart(2, '0')}.jpg`,
      );
      await sharp(imageBuffer)
        .jpeg({ quality: 86, mozjpeg: false })
        .toFile(targetPath);
      writtenPaths.push(targetPath);
    }
  } catch (error) {
    await Promise.all(writtenPaths.map((targetPath) => fs.remove(targetPath)));
    throw new Error(
      `PDF「${path.basename(sourcePath)}」转换失败：${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }

  return renderedPageCount;
}

async function importGroupedOriginalImages(
  originalsDir: string,
  grouped: Map<string, string[]>,
): Promise<{
  addedPaperCount: number;
  addedPageCount: number;
}> {
  const queue = new PQueue({ concurrency: IMPORT_GROUP_CONCURRENCY });
  const results = await Promise.all(
    Array.from(grouped.entries()).map(([paperCode, sourceFiles]) =>
      queue.add(() =>
        importOriginalImageGroup(originalsDir, paperCode, sourceFiles),
      ),
    ),
  );

  return {
    addedPaperCount: results.reduce(
      (total, result) => total + result.addedPaperCount,
      0,
    ),
    addedPageCount: results.reduce(
      (total, result) => total + result.addedPageCount,
      0,
    ),
  };
}

async function importOriginalImageGroup(
  originalsDir: string,
  paperCode: string,
  sourceFiles: string[],
): Promise<{
  addedPaperCount: number;
  addedPageCount: number;
}> {
  const paperDir = path.join(originalsDir, paperCode);
  await fs.ensureDir(paperDir);
  const existingPaths = await listSortedFiles(paperDir);
  const wasEmpty = existingPaths.length === 0;
  let nextPageIndex = existingPaths.length;
  let addedPageCount = 0;

  for (const sourcePath of sourceFiles) {
    if (isPdf(sourcePath)) {
      const renderedPageCount = await renderPdfToOriginalPages(
        sourcePath,
        paperDir,
        paperCode,
        nextPageIndex,
      );
      nextPageIndex += renderedPageCount;
      addedPageCount += renderedPageCount;
      continue;
    }

    nextPageIndex += 1;
    const extension = path.extname(sourcePath).toLowerCase() || '.jpg';
    const targetPath = path.join(
      paperDir,
      `${paperCode}_${String(nextPageIndex).padStart(2, '0')}${extension}`,
    );
    await fs.copy(sourcePath, targetPath, {
      overwrite: false,
      errorOnExist: false,
    });
    addedPageCount += 1;
  }

  return {
    addedPaperCount: wasEmpty ? 1 : 0,
    addedPageCount,
  };
}

function inferScanStatus(pages: PaperPage[]): PaperRecord['scanStatus'] {
  if (pages.length === 0) {
    return 'pending';
  }
  const completedCount = pages.filter((page) => page.scannedPath).length;
  if (completedCount === 0) {
    return 'pending';
  }
  if (completedCount === pages.length) {
    return 'completed';
  }
  return 'processing';
}

export class ProjectService {
  private listeners = new Set<ProjectListener>();

  onUpdated(listener: ProjectListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async ensureSeedData(): Promise<void> {
    return;
  }

  async getReferenceAnswerMarkdown(projectId: string): Promise<string> {
    const project = await this.getProjectById(projectId);
    const structure = getProjectStructure(project.rootPath);
    if (!(await fs.pathExists(structure.referenceAnswerPath))) {
      return '';
    }
    return (await fs.readFile(structure.referenceAnswerPath, 'utf-8')).trim();
  }

  async getProjectRubricDebug(projectId: string): Promise<ProjectRubricDebug> {
    const project = await this.getProjectById(projectId);
    const rubricPath = path.join(
      project.rootPath,
      'reference-answer',
      `rubric-v${project.referenceAnswerVersion}.json`,
    );
    const exists = await fs.pathExists(rubricPath);

    if (!exists) {
      return {
        projectId,
        referenceAnswerVersion: project.referenceAnswerVersion,
        rubricPath,
        exists: false,
        updatedAt: null,
        rubricJson: '',
        rubricData: null,
      };
    }

    const [rubricJson, stat] = await Promise.all([
      fs.readFile(rubricPath, 'utf-8'),
      fs.stat(rubricPath),
    ]);

    try {
      return {
        projectId,
        referenceAnswerVersion: project.referenceAnswerVersion,
        rubricPath,
        exists: true,
        updatedAt: stat.mtime.toISOString(),
        rubricJson,
        rubricData: JSON.parse(rubricJson) as unknown,
      };
    } catch {
      return {
        projectId,
        referenceAnswerVersion: project.referenceAnswerVersion,
        rubricPath,
        exists: true,
        updatedAt: stat.mtime.toISOString(),
        rubricJson,
        rubricData: null,
      };
    }
  }

  async listProjects(): Promise<ProjectMeta[]> {
    const db = getDatabase();
    return db
      .select()
      .from(projectsTable)
      .orderBy(desc(projectsTable.createdAt))
      .all()
      .map(toProjectMeta);
  }

  async getProjectById(projectId: string): Promise<ProjectMeta> {
    const db = getDatabase();
    const row = db
      .select()
      .from(projectsTable)
      .where(eq(projectsTable.id, projectId))
      .get();

    if (!row) {
      throw new Error('未找到项目。');
    }

    return toProjectMeta(row);
  }

  async validateCreateProject(
    input: Pick<CreateProjectInput, 'name' | 'basePath'>,
  ): Promise<CreateProjectValidationResult> {
    const projectName = normalizeProjectName(input.name);
    const basePath = input.basePath.trim();
    const targetRootPath = getProjectTargetRootPath(basePath, projectName);
    const hasProjectManifest = await fs.pathExists(
      path.join(targetRootPath, 'project.json'),
    );

    return {
      available: !hasProjectManifest,
      message: hasProjectManifest ? '该目录下已经存在同名项目。' : null,
      targetRootPath,
    };
  }

  async createProject(input: CreateProjectInput): Promise<ProjectMeta> {
    const db = getDatabase();
    const now = new Date().toISOString();
    const projectName = normalizeProjectName(input.name);
    const targetRootPath = getProjectTargetRootPath(
      input.basePath,
      projectName,
    );
    const projectId = projectName
      ? `${Date.now()}-${toSafeFolderName(projectName)}`
      : `${Date.now()}`;
    const settings: ProjectSettings = {
      ...normalizeProjectSettings(input),
    };

    if (await fs.pathExists(path.join(targetRootPath, 'project.json'))) {
      throw new Error('该目录下已经存在同名项目。');
    }

    await ensureProjectDirectories(targetRootPath);
    const structure = getProjectStructure(targetRootPath);
    if (!(await fs.pathExists(structure.referenceAnswerPath))) {
      await fs.writeFile(
        structure.referenceAnswerPath,
        '# 请在此填写参考答案与评分标准\n',
        'utf-8',
      );
    }

    const project: ProjectMeta = {
      id: projectId,
      name: projectName,
      rootPath: targetRootPath,
      referenceAnswerVersion: 1,
      createdAt: now,
      updatedAt: now,
      stats: createEmptyStats(),
      settings,
    };

    db.insert(projectsTable)
      .values({
        id: project.id,
        name: project.name,
        rootPath: project.rootPath,
        referenceAnswerVersion: project.referenceAnswerVersion,
        statsJson: JSON.stringify(project.stats),
        settingsJson: JSON.stringify(project.settings),
        createdAt: project.createdAt,
        updatedAt: project.updatedAt,
      })
      .run();

    await writeProjectManifest(project);
    return this.recomputeStats(project.id);
  }

  async updateProjectName(
    projectId: string,
    name: string,
  ): Promise<ProjectMeta> {
    const db = getDatabase();
    const current = await this.getProjectById(projectId);
    const nextName = normalizeProjectName(name);

    if (current.name === nextName) {
      return current;
    }

    const updatedAt = new Date().toISOString();
    db.update(projectsTable)
      .set({
        name: nextName,
        updatedAt,
      })
      .where(eq(projectsTable.id, projectId))
      .run();
    db.update(tasksTable)
      .set({
        projectName: nextName,
        updatedAt,
      })
      .where(eq(tasksTable.projectId, projectId))
      .run();

    const updated: ProjectMeta = {
      ...current,
      name: nextName,
      updatedAt,
    };
    await writeProjectManifest(updated);
    return updated;
  }

  async updateProjectSettings(
    projectId: string,
    settings: ProjectSettings,
  ): Promise<ProjectMeta> {
    const db = getDatabase();
    const current = await this.getProjectById(projectId);
    const updatedAt = new Date().toISOString();
    const normalizedSettings = normalizeProjectSettings(settings);

    db.update(projectsTable)
      .set({
        settingsJson: JSON.stringify(normalizedSettings),
        updatedAt,
      })
      .where(eq(projectsTable.id, projectId))
      .run();

    const updated: ProjectMeta = {
      ...current,
      settings: normalizedSettings,
      updatedAt,
    };
    await writeProjectManifest(updated);
    return updated;
  }

  async deleteProject(projectId: string): Promise<void> {
    const db = getDatabase();
    const project = await this.getProjectById(projectId);

    await fs.remove(project.rootPath);

    db.delete(resultRecordsTable)
      .where(eq(resultRecordsTable.projectId, projectId))
      .run();
    db.delete(paperRecordsTable)
      .where(eq(paperRecordsTable.projectId, projectId))
      .run();
    db.delete(projectsTable).where(eq(projectsTable.id, projectId)).run();
  }

  async removePaper(
    projectId: string,
    paperId: string,
  ): Promise<ProjectDetail> {
    const db = getDatabase();
    const project = await this.getProjectById(projectId);
    const structure = getProjectStructure(project.rootPath);
    const papers = await this.listProjectPapers(projectId);
    const targetPaper = papers.find(
      (paper) => paper.id === paperId || paper.paperCode === paperId,
    );

    if (!targetPaper) {
      throw new Error('未找到要移除的试卷。');
    }

    const activeTask = db
      .select()
      .from(tasksTable)
      .where(
        and(eq(tasksTable.projectId, projectId), isNull(tasksTable.archivedAt)),
      )
      .all()
      .find((task) => ['queued', 'running', 'paused'].includes(task.status));

    if (activeTask) {
      throw new Error(
        '当前项目还有进行中的后台任务，请先停止或等待任务完成后再移除试卷。',
      );
    }

    // 第十轮：存在未完成/暂停中的模型任务时禁止移除答卷；否则任务继续/重算时
    // 会引用已删除答卷，或把用户“暂停后删除”变成静默丢数据。需先继续或放弃任务。
    if (hasUnfinishedWenyanModelTask(projectId)) {
      throw new Error(
        '当前项目还有未完成或暂停中的模型任务，请先继续完成或放弃任务后再删除答卷。',
      );
    }

    await Promise.all([
      fs.remove(path.join(structure.originalsDir, targetPaper.paperCode)),
      fs.remove(path.join(structure.scannedDir, targetPaper.paperCode)),
      fs.remove(path.join(structure.scanDebugDir, targetPaper.paperCode)),
      fs.remove(
        path.join(structure.resultsDir, `${targetPaper.paperCode}.json`),
      ),
      // 处理中标记随答卷一并清理，避免残留 .processing.json 影响后续同名卷。
      fs.remove(
        getProcessingMarkerPath(project.rootPath, targetPaper.paperCode),
      ),
    ]);

    db.delete(resultRecordsTable)
      .where(
        and(
          eq(resultRecordsTable.projectId, projectId),
          eq(resultRecordsTable.paperId, targetPaper.paperCode),
        ),
      )
      .run();
    db.delete(paperRecordsTable)
      .where(
        and(
          eq(paperRecordsTable.projectId, projectId),
          eq(paperRecordsTable.paperCode, targetPaper.paperCode),
        ),
      )
      .run();

    // 第九轮：删除答卷后同步清理文砚判工作台按答卷存储的数据（题目区域、原始结果、
    // 机读结果、名册关联、身份读取），避免残留数据出现在状态/统计中或污染后续导入。
    // 任务/作业按项目归档，不在此处删除。
    const removedPaperId = targetPaper.paperCode;
    db.delete(wenyanRawResultsTable)
      .where(
        and(
          eq(wenyanRawResultsTable.projectId, projectId),
          eq(wenyanRawResultsTable.paperId, removedPaperId),
        ),
      )
      .run();
    db.delete(wenyanOmrResultsTable)
      .where(
        and(
          eq(wenyanOmrResultsTable.projectId, projectId),
          eq(wenyanOmrResultsTable.paperId, removedPaperId),
        ),
      )
      .run();
    db.delete(wenyanRegionsTable)
      .where(
        and(
          eq(wenyanRegionsTable.projectId, projectId),
          eq(wenyanRegionsTable.paperId, removedPaperId),
        ),
      )
      .run();
    db.delete(wenyanRosterLinksTable)
      .where(
        and(
          eq(wenyanRosterLinksTable.projectId, projectId),
          eq(wenyanRosterLinksTable.paperId, removedPaperId),
        ),
      )
      .run();
    db.delete(wenyanIdentityReadsTable)
      .where(
        and(
          eq(wenyanIdentityReadsTable.projectId, projectId),
          eq(wenyanIdentityReadsTable.paperId, removedPaperId),
        ),
      )
      .run();
    // 第十轮：同步清理任务逐份检查点（答卷已移除，任务项/完成标记不应再引用它）。
    // 旧库可能尚未创建 wenyan_task_items 表，删除失败时忽略。
    try {
      db.delete(wenyanTaskItemsTable)
        .where(
          and(
            eq(wenyanTaskItemsTable.projectId, projectId),
            eq(wenyanTaskItemsTable.paperId, removedPaperId),
          ),
        )
        .run();
    } catch {
      // ignore: 旧库无任务项表
    }

    return this.getProjectDetail(projectId);
  }

  async getProjectDetail(projectId: string): Promise<ProjectDetail> {
    const project = await this.recomputeStats(projectId);
    const referenceAnswerMarkdown =
      (await this.getReferenceAnswerMarkdown(projectId)) ||
      '# 尚未上传参考答案';

    const originals = await this.listProjectPapers(projectId);
    const results = await this.listResults(projectId);
    const scans = originals.filter((item) =>
      item.originalPages.some((page) => page.scannedPath),
    );
    const db = getDatabase();
    const recentJobs = db
      .select()
      .from(tasksTable)
      .where(
        and(eq(tasksTable.projectId, projectId), isNull(tasksTable.archivedAt)),
      )
      .orderBy(desc(tasksTable.updatedAt))
      .limit(6)
      .all()
      .map((row) => ({
        id: row.id,
        kind: row.kind as 'scan' | 'grading' | 'answer-generation',
        projectId: row.projectId,
        projectName: row.projectName,
        referenceAnswerVersion: row.referenceAnswerVersion ?? undefined,
        status: row.status as any,
        progress: row.progress,
        speed: row.speed,
        eta: row.eta,
        startedAt: row.startedAt,
        finishedAt: row.finishedAt,
        archivedAt: row.archivedAt,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        abortable: row.abortable,
        currentPaperLabel: row.currentPaperLabel ?? undefined,
        summary: row.summary,
        runtimeLogs: (() => {
          try {
            const parsed = JSON.parse(row.runtimeLogsJson ?? '[]') as unknown;
            return Array.isArray(parsed)
              ? parsed.map((item) => String(item ?? ''))
              : [];
          } catch {
            return [];
          }
        })(),
        streamPreviewText: row.streamPreviewText ?? '',
        streamReasoningText: row.streamReasoningText ?? '',
      }));

    return {
      project,
      referenceAnswerMarkdown,
      originals,
      scans,
      results,
      recentJobs,
    };
  }

  async listProjectPapers(projectId: string): Promise<PaperRecord[]> {
    const project = await this.getProjectById(projectId);
    const structure = getProjectStructure(project.rootPath);
    const paperCodes = await listSortedSubDirectories(structure.originalsDir);
    const papers: PaperRecord[] = [];

    for (const paperCode of paperCodes) {
      const originalPaths = await listSortedFiles(
        path.join(structure.originalsDir, paperCode),
      );
      if (originalPaths.length === 0) {
        continue;
      }

      const pages: PaperPage[] = [];
      for (const [index, originalPath] of originalPaths.entries()) {
        const assets = getPaperPageAssetPaths(
          project.rootPath,
          paperCode,
          originalPath,
        );
        const [originalVersion, scannedVersion, debugPreviewVersion] =
          await Promise.all([
            getFileVersion(originalPath),
            getFileVersion(assets.scannedPath),
            getFileVersion(assets.debugPreviewPath),
          ]);
        const corners = (await fs.pathExists(assets.cornersPath))
          ? (
              (await fs.readJson(assets.cornersPath)) as {
                corners?: PaperPage['corners'];
              }
            ).corners
          : undefined;

        pages.push({
          pageIndex: index,
          originalPath,
          originalVersion,
          scannedPath: scannedVersion ? assets.scannedPath : undefined,
          scannedVersion,
          debugPreviewPath: debugPreviewVersion
            ? assets.debugPreviewPath
            : undefined,
          debugPreviewVersion,
          corners,
        });
      }

      const gradingSnapshot = await this.getPaperGradingSnapshot(
        projectId,
        paperCode,
      );
      papers.push({
        id: paperCode,
        projectId,
        paperCode,
        pageCount: pages.length,
        originalPages: pages,
        scanStatus: inferScanStatus(pages),
        gradingStatus: gradingSnapshot.status,
        gradingReferenceAnswerVersion: gradingSnapshot.referenceAnswerVersion,
        gradingUpdatedAt: gradingSnapshot.updatedAt,
        gradingError: gradingSnapshot.errorMessage ?? null,
      });
    }

    return papers;
  }

  async scanProjectDocuments(
    projectId: string,
    options?: {
      skipCompleted?: boolean;
      signal?: AbortSignal;
      onProgress?: (payload: {
        completedPageCount: number;
        processedPageCount: number;
        skippedPageCount: number;
        totalPageCount: number;
        currentPaperLabel: string;
      }) => Promise<void> | void;
    },
  ): Promise<{
    totalPageCount: number;
    processedPageCount: number;
    skippedPageCount: number;
  }> {
    const project = await this.getProjectById(projectId);
    const papers = await this.listProjectPapers(projectId);
    const skipCompleted = options?.skipCompleted ?? true;
    const pagesToHandle = papers.flatMap((paper) =>
      paper.originalPages
        .filter(
          (page) =>
            !(skipCompleted && page.scannedPath && page.debugPreviewPath),
        )
        .map((page) => ({
          paperCode: paper.paperCode,
          page,
        })),
    );

    let processedPageCount = 0;
    let skippedPageCount = 0;
    const totalPageCount = pagesToHandle.length;

    for (const item of pagesToHandle) {
      if (options?.signal?.aborted) {
        throw new Error('扫描任务已取消');
      }

      const assets = getPaperPageAssetPaths(
        project.rootPath,
        item.paperCode,
        item.page.originalPath,
      );
      if (
        skipCompleted &&
        (await fs.pathExists(assets.scannedPath)) &&
        (await fs.pathExists(assets.debugPreviewPath))
      ) {
        skippedPageCount += 1;
      } else {
        await processDocumentImage(
          item.page.originalPath,
          assets.scannedPath,
          assets.debugPreviewPath,
          assets.cornersPath,
          {
            applyPostProcess: project.settings.enableScanPostProcess,
            skipScanProcessing: project.settings.skipScanProcessing,
            scanMarginRatio: project.settings.scanMarginRatio,
          },
        );
        processedPageCount += 1;
      }

      await options?.onProgress?.({
        completedPageCount: processedPageCount + skippedPageCount,
        processedPageCount,
        skippedPageCount,
        totalPageCount,
        currentPaperLabel: item.paperCode,
      });
    }

    await this.recomputeStats(projectId);
    return {
      totalPageCount,
      processedPageCount,
      skippedPageCount,
    };
  }

  async importOriginalImages(projectId: string, filePaths: string[]) {
    const project = await this.getProjectById(projectId);
    const structure = getProjectStructure(project.rootPath);
    const grouped = buildGroupedImportMap(filePaths);
    const { addedPaperCount, addedPageCount } =
      await importGroupedOriginalImages(structure.originalsDir, grouped);

    await this.recomputeStats(projectId);
    return {
      projectId,
      addedPaperCount,
      addedPageCount,
    };
  }

  async importOriginalImageDirectory(projectId: string, directoryPath: string) {
    const project = await this.getProjectById(projectId);
    const structure = getProjectStructure(project.rootPath);
    const grouped = await buildGroupedImportMapFromDirectory(directoryPath);
    const { addedPaperCount, addedPageCount } =
      await importGroupedOriginalImages(structure.originalsDir, grouped);

    await this.recomputeStats(projectId);
    return {
      projectId,
      addedPaperCount,
      addedPageCount,
    };
  }

  /**
   * 第九轮：批量扫描导入预览（多页答题卡 / 文印室 PDF）。
   * 只读取文件页数并在内存中规划分卷，不写文件、不改数据库；已有答卷编码会被避开。
   */
  async previewImport(
    projectId: string,
    input: ScanImportPreviewInput,
  ): Promise<ScanImportPreview> {
    await this.getProjectById(projectId);
    const existingPaperCodes = (await this.listProjectPapers(projectId)).map(
      (paper) => paper.paperCode,
    );
    return previewScanImport(input, { existingPaperCodes });
  }

  /**
   * 第九轮：提交批量扫描导入。
   * 校验项目与分组 → 渲染/复制页面到 `originals/<paperCode>/` → 重算项目统计。
   * 不自动套用题目区域；`recomputeStats` 会触发 `projects:updated` 通知。
   */
  async commitImport(
    projectId: string,
    input: ScanImportCommitInput,
  ): Promise<ScanImportCommitResult> {
    const project = await this.getProjectById(projectId);
    const structure = getProjectStructure(project.rootPath);
    const existingPaperCodes = (await this.listProjectPapers(projectId)).map(
      (paper) => paper.paperCode,
    );
    const result = await commitScanImport(
      {
        projectId,
        originalsDir: structure.originalsDir,
        existingPaperCodes,
      },
      input,
    );
    await this.recomputeStats(projectId);
    return result;
  }

  async listResults(projectId: string): Promise<ResultRecord[]> {
    const project = await this.getProjectById(projectId);
    const structure = getProjectStructure(project.rootPath);
    if (!(await fs.pathExists(structure.resultsDir))) {
      return [];
    }

    const entries = await fs.readdir(structure.resultsDir, {
      withFileTypes: true,
    });
    const files = entries
      .filter(
        (entry) =>
          entry.isFile() &&
          entry.name.toLowerCase().endsWith('.json') &&
          // 第十轮：处理中标记 <paperId>.processing.json 不是结果文件，不进入列表。
          !entry.name.toLowerCase().endsWith('.processing.json'),
      )
      .map((entry) => path.join(structure.resultsDir, entry.name))
      .sort((left, right) => left.localeCompare(right, 'zh-Hans-CN'));

    const records = await Promise.all(
      files.map((filePath) =>
        this.readCompletedResultRecord(projectId, filePath),
      ),
    );
    return records.filter((record): record is ResultRecord => Boolean(record));
  }

  async getPaperGradingSnapshot(
    projectId: string,
    paperId: string,
  ): Promise<PaperGradingSnapshot> {
    const project = await this.getProjectById(projectId);
    // 第十轮：处理中标记独立于最终结果；标记存在即返回 processing（旧结果不动，
    // 仍通过 listResults / 结果复核查看）。完成/失败/取消后标记由对应写入清理。
    const markerPath = getProcessingMarkerPath(project.rootPath, paperId);
    if (await fs.pathExists(markerPath)) {
      let marker: Record<string, unknown> | null;
      let markerMtime: string | undefined;
      try {
        marker = (await fs.readJson(markerPath)) as Record<string, unknown>;
      } catch {
        marker = null;
      }
      try {
        markerMtime = (await fs.stat(markerPath)).mtime.toISOString();
      } catch {
        markerMtime = undefined;
      }
      return {
        status: 'processing',
        referenceAnswerVersion:
          typeof marker?.referenceAnswerVersion === 'number'
            ? Math.trunc(marker.referenceAnswerVersion)
            : undefined,
        updatedAt:
          typeof marker?.updatedAt === 'string' && marker.updatedAt
            ? marker.updatedAt
            : markerMtime,
        errorMessage: null,
      };
    }
    const filePath = getResultFilePath(project.rootPath, paperId);
    if (!(await fs.pathExists(filePath))) {
      return {
        status: 'pending',
      };
    }

    try {
      const payload = (await fs.readJson(filePath)) as Record<string, unknown>;
      const stat = await fs.stat(filePath);
      if (
        payload.status === 'failed' ||
        payload.status === 'processing' ||
        payload.status === 'completed'
      ) {
        return {
          status: payload.status,
          referenceAnswerVersion:
            typeof payload.referenceAnswerVersion === 'number'
              ? Math.trunc(payload.referenceAnswerVersion)
              : undefined,
          updatedAt:
            typeof payload.updatedAt === 'string' && payload.updatedAt
              ? payload.updatedAt
              : stat.mtime.toISOString(),
          errorMessage:
            typeof payload.errorMessage === 'string'
              ? payload.errorMessage
              : null,
        };
      }

      const normalized = normalizeResultPayload(payload);
      if (normalized) {
        return {
          status: normalized.status,
          referenceAnswerVersion: normalized.referenceAnswerVersion,
          updatedAt: stat.mtime.toISOString(),
          errorMessage: normalized.errorMessage ?? null,
        };
      }
    } catch {
      return {
        status: 'failed',
        errorMessage: '结果文件损坏，无法读取。',
      };
    }

    return {
      status: 'pending',
    };
  }

  async getResult(
    projectId: string,
    paperId: string,
  ): Promise<ResultRecord | null> {
    const project = await this.getProjectById(projectId);
    const filePath = getResultFilePath(project.rootPath, paperId);
    return this.readCompletedResultRecord(projectId, filePath);
  }

  async writeProcessingResult(
    projectId: string,
    paperId: string,
    referenceAnswerVersion: number,
  ): Promise<void> {
    // 第十轮：只写处理中标记 <paperId>.processing.json，绝不覆盖 <paperId>.json 最终
    // 结果——任务进行中旧结果仍可查看/复核，取消、暂停、崩溃也不会丢旧结果。
    const project = await this.getProjectById(projectId);
    const markerPath = getProcessingMarkerPath(project.rootPath, paperId);
    await writeJsonAtomic(markerPath, {
      status: 'processing',
      errorMessage: null,
      referenceAnswerVersion,
      updatedAt: new Date().toISOString(),
    });
  }

  async writeFailedResult(
    projectId: string,
    paperId: string,
    referenceAnswerVersion: number,
    errorMessage: string,
  ): Promise<void> {
    const project = await this.getProjectById(projectId);
    const filePath = getResultFilePath(project.rootPath, paperId);
    // 第十轮：已有 completed 最终结果时绝不覆盖（“旧结果不丢”）：失败只体现在
    // 任务项/原始结果上；仅当没有最终结果或旧最终结果是 failed/processing 时才写失败。
    const existing = await readJsonRecord(filePath);
    if (isCompletedResultPayload(existing)) {
      await this.removeProcessingMarker(project.rootPath, paperId).catch(
        () => undefined,
      );
      return;
    }
    await writeJsonAtomic(filePath, {
      status: 'failed',
      errorMessage,
      referenceAnswerVersion,
      updatedAt: new Date().toISOString(),
    });
    // 本次处理已结束（失败），清理处理中标记；旧 completed 结果未被触碰。
    await this.removeProcessingMarker(project.rootPath, paperId).catch(
      () => undefined,
    );
  }

  async saveComputedResult(
    projectId: string,
    paperId: string,
    payload: {
      referenceAnswerVersion: number;
      modelResult: ModelResult;
      finalResult: FinalResult;
    },
  ): Promise<ResultRecord> {
    const project = await this.getProjectById(projectId);
    const filePath = getResultFilePath(project.rootPath, paperId);
    // 第十轮：temp + rename 原子写最终结果（崩溃不会留下半截 JSON）；重新计算出的
    // 结果清空人工复核标记（reviewedAt: null）；写完后清理处理中标记。
    await writeJsonAtomic(filePath, {
      status: 'completed',
      errorMessage: null,
      referenceAnswerVersion: payload.referenceAnswerVersion,
      modelResult: payload.modelResult,
      finalResult: payload.finalResult,
      nameMatchStatus: 'unverified',
      nameMatchUpdatedAt: null,
      nameMatchSource: null,
      reviewedAt: null,
      updatedAt: new Date().toISOString(),
    });
    await this.removeProcessingMarker(project.rootPath, paperId).catch(
      () => undefined,
    );

    await this.recomputeStats(projectId);
    return (await this.readCompletedResultRecord(projectId, filePath))!;
  }

  async clearProcessingResult(
    projectId: string,
    paperId: string,
  ): Promise<void> {
    const project = await this.getProjectById(projectId);
    // 第十轮：先清处理中标记（新式 <paperId>.processing.json）。
    // 兼容旧版：旧实现把最终文件直接写成 status='processing' 的占位，这里仅在
    // 最终文件确为该旧式占位时删除；completed/failed 最终结果一律不动。
    await this.removeProcessingMarker(project.rootPath, paperId).catch(
      () => undefined,
    );
    const filePath = getResultFilePath(project.rootPath, paperId);
    const payload = await readJsonRecord(filePath);
    if (payload && payload.status === 'processing') {
      await fs.remove(filePath);
    }
  }

  async resetProcessingResults(projectId: string): Promise<void> {
    const project = await this.getProjectById(projectId);
    const structure = getProjectStructure(project.rootPath);
    if (!(await fs.pathExists(structure.resultsDir))) {
      return;
    }

    const entries = await fs.readdir(structure.resultsDir, {
      withFileTypes: true,
    });
    await Promise.all(
      entries
        .filter((entry) => entry.isFile())
        .map(async (entry) => {
          const filePath = path.join(structure.resultsDir, entry.name);
          const lower = entry.name.toLowerCase();
          // 新式处理中标记（<paperId>.processing.json）：全部清理。
          if (lower.endsWith('.processing.json')) {
            await fs.remove(filePath);
            return;
          }
          // 崩溃遗留的原子写临时文件（.<base>.<rand>.tmp）：清理。
          if (/^\..+\.tmp$/.test(lower)) {
            await fs.remove(filePath);
            return;
          }
          if (!lower.endsWith('.json')) {
            return;
          }
          // 旧版 processing 占位（直接写在 <paperId>.json 里）：清理；
          // completed / failed 最终结果以及无法解析的文件一律保留（旧结果不丢）。
          const payload = await readJsonRecord(filePath);
          if (payload && payload.status === 'processing') {
            await fs.remove(filePath);
          }
        }),
    );
  }

  async saveFinalResult(
    projectId: string,
    paperId: string,
    finalResult: FinalResult,
    options?: SaveFinalResultOptions,
  ): Promise<ResultRecord> {
    return this.saveFinalResultInternal(
      projectId,
      paperId,
      finalResult,
      options,
    );
  }

  private async saveFinalResultInternal(
    projectId: string,
    paperId: string,
    finalResult: FinalResult,
    options?: SaveFinalResultOptions,
  ): Promise<ResultRecord> {
    const project = await this.getProjectById(projectId);
    const structure = getProjectStructure(project.rootPath);
    const current = await this.getResult(projectId, paperId);
    if (!current) {
      throw new Error('未找到待保存的评分结果。');
    }
    if (!current.modelResult) {
      throw new Error('当前结果缺少模型原始评分数据，无法保存人工修订。');
    }

    const filePath = path.join(structure.resultsDir, `${paperId}.json`);
    const now = new Date().toISOString();
    // 第十轮：人工复核标记 reviewedAt。
    // - 默认保存即视为人工复核：已有 reviewedAt 保留首次复核时间，没有则写 now；
    // - 名册/身份关联等非复核保存传 options.reviewed=false：不新设（保留现有，没有则 null）。
    const existingReviewedAt = current.reviewedAt ?? null;
    const reviewedAt =
      options?.reviewed === false
        ? existingReviewedAt
        : existingReviewedAt || now;
    // 原子写（temp + rename），避免人工复核期间崩溃留下半截结果文件。
    await writeJsonAtomic(filePath, {
      status: 'completed',
      errorMessage: null,
      referenceAnswerVersion: current.referenceAnswerVersion,
      modelResult: current.modelResult,
      finalResult,
      nameMatchStatus: options?.nameMatchStatus ?? current.nameMatchStatus,
      nameMatchUpdatedAt:
        options?.nameMatchUpdatedAt ?? current.nameMatchUpdatedAt ?? null,
      nameMatchSource:
        options?.nameMatchSource ?? current.nameMatchSource ?? null,
      reviewedAt,
      updatedAt: now,
    });

    await this.recomputeStats(projectId);
    return (await this.readCompletedResultRecord(projectId, filePath))!;
  }

  async deleteResult(projectId: string, paperId: string): Promise<void> {
    const db = getDatabase();
    const project = await this.getProjectById(projectId);
    const current = await this.getResult(projectId, paperId);

    if (!current) {
      throw new Error('未找到要删除的批阅结果。');
    }

    const activeGradingTask = db
      .select()
      .from(tasksTable)
      .where(
        and(
          eq(tasksTable.projectId, projectId),
          eq(tasksTable.kind, 'grading'),
          isNull(tasksTable.archivedAt),
        ),
      )
      .all()
      .find((task) => ['queued', 'running', 'paused'].includes(task.status));

    if (activeGradingTask) {
      throw new Error(
        '当前项目还有进行中的批阅任务，请先停止或等待任务完成后再删除批阅数据。',
      );
    }

    // 第十轮：存在未完成/暂停中的模型任务时不允许删除批阅结果（运行中/暂停/中断/
    // 部分失败/失败待续均可能继续写入该卷结果；需先继续完成或放弃任务）。
    if (hasUnfinishedWenyanModelTask(projectId)) {
      throw new Error(
        '当前项目还有未完成或暂停中的模型任务，请先继续完成或放弃任务后再删除批阅数据。',
      );
    }

    const filePath = getResultFilePath(project.rootPath, paperId);
    if (await fs.pathExists(filePath)) {
      await fs.remove(filePath);
    }
    // 同步清理处理中标记，避免删除结果后仍残留 .processing.json。
    await this.removeProcessingMarker(project.rootPath, paperId).catch(
      () => undefined,
    );

    db.delete(resultRecordsTable)
      .where(
        and(
          eq(resultRecordsTable.projectId, projectId),
          eq(resultRecordsTable.paperId, paperId),
        ),
      )
      .run();

    await this.recomputeStats(projectId);
  }

  async exportResults(
    projectId: string,
    options?: ExportResultsOptions,
  ): Promise<string> {
    const project = await this.getProjectById(projectId);
    const scope = options?.scope ?? 'graded';
    const [results, papers, referenceAnswerMarkdown, rubricDebug] =
      await Promise.all([
        this.listResults(projectId),
        this.listProjectPapers(projectId),
        this.getReferenceAnswerMarkdown(projectId),
        this.getProjectRubricDebug(projectId),
      ]);
    const structure = getProjectStructure(project.rootPath);
    const outputPath =
      options?.targetPath ??
      path.join(structure.exportsDir, buildExportFileName(project.name, scope));

    const filteredResults = results.filter((item) =>
      scope === 'graded-and-verified'
        ? item.nameMatchStatus === 'verified'
        : true,
    );
    const paperMap = new Map(papers.map((paper) => [paper.id, paper]));
    const exportedPapers = filteredResults.map((result) => {
      const paper = paperMap.get(result.paperId);

      return {
        paperId: result.paperId,
        paperCode: paper?.paperCode ?? result.paperId,
        paper: paper
          ? {
              id: paper.id,
              projectId: paper.projectId,
              paperCode: paper.paperCode,
              pageCount: paper.pageCount,
              scanStatus: paper.scanStatus,
              gradingStatus: paper.gradingStatus,
              gradingReferenceAnswerVersion:
                paper.gradingReferenceAnswerVersion,
              gradingUpdatedAt: paper.gradingUpdatedAt,
              gradingError: paper.gradingError ?? null,
              originalPages: paper.originalPages.map((page) => ({
                pageIndex: page.pageIndex,
                originalFileName: toRelativeAssetName(page.originalPath),
                scannedFileName: toRelativeAssetName(page.scannedPath),
                debugPreviewFileName: toRelativeAssetName(
                  page.debugPreviewPath,
                ),
                corners: page.corners ?? null,
              })),
            }
          : null,
        result: {
          projectId: result.projectId,
          paperId: result.paperId,
          status: result.status,
          errorMessage: result.errorMessage ?? null,
          referenceAnswerVersion: result.referenceAnswerVersion,
          modelResult: result.modelResult,
          finalResult: result.finalResult,
          nameMatchStatus: result.nameMatchStatus,
          nameMatchUpdatedAt: result.nameMatchUpdatedAt ?? null,
          nameMatchSource: result.nameMatchSource ?? null,
          // 第十轮：导出保留人工复核标记（重新批阅全部会清空，导出即可区分）。
          reviewedAt: result.reviewedAt ?? null,
          updatedAt: result.updatedAt,
        },
      };
    });

    await fs.ensureDir(path.dirname(outputPath));
    await fs.writeJson(
      outputPath,
      {
        exportFormat: 'neuromark-project-results',
        exportVersion: 1,
        exportedAt: new Date().toISOString(),
        scope,
        project: {
          id: project.id,
          name: project.name,
          referenceAnswerVersion: project.referenceAnswerVersion,
          settings: project.settings,
          stats: project.stats,
        },
        referenceAnswer: {
          version: project.referenceAnswerVersion,
          markdown: referenceAnswerMarkdown,
          rubric: rubricDebug.rubricData,
          rubricUpdatedAt: rubricDebug.updatedAt,
        },
        papers: exportedPapers,
      },
      { spaces: 2 },
    );
    return outputPath;
  }

  async exportResultsExcel(
    projectId: string,
    options?: ExportResultsExcelOptions,
  ): Promise<string> {
    const project = await this.getProjectById(projectId);
    const [results, papers] = await Promise.all([
      this.listResults(projectId),
      this.listProjectPapers(projectId),
    ]);
    const structure = getProjectStructure(project.rootPath);
    const outputPath =
      options?.targetPath ??
      path.join(structure.exportsDir, buildExcelExportFileName(project.name));
    const exportableResults = results.filter(
      (
        item,
      ): item is ResultRecord & {
        finalResult: FinalResult;
      } => Boolean(item.finalResult),
    );
    const paperOrderMap = new Map(
      papers.map((paper, index) => [paper.id, index]),
    );
    const questionMap = new Map<
      string,
      {
        questionId: string;
        questionTitle: string;
        maxScore: number;
      }
    >();

    for (const result of exportableResults) {
      for (const question of result.finalResult.questionScores) {
        if (questionMap.has(question.questionId)) {
          continue;
        }

        questionMap.set(question.questionId, {
          questionId: question.questionId,
          questionTitle: question.questionTitle,
          maxScore: question.maxScore,
        });
      }
    }

    const questions = [...questionMap.values()].sort((left, right) =>
      left.questionId.localeCompare(right.questionId, 'zh-CN', {
        numeric: true,
      }),
    );
    const paperMap = new Map(papers.map((paper) => [paper.id, paper]));
    const rows = exportableResults
      .sort((left, right) => {
        const leftOrder =
          paperOrderMap.get(left.paperId) ?? Number.MAX_SAFE_INTEGER;
        const rightOrder =
          paperOrderMap.get(right.paperId) ?? Number.MAX_SAFE_INTEGER;
        return (
          leftOrder - rightOrder ||
          left.paperId.localeCompare(right.paperId, 'zh-CN')
        );
      })
      .map((result) => {
        const finalResult = result.finalResult;
        const questionScoreMap = new Map(
          finalResult.questionScores.map((question) => [
            question.questionId,
            question.score,
          ]),
        );
        const paper = paperMap.get(result.paperId);

        return [
          paper?.paperCode ?? result.paperId,
          finalResult.studentInfo.className,
          finalResult.studentInfo.studentId,
          finalResult.studentInfo.name,
          computeDisplayedTotal(finalResult),
          finalResult.totalScore,
          finalResult.manualTotalScore ?? '',
          result.nameMatchStatus === 'verified' ? '已核名' : '未核名',
          ...questions.map(
            (question) => questionScoreMap.get(question.questionId) ?? '',
          ),
        ];
      });
    const headers = [
      '答卷编号',
      '班级',
      '学号',
      '姓名',
      '最终总分',
      '模型总分',
      '手动总分',
      '核名状态',
      ...questions.map(
        (question) =>
          `${question.questionId}-${question.questionTitle || question.questionId} (${question.maxScore}分)`,
      ),
    ];
    const workbook = new ExcelJS.Workbook();
    workbook.creator = '阅流';
    workbook.created = new Date();
    const worksheet = workbook.addWorksheet('批阅成绩');
    worksheet.addRow(headers);
    for (const row of rows) {
      worksheet.addRow(row);
    }
    worksheet.views = [{ state: 'frozen', ySplit: 1 }];
    worksheet.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: 1, column: headers.length },
    };
    const headerRow = worksheet.getRow(1);
    headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    headerRow.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF0F4C75' },
    };
    headerRow.alignment = { vertical: 'middle', horizontal: 'center' };
    worksheet.columns.forEach((column) => {
      let maxLength = 10;
      column.eachCell?.({ includeEmpty: true }, (cell) => {
        maxLength = Math.max(maxLength, String(cell.value ?? '').length);
      });
      column.width = Math.min(Math.max(maxLength + 2, 10), 28);
    });
    worksheet.getColumn(5).numFmt = '0.00';
    worksheet.getColumn(6).numFmt = '0.00';
    worksheet.getColumn(7).numFmt = '0.00';
    for (
      let columnIndex = 9;
      columnIndex <= headers.length;
      columnIndex += 1
    ) {
      worksheet.getColumn(columnIndex).numFmt = '0.00';
    }

    // Detailed sheet: per-question answer, teacher correction and notes.
    const detailSheet = workbook.addWorksheet('逐题作答与旁批');
    const detailHeaders = [
      '答卷编号',
      '班级',
      '学号',
      '姓名',
      '题号',
      '题目',
      '得分',
      '满分',
      '判定状态',
      '学生作答',
      '改分备注',
      '人工校正',
      '判分依据',
    ];
    detailSheet.addRow(detailHeaders);
    for (const result of exportableResults) {
      const paper = paperMap.get(result.paperId);
      for (const question of result.finalResult.questionScores) {
        const status = String(question.status ?? '');
        const statusLabel =
          status === 'correct'
            ? '正确'
            : status === 'wrong'
              ? '错误'
              : status === 'manual'
                ? '人工认定'
                : status;
        detailSheet.addRow([
          paper?.paperCode ?? result.paperId,
          result.finalResult.studentInfo.className,
          result.finalResult.studentInfo.studentId,
          result.finalResult.studentInfo.name,
          question.questionId,
          question.questionTitle,
          Number(question.score) || 0,
          Number(question.maxScore) || 0,
          statusLabel,
          question.studentAnswer ?? '',
          question.teacherNote ?? '',
          question.edited ? '是' : '',
          question.reasoning ?? '',
        ]);
      }
    }
    detailSheet.views = [{ state: 'frozen', ySplit: 1 }];
    detailSheet.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: 1, column: detailHeaders.length },
    };
    const detailHeaderRow = detailSheet.getRow(1);
    detailHeaderRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    detailHeaderRow.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF0F4C75' },
    };
    detailHeaderRow.alignment = { vertical: 'middle', horizontal: 'center' };
    detailSheet.columns.forEach((column) => {
      let maxLength = 10;
      column.eachCell?.({ includeEmpty: true }, (cell) => {
        maxLength = Math.max(maxLength, String(cell.value ?? '').length);
      });
      column.width = Math.min(Math.max(maxLength + 2, 10), 40);
    });
    detailSheet.getColumn(7).numFmt = '0.00';
    detailSheet.getColumn(8).numFmt = '0.00';

    await fs.ensureDir(path.dirname(outputPath));
    await workbook.xlsx.writeFile(outputPath);
    return outputPath;
  }

  async exportQuestionAccuracyExcel(
    projectId: string,
    options?: ExportQuestionAccuracyExcelOptions,
  ): Promise<string> {
    const project = await this.getProjectById(projectId);
    const results = await this.listResults(projectId);
    const structure = getProjectStructure(project.rootPath);
    const outputPath =
      options?.targetPath ??
      path.join(
        structure.exportsDir,
        buildQuestionAccuracyExcelExportFileName(project.name),
      );
    const exportableResults = results.filter(
      (
        item,
      ): item is ResultRecord & {
        finalResult: FinalResult;
      } => Boolean(item.finalResult),
    );
    const questionMap = new Map<
      string,
      {
        questionId: string;
        questionTitle: string;
        maxScore: number;
        correctCount: number;
        totalCount: number;
      }
    >();

    for (const result of exportableResults) {
      for (const question of result.finalResult.questionScores) {
        const current =
          questionMap.get(question.questionId) ??
          {
            questionId: question.questionId,
            questionTitle: question.questionTitle,
            maxScore: question.maxScore,
            correctCount: 0,
            totalCount: 0,
          };

        current.totalCount += 1;
        if (question.score >= question.maxScore) {
          current.correctCount += 1;
        }
        questionMap.set(question.questionId, current);
      }
    }

    const rows = [...questionMap.values()]
      .sort((left, right) =>
        left.questionId.localeCompare(right.questionId, 'zh-CN', {
          numeric: true,
        }),
      )
      .map((question) => [
        `${question.questionId}-${question.questionTitle || question.questionId} (${question.maxScore}分)`,
        question.correctCount,
        question.totalCount,
        question.totalCount > 0 ? question.correctCount / question.totalCount : 0,
      ]);

    const workbook = new ExcelJS.Workbook();
    workbook.creator = '阅流';
    workbook.created = new Date();
    const worksheet = workbook.addWorksheet('小题正确率');
    worksheet.addRow(['题目', '满分人数', '总人数', '正确率']);
    for (const row of rows) {
      worksheet.addRow(row);
    }
    worksheet.views = [{ state: 'frozen', ySplit: 1 }];
    worksheet.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: 1, column: 4 },
    };
    const headerRow = worksheet.getRow(1);
    headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    headerRow.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF0F4C75' },
    };
    headerRow.alignment = { vertical: 'middle', horizontal: 'center' };
    worksheet.columns = [
      { width: 42 },
      { width: 12 },
      { width: 12 },
      { width: 12 },
    ];
    worksheet.getColumn(4).numFmt = '0.00%';

    await fs.ensureDir(path.dirname(outputPath));
    await workbook.xlsx.writeFile(outputPath);
    return outputPath;
  }

  async recomputeStats(projectId: string): Promise<ProjectMeta> {
    const db = getDatabase();
    const project = await this.getProjectById(projectId);
    const papers = await this.listProjectPapers(projectId);
    const results = await this.listResults(projectId);
    const scoreList = results.map(
      (item) =>
        item.finalResult!.manualTotalScore ?? item.finalResult!.totalScore,
    );
    const averageScore =
      scoreList.length > 0
        ? Number(
            (
              scoreList.reduce((sum, value) => sum + value, 0) /
              scoreList.length
            ).toFixed(2),
          )
        : 0;
    const latestJob = db
      .select()
      .from(tasksTable)
      .where(
        and(eq(tasksTable.projectId, projectId), isNull(tasksTable.archivedAt)),
      )
      .orderBy(desc(tasksTable.updatedAt))
      .limit(1)
      .get();

    const stats: ProjectStats = {
      importedPaperCount: papers.length,
      scannedPaperCount: papers.filter(
        (item) => item.scanStatus === 'completed',
      ).length,
      gradedPaperCount: papers.filter(
        (item) => item.gradingStatus === 'completed',
      ).length,
      averageScore,
      pageCount: papers.reduce((sum, item) => sum + item.pageCount, 0),
      lastTaskSummary: latestJob?.summary ?? '尚未启动任务',
    };

    const updatedAt = new Date().toISOString();
    db.update(projectsTable)
      .set({
        statsJson: JSON.stringify(stats),
        updatedAt,
      })
      .where(eq(projectsTable.id, projectId))
      .run();

    const updated: ProjectMeta = {
      ...project,
      stats,
      updatedAt,
    };
    await writeProjectManifest(updated);
    await this.emit();
    return updated;
  }

  private async emit(): Promise<void> {
    const projects = await this.listProjects();
    for (const listener of this.listeners) {
      listener(projects);
    }
  }

  /** 第十轮：清理 <paperId>.processing.json 处理中标记（不存在时为空操作）。 */
  private async removeProcessingMarker(
    rootPath: string,
    paperId: string,
  ): Promise<void> {
    await fs.remove(getProcessingMarkerPath(rootPath, paperId));
  }

  private async readCompletedResultRecord(
    projectId: string,
    filePath: string,
  ): Promise<ResultRecord | null> {
    if (!(await fs.pathExists(filePath))) {
      return null;
    }

    try {
      const payload = await fs.readJson(filePath);
      const normalized = normalizeResultPayload(payload);
      if (!normalized || normalized.status !== 'completed') {
        return null;
      }

      const stat = await fs.stat(filePath);
      const paperId = getFileNameWithoutExtension(filePath);
      return {
        id: filePath,
        projectId,
        paperId,
        filePath,
        status: normalized.status,
        errorMessage: normalized.errorMessage ?? null,
        referenceAnswerVersion: normalized.referenceAnswerVersion,
        modelResult: normalized.modelResult,
        finalResult: normalized.finalResult,
        nameMatchStatus: normalized.nameMatchStatus,
        nameMatchUpdatedAt: normalized.nameMatchUpdatedAt ?? null,
        nameMatchSource: normalized.nameMatchSource ?? null,
        // 第十轮：人工复核标记（旧结果/自动计算结果为 null）；listResults/getResult/
        // saveFinalResult/saveComputedResult 的本地返回都带该字段。
        reviewedAt: normalized.reviewedAt ?? null,
        updatedAt: stat.mtime.toISOString(),
      };
    } catch {
      return null;
    }
  }

}
