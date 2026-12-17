import { describe, expect, it } from 'vitest';
import type { WenyanQuestion, WenyanRegion, WenyanSheetResult } from '@preload/contracts';
import {
  LOCAL_OCR_PROFILE_SENTINEL,
  effectiveQuestionPassMode,
  isManualQuestion,
  planSheetOcrReuse,
} from '../../src/main/wenyan/ocrCache';

const normalizeQid = (raw: string) => String(raw || '').trim().replace(/[（(]/g, '(').replace(/[）)]/g, ')');

function makeRegion(qid: string, x = 0.1, y = 0.1): WenyanRegion {
  return {
    id: `r-${qid}`,
    projectId: 'p1',
    paperId: 'paper-1',
    pageIndex: 0,
    kind: 'question',
    qid,
    x,
    y,
    width: 0.4,
    height: 0.2,
    sortOrder: 0,
    createdAt: '2026-12-17T00:00:00Z',
    updatedAt: '2026-12-17T00:00:00Z',
  };
}

describe('v0.4.0 OCR fingerprint reuse & per-question mode', () => {
  const q1: WenyanQuestion = { id: '21(1)', type: 'ai', points: 6, rubric: { text: '要点1' } };
  const q2: WenyanQuestion = { id: '21(2)', type: 'ai', points: 8, rubric: { text: '要点2' } };
  const qManual: WenyanQuestion = {
    id: '22',
    type: 'manual',
    passModeOverride: 'manual',
    points: 10,
    rubric: { text: '' },
  };

  it('detects manual questions and effective pass modes', () => {
    expect(isManualQuestion(qManual)).toBe(true);
    expect(effectiveQuestionPassMode(qManual, 'single')).toBe('manual');
    expect(effectiveQuestionPassMode(q1, 'two-pass')).toBe('two-pass');
    expect(effectiveQuestionPassMode({ ...q1, passModeOverride: 'single' }, 'two-pass')).toBe('single');
    expect(effectiveQuestionPassMode({ ...q1, passModeOverride: 'two-pass' }, 'single')).toBe('two-pass');
  });

  it('reuses two-pass OCR when fingerprint matches and invalidates when vision model or region changes', () => {
    const regions = [makeRegion('21(1)'), makeRegion('21(2)'), makeRegion('22')];
    const firstPlan = planSheetOcrReuse({
      previousRaw: null,
      questions: [q1, q2, qManual],
      regions,
      globalPassMode: 'two-pass',
      globalEngine: 'cloud',
      globalVisionKey: 'profile:flash-1',
      ignoreRedInk: false,
      normalizeQid,
    });
    expect(firstPlan.allTwoPassReused).toBe(false);
    expect(Object.keys(firstPlan.fingerprints)).toEqual(['21(1)', '21(2)']);

    const previousRaw: WenyanSheetResult = {
      sheetId: 'paper-1',
      name: 'p1',
      status: 'done',
      items: [
        { qid: '21(1)', answer: '学生答1', confidence: 0.95 },
        { qid: '21(2)', answer: '学生答2', confidence: 0.91 },
      ],
      ocrFingerprints: firstPlan.fingerprints,
    };

    // 1) Same OCR config -> 100% cache hit
    const hitPlan = planSheetOcrReuse({
      previousRaw,
      questions: [q1, q2, qManual],
      regions,
      globalPassMode: 'two-pass',
      globalEngine: 'cloud',
      globalVisionKey: 'profile:flash-1',
      ignoreRedInk: false,
      normalizeQid,
    });
    expect(hitPlan.allTwoPassReused).toBe(true);
    expect(hitPlan.cachedItems).toHaveLength(2);

    // 2) forceOcr=true -> bypasses cache
    const forcedPlan = planSheetOcrReuse({
      previousRaw,
      questions: [q1, q2, qManual],
      regions,
      globalPassMode: 'two-pass',
      globalEngine: 'cloud',
      globalVisionKey: 'profile:flash-1',
      ignoreRedInk: false,
      forceOcr: true,
      normalizeQid,
    });
    expect(forcedPlan.allTwoPassReused).toBe(false);
    expect(forcedPlan.cachedItems).toHaveLength(0);

    // 3) Only Q2 switches to local PaddleOCR -> Q1 still hits cache, Q2 invalidates
    const partialPlan = planSheetOcrReuse({
      previousRaw,
      questions: [q1, { ...q2, ocrProfileId: LOCAL_OCR_PROFILE_SENTINEL }, qManual],
      regions,
      globalPassMode: 'two-pass',
      globalEngine: 'cloud',
      globalVisionKey: 'profile:flash-1',
      ignoreRedInk: false,
      normalizeQid,
    });
    expect(partialPlan.allTwoPassReused).toBe(false);
    expect(partialPlan.cachedItems.map((i) => i.qid)).toEqual(['21(1)']);
  });
});
