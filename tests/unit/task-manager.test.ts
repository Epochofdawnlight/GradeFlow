import { beforeEach, describe, expect, it, vi } from 'vitest';

const { rows, updates, fakeDb } = vi.hoisted(() => {
  const rows: any[] = [];
  const updates: any[] = [];
  const fakeDb = {
    select: () => {
      const chain: any = {
        from() {
          return chain;
        },
        where() {
          return chain;
        },
        orderBy() {
          return chain;
        },
        limit() {
          return chain;
        },
        all() {
          return [...rows];
        },
        get() {
          return rows.at(-1);
        },
      };
      return chain;
    },
    insert: () => ({
      values(value: any) {
        return {
          run() {
            rows.push(value);
          },
        };
      },
    }),
    update: () => ({
      set(patch: any) {
        return {
          where() {
            return {
              run() {
                updates.push(patch);
                const current = rows.at(-1);
                if (current) {
                  Object.assign(current, patch);
                }
              },
            };
          },
        };
      },
    }),
    delete: () => ({
      where() {
        return {
          run() {
            rows.length = 0;
          },
        };
      },
    }),
  };

  return { rows, updates, fakeDb };
});

vi.mock('@main/database/client', () => ({
  getDatabase: () => fakeDb,
}));

import { TaskManager } from '../../src/main/services/taskManager';

function createProjects(overrides: Record<string, unknown> = {}) {
  return {
    getProjectById: vi.fn().mockResolvedValue({
      id: 'project-1',
      name: '示例项目',
      settings: { skipScanProcessing: false },
    }),
    listProjectPapers: vi.fn().mockResolvedValue([
      {
        paperCode: 'A-001',
        originalPages: [
          { scannedPath: undefined, debugPreviewPath: undefined },
        ],
      },
    ]),
    scanProjectDocuments: vi.fn().mockResolvedValue({
      totalPageCount: 1,
      processedPageCount: 1,
    }),
    recomputeStats: vi.fn().mockResolvedValue(undefined),
    deleteProject: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as any;
}

function createStoredJob(overrides: Record<string, unknown> = {}) {
  const now = '2026-12-16T10:00:00.000Z';
  return {
    id: 'job-1',
    projectId: 'project-1',
    projectName: '示例项目',
    kind: 'scan',
    referenceAnswerVersion: null,
    status: 'running',
    progress: 0.5,
    speed: 1.2,
    eta: null,
    startedAt: now,
    finishedAt: null,
    archivedAt: null,
    abortable: true,
    currentPaperLabel: 'A-001',
    summary: '正在扫描',
    runtimeLogsJson: JSON.stringify(['line-1']),
    streamPreviewText: null,
    streamReasoningText: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('TaskManager.list', () => {
  beforeEach(() => {
    rows.length = 0;
    updates.length = 0;
  });

  it('maps persisted task rows into background jobs', async () => {
    rows.push(createStoredJob());
    const manager = new TaskManager(createProjects());

    const tasks = await manager.list();

    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      id: 'job-1',
      kind: 'scan',
      status: 'running',
      runtimeLogs: ['line-1'],
      streamPreviewText: '',
      streamReasoningText: '',
    });
  });
});

describe('TaskManager.createJob', () => {
  beforeEach(() => {
    rows.length = 0;
    updates.length = 0;
  });

  it('creates a running job with a start time and no finish time', async () => {
    const manager = new TaskManager(createProjects());

    const job = await manager.createJob({
      kind: 'scan',
      projectId: 'project-1',
      projectName: '示例项目',
      status: 'running',
      summary: '扫描中',
    });

    expect(job.status).toBe('running');
    expect(job.progress).toBe(0);
    expect(job.startedAt).toBeTruthy();
    expect(job.finishedAt).toBeNull();
  });

  it('marks a terminal job as finished and fully progressed', async () => {
    const manager = new TaskManager(createProjects());

    const job = await manager.createJob({
      kind: 'scan',
      projectId: 'project-1',
      projectName: '示例项目',
      status: 'completed',
      summary: '扫描结束',
    });

    expect(job.status).toBe('completed');
    expect(job.progress).toBe(1);
    expect(job.finishedAt).toBeTruthy();
  });
});

describe('TaskManager.startScan', () => {
  beforeEach(() => {
    rows.length = 0;
    updates.length = 0;
  });

  it('creates a scan job and runs document scanning', async () => {
    const projects = createProjects();
    const manager = new TaskManager(projects);

    const job = await manager.startScan('project-1', { skipCompleted: true });

    expect(job).toMatchObject({
      kind: 'scan',
      projectId: 'project-1',
      status: 'running',
      abortable: true,
    });
    expect(projects.scanProjectDocuments).toHaveBeenCalledWith(
      'project-1',
      expect.objectContaining({
        skipCompleted: true,
        signal: expect.any(AbortSignal),
      }),
    );
    await vi.waitFor(() => {
      expect(
        updates.some(
          (patch) =>
            patch.status === 'completed' &&
            patch.summary === '扫描任务已完成，共处理 1 页',
        ),
      ).toBe(true);
    });
  });

  it('cancels an in-flight scan job and marks it cancelled', async () => {
    const projects = createProjects({
      scanProjectDocuments: vi.fn(() => new Promise(() => undefined)),
    });
    const manager = new TaskManager(projects);

    const job = await manager.startScan('project-1');
    await manager.cancel(job.id);

    expect(projects.recomputeStats).toHaveBeenCalledWith('project-1');
    const cancelled = updates.find((patch) => patch.status === 'cancelled');
    expect(cancelled).toMatchObject({
      status: 'cancelled',
      progress: 1,
      summary: '任务已取消',
    });
  });
});

describe('TaskManager.deleteProject', () => {
  beforeEach(() => {
    rows.length = 0;
    updates.length = 0;
  });

  it('deletes the project and clears its tasks', async () => {
    rows.push(createStoredJob());
    const projects = createProjects();
    const manager = new TaskManager(projects);
    const listener = vi.fn();
    manager.onUpdated(listener);

    await manager.deleteProject('project-1');

    expect(projects.deleteProject).toHaveBeenCalledWith('project-1');
    expect(rows).toHaveLength(0);
    expect(listener).toHaveBeenLastCalledWith([]);
  });
});
