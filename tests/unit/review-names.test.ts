import { describe, expect, it } from 'vitest';
import {
  buildOmrReviewItems,
  buildSubjectiveReviewItems,
} from '@/utils/review';

/**
 * 第十三轮：复核清单必须使用名册/最终结果里的权威姓名，不能拿主观题 OCR
 * 抄录的姓名覆盖。用户截图里的 唐欢/李爱/蒋导原/巫端瑞/周超 都是原始 OCR 名，
 * 对应名册与 finalResult 是 唐欣/朱孝宸/蒋昇原/巫大瑞/周芷圭。
 */
describe('复核清单姓名：名册/最终结果优先于 OCR', () => {
  const papers = [{ id: 'p-018', paperCode: '批次-018' }] as any[];

  function rawWith(rawName: string, qid = '21（1）') {
    return [
      {
        paperId: 'p-018',
        result: {
          studentName: rawName,
          results: [
            {
              qid,
              needsAttention: true,
              reason: '请复核核对',
              infoNotes: ['请复核核对'],
            },
          ],
        },
      },
    ] as any[];
  }

  function resultWith(finalName: string, modelName?: string) {
    return [
      {
        paperId: 'p-018',
        finalResult: {
          studentInfo: { name: finalName, studentId: '0126', className: '一班' },
          questionScores: [],
        },
        ...(modelName
          ? {
              modelResult: {
                studentInfo: { name: modelName, studentId: '0126', className: '一班' },
              },
            }
          : {}),
      },
    ] as any[];
  }

  it('raw OCR 名与名册/最终结果不同时，只显示名册名，不再带 OCR 名提示', () => {
    const items = buildSubjectiveReviewItems(
      papers,
      rawWith('唐欢'),
      resultWith('唐欣', '唐欣'),
    );
    expect(items).toHaveLength(1);
    expect(items[0].studentName).toBe('唐欣');
    expect(items[0].studentName).not.toBe('唐欢');
    expect('ocrStudentName' in items[0]).toBe(false);
  });

  it('批次-022：OCR 李爱 → 名册 朱孝宸，不泄露 raw OCR 名', () => {
    const items = buildSubjectiveReviewItems(
      papers,
      rawWith('李爱'),
      resultWith('朱孝宸', '朱孝宸'),
    );
    expect(items[0].studentName).toBe('朱孝宸');
    expect('ocrStudentName' in items[0]).toBe(false);
  });

  it('finalResult 缺失时优先 modelResult；无 final/model 时回退答卷编号，不再回退 raw OCR 名', () => {
    const modelOnly = buildSubjectiveReviewItems(papers, rawWith('蒋导原'), [
      {
        paperId: 'p-018',
        modelResult: {
          studentInfo: { name: '蒋昇原', studentId: '0110', className: '一班' },
        },
      },
    ] as any[]);
    expect(modelOnly[0].studentName).toBe('蒋昇原');
    expect('ocrStudentName' in modelOnly[0]).toBe(false);

    const rawOnly = buildSubjectiveReviewItems(papers, rawWith('周超'), [] as any[]);
    // 第十四轮：raw OCR 名不再参与复核显示；未关联名册/无模型姓名时显示答卷编号。
    expect(rawOnly[0].studentName).toBe('批次-018');
    expect(rawOnly[0].studentName).not.toBe('周超');
    expect('ocrStudentName' in rawOnly[0]).toBe(false);
  });

  it('OCR 名与名册名一致时也不产生 OCR 提示字段', () => {
    const items = buildSubjectiveReviewItems(
      papers,
      rawWith('张芷瑜'),
      resultWith('张芷瑜'),
    );
    expect(items[0].studentName).toBe('张芷瑜');
    expect('ocrStudentName' in items[0]).toBe(false);
  });

  it('整卷 reviewedAt（点击保存复核）→ 未改分的题也从主观/机读复核清单消项', () => {
    const reviewedAt = '2026-12-17T10:00:00.000Z';
    const reviewedResult = [
      {
        paperId: 'p-018',
        reviewedAt,
        finalResult: {
          studentInfo: { name: '朱孝宸', studentId: '0126', className: '一班' },
          questionScores: [{ questionId: '21（1）', score: 4, edited: false }],
        },
      },
    ] as any[];
    expect(buildSubjectiveReviewItems(papers, rawWith('李爱'), reviewedResult)).toEqual([]);
    expect(buildSubjectiveReviewItems(papers, rawWith('李爱'), resultWith('朱孝宸'))).toHaveLength(1);

    const omrRaw = [
      {
        paperId: 'p-018',
        result: {
          studentName: '李爱',
          results: [{ qid: '1', needsAttention: true, reason: '请复核核对' }],
        },
      },
    ] as any[];
    expect(buildOmrReviewItems(papers, omrRaw, reviewedResult)).toEqual([]);
    expect(buildOmrReviewItems(papers, omrRaw, resultWith('朱孝宸'))).toHaveLength(1);
  });

  it('机读复核清单同样不使用 raw OCR 名（并支持旧调用不传 results）', () => {
    const omrRaw = [
      {
        paperId: 'p-018',
        result: {
          studentName: '李爱',
          results: [
            {
              qid: '1',
              needsAttention: true,
              reason: '请复核核对',
            },
          ],
        },
      },
    ] as any[];
    const withResults = buildOmrReviewItems(
      papers,
      omrRaw,
      resultWith('朱孝宸'),
    );
    expect(withResults).toHaveLength(1);
    expect(withResults[0].studentName).toBe('朱孝宸');
    expect('ocrStudentName' in withResults[0]).toBe(false);

    const legacy = buildOmrReviewItems(papers, omrRaw);
    expect(legacy).toHaveLength(1);
    // 第十四轮：raw OCR 名不再回退；无 final/model 姓名时显示答卷编号。
    expect(legacy[0].studentName).toBe('批次-018');
    expect('ocrStudentName' in legacy[0]).toBe(false);
  });

  it('老师已改判或写了教师备注的主观题仍从清单移除', () => {
    const raw = rawWith('唐欢');
    const result = resultWith('唐欣');
    result[0].finalResult.questionScores = [
      {
        questionId: '21（1）',
        edited: true,
        teacherNote: '已人工复核',
        questionTitle: '第 21（1）题',
      },
    ] as any;
    const items = buildSubjectiveReviewItems(papers, raw, result);
    expect(items).toHaveLength(0);
  });
});
