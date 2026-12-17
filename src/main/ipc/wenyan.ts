import { BrowserWindow, dialog, ipcMain } from 'electron';
import { z } from 'zod';
import type { ServiceBundle } from '@main/services/types';
import { assistantAttachmentsInputSchema } from '@main/wenyan/assistantAttachments';
import {
  cancelLocalOcrDownload,
  downloadLocalOcrAssets,
  getLocalOcrManagerStatus,
  importLocalOcrModelDir,
  importLocalOcrRuntime,
  removeLocalOcrAssets,
  saveLocalOcrManagerSettings,
  stopLocalOcrEngine,
} from '@main/wenyan/localOcrManager';
import type {
  WenyanExamConfigInput,
  WenyanOmrConfigInput,
  WenyanQidRegionInput,
  WenyanRegionInput,
} from '@preload/contracts';

const projectIdSchema = z.string().min(1).max(120);
const regionIdSchema = z.string().min(1).max(120);

const configSchema = z.object({
  subject: z.string().max(200),
  stage: z.string().max(200),
  notes: z.string().max(20_000),
  referenceText: z.string().max(400_000),
  materials: z.record(z.string(), z.unknown()),
  questions: z.array(z.unknown()).max(300),
  confidenceThreshold: z.number().min(0).max(1),
  rounding: z.number().positive().max(100),
  ignoreRedInk: z.boolean(),
  recognitionEngine: z.string().min(1).max(30),
  passMode: z.string().min(1).max(30),
});

const regionSchema = z.object({
  id: z.string().min(1).max(120).optional(),
  paperId: z.string().min(1).max(500),
  pageIndex: z.number().int().min(0).max(1000),
  kind: z.enum(['identity', 'question']),
  qid: z.string().max(80).optional(),
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite(),
  height: z.number().finite(),
  applyToAll: z.boolean().optional(),
});

const deleteRegionOptionsSchema = z
  .object({ applyToAll: z.boolean().optional() })
  .optional();

const applyRegionsSchema = z
  .object({ sourcePaperId: z.string().min(1).max(500).optional() })
  .optional();

const identityRecognizeSchema = z.object({
  paperId: z.string().min(1).max(500),
});

const identityBatchSchema = z
  .object({
    paperIds: z.array(z.string().min(1).max(500)).max(2000).optional(),
  })
  .optional();

const startGradingSchema = z
  .object({
    paperIds: z.array(z.string().min(1).max(500)).max(2000).optional(),
    gradeOnly: z.boolean().optional(),
    omrOnly: z.boolean().optional(),
    forceOcr: z.boolean().optional(),
    kind: z.enum(['grading', 'trial']).optional(),
  })
  .optional();

const startIdentityTaskSchema = z
  .object({
    paperIds: z.array(z.string().min(1).max(500)).max(2000).optional(),
  })
  .optional();

const pauseTaskSchema = z
  .object({
    mode: z.enum(['now', 'after-current']).optional(),
  })
  .optional();

const resumeTaskSchema = z
  .object({
    mode: z.enum(['snapshot', 'regrade']).optional(),
    forceOcr: z.boolean().optional(),
  })
  .optional();

const generateRubricsSchema = z
  .object({
    operationId: z.string().max(120).optional(),
  })
  .optional();

const referenceAnswerSchema = z
  .object({
    images: z.array(z.string().min(1)).max(12).optional(),
    imagePaths: z.array(z.string().min(1)).max(12).optional(),
    prompt: z.string().max(8000).optional(),
    /** 第十轮：单次调用停止/暂停操作 ID。 */
    operationId: z.string().max(120).optional(),
    // Round 7: 可选试卷/题目上下文（用量与模型监控）；整卷生成时省略。
    paperId: z.string().max(500).nullable().optional(),
    paperLabel: z.string().max(500).nullable().optional(),
    questionId: z.string().max(300).nullable().optional(),
    questionLabel: z.string().max(500).nullable().optional(),
  })
  .refine(
    (value) =>
      (value.images?.length ?? 0) + (value.imagePaths?.length ?? 0) > 0,
    { message: '请先选择至少一张题目图片。' },
  );

const omrBoxesSchema = z
  .array(
    z.array(
      z
        .object({
          x: z.number().finite(),
          y: z.number().finite(),
          w: z.number().finite(),
          h: z.number().finite(),
        })
        .nullable(),
    ),
  )
  .max(100);

