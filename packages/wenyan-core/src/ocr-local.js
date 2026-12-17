'use strict';

/**
 * 本地高精度 OCR 引擎管理器（PaddleOCR-VL-1.8 GGUF + llama.cpp llama-server 原生本地通道）。
 *
 * 设计要点：
 *   - 彻底替代旧版内置 RapidOCR，改为按需下载（ModelScope PaddleOCR-VL-1.8-GGUF + llama.cpp）；
 *   - 懒启动：首次识别时自动拉起 127.0.0.1 随机端口 + 随机 API Key 的 llama-server.exe；
 *   - 硬件自适应：自动探测 Vulkan 独显（空闲 >= 4096 MiB）或回退 CPU，也支持用户手动锁定 CPU/指定显卡；
 *   - 稳态参数固化：--no-cache-prompt --no-kv-unified --cache-reuse 0 --repeat-penalty 1.15 --repeat-last-n 64；
 *   - 原生协议：单图裁块直接发极简触发词（OCR: / Table Recognition: / Formula Recognition:），零 System Prompt；
 *   - 空闲 5 分钟自动退出释放显存/内存，崩溃自动重启重试一次，进程退出时强制清理子进程树。
 */

const { spawn, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const EXE_NAME = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
const MODEL_DIR_NAME = 'paddleocr-vl-1.8';
const MODEL_ALIAS = 'paddleocr-vl-1.8';
const MODEL_FILES = Object.freeze({
  model: 'PaddleOCR-VL-1.8-GGUF.gguf',
  mmproj: 'PaddleOCR-VL-1.8-GGUF-mmproj.gguf',
  template: 'chat_template.jinja',
});

const DEFAULT_TIMEOUT_MS = 90_000;
const DEFAULT_IDLE_MS = 5 * 60 * 1000;
const STARTUP_TIMEOUT_MS = 60_000;
const MIN_FREE_VRAM_MIB = 4096;
const SLOT_CTX_TOKENS = 16384;

const TASK_PROMPTS = Object.freeze({
  ocr: 'OCR:',
  table: 'Table Recognition:',
  formula: 'Formula Recognition:',
  chart: 'Chart Recognition:',
});

const RUNTIME = {
  proc: null,
  port: 0,
  apiKey: '',
  initialized: false,
  starting: null,
  idleTimer: null,
  activeConfigKey: '',
  activeDeviceLabel: '',
  generation: 0,
  serialChain: Promise.resolve(),
  version: 'PaddleOCR-VL-1.8 (llama.cpp)',
  exitHandlerBound: false,
  // 第十四轮：模型中心“本地 PaddleOCR”监控侧栏用的轻量运行统计（进程内、不持久化）。
  stats: {
    requests: 0,
    succeeded: 0,
    failed: 0,
    active: 0,
    totalMs: 0,
    lastMs: 0,
    lastAt: '',
    lastError: '',
  },
};

function defaultThreads() {
  const count = Array.isArray(os.cpus()) ? os.cpus().length : 4;
  return Math.max(2, Math.min(8, Math.floor(count / 2) || count));
}

function defaultSettings() {
  return {
    deviceMode: 'auto', // 'auto' | 'cpu' | 'vulkan'
    vulkanDevice: '',
    parallel: 2,
    threads: defaultThreads(),
  };
}

/**
 * 解析本地 PaddleOCR-VL-1.8 数据根目录：
 *   1) WENYAN_LOCAL_OCR_DIR（Electron 主进程注入 userData/local-ocr）
 *   2) WENYAN_OCR_DIR（兼容测试注入）
 *   3) 默认 fallback 到 os.homedir()/.gradeflow-local-ocr
 */
function resolveLocalOcrRoot() {
  if (process.env.WENYAN_LOCAL_OCR_DIR && String(process.env.WENYAN_LOCAL_OCR_DIR).trim()) {
    return path.resolve(String(process.env.WENYAN_LOCAL_OCR_DIR).trim());
  }
  if (process.env.WENYAN_OCR_DIR && String(process.env.WENYAN_OCR_DIR).trim()) {
    return path.resolve(String(process.env.WENYAN_OCR_DIR).trim());
  }
  return path.join(os.homedir(), '.gradeflow-local-ocr');
}

function settingsFilePath(rootDir) {
  return path.join(rootDir || resolveLocalOcrRoot(), 'settings.json');
}

function normalizeSettings(raw) {
  const base = defaultSettings();
  if (!raw || typeof raw !== 'object') return base;
  const deviceMode = raw.deviceMode === 'cpu' || raw.deviceMode === 'vulkan' ? raw.deviceMode : 'auto';
  const vulkanDevice = typeof raw.vulkanDevice === 'string' ? raw.vulkanDevice.trim() : '';
  const parallelNum = Number(raw.parallel);
  const parallel = Number.isInteger(parallelNum) && parallelNum >= 1 && parallelNum <= 4 ? parallelNum : base.parallel;
  const threadsNum = Number(raw.threads);
  const threads = Number.isInteger(threadsNum) && threadsNum >= 1 && threadsNum <= 32 ? threadsNum : base.threads;
  return { deviceMode, vulkanDevice, parallel, threads };
}

function loadLocalOcrSettings(rootDir) {
  const file = settingsFilePath(rootDir);
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return normalizeSettings(parsed);
    }
  } catch (_) {
    // ignore corrupt settings and fall back to defaults
  }
  return defaultSettings();
}

