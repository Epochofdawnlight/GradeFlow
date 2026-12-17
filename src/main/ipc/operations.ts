import { ipcMain } from 'electron';
import { operationRegistry } from '@main/services/operationRegistry';

/** 第十轮：单次模型调用的暂停/停止（按渲染层生成的 operationId 中止）。 */
export function registerOperationsIpc(): void {
  ipcMain.handle('operations:cancel', (_event, operationId: unknown) =>
    operationRegistry.cancel(String(operationId ?? '')),
  );
  ipcMain.handle('operations:cancel-all', () => operationRegistry.cancelAll());
}
