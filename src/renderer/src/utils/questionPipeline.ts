import type {
  PaperRecord,
  QuestionScore,
  ResultRecord,
  WenyanQuestion,
  WenyanQuestionResult,
  WenyanRawResult,
} from '@preload/contracts';

export type PipelineFilter =
  | 'all'
  | 'attention'
  | 'unreviewed'
  | 'not-full'
  | 'zero';

export type PipelineSort = 'paper' | 'score-asc' | 'score-desc';

export interface PipelineQuestionSummary {
  qid: string;
  normQid: string;
  title: string;
  maxScore: number;
  isManual: boolean;
  standard: string;
  rubricText: string;
  totalCount: number;
  reviewedCount: number;
  attentionCount: number;
  anchorCount: number;
}

export interface PipelineEntry {
  paperId: string;
  paper: PaperRecord;
  paperLabel: string;
  studentName: string;
  scoreRow: QuestionScore;
  rawRow: WenyanQuestionResult | null;
  score: number;
  maxScore: number;
  reviewed: boolean;
  needsAttention: boolean;
  isAnchor: boolean;
  attentionReason: string;
}

export function normalizePipelineQid(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/\s+/g, '');
}

function isOmrTitle(title: string | undefined): boolean {
  return String(title ?? '').trim().startsWith('机读第 ');
}

function isRowReviewed(row: QuestionScore, result: ResultRecord): boolean {
  if (result.reviewedAt) {
    return true;
  }
  return Boolean(row.edited) || Boolean(String(row.teacherNote ?? '').trim());
}

function rawAttentionInfo(
  rawRow: WenyanQuestionResult | null,
  scoreRow: QuestionScore,
  isManual: boolean,
): { needsAttention: boolean; reason: string } {
  if (isManual) {
    return { needsAttention: true, reason: '仅人工批改' };
  }
  const flagged = Boolean(
    rawRow?.needsAttention ||
      rawRow?.gradeMissing ||
      rawRow?.uncertain ||
      rawRow?.zeroReason === 'manual' ||
      (scoreRow.issues && scoreRow.issues.length > 0),
  );
  if (!flagged) {
    return { needsAttention: false, reason: '' };
  }
  const firstNote =
    (Array.isArray(rawRow?.infoNotes) && rawRow!.infoNotes.find((s) => String(s ?? '').trim())) ||
    (Array.isArray(rawRow?.scoreIssues) && rawRow!.scoreIssues.find((s) => String(s ?? '').trim())) ||
    (scoreRow.issues && scoreRow.issues[0]) ||
    '需人工复核';
  return {
    needsAttention: true,
    reason: String(firstNote).replace(/请留意核对/g, '请复核核对').trim(),
  };
}

function resolveStudentName(paper: PaperRecord, result: ResultRecord): string {
  const fromFinal = String(result.finalResult?.studentInfo?.name ?? '').trim();
  if (fromFinal) return fromFinal;
  const fromModel = String(result.modelResult?.studentInfo?.name ?? '').trim();
  if (fromModel) return fromModel;
  return String(paper.paperCode || paper.id || '未知学生').trim();
}

export function buildPipelineQuestions(input: {
  configQuestions?: WenyanQuestion[];
  results: ResultRecord[];
  rawResults: WenyanRawResult[];
}): PipelineQuestionSummary[] {
  const rawByPaper = new Map(input.rawResults.map((r) => [r.paperId, r]));
  const configByNorm = new Map<string, WenyanQuestion>();
  const order: string[] = [];
  const metaMap = new Map<
    string,
    {
      qid: string;
      title: string;
      maxScore: number;
      isManual: boolean;
      standard: string;
      rubricText: string;
    }
  >();

  for (const q of input.configQuestions ?? []) {
    const qid = String(q.id ?? '').trim();
    const norm = normalizePipelineQid(qid);
    if (!norm) continue;
    configByNorm.set(norm, q);
    if (!metaMap.has(norm)) {
      order.push(norm);
      metaMap.set(norm, {
        qid,
        title: q.label ? `第 ${qid} 题 · ${q.label}` : `第 ${qid} 题`,
        maxScore: Number(q.points) || 0,
        isManual: q.type === 'manual' || q.passModeOverride === 'manual',
        standard: String(q.standard ?? ''),
        rubricText: String(q.rubric?.text ?? ''),
      });
    }
  }

  for (const res of input.results) {
    const scores = (res.finalResult ?? res.modelResult)?.questionScores ?? [];
    for (const row of scores) {
      if (isOmrTitle(row.questionTitle)) continue;
      const norm = normalizePipelineQid(row.questionId);
      if (!norm) continue;
      if (!metaMap.has(norm)) {
        order.push(norm);
        metaMap.set(norm, {
          qid: row.questionId,
          title: row.questionTitle || `第 ${row.questionId} 题`,
          maxScore: Number(row.maxScore) || 0,
          isManual: false,
          standard: '',
          rubricText: '',
        });
      }
    }
  }

  return order.map((norm) => {
    const meta = metaMap.get(norm)!;
    let totalCount = 0;
    let reviewedCount = 0;
    let attentionCount = 0;
    let anchorCount = 0;

    for (const res of input.results) {
      const scores = (res.finalResult ?? res.modelResult)?.questionScores ?? [];
      const row = scores.find(
        (s) => !isOmrTitle(s.questionTitle) && normalizePipelineQid(s.questionId) === norm,
      );
      if (!row) continue;
      totalCount += 1;
      const reviewed = isRowReviewed(row, res);
      if (reviewed) reviewedCount += 1;
      if (row.isAnchor) anchorCount += 1;
      const rawRow =
        (rawByPaper.get(res.paperId)?.result?.results ?? []).find(
          (r) => normalizePipelineQid(r.qid) === norm,
        ) ?? null;
      const attn = rawAttentionInfo(rawRow, row, meta.isManual);
      if (attn.needsAttention && !reviewed) {
        attentionCount += 1;
      }
    }

    return {
      qid: meta.qid,
      normQid: norm,
      title: meta.title,
      maxScore: meta.maxScore,
      isManual: meta.isManual,
      standard: meta.standard,
      rubricText: meta.rubricText,
      totalCount,
      reviewedCount,
      attentionCount,
      anchorCount,
    };
  });
}

