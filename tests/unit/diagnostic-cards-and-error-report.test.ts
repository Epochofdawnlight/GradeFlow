import { describe, expect, it } from 'vitest';
import type { PaperRecord, ResultRecord, WenyanExamConfig } from '@preload/contracts';
import {
  buildDiagnosticCardsHtml,
  buildStudentDiagnosticCards,
} from '../../src/main/wenyan/diagnosticCards';
import { buildErrorClusterContext } from '../../src/main/wenyan/errorReport';

function makeStudent(idx: number): { paper: PaperRecord; result: ResultRecord } {
  const id = `p-${idx}`;
  const paper: PaperRecord = {
    id,
    projectId: 'proj-1',
    paperCode: `0${idx}`,
    pageCount: 1,
    originalPages: [],
    scanStatus: 'completed',
    gradingStatus: 'completed',
  };
  const score21 = idx % 3 === 0 ? 6 : 2;
  const result: ResultRecord = {
    id: `r-${idx}`,
    projectId: 'proj-1',
    paperId: id,
    filePath: `${id}.json`,
    status: 'completed',
    referenceAnswerVersion: 1,
    nameMatchStatus: 'verified',
    reviewedAt: null,
    modelResult: {
      studentInfo: { className: '高一2班', name: `学生${idx}`, studentId: `2026${idx}` },
      totalScore: score21 + 2,
      overallComment: '',
      overallAdvice: {
        summary: '',
        strengths: [],
        priorityKnowledgePoints: [],
        attentionPoints: [],
        encouragement: '',
      },
      questionScores: [
        {
          questionId: '1',
          questionTitle: '机读第 1 题',
          maxScore: 2,
          score: idx % 2 === 0 ? 2 : 0,
          reasoning: '',
          issues: [],
          scoreBreakdown: [],
        },
        {
          questionId: '21(1)',
          questionTitle: '第 21(1) 题',
          maxScore: 6,
          score: score21,
          reasoning: score21 < 6 ? '缺少材料概括' : '要点完整',
          issues: [],
          scoreBreakdown: [
            {
              criterionId: 'c1',
              criterion: '指出制度变革原因',
              maxScore: 3,
              score: score21 >= 3 ? 3 : 0,
              verdict: score21 >= 3 ? 'earned' : 'missed',
              evidence: '',
            },
          ],
          studentAnswer: `学生${idx}的历史作答内容`,
        },
      ],
    },
    finalResult: null,
    updatedAt: '2026-12-18T00:00:00Z',
  };
  result.finalResult = { ...result.modelResult!, manualTotalScore: null };
  return { paper, result };
}

describe('v0.5.0 10-per-A4 diagnostic cards & error cluster report', () => {
  it('lays out 23 students into exactly 3 A4 pages (10 cards per page)', () => {
    const items = Array.from({ length: 23 }, (_, i) => makeStudent(i + 1));
    const { cards, classAvgTotal, fullTotal } = buildStudentDiagnosticCards({
      papers: items.map((x) => x.paper),
      results: items.map((x) => x.result),
    });
    expect(cards).toHaveLength(23);
    expect(fullTotal).toBe(8);

    const html = buildDiagnosticCardsHtml({
      projectName: '高一历史周练',
      cards,
      classAvgTotal,
      fullTotal,
    });
    const pageMatches = html.match(/class="a4-page/g) ?? [];
    expect(pageMatches).toHaveLength(3);
    expect(html).toContain('grid-template-columns: repeat(2, 1fr)');
    expect(html).toContain('grid-template-rows: repeat(5, 1fr)');
    expect(html).toContain('学生1');
    expect(html).toContain('学生23');
  });

  it('aggregates error clusters and anonymized low/high samples for lecture report', () => {
    const items = Array.from({ length: 6 }, (_, i) => makeStudent(i + 1));
    const config: WenyanExamConfig = {
      projectId: 'proj-1',
      subject: '历史',
      stage: '高一',
      notes: '',
      referenceText: '',
      materials: {},
      questions: [{ id: '21(1)', type: 'ai', points: 6, standard: '答出背景与影响', rubric: { text: '' } }],
      confidenceThreshold: 0.75,
      rounding: 0.5,
      ignoreRedInk: false,
      recognitionEngine: 'cloud',
      passMode: 'two-pass',
      updatedAt: null,
    };
    const ctx = buildErrorClusterContext({
      projectName: '高一历史周练',
      config,
      papers: items.map((x) => x.paper),
      results: items.map((x) => x.result),
      rawResults: [],
    });
    expect(ctx.studentCount).toBe(6);
    expect(ctx.subjectiveQuestionCount).toBe(1);
    expect(ctx.objectiveQuestionCount).toBe(1);
    expect(ctx.promptText).toContain('指出制度变革原因');
    expect(ctx.promptText).toContain('典型失分作答（已匿名）');
    expect(ctx.promptText).toContain('高分范例作答（已匿名）');
  });
});
