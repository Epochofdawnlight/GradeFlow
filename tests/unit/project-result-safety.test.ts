import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import fs from 'fs-extra';
import type { FinalResult, ModelResult } from '@preload/contracts';
import * as schema from '@main/database/schema';
import { ensureWenyanSchema } from '@main/database/wenyanSchema';

/**
 * 第十轮：projectService 结果安全（真实 SQLite 内存库 + 临时项目目录）。
 *
 * 覆盖：
 * - 处理中标记 `.processing.json`：不覆盖最终结果、snapshot=processing、listResults 忽略；
 * - `saveComputedResult` 原子写 + 清空 reviewedAt；
 * - `saveFinalResult` 的 reviewedAt（默认设/保留；reviewed:false 不新设）；
 * - `writeFailedResult` 保留旧 completed（含 legacy）结果、清理标记；
 * - `clearProcessingResult` / `resetProcessingResults` 的标记/旧占位语义；
 * - `removePaper` / `deleteResult` 的未完成任务 guard、任务项清理、标记清理。
 *
 * 需要 better-sqlite3 的 Node ABI（node-v137）；Electron ABI 下自动跳过。
 */

const require = createRequire(import.meta.url);
const sqliteReady = (() => {
  try {
    const Database = require('better-sqlite3');
    const probe = new Database(':memory:');
    probe.close();
    return true;
  } catch {
    return false;
  }
})();

const { state: dbState } = vi.hoisted(() => ({
  state: { db: null as any },
}));

vi.mock('@main/database/client', () => ({
  getDatabase: () => dbState.db,
}));

const BASE_SCHEMA_SQL = `
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL UNIQUE,
  reference_answer_version INTEGER NOT NULL DEFAULT 1,
  stats_json TEXT NOT NULL,
  settings_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE paper_records (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  paper_code TEXT NOT NULL,
  page_count INTEGER NOT NULL,
  original_pages_json TEXT NOT NULL,
  scan_status TEXT NOT NULL,
  grading_status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE result_records (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  paper_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  model_result_json TEXT NOT NULL,
  final_result_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  project_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  reference_answer_version INTEGER,
  status TEXT NOT NULL,
  progress REAL NOT NULL,
  speed REAL NOT NULL,
  eta TEXT,
  started_at TEXT,
  finished_at TEXT,
  archived_at TEXT,
  abortable INTEGER NOT NULL,
  current_paper_label TEXT,
  summary TEXT NOT NULL,
  runtime_logs_json TEXT NOT NULL DEFAULT '[]',
  stream_preview_text TEXT NOT NULL DEFAULT '',
  stream_reasoning_text TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

const tempDirs: string[] = [];
let connection: any = null;

function modelResult(totalScore: number, name = '陈逸涵'): ModelResult {
  return {
    studentInfo: { className: '高一1班', studentId: 'S01', name },
    questionScores: [
      {
        questionId: '1',
        questionTitle: '第1题',
        maxScore: 10,
        score: totalScore,
        reasoning: '作答完整',
        issues: [],
        scoreBreakdown: [],
      },
    ],
    totalScore,
    overallComment: '',
    overallAdvice: {
      summary: '',
      strengths: [],
      priorityKnowledgePoints: [],
      attentionPoints: [],
      encouragement: '',
    },
  };
}

function finalResultOf(totalScore: number, name?: string): FinalResult {
  return { ...modelResult(totalScore, name), manualTotalScore: null };
}

async function makeProject() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gradeflow-result-safety-'));
  tempDirs.push(dir);
  const baseDir = path.join(dir, 'projects');
  await fs.ensureDir(baseDir);
  const { ProjectService } = await import('@main/services/projectService');
  const service = new ProjectService();
  const project = await service.createProject({
    name: '结果安全测试',
    basePath: baseDir,
  });
  return {
    service,
    project,
    projectId: project.id,
    rootPath: project.rootPath,
    resultsDir: path.join(project.rootPath, 'results'),
  };
}

async function addPaper(rootPath: string, paperCode: string): Promise<void> {
  await fs.outputFile(
    path.join(rootPath, 'originals', paperCode, `${paperCode}_01.png`),
    Buffer.from('89504e470d0a1a0a', 'hex'),
  );
}

function insertJob(
  id: string,
  status: string,
  snapshotJson = '{}',
): void {
  connection
    .prepare(
      `INSERT INTO wenyan_grading_jobs (id, project_id, status, snapshot_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      projectIdForRows,
      status,
      snapshotJson,
      new Date().toISOString(),
      new Date().toISOString(),
    );
}

