import { app, BrowserWindow } from 'electron';
import { execFile } from 'node:child_process';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { getWenyanCore } from './coreBridge';

const execFileAsync = promisify(execFile);

export interface LocalOcrVulkanDevice {
  id: string;
  name: string;
  totalMiB: number;
  freeMiB: number;
  isIntegrated: boolean;
}

export interface LocalOcrSettings {
  deviceMode: 'auto' | 'cpu' | 'vulkan';
  vulkanDevice: string;
  parallel: number;
  threads: number;
}

export interface LocalOcrDownloadProgress {
  active: boolean;
  target: 'all' | 'runtime' | 'model' | null;
  phase: 'idle' | 'downloading' | 'extracting' | 'verifying' | 'done' | 'error' | 'cancelled';
  currentFile: string;
  fileIndex: number;
  fileCount: number;
  receivedBytes: number;
  totalBytes: number;
  percent: number;
  speedBytesPerSec: number;
  source: string;
  message: string;
  error?: string;
}

export interface LocalOcrStatus {
  rootDir: string;
  runtimeInstalled: boolean;
  modelInstalled: boolean;
  ready: boolean;
  running: boolean;
  port: number;
  activeDevice: string;
  reason: string;
  missing: string[];
  sizes: {
    exe: number;
    model: number;
    mmproj: number;
    template: number;
  };
  settings: LocalOcrSettings;
  devices: LocalOcrVulkanDevice[];
  system: {
    platform: string;
    totalMemBytes: number;
    freeMemBytes: number;
    freeDiskBytes: number;
    cpuCount: number;
  };
  download: LocalOcrDownloadProgress;
  sources: {
    modelRepo: string;
    runtimeTag: string;
    runtimeAsset: string;
  };
  /** 第十四轮：模型中心监控侧栏用（引擎日志路径 + 进程内运行统计）。 */
  logPath?: string;
  stats?: {
    requests: number;
    succeeded: number;
    failed: number;
    active: number;
    totalMs: number;
    lastMs: number;
    lastAt: string;
    lastError: string;
  };
}

const MODELSCOPE_REPO = 'PaddlePaddle/PaddleOCR-VL-1.8-GGUF';
const MODELSCOPE_BASE = `https://modelscope.cn/models/${MODELSCOPE_REPO}/resolve/master`;
const LLAMA_TAG = 'b13373';
const LLAMA_ASSET = 'llama-b13373-bin-win-vulkan-x64.zip';
const LLAMA_GH_URL = `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_TAG}/${LLAMA_ASSET}`;

const RUNTIME_MIRRORS = [
  { name: '国内加速镜像 (gh-proxy)', url: `https://gh-proxy.com/${LLAMA_GH_URL}` },
  { name: 'GitHub 官方直连', url: LLAMA_GH_URL },
];

const MODEL_MANIFEST = [
  {
    name: 'PaddleOCR-VL-1.8-GGUF.gguf',
    expectedBytes: 935_768_736,
    minBytes: 100 * 1024 * 1024,
    urls: [{ name: 'ModelScope 魔搭社区', url: `${MODELSCOPE_BASE}/PaddleOCR-VL-1.8-GGUF.gguf` }],
  },
  {
    name: 'PaddleOCR-VL-1.8-GGUF-mmproj.gguf',
    expectedBytes: 881_770_560,
    minBytes: 100 * 1024 * 1024,
    urls: [{ name: 'ModelScope 魔搭社区', url: `${MODELSCOPE_BASE}/PaddleOCR-VL-1.8-GGUF-mmproj.gguf` }],
  },
  {
    name: 'chat_template.jinja',
    expectedBytes: 1_831,
    minBytes: 100,
    urls: [{ name: 'ModelScope 魔搭社区', url: `${MODELSCOPE_BASE}/chat_template.jinja` }],
  },
];

