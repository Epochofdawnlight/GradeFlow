/**
 * 第七轮：需复核清单的共用数据整理。
 *
 * 口径（与真实项目 2班高一上半期 的存储一致）：
 * - 选择题（机读）：`wenyan_omr_results.raw_json` 的 `results[]` 中
 *   `needsAttention === true` 且尚未人工改判（`edited !== true`）的题目；
 *   改判后后端会置 `needsAttention = false`。
 * - 主观题：`wenyan_raw_results.result_json` 的 `results[]` 中
 *   `needsAttention || gradeMissing || uncertain` 的题目；若最终结果里老师已经
 *   人工改过（`edited === true` 或写了 `teacherNote`），视为已复核并从清单移除。
 */
import type {
  PaperRecord,
  ResultRecord,
  WenyanOmrRawResult,
  WenyanQuestionResult,
  WenyanRawResult,
} from '@preload/contracts';

export interface ReviewQueueItem {
  key: string;
  paperId: string;
  paperLabel: string;
  /** 名册/最终结果中的权威姓名；没有名册/模型姓名时回退到答卷编号，不再使用 raw OCR 名。 */
  studentName: string;
  qid: string;
  questionTitle: string;
  reason: string;
  kind: 'omr' | 'subjective';
}

function cleanText(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function firstReason(raw: WenyanQuestionResult | null | undefined): string {
  const notes = Array.isArray(raw?.infoNotes) ? raw!.infoNotes : [];
  const issues = Array.isArray(raw?.scoreIssues) ? raw!.scoreIssues : [];
  const first = notes.find((x) => cleanText(x)) || issues.find((x) => cleanText(x));
  // 统一口径：旧 raw 文案里的“请留意核对”在第七轮统一显示为“请复核核对”。
  return cleanText(first || raw?.reason || '需要人工核对').replace(
    /请留意核对/g,
    '请复核核对',
  );
}

/**
 * 判断 raw 结果里的某一行是不是机读（选择题）。
 *
 * 注意：真实历史卷里第 39 题是主观题，但 qid 是纯数字 `"39"`（题目标题是
 * “第 39 题”）；不能按 qid 是否纯数字判断。优先看最终结果里的题目标题
 * （机读题为 `机读第 N 题`），没有最终结果时再看 raw 行的 type/category/label。
 */
function isOmrRawItem(
  item: WenyanQuestionResult,
  finalRow: { questionTitle?: unknown; questionId?: unknown } | undefined,
): boolean {
  const title = cleanText(finalRow?.questionTitle);
  if (title) {
    return title.startsWith('机读第 ');
  }
  const raw = item as Record<string, unknown>;
  const type = cleanText(raw.type);
  const category = cleanText(raw.category);
  const label = cleanText(raw.label);
  return (
    type === 'choice' ||
    category === 'objective' ||
    label === '机读选择题' ||
    label === '机读'
  );
}

function paperLabelOf(
  paper: PaperRecord | undefined,
  raw: WenyanRawResult | WenyanOmrRawResult | undefined,
  result: ResultRecord | undefined,
): string {
  return (
    cleanText(paper?.paperCode) ||
    cleanText(raw?.result?.name) ||
    cleanText(raw?.result?.sheetId) ||
    cleanText(result?.finalResult?.studentInfo?.name) ||
    cleanText(raw?.paperId) ||
    '未命名答卷'
  );
}

/**
 * 第十四轮：复核清单不再使用 raw OCR 识别名。
 *
 * 历史：第十三轮曾把 `raw.result.studentName` 作为次要「识别：…」提示保留；
 * 但身份区已在绑定名册后跳过、原始 OCR 名不再可信也不再需要。
 * 现在显示名只取：名册/最终结果 → 模型结果 → 答卷编号 → paperId → 未知学生；
 * raw.result.studentName 不再参与显示或回退。
 */
function studentNameOf(
  paper: PaperRecord | undefined,
  raw: WenyanRawResult | WenyanOmrRawResult | undefined,
  result: ResultRecord | undefined,
): string {
  return (
    cleanText(result?.finalResult?.studentInfo?.name) ||
    cleanText(result?.modelResult?.studentInfo?.name) ||
    cleanText(paper?.paperCode) ||
    cleanText(raw?.paperId) ||
    '未知学生'
  );
}

function uniqueByKey(items: ReviewQueueItem[]): ReviewQueueItem[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.key)) {
      return false;
    }
    seen.add(item.key);
    return true;
  });
}