function updateJob(id: string, status: string, snapshotJson = '{}'): void {
  connection
    .prepare(
      `UPDATE wenyan_grading_jobs SET status = ?, snapshot_json = ? WHERE id = ?`,
    )
    .run(status, snapshotJson, id);
}

function insertTaskItem(jobId: string, paperId: string): void {
  const now = new Date().toISOString();
  connection
    .prepare(
      `INSERT INTO wenyan_task_items (job_id, project_id, paper_id, paper_code, stage, status, attempt, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', 'pending', 0, ?, ?)`,
    )
    .run(jobId, projectIdForRows, paperId, paperId, now, now);
}

function taskItemsForPaper(paperId: string): any[] {
  return connection
    .prepare('SELECT * FROM wenyan_task_items WHERE paper_id = ?')
    .all(paperId);
}

let projectIdForRows = '';

describe.skipIf(!sqliteReady)('ProjectService 结果安全（Round 10）', () => {
  beforeEach(async () => {
    const Database = require('better-sqlite3');
    connection = new Database(':memory:');
    connection.pragma('foreign_keys = ON');
    connection.exec(BASE_SCHEMA_SQL);
    ensureWenyanSchema(connection);
    const { drizzle } = await import('drizzle-orm/better-sqlite3');
    dbState.db = drizzle(connection, { schema });
    projectIdForRows = '';
  });

  afterEach(async () => {
    dbState.db = null;
    try {
      connection?.close();
    } catch {
      // ignore
    }
    connection = null;
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.remove(dir);
    }
  });

  it('处理中标记：writeProcessingResult 不覆盖最终结果；snapshot=processing；listResults 忽略标记；clear 只清标记', async () => {
    const { service, projectId, rootPath, resultsDir } = await makeProject();
    projectIdForRows = projectId;
    await addPaper(rootPath, '1班-001');
    await addPaper(rootPath, '1班-002');

    const oldModel = modelResult(80);
    await service.saveComputedResult(projectId, '1班-001', {
      referenceAnswerVersion: 1,
      modelResult: oldModel,
      finalResult: { ...oldModel, manualTotalScore: null },
    });
    const finalPath = path.join(resultsDir, '1班-001.json');
    const finalBefore = await fs.readJson(finalPath);

    await service.writeProcessingResult(projectId, '1班-001', 3);

    // 最终结果文件原样保留；只多出处理中标记。
    expect(await fs.readJson(finalPath)).toEqual(finalBefore);
    const markerPath = path.join(resultsDir, '1班-001.processing.json');
    expect(await fs.pathExists(markerPath)).toBe(true);
    expect((await fs.readJson(markerPath)).status).toBe('processing');

    const snapshot = await service.getPaperGradingSnapshot(projectId, '1班-001');
    expect(snapshot.status).toBe('processing');
    expect(snapshot.referenceAnswerVersion).toBe(3);
    expect(typeof snapshot.updatedAt).toBe('string');
    expect(snapshot.errorMessage).toBeNull();

    // 列表不把标记当结果；旧结果仍可读、仍显示在复核结果里。
    const results = await service.listResults(projectId);
    expect(results.map((item) => item.paperId)).toEqual(['1班-001']);
    expect(results[0].finalResult?.totalScore).toBe(80);
    expect((await service.getResult(projectId, '1班-001'))?.finalResult?.totalScore).toBe(80);
    expect((await service.listProjectPapers(projectId)).find((p) => p.id === '1班-001')?.gradingStatus).toBe('processing');

    // clearProcessingResult：只删标记，不删/不改最终结果。
    await service.clearProcessingResult(projectId, '1班-001');
    expect(await fs.pathExists(markerPath)).toBe(false);
    expect(await fs.readJson(finalPath)).toEqual(finalBefore);
    expect((await service.getPaperGradingSnapshot(projectId, '1班-001')).status).toBe('completed');
    expect((await service.listResults(projectId)).map((item) => item.paperId)).toEqual(['1班-001']);

    // 没有最终结果时：只写标记，不产生 <paperId>.json；清标记后回到 pending。
    await service.writeProcessingResult(projectId, '1班-002', 2);
    expect(await fs.pathExists(path.join(resultsDir, '1班-002.json'))).toBe(false);
    expect(await fs.pathExists(path.join(resultsDir, '1班-002.processing.json'))).toBe(true);
    expect((await service.getPaperGradingSnapshot(projectId, '1班-002')).status).toBe('processing');
    expect(await service.getResult(projectId, '1班-002')).toBeNull();
    expect((await service.listResults(projectId)).map((item) => item.paperId)).toEqual(['1班-001']);
    await service.clearProcessingResult(projectId, '1班-002');
    expect((await service.getPaperGradingSnapshot(projectId, '1班-002')).status).toBe('pending');
  });

  it('clearProcessingResult 兼容旧版 processing 最终结果占位（仅删除 status=processing 的最终文件）', async () => {
    const { service, projectId, rootPath, resultsDir } = await makeProject();
    projectIdForRows = projectId;
    await addPaper(rootPath, '1班-001');
    const legacyProcessingPath = path.join(resultsDir, '1班-001.json');
    await fs.writeJson(legacyProcessingPath, {
      status: 'processing',
      referenceAnswerVersion: 1,
      updatedAt: new Date().toISOString(),
      errorMessage: null,
    });

    expect((await service.getPaperGradingSnapshot(projectId, '1班-001')).status).toBe('processing');
    await service.clearProcessingResult(projectId, '1班-001');
    expect(await fs.pathExists(legacyProcessingPath)).toBe(false);
    expect((await service.getPaperGradingSnapshot(projectId, '1班-001')).status).toBe('pending');
  });

  it('saveComputedResult 原子写并清空 reviewedAt；saveFinalResult 写入/保留 reviewedAt，reviewed:false 不新设', async () => {
    const { service, projectId, rootPath, resultsDir } = await makeProject();
    projectIdForRows = projectId;
    await addPaper(rootPath, '1班-001');
    const finalPath = path.join(resultsDir, '1班-001.json');

    const first = await service.saveComputedResult(projectId, '1班-001', {
      referenceAnswerVersion: 1,
      modelResult: modelResult(70),
      finalResult: finalResultOf(70),
    });
    expect(first.status).toBe('completed');
    expect(first.reviewedAt).toBeNull();
    expect((await fs.readJson(finalPath)).reviewedAt).toBeNull();

    // reviewed:false（如名册/身份关联保存）不新设 reviewedAt。
    const nonReviewed = await service.saveFinalResult(
      projectId,
      '1班-001',
      finalResultOf(72),
      { reviewed: false },
    );
    expect(nonReviewed.finalResult?.totalScore).toBe(72);
    expect(nonReviewed.reviewedAt).toBeNull();
    expect((await fs.readJson(finalPath)).reviewedAt).toBeNull();

    // 默认（人工复核保存）：写入 reviewedAt。
    const reviewed = await service.saveFinalResult(
      projectId,
      '1班-001',
      finalResultOf(88),
    );
    expect(typeof reviewed.reviewedAt).toBe('string');
    expect(reviewed.reviewedAt).toBeTruthy();
    const firstReviewedAt = reviewed.reviewedAt;
    expect((await fs.readJson(finalPath)).reviewedAt).toBe(firstReviewedAt);
    expect((await service.getResult(projectId, '1班-001'))?.reviewedAt).toBe(firstReviewedAt);
    expect((await service.listResults(projectId))[0]?.reviewedAt).toBe(firstReviewedAt);

    // reviewed:false 保留已有 reviewedAt。
    const preserved = await service.saveFinalResult(
      projectId,
      '1班-001',
      finalResultOf(89),
      { reviewed: false },
    );
    expect(preserved.reviewedAt).toBe(firstReviewedAt);
    expect((await fs.readJson(finalPath)).reviewedAt).toBe(firstReviewedAt);

    // 再次默认保存：保留首次复核时间（不覆盖为 now）。
    const again = await service.saveFinalResult(
      projectId,
      '1班-001',
      finalResultOf(90),
    );
    expect(again.reviewedAt).toBe(firstReviewedAt);

    // 重新计算结果：清空 reviewedAt，且不残留临时文件。
    const recomputed = await service.saveComputedResult(projectId, '1班-001', {
      referenceAnswerVersion: 1,
      modelResult: modelResult(60),
      finalResult: finalResultOf(60),
    });
    expect(recomputed.reviewedAt).toBeNull();
    expect((await fs.readJson(finalPath)).reviewedAt).toBeNull();
    expect((await service.listResults(projectId))[0]?.reviewedAt).toBeNull();
    const leftovers = (await fs.readdir(resultsDir)).filter((name) =>
      name.endsWith('.tmp'),
    );
    expect(leftovers).toEqual([]);
  });

  it('writeFailedResult：保留旧 completed（含 legacy）结果并清标记；无结果或旧 failed 时写失败', async () => {
    const { service, projectId, rootPath, resultsDir } = await makeProject();
    projectIdForRows = projectId;
    await addPaper(rootPath, '1班-001');
    await addPaper(rootPath, '1班-002');
    await addPaper(rootPath, '1班-003');

    // 旧 completed 结果 + 处理中标记 → 失败不覆盖旧结果，只清标记。
    const oldModel = modelResult(80);
    await service.saveComputedResult(projectId, '1班-001', {
      referenceAnswerVersion: 1,
      modelResult: oldModel,
      finalResult: { ...oldModel, manualTotalScore: null },
    });
    const finalPath = path.join(resultsDir, '1班-001.json');
    const before = await fs.readJson(finalPath);
    await service.writeProcessingResult(projectId, '1班-001', 2);
    await service.writeFailedResult(projectId, '1班-001', 2, '识别失败');
    expect(await fs.readJson(finalPath)).toEqual(before);
    expect(await fs.pathExists(path.join(resultsDir, '1班-001.processing.json'))).toBe(false);
    expect((await service.getPaperGradingSnapshot(projectId, '1班-001')).status).toBe('completed');
    expect((await service.getResult(projectId, '1班-001'))?.finalResult?.totalScore).toBe(80);

    // 没有最终结果 → 写 failed 最终结果并清标记。
    await service.writeProcessingResult(projectId, '1班-002', 2);
    await service.writeFailedResult(projectId, '1班-002', 2, '只识别失败');
    const failedPath = path.join(resultsDir, '1班-002.json');
    const failedPayload = await fs.readJson(failedPath);
    expect(failedPayload.status).toBe('failed');
    expect(failedPayload.errorMessage).toBe('只识别失败');
    expect(await fs.pathExists(path.join(resultsDir, '1班-002.processing.json'))).toBe(false);
    expect(await service.getPaperGradingSnapshot(projectId, '1班-002')).toMatchObject({
      status: 'failed',
      errorMessage: '只识别失败',
    });
    expect(await service.getResult(projectId, '1班-002')).toBeNull();
    expect((await service.listResults(projectId)).map((item) => item.paperId)).toEqual(['1班-001']);

    // 旧 failed 结果可被新的失败覆盖（不是 completed，不享受保护）。
    await service.writeFailedResult(projectId, '1班-002', 2, '新的失败');
    expect((await fs.readJson(failedPath)).errorMessage).toBe('新的失败');

    // legacy completed（无 status，只有 studentInfo/questionScores）同样受保护。
    const legacyPath = path.join(resultsDir, '1班-003.json');
    await fs.writeJson(legacyPath, {
      studentInfo: { className: '高一1班', studentId: 'S03', name: '旧格式' },
      questionScores: [
        {
          questionId: '1',
          questionTitle: '第1题',
          maxScore: 10,
          score: 9,
          reasoning: '',
        },
      ],
      totalScore: 9,
      overallComment: '',
    });
    const legacyBefore = await fs.readJson(legacyPath);
    await service.writeFailedResult(projectId, '1班-003', 2, '失败');
    expect(await fs.readJson(legacyPath)).toEqual(legacyBefore);
    expect((await service.getResult(projectId, '1班-003'))?.finalResult?.totalScore).toBe(9);
  });

  it('resetProcessingResults：清标记/旧 processing 占位/临时文件，保留 completed 与 failed 最终结果', async () => {
    const { service, projectId, rootPath, resultsDir } = await makeProject();
    projectIdForRows = projectId;
    for (const code of ['A', 'B', 'C', 'D', 'E']) {
      await addPaper(rootPath, code);
    }

    // A：completed + 标记；E：completed 无标记。
    await service.saveComputedResult(projectId, 'A', {
      referenceAnswerVersion: 1,
      modelResult: modelResult(80),
      finalResult: finalResultOf(80),
    });
    await service.writeProcessingResult(projectId, 'A', 2);
    await service.saveComputedResult(projectId, 'E', {
      referenceAnswerVersion: 1,
      modelResult: modelResult(70),
      finalResult: finalResultOf(70),
    });
    // B：failed 最终结果。
    await service.writeFailedResult(projectId, 'B', 2, '失败');
    // C：旧版 processing 占位（直接写在最终文件里）。
    await fs.writeJson(path.join(resultsDir, 'C.json'), {
      status: 'processing',
      referenceAnswerVersion: 1,
      updatedAt: new Date().toISOString(),
      errorMessage: null,
    });
    // D：只有新式标记。
    await service.writeProcessingResult(projectId, 'D', 2);
    // 崩溃遗留的原子写临时文件。
    await fs.writeJson(path.join(resultsDir, '.A.abc123.tmp'), {
      status: 'completed',
    });

    await service.resetProcessingResults(projectId);

    expect(await fs.pathExists(path.join(resultsDir, 'A.json'))).toBe(true);
    expect(await fs.pathExists(path.join(resultsDir, 'A.processing.json'))).toBe(false);
    expect(await fs.pathExists(path.join(resultsDir, 'B.json'))).toBe(true);
    expect(await fs.pathExists(path.join(resultsDir, 'C.json'))).toBe(false);
    expect(await fs.pathExists(path.join(resultsDir, 'D.processing.json'))).toBe(false);
    expect(await fs.pathExists(path.join(resultsDir, 'E.json'))).toBe(true);
    expect(await fs.pathExists(path.join(resultsDir, '.A.abc123.tmp'))).toBe(false);

    expect((await service.getPaperGradingSnapshot(projectId, 'A')).status).toBe('completed');
    expect((await service.getPaperGradingSnapshot(projectId, 'B')).status).toBe('failed');
    expect((await service.getPaperGradingSnapshot(projectId, 'C')).status).toBe('pending');
    expect((await service.getPaperGradingSnapshot(projectId, 'D')).status).toBe('pending');
    expect((await service.getPaperGradingSnapshot(projectId, 'E')).status).toBe('completed');
    expect((await service.listResults(projectId)).map((item) => item.paperId).sort()).toEqual(['A', 'E']);
  });

  it('removePaper：active / 带快照 resumable 任务阻塞；旧 failed(无快照) 允许；清理结果、标记与任务项', async () => {
    const { service, projectId, rootPath, resultsDir } = await makeProject();
    projectIdForRows = projectId;
    await addPaper(rootPath, '1班-001');
    await addPaper(rootPath, '1班-002');
    await addPaper(rootPath, '1班-003');

    const oldModel = modelResult(80);
    await service.saveComputedResult(projectId, '1班-001', {
      referenceAnswerVersion: 1,
      modelResult: oldModel,
      finalResult: { ...oldModel, manualTotalScore: null },
    });
    await service.writeProcessingResult(projectId, '1班-001', 2);
    await service.writeProcessingResult(projectId, '1班-002', 2);

    const blockedMessage =
      '当前项目还有未完成或暂停中的模型任务，请先继续完成或放弃任务后再删除答卷。';

    // active 状态（即使 snapshot 为空/不完整）一律阻塞。
    insertJob('job-1', 'running', '{}');
    await expect(service.removePaper(projectId, '1班-001')).rejects.toThrow(blockedMessage);
    expect(await fs.pathExists(path.join(resultsDir, '1班-001.json'))).toBe(true);

    // resumable 且带有效快照（新任务）同样阻塞。
    updateJob('job-1', 'paused', '{"version":1}');
    await expect(service.removePaper(projectId, '1班-001')).rejects.toThrow(blockedMessage);
    updateJob('job-1', 'interrupted', '{"version":1}');
    await expect(service.removePaper(projectId, '1班-001')).rejects.toThrow(blockedMessage);
    updateJob('job-1', 'partial', '{"version":1}');
    await expect(service.removePaper(projectId, '1班-001')).rejects.toThrow(blockedMessage);
    updateJob('job-1', 'failed', '{"version":1}');
    await expect(service.removePaper(projectId, '1班-001')).rejects.toThrow(blockedMessage);

    // 旧版 failed 行（无快照）不阻塞；删除同时清理结果文件、标记、任务项，其它答卷任务项保留。
    updateJob('job-1', 'failed', '{}');
    insertTaskItem('job-1', '1班-001');
    insertTaskItem('job-1', '1班-002');
    const detail = await service.removePaper(projectId, '1班-001');
    expect(detail.originals.map((paper) => paper.id)).toEqual(['1班-002', '1班-003']);
    expect(await fs.pathExists(path.join(resultsDir, '1班-001.json'))).toBe(false);
    expect(await fs.pathExists(path.join(resultsDir, '1班-001.processing.json'))).toBe(false);
    expect(taskItemsForPaper('1班-001')).toHaveLength(0);
    expect(taskItemsForPaper('1班-002')).toHaveLength(1);

    // completed / cancelled 任务允许删除。
    updateJob('job-1', 'completed', '{"version":1}');
    await service.removePaper(projectId, '1班-002');
    updateJob('job-1', 'cancelled', '{"version":1}');
    await service.removePaper(projectId, '1班-003');
    expect((await service.listProjectPapers(projectId)).map((p) => p.id)).toEqual([]);
  });

  it('deleteResult：active / 带快照 resumable 任务阻塞；旧 failed(无快照) 允许；删除结果并清标记', async () => {
    const { service, projectId, rootPath, resultsDir } = await makeProject();
    projectIdForRows = projectId;
    await addPaper(rootPath, '1班-001');
    await service.saveComputedResult(projectId, '1班-001', {
      referenceAnswerVersion: 1,
      modelResult: modelResult(80),
      finalResult: finalResultOf(80),
    });
    await service.writeProcessingResult(projectId, '1班-001', 2);
    const finalPath = path.join(resultsDir, '1班-001.json');
    const markerPath = path.join(resultsDir, '1班-001.processing.json');

    const blockedMessage =
      '当前项目还有未完成或暂停中的模型任务，请先继续完成或放弃任务后再删除批阅数据。';

    insertJob('job-d1', 'running', '{"version":1}');
    await expect(service.deleteResult(projectId, '1班-001')).rejects.toThrow(blockedMessage);
    expect(await fs.pathExists(finalPath)).toBe(true);

    updateJob('job-d1', 'paused', '{"version":1}');
    await expect(service.deleteResult(projectId, '1班-001')).rejects.toThrow(blockedMessage);
    expect(await fs.pathExists(finalPath)).toBe(true);

    // 旧版 failed 行（无快照）不阻塞：允许删除结果并清理标记。
    updateJob('job-d1', 'failed', '{}');
    await service.deleteResult(projectId, '1班-001');
    expect(await fs.pathExists(finalPath)).toBe(false);
    expect(await fs.pathExists(markerPath)).toBe(false);
    expect(await service.getResult(projectId, '1班-001')).toBeNull();
    expect(await service.listResults(projectId)).toEqual([]);

    // 无任务时保持原有行为：可删除。
    await service.saveComputedResult(projectId, '1班-001', {
      referenceAnswerVersion: 1,
      modelResult: modelResult(75),
      finalResult: finalResultOf(75),
    });
    updateJob('job-d1', 'completed', '{"version":1}');
    await service.deleteResult(projectId, '1班-001');
    expect(await service.listResults(projectId)).toEqual([]);
  });
});