function saveLocalOcrSettings(partial, rootDir) {
  const root = rootDir || resolveLocalOcrRoot();
  const current = loadLocalOcrSettings(root);
  const next = normalizeSettings({ ...current, ...(partial || {}) });
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(settingsFilePath(root), JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}

/** 扫描 runtime 与 model 目录下的必需资产。 */
function resolveOcrAssets(rootDir) {
  const root = rootDir || resolveLocalOcrRoot();
  const runtimeDir = path.join(root, 'runtime');
  const modelDir = path.join(root, 'models', MODEL_DIR_NAME);
  const exePath = path.join(runtimeDir, EXE_NAME);
  const modelPath = path.join(modelDir, MODEL_FILES.model);
  const mmprojPath = path.join(modelDir, MODEL_FILES.mmproj);
  const templatePath = path.join(modelDir, MODEL_FILES.template);

  const statSize = (p) => {
    try {
      const st = fs.statSync(p);
      return st.isFile() ? st.size : 0;
    } catch (_) {
      return 0;
    }
  };

  const exeSize = statSize(exePath);
  const modelSize = statSize(modelPath);
  const mmprojSize = statSize(mmprojPath);
  const templateSize = statSize(templatePath);

  const runtimeInstalled = exeSize > 0;
  const modelInstalled = modelSize > 100 * 1024 * 1024 && mmprojSize > 100 * 1024 * 1024 && templateSize > 0;
  const missing = [];
  if (!runtimeInstalled) missing.push(EXE_NAME);
  if (modelSize <= 100 * 1024 * 1024) missing.push(MODEL_FILES.model);
  if (mmprojSize <= 100 * 1024 * 1024) missing.push(MODEL_FILES.mmproj);
  if (templateSize <= 0) missing.push(MODEL_FILES.template);

  return {
    root,
    runtimeDir,
    modelDir,
    exePath,
    modelPath,
    mmprojPath,
    templatePath,
    runtimeInstalled,
    modelInstalled,
    ready: runtimeInstalled && modelInstalled,
    missing,
    sizes: {
      exe: exeSize,
      model: modelSize,
      mmproj: mmprojSize,
      template: templateSize,
    },
  };
}

/** 兼容旧调用点 resolveOcrEngine()。 */
function resolveOcrEngine(rootDir) {
  const assets = resolveOcrAssets(rootDir);
  return {
    dir: assets.runtimeDir,
    exe: assets.exePath,
    found: assets.ready,
    assets,
  };
}

/** 通过 llama-server --list-devices 探测本机 Vulkan 设备。 */
function listVulkanDevices(exePathOverride) {
  const exePath = exePathOverride || resolveOcrAssets().exePath;
  if (!exePath || !fs.existsSync(exePath)) return [];
  try {
    const out = execFileSync(exePath, ['--list-devices'], {
      cwd: path.dirname(exePath),
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const devices = [];
    const lines = String(out || '').split(/\r?\n/);
    for (const line of lines) {
      // Example: "  Vulkan2: AMD Radeon RX 9070 XT (16304 MiB, 15428 MiB free)"
      const m = line.match(/^\s*(Vulkan\d+)\s*:\s*(.+?)\s*\((\d+)\s*MiB,\s*(\d+)\s*MiB\s*free\)/i);
      if (!m) continue;
      const id = m[1];
      const name = m[2].trim();
      const totalMiB = Number(m[3]) || 0;
      const freeMiB = Number(m[4]) || 0;
      const isIntegrated = /Radeon\(TM\)\s*Graphics|Intel\(R\)\s*(UHD|Iris|HD)|Microsoft\s*Basic/i.test(name);
      devices.push({ id, name, totalMiB, freeMiB, isIntegrated });
    }
    return devices;
  } catch (_) {
    return [];
  }
}

/** 根据用户设置与实测设备列表，决定 llama-server 的设备启动参数。 */
function selectLaunchHardware(settings, devices) {
  const mode = settings.deviceMode || 'auto';
  if (mode === 'cpu') {
    return {
      mode: 'cpu',
      label: `CPU (${settings.threads} 线程)`,
      args: ['--device', 'none', '--n-gpu-layers', '0', '--no-mmproj-offload'],
    };
  }
  if (mode === 'vulkan' && settings.vulkanDevice) {
    const matched = (devices || []).find((d) => d.id.toLowerCase() === settings.vulkanDevice.toLowerCase());
    if (matched) {
      return {
        mode: 'vulkan',
        deviceId: matched.id,
        label: `${matched.id} (${matched.name})`,
        args: ['--device', matched.id, '--n-gpu-layers', '99', '--split-mode', 'none'],
      };
    }
  }
  // auto 模式：优先选空闲显存 >= 4096 MiB 的独立显卡，否则安全回退 CPU
  const discrete = (devices || [])
    .filter((d) => !d.isIntegrated && d.freeMiB >= MIN_FREE_VRAM_MIB)
    .sort((a, b) => b.freeMiB - a.freeMiB);
  if (discrete.length > 0) {
    const best = discrete[0];
    return {
      mode: 'vulkan',
      deviceId: best.id,
      label: `自动 (${best.id}: ${best.name})`,
      args: ['--device', best.id, '--n-gpu-layers', '99', '--split-mode', 'none'],
    };
  }
  return {
    mode: 'cpu',
    label: `自动回退 CPU (${settings.threads} 线程)`,
    args: ['--device', 'none', '--n-gpu-layers', '0', '--no-mmproj-offload'],
  };
}

/** 本地 OCR 是否可用（运行时与模型均已就绪）。 */
function localOcrAvailable(rootDir) {
  const assets = resolveOcrAssets(rootDir);
  if (!assets.runtimeInstalled && !assets.modelInstalled) {
    return {
      available: false,
      reason: '尚未下载本地 PaddleOCR-VL-1.8 引擎与模型，请在设置中一键下载后再使用。',
      dir: assets.root,
    };
  }
  if (!assets.runtimeInstalled) {
    return {
      available: false,
      reason: '尚未下载配套的 llama.cpp 推理引擎，请在设置中一键下载。',
      dir: assets.root,
    };
  }
  if (!assets.modelInstalled) {
    return {
      available: false,
      reason: '尚未下载 PaddleOCR-VL-1.8 模型权重，请在设置中一键下载。',
      dir: assets.root,
    };
  }
  return { available: true, reason: '', dir: assets.root };
}

function getLocalOcrStatus(rootDir) {
  const assets = resolveOcrAssets(rootDir);
  const avail = localOcrAvailable(rootDir);
  const settings = loadLocalOcrSettings(rootDir);
  return {
    available: avail.available,
    reason: avail.reason,
    running: Boolean(RUNTIME.proc && RUNTIME.initialized && RUNTIME.proc.exitCode === null),
    port: RUNTIME.port || 0,
    version: RUNTIME.version,
    activeDevice: RUNTIME.activeDeviceLabel || '',
    dir: assets.root,
    runtimeInstalled: assets.runtimeInstalled,
    modelInstalled: assets.modelInstalled,
    missing: assets.missing,
    settings,
    logPath: path.join(assets.root, 'llama-server.log'),
    stats: { ...RUNTIME.stats },
  };
}

function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function httpJsonRequest(port, apiKey, method, urlPath, bodyObj, timeoutMs) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    const headers = {
      Accept: 'application/json',
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(payload.length);
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch (_) {
            json = null;
          }
          resolve({ status: res.statusCode || 0, text, json });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`本地 PaddleOCR 请求超时（${Math.round(timeoutMs / 1000)}s）`));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function markDead() {
  const proc = RUNTIME.proc;
  RUNTIME.proc = null;
  RUNTIME.port = 0;
  RUNTIME.apiKey = '';
  RUNTIME.initialized = false;
  RUNTIME.activeConfigKey = '';
  RUNTIME.activeDeviceLabel = '';
  if (proc) {
    try { proc.kill(); } catch (_) { /* noop */ }
  }
}

function touchIdle(idleMs) {
  clearTimeout(RUNTIME.idleTimer);
  const ms = Number(idleMs) > 0 ? Number(idleMs) : DEFAULT_IDLE_MS;
  RUNTIME.idleTimer = setTimeout(() => {
    shutdownOcr();
  }, ms);
  if (RUNTIME.idleTimer.unref) RUNTIME.idleTimer.unref();
}

function shutdownOcr() {
  clearTimeout(RUNTIME.idleTimer);
  RUNTIME.idleTimer = null;
  RUNTIME.starting = null;
  markDead();
}

function bindExitCleanup() {
  if (RUNTIME.exitHandlerBound) return;
  RUNTIME.exitHandlerBound = true;
  process.once('exit', () => {
    try { markDead(); } catch (_) { /* noop */ }
  });
}

async function startEngine() {
  const assets = resolveOcrAssets();
  const settings = loadLocalOcrSettings(assets.root);
  const configKey = JSON.stringify({ root: assets.root, settings });

  if (RUNTIME.proc && RUNTIME.initialized && RUNTIME.proc.exitCode === null) {
    if (RUNTIME.activeConfigKey === configKey) return;
    shutdownOcr();
  }
  if (RUNTIME.starting) return await RUNTIME.starting;

  const avail = localOcrAvailable(assets.root);
  if (!avail.available) {
    throw new Error(avail.reason || '本地 PaddleOCR-VL-1.8 不可用');
  }

  bindExitCleanup();

  RUNTIME.starting = (async () => {
    const port = await allocateLoopbackPort();
    const apiKey = crypto.randomBytes(24).toString('base64url');
    const devices = settings.deviceMode === 'cpu' ? [] : listVulkanDevices(assets.exePath);
    const hw = selectLaunchHardware(settings, devices);
    // Vulkan mtmd multimodal encoder crashes under concurrent multi-slot inference in llama.cpp;
    // force 1 slot on Vulkan (~0.6-1.0s/region on RX 9060 XT) and serialize HTTP calls below.
    const parallel = hw.mode === 'vulkan' ? 1 : Math.max(1, Math.min(4, settings.parallel || 2));
    const ctxSize = parallel * SLOT_CTX_TOKENS;

    const args = [
      '--host', '127.0.0.1',
      '--port', String(port),
      '--api-key', apiKey,
      '--alias', MODEL_ALIAS,
      '--model', assets.modelPath,
      '--mmproj', assets.mmprojPath,
      '--chat-template-file', assets.templatePath,
      '--jinja',
      ...hw.args,
      '--threads', String(settings.threads),
      '--ctx-size', String(ctxSize),
      '--parallel', String(parallel),
      '--no-cache-prompt',
      '--no-kv-unified',
      '--cache-reuse', '0',
      '--repeat-penalty', '1.15',
      '--repeat-last-n', '64',
      '--slots',
    ];

    const logPath = path.join(assets.root, 'llama-server.log');
    let logFd = null;
    try {
      fs.mkdirSync(assets.root, { recursive: true });
      logFd = fs.openSync(logPath, 'a');
    } catch (_) {
      logFd = null;
    }

    const proc = spawn(assets.exePath, args, {
      cwd: assets.runtimeDir,
      stdio: ['ignore', logFd ?? 'ignore', logFd ?? 'ignore'],
      windowsHide: true,
    });
    if (logFd !== null) {
      try { fs.closeSync(logFd); } catch (_) { /* noop */ }
    }

    RUNTIME.proc = proc;
    RUNTIME.port = port;
    RUNTIME.apiKey = apiKey;
    RUNTIME.initialized = false;
    RUNTIME.activeConfigKey = configKey;
    RUNTIME.activeDeviceLabel = hw.label;
    RUNTIME.generation += 1;

    let exitedEarly = false;
    let exitCode = null;
    proc.once('exit', (code) => {
      exitedEarly = true;
      exitCode = code;
      if (RUNTIME.proc === proc) markDead();
    });

    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (exitedEarly || proc.exitCode !== null) {
        markDead();
        throw new Error(`本地 PaddleOCR 引擎启动后异常退出（code=${exitCode ?? proc.exitCode}），请查看日志：${logPath}`);
      }
      try {
        const res = await httpJsonRequest(port, apiKey, 'GET', '/health', null, 2000);
        if (res.status === 200 && res.json && res.json.status === 'ok') {
          RUNTIME.initialized = true;
          touchIdle(DEFAULT_IDLE_MS);
          return;
        }
      } catch (_) {
        // still loading
      }
      await new Promise((r) => setTimeout(r, 300));
    }

    markDead();
    throw new Error('本地 PaddleOCR 引擎启动超时，请检查设备内存或显卡状态。');
  })();

  try {
    await RUNTIME.starting;
  } finally {
    RUNTIME.starting = null;
  }
}

function dataUrlToBase64(dataUrl) {
  const s = String(dataUrl || '');
  const comma = s.indexOf(',');
  if (s.slice(0, 5).toLowerCase() === 'data:' && comma > 0) return s.slice(comma + 1);
  return s;
}

function ensureDataUrl(input) {
  const s = String(input || '').trim();
  if (!s) return '';
  if (s.slice(0, 5).toLowerCase() === 'data:') return s;
  return `data:image/png;base64,${s}`;
}

function textToOcrResult(rawText) {
  const cleaned = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!cleaned) {
    return { code: 101, items: [], message: '' };
  }
  const lines = cleaned
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) {
    return { code: 101, items: [], message: '' };
  }
  return {
    code: 100,
    items: lines.map((text) => ({ text, box: [], score: 0.95 })),
    message: '',
  };
}

