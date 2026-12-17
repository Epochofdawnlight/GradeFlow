import { describe, expect, it } from 'vitest';
import type { PaperRecord, ResultRecord, WenyanQuestion, WenyanRawResult } from '@preload/contracts';
import {
  buildPipelineEntries,
  buildPipelineQuestions,
  buildQuickScoreButtons,
} from '../../src/renderer/src/utils/questionPipeline';

function makePaper(id: string, code: string): PaperRecord {
  return {
    id,
    projectId: 'p1',
    paperCode: code,
    pageCount: 1,
    originalPages: [],
    scanStatus: 'completed',
    gradingStatus: 'completed',
  };
}

function makeResult(paperId: string, name: string, q21Score: number, q22Score: number, q22Edited = false): ResultRecord {
  return {
    id: `res-${paperId}`,
    projectId: 'p1',
    paperId,
    filePath: `${paperId}.json`,
    status: 'completed',
    referenceAnswerVersion: 1,
    nameMatchStatus: 'verified',
    reviewedAt: null,
    modelResult: {
      studentInfo: { className: '高一2班', name, studentId: paperId },
      totalScore: q21Score + q22Score,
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
          questionId: '21(1)',
          questionTitle: '第 21(1) 题',
          maxScore: 6,
          score: q21Score,
          reasoning: '',
          issues: [],
          scoreBreakdown: [],
        },
        {
          questionId: '22',
          questionTitle: '第 22 题',
          maxScore: 12,
          score: q22Score,
          reasoning: '',
          issues: [],
          scoreBreakdown: [],
          edited: q22Edited,
        },
      ],
    },
    finalResult: {
      studentInfo: { className: '高一2班', name, studentId: paperId },
      totalScore: q21Score + q22Score,
      manualTotalScore: q21Score + q22Score,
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
          questionId: '21(1)',
          questionTitle: '第 21(1) 题',
          maxScore: 6,
          score: q21Score,
          reasoning: '',
          issues: [],
          scoreBreakdown: [],
        },
        {
          questionId: '22',
          questionTitle: '第 22 题',
          maxScore: 12,
          score: q22Score,
          reasoning: '',
          issues: [],
          scoreBreakdown: [],
          edited: q22Edited,
        },
      ],
    },
    updatedAt: '2026-12-18T00:00:00Z',
  };
}

describe('v0.5.0 questionPipeline utils', () => {
  const configQuestions: WenyanQuestion[] = [
    { id: '21(1)', type: 'ai', points: 6, rubric: { text: '要点1' } },
    { id: '22', type: 'manual', passModeOverride: 'manual', points: 12, rubric: { text: '人工给分细则' } },
  ];
  const papers = [makePaper('p1', '01'), makePaper('p2', '02'), makePaper('p3', '03')];
  const results = [
    makeResult('p1', '张三', 6, 0, false),
    makeResult('p2', '李四', 4, 10, true),
    makeResult('p3', '王五', 2, 0, false),
  ];
  const rawResults: WenyanRawResult[] = [];

  it('builds per-question review counts without leaking edited state across questions', () => {
    const questions = buildPipelineQuestions({ configQuestions, results, rawResults });
    expect(questions).toHaveLength(2);
    expect(questions[0].qid).toBe('21(1)');
    expect(questions[0].reviewedCount).toBe(0);
    expect(questions[1].qid).toBe('22');
    expect(questions[1].isManual).toBe(true);
    expect(questions[1].reviewedCount).toBe(1);
    expect(questions[1].attentionCount).toBe(2);
  });

  it('filters and sorts horizontal entries properly', () => {
    const attentionOnly = buildPipelineEntries({
      qid: '22',
      papers,
      results,
      rawResults,
      isManual: true,
      filter: 'attention',
      sort: 'paper',
    });
    expect(attentionOnly.map((e) => e.studentName)).toEqual(['张三', '王五']);

    const byScoreDesc = buildPipelineEntries({
      qid: '21(1)',
      papers,
      results,
      rawResults,
      filter: 'all',
      sort: 'score-desc',
    });
    expect(byScoreDesc.map((e) => e.score)).toEqual([6, 4, 2]);
  });

  it('generates sensible quick score buttons', () => {
    expect(buildQuickScoreButtons(6)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(buildQuickScoreButtons(12)).toEqual([0, 2, 4, 6, 8, 10, 12]);
    expect(buildQuickScoreButtons(6.5)).toEqual([0, 1, 2, 3, 4, 5, 6, 6.5]);
  });
});
