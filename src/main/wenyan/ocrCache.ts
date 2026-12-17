import { createHash } from 'node:crypto';
import type {
  WenyanQuestion,
  WenyanRegion,
  WenyanSheetResult,
} from '@preload/contracts';

export const LOCAL_OCR_PROFILE_SENTINEL = '__local__';

export type EffectiveQuestionPassMode = 'manual' | 'two-pass' | 'single';

export function isManualQuestion(question: WenyanQuestion | null | undefined): boolean {
  if (!question) {
    return false;
  }
  return (
    String(question.type || '').trim() === 'manual' ||
    String(question.passModeOverride || '').trim() === 'manual'
  );
}

export function effectiveQuestionPassMode(
  question: WenyanQuestion | null | undefined,
  globalPassMode: string | undefined,
): EffectiveQuestionPassMode {
  if (isManualQuestion(question)) {
    return 'manual';
  }
  const override = String(question?.passModeOverride || '').trim();
  if (override === 'single') {
    return 'single';
  }
  if (override === 'two-pass') {
    return 'two-pass';
  }
  return globalPassMode === 'single' ? 'single' : 'two-pass';
}

export function effectiveQuestionOcrTarget(
  question: WenyanQuestion | null | undefined,
  globalEngine: string | undefined,
  globalVisionKey: string,
): { engine: 'local' | 'cloud'; visionKey: string; profileId: string } {
  const override = String(question?.ocrProfileId || '').trim();
  if (override === LOCAL_OCR_PROFILE_SENTINEL) {
    return { engine: 'local', visionKey: 'local:paddleocr-vl-1.8', profileId: '' };
  }
  if (override) {
    return { engine: 'cloud', visionKey: `profile:${override}`, profileId: override };
  }
  if (globalEngine === 'local') {
    return { engine: 'local', visionKey: 'local:paddleocr-vl-1.8', profileId: '' };
  }
  return { engine: 'cloud', visionKey: globalVisionKey || 'cloud:default', profileId: '' };
}

function round4(n: number): number {
  return Math.round((Number(n) || 0) * 10000) / 10000;
}

export function computeQuestionOcrFingerprint(input: {
  engine: 'local' | 'cloud';
  visionKey: string;
  ignoreRedInk: boolean;
  visual: string;
  regions: Array<Pick<WenyanRegion, 'pageIndex' | 'x' | 'y' | 'width' | 'height'>>;
}): string {
  const sortedRegions = [...input.regions]
    .map((r) => ({
      p: Number(r.pageIndex) || 0,
      x: round4(r.x),
      y: round4(r.y),
      w: round4(r.width),
      h: round4(r.height),
    }))
    .sort((a, b) => a.p - b.p || a.y - b.y || a.x - b.x || a.w - b.w || a.h - b.h);

  const payload = JSON.stringify({
    v: 1,
    e: input.engine,
    m: input.visionKey,
    r: Boolean(input.ignoreRedInk),
    vis: String(input.visual || ''),
    reg: sortedRegions,
  });
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

export interface SheetOcrReusePlan {
  /** 本次应写入结果库的按题 OCR 指纹表（键为归一化题号）。 */
  fingerprints: Record<string, string>;
  /** 命中缓存、可直接复用抄录原文的题目（供 pipeline.js 跳过 OCR）。 */
  cachedItems: Array<{
    qid: string;
    answer: string;
    confidence: number;
    note?: string;
    pages?: number[];
  }>;
  /** 命中缓存的归一化题号集合。 */
  reusedQids: Set<string>;
  /** 本卷所有需要 OCR 的两步题是否全部命中缓存，且没有单次调用题需要裁图。 */
  allTwoPassReused: boolean;
}

export function planSheetOcrReuse(input: {
  previousRaw: WenyanSheetResult | null;
  questions: WenyanQuestion[];
  regions: WenyanRegion[];
  globalPassMode: string;
  globalEngine: string;
  globalVisionKey: string;
  ignoreRedInk: boolean;
  forceOcr?: boolean;
  normalizeQid: (raw: string) => string;
}): SheetOcrReusePlan {
  const fingerprints: Record<string, string> = {};
  const cachedItems: SheetOcrReusePlan['cachedItems'] = [];
  const reusedQids = new Set<string>();

  const prevFingerprints =
    input.previousRaw?.ocrFingerprints &&
    typeof input.previousRaw.ocrFingerprints === 'object'
      ? input.previousRaw.ocrFingerprints
      : {};
  const prevItems = Array.isArray(input.previousRaw?.items)
    ? (input.previousRaw!.items as Array<Record<string, unknown>>)
    : [];
  const prevItemByNormQid = new Map<string, Record<string, unknown>>();
  for (const item of prevItems) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const norm = input.normalizeQid(String(item.qid ?? ''));
    if (norm) {
      prevItemByNormQid.set(norm, item);
    }
  }

  let twoPassWithRegionsCount = 0;
  let hasSingleWithRegions = false;

  for (const q of input.questions) {
    const mode = effectiveQuestionPassMode(q, input.globalPassMode);
    if (mode === 'manual') {
      continue;
    }
    const normQid = input.normalizeQid(String(q.id ?? ''));
    if (!normQid) {
      continue;
    }
    const qRegions = input.regions.filter(
      (r) => r.kind === 'question' && input.normalizeQid(r.qid) === normQid,
    );
    if (!qRegions.length) {
      continue;
    }
    if (mode === 'single') {
      hasSingleWithRegions = true;
      continue;
    }

    twoPassWithRegionsCount += 1;
    const visual =
      q.visual === true
        ? 'figure'
        : typeof q.visual === 'string'
          ? q.visual.trim()
          : '';
    const ocrTarget = effectiveQuestionOcrTarget(
      q,
      input.globalEngine,
      input.globalVisionKey,
    );
    const fp = computeQuestionOcrFingerprint({
      engine: ocrTarget.engine,
      visionKey: ocrTarget.visionKey,
      ignoreRedInk: input.ignoreRedInk,
      visual,
      regions: qRegions,
    });
    fingerprints[normQid] = fp;

    if (input.forceOcr || visual) {
      continue;
    }
    const prevFp = prevFingerprints[normQid];
    const prevItem = prevItemByNormQid.get(normQid);
    if (
      prevFp &&
      prevFp === fp &&
      prevItem &&
      !prevItem.failed &&
      !prevItem.missing &&
      typeof prevItem.answer === 'string'
    ) {
      reusedQids.add(normQid);
      cachedItems.push({
        qid: String(q.id),
        answer: prevItem.answer,
        confidence:
          typeof prevItem.confidence === 'number' &&
          Number.isFinite(prevItem.confidence)
            ? prevItem.confidence
            : 1,
        note: typeof prevItem.note === 'string' ? prevItem.note : undefined,
        pages: Array.isArray(prevItem.pages)
          ? prevItem.pages.filter((p): p is number => typeof p === 'number')
          : undefined,
      });
    }
  }

  const allTwoPassReused =
    !input.forceOcr &&
    !hasSingleWithRegions &&
    twoPassWithRegionsCount > 0 &&
    reusedQids.size === twoPassWithRegionsCount;

  return {
    fingerprints,
    cachedItems,
    reusedQids,
    allTwoPassReused,
  };
}