/** 全部答卷中，机读（选择题）需要复核的题目清单（按答卷顺序、题号顺序）。 */
export function buildOmrReviewItems(
  papers: PaperRecord[],
  omrResults: WenyanOmrRawResult[],
  results: ResultRecord[] = [],
): ReviewQueueItem[] {
  const paperById = new Map(papers.map((p) => [p.id, p]));
  const omrByPaper = new Map(omrResults.map((r) => [r.paperId, r]));
  const resultByPaper = new Map(results.map((r) => [r.paperId, r]));
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const paper of papers) {
    orderedIds.push(paper.id);
    seen.add(paper.id);
  }
  for (const row of omrResults) {
    if (!seen.has(row.paperId)) {
      orderedIds.push(row.paperId);
      seen.add(row.paperId);
    }
  }
  const out: ReviewQueueItem[] = [];
  for (const paperId of orderedIds) {
    const omr = omrByPaper.get(paperId);
    const items = omr?.result?.results ?? [];
    const result = resultByPaper.get(paperId);
    // 第十四轮：点击「保存复核」即视为整卷已复核（reviewedAt 由 saveFinalResult 写入）；
    // 未改分的题不再残留在复核清单/黄色高亮里。
    if (result?.reviewedAt) {
      continue;
    }
    for (const raw of items) {
      if (!raw?.needsAttention || (raw as { edited?: boolean }).edited === true) {
        continue;
      }
      const qid = cleanText(raw.qid);
      const paperLabel = paperLabelOf(paperById.get(paperId), omr, result);
      const studentName = studentNameOf(paperById.get(paperId), omr, result);
      out.push({
        key: `omr:${paperId}:${qid}`,
        paperId,
        paperLabel,
        studentName,
        qid,
        questionTitle: cleanText(raw.label) || `机读第 ${qid} 题`,
        reason: firstReason(raw),
        kind: 'omr',
      });
    }
  }
  return uniqueByKey(out);
}

/**
 * 结果复核中，主观题需要复核的清单。
 * - 只统计非机读题（qid 非纯数字）；
 * - 最终结果已人工改过（edited / teacherNote）的题目视为已复核；
 * - 按答卷顺序 + 原始结果顺序（37（1）→37（2）→…）。
 */
export function buildSubjectiveReviewItems(
  papers: PaperRecord[],
  rawResults: WenyanRawResult[],
  results: ResultRecord[],
): ReviewQueueItem[] {
  const paperById = new Map(papers.map((p) => [p.id, p]));
  const rawByPaper = new Map(rawResults.map((r) => [r.paperId, r]));
  const resultByPaper = new Map(results.map((r) => [r.paperId, r]));
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const paper of papers) {
    orderedIds.push(paper.id);
    seen.add(paper.id);
  }
  for (const raw of rawResults) {
    if (!seen.has(raw.paperId)) {
      orderedIds.push(raw.paperId);
      seen.add(raw.paperId);
    }
  }
  const out: ReviewQueueItem[] = [];
  for (const paperId of orderedIds) {
    const raw = rawByPaper.get(paperId);
    const result = resultByPaper.get(paperId);
    // 第十四轮：整卷已点「保存复核」（reviewedAt）→ 所有题视为已复核，不再因未改分而残留。
    if (result?.reviewedAt) {
      continue;
    }
    const finalScores = result?.finalResult?.questionScores ?? [];
    const finalByQid = new Map(
      finalScores.map((q) => [String(q.questionId ?? ''), q]),
    );
    const items = raw?.result?.results ?? [];
    for (const item of items) {
      const qid = cleanText(item.qid);
      if (!qid) {
        continue;
      }
      const finalRow = finalByQid.get(qid);
      if (isOmrRawItem(item, finalRow)) {
        continue;
      }
      const flagged = Boolean(item.needsAttention || item.gradeMissing || item.uncertain);
      if (!flagged) {
        continue;
      }
      if (finalRow && (finalRow.edited === true || cleanText(finalRow.teacherNote))) {
        continue;
      }
      const paperLabel = paperLabelOf(paperById.get(paperId), raw, result);
      const studentName = studentNameOf(paperById.get(paperId), raw, result);
      out.push({
        key: `subjective:${paperId}:${qid}`,
        paperId,
        paperLabel,
        studentName,
        qid,
        questionTitle: cleanText(finalRow?.questionTitle) || `第 ${qid} 题`,
        reason: firstReason(item),
        kind: 'subjective',
      });
    }
  }
  return uniqueByKey(out);
}

/** 把清单按答卷分组计数，便于在答卷下拉/学生列表上显示“需复核 N 题”。 */
export function reviewCountByPaper(items: ReviewQueueItem[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    counts.set(item.paperId, (counts.get(item.paperId) ?? 0) + 1);
  }
  return counts;
}

/** 某份答卷的需复核题号（保持清单顺序）。 */
export function reviewQidsForPaper(
  items: ReviewQueueItem[],
  paperId: string,
): string[] {
  return items.filter((item) => item.paperId === paperId).map((item) => item.qid);
}
