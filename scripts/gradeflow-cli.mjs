#!/usr/bin/env node
/**
 * 阅流（GradeFlow）命令行工具（供外部 Agent 与自动化脚本直接调用）。
 *
 * 运行机制：
 * 1. 若阅流桌面端正在运行：自动读取 %APPDATA%\gradeflow-client\.cli-bridge.json，
 *    通过本机 127.0.0.1 Bearer Token 桥接调用（实时同步 UI、无 SQLite 锁冲突）。
 * 2. 若桌面端未运行：自动拉起本机 阅流.exe --headless-cli 无窗口执行单条命令后退出。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function parseFlags(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function candidateBridgePaths() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return [
    path.join(appData, '阅流', '.cli-bridge.json'),
    path.join(appData, 'NeuroMark', '.cli-bridge.json'),
    path.join(appData, 'gradeflow-client', '.cli-bridge.json'),
    path.join(appData, 'neuromark-client', '.cli-bridge.json'),
  ];
}

function readBridgeDescriptor() {
  for (const p of candidateBridgePaths()) {
    if (!fs.existsSync(p)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (parsed && parsed.port && parsed.token) {
        return parsed;
      }
    } catch {
      // ignore stale file
    }
  }
  return null;
}

function findHeadlessExecutable() {
  const candidates = [
    process.env.GRADEFLOW_EXE,
    path.join(
      process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
      'Programs',
      'neuromark-client',
      '阅流.exe',
    ),
    path.join(REPO_ROOT, 'release', 'win-unpacked', '阅流.exe'),
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function mapCommandToAction(positionals, flags) {
  const [cmd, sub] = positionals;
  if (!cmd || cmd === 'help' || flags.help) {
    return { help: true };
  }
  if (cmd === 'status') {
    return { action: 'projects.list', args: {}, healthCheck: true };
  }
  if (cmd === 'action' && sub) {
    const rawArgs = flags.args ? JSON.parse(String(flags.args)) : {};
    return { action: sub, args: rawArgs };
  }
  if (cmd === 'projects') {
    if (sub === 'list') return { action: 'projects.list', args: {} };
    if (sub === 'create') return { action: 'projects.create', args: { name: flags.name } };
    if (sub === 'rename') return { action: 'projects.rename', args: { projectId: flags.project, name: flags.name } };
    if (sub === 'delete') return { action: 'projects.delete', args: { projectId: flags.project } };
    if (sub === 'status') return { action: 'projects.workflow_status', args: { projectId: flags.project } };
  }
  if (cmd === 'models') {
    if (sub === 'status') return { action: 'models.status', args: {} };
    if (sub === 'bind') return { action: 'models.bind_role', args: { role: flags.role, profileId: flags.profile || '' } };
  }
  if (cmd === 'files' && sub === 'inspect') {
    return {
      action: 'files.inspect',
      args: {
        filePath: flags.file,
        pageStart: flags['page-start'] ? Number(flags['page-start']) : undefined,
        pageEnd: flags['page-end'] ? Number(flags['page-end']) : undefined,
      },
    };
  }
  if (cmd === 'roster' && sub === 'import') {
    return { action: 'roster.import_file', args: { projectId: flags.project, filePath: flags.file, name: flags.name } };
  }
  if (cmd === 'papers' && sub === 'import') {
    const files = String(flags.files || flags.file || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return { action: 'papers.import', args: { projectId: flags.project, filePaths: files } };
  }
  if (cmd === 'exam') {
    if (sub === 'get') return { action: 'exam.get_config', args: { projectId: flags.project } };
    if (sub === 'set') {
      return {
        action: 'exam.update_config',
        args: {
          projectId: flags.project,
          subject: flags.subject,
          stage: flags.stage,
          passMode: flags['pass-mode'],
          recognitionEngine: flags['recognition-engine'],
          notes: flags.notes,
          gradingConcurrency: flags.concurrency ? Number(flags.concurrency) : undefined,
        },
      };
    }
    if (sub === 'generate-rubrics') {
      return { action: 'exam.generate_rubrics', args: { projectId: flags.project } };
    }
  }
  if (cmd === 'questions' && sub === 'upsert') {
    const file = String(flags.file || '');
    const questions = file ? JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')) : [];
    return { action: 'exam.upsert_questions', args: { projectId: flags.project, questions } };
  }
  if (cmd === 'grading') {
    if (sub === 'start') {
      return {
        action: 'grading.start',
        args: {
          projectId: flags.project,
          kind: flags.trial ? 'trial' : 'grading',
          gradeOnly: Boolean(flags['grade-only']),
          omrOnly: Boolean(flags['omr-only']),
          forceOcr: Boolean(flags['force-ocr']),
        },
      };
    }
    if (sub === 'status') return { action: 'grading.status', args: { projectId: flags.project } };
    if (sub === 'pause') return { action: 'grading.pause', args: { projectId: flags.project } };
  }
  if (cmd === 'results') {
    if (sub === 'summary') return { action: 'results.summary', args: { projectId: flags.project } };
    if (sub === 'error-cluster') return { action: 'results.error_cluster_data', args: { projectId: flags.project } };
  }
  if (cmd === 'export') {
    if (sub === 'excel') return { action: 'export.excel', args: { projectId: flags.project, outputPath: flags.out } };
    if (sub === 'diagnostic-cards') {
      return { action: 'export.diagnostic_cards_pdf', args: { projectId: flags.project, outputPath: flags.out } };
    }
  }
  throw new Error(`未知命令：${positionals.join(' ')}（运行 gradeflow --help 查看用法）`);
}

function printHelp() {
  console.log(`阅流 (GradeFlow) CLI - 面向外部 Agent 与自动化的命令行工具

常用命令（全部支持 --json 输出结构化结果）：
  gradeflow status --json
  gradeflow projects list --json
  gradeflow projects create --name "高一历史周练" --json
  gradeflow projects status --project <id> --json
  gradeflow projects delete --project <id> --yes --json
  gradeflow models status --json
  gradeflow models bind --role grader --profile <profileId> --json
  gradeflow files inspect --file <path> [--page-start 1 --page-end 4] --json
  gradeflow roster import --project <id> --file <roster.xlsx> --json
  gradeflow papers import --project <id> --files <a.pdf,b.jpg> --json
  gradeflow exam get --project <id> --json
  gradeflow exam set --project <id> --subject 历史 --stage 高一 --pass-mode two-pass --json
  gradeflow questions upsert --project <id> --file <questions.json> --json
  gradeflow grading start --project <id> [--trial] [--force-ocr] --json
  gradeflow grading status --project <id> --json
  gradeflow results summary --project <id> --json
  gradeflow results error-cluster --project <id> --json
  gradeflow export excel --project <id> --out <scores.xlsx> --json
  gradeflow export diagnostic-cards --project <id> --out <cards.pdf> --json
  gradeflow action <actionName> --args '<json>' [--yes] --json`);
}

async function runViaBridge(bridge, action, args, allowDestructive) {
  const res = await fetch(`http://127.0.0.1:${bridge.port}/v1/action`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bridge.token}`,
    },
    body: JSON.stringify({ action, args, allowDestructive }),
  });
  return res.json();
}

function runViaHeadless(exePath, action, args, allowDestructive) {
  const tmpFile = path.join(os.tmpdir(), `gradeflow-cli-${Date.now()}-${process.pid}.json`);
  fs.writeFileSync(tmpFile, JSON.stringify({ action, args, allowDestructive }), 'utf8');
  try {
    const child = spawnSync(
      exePath,
      ['--headless-cli', `--args-file=${tmpFile}`],
      { encoding: 'utf8', windowsHide: true, timeout: 120000 },
    );
    const stdout = String(child.stdout || '').trim();
    const lines = stdout.split(/\r?\n/).filter(Boolean);
    const lastJsonLine = [...lines].reverse().find((l) => l.startsWith('{'));
    if (lastJsonLine) {
      return JSON.parse(lastJsonLine);
    }
    throw new Error(child.stderr || stdout || `无头模式退出码 ${child.status}`);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

async function main() {
  const { positionals, flags } = parseFlags(process.argv.slice(2));
  const jsonMode = Boolean(flags.json);
  const allowDestructive = Boolean(flags.yes);

  let mapped;
  try {
    mapped = mapCommandToAction(positionals, flags);
  } catch (err) {
    const payload = { ok: false, error: { code: 'INVALID_ARGS', message: err.message } };
    console.log(jsonMode ? JSON.stringify(payload) : `参数错误：${err.message}`);
    process.exit(2);
  }

  if (mapped.help) {
    printHelp();
    process.exit(0);
  }

  let result;
  const bridge = readBridgeDescriptor();
  if (bridge) {
    try {
      result = await runViaBridge(bridge, mapped.action, mapped.args, allowDestructive);
    } catch {
      result = null;
    }
  }

  if (!result) {
    const exePath = findHeadlessExecutable();
    if (!exePath) {
      const payload = {
        ok: false,
        error: {
          code: 'APP_NOT_RUNNING',
          message: '未检测到运行中的阅流桌面端，且未找到 阅流.exe（可先打开阅流或设置 GRADEFLOW_EXE 环境变量）。',
        },
      };
      console.log(jsonMode ? JSON.stringify(payload) : payload.error.message);
      process.exit(1);
    }
    try {
      result = runViaHeadless(exePath, mapped.action, mapped.args, allowDestructive);
    } catch (err) {
      const payload = {
        ok: false,
        error: { code: 'HEADLESS_FAILED', message: err.message },
      };
      console.log(jsonMode ? JSON.stringify(payload) : `执行失败：${err.message}`);
      process.exit(1);
    }
  }

  if (jsonMode) {
    console.log(JSON.stringify(result));
  } else {
    console.log(result.summary || JSON.stringify(result, null, 2));
    if (Array.isArray(result.deepLinks) && result.deepLinks.length) {
      for (const link of result.deepLinks) {
        console.log(`  → ${link.label}: ${link.uri}`);
      }
    }
  }

  if (!result.ok) {
    if (result.error?.code === 'APPROVAL_REQUIRED') process.exit(4);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
