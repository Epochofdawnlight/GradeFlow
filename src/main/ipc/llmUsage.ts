import { ipcMain } from 'electron';
import type { ServiceBundle } from '@main/services/types';

/**
 * Usage & cost IPC. Pricing is no longer a global setting: it lives on each
 * provider (`model_providers.pricing_json`) and is saved through
 * `models:save-provider`. The legacy `llm-usage:save-pricing` handler is gone;
 * old `settings.pricing_*` columns are kept as historical data only.
 */
export function registerLlmUsageIpc(services: ServiceBundle): void {
  ipcMain.handle('llm-usage:get-summary', () => services.llmUsage.getSummary());
  ipcMain.handle('llm-usage:get-record-page', (_event, page?: number, pageSize?: number) =>
    services.llmUsage.getRecordPage(page, pageSize),
  );
}