const omrRegionRectSchema = {
  pageIndex: z.number().int().min(0).max(1000),
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite(),
  height: z.number().finite(),
};

const omrBlockSchema = z.object({
  ...omrRegionRectSchema,
  id: z.string().max(64).optional(),
  questionCount: z.number().int().min(1).max(100).optional(),
  columns: z.number().int().min(1).max(20).optional(),
  optionCount: z.number().int().min(2).max(8).optional(),
  columnCounts: z
    .array(z.number().int().min(1).max(100))
    .min(1)
    .max(20)
    .optional(),
  mode: z.enum(['bubble', 'hand']).optional(),
  labelRatio: z.number().min(0).max(0.6).optional(),
  topSkip: z.number().min(0).max(0.4).optional(),
  bottomSkip: z.number().min(0).max(0.4).optional(),
  gapRatio: z.number().min(0).max(0.25).optional(),
  locatedBoxes: omrBoxesSchema.nullable().optional(),
});

const omrConfigSchema = z.object({
  enabled: z.boolean(),
  questionCount: z.number().int().min(1).max(100),
  optionCount: z.number().int().min(2).max(8),
  scores: z.array(z.number().finite().min(0)).max(100),
  answerKey: z.string().max(4000),
  modes: z.array(z.enum(['single', 'partial', 'exact'])).max(100),
  ruleOverrides: z
    .array(
      z.object({
        maxSelect: z.number().int().min(2).max(7).optional(),
        correctPoint: z.number().finite().min(0).optional(),
        wrongPoint: z.number().finite().optional(),
      }),
    )
    .max(100)
    .optional(),
  multiMaxSelect: z.number().int().min(2).max(7),
  wrongPoint: z.number().finite(),
  defaultScore: z.number().finite().min(0).max(1000).optional(),
  defaultMode: z.enum(['single', 'partial', 'exact']).optional(),
  layout: z.object({
    columns: z.number().int().min(1).max(20),
    rowsPerColumn: z.number().int().min(1).max(100),
    labelRatio: z.number().min(0).max(0.6),
    topSkip: z.number().min(0).max(0.4),
    bottomSkip: z.number().min(0).max(0.4),
    gapRatio: z.number().min(0).max(0.25).optional(),
  }),
  region: z.object(omrRegionRectSchema).nullable(),
  regions: z.array(omrBlockSchema).max(30).optional(),
  locatedBoxes: omrBoxesSchema.nullable().optional(),
  mode: z.enum(['bubble', 'hand']),
  alignEnabled: z.boolean(),
  alignMinCorrelation: z.number().min(0.5).max(0.99),
  alignMaxSide: z.number().int().min(600).max(4000),
  alignMotion: z.enum(['affine', 'homography']),
});

const locateBoxesSchema = z.object({
  paperId: z.string().min(1).max(200),
  blockIndex: z.number().int().min(0).max(30).optional(),
  /** 第十轮：单次调用停止/暂停操作 ID。 */
  operationId: z.string().max(120).optional(),
});

const reviewOmrAnswerSchema = z.object({
  paperId: z.string().min(1).max(200),
  qid: z.string().trim().min(1).max(20),
  answer: z.string().max(8),
});

const reviewQuestionScoreSchema = z.object({
  paperId: z.string().min(1).max(200),
  questionId: z.string().trim().min(1).max(64),
  score: z.number().finite().min(0).max(1000),
  status: z.string().max(32).optional(),
  teacherNote: z.string().max(2000).optional(),
  isAnchor: z.boolean().optional(),
});

const alignTemplateSchema = z.object({
  paperId: z.string().min(1),
  pageIndex: z.number().int().min(0).max(1000),
});

const rosterImportSchema = z.object({
  fileName: z.string().min(1).max(200),
  contentBase64: z.string().min(1).max(24 * 1024 * 1024),
});

const rosterStateSchema = z.object({
  rosterId: z.string().max(64).optional(),
  autoAdopt: z.boolean().optional(),
});

const rosterApplySchema = z.object({
  choices: z
    .array(
      z.object({
        paperId: z.string().min(1).max(200),
        studentId: z.string().min(1).max(100),
      }),
    )
    .max(500),
});