/** 兼容旧版 normalizeOcrResult（供测试与上层调用）。 */
function normalizeOcrResult(raw) {
  if (typeof raw === 'string') return textToOcrResult(raw);
  const code = raw && raw.code !== undefined && raw.code !== null ? Number(raw.code) : NaN;
  const data = raw ? raw.data : null;
  if (code === 100 && Array.isArray(data)) {
    const items = data
      .filter((x) => x && typeof x === 'object')
      .map((x) => ({
        text: String(x.text || ''),
        box: Array.isArray(x.box) ? x.box : [],
        score: Number.isFinite(Number(x.score)) ? Number(x.score) : 0,
      }));
    return { code: 100, items, message: '' };
  }
  if (code === 101) return { code: 101, items: [], message: '' };
  const msg = typeof data === 'string' ? data : (data ? JSON.stringify(data).slice(0, 200) : '');
  return { code: Number.isFinite(code) ? code : -1, items: [], message: msg };
}

async function ocrDataUrlOnce(dataUrl, opts) {
  const timeoutMs = Number(opts && opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const maxTokens = Number(opts && opts.maxTokens) > 0 ? Number(opts.maxTokens) : 2048;
  const taskKey = opts && typeof opts.task === 'string' ? opts.task.toLowerCase() : 'ocr';
  const promptText = TASK_PROMPTS[taskKey] || TASK_PROMPTS.ocr;

  await startEngine();
  if (!RUNTIME.proc || !RUNTIME.initialized || !RUNTIME.port) {
    throw new Error('本地 PaddleOCR 引擎未就绪');
  }

  const payload = {
    model: MODEL_ALIAS,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: ensureDataUrl(dataUrl) } },
          { type: 'text', text: promptText },
        ],
      },
    ],
    max_tokens: maxTokens,
    temperature: 0,
  };

  const res = await httpJsonRequest(
    RUNTIME.port,
    RUNTIME.apiKey,
    'POST',
    '/v1/chat/completions',
    payload,
    timeoutMs,
  );
  if (res.status !== 200 || !res.json) {
    const detail = res.json?.error?.message || res.text.slice(0, 200) || `HTTP ${res.status}`;
    throw new Error(`本地 PaddleOCR 推理失败：${detail}`);
  }
  const content = res.json?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') {
    throw new Error('本地 PaddleOCR 返回格式异常');
  }
  return textToOcrResult(content);
}

