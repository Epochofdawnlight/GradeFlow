import { BrowserWindow, ipcMain } from 'electron';
import { z } from 'zod';
import type { ServiceBundle } from '@main/services/types';

// Round 8: `token` (default) or `electricity` (local models). Token fields are
// required in token mode (legacy shape) and optional in electricity mode, where
// they are normalized to 0 and the registry validates electricity price/power
// (> 0, <= caps) with readable Chinese errors.
const tokenPricingSchema = z.object({
  currency: z.enum(['CNY', 'USD']),
  mode: z.literal('token').optional(),
  inputPerMillion: z.number().min(0).max(1_000_000),
  outputPerMillion: z.number().min(0).max(1_000_000),
  cacheReadPerMillion: z.number().min(0).max(1_000_000),
  cacheWritePerMillion: z.number().min(0).max(1_000_000),
  reasoningPerMillion: z.number().min(0).max(1_000_000),
});

const electricityPricingSchema = z.object({
  currency: z.enum(['CNY', 'USD']),
  mode: z.literal('electricity'),
  inputPerMillion: z.number().min(0).max(1_000_000).optional(),
  outputPerMillion: z.number().min(0).max(1_000_000).optional(),
  cacheReadPerMillion: z.number().min(0).max(1_000_000).optional(),
  cacheWritePerMillion: z.number().min(0).max(1_000_000).optional(),
  reasoningPerMillion: z.number().min(0).max(1_000_000).optional(),
  electricityPerKwh: z.number().min(0).max(1000),
  averagePowerW: z.number().min(0).max(100_000),
});

const pricingSchema = z
  .union([tokenPricingSchema, electricityPricingSchema])
  .transform((value) => {
    if (value.mode === 'electricity') {
      return {
        currency: value.currency,
        mode: 'electricity' as const,
        inputPerMillion: value.inputPerMillion ?? 0,
        outputPerMillion: value.outputPerMillion ?? 0,
        cacheReadPerMillion: value.cacheReadPerMillion ?? 0,
        cacheWritePerMillion: value.cacheWritePerMillion ?? 0,
        reasoningPerMillion: value.reasoningPerMillion ?? 0,
        electricityPerKwh: value.electricityPerKwh,
        averagePowerW: value.averagePowerW,
      };
    }
    return {
      currency: value.currency,
      ...(value.mode === 'token' ? { mode: 'token' as const } : {}),
      inputPerMillion: value.inputPerMillion,
      outputPerMillion: value.outputPerMillion,
      cacheReadPerMillion: value.cacheReadPerMillion,
      cacheWritePerMillion: value.cacheWritePerMillion,
      reasoningPerMillion: value.reasoningPerMillion,
    };
  });

const providerSchema = z.object({
  id: z.string().min(1).max(120).optional(),
  name: z.string().trim().min(1).max(80),
  protocol: z.enum(['openai-compatible', 'strata']),
  baseUrl: z.string().trim().min(1).max(1000),
  authType: z.enum(['bearer', 'x-api-key', 'none']),
  apiKey: z.string().max(4096).optional(),
  clearApiKey: z.boolean().optional(),
  allowPlaintextSecret: z.boolean().optional(),
  // Plain cost-estimation configuration (not a secret). null/omitted disables
  // estimation for this provider.
  pricing: pricingSchema.nullable().optional(),
});

const profileSchema = z.object({
  id: z.string().min(1).max(120).optional(),
  providerId: z.string().min(1).max(120),
  modelId: z.string().trim().min(1).max(200),
  alias: z.string().trim().min(1).max(80),
  contextLimit: z.number().int().min(1024).max(10_000_000),
  defaultConcurrency: z.number().int().min(1).max(64),
  timeoutMs: z.number().int().min(5000).max(3_600_000),
  supportsVision: z.boolean(),
  reasoningEffort: z.enum(['none', 'low', 'medium', 'high']),
  reasoningBudgetTokens: z.number().int().min(0).max(1_000_000).optional(),
  extraBody: z.record(z.string(), z.unknown()),
});

const roleSchema = z.enum(['grader', 'vision', 'omr_qid', 'rubric_assistant']);
const idSchema = z.string().min(1).max(120);

function broadcast(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send(channel, payload);
    }
  }
}

export function registerModelsIpc(services: ServiceBundle): void {
  services.models.onStateChanged((state) => {
    broadcast('models:state-updated', state);
  });
  services.modelStatus.onStatusesChanged((statuses) => {
    broadcast('models:gateway-statuses-updated', statuses);
  });

  ipcMain.handle('models:get-state', () => services.models.getState());
  ipcMain.handle('models:save-provider', (_event, payload) =>
    services.models.saveProvider(providerSchema.parse(payload)),
  );
  ipcMain.handle('models:delete-provider', (_event, providerId) =>
    services.models.deleteProvider(idSchema.parse(providerId)),
  );
  ipcMain.handle('models:fetch-remote-models', (_event, providerId) =>
    services.models.fetchRemoteModels(idSchema.parse(providerId)),
  );
  ipcMain.handle('models:save-profile', (_event, payload) =>
    services.models.saveProfile(profileSchema.parse(payload)),
  );
  ipcMain.handle('models:delete-profile', (_event, profileId) =>
    services.models.deleteProfile(idSchema.parse(profileId)),
  );
  ipcMain.handle('models:test-profile', (_event, profileId) =>
    services.models.testProfile(idSchema.parse(profileId)),
  );
  ipcMain.handle(
    'models:set-role-binding',
    (_event, role, profileId) =>
      services.models.setRoleBinding(
        roleSchema.parse(role),
        profileId === null ? null : idSchema.parse(profileId),
      ),
  );
  ipcMain.handle('models:get-gateway-statuses', () =>
    services.modelStatus.getLastStatuses(),
  );
  ipcMain.handle('models:refresh-gateway-statuses', () =>
    services.modelStatus.refresh(),
  );
  // Round 7: model monitor snapshot (app calls + local gateway /metrics).
  // Polled by the model center panel; gateway polling is on-demand per read.
  ipcMain.handle('models:get-monitor', () => services.modelMonitor.getSnapshot());
}
