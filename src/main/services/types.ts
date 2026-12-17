import type { App } from 'electron';
import type { BrowserWindow } from 'electron';
import type { NeuromarkApi } from '@preload/contracts';
import type { AppService } from './appService';
import type { ProjectService } from './projectService';
import type { PromptMemoryService } from './promptMemoryService';
import type { LlmUsageService } from './llmUsageService';
import type { RuntimeLogService } from './runtimeLogService';
import type { TaskManager } from './taskManager';
import type { ModelCenterService } from '@main/llm/modelCenterService';
import type { ModelMonitorService } from '@main/llm/modelMonitorService';
import type { StrataStatusService } from '@main/llm/strataStatusService';
import type { WenyanService } from '@main/wenyan/wenyanService';

export interface ServiceBundle {
  app: AppService;
  projects: ProjectService;
  models: ModelCenterService;
  modelStatus: StrataStatusService;
  /** 模型实时监控：应用内调用追踪 + 本机 Strata 网关 /metrics。 */
  modelMonitor: ModelMonitorService;
  llmUsage: LlmUsageService;
  tasks: TaskManager;
  runtimeLogs: RuntimeLogService;
  wenyan: WenyanService;
  /** 提示词管理：长期阅卷记忆（Markdown 文档）与记忆助手。 */
  promptMemory: PromptMemoryService;
}

export interface WindowRefs {
  getMainWindow: () => BrowserWindow | null;
}

export interface RuntimeContext {
  app: App;
}

export type IpcApi = NeuromarkApi;
