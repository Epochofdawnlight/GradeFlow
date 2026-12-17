#!/usr/bin/env node
/**
 * Sync the 文砚判 2.8.1 CommonJS core into packages/wenyan-core.
 *
 * Usage:
 *   node scripts/sync-wenyan-core.mjs --source <wenyan-pan-2.8.1-root> [--check]
 *
 * The upstream algorithms are copied byte-for-byte. src/llm.js receives exactly
 * two marked bridge patches (transport seam + no 30s connectivity timeout cap);
 * both anchors are asserted so an upstream change fails loudly instead of
 * silently dropping the bridge.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const TARGET_ROOT = path.join(REPO_ROOT, 'packages', 'wenyan-core');
const UPSTREAM_VERSION = '2.8.1';
const UPSTREAM_COMMIT = 'a1ddb47324cf3c060f2acb35060607e0c61f7a6a';

const REQUIRED_SRC = [
  'advice.js',
  'align.js',
  'assistant.js',
  'demo.js',
  'grader.js',
  'knowledge.js',
  'llm.js',
  'ocr-local.js',
  'omr-handwrite.js',
  'omr-locate.js',
  'pipeline.js',
  'presets.js',
  'prompts.js',
  'qid.js',
  'qid-detect.js',
  'reference.js',
  'rubric.js',
  'rubric-review.js',
  'scheduler.js',
  'second-read.js',
  'task-package.js',
  'zip.js',
];

const REQUIRED_PUBLIC = [
  'thinking.js',
  'memory-store.js',
  'omr.js',
  'roster.js',
  'qid-context.js',
  'knowledge-stats.js',
];

const FETCH_ANCHOR = `      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      });`;

const FETCH_REPLACEMENT = `      // NEUROMARK_BRIDGE: route the single HTTP attempt through the unified gateway transport when present.
      const __bridge = globalThis.__NEUROMARK_WENYAN_TRANSPORT__;
      const __init = {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      };
      const res = __bridge
        ? await __bridge(url, __init, { config, label, attempt })
        : await fetch(url, __init);`;

const TIMEOUT_ANCHOR = `    { timeoutMs: Math.min(Number(config.timeoutMs) || 60000, 30000), maxRetries: 0, logger, label: 'test' }`;
const TIMEOUT_REPLACEMENT = `    // NEUROMARK_BRIDGE: local models may cold-start for 28-35s; do not cap connectivity tests at 30s.
    { timeoutMs: Math.max(60000, Number(config.timeoutMs) || 90000), maxRetries: 0, logger, label: 'test' }`;

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function applyBridgePatches(fileName, contents) {
  if (fileName !== 'llm.js') {
    return { contents, patched: false };
  }
  if (!contents.includes(FETCH_ANCHOR)) {
    throw new Error('syncing llm.js failed: fetch transport anchor not found; upstream changed');
  }
  if (!contents.includes(TIMEOUT_ANCHOR)) {
    throw new Error('syncing llm.js failed: testConnection timeout anchor not found; upstream changed');
  }
  const patched = contents
    .replace(FETCH_ANCHOR, FETCH_REPLACEMENT)
    .replace(TIMEOUT_ANCHOR, TIMEOUT_REPLACEMENT);
  return { contents: patched, patched: true };
}

function parseArgs(argv) {
  let source = '';
  let check = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--check') {
      check = true;
    } else if (arg === '--source') {
      source = argv[index + 1] || '';
      index += 1;
    } else if (!arg.startsWith('--') && !source) {
      source = arg;
    }
  }
  const rawSource = source || process.env.WENYAN_SOURCE_DIR || '';
  return {
    source: rawSource ? path.resolve(rawSource) : '',
    check,
  };
}

async function readRequiredSource(sourceRoot) {
  if (!sourceRoot) {
    throw new Error('missing --source <wenyan-pan-2.8.1-root> (or WENYAN_SOURCE_DIR)');
  }
  const srcDir = path.join(sourceRoot, 'src');
  const publicDir = path.join(sourceRoot, 'public');
  const srcFiles = (await fs.readdir(srcDir, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => entry.name)
    .sort();

  for (const required of REQUIRED_SRC) {
    if (!srcFiles.includes(required)) {
      throw new Error(`upstream src is missing ${required}`);
    }
  }
  for (const required of REQUIRED_PUBLIC) {
    try {
      await fs.access(path.join(publicDir, required));
    } catch {
      throw new Error(`upstream public is missing ${required}`);
    }
  }

  const entries = [];
  for (const fileName of srcFiles) {
    const sourcePath = path.join(srcDir, fileName);
    const raw = await fs.readFile(sourcePath);
    const text = raw.toString('utf8');
    const patched = applyBridgePatches(fileName, text);
    entries.push({
      relativePath: path.posix.join('src', fileName),
      sourceSha256: sha256(raw),
      installedContent: Buffer.from(patched.contents, 'utf8'),
      patched: patched.patched,
    });
  }
  for (const fileName of REQUIRED_PUBLIC) {
    const sourcePath = path.join(publicDir, fileName);
    const raw = await fs.readFile(sourcePath);
    entries.push({
      relativePath: path.posix.join('public', fileName),
      sourceSha256: sha256(raw),
      installedContent: raw,
      patched: false,
    });
  }
  return entries;
}

function buildManifest(entries) {
  return {
    name: 'wenyan-pan',
    version: UPSTREAM_VERSION,
    upstreamCommit: UPSTREAM_COMMIT,
    source: 'wenyan-pan-public 2.8.1 (GitHub source archive snapshot)',
    patches: [
      'src/llm.js: callPrimary fetch -> globalThis.__NEUROMARK_WENYAN_TRANSPORT__ seam',
      'src/llm.js: testConnection timeout no longer capped at 30s',
    ],
    files: entries.map((entry) => ({
      path: entry.relativePath,
      sourceSha256: entry.sourceSha256,
      sha256: sha256(entry.installedContent),
      bytes: entry.installedContent.length,
      patched: entry.patched,
    })),
  };
}

async function writeOutput(entries) {
  await fs.mkdir(path.join(TARGET_ROOT, 'src'), { recursive: true });
  await fs.mkdir(path.join(TARGET_ROOT, 'public'), { recursive: true });
  for (const entry of entries) {
    const targetPath = path.join(TARGET_ROOT, ...entry.relativePath.split('/'));
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, entry.installedContent);
  }
  const manifest = buildManifest(entries);
  await fs.writeFile(
    path.join(TARGET_ROOT, 'upstream.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );
  return manifest;
}

async function checkOutput(entries) {
  const mismatches = [];
  for (const entry of entries) {
    const targetPath = path.join(TARGET_ROOT, ...entry.relativePath.split('/'));
    let installed;
    try {
      installed = await fs.readFile(targetPath);
    } catch {
      mismatches.push(`${entry.relativePath} (missing)`);
      continue;
    }
    if (!installed.equals(entry.installedContent)) {
      mismatches.push(`${entry.relativePath} (content differs)`);
    }
  }
  try {
    const installedManifest = JSON.parse(
      await fs.readFile(path.join(TARGET_ROOT, 'upstream.json'), 'utf8'),
    );
    const expectedManifest = buildManifest(entries);
    if (JSON.stringify(installedManifest) !== JSON.stringify(expectedManifest)) {
      mismatches.push('upstream.json (manifest differs from current source)');
    }
  } catch {
    mismatches.push('upstream.json (missing or invalid)');
  }
  if (mismatches.length) {
    throw new Error(`wenyan-core is out of sync:\n  ${mismatches.join('\n  ')}`);
  }
  return entries.length;
}

async function main() {
  const { source, check } = parseArgs(process.argv.slice(2));
  const entries = await readRequiredSource(source);
  if (check) {
    const count = await checkOutput(entries);
    console.log(`wenyan-core check OK: ${count} files match ${UPSTREAM_VERSION} source + bridge patches`);
    return;
  }
  const manifest = await writeOutput(entries);
  console.log(
    `synced wenyan-core ${manifest.version} (${manifest.files.length} files) from ${source}`,
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