export function buildPipelineEntries(input: {
  qid: string;
  papers: PaperRecord[];
  results: ResultRecord[];
  rawResults: WenyanRawResult[];
  isManual?: boolean;
  filter: PipelineFilter;
  sort: PipelineSort;
}): PipelineEntry[] {
  const normTarget = normalizePipelineQid(input.qid);
  if (!normTarget) return [];

  const resultByPaper = new Map(input.results.map((r) => [r.paperId, r]));
  const rawByPaper = new Map(input.rawResults.map((r) => [r.paperId, r]));
  const entries: PipelineEntry[] = [];

  for (const paper of input.papers) {
    const res = resultByPaper.get(paper.id);
    if (!res) continue;
    const scores = (res.finalResult ?? res.modelResult)?.questionScores ?? [];
    const scoreRow = scores.find(
      (s) => !isOmrTitle(s.questionTitle) && normalizePipelineQid(s.questionId) === normTarget,
    );
    if (!scoreRow) continue;

    const rawRow =
      (rawByPaper.get(paper.id)?.result?.results ?? []).find(
        (r) => normalizePipelineQid(r.qid) === normTarget,
      ) ?? null;
    const reviewed = isRowReviewed(scoreRow, res);
    const attn = rawAttentionInfo(rawRow, scoreRow, Boolean(input.isManual));

    entries.push({
      paperId: paper.id,
      paper,
      paperLabel: String(paper.paperCode || paper.id),
      studentName: resolveStudentName(paper, res),
      scoreRow,
      rawRow,
      score: Number(scoreRow.score) || 0,
      maxScore: Number(scoreRow.maxScore) || 0,
      reviewed,
      needsAttention: attn.needsAttention && !reviewed,
      isAnchor: Boolean(scoreRow.isAnchor),
      attentionReason: attn.reason,
    });
  }

  const filtered = entries.filter((entry) => {
    switch (input.filter) {
      case 'attention':
        return entry.needsAttention;
      case 'unreviewed':
        return !entry.reviewed;
      case 'not-full':
        return entry.score < entry.maxScore - 1e-6;
      case 'zero':
        return entry.score <= 1e-6;
      case 'all':
      default:
        return true;
    }
  });

  if (input.sort === 'score-asc') {
    filtered.sort((a, b) => a.score - b.score || a.paperLabel.localeCompare(b.paperLabel, 'zh-CN'));
  } else if (input.sort === 'score-desc') {
    filtered.sort((a, b) => b.score - a.score || a.paperLabel.localeCompare(b.paperLabel, 'zh-CN'));
  }

  return filtered;
}

export function buildQuickScoreButtons(maxScore: number): number[] {
  const max = Number(maxScore);
  if (!Number.isFinite(max) || max <= 0) {
    return [0];
  }
  const out: number[] = [];
  if (max <= 10) {
    for (let v = 0; v <= Math.floor(max); v += 1) {
      out.push(v);
    }
  } else if (max <= 24) {
    for (let v = 0; v <= Math.floor(max); v += 2) {
      out.push(v);
    }
  } else {
    const step = Math.max(5, Math.ceil(max / 10));
    for (let v = 0; v < max; v += step) {
      out.push(v);
    }
  }
  const roundedMax = Math.round(max * 100) / 100;
  if (!out.includes(roundedMax)) {
    out.push(roundedMax);
  }
  return out;
}
