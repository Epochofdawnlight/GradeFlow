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
  it('renders 23 students into landscape A4 class feedback tables (ID-only by default, optional name)', () => {
    const items = Array.from({ length: 23 }, (_, i) => makeStudent(i + 1));
    const { cards, classAvgTotal, fullTotal } = buildStudentDiagnosticCards({
      papers: items.map((x) => x.paper),
      results: items.map((x) => x.result),
    });
    expect(cards).toHaveLength(23);
    expect(fullTotal).toBe(8);

    // 默认仅显示学号（保护隐私），12 人/页 -> 23 人排 2 页横向 A4
    const htmlNoName = buildDiagnosticCardsHtml({
      projectName: '高一历史周练',
      cards,
      classAvgTotal,
      fullTotal,
    });
    const pageMatches = htmlNoName.match(/class="sheet-page"/g) ?? [];
    expect(pageMatches).toHaveLength(2);
    expect(htmlNoName).toContain('size: A4 landscape');
    expect(htmlNoName).not.toContain('<th class="th-name">姓名</th>');
    expect(htmlNoName).toContain('20261');
    expect(htmlNoName).toContain('202623');

    // 勾选含姓名后显示姓名列
    const htmlWithName = buildDiagnosticCardsHtml({
      projectName: '高一历史周练',
      cards,
      classAvgTotal,
      fullTotal,
      includeStudentName: true,
    });
    expect(htmlWithName).toContain('<th class="th-name">姓名</th>');
    expect(htmlWithName).toContain('学生1');
    expect(htmlWithName).toContain('学生23');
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
