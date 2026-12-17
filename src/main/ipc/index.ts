import type { ServiceBundle } from '@main/services/types';
import { registerAppIpc } from './app';
import { registerLlmUsageIpc } from './llmUsage';
import { registerModelsIpc } from './models';
import { registerOperationsIpc } from './operations';
import { registerProjectIpc } from './projects';
import { registerResultsIpc } from './results';
import { registerScanIpc } from './scan';
import { registerTasksIpc } from './tasks';
import { registerWenyanIpc } from './wenyan';

export function registerIpcHandlers(services: ServiceBundle): void {
  registerAppIpc(services);
  registerProjectIpc(services);
  registerScanIpc(services);
  registerResultsIpc(services);
  registerLlmUsageIpc(services);
  registerTasksIpc(services);
  registerModelsIpc(services);
  registerOperationsIpc();
  registerWenyanIpc(services);
}
