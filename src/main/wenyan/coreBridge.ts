import { app } from 'electron';
import fs from 'fs-extra';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

type WenyanLlmErrorCtor = new (
  code: string,
  message: string,
  details?: Record<string, unknown>,
) => Error;

type WenyanCore = {
  version: string;
  upstreamCommit: string;
  shutdown: () => void;
  llm: {
    LlmError: WenyanLlmErrorCtor;
    extractJson?: (
      text: string,
      options?: { repairBareQuotes?: boolean },
    ) => unknown;
  };
  [key: string]: unknown;
};

let core: WenyanCore | null = null;

function resolveProjectRoot(): string {
  const candidates = [
    process.env.WENYAN_REPO_ROOT,
    app.getAppPath(),
    process.cwd(),
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    const normalized = path.resolve(candidate);
    if (fs.existsSync(path.join(normalized, 'packages', 'wenyan-core', 'index.cjs'))) {
      return normalized;
    }
  }

  return path.resolve(app.getAppPath());
}

function resolveCoreEntry(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'wenyan-core', 'index.cjs');
  }

  return path.join(resolveProjectRoot(), 'packages', 'wenyan-core', 'index.cjs');
}

function prepareRuntimeDirectories(): void {
  const runtimeRoot = path.join(app.getPath('userData'), 'wenyan');
  const templateDir = path.join(runtimeRoot, 'templates');
  const tempDir = path.join(runtimeRoot, 'temp');
  fs.mkdirpSync(templateDir);
  // Clean stale PyInstaller _MEI* directories left by a previous crash/kill.
  fs.emptyDirSync(tempDir);

  process.env.WENYAN_TEMPLATE_DIR = templateDir;
  // The PyInstaller one-file sidecars fail to unpack in the shared Windows user
  // Temp directory on some machines. Give every child a clean, app-owned temp
  // directory instead of requiring the end user to edit Windows environment
  // variables. This is set before any wenyan module is required.
  process.env.TEMP = tempDir;
  process.env.TMP = tempDir;

  const localOcrDir = path.join(app.getPath('userData'), 'local-ocr');
  fs.mkdirpSync(localOcrDir);
  process.env.WENYAN_LOCAL_OCR_DIR = localOcrDir;

  if (!app.isPackaged) {
    const projectRoot = resolveProjectRoot();
    process.env.WENYAN_ALIGN_EXE = path.join(
      projectRoot,
      'vendor',
      'align',
      'align_engine.exe',
    );
  }
}

export function getWenyanCore(): WenyanCore {
  if (core) {
    return core;
  }

  prepareRuntimeDirectories();
  const entry = resolveCoreEntry();
  if (!fs.existsSync(entry)) {
    throw new Error(`未找到阅流内核入口：${entry}`);
  }
  core = require(entry) as WenyanCore;
  return core;
}

export function shutdownWenyanCore(): void {
  core?.shutdown();
}
