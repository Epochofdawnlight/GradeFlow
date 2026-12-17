import { app, ipcMain } from 'electron';
import { z } from 'zod';
import type {
  AppSettingsInput,
  PromptMemoryChatInput,
  PromptMemoryDocumentInput,
} from '@preload/contracts';
import type { ServiceBundle } from '@main/services/types';
import {
  getAppSettings,
  saveAppSettings,
} from '@main/services/appSettingsService';
import { assistantAttachmentsInputSchema } from '@main/wenyan/assistantAttachments';

const appSettingsSchema = z
  .object({
    appearance: z
      .object({
        accent: z.enum(['teal', 'ocean', 'indigo', 'rose', 'violet']).optional(),
        radius: z.enum(['standard', 'round']).optional(),
        surface: z.enum(['glass', 'plain']).optional(),
        motion: z.enum(['standard', 'reduced']).optional(),
        // 第七轮：自定义背景图片（data URL，压缩后通常 <1.8M 字符）与遮罩 0..0.9。
        backgroundImage: z.string().max(3_000_000).optional(),
        backgroundDim: z.number().finite().min(0).max(0.9).optional(),
      })
      .optional(),
    analytics: z
      .object({
        passLine: z.number().finite().min(0).max(1).optional(),
        excellentLine: z.number().finite().min(0).max(1).optional(),
      })
      .optional(),
  })
  .strict();

// 提示词管理（长期记忆）：范围/长度校验放在 service 里做（返回中文错误），
// 这里只做 IPC 入参的轻量类型校验。
const promptMemoryDocumentSchema = z.object({
  id: z.string().optional(),
  title: z.string(),
  content: z.string(),
  enabled: z.boolean().optional(),
});
const promptMemoryChatSchema = z.object({
  message: z.string(),
  // 第八轮：阅卷助手（长期记忆管理）同样接受图片/文档附件；空消息 + 附件在
  // service 里放行，两者都空时由 service 返回中文错误。
  attachments: assistantAttachmentsInputSchema.optional(),
  /** 第十轮：单次调用停止/暂停操作 ID。 */
  operationId: z.string().max(120).optional(),
});
const promptMemoryIdSchema = z.string();

export function registerAppIpc(services: ServiceBundle): void {
  ipcMain.handle('app:get-version', () => app.getVersion());
  ipcMain.handle('app:get-settings', () => getAppSettings());
  ipcMain.handle('app:save-settings', (_event, payload) =>
    saveAppSettings(appSettingsSchema.parse(payload) as AppSettingsInput),
  );
  // 第九轮：关于本程序 / 检查更新 / 提交反馈。
  ipcMain.handle('app:get-about-info', () => services.app.getAboutInfo());
  ipcMain.handle('app:check-for-updates', () =>
    services.app.checkForUpdates(),
  );
  ipcMain.handle('app:get-feedback-info', () =>
    services.app.getFeedbackInfo(),
  );
  ipcMain.handle('app:open-feedback', () => services.app.openFeedback());
  // 提示词管理：长期阅卷记忆（app_settings key=prompt-memory）与记忆助手。
  ipcMain.handle('app:get-prompt-memory', () =>
    services.promptMemory.getState(),
  );
  ipcMain.handle('app:save-prompt-memory-document', (_event, payload) =>
    services.promptMemory.saveDocument(
      promptMemoryDocumentSchema.parse(payload) as PromptMemoryDocumentInput,
    ),
  );
  ipcMain.handle('app:delete-prompt-memory-document', (_event, id) =>
    services.promptMemory.deleteDocument(promptMemoryIdSchema.parse(id)),
  );
  ipcMain.handle('app:clear-prompt-memory-messages', () =>
    services.promptMemory.clearMessages(),
  );
  ipcMain.handle('app:send-prompt-memory-chat', (_event, payload) =>
    services.promptMemory.sendChat(
      promptMemoryChatSchema.parse(payload) as PromptMemoryChatInput,
    ),
  );
  ipcMain.handle('app:get-default-project-base-path', () =>
    services.app.getDefaultProjectBasePath(),
  );
  ipcMain.handle('app:set-main-window-title', (_event, title: string) =>
    services.app.setMainWindowTitle(title),
  );
  ipcMain.handle('app:select-directory', () => services.app.selectDirectory());
  ipcMain.handle('app:select-export-directory', () =>
    services.app.selectExportDirectory(),
  );
  ipcMain.handle('app:select-images', () => services.app.selectImages());
  ipcMain.handle('app:select-paper-image-directory', () =>
    services.app.selectPaperImageDirectory(),
  );
  ipcMain.handle(
    'app:select-json-save-path',
    (_event, defaultFileName: string) =>
      services.app.selectJsonSavePath(defaultFileName),
  );
  ipcMain.handle(
    'app:select-excel-save-path',
    (_event, defaultFileName: string) =>
      services.app.selectExcelSavePath(defaultFileName),
  );
  ipcMain.handle('app:open-path', (_event, targetPath: string) =>
    services.app.openPath(targetPath),
  );
  ipcMain.handle('app:open-external', (_event, url: string) =>
    services.app.openExternal(url),
  );
  ipcMain.handle('app:open-devtools', () => services.app.openDevTools());
  ipcMain.handle('app:enable-debug-panel', () => services.runtimeLogs.enable());
  ipcMain.handle('app:get-debug-logs', () =>
    services.runtimeLogs.getSnapshot(),
  );
}