async function ocrBase64(imageBase64, opts) {
  return await ocrDataUrl(ensureDataUrl(imageBase64), opts);
}

function runSerialized(fn) {
  const next = RUNTIME.serialChain.then(fn, fn);
  RUNTIME.serialChain = next.then(() => {}, () => {});
  return next;
}

/**
 * 识别一张 dataUrl 图片，返回归一化结果。
 * Vulkan 模式下自动串行排队（规避 llama.cpp Vulkan mtmd 多槽并发崩溃），
 * 且带 generation 保护防止并发重试互杀正在启动的新进程。
 * @returns {Promise<{ok:boolean, code:number, items:Array<{text:string,box:Array,score:number}>, message:string}>}
 */
async function ocrDataUrlInner(dataUrl, opts) {
  const avail = localOcrAvailable();
  if (!avail.available) {
    return { ok: false, code: -1, items: [], message: avail.reason || '本地 PaddleOCR 不可用' };
  }
  const normalizedUrl = ensureDataUrl(dataUrl);
  if (!normalizedUrl || !dataUrlToBase64(normalizedUrl)) {
    return { ok: false, code: -1, items: [], message: '空图片' };
  }
  const idleMs = opts && opts.idleMs;
  const settings = loadLocalOcrSettings();
  const shouldSerialize = settings.deviceMode !== 'cpu';

  const execWithRetry = async () => {
    const genBefore = RUNTIME.generation;
    try {
      const out = await ocrDataUrlOnce(normalizedUrl, opts);
      touchIdle(idleMs);
      return { ok: out.code === 100 || out.code === 101, ...out };
    } catch (err) {
      if (!RUNTIME.starting && RUNTIME.generation === genBefore) {
        shutdownOcr();
      }
      try {
        const out = await ocrDataUrlOnce(normalizedUrl, opts);
        touchIdle(idleMs);
        return { ok: out.code === 100 || out.code === 101, ...out };
      } catch (err2) {
        return {
          ok: false,
          code: -1,
          items: [],
          message: err2 && err2.message ? err2.message : String(err2),
        };
      }
    }
  };

  return shouldSerialize ? runSerialized(execWithRetry) : execWithRetry();
}

