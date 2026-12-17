import {
  app,
  BrowserWindow,
  dialog,
  shell,
  type OpenDialogOptions,
} from 'electron';
import { join } from 'node:path';
import type {
  AppAboutInfo,
  AppFeedbackInfo,
  AppFeedbackOpenResult,
  AppUpdateResult,
} from '@preload/contracts';
import {
  checkForUpdates,
  getAboutInfo,
  getFeedbackInfo,
  getGradeFlowLinks,
} from '@main/services/aboutService';

export class AppService {
  constructor(private readonly getParentWindow: () => BrowserWindow | null) {}

  getDefaultProjectBasePath(): string {
    return join(app.getPath('documents'), '阅流项目');
  }

  // ---- 第九轮：关于本程序 / 检查更新 / 提交反馈 --------------------------
  getAboutInfo(): AppAboutInfo {
    return getAboutInfo(app.getVersion(), getGradeFlowLinks());
  }

  async checkForUpdates(): Promise<AppUpdateResult> {
    return checkForUpdates({ currentVersion: app.getVersion() });
  }

  getFeedbackInfo(): AppFeedbackInfo {
    return getFeedbackInfo(getGradeFlowLinks());
  }

  async openFeedback(): Promise<AppFeedbackOpenResult> {
    const info = getFeedbackInfo(getGradeFlowLinks());
    if (!info.configured || !info.url) {
      return { opened: false, message: info.message };
    }
    await shell.openExternal(info.url);
    return { opened: true, message: '已打开反馈页面。' };
  }

  setMainWindowTitle(title: string): void {
    const parentWindow = this.getParentWindow();
    if (!parentWindow || parentWindow.isDestroyed()) {
      return;
    }

    const normalizedTitle = title.trim() || app.getName();
    parentWindow.setTitle(normalizedTitle);
  }

  async selectDirectory(): Promise<string | null> {
    const options: OpenDialogOptions = {
      title: '选择项目保存目录',
      properties: ['openDirectory', 'createDirectory'],
    };
    const parent = this.getParentWindow();
    const result = parent
      ? await dialog.showOpenDialog(parent, options)
      : await dialog.showOpenDialog(options);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  }

  async selectExportDirectory(): Promise<string | null> {
    const options: OpenDialogOptions = {
      title: '选择导出目录',
      properties: ['openDirectory', 'createDirectory'],
    };
    const parent = this.getParentWindow();
    const result = parent
      ? await dialog.showOpenDialog(parent, options)
      : await dialog.showOpenDialog(options);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  }

  async selectImages(): Promise<string[]> {
    // 仅 E2E：环境变量提供文件路径，绕过系统文件对话框（不设置时行为不变）。
    const e2eFiles =
      process.env.NEUROMARK_E2E_SELECT_FILES ??
      process.env.GRADEFLOW_E2E_SELECT_FILES;
    if (e2eFiles) {
      try {
        const parsed = JSON.parse(e2eFiles) as unknown;
        if (Array.isArray(parsed)) {
          return parsed.filter(
            (item): item is string =>
              typeof item === 'string' && item.trim().length > 0,
          );
        }
      } catch {
        // 环境变量不是 JSON 数组时忽略，继续走正常对话框。
      }
    }
    const options: OpenDialogOptions = {
      title: '选择试卷图片或 PDF',
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: '图片与 PDF',
          extensions: [
            'png',
            'jpg',
            'jpeg',
            'webp',
            'bmp',
            'tif',
            'tiff',
            'svg',
            'pdf',
          ],
        },
      ],
    };
    const parent = this.getParentWindow();
    const result = parent
      ? await dialog.showOpenDialog(parent, options)
      : await dialog.showOpenDialog(options);

    return result.canceled ? [] : result.filePaths;
  }

  async selectPaperImageDirectory(): Promise<string | null> {
    const options: OpenDialogOptions = {
      title: '选择试卷图片或 PDF 目录',
      properties: ['openDirectory'],
    };
    const parent = this.getParentWindow();
    const result = parent
      ? await dialog.showOpenDialog(parent, options)
      : await dialog.showOpenDialog(options);

    return result.canceled ? null : (result.filePaths[0] ?? null);
  }

  async selectJsonSavePath(defaultFileName: string): Promise<string | null> {
    const parent = this.getParentWindow();
    const result = parent
      ? await dialog.showSaveDialog(parent, {
          title: '导出 JSON 文件',
          defaultPath: defaultFileName,
          filters: [
            { name: 'JSON 文件', extensions: ['json'] },
            { name: '所有文件', extensions: ['*'] },
          ],
        })
      : await dialog.showSaveDialog({
          title: '导出 JSON 文件',
          defaultPath: defaultFileName,
          filters: [
            { name: 'JSON 文件', extensions: ['json'] },
            { name: '所有文件', extensions: ['*'] },
          ],
        });

    return result.canceled ? null : (result.filePath ?? null);
  }

  async selectExcelSavePath(defaultFileName: string): Promise<string | null> {
    const safeFileName = normalizeExcelFileName(defaultFileName);
    const parent = this.getParentWindow();
    const result = parent
      ? await dialog.showSaveDialog(parent, {
          title: '导出 Excel 文件',
          defaultPath: safeFileName,
          filters: [
            { name: 'Excel 文件', extensions: ['xlsx'] },
            { name: '所有文件', extensions: ['*'] },
          ],
        })
      : await dialog.showSaveDialog({
          title: '导出 Excel 文件',
          defaultPath: safeFileName,
          filters: [
            { name: 'Excel 文件', extensions: ['xlsx'] },
            { name: '所有文件', extensions: ['*'] },
          ],
        });

    return result.canceled ? null : (result.filePath ?? null);
  }

  async openPath(targetPath: string): Promise<void> {
    await shell.openPath(targetPath);
  }

  /** 仅允许 http(s) 链接，避免把任意本地路径/协议交给系统浏览器。 */
  async openExternal(url: string): Promise<boolean> {
    const raw = String(url ?? '').trim();
    if (!raw) {
      return false;
    }
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    await shell.openExternal(parsed.toString());
    return true;
  }

  openDevTools(): void {
    const parentWindow = this.getParentWindow();
    if (!parentWindow || parentWindow.isDestroyed()) {
      return;
    }

    parentWindow.webContents.openDevTools({ mode: 'detach' });
  }
}

function normalizeExcelFileName(targetPath: string): string {
  const trimmed = targetPath.trim();
  if (!trimmed) {
    throw new Error('Excel 保存路径不能为空。');
  }

  return trimmed.toLowerCase().endsWith('.xlsx') ? trimmed : `${trimmed}.xlsx`;
}