const qidRegionSchema = z.object({
  paperId: z.string().min(1).max(500),
  pageIndex: z.number().int().min(0).max(1000),
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite(),
  height: z.number().finite(),
  baseHint: z.string().max(80).optional(),
  subMode: z.enum(['split', 'merge']).optional(),
  operationId: z.string().max(120).optional(),
});

const qidBatchRegionSchema = z.object({
  pageIndex: z.number().int().min(0).max(1000),
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite(),
  height: z.number().finite(),
  baseHint: z.string().max(80).optional(),
  subMode: z.enum(['split', 'merge']).optional(),
});

const qidBatchSchema = z.object({
  paperId: z.string().min(1).max(500),
  regions: z.array(qidBatchRegionSchema).min(1).max(24),
  operationId: z.string().max(120).optional(),
});

// 第八轮：阅卷助手支持图片/文档附件；允许“仅附件、不写文字”发送（message 可为空），
// 两者都为空时给出中文提示。
const rubricChatSendSchema = z
  .object({
    message: z.string().trim().max(6000),
    samplePaperIds: z.array(z.string().min(1).max(200)).max(50).optional(),
    attachments: assistantAttachmentsInputSchema.optional(),
    /** 第十轮：单次调用停止/暂停操作 ID。 */
    operationId: z.string().max(120).optional(),
  })
  .refine(
    (value) =>
      value.message.length > 0 || (value.attachments?.length ?? 0) > 0,
    { message: '请先输入要讨论的内容，或添加至少一个附件。' },
  );

function broadcast(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send(channel, payload);
    }
  }
}