let activeAbort: AbortController | null = null;
let currentProgress: LocalOcrDownloadProgress = {
  active: false,
  target: null,
  phase: 'idle',
  currentFile: '',
  fileIndex: 0,
  fileCount: 0,
  receivedBytes: 0,
  totalBytes: 0,
  percent: 0,
  speedBytesPerSec: 0,
  source: '',
  message: '',
};

function getOcrLocalCore(): any {
  const core = getWenyanCore();
  return (core as any).ocrLocal;
}

export function getLocalOcrRootDir(): string {
  const dir = path.join(app.getPath('userData'), 'local-ocr');
  fs.mkdirpSync(dir);
  process.env.WENYAN_LOCAL_OCR_DIR = dir;
  return dir;
}

function broadcastProgress(patch: Partial<LocalOcrDownloadProgress>): void {
  currentProgress = { ...currentProgress, ...patch };
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('wenyan:local-ocr-progress', currentProgress);
    }
  }
}

function getFreeDiskBytes(targetDir: string): number {
  try {
    const stats = fs.statfsSync(targetDir);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return 0;
  }
}

export function getLocalOcrManagerStatus(includeDevices = true): LocalOcrStatus {
  const rootDir = getLocalOcrRootDir();
  const ocrLocal = getOcrLocalCore();
  const assets = ocrLocal.resolveOcrAssets(rootDir);
  const status = ocrLocal.getLocalOcrStatus(rootDir);
  const devices: LocalOcrVulkanDevice[] =
    includeDevices && assets.runtimeInstalled
      ? ocrLocal.listVulkanDevices(assets.exePath)
      : [];

  return {
    rootDir,
    runtimeInstalled: Boolean(assets.runtimeInstalled),
    modelInstalled: Boolean(assets.modelInstalled),
    ready: Boolean(assets.ready),
    running: Boolean(status.running),
    port: Number(status.port || 0),
    activeDevice: String(status.activeDevice || ''),
    reason: String(status.reason || ''),
    missing: Array.isArray(assets.missing) ? assets.missing : [],
    sizes: assets.sizes,
    settings: status.settings,
    devices,
    system: {
      platform: process.platform,
      totalMemBytes: os.totalmem(),
      freeMemBytes: os.freemem(),
      freeDiskBytes: getFreeDiskBytes(rootDir),
      cpuCount: os.cpus().length,
    },
    download: { ...currentProgress },
    sources: {
      modelRepo: MODELSCOPE_REPO,
      runtimeTag: LLAMA_TAG,
      runtimeAsset: LLAMA_ASSET,
    },
    logPath: String(status.logPath || ''),
    stats: status.stats ? { ...status.stats } : undefined,
  };
}

export function saveLocalOcrManagerSettings(
  partial: Partial<LocalOcrSettings>,
): LocalOcrStatus {
  const rootDir = getLocalOcrRootDir();
  const ocrLocal = getOcrLocalCore();
  ocrLocal.saveLocalOcrSettings(partial, rootDir);
  ocrLocal.shutdownOcr();
  return getLocalOcrManagerStatus(true);
}

export function stopLocalOcrEngine(): LocalOcrStatus {
  const ocrLocal = getOcrLocalCore();
  ocrLocal.shutdownOcr();
  return getLocalOcrManagerStatus(false);
}

