import { describe, expect, it, vi } from 'vitest';
import type {
  FinalResult,
  PaperRecord,
  ProjectMeta,
  ProjectSettings,
  QuestionScore,
  ResultRecord,
  WenyanAnalytics,
  WenyanAnalyticsThresholds,
  WenyanWorkbenchState,
} from '@preload/contracts';

/**
 * Round 9 回归护栏：统计口径改为「项目设置 → 统计口径」，每个项目单独保存。
 * - 学情分析只读 project.settings.analytics；
 * - 全局 app_settings 的 analytics 即使存在、且与项目口径不同，也不得影响学情。
 *
 * 这里只调用 WenyanService.getAnalytics：用一个仅实现它所需依赖的最小宿主
 * （projects.getProjectById / listResults / listProjectPapers + getState）驱动，
 * 不初始化数据库 / Electron，因此无需切换 better-sqlite3 ABI。
 */
vi.mock('electron', () => ({
  app: {
    getAppPath: () => process.cwd(),
    isPackaged: false,
    getPath: () => process.cwd(),
  },
}));

vi.mock('@main/database/client', () => ({
  getDatabase: () => {
    throw new Error('getAnalytics threshold test must not touch the database');
  },
}));

// 若实现回退到全局口径，这里会返回 0.3 / 0.4，断言会立即失败。
vi.mock('@main/services/appSettingsService', () => ({
  getGlobalAnalyticsThresholds: () => ({ passLine: 0.3, excellentLine: 0.4 }),
  getAppSettings: () => ({
    appearance: {},
    analytics: { passLine: 0.3, excellentLine: 0.4 },
    updatedAt: null,
  }),
}));

import { WenyanService } from '@main/wenyan/wenyanService';

function makeSettings(
  analytics?: Partial<WenyanAnalyticsThresholds> | null,
): ProjectSettings {
  const settings: ProjectSettings = {
    gradingConcurrency: 1,
    drawRegions: false,
    defaultImageDetail: 'high',
    enableScanPostProcess: true,
    skipScanProcessing: false,
    scanMarginRatio: 1,
    studentRoster: null,
    previewDisplayOptions: {
      showQuestionTags: true,
      showQuestionBoxes: true,
      showQuestionScores: false,
    },
  };
  if (analytics !== undefined) {
    settings.analytics = analytics as WenyanAnalyticsThresholds;
  }
  return settings;
}

function makeProject(
  analytics?: Partial<WenyanAnalyticsThresholds> | null,
  id = 'proj-1',
): ProjectMeta {
  return {
    id,
    name: `项目 ${id}`,
    rootPath: `C:/tmp/${id}`,
    referenceAnswerVersion: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    stats: {
      importedPaperCount: 4,
      scannedPaperCount: 4,
      gradedPaperCount: 4,
      averageScore: 66.25,
      pageCount: 4,
      lastTaskSummary: '',
    },
    settings: makeSettings(analytics),
  };
}