export function registerWenyanIpc(services: ServiceBundle): void {
  services.wenyan.onJobUpdated((job) => {
    broadcast('wenyan:job-updated', job);
  });

  ipcMain.handle('wenyan:get-state', (_event, projectId) =>
    services.wenyan.getState(projectIdSchema.parse(projectId)),
  );
  ipcMain.handle('wenyan:get-analytics', (_event, projectId) =>
    services.wenyan.getAnalytics(projectIdSchema.parse(projectId)),
  );
  ipcMain.handle('wenyan:save-config', (_event, projectId, payload) =>
    services.wenyan.saveConfig(
      projectIdSchema.parse(projectId),
      configSchema.parse(payload) as unknown as WenyanExamConfigInput,
    ),
  );
  ipcMain.handle('wenyan:generate-rubrics', (_event, projectId, options) =>
    services.wenyan.generateRubrics(
      projectIdSchema.parse(projectId),
      generateRubricsSchema.parse(options) ?? {},
    ),
  );
  ipcMain.handle('wenyan:save-region', (_event, projectId, payload) =>
    services.wenyan.saveRegion(
      projectIdSchema.parse(projectId),
      regionSchema.parse(payload) as WenyanRegionInput,
    ),
  );
  ipcMain.handle(
    'wenyan:delete-region',
    (_event, projectId, regionId, options) =>
      services.wenyan.deleteRegion(
        projectIdSchema.parse(projectId),
        regionIdSchema.parse(regionId),
        deleteRegionOptionsSchema.parse(options),
      ),
  );
  ipcMain.handle('wenyan:apply-regions-to-all', (_event, projectId, payload) =>
    services.wenyan.applyRegionsToAll(
      projectIdSchema.parse(projectId),
      applyRegionsSchema.parse(payload),
    ),
  );
  ipcMain.handle('wenyan:recognize-identity', (_event, projectId, payload) =>
    services.wenyan.recognizeIdentity(
      projectIdSchema.parse(projectId),
      identityRecognizeSchema.parse(payload),
    ),
  );
  ipcMain.handle('wenyan:recognize-identities', (_event, projectId, payload) =>
    services.wenyan.recognizeIdentities(
      projectIdSchema.parse(projectId),
      identityBatchSchema.parse(payload),
    ),
  );
  ipcMain.handle('wenyan:start-grading', (_event, projectId, options) =>
    services.wenyan.startGrading(
      projectIdSchema.parse(projectId),
      startGradingSchema.parse(options) ?? {},
    ),
  );
  ipcMain.handle('wenyan:start-identity-task', (_event, projectId, input) =>
    services.wenyan.startIdentityTask(
      projectIdSchema.parse(projectId),
      startIdentityTaskSchema.parse(input) ?? {},
    ),
  );
  ipcMain.handle('wenyan:pause-task', (_event, projectId, jobId, options) =>
    services.wenyan.pauseTask(
      projectIdSchema.parse(projectId),
      regionIdSchema.parse(jobId),
      pauseTaskSchema.parse(options) ?? {},
    ),
  );
  ipcMain.handle('wenyan:resume-task', (_event, projectId, jobId, options) =>
    services.wenyan.resumeTask(
      projectIdSchema.parse(projectId),
      regionIdSchema.parse(jobId),
      resumeTaskSchema.parse(options) ?? {},
    ),
  );
  ipcMain.handle('wenyan:get-resume-info', (_event, projectId, jobId) =>
    services.wenyan.getResumeInfo(
      projectIdSchema.parse(projectId),
      regionIdSchema.parse(jobId),
    ),
  );
  ipcMain.handle('wenyan:cancel-grading', (_event, projectId, jobId) =>
    services.wenyan.cancelGrading(
      projectIdSchema.parse(projectId),
      regionIdSchema.parse(jobId),
    ),
  );
  ipcMain.handle('wenyan:save-omr-config', (_event, projectId, payload) =>
    services.wenyan.saveOmrConfig(
      projectIdSchema.parse(projectId),
      omrConfigSchema.parse(payload) as WenyanOmrConfigInput,
    ),
  );
  ipcMain.handle('wenyan:save-align-template', (_event, projectId, payload) =>
    services.wenyan.saveAlignTemplate(
      projectIdSchema.parse(projectId),
      alignTemplateSchema.parse(payload),
    ),
  );
  ipcMain.handle('wenyan:clear-align-template', (_event, projectId) =>
    services.wenyan.clearAlignTemplate(projectIdSchema.parse(projectId)),
  );
  ipcMain.handle('wenyan:locate-omr-boxes', (_event, projectId, payload) =>
    services.wenyan.locateOmrBoxes(
      projectIdSchema.parse(projectId),
      locateBoxesSchema.parse(payload),
    ),
  );
  ipcMain.handle('wenyan:review-omr-answer', (_event, projectId, payload) =>
    services.wenyan.reviewOmrAnswer(
      projectIdSchema.parse(projectId),
      reviewOmrAnswerSchema.parse(payload),
    ),
  );
  ipcMain.handle('wenyan:review-question-score', (_event, projectId, payload) =>
    services.wenyan.reviewQuestionScore(
      projectIdSchema.parse(projectId),
      reviewQuestionScoreSchema.parse(payload),
    ),
  );
  ipcMain.handle('wenyan:generate-error-report', (_event, projectId) =>
    services.wenyan.generateErrorReport(projectIdSchema.parse(projectId)),
  );
  ipcMain.handle(
    'wenyan:export-error-report-markdown',
    (_event, projectId, markdown) =>
      services.wenyan.exportErrorReportMarkdown(
        projectIdSchema.parse(projectId),
        z.string().min(1).max(400000).parse(markdown),
      ),
  );
  ipcMain.handle('wenyan:export-diagnostic-cards-pdf', (_event, projectId) =>
    services.wenyan.exportDiagnosticCardsPdf(projectIdSchema.parse(projectId)),
  );
  ipcMain.handle('wenyan:import-roster', (_event, projectId, payload) =>
    services.wenyan.importRoster(
      projectIdSchema.parse(projectId),
      rosterImportSchema.parse(payload),
    ),
  );
  ipcMain.handle('wenyan:set-roster-state', (_event, projectId, payload) =>
    services.wenyan.setRosterState(
      projectIdSchema.parse(projectId),
      rosterStateSchema.parse(payload),
    ),
  );
  ipcMain.handle(
    'wenyan:rename-roster',
    (_event, projectId, rosterId, name) =>
      services.wenyan.renameRoster(
        projectIdSchema.parse(projectId),
        z.string().min(1).max(64).parse(rosterId),
        z.string().min(1).max(60).parse(name),
      ),
  );
  ipcMain.handle('wenyan:delete-roster', (_event, projectId, rosterId) =>
    services.wenyan.deleteRoster(
      projectIdSchema.parse(projectId),
      z.string().min(1).max(64).parse(rosterId),
    ),
  );
  ipcMain.handle('wenyan:apply-roster', (_event, projectId, payload) =>
    services.wenyan.applyRoster(
      projectIdSchema.parse(projectId),
      rosterApplySchema.parse(payload).choices,
    ),
  );
  ipcMain.handle('wenyan:detect-qids', (_event, projectId, payload) =>
    services.wenyan.detectQuestionNumbers(
      projectIdSchema.parse(projectId),
      qidRegionSchema.parse(payload) as WenyanQidRegionInput,
    ),
  );
  ipcMain.handle('wenyan:detect-qids-batch', (_event, projectId, payload) =>
    services.wenyan.detectQuestionNumbersBatch(
      projectIdSchema.parse(projectId),
      qidBatchSchema.parse(payload),
    ),
  );
  ipcMain.handle('wenyan:get-rubric-chat', (_event, projectId) =>
    services.wenyan.getRubricChat(projectIdSchema.parse(projectId)),
  );
  ipcMain.handle('wenyan:send-rubric-chat', (_event, projectId, payload) =>
    services.wenyan.sendRubricChat(
      projectIdSchema.parse(projectId),
      rubricChatSendSchema.parse(payload),
    ),
  );
  ipcMain.handle('wenyan:clear-rubric-chat', (_event, projectId) =>
    services.wenyan.clearRubricChat(projectIdSchema.parse(projectId)),
  );
  ipcMain.handle('wenyan:generate-reference', (_event, projectId, payload) =>
    services.wenyan.generateReferenceAnswer(
      projectIdSchema.parse(projectId),
      referenceAnswerSchema.parse(payload),
    ),
  );

  // 本地 PaddleOCR-VL-1.8 + llama.cpp 按需下载与运行管理
  const localOcrTargetSchema = z.enum(['all', 'runtime', 'model']).default('all');
  const localOcrSettingsSchema = z.object({
    deviceMode: z.enum(['auto', 'cpu', 'vulkan']).optional(),
    vulkanDevice: z.string().max(40).optional(),
    parallel: z.number().int().min(1).max(4).optional(),
    threads: z.number().int().min(1).max(32).optional(),
  });

  ipcMain.handle('wenyan:local-ocr-status', (_event, includeDevices?: boolean) =>
    getLocalOcrManagerStatus(includeDevices !== false),
  );
  ipcMain.handle('wenyan:local-ocr-download', (_event, target?: unknown) =>
    downloadLocalOcrAssets(localOcrTargetSchema.parse(target ?? 'all')),
  );
  ipcMain.handle('wenyan:local-ocr-cancel', () => cancelLocalOcrDownload());
  ipcMain.handle('wenyan:local-ocr-save-settings', (_event, payload: unknown) =>
    saveLocalOcrManagerSettings(localOcrSettingsSchema.parse(payload)),
  );
  ipcMain.handle('wenyan:local-ocr-stop', () => stopLocalOcrEngine());
  ipcMain.handle('wenyan:local-ocr-remove', (_event, target?: unknown) =>
    removeLocalOcrAssets(localOcrTargetSchema.parse(target ?? 'all')),
  );
  ipcMain.handle('wenyan:local-ocr-import-runtime', async () => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const picked = await dialog.showOpenDialog(win, {
      title: '选择 llama.cpp 压缩包（.zip）或 llama-server.exe',
      properties: ['openFile'],
      filters: [
        { name: 'llama.cpp 引擎包或可执行文件', extensions: ['zip', 'exe'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (picked.canceled || !picked.filePaths.length) {
      return { canceled: true, status: getLocalOcrManagerStatus(false) };
    }
    const status = await importLocalOcrRuntime(picked.filePaths[0]);
    return { canceled: false, status };
  });
  ipcMain.handle('wenyan:local-ocr-import-model', async () => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const picked = await dialog.showOpenDialog(win, {
      title: '选择包含 PaddleOCR-VL-1.8-GGUF 权重文件的目录',
      properties: ['openDirectory'],
    });
    if (picked.canceled || !picked.filePaths.length) {
      return { canceled: true, status: getLocalOcrManagerStatus(false) };
    }
    const status = await importLocalOcrModelDir(picked.filePaths[0]);
    return { canceled: false, status };
  });
}