/**
 * 带运行统计的 ocrDataUrl 包装（模型中心监控侧栏读取）；统计只记逻辑请求，
 * 内部崩溃重启重试仍算同一次请求。失败不抛异常（与 ocrDataUrlInner 一致返回 ok:false）。
 */
async function ocrDataUrl(dataUrl, opts) {
  const started = Date.now();
  RUNTIME.stats.requests += 1;
  RUNTIME.stats.active += 1;
  let result;
  try {
    result = await ocrDataUrlInner(dataUrl, opts);
    return result;
  } finally {
    const ms = Math.max(0, Date.now() - started);
    RUNTIME.stats.active = Math.max(0, RUNTIME.stats.active - 1);
    RUNTIME.stats.lastMs = ms;
    RUNTIME.stats.totalMs += ms;
    RUNTIME.stats.lastAt = new Date().toISOString();
    if (result && result.ok) {
      RUNTIME.stats.succeeded += 1;
      RUNTIME.stats.lastError = '';
    } else {
      RUNTIME.stats.failed += 1;
      RUNTIME.stats.lastError = String((result && result.message) || '本地 OCR 失败').slice(0, 300);
    }
  }
}

module.exports = {
  EXE_NAME,
  MODEL_ALIAS,
  MODEL_FILES,
  resolveLocalOcrRoot,
  resolveOcrAssets,
  resolveOcrEngine,
  listVulkanDevices,
  selectLaunchHardware,
  loadLocalOcrSettings,
  saveLocalOcrSettings,
  localOcrAvailable,
  getLocalOcrStatus,
  ocrDataUrl,
  ocrBase64,
  dataUrlToBase64,
  normalizeOcrResult,
  shutdownOcr,
  _RUNTIME: RUNTIME,
};