function makeResult(paperId: string, total: number): ResultRecord {
  const score: QuestionScore = {
    questionId: '16',
    questionTitle: '第 16 题',
    maxScore: 100,
    score: total,
    reasoning: '',
    issues: [],
    scoreBreakdown: [],
  };
  const finalResult: FinalResult = {
    studentInfo: {
      className: '高一(1)班',
      studentId: `S-${paperId}`,
      name: `学生 ${paperId}`,
    },
    questionScores: [score],
    totalScore: total,
    overallComment: '',
    overallAdvice: {
      summary: '',
      strengths: [],
      priorityKnowledgePoints: [],
      attentionPoints: [],
      encouragement: '',
    },
  };
  return {
    id: `result-${paperId}`,
    projectId: 'proj-1',
    paperId,
    filePath: `C:/tmp/proj-1/results/${paperId}.json`,
    status: 'completed',
    referenceAnswerVersion: 1,
    modelResult: null,
    finalResult,
    nameMatchStatus: 'unverified',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makePaper(paperId: string): PaperRecord {
  return {
    id: paperId,
    projectId: 'proj-1',
    paperCode: paperId,
    pageCount: 1,
    originalPages: [],
    scanStatus: 'completed',
    gradingStatus: 'completed',
  };
}

interface AnalyticsHost {
  projects: {
    getProjectById: (projectId: string) => Promise<ProjectMeta>;
    listResults: (projectId: string) => Promise<ResultRecord[]>;
    listProjectPapers: (projectId: string) => Promise<PaperRecord[]>;
  };
  getState: (projectId: string) => Promise<WenyanWorkbenchState>;
}

/** 4 份答卷：满分 100，总分 90 / 75 / 60 / 40（便于区分不同口径的及格率 / 优秀率）。 */
const TOTALS: Array<[string, number]> = [
  ['p1', 90],
  ['p2', 75],
  ['p3', 60],
  ['p4', 40],
];

function hostFor(project: ProjectMeta): AnalyticsHost {
  return {
    projects: {
      getProjectById: async (projectId: string) =>
        projectId === project.id
          ? project
          : makeProject(undefined, projectId),
      listResults: async () => TOTALS.map(([paperId, total]) => makeResult(paperId, total)),
      listProjectPapers: async () => TOTALS.map(([paperId]) => makePaper(paperId)),
    },
    getState: async () =>
      ({
        config: {},
        roster: null,
      }) as unknown as WenyanWorkbenchState,
  };
}

async function analyticsFor(
  host: AnalyticsHost,
  projectId = 'proj-1',
): Promise<WenyanAnalytics> {
  // 只用 getAnalytics 需要的两个实例字段；不跑真实构造器（无需 DB / 模型注册表）。
  const service = Object.create(WenyanService.prototype) as WenyanService;
  Object.assign(service as unknown as AnalyticsHost, host);
  return WenyanService.prototype.getAnalytics.call(service, projectId);
}

describe('wenyan analytics thresholds (per-project)', () => {
  it('reads pass/excellent lines from project.settings.analytics and ignores global app settings', async () => {
    // 全局 mock 为 30% / 40%；项目为 80% / 95%，若读全局结果会明显不同。
    const project = makeProject({ passLine: 0.8, excellentLine: 0.95 });
    const analytics = await analyticsFor(hostFor(project));

    expect(analytics.thresholds).toEqual({ passLine: 0.8, excellentLine: 0.95 });
    expect(analytics.summary.count).toBe(4);
    // 90 / 75 / 60 / 40：≥ 80% 仅 90 分；≥ 95% 无人。
    expect(analytics.summary.passRate).toBe(0.25);
    expect(analytics.summary.excellentRate).toBe(0);
  });

  it('each project uses its own thresholds without cross-project bleed', async () => {
    const projectA = makeProject({ passLine: 0.8, excellentLine: 0.95 }, 'proj-a');
    const projectB = makeProject({ passLine: 0.5, excellentLine: 0.7 }, 'proj-b');

    const a = await analyticsFor(hostFor(projectA), 'proj-a');
    const b = await analyticsFor(hostFor(projectB), 'proj-b');

    expect(a.thresholds).toEqual({ passLine: 0.8, excellentLine: 0.95 });
    expect(b.thresholds).toEqual({ passLine: 0.5, excellentLine: 0.7 });
    // A：≥ 80% 仅 90；≥ 95% 无人。
    expect(a.summary.passRate).toBe(0.25);
    expect(a.summary.excellentRate).toBe(0);
    // B：≥ 50% 为 90 / 75 / 60；≥ 70% 为 90 / 75。
    expect(b.summary.passRate).toBe(0.75);
    expect(b.summary.excellentRate).toBe(0.5);
  });

  it('defaults to 60% / 85% when the project has no analytics settings', async () => {
    const analytics = await analyticsFor(hostFor(makeProject(undefined)));

    expect(analytics.thresholds).toEqual({ passLine: 0.6, excellentLine: 0.85 });
    // ≥ 60% 为 90 / 75 / 60；≥ 85% 仅 90。
    expect(analytics.summary.passRate).toBe(0.75);
    expect(analytics.summary.excellentRate).toBe(0.25);
  });

  it('normalizes fractional ratios and falls back to defaults for out-of-order lines', async () => {
    const normalized = await analyticsFor(
      hostFor(makeProject({ passLine: 0.7004, excellentLine: 0.8996 })),
    );
    expect(normalized.thresholds).toEqual({ passLine: 0.7, excellentLine: 0.9 });
    // ≥ 70% 为 90 / 75；≥ 90% 仅 90。
    expect(normalized.summary.passRate).toBe(0.5);
    expect(normalized.summary.excellentRate).toBe(0.25);

    // 脏项目数据（及格线 ≥ 优秀线）不得算出异常口径，回退默认 60% / 85%。
    const corrupt = await analyticsFor(
      hostFor(makeProject({ passLine: 0.9, excellentLine: 0.8 })),
    );
    expect(corrupt.thresholds).toEqual({ passLine: 0.6, excellentLine: 0.85 });
    expect(corrupt.summary.passRate).toBe(0.75);
    expect(corrupt.summary.excellentRate).toBe(0.25);
  });
});
