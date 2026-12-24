import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import fs from 'fs-extra';
import { pdf } from 'pdf-to-img';
import sharp from 'sharp';
import type {
  ScanImportCommitInput,
  ScanImportCommitResult,
  ScanImportGroup,
  ScanImportOptions,
  ScanImportOrder,
  ScanImportPageRef,
  ScanImportPreview,
  ScanImportPreviewInput,
  ScanImportScope,
  ScanImportSource,
} from '@preload/contracts';

/**
 * 第九轮：批量扫描导入（多页答题卡 / 文印室 PDF）。
 *
 * 语义（与 contracts 保持一致）：
 * - 批量导入模式（`previewImport` / `commitImport`）：
 *   * `scope='per-file'`：**每个来源文件是一个独立批次**，各自按 `pagesPerPaper` / `order` 分卷。
 *     PDF 里通常包含若干学生；图片固定 1 页，因此图片在 `per-file` 下每张自成一个 1 页批次
 *     （每份 1 页时每张图片一份答卷；每份 >1 页时给出不能整除警告，需要 `combined` 才能按页分组）。
 *   * `scope='combined'`：所有来源按文件名排序后拼接成一个页流，再整体分卷。
 * - `order='student-major'`：学生连续（A 第 1..N 页 → B 第 1..N 页），连续 N 页一组；
 *   不整除时最后的短组仍会展示，同时给出警告并 `canCommit=false`。
 * - `order='page-major'`：按页先扫（所有学生第 1 页 → 所有学生第 2 页 → …）。
 *   一个批次总页数 P、每份 N 页、学生数 M=P/N；学生 i（0-based）= 页流第 i、M+i、2M+i… 页。
 *   P 不能被 N 整除（或 P<N）时无法确定学生数 → 该批次不出分组、给出警告并 `canCommit=false`。
 * - “每个文件一份卷（单图 / 逐生 PDF，PDF 所有页都属于同一份答卷）”不属于批量导入语义，
 *   继续走既有 `ProjectService.importOriginalImages`。
 *
 * 本文件不访问数据库：`previewScanImport` / `commitScanImport` 只接收
 * `originalsDir` 与已有 `existingPaperCodes`，便于纯函数/临时目录单测；
 * 项目校验、`recomputeStats` 与 IPC 由 `ProjectService` / `ipc/projects.ts` 负责。
 */

/**
 * 1.65x 兼顾 A4 答题卡清晰度（~1000×1400）与老旧轻薄本 CPU 渲染速度（比 2.5x 减少 56% 像素量）。
 */
export const SCAN_IMPORT_PDF_RENDER_SCALE = 1.65;
export const MIN_PAGES_PER_PAPER = 1;
export const MAX_PAGES_PER_PAPER = 20;
/** 暂存目录放在项目根目录（originals 的同级）下，避免被 `listProjectPapers` 误认为答卷。 */
export const SCAN_IMPORT_STAGING_DIR_NAME = '.batch-import-tmp';

const MAX_SOURCE_BASE_LENGTH = 40;
const MAX_PAPER_CODE_LENGTH = 60;
const DEFAULT_BATCH_BASE = '批次';
const PAGE_SEQUENCE_PAD = 3;
const MAX_ERROR_SUMMARY_LENGTH = 240;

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

/** Windows 保留设备名：不能作为目录名（论文编码通常带序号，仅自定义编码可能命中）。 */
const WINDOWS_RESERVED_NAME =
  /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

/** 纯分卷规划的单来源输入（`readError` 仅预览阶段使用）。 */
export interface PlanScanSource {
  name: string;
  kind: 'pdf' | 'image';
  pageCount: number;
  /** 源文件读取失败原因；存在时按读取失败给出警告并跳过该来源。 */
  readError?: string;
}

export interface PlanScanImportContext {
  /** 项目内已有的答卷编码（来自 `listProjectPapers`）；规划时避开这些编码。 */
  existingPaperCodes?: Iterable<string>;
}

export interface PreviewScanImportContext {
  existingPaperCodes?: Iterable<string>;
}

export interface CommitScanImportContext {
  projectId: string;
  /** 项目的 originals 目录（`<root>/originals`）。 */
  originalsDir: string;
  existingPaperCodes?: Iterable<string>;
}

interface NormalizedPlanSource extends ScanImportSource {
  readError?: string;
}

interface SplitUnit {
  /** 生成 paperCode 的前缀（已 sanitize；combined 为 `批次`）。 */
  base: string;
  /** 警告文案中的来源标识，如 `《1班.pdf》` 或 `合并后的页流`。 */
  warningLabel: string;
  pages: ScanImportPageRef[];
}

interface CountedScanSource extends PlanScanSource {
  name: string;
  kind: 'pdf' | 'image';
  pageCount: number;
}

