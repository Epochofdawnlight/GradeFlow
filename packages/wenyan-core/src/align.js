'use strict';

/**
 * 自动对齐引擎管理器（OpenCV ECC sidecar）。
 *
 * 与 ocr-local.js 的区别：对齐是「一次一批」的批处理，不需要长驻进程与串行队列。
 * 每次 /api/align 请求 spawn 一次 Python，stdin 写一行 JSON，stdout 读一行 JSON，
 * 进程自然退出。这样崩溃/超时不会污染下一次调用，降级路径也最简单。
 *
 * 模板图（空白未涂答题卡）落在用户数据目录 templates/standard-template.jpg：
 *   - WENYAN_TEMPLATE_DIR 环境变量优先（测试/自定义）；
 *   - 否则 ~/.wenyan-pan/templates（桌面版与浏览器模式共用，跨重启保留）。
 *
 * 任何异常都返回 status='fallback' + 原图，绝不向上抛出导致阅卷中断。
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const ENGINE_SCRIPT = path.join(__dirname, '..', 'vendor', 'align', 'align_engine.py');
const VENV_PY = path.join(__dirname, '..', '.venv-align', 'Scripts', 'python.exe');
const BUNDLED_DIR = process.resourcesPath ? path.join(process.resourcesPath, 'align') : '';
const BUNDLED_EXE = BUNDLED_DIR ? path.join(BUNDLED_DIR, 'align_engine.exe') : '';
const BUNDLED_PY = BUNDLED_DIR ? path.join(BUNDLED_DIR, 'python.exe') : '';
const BUNDLED_SCRIPT = BUNDLED_DIR ? path.join(BUNDLED_DIR, 'align_engine.py') : '';
const TEMPLATE_FILE = 'standard-template.jpg';
const DEFAULT_TIMEOUT_MS = 120000; // 一批 30 张的兜底上限

/** 解析引擎启动方式：打包后优先独立 exe；开发期用 Python + 脚本。 */
function resolveEngine() {
  const exists = (p) => {
    if (!p) return false;
    try { return fs.existsSync(p); } catch (_) { return false; }
  };
  // 1) 环境变量显式指定 exe（测试/自定义）
  if (process.env.WENYAN_ALIGN_EXE && exists(process.env.WENYAN_ALIGN_EXE)) {
    return { cmd: process.env.WENYAN_ALIGN_EXE, args: [], mode: 'exe', found: true,
             python: process.env.WENYAN_ALIGN_EXE, script: '' };
  }
  // 2) 打包产物：resources/align/align_engine.exe（PyInstaller 单文件）
  if (exists(BUNDLED_EXE)) {
    return { cmd: BUNDLED_EXE, args: [], mode: 'exe', found: true, python: BUNDLED_EXE, script: '' };
  }

  // 3) Python + 脚本模式
  const pyCandidates = [];
  if (process.env.WENYAN_ALIGN_PY) pyCandidates.push(String(process.env.WENYAN_ALIGN_PY));
  if (exists(BUNDLED_PY)) pyCandidates.push(BUNDLED_PY);
  if (exists(VENV_PY)) pyCandidates.push(VENV_PY);
  pyCandidates.push(process.platform === 'win32' ? 'python.exe' : 'python3');

  const scriptCandidates = [];
  if (process.env.WENYAN_ALIGN_SCRIPT) scriptCandidates.push(String(process.env.WENYAN_ALIGN_SCRIPT));
  if (exists(BUNDLED_SCRIPT)) scriptCandidates.push(BUNDLED_SCRIPT);
  if (exists(ENGINE_SCRIPT)) scriptCandidates.push(ENGINE_SCRIPT);

  const py = pyCandidates.find((p) => {
    if (!p) return false;
    if (p === 'python.exe' || p === 'python3' || p === 'python') return true;
    return exists(p);
  });
  const script = scriptCandidates.find(exists);
  if (py && script) {
    return { cmd: py, args: [script], mode: 'python', found: true, python: py, script };
  }
  return { cmd: '', args: [], mode: '', found: false, python: py || '', script: script || '' };
}

/** 模板目录（自动创建）。 */
function templateDir() {
  const dir = process.env.WENYAN_TEMPLATE_DIR
    ? String(process.env.WENYAN_TEMPLATE_DIR)
    : path.join(os.homedir(), '.wenyan-pan', 'templates');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { /* noop */ }
  return dir;
}

function templatePath() {
  return path.join(templateDir(), TEMPLATE_FILE);
}

/** 引擎状态（供前端开关展示）。 */
function getAlignStatus(opts) {
  const eng = opts && opts.python && opts.script
    ? { python: opts.python, script: opts.script, found: true }
    : resolveEngine();
  let template = false;
  try { template = fs.existsSync(templatePath()); } catch (_) { /* noop */ }
  return {
    available: !!eng.found,
    templateReady: template,
    engine: 'OpenCV ECC (findTransformECC)',
    python: eng.python || '',
    script: eng.script || '',
    reason: eng.found ? '' : '未找到 Python 或对齐脚本（vendor/align/align_engine.py）'
  };
}

function dataUrlToBase64(dataUrl) {
  const s = String(dataUrl || '');
  const comma = s.indexOf(',');
  if (s.slice(0, 5).toLowerCase() === 'data:' && comma > 0) return s.slice(comma + 1);
  return s;
}

