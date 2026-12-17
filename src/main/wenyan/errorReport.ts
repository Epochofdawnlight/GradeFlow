import type {
  PaperRecord,
  ResultRecord,
  WenyanExamConfig,
  WenyanRawResult,
} from '@preload/contracts';
import type { LlmClient } from '@main/llm/llmClient';
import type { ModelRegistry } from '@main/llm/registry';

export interface ErrorClusterReportResult {
  markdown: string;
  generatedAt: string;
  studentCount: number;
  subjectiveQuestionCount: number;
  objectiveQuestionCount: number;
}

function isOmrTitle(title: string | undefined): boolean {
  return String(title ?? '').trim().startsWith('机读第 ');
}

function cleanSnippet(text: unknown, maxLen: number): string {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

export function buildErrorClusterContext(input: {
  projectName: string;
  config: WenyanExamConfig;
  papers: PaperRecord[];
  results: ResultRecord[];
  rawResults: WenyanRawResult[];
}): {
  promptText: string;
  studentCount: number;
  subjectiveQuestionCount: number;
  objectiveQuestionCount: number;
} {
  const completed = input.results.filter((r) => Boolean(r.finalResult ?? r.modelResult));
  const rawByPaper = new Map(input.rawResults.map((r) => [r.paperId, r]));

  interface QAgg {
    qid: string;
    title: string;
    isOmr: boolean;
    maxScore: number;
    scores: number[];
    missedPoints: Map<string, number>;
    lowSamples: Array<{ score: number; answer: string; reason: string }>;
    highSamples: Array<{ score: number; answer: string }>;
  }

  const aggMap = new Map<string, QAgg>();
  const order: string[] = [];

  for (const res of completed) {
    const scores = (res.finalResult ?? res.modelResult)?.questionScores ?? [];
    const rawItems = rawByPaper.get(res.paperId)?.result?.results ?? [];
    for (const row of scores) {
      const isOmr = isOmrTitle(row.questionTitle);
      const key = `${isOmr ? 'omr' : 'sub'}:${row.questionId}`;
      let agg = aggMap.get(key);
      if (!agg) {
        agg = {
          qid: row.questionId,
          title: row.questionTitle || `第 ${row.questionId} 题`,
          isOmr,
          maxScore: Number(row.maxScore) || 0,
          scores: [],
          missedPoints: new Map(),
          lowSamples: [],
          highSamples: [],
        };
        aggMap.set(key, agg);
        order.push(key);
      }
      const score = Number(row.score) || 0;
      const max = Number(row.maxScore) || agg.maxScore;
      agg.scores.push(score);

      if (!isOmr) {
        for (const bd of row.scoreBreakdown ?? []) {
          if (Number(bd.score) < Number(bd.maxScore)) {
            const name = cleanSnippet(bd.criterion || '得分点', 40);
            agg.missedPoints.set(name, (agg.missedPoints.get(name) ?? 0) + 1);
          }
        }
        const rawMatch = rawItems.find((r) => String(r.qid) === String(row.questionId));
        const answer = cleanSnippet(row.studentAnswer ?? rawMatch?.studentAnswer ?? '', 180);
        const reason = cleanSnippet(row.teacherNote || row.reasoning || '', 100);
        if (answer) {
          if (max > 0 && score >= max * 0.85 && agg.highSamples.length < 3) {
            agg.highSamples.push({ score, answer });
          } else if (max > 0 && score <= max * 0.6 && agg.lowSamples.length < 10) {
            agg.lowSamples.push({ score, answer, reason });
          }
        }
      }
    }
  }

  const omrList = order
    .map((k) => aggMap.get(k)!)
    .filter((a) => a.isOmr && a.scores.length > 0)
    .map((a) => {
      const avg = a.scores.reduce((s, v) => s + v, 0) / a.scores.length;
      const rate = a.maxScore > 0 ? avg / a.maxScore : 0;
      const wrongCount = a.scores.filter((s) => s < a.maxScore - 1e-6).length;
      return { ...a, avg, rate, wrongCount };
    })
    .sort((a, b) => a.rate - b.rate);

  const subList = order
    .map((k) => aggMap.get(k)!)
    .filter((a) => !a.isOmr && a.scores.length > 0);

  const lines: string[] = [
    `考试名称：${input.projectName}`,
    `学科/学段：${[input.config.stage, input.config.subject].filter(Boolean).join(' · ') || '未填'}`,
    `统计样本数：${completed.length} 份答卷`,
    '',
  ];

  if (omrList.length) {
    const worstOmr = omrList.slice(0, 6);
    lines.push('【客观题高频错题（按得分率从低到高前 6 题）】');
    for (const o of worstOmr) {
      lines.push(
        `- ${o.title}：得分率 ${(o.rate * 100).toFixed(1)}%（错 ${o.wrongCount}/${o.scores.length} 人）`,
      );
    }
    lines.push('');
  }

  lines.push('【主观题逐题统计与匿名抽样】');
  for (const s of subList) {
    const avg = s.scores.reduce((acc, v) => acc + v, 0) / s.scores.length;
    const rate = s.maxScore > 0 ? (avg / s.maxScore) * 100 : 0;
    const zeroCount = s.scores.filter((v) => v <= 1e-6).length;
    const fullCount = s.scores.filter((v) => v >= s.maxScore - 1e-6).length;
    const qCfg = (input.config.questions ?? []).find((q) => String(q.id) === String(s.qid));
    lines.push(
      `### ${s.title}（满分 ${s.maxScore} 分｜均分 ${avg.toFixed(1)}｜得分率 ${rate.toFixed(1)}%｜满分 ${fullCount} 人｜0 分 ${zeroCount} 人）`,
    );
    if (qCfg?.standard) {
      lines.push(`参考答案要点：${cleanSnippet(qCfg.standard, 200)}`);
    }
    if (s.missedPoints.size) {
      const topMissed = [...s.missedPoints.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([name, cnt]) => `${name}（失分 ${cnt} 人）`)
        .join('；');
      lines.push(`高频失分得分点：${topMissed}`);
    }
    if (s.lowSamples.length) {
      lines.push('典型失分作答（已匿名）：');
      s.lowSamples.slice(0, 8).forEach((sample, i) => {
        lines.push(
          `  ${i + 1}) [${sample.score}/${s.maxScore}分] ${sample.answer}${sample.reason ? `（评语：${sample.reason}）` : ''}`,
        );
      });
    }
    if (s.highSamples.length) {
      lines.push('高分范例作答（已匿名）：');
      s.highSamples.slice(0, 2).forEach((sample, i) => {
        lines.push(`  ${i + 1}) [${sample.score}/${s.maxScore}分] ${sample.answer}`);
      });
    }
    lines.push('');
  }

  return {
    promptText: lines.join('\n'),
    studentCount: completed.length,
    subjectiveQuestionCount: subList.length,
    objectiveQuestionCount: omrList.length,
  };
}

export async function generateErrorClusterReport(input: {
  llmClient: LlmClient;
  registry: ModelRegistry;
  projectName: string;
  config: WenyanExamConfig;
  papers: PaperRecord[];
  results: ResultRecord[];
  rawResults: WenyanRawResult[];
}): Promise<ErrorClusterReportResult> {
  const ctx = buildErrorClusterContext(input);
  if (ctx.studentCount === 0) {
    throw new Error('当前项目还没有已完成的批阅结果，无法生成错因聚类报告。');
  }

  const systemPrompt = [
    '你是一位经验丰富的中学教研员，负责把批阅后的真实学生作答数据整理成可直接用于课堂讲评的「错因聚类与讲评课报告」。',
    '写作要求：',
    '1. 严格基于提供的数据与学生作答样本，不得编造不存在的题号、数据或学生原话；',
    '2. 语言直接、凝练、面向一线教师，去掉空泛套话；',
    '3. 输出清晰的 Markdown，包含：',
    '   - 一、整体学情速览（3–5 条核心数据结论，含客观题最易错题号）；',
    '   - 二、主观题逐题错因聚类（每题归纳 2–4 类高频失分类型 + 匿名典型错例原句 + 对应纠偏话术 + 1 条匿名优秀范例亮点）；',
    '   - 三、讲评课时间分配与突破建议（具体到优先讲哪几道题、怎么讲）。',
  ].join('\n');

  const snapshot = input.registry.resolveRole('rubric_assistant');
  const response = await input.llmClient.complete(snapshot, {
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: ctx.promptText },
    ],
    temperature: 0.3,
    maxTokens: 4096,
    source: 'wenyan-rubric',
    label: '讲评课错因聚类报告',
  });

  return {
    markdown: String(response.content || '').trim(),
    generatedAt: new Date().toISOString(),
    studentCount: ctx.studentCount,
    subjectiveQuestionCount: ctx.subjectiveQuestionCount,
    objectiveQuestionCount: ctx.objectiveQuestionCount,
  };
}
