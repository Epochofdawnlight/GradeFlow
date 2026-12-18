import {
  Menu,
  app,
  BrowserWindow,
  nativeTheme,
  net,
  protocol,
  safeStorage,
} from 'electron';
import type { MenuItemConstructorOptions } from 'electron';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerIpcHandlers } from './ipc';
import { registerAgentIpc } from './ipc/agent';
import { GlobalAgentService } from './agent/globalAgentService';
import { executeGradeflowAction } from './agent/gradeflowActions';
import { LocalCliBridge } from './agent/localCliBridge';
import { createMainWindow } from './windows/mainWindow';
import { AppService } from './services/appService';
import { LlmUsageService } from './services/llmUsageService';
import { ProjectService } from './services/projectService';
import { PromptMemoryService } from './services/promptMemoryService';
import { RuntimeLogService } from './services/runtimeLogService';
import { TaskManager } from './services/taskManager';
import { getDatabase } from './database/client';
import { LlmClient } from './llm/llmClient';
import { ModelCallTracker } from './llm/modelCallTracker';
import { ModelCenterService } from './llm/modelCenterService';
import { ModelMonitorService } from './llm/modelMonitorService';
import { ModelRegistry } from './llm/registry';
import { SecretStore } from './llm/secrets';
import { RuntimeTracker } from './llm/runtimeTracker';
import { StrataStatusService } from './llm/strataStatusService';
import { getWenyanCore, shutdownWenyanCore } from './wenyan/coreBridge';
import {
  createWenyanTransport,
  setWenyanTransport,
} from './wenyan/llmTransport';
import { WenyanService } from './wenyan/wenyanService';

let mainWindow: BrowserWindow | null = null;
let modelStatusService: StrataStatusService | null = null;
let wenyanService: WenyanService | null = null;
let cliBridge: LocalCliBridge | null = null;
const ALLOWED_IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.bmp',
  '.gif',
  '.tif',
  '.tiff',
  '.svg',
]);

function registerLocalFileProtocol(): void {
  protocol.handle('local-file', (request) => {
    const targetPath = new URL(request.url).searchParams.get('path');

    if (!targetPath) {
      return new Response('Missing path', { status: 400 });
    }

    const extension = path.extname(targetPath).toLowerCase();
    if (!ALLOWED_IMAGE_EXTENSIONS.has(extension)) {
      return new Response('Unsupported file type', { status: 403 });
    }

    return net.fetch(pathToFileURL(targetPath).toString());
  });
}

function createMinimalMacosMenu(): Menu {
  const template: MenuItemConstructorOptions[] = [
    { role: 'appMenu' },
    { role: 'fileMenu' },
    {
      role: 'editMenu',
    },
    {
      role: 'windowMenu',
    },
  ];

  return Menu.buildFromTemplate(template);
}

function resolveAppIconPath(): string | null {
  const candidatePaths = [
    // Packaged: extraResources copies the historical NeuroMark mark to resources/icon.png.
    ...(process.resourcesPath
      ? [path.join(process.resourcesPath, 'icon.png')]
      : []),
    path.join(app.getAppPath(), 'build/icons/512x512.png'),
    path.join(process.cwd(), 'build/icons/512x512.png'),
  ];

  return (
    candidatePaths.find((candidatePath) => existsSync(candidatePath)) ?? null
  );
}

function applyPlatformChrome(): void {
  const iconPath = resolveAppIconPath();

  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(createMinimalMacosMenu());

    if (iconPath) {
      app.dock?.setIcon(iconPath);
    }

    return;
  }

  Menu.setApplicationMenu(null);
}