async function downloadFileWithFallback(
  urls: Array<{ name: string; url: string }>,
  destPath: string,
  expectedBytes: number,
  fileIndex: number,
  fileCount: number,
  displayName: string,
  signal: AbortSignal,
): Promise<void> {
  await fs.mkdirp(path.dirname(destPath));
  const partPath = `${destPath}.part`;
  let lastError: Error | null = null;

  for (const mirror of urls) {
    if (signal.aborted) {
      throw Object.assign(new Error('下载已取消'), { name: 'AbortError' });
    }
    try {
      broadcastProgress({
        phase: 'downloading',
        currentFile: displayName,
        fileIndex,
        fileCount,
        receivedBytes: 0,
        totalBytes: expectedBytes,
        percent: 0,
        speedBytesPerSec: 0,
        source: mirror.name,
        message: `正在从 ${mirror.name} 下载 ${displayName}...`,
      });

      const response = await fetch(mirror.url, {
        redirect: 'follow',
        signal,
        headers: {
          'User-Agent': 'GradeFlow-Client/0.3.13',
        },
      });
      if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }

      const contentLengthHeader = Number(response.headers.get('content-length') || 0);
      const totalBytes = contentLengthHeader > 0 ? contentLengthHeader : expectedBytes;

      const writer = fs.createWriteStream(partPath);
      const reader = response.body.getReader();
      let received = 0;
      const startedAt = Date.now();
      let lastEmitAt = 0;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (signal.aborted) {
            throw Object.assign(new Error('下载已取消'), { name: 'AbortError' });
          }
          if (value && value.byteLength > 0) {
            received += value.byteLength;
            if (!writer.write(Buffer.from(value))) {
              await new Promise<void>((resolve) => writer.once('drain', resolve));
            }
            const now = Date.now();
            if (now - lastEmitAt >= 200) {
              lastEmitAt = now;
              const elapsedSec = Math.max(0.2, (now - startedAt) / 1000);
              const percent = totalBytes > 0 ? Math.min(99, Math.round((received / totalBytes) * 100)) : 0;
              broadcastProgress({
                receivedBytes: received,
                totalBytes,
                percent,
                speedBytesPerSec: Math.round(received / elapsedSec),
              });
            }
          }
        }
        await new Promise<void>((resolve, reject) => {
          writer.end((err?: Error | null) => (err ? reject(err) : resolve()));
        });
      } catch (err) {
        writer.destroy();
        await fs.remove(partPath).catch(() => {});
        throw err;
      }

      await fs.move(partPath, destPath, { overwrite: true });
      broadcastProgress({
        receivedBytes: received,
        totalBytes: totalBytes || received,
        percent: 100,
      });
      return;
    } catch (err: any) {
      await fs.remove(partPath).catch(() => {});
      if (signal.aborted || err?.name === 'AbortError') {
        throw Object.assign(new Error('下载已取消'), { name: 'AbortError' });
      }
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }

  throw lastError ?? new Error(`下载 ${displayName} 失败`);
}

async function extractZipToDirectory(zipPath: string, destDir: string): Promise<void> {
  await fs.mkdirp(destDir);
  if (process.platform === 'win32') {
    const escapedZip = zipPath.replace(/'/g, "''");
    const escapedDest = destDir.replace(/'/g, "''");
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `Expand-Archive -LiteralPath '${escapedZip}' -DestinationPath '${escapedDest}' -Force`,
      ],
      { windowsHide: true, timeout: 120_000 },
    );
    return;
  }
  await execFileAsync('unzip', ['-o', zipPath, '-d', destDir], { timeout: 120_000 });
}

/** 若压缩包解压后有一层子目录，自动将含 llama-server.exe 的目录内容上提。 */
async function flattenRuntimeDirectory(runtimeDir: string): Promise<void> {
  const exeName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  if (await fs.pathExists(path.join(runtimeDir, exeName))) return;
  const entries = await fs.readdir(runtimeDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const nestedDir = path.join(runtimeDir, entry.name);
    if (await fs.pathExists(path.join(nestedDir, exeName))) {
      const nestedItems = await fs.readdir(nestedDir);
      for (const item of nestedItems) {
        await fs.move(path.join(nestedDir, item), path.join(runtimeDir, item), { overwrite: true });
      }
      await fs.remove(nestedDir);
      return;
    }
  }
}

