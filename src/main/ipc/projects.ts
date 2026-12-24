import { BrowserWindow, ipcMain } from 'electron';
import { z } from 'zod';
import type {
  CreateProjectInput,
  ProjectSettings,
  ScanImportCommitInput,
  ScanImportPreviewInput,
} from '@preload/contracts';
import {
  exportProjectBundle,
  importProjectBundle,
} from '../services/projectBundleService';
import type { ServiceBundle } from '@main/services/types';

const createProjectSchema = z.object({
  name: z.string().min(1),
  basePath: z.string().min(1),
  gradingConcurrency: z.number().int().min(1).optional(),
  drawRegions: z.boolean().optional(),
  defaultImageDetail: z.enum(['low', 'high', 'auto']).optional(),
  enableScanPostProcess: z.boolean().optional(),
  skipScanProcessing: z.boolean().optional(),
  scanMarginRatio: z.number().finite().min(1).optional(),
});

const projectNameSchema = z.string().trim().min(1);

const projectSettingsSchema = z.object({
  gradingConcurrency: z.number().int().min(1),
  drawRegions: z.boolean(),
  defaultImageDetail: z.enum(['low', 'high', 'auto']),
  enableScanPostProcess: z.boolean(),
  skipScanProcessing: z.boolean(),
  scanMarginRatio: z.number().finite().min(1),
  studentRoster: z
    .object({
      rawText: z.string(),
      columnFields: z.array(
        z.enum(['studentId', 'name', 'className', 'ignore']),
      ),
      entries: z.array(
        z.object({
          id: z.string().min(1),
          className: z.string(),
          studentId: z.string(),
          name: z.string(),
        }),
      ),
    })
    .nullable(),
  previewDisplayOptions: z
    .object({
      showQuestionTags: z.boolean(),
      showQuestionBoxes: z.boolean(),
      showQuestionScores: z.boolean(),
    })
    .optional(),
  // 第九轮：统计口径改为每项目单独设置，仅保留及格线 / 优秀线（与 WenyanAnalyticsThresholds 对齐）。
  // 旧数据里可能残留的 weakThreshold/minQuestions 不参与校验（strip 掉）。
  analytics: z
    .object({
      passLine: z.number().finite().min(0).max(1),
      excellentLine: z.number().finite().min(0).max(1),
    })
    .optional(),
});

// 第九轮：批量扫描导入。范围/页序/每份页数的中文错误由 batchImportService 统一给出；
// zod 只约束结构（数组非空由服务层给出中文提示）。
const scanImportFilePathsSchema = z
  .array(z.string().min(1))
  .min(1, '请至少选择一个要导入的文件。');

const scanImportOptionsSchema = z.object({
  pagesPerPaper: z.number().int().min(1).max(20),
  order: z.enum(['student-major', 'page-major']),
  scope: z.enum(['per-file', 'combined']),
});

const scanImportPageRefSchema = z.object({
  sourceIndex: z.number().int().min(0),
  pageInSource: z.number().int().min(0),
});

const scanImportGroupSchema = z.object({
  paperCode: z.string().max(200).optional(),
  pages: z.array(scanImportPageRefSchema),
});

const scanImportPreviewSchema = z.object({
  filePaths: scanImportFilePathsSchema,
  options: scanImportOptionsSchema,
});

const scanImportCommitSchema = z.object({
  filePaths: scanImportFilePathsSchema,
  groups: z.array(scanImportGroupSchema),
  options: scanImportOptionsSchema.optional(),
});

export function registerProjectIpc(services: ServiceBundle): void {
  ipcMain.handle('projects:list', () => services.projects.listProjects());
  services.projects.onUpdated((projects) => {
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send('projects:updated', projects);
    }
  });
  ipcMain.handle(
    'projects:validate-create',
    (_event, payload: Pick<CreateProjectInput, 'name' | 'basePath'>) =>
      services.projects.validateCreateProject(
        createProjectSchema.parse(payload),
      ),
  );
  ipcMain.handle('projects:get-detail', (_event, projectId: string) =>
    services.projects.getProjectDetail(projectId),
  );
  ipcMain.handle('projects:delete', (_event, projectId: string) =>
    services.tasks.deleteProject(projectId),
  );
  ipcMain.handle(
    'projects:export-bundle',
    (_event, projectId: string, options?: { includePapers?: boolean }) =>
      exportProjectBundle(services.projects, projectId, {
        includePapers: options?.includePapers !== false,
      }),
  );
  ipcMain.handle('projects:import-bundle', () =>
    importProjectBundle(services.projects),
  );
  ipcMain.handle(
    'projects:remove-paper',
    (_event, projectId: string, paperId: string) =>
      services.projects.removePaper(projectId, paperId),
  );
  ipcMain.handle('projects:create', (_event, payload: CreateProjectInput) =>
    services.projects.createProject(createProjectSchema.parse(payload)),
  );
  ipcMain.handle(
    'projects:update-name',
    (_event, projectId: string, name: string) =>
      services.projects.updateProjectName(
        projectId,
        projectNameSchema.parse(name),
      ),
  );
  ipcMain.handle(
    'projects:import-original-images',
    (_event, projectId: string, filePaths: string[]) =>
      services.projects.importOriginalImages(projectId, filePaths),
  );
  ipcMain.handle(
    'projects:import-original-image-directory',
    (_event, projectId: string, directoryPath: string) =>
      services.projects.importOriginalImageDirectory(projectId, directoryPath),
  );
  ipcMain.handle(
    'projects:preview-import',
    (_event, projectId: string, payload: ScanImportPreviewInput) =>
      services.projects.previewImport(
        projectId,
        scanImportPreviewSchema.parse(payload),
      ),
  );
  ipcMain.handle(
    'projects:commit-import',
    (_event, projectId: string, payload: ScanImportCommitInput) =>
      services.projects.commitImport(
        projectId,
        scanImportCommitSchema.parse(payload),
      ),
  );
  ipcMain.handle(
    'projects:update-settings',
    (_event, projectId: string, settings: ProjectSettings) =>
      services.projects.updateProjectSettings(
        projectId,
        projectSettingsSchema.parse(settings),
      ),
  );
}