interface NormalizedCommitGroup {
  paperCode: string;
  pages: Array<{ sourceIndex: number; pageInSource: number }>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function summarizeError(message: string): string {
  const normalized = String(message ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (normalized.length <= MAX_ERROR_SUMMARY_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_ERROR_SUMMARY_LENGTH)}…`;
}

function makePageKey(sourceIndex: number, pageInSource: number): string {
  return `${sourceIndex}:${pageInSource}`;
}

function normalizeCodeKey(code: unknown): string {
  return String(code ?? '')
    .trim()
    .toLowerCase();
}

function padSequence(value: number): string {
  return String(value).padStart(PAGE_SEQUENCE_PAD, '0');
}

/**
 * 清理答卷编码/目录名：替换 Windows 非法字符与控制字符、合并空白/连字符、
 * 去掉首尾点号与连字符、避开保留设备名、限制长度。
 * 空结果表示无法生成安全名称，由调用方回退。
 */
export function sanitizePaperCode(raw: string): string {
  let cleaned = String(raw ?? '')
    .trim()
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.\-]+/, '')
    .replace(/[.\-]+$/, '');

  if (cleaned.length > MAX_PAPER_CODE_LENGTH) {
    cleaned = cleaned.slice(0, MAX_PAPER_CODE_LENGTH).replace(/[.\-]+$/, '');
  }
  if (!cleaned) {
    return '';
  }
  if (WINDOWS_RESERVED_NAME.test(cleaned)) {
    cleaned = `_${cleaned}`.slice(0, MAX_PAPER_CODE_LENGTH);
  }
  return cleaned;
}

function normalizeSourceName(name: unknown): string {
  const raw = typeof name === 'string' ? name.trim() : '';
  if (!raw) {
    return '未命名';
  }
  return path.basename(raw) || raw;
}

/**
 * 批量扫描导入统一归一化为简洁的「批次」前缀（生成 批次-001、批次-002…），
 * 避免扫描仪自带的超长乱码文件名（如 SKM_266i26122407430_0001）撑爆界面与核对列表。
 */
function deriveSourceBase(_name: string): string {
  return DEFAULT_BATCH_BASE;
}

function normalizeScanImportOptions(options: ScanImportOptions): {
  pagesPerPaper: number;
  order: ScanImportOrder;
  scope: ScanImportScope;
} {
  const raw = (options ?? {}) as Partial<ScanImportOptions>;
  const pagesPerPaper = raw.pagesPerPaper;
  if (
    typeof pagesPerPaper !== 'number' ||
    !Number.isInteger(pagesPerPaper) ||
    pagesPerPaper < MIN_PAGES_PER_PAPER ||
    pagesPerPaper > MAX_PAGES_PER_PAPER
  ) {
    throw new Error(
      `每份页数必须为 ${MIN_PAGES_PER_PAPER}–${MAX_PAGES_PER_PAPER} 的整数。`,
    );
  }
  if (raw.order !== 'student-major' && raw.order !== 'page-major') {
    throw new Error('扫描页序无效：请选择“学生连续”或“按页先扫”。');
  }
  if (raw.scope !== 'per-file' && raw.scope !== 'combined') {
    throw new Error(
      '分卷范围无效：请选择“每个文件分别分卷”或“合并所有文件后分卷”。',
    );
  }
  return {
    pagesPerPaper,
    order: raw.order,
    scope: raw.scope,
  };
}

function normalizeFilePaths(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('请至少选择一个要导入的文件。');
  }
  for (const value of raw) {
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error('文件路径无效，请重新选择文件。');
    }
  }
  return raw as string[];
}

function compareSourceNames(
  left: { name: string; index: number },
  right: { name: string; index: number },
): number {
  // 按文件名排序（中文按拼音、数字按数值：1班 → 2班 → 10班），同名时保持输入顺序。
  const byName = left.name.localeCompare(right.name, 'zh-Hans-CN', {
    numeric: true,
  });
  return byName !== 0 ? byName : left.index - right.index;
}

function buildSourcePages(source: ScanImportSource): ScanImportPageRef[] {
  const pages: ScanImportPageRef[] = [];
  for (let page = 0; page < source.pageCount; page += 1) {
    pages.push({
      sourceIndex: source.index,
      pageInSource: page,
      label: `${source.name} · 第 ${page + 1} 页`,
    });
  }
  return pages;
}

function normalizePlanSources(rawSources: PlanScanSource[]): {
  sources: ScanImportSource[];
  withPages: NormalizedPlanSource[];
  warnings: string[];
} {
  if (!Array.isArray(rawSources) || rawSources.length === 0) {
    throw new Error('请至少选择一个要导入的文件。');
  }

  const sources: ScanImportSource[] = [];
  const withPages: NormalizedPlanSource[] = [];
  const warnings: string[] = [];

  rawSources.forEach((rawSource, index) => {
    if (!rawSource || typeof rawSource !== 'object') {
      throw new Error('导入来源数据无效。');
    }
    const name = normalizeSourceName(rawSource.name);
    const kind = rawSource.kind;
    if (kind !== 'pdf' && kind !== 'image') {
      throw new Error(`来源「${name}」类型无效：仅支持 PDF 或图片。`);
    }
    const readError =
      typeof rawSource.readError === 'string' && rawSource.readError.trim()
        ? summarizeError(rawSource.readError)
        : undefined;

    let pageCount: number;
    if (kind === 'image') {
      // 图片固定为 1 页（批量页流中每张图片就是 1 页）。
      pageCount = 1;
    } else {
      const numeric = Number(rawSource.pageCount);
      if (readError) {
        pageCount = 0;
        warnings.push(`《${name}》读取失败，已跳过：${readError}`);
      } else if (!Number.isInteger(numeric) || numeric < 0) {
        pageCount = 0;
        warnings.push(`《${name}》页数无效，已跳过。`);
      } else if (numeric === 0) {
        pageCount = 0;
        warnings.push(`《${name}》没有可导入的页面，已跳过。`);
      } else {
        pageCount = numeric;
      }
    }

    const normalized: NormalizedPlanSource = {
      index,
      name,
      kind,
      pageCount,
      readError,
    };
    sources.push({
      index: normalized.index,
      name: normalized.name,
      kind: normalized.kind,
      pageCount: normalized.pageCount,
    });
    if (pageCount > 0) {
      withPages.push(normalized);
    }
  });

  return { sources, withPages, warnings };
}

class PaperCodeAllocator {
  private readonly usedKeys = new Set<string>();

  constructor(existingCodes?: Iterable<string>) {
    for (const code of existingCodes ?? []) {
      const key = normalizeCodeKey(code);
      if (key) {
        this.usedKeys.add(key);
      }
    }
  }

  /**
   * 按 `${base}-001`、`${base}-002`… 分配未被占用的编码。
   * 每次都从较小序号开始探测，因此同一来源内递增，已存在/重复时自动跳到下一个可用序号。
   */
  allocate(base: string): { code: string; seq: number } {
    const safeBase =
      sanitizePaperCode(base)
        .slice(0, MAX_PAPER_CODE_LENGTH - PAGE_SEQUENCE_PAD - 1)
        .replace(/[.\-]+$/, '') || DEFAULT_BATCH_BASE;
    let seq = 1;
    for (;;) {
      const candidate = `${safeBase}-${padSequence(seq)}`;
      const key = candidate.toLowerCase();
      if (!this.usedKeys.has(key)) {
        this.usedKeys.add(key);
        return { code: candidate, seq };
      }
      seq += 1;
    }
  }
}

function buildGroupsForUnit(
  unit: SplitUnit,
  pagesPerPaper: number,
  order: ScanImportOrder,
  allocator: PaperCodeAllocator,
  warnings: string[],
): Array<{ paperCode: string; pages: ScanImportPageRef[] }> {
  const groups: Array<{ paperCode: string; pages: ScanImportPageRef[] }> = [];
  const total = unit.pages.length;
  if (total === 0) {
    return groups;
  }

  const pushGroup = (pages: ScanImportPageRef[]): void => {
    if (!pages.length) {
      return;
    }
    const { code } = allocator.allocate(unit.base);
    groups.push({ paperCode: code, pages });
  };

  if (order === 'student-major') {
    const remainder = total % pagesPerPaper;
    if (remainder !== 0) {
      warnings.push(
        `${unit.warningLabel}总页数 ${total} 不能被每份 ${pagesPerPaper} 页整除（按每份 ${pagesPerPaper} 页分卷后最后一份仅 ${remainder} 页）。请调整每份页数或检查扫描是否缺页。`,
      );
    }
    // 预览仍展示完整分组（含最后的短组），但 canCommit=false。
    for (let start = 0; start < total; start += pagesPerPaper) {
      pushGroup(unit.pages.slice(start, start + pagesPerPaper));
    }
    return groups;
  }

  // page-major：按页先扫。必须能确定整数学生数 M=P/N，否则无法自动分卷。
  if (total < pagesPerPaper) {
    warnings.push(
      `${unit.warningLabel}总页数 ${total} 少于每份 ${pagesPerPaper} 页，无法按页先扫分卷；请检查每份页数或扫描文件。`,
    );
    return groups;
  }
  const remainder = total % pagesPerPaper;
  if (remainder !== 0) {
    warnings.push(
      `${unit.warningLabel}总页数 ${total} 不能被每份 ${pagesPerPaper} 页整除（按页先扫时无法确定学生数），无法自动分卷；请调整每份页数或检查扫描是否缺页。`,
    );
    return groups;
  }

  // 学生 i（0-based）= 页流第 i、M+i、2M+i… 页 → 组内按第 1..N 页顺序排列。
  const studentCount = total / pagesPerPaper;
  for (let student = 0; student < studentCount; student += 1) {
    const pages: ScanImportPageRef[] = [];
    for (let page = 0; page < pagesPerPaper; page += 1) {
      pages.push(unit.pages[page * studentCount + student]);
    }
    pushGroup(pages);
  }
  return groups;
}

/**
 * 纯分卷规划：不读写文件系统、不访问数据库。
 *
 * @param sources 来源（文件名、类型、页数；顺序即输入顺序，`index` 为数组下标）
 * @param options 每份页数 / 页序 / 分卷范围
 * @param context 已有答卷编码（避免 paperCode 冲突）
 * @returns 预览（源、页流、分组、警告、canCommit、summary）
 */
export function planScanImport(
  sources: PlanScanSource[],
  options: ScanImportOptions,
  context: PlanScanImportContext = {},
): ScanImportPreview {
  const normalizedOptions = normalizeScanImportOptions(options);
  const { pagesPerPaper, order, scope } = normalizedOptions;

  const { sources: planSources, withPages, warnings } =
    normalizePlanSources(sources);

  let pages: ScanImportPageRef[] = [];
  let units: SplitUnit[] = [];

  if (scope === 'combined') {
    // 合并所有文件：按文件名排序后拼接成一个页流；同名按输入顺序稳定排序。
    const orderedSources = [...withPages].sort(compareSourceNames);
    const streamPages: ScanImportPageRef[] = [];
    for (const source of orderedSources) {
      streamPages.push(...buildSourcePages(source));
    }
    pages = streamPages;
    units = streamPages.length
      ? [
          {
            base: DEFAULT_BATCH_BASE,
            warningLabel: '合并后的页流',
            pages: streamPages,
          },
        ]
      : [];
  } else {
    // 每个文件独立分卷：按输入顺序依次处理；图片是 1 页的独立批次。
    const streamPages: ScanImportPageRef[] = [];
    for (const source of withPages) {
      const sourcePages = buildSourcePages(source);
      streamPages.push(...sourcePages);
      units.push({
        base: deriveSourceBase(source.name),
        warningLabel: `《${source.name}》`,
        pages: sourcePages,
      });
    }
    pages = streamPages;
  }

  const allocator = new PaperCodeAllocator(context.existingPaperCodes);
  const groups: ScanImportGroup[] = [];
  for (const unit of units) {
    const unitGroups = buildGroupsForUnit(
      unit,
      pagesPerPaper,
      order,
      allocator,
      warnings,
    );
    for (const unitGroup of unitGroups) {
      groups.push({
        index: groups.length,
        paperCode: unitGroup.paperCode,
        pages: unitGroup.pages,
      });
    }
  }

  const totalPages = pages.length;
  const canCommit = warnings.length === 0 && groups.length > 0;
  const scopeLabel =
    scope === 'combined' ? '合并所有文件后分卷' : '每个文件独立分卷';
  const orderLabel = order === 'student-major' ? '学生连续' : '按页先扫';
  const summary = `${scopeLabel} · ${orderLabel} · 每份 ${pagesPerPaper} 页 · ${planSources.length} 个文件 / ${totalPages} 页 → ${groups.length} 份答卷`;

  return {
    sources: planSources,
    pages,
    groups,
    totalPages,
    pagesPerPaper,
    order,
    scope,
    warnings,
    canCommit,
    summary,
  };
}

async function countScanSources(
  filePaths: string[],
): Promise<CountedScanSource[]> {
  const sources: CountedScanSource[] = [];

  for (const filePath of filePaths) {
    const extension = path.extname(filePath).toLowerCase();
    const name = path.basename(filePath) || filePath;

    if (!SUPPORTED_IMPORT_EXTENSIONS.has(extension)) {
      throw new Error(
        `不支持的文件类型：「${name}」。仅支持 PDF 和常见图片格式（jpg/png/bmp/tif/tiff/webp/svg）。`,
      );
    }

    const stat = await fs.stat(filePath).catch((error) => {
      throw new Error(`文件不存在或无法读取：${filePath}`, { cause: error });
    });
    if (!stat.isFile()) {
      throw new Error(`请选择文件，而不是文件夹：${filePath}`);
    }

    if (extension !== '.pdf') {
      // 图片固定 1 页。
      sources.push({ name, kind: 'image', pageCount: 1 });
      continue;
    }

    try {
      // `pdf()` 只加载 PDF 文档并返回页数；预览阶段不渲染页面。
      const document = await pdf(filePath);
      const pageCount = Number(document.length);
      if (!Number.isInteger(pageCount) || pageCount < 0) {
        throw new Error('无法确定 PDF 页数。');
      }
      sources.push({ name, kind: 'pdf', pageCount });
    } catch (error) {
      // 损坏/加密/无页 PDF：预览不中断，按读取失败跳过并阻止提交。
      sources.push({
        name,
        kind: 'pdf',
        pageCount: 0,
        readError: summarizeError(errorMessage(error)),
      });
    }
  }

  return sources;
}

/**
 * 预览批量导入：校验项目文件 → 读取页数（PDF 只取页数，不渲染）→ 纯规划。
 * 不写文件、不访问数据库（项目校验由 `ProjectService.previewImport` 完成）。
 */
export async function previewScanImport(
  input: ScanImportPreviewInput,
  context: PreviewScanImportContext = {},
): Promise<ScanImportPreview> {
  if (!input || typeof input !== 'object') {
    throw new Error('导入参数无效。');
  }
  const options = normalizeScanImportOptions(input.options);
  const filePaths = normalizeFilePaths(input.filePaths);
  const sources = await countScanSources(filePaths);
  return planScanImport(sources, options, {
    existingPaperCodes: context.existingPaperCodes,
  });
}

async function listExistingDirectoryNames(dirPath: string): Promise<string[]> {
  if (!(await fs.pathExists(dirPath))) {
    return [];
  }
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

async function removeDirIfEmpty(dirPath: string): Promise<void> {
  try {
    const rest = await fs.readdir(dirPath);
    if (rest.length === 0) {
      await fs.rmdir(dirPath);
    }
  } catch {
    // 清理失败不影响导入结果；残留空目录位于项目根目录下，不参与答卷列表。
  }
}

function allocateCommitPaperCode(
  base: string,
  usedKeys: Set<string>,
): { code: string; suffix: number } {
  const safeBase = sanitizePaperCode(base) || DEFAULT_BATCH_BASE;
  for (let suffix = 1; suffix < 10000; suffix += 1) {
    const suffixText = suffix === 1 ? '' : `-${suffix}`;
    const trimmedBase =
      safeBase
        .slice(0, Math.max(1, MAX_PAPER_CODE_LENGTH - suffixText.length))
        .replace(/[.\-]+$/g, '') || DEFAULT_BATCH_BASE;
    const candidate = `${trimmedBase}${suffixText}`;
    if (!usedKeys.has(candidate.toLowerCase())) {
      usedKeys.add(candidate.toLowerCase());
      return { code: candidate, suffix };
    }
  }
  throw new Error('无法为答卷生成唯一编码，请检查项目答卷目录。');
}

function buildCodeAdjustmentWarning(
  rawBase: string,
  cleanBase: string,
  actualCode: string,
): string | null {
  if (actualCode === rawBase) {
    return null;
  }
  if (actualCode !== cleanBase) {
    return `答卷编码「${rawBase}」已调整为「${actualCode}」（已避开重复编码）。`;
  }
  return `答卷编码「${rawBase}」包含不支持的字符，已调整为「${actualCode}」。`;
}

function normalizeCommitGroups(raw: unknown): NormalizedCommitGroup[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('没有可导入的分卷，请先预览分卷后再导入。');
  }
  return raw.map((group, groupIndex) => {
    if (!group || typeof group !== 'object') {
      throw new Error(`第 ${groupIndex + 1} 个分组数据无效，请重新预览分卷后再导入。`);
    }
    const candidate = group as {
      paperCode?: unknown;
      pages?: unknown;
    };
    if (!Array.isArray(candidate.pages) || candidate.pages.length === 0) {
      throw new Error(`第 ${groupIndex + 1} 个分组没有页面，无法导入。`);
    }
    const pages = candidate.pages.map((page, pageIndex) => {
      const ref = (page ?? {}) as {
        sourceIndex?: unknown;
        pageInSource?: unknown;
      };
      const sourceIndex = ref.sourceIndex;
      const pageInSource = ref.pageInSource;
      if (
        typeof sourceIndex !== 'number' ||
        !Number.isInteger(sourceIndex) ||
        typeof pageInSource !== 'number' ||
        !Number.isInteger(pageInSource)
      ) {
        throw new Error(
          `第 ${groupIndex + 1} 个分组的第 ${pageIndex + 1} 页引用无效，请重新预览分卷后再导入。`,
        );
      }
      return { sourceIndex, pageInSource };
    });
    return {
      paperCode: typeof candidate.paperCode === 'string' ? candidate.paperCode : '',
      pages,
    };
  });
}

/**
 * 提交批量导入：按分组渲染/拷贝页面到 `originals/<paperCode>/<paperCode>_01.png …`。
 *
 * 行为要点：
 * - 传入 `options` 时，会按当前文件重新规划并校验：规则不满足（`canCommit=false`）或分组与预览规则
 *   不一致时拒绝导入（后端不会静默写入短组/缺页/重复页）；不传 `options` 时仅校验引用的合法性、
 *   不重复引用、覆盖全部页面。
 * - 先渲染 PDF 页面到项目根目录下的 `.batch-import-tmp/<uid>/` 暂存目录，全部成功后再按组写入；
 *   任意失败会回滚本次新建的答卷目录并清理暂存目录。
 * - 写出后每个分组的页顺序严格等于 `group.pages` 顺序（`_01`、`_02`…，宽度按页数自适应，
 *   保证 `listProjectPapers` 的字典序即组内页序）。
 * - `paperCode` 会 sanitize 并与已有编码、已有目录、本次已分配编码去重；冲突时追加 `-2`、`-3`…
 *   并在 `warnings` 中说明。
 * - 返回实际写入的 `paperCodes`；不自动套用任何题目区域。
 */
export async function commitScanImport(
  context: CommitScanImportContext,
  input: ScanImportCommitInput,
): Promise<ScanImportCommitResult> {
  const projectId = String(context?.projectId ?? '').trim();
  const originalsDir = String(context?.originalsDir ?? '').trim();
  if (!projectId) {
    throw new Error('项目不存在或已删除。');
  }
  if (!originalsDir) {
    throw new Error('项目目录无效，无法导入答卷。');
  }
  if (!input || typeof input !== 'object') {
    throw new Error('导入参数无效。');
  }

  const filePaths = normalizeFilePaths(input.filePaths);
  const options = input.options
    ? normalizeScanImportOptions(input.options)
    : null;
  const rawGroups = normalizeCommitGroups(input.groups);

  // 统计来源与页数（读取失败/0 页的 PDF 不在这里直接抛错，交给规则校验给出完整警告）。
  const sources = await countScanSources(filePaths);

  let expectedCodes: string[] | null = null;

  if (options) {
    // 重新规划并校验：规则必须仍可提交，且传入分组必须与预览规则完全一致。
    const plan = planScanImport(sources, options, {
      existingPaperCodes: context.existingPaperCodes,
    });
    if (!plan.canCommit) {
      const detail =
        plan.warnings.length > 0
          ? plan.warnings.join('；')
          : '没有可导入的页面。';
      throw new Error(`当前文件无法按所选规则自动分卷，请先处理以下问题：${detail}`);
    }
    if (plan.groups.length !== rawGroups.length) {
      throw new Error(
        `分卷结果与当前文件不一致（按当前文件应分为 ${plan.groups.length} 份，收到 ${rawGroups.length} 份），请重新预览分卷后再导入。`,
      );
    }
    for (let groupIndex = 0; groupIndex < rawGroups.length; groupIndex += 1) {
      const expectedPages = plan.groups[groupIndex].pages;
      const actualPages = rawGroups[groupIndex].pages;
      if (expectedPages.length !== actualPages.length) {
        throw new Error(
          '分卷结果与当前文件和分卷规则不一致，请重新预览分卷后再导入。',
        );
      }
      for (let pageIndex = 0; pageIndex < expectedPages.length; pageIndex += 1) {
        if (
          expectedPages[pageIndex].sourceIndex !==
            actualPages[pageIndex].sourceIndex ||
          expectedPages[pageIndex].pageInSource !==
            actualPages[pageIndex].pageInSource
        ) {
          throw new Error(
            '分卷结果与当前文件和分卷规则不一致，请重新预览分卷后再导入。',
          );
        }
      }
    }
    expectedCodes = plan.groups.map((group) => group.paperCode);
  } else {
    // 无 options 的低层调用：不接受读取失败/空来源，并校验引用、重复与覆盖。
    for (const source of sources) {
      if (source.pageCount > 0) {
        continue;
      }
      if (source.readError) {
        throw new Error(
          `《${source.name}》读取失败，无法导入：${source.readError}`,
        );
      }
      throw new Error(`《${source.name}》没有可导入的页面，无法导入。`);
    }

    const seenPages = new Set<string>();
    for (let groupIndex = 0; groupIndex < rawGroups.length; groupIndex += 1) {
      const group = rawGroups[groupIndex];
      for (let pageIndex = 0; pageIndex < group.pages.length; pageIndex += 1) {
        const ref = group.pages[pageIndex];
        const source = sources[ref.sourceIndex];
        if (!source) {
          throw new Error(
            `第 ${groupIndex + 1} 个分组的第 ${pageIndex + 1} 页引用了不存在的来源（sourceIndex=${ref.sourceIndex}），请重新预览分卷后再导入。`,
          );
        }
        if (ref.pageInSource < 0 || ref.pageInSource >= source.pageCount) {
          throw new Error(
            `第 ${groupIndex + 1} 个分组的第 ${pageIndex + 1} 页超出《${source.name}》的页数（共 ${source.pageCount} 页），请重新预览分卷后再导入。`,
          );
        }
        const key = makePageKey(ref.sourceIndex, ref.pageInSource);
        if (seenPages.has(key)) {
          throw new Error(
            `《${source.name}》第 ${ref.pageInSource + 1} 页被多个分组重复引用，请重新预览分卷后再导入。`,
          );
        }
        seenPages.add(key);
      }
    }
    for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex += 1) {
      const source = sources[sourceIndex];
      for (let pageInSource = 0; pageInSource < source.pageCount; pageInSource += 1) {
        if (!seenPages.has(makePageKey(sourceIndex, pageInSource))) {
          throw new Error(
            `分卷结果未覆盖全部页面（《${source.name}》第 ${pageInSource + 1} 页未被引用），请重新预览分卷后再导入。`,
          );
        }
      }
    }
  }

  // 分配实际写入的 paperCode：输入编码优先，其次规划编码，最后按组序号回退。
  const usedKeys = new Set<string>();
  for (const code of context.existingPaperCodes ?? []) {
    const key = normalizeCodeKey(code);
    if (key) {
      usedKeys.add(key);
    }
  }
  // 也把 originals 下已存在的目录（含空目录）视为已占用，避免把新页混入旧目录。
  for (const dirName of await listExistingDirectoryNames(originalsDir)) {
    const key = normalizeCodeKey(dirName);
    if (key) {
      usedKeys.add(key);
    }
  }

  const paperCodes: string[] = [];
  const warnings: string[] = [];
  for (let groupIndex = 0; groupIndex < rawGroups.length; groupIndex += 1) {
    const rawInputCode = rawGroups[groupIndex].paperCode.trim();
    const fallbackCode = `${DEFAULT_BATCH_BASE}-${padSequence(groupIndex + 1)}`;
    const rawBase = rawInputCode || expectedCodes?.[groupIndex] || fallbackCode;
    const cleanBase =
      sanitizePaperCode(rawBase) || sanitizePaperCode(fallbackCode) || fallbackCode;
    const { code } = allocateCommitPaperCode(cleanBase, usedKeys);
    const adjustmentWarning = buildCodeAdjustmentWarning(rawBase, cleanBase, code);
    if (adjustmentWarning) {
      warnings.push(adjustmentWarning);
    }
    paperCodes.push(code);
  }

  // 收集需要渲染的 PDF 页面（按来源、页序升序渲染；图片无需暂存，直接拷贝）。
  const neededBySource = new Map<number, Set<number>>();
  for (const group of rawGroups) {
    for (const ref of group.pages) {
      const pageSet = neededBySource.get(ref.sourceIndex) ?? new Set<number>();
      pageSet.add(ref.pageInSource);
      neededBySource.set(ref.sourceIndex, pageSet);
    }
  }
  const sortedNeededSources = [...neededBySource.entries()].sort(
    (left, right) => left[0] - right[0],
  );

  const stagingBase = path.join(
    path.dirname(originalsDir),
    SCAN_IMPORT_STAGING_DIR_NAME,
  );
  const stagingDir = path.join(stagingBase, randomUUID());
  const stagedFiles = new Map<string, string>();
  const createdPaperDirs: string[] = [];
  let addedPageCount = 0;

  try {
    await fs.ensureDir(originalsDir);

    // 1) 渲染 PDF 页面到暂存目录（逐页渲染、逐页落盘，不在内存中保留整本 PDF）。
    for (const [sourceIndex, pageSet] of sortedNeededSources) {
      const source = sources[sourceIndex];
      if (!source || source.kind !== 'pdf') {
        continue;
      }
      const sourcePath = filePaths[sourceIndex];
      let document: Awaited<ReturnType<typeof pdf>>;
      try {
        document = await pdf(sourcePath, {
          scale: SCAN_IMPORT_PDF_RENDER_SCALE,
        });
      } catch (error) {
        throw new Error(
          `PDF「${source.name}」读取失败：${summarizeError(errorMessage(error))}`,
          { cause: error },
        );
      }
      if (document.length !== source.pageCount) {
        throw new Error(
          `PDF「${source.name}」页数发生变化（预览 ${source.pageCount} 页，当前 ${document.length} 页），请重新预览分卷后再导入。`,
        );
      }
      const sourceStageDir = path.join(stagingDir, `s${sourceIndex}`);
      await fs.ensureDir(sourceStageDir);
      const sortedPages = [...pageSet].sort((left, right) => left - right);
      const workerCount = Math.min(
        4,
        Math.max(2, os.cpus().length - 1),
        sortedPages.length || 1,
      );
      let cursor = 0;
      const runWorker = async (): Promise<void> => {
        while (cursor < sortedPages.length) {
          const pageInSource = sortedPages[cursor++];
          let imageBuffer: Buffer;
          try {
            // `getPage` 为 1-based；1.65x 渲染后转 JPEG（86 质量），体积降 80%、老旧本导入显著提速。
            imageBuffer = await document.getPage(pageInSource + 1);
          } catch (error) {
            throw new Error(
              `PDF「${source.name}」第 ${pageInSource + 1} 页渲染失败：${summarizeError(errorMessage(error))}`,
              { cause: error },
            );
          }
          const stagePath = path.join(
            sourceStageDir,
            `p${String(pageInSource).padStart(4, '0')}.jpg`,
          );
          await sharp(imageBuffer)
            .jpeg({ quality: 86, mozjpeg: false })
            .toFile(stagePath);
          stagedFiles.set(makePageKey(sourceIndex, pageInSource), stagePath);
        }
      };
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    }

    // 2) 按分组顺序写入 originals/<paperCode>/，文件名宽度保证字典序 = 组内页序。
    for (let groupIndex = 0; groupIndex < rawGroups.length; groupIndex += 1) {
      const paperCode = paperCodes[groupIndex];
      const paperDir = path.join(originalsDir, paperCode);
      // 用非递归 mkdir 原子占位：若并发导入恰好抢先创建了同名目录，这里会 EEXIST 失败，
      // 回滚只会删除本次真正创建的目录，不会误删其他导入的答卷。
      try {
        await fs.mkdir(paperDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
          throw new Error(
            `答卷目录「${paperCode}」已存在，无法写入；请重新预览分卷后再导入。`,
          );
        }
        throw new Error(
          `创建答卷目录「${paperCode}」失败：${summarizeError(errorMessage(error))}`,
          { cause: error },
        );
      }
      createdPaperDirs.push(paperDir);

      const groupPages = rawGroups[groupIndex].pages;
      const pageNumberWidth = Math.max(2, String(groupPages.length).length);
      for (let pageIndex = 0; pageIndex < groupPages.length; pageIndex += 1) {
        const ref = groupPages[pageIndex];
        const source = sources[ref.sourceIndex];
        const targetStem = `${paperCode}_${String(pageIndex + 1).padStart(pageNumberWidth, '0')}`;
        const targetPageNumber = pageIndex + 1;

        if (source.kind === 'pdf') {
          const stagePath = stagedFiles.get(
            makePageKey(ref.sourceIndex, ref.pageInSource),
          );
          if (!stagePath) {
            throw new Error(
              `内部错误：缺少《${source.name}》第 ${ref.pageInSource + 1} 页的渲染结果。`,
            );
          }
          const stageExt = path.extname(stagePath).toLowerCase() || '.jpg';
          const targetPath = path.join(paperDir, `${targetStem}${stageExt}`);
          try {
            await fs.move(stagePath, targetPath, { overwrite: false });
          } catch (error) {
            throw new Error(
              `写入答卷「${paperCode}」第 ${targetPageNumber} 页失败：${summarizeError(errorMessage(error))}`,
              { cause: error },
            );
          }
        } else {
          const sourcePath = filePaths[ref.sourceIndex];
          const extension = path.extname(sourcePath).toLowerCase() || '.jpg';
          const targetPath = path.join(paperDir, `${targetStem}${extension}`);
          try {
            await fs.copy(sourcePath, targetPath, {
              overwrite: false,
              errorOnExist: true,
            });
          } catch (error) {
            throw new Error(
              `复制图片「${source.name}」到答卷「${paperCode}」失败：${summarizeError(errorMessage(error))}`,
              { cause: error },
            );
          }
        }
        addedPageCount += 1;
      }
    }
  } catch (error) {
    // 回滚本次新建的答卷目录（已有目录不会被覆盖：写前检查 + 编码去重）。
    await Promise.all(
      createdPaperDirs.map((dir) => fs.remove(dir).catch(() => undefined)),
    );
    throw error;
  } finally {
    await fs.remove(stagingDir).catch(() => undefined);
    await removeDirIfEmpty(stagingBase);
  }

  return {
    projectId,
    addedPaperCount: paperCodes.length,
    addedPageCount,
    paperCodes,
    warnings,
  };
}