export async function downloadLocalOcrAssets(
  target: 'all' | 'runtime' | 'model' = 'all',
): Promise<LocalOcrStatus> {
  if (activeAbort) {
    throw new Error('已有本地 PaddleOCR 下载任务正在进行，请稍候。');
  }

  const rootDir = getLocalOcrRootDir();
  const ocrLocal = getOcrLocalCore();
  const assets = ocrLocal.resolveOcrAssets(rootDir);

  const needRuntime = (target === 'all' || target === 'runtime') && !assets.runtimeInstalled;
  const pendingModelFiles =
    target === 'all' || target === 'model'
      ? MODEL_MANIFEST.filter((item) => {
          const filePath = path.join(assets.modelDir, item.name);
          try {
            const st = fs.statSync(filePath);
            return !st.isFile() || st.size < item.minBytes;
          } catch {
            return true;
          }
        })
      : [];

  const totalSteps = (needRuntime ? 1 : 0) + pendingModelFiles.length;
  if (totalSteps === 0) {
    broadcastProgress({
      active: false,
      target,
      phase: 'done',
      percent: 100,
      message: '本地 PaddleOCR-VL-1.8 引擎与模型已全部就绪。',
    });
    return getLocalOcrManagerStatus(true);
  }

  const freeDisk = getFreeDiskBytes(rootDir);
  const requiredBytes =
    (needRuntime ? 150 * 1024 * 1024 : 0) +
    pendingModelFiles.reduce((acc, f) => acc + f.expectedBytes, 0) +
    300 * 1024 * 1024;
  if (freeDisk > 0 && freeDisk < requiredBytes) {
    const needGb = (requiredBytes / (1024 ** 3)).toFixed(1);
    const freeGb = (freeDisk / (1024 ** 3)).toFixed(1);
    throw new Error(`磁盘空间不足：至少需要约 ${needGb} GB，当前剩余 ${freeGb} GB。`);
  }

  const controller = new AbortController();
  activeAbort = controller;
  let stepIndex = 0;

  try {
    broadcastProgress({
      active: true,
      target,
      phase: 'downloading',
      fileIndex: 0,
      fileCount: totalSteps,
      receivedBytes: 0,
      totalBytes: 0,
      percent: 0,
      speedBytesPerSec: 0,
      source: '',
      message: '准备开始下载本地 PaddleOCR-VL-1.8 组件...',
      error: undefined,
    });

    if (needRuntime) {
      stepIndex += 1;
      const tmpZip = path.join(rootDir, 'downloads', LLAMA_ASSET);
      await downloadFileWithFallback(
        RUNTIME_MIRRORS,
        tmpZip,
        30_732_444,
        stepIndex,
        totalSteps,
        `llama.cpp 推理引擎 (${LLAMA_TAG})`,
        controller.signal,
      );
      broadcastProgress({
        phase: 'extracting',
        currentFile: LLAMA_ASSET,
        percent: 99,
        message: '正在解压 llama.cpp 推理引擎...',
      });
      await fs.emptyDir(assets.runtimeDir);
      await extractZipToDirectory(tmpZip, assets.runtimeDir);
      await flattenRuntimeDirectory(assets.runtimeDir);
      await fs.remove(tmpZip).catch(() => {});
      if (!(await fs.pathExists(assets.exePath))) {
        throw new Error('解压后的 llama.cpp 压缩包中未找到 llama-server.exe');
      }
    }

    for (const file of pendingModelFiles) {
      stepIndex += 1;
      const destPath = path.join(assets.modelDir, file.name);
      await downloadFileWithFallback(
        file.urls,
        destPath,
        file.expectedBytes,
        stepIndex,
        totalSteps,
        file.name,
        controller.signal,
      );
    }

    broadcastProgress({
      phase: 'verifying',
      message: '正在校验本地引擎与模型文件...',
    });
    const verified = ocrLocal.resolveOcrAssets(rootDir);
    if (
      (target === 'all' && !verified.ready) ||
      (target === 'runtime' && !verified.runtimeInstalled) ||
      (target === 'model' && !verified.modelInstalled)
    ) {
      throw new Error(`文件校验未通过，缺失：${verified.missing.join('、')}`);
    }

    broadcastProgress({
      active: false,
      phase: 'done',
      percent: 100,
      speedBytesPerSec: 0,
      message: '下载并校验完成，本地 PaddleOCR-VL-1.8 已就绪。',
    });
    return getLocalOcrManagerStatus(true);
  } catch (err: any) {
    const cancelled = controller.signal.aborted || err?.name === 'AbortError';
    const message = cancelled
      ? '已取消下载。'
      : err instanceof Error
        ? err.message
        : String(err);
    broadcastProgress({
      active: false,
      phase: cancelled ? 'cancelled' : 'error',
      speedBytesPerSec: 0,
      message,
      error: cancelled ? undefined : message,
    });
    throw new Error(message);
  } finally {
    activeAbort = null;
  }
}