async function bootstrap(): Promise<void> {
  const runtimeLogs = new RuntimeLogService();
  runtimeLogs.install();
  if (!app.isPackaged) {
    runtimeLogs.enable();
  }
  const projects = new ProjectService();
  const llmUsage = new LlmUsageService();
  const registry = new ModelRegistry(
    getDatabase(),
    new SecretStore(safeStorage),
  );
  registry.migrateLegacySettings();
  const runtimeTracker = new RuntimeTracker();
  // Round 7: every app model call (complete + Wenyan bridge attempts) is
  // tracked in memory for the model monitor; failures/cancellations release.
  const callTracker = new ModelCallTracker();
  const llmClient = new LlmClient(registry, {
    runtimeTracker,
    usageRecorder: llmUsage,
    callTracker,
  });
  const models = new ModelCenterService(registry, llmClient);
  const modelStatus = new StrataStatusService(registry, runtimeTracker);
  const modelMonitor = new ModelMonitorService(registry, callTracker);
  const wenyanCore = getWenyanCore();
  setWenyanTransport(
    createWenyanTransport(llmClient, wenyanCore.llm.LlmError, {
      repairJson: (text) =>
        wenyanCore.llm.extractJson?.(text, { repairBareQuotes: true }) ??
        null,
    }),
  );
  const tasks = new TaskManager(projects);
  const wenyan = new WenyanService(projects, registry, runtimeTracker, llmClient);
  const promptMemory = new PromptMemoryService(registry, llmClient);
  modelStatusService = modelStatus;
  wenyanService = wenyan;
  const appService = new AppService(() => mainWindow);

  await projects.ensureSeedData();
  await wenyan.recoverInterruptedJobs();

  const services = {
    app: appService,
    projects,
    models,
    modelStatus,
    modelMonitor,
    llmUsage,
    tasks,
    runtimeLogs,
    wenyan,
    promptMemory,
  };

  // 无头 CLI 模式：不创建窗口，执行单条 Action 输出 JSON 到 stdout 后直接退出
  const isHeadlessCli = process.argv.includes('--headless-cli');
  if (isHeadlessCli) {
    const argsFileFlag = process.argv.find((a) => a.startsWith('--args-file='));
    try {
      const payload = argsFileFlag
        ? (JSON.parse(readFileSync(argsFileFlag.slice('--args-file='.length), 'utf8')) as {
            action: string;
            args?: Record<string, unknown>;
            allowDestructive?: boolean;
          })
        : { action: '', args: {}, allowDestructive: false };
      const result = await executeGradeflowAction(
        services,
        String(payload.action || ''),
        payload.args ?? {},
        { allowDestructive: Boolean(payload.allowDestructive) },
      );
      process.stdout.write(`${JSON.stringify(result)}\n`);
      app.exit(result.ok ? 0 : result.error?.code === 'APPROVAL_REQUIRED' ? 4 : 1);
    } catch (error) {
      process.stdout.write(
        `${JSON.stringify({
          ok: false,
          error: {
            code: 'HEADLESS_ERROR',
            message: error instanceof Error ? error.message : String(error),
          },
        })}\n`,
      );
      app.exit(1);
    }
    return;
  }

  const agentService = new GlobalAgentService(services, registry, llmClient);
  registerIpcHandlers(services);
  registerAgentIpc(services, agentService);

  cliBridge = new LocalCliBridge(
    services,
    app.getPath('userData'),
    app.getVersion(),
  );
  await cliBridge.start().catch(() => undefined);

  mainWindow = await createMainWindow(resolveAppIconPath() ?? undefined);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  modelStatus.start();
}

/**
 * 品牌：阅流（GradeFlow）。内部数据库文件名/历史环境变量保持兼容。
 * 数据目录：老用户已有 `%APPDATA%/NeuroMark/neuromark.db` 时继续沿用旧目录（数据不丢）；
 * 新用户使用 `%APPDATA%/阅流`；E2E 仍可用 NEUROMARK_USER_DATA_DIR（或 GRADEFLOW_USER_DATA_DIR）覆盖。
 */
function resolveUserDataDir(): string {
  const override =
    process.env.GRADEFLOW_USER_DATA_DIR ?? process.env.NEUROMARK_USER_DATA_DIR;
  if (override) {
    return path.resolve(override);
  }
  const appData = app.getPath('appData');
  const legacyDir = path.join(appData, 'NeuroMark');
  const newDir = path.join(appData, '阅流');
  const legacyDb = path.join(legacyDir, 'neuromark.db');
  const newDb = path.join(newDir, 'neuromark.db');
  if (existsSync(legacyDb) && !existsSync(newDb)) {
    return legacyDir;
  }
  return newDir;
}

app.setName('阅流');
app.setAppUserModelId('cn.bit-helper.gradeflow');
app.setPath('userData', resolveUserDataDir());

nativeTheme.themeSource = 'light';

app.whenReady().then(async () => {
  applyPlatformChrome();
  registerLocalFileProtocol();
  await bootstrap();
});

app.on('activate', async () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    mainWindow = await createMainWindow(resolveAppIconPath() ?? undefined);
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  void cliBridge?.stop();
  modelStatusService?.stop();
  wenyanService?.shutdown();
  setWenyanTransport(null);
  shutdownWenyanCore();
});