/** 保存空白模板图（dataUrl 或纯 base64）。 */
function saveTemplate(dataUrl) {
  const b64 = dataUrlToBase64(dataUrl);
  if (!b64) return { ok: false, reason: '空图片' };
  let buf;
  try { buf = Buffer.from(b64, 'base64'); } catch (e) { return { ok: false, reason: 'base64 解码失败' }; }
  if (!buf.length) return { ok: false, reason: '空图片' };
  try {
    fs.writeFileSync(templatePath(), buf);
    return { ok: true, path: templatePath(), size: buf.length };
  } catch (e) {
    return { ok: false, reason: '模板写入失败：' + (e && e.message ? e.message : String(e)) };
  }
}

/** 读取模板 dataUrl。 */
function loadTemplate() {
  try {
    const buf = fs.readFileSync(templatePath());
    return 'data:image/jpeg;base64,' + buf.toString('base64');
  } catch (_) { return ''; }
}

function deleteTemplate() {
  try { fs.unlinkSync(templatePath()); return true; } catch (_) { return false; }
}

/**
 * 调用引擎对齐一批图。
 * @param {Object} payload {template:<base64>, images:[base64], options:{}}
 * @param {Object} opts {python, script, timeoutMs}
 * @returns {Promise<{ok:boolean, items:Array, error:string}>}
 */
function alignImages(payload, opts) {
  const o = opts || {};
  const eng = o.python && o.script
    ? { cmd: o.python, args: [o.script], mode: 'python', found: true, python: o.python, script: o.script }
    : resolveEngine();
  if (!eng.found) {
    return Promise.resolve({
      ok: false, error: getAlignStatus().reason,
      items: (payload.images || []).map((x) => ({
        ok: false, image: x, correlation: 0, status: 'fallback', corners: null, reason: '对齐引擎不可用'
      }))
    });
  }

  const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs)
    : Math.max(30000, (payload.images || []).length * 8000, DEFAULT_TIMEOUT_MS);

  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(eng.cmd, eng.args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (e) {
      return resolve({ ok: false, error: '启动对齐引擎失败：' + e.message, items: [] });
    }

    let settled = false;
    let stdout = '';
    let stderr = '';
    const finish = (obj) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(obj);
    };
    const fallback = (reason) => finish({
      ok: false, error: reason,
      items: (payload.images || []).map((x) => ({
        ok: false, image: x, correlation: 0, status: 'fallback', corners: null, reason
      }))
    });

    const timer = setTimeout(() => {
      try { if (proc.exitCode === null) proc.kill('SIGKILL'); } catch (_) { /* noop */ }
      fallback('对齐引擎超时（' + timeoutMs + 'ms）');
    }, timeoutMs);

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => { stdout += chunk; });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });
    proc.on('error', (e) => fallback('对齐引擎进程错误：' + (e && e.message ? e.message : String(e))));
    proc.on('close', (code) => {
      if (settled) return;
      const line = stdout.split('\n').find((x) => x.trim());
      if (!line) return fallback('对齐引擎无输出（code=' + code + '）：' + stderr.slice(-200));
      let parsed;
      try { parsed = JSON.parse(line); }
      catch (e) { return fallback('对齐引擎输出非 JSON：' + line.slice(0, 120)); }
      if (!parsed || typeof parsed !== 'object') return fallback('对齐引擎输出格式异常');
      if (!Array.isArray(parsed.items)) parsed.items = [];
      // 数量对不上：整体降级，避免学生卡与结果错位
      if (parsed.items.length !== (payload.images || []).length) {
        return fallback('对齐引擎返回结果数量不符');
      }
      finish(parsed);
    });

    try {
      proc.stdin.write(JSON.stringify(payload) + '\n', 'utf8', (err) => {
        if (err) fallback('向对齐引擎写入失败：' + err.message);
      });
      proc.stdin.end();
    } catch (e) {
      fallback('向对齐引擎写入异常：' + (e && e.message ? e.message : String(e)));
    }
  });
}

/**
 * 对一组 dataUrl 学生卡做对齐；自动带上已保存的模板。
 * 返回 {status, items:[{image, status, correlation, reason}], error}
 * 每项 image 都是可直接用于 canvas 的 dataUrl。
 */
async function alignDataUrls(dataUrls, options) {
  const tpl = loadTemplate();
  if (!tpl) {
    return {
      ok: false, error: '未设置标准模板（空白答题卡）',
      items: dataUrls.map((u) => ({ image: u, status: 'fallback', correlation: 0, reason: '未设置标准模板' }))
    };
  }
  const payload = {
    template: dataUrlToBase64(tpl),
    images: dataUrls.map(dataUrlToBase64),
    options: options || {}
  };
  const out = await alignImages(payload);
  const items = (out.items || []).map((it, i) => ({
    image: it.image ? 'data:image/jpeg;base64,' + it.image : dataUrls[i],
    status: it.status || 'fallback',
    correlation: Number(it.correlation) || 0,
    corners: it.corners || null,
    reason: it.reason || ''
  }));
  return { ok: !!out.ok, items, error: out.error || '' };
}

module.exports = {
  resolveEngine,
  getAlignStatus,
  saveTemplate,
  loadTemplate,
  deleteTemplate,
  alignImages,
  alignDataUrls,
  dataUrlToBase64,
  templatePath,
  // 测试注入
  _ENGINE_SCRIPT: ENGINE_SCRIPT
};