export function cancelLocalOcrDownload(): LocalOcrDownloadProgress {
  if (activeAbort) {
    activeAbort.abort();
  }
  return { ...currentProgress };
}

export async function importLocalOcrRuntime(sourcePath: string): Promise<LocalOcrStatus> {
  const rootDir = getLocalOcrRootDir();
  const ocrLocal = getOcrLocalCore();
  const assets = ocrLocal.resolveOcrAssets(rootDir);
  const resolved = path.resolve(sourcePath);
  if (!(await fs.pathExists(resolved))) {
    throw new Error('选择的路径不存在。');
  }

  ocrLocal.shutdownOcr();
  const stat = await fs.stat(resolved);
  await fs.emptyDir(assets.runtimeDir);

  if (stat.isFile() && resolved.toLowerCase().endsWith('.zip')) {
    await extractZipToDirectory(resolved, assets.runtimeDir);
    await flattenRuntimeDirectory(assets.runtimeDir);
  } else if (stat.isDirectory()) {
    await fs.copy(resolved, assets.runtimeDir, { overwrite: true });
    await flattenRuntimeDirectory(assets.runtimeDir);
  } else if (stat.isFile() && path.basename(resolved).toLowerCase() === 'llama-server.exe') {
    await fs.copy(path.dirname(resolved), assets.runtimeDir, { overwrite: true });
  } else {
    throw new Error('请选择 llama.cpp 压缩包（.zip）或包含 llama-server.exe 的目录。');
  }

  if (!(await fs.pathExists(assets.exePath))) {
    throw new Error('导入的目录或压缩包中未找到 llama-server.exe。');
  }
  return getLocalOcrManagerStatus(true);
}

export async function importLocalOcrModelDir(sourceDir: string): Promise<LocalOcrStatus> {
  const rootDir = getLocalOcrRootDir();
  const ocrLocal = getOcrLocalCore();
  const assets = ocrLocal.resolveOcrAssets(rootDir);
  const resolved = path.resolve(sourceDir);
  if (!(await fs.pathExists(resolved))) {
    throw new Error('选择的模型目录不存在。');
  }

  for (const item of MODEL_MANIFEST) {
    const srcFile = path.join(resolved, item.name);
    if (!(await fs.pathExists(srcFile))) {
      throw new Error(`所选目录缺少必需文件：${item.name}`);
    }
  }

  ocrLocal.shutdownOcr();
  await fs.mkdirp(assets.modelDir);
  for (const item of MODEL_MANIFEST) {
    await fs.copy(path.join(resolved, item.name), path.join(assets.modelDir, item.name), {
      overwrite: true,
    });
  }
  return getLocalOcrManagerStatus(true);
}

export async function removeLocalOcrAssets(
  target: 'all' | 'runtime' | 'model' = 'all',
): Promise<LocalOcrStatus> {
  if (activeAbort) {
    throw new Error('请先取消当前下载任务后再清理文件。');
  }
  const rootDir = getLocalOcrRootDir();
  const ocrLocal = getOcrLocalCore();
  const assets = ocrLocal.resolveOcrAssets(rootDir);
  ocrLocal.shutdownOcr();

  if (target === 'all' || target === 'runtime') {
    await fs.remove(assets.runtimeDir);
  }
  if (target === 'all' || target === 'model') {
    await fs.remove(assets.modelDir);
  }
  return getLocalOcrManagerStatus(false);
}
