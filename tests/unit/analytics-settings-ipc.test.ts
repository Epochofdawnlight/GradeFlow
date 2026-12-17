import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectMeta, ProjectSettings } from '@preload/contracts';

/**
 * Round 9 回归护栏：项目设置 → 统计口径（每项目单独保存）走
 * `projects:update-settings` IPC。这里直接驱动真实 handler + zod schema，
 * 确保 `analytics: { passLine, excellentLine }`（contracts 的
 * WenyanAnalyticsThresholds）能被接受并原样传给 projectService，
 * 而不是被旧 schema 里已废弃的 weakThreshold / minQuestions 挡住。
 */
const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
}));

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: unknown, ...args: unknown[]) => unknown,
    ) => {
      handlers.set(channel, handler);
    },
  },
}));

import { registerProjectIpc } from '@main/ipc/projects';
import type { ServiceBundle } from '@main/services/types';

const updateCalls: Array<{ projectId: string; settings: ProjectSettings }> = [];

function makeSettings(
  analytics?: Partial<ProjectSettings['analytics']> | null,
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
    settings.analytics = analytics as ProjectSettings['analytics'];
  }
  return settings;
}

const fakeServices = {
  projects: {
    onUpdated: () => () => undefined,
    updateProjectSettings: async (projectId: string, settings: ProjectSettings) => {
      updateCalls.push({ projectId, settings });
      return { id: projectId, settings } as ProjectMeta;
    },
  },
} as unknown as ServiceBundle;

registerProjectIpc(fakeServices);

function updateSettingsHandler(): (event: unknown, ...args: unknown[]) => unknown {
  const handler = handlers.get('projects:update-settings');
  if (!handler) {
    throw new Error('projects:update-settings handler was not registered');
  }
  return handler;
}

describe('projects:update-settings analytics schema', () => {
  beforeEach(() => {
    updateCalls.length = 0;
  });

  it('accepts the per-project analytics payload { passLine, excellentLine } and forwards it', async () => {
    const payload = makeSettings({ passLine: 0.7, excellentLine: 0.9 });

    await updateSettingsHandler()({}, 'proj-1', payload);

    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0].projectId).toBe('proj-1');
    expect(updateCalls[0].settings.analytics).toEqual({
      passLine: 0.7,
      excellentLine: 0.9,
    });
    // 其余项目级设置原样保留（只替换 analytics，不丢字段）。
    expect(updateCalls[0].settings.gradingConcurrency).toBe(1);
    expect(updateCalls[0].settings.previewDisplayOptions).toEqual({
      showQuestionTags: true,
      showQuestionBoxes: true,
      showQuestionScores: false,
    });
  });

  it('tolerates legacy analytics payloads carrying weakThreshold/minQuestions and strips them', async () => {
    const legacy = makeSettings({
      passLine: 0.65,
      excellentLine: 0.88,
      // 旧字段：contracts 已无，但旧前端/旧数据可能仍带上。
      weakThreshold: 0.5,
      minQuestions: 3,
    } as Partial<ProjectSettings['analytics']>);

    await updateSettingsHandler()({}, 'proj-1', legacy);

    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0].settings.analytics).toEqual({
      passLine: 0.65,
      excellentLine: 0.88,
    });
  });

  it('keeps analytics optional (settings without analytics still save)', async () => {
    await updateSettingsHandler()({}, 'proj-1', makeSettings(undefined));

    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0].settings.analytics).toBeUndefined();
  });

  it('rejects out-of-range thresholds before reaching projectService', () => {
    const bad = makeSettings({ passLine: 1.2, excellentLine: 0.9 });
    expect(() => updateSettingsHandler()({}, 'proj-1', bad)).toThrow();
    expect(updateCalls).toHaveLength(0);

    const badOrderEdge = makeSettings({ passLine: -0.1, excellentLine: 0.9 });
    expect(() => updateSettingsHandler()({}, 'proj-1', badOrderEdge)).toThrow();
    expect(updateCalls).toHaveLength(0);
  });
});
