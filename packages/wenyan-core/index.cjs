'use strict';

/**
 * NeuroMark bridge entry for the 文砚判 2.8.1 CommonJS core.
 *
 * All upstream modules live under src/ and are loaded lazily. The only code
 * difference from 文砚判 2.8.1 is the transport seam in src/llm.js; see
 * upstream.json. Electron's ESM main process loads this file through
 * createRequire(import.meta.url).
 */

const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const manifest = require('./upstream.json');

const MODULE_MAP = Object.freeze({
  advice: 'advice',
  align: 'align',
  assistant: 'assistant',
  demo: 'demo',
  grader: 'grader',
  knowledge: 'knowledge',
  llm: 'llm',
  ocrLocal: 'ocr-local',
  omrHandwrite: 'omr-handwrite',
  omrLocate: 'omr-locate',
  pipeline: 'pipeline',
  presets: 'presets',
  prompts: 'prompts',
  qid: 'qid',
  qidDetect: 'qid-detect',
  reference: 'reference',
  rubric: 'rubric',
  rubricReview: 'rubric-review',
  scheduler: 'scheduler',
  secondRead: 'second-read',
  taskPackage: 'task-package',
  zip: 'zip',
});

const PUBLIC_MAP = Object.freeze({
  qidContext: 'qid-context',
  omr: 'omr',
  roster: 'roster',
  knowledgeStats: 'knowledge-stats',
});

const cache = new Map();

function loadModule(fileName) {
  if (cache.has(fileName)) {
    return cache.get(fileName);
  }
  const modulePath = path.join(__dirname, 'src', `${fileName}.js`);
  const loaded = require(modulePath);
  cache.set(fileName, loaded);
  return loaded;
}

function loadPublicModule(fileName) {
  if (cache.has(`public:${fileName}`)) {
    return cache.get(`public:${fileName}`);
  }
  const modulePath = path.join(__dirname, 'public', `${fileName}.js`);
  let loaded;
  if (fileName === 'roster') {
    // public/roster.js is a browser IIFE, not a CommonJS module. Run it in a
    // read-only window sandbox and use only its pure algorithm exports
    // (parseCsv / normName / nameScore / idRescue / suggestFor). The UI functions
    // in the same file are never invoked.
    const source = fs.readFileSync(modulePath, 'utf8');
    const sandbox = { window: {} };
    vm.runInNewContext(source, sandbox, {
      filename: 'wenyan-core/public/roster.js',
      timeout: 3000,
    });
    if (!sandbox.window.WYRoster) {
      throw new Error('roster.js did not expose window.WYRoster');
    }
    loaded = sandbox.window.WYRoster;
  } else {
    loaded = require(modulePath);
  }
  cache.set(`public:${fileName}`, loaded);
  return loaded;
}

function load(key) {
  const fileName = MODULE_MAP[key];
  if (!fileName) {
    throw new Error(`unknown wenyan-core module: ${key}`);
  }
  return loadModule(fileName);
}

const api = {
  version: manifest.version,
  upstreamCommit: manifest.upstreamCommit,
  moduleNames: Object.keys(MODULE_MAP),
  load,
  shutdown() {
    if (cache.has('ocr-local')) {
      try {
        cache.get('ocr-local').shutdownOcr();
      } catch {
        // Shutdown must never break Electron's before-quit path.
      }
    }
  },
};

for (const key of Object.keys(MODULE_MAP)) {
  Object.defineProperty(api, key, {
    enumerable: true,
    get() {
      return load(key);
    },
  });
}

for (const key of Object.keys(PUBLIC_MAP)) {
  Object.defineProperty(api, key, {
    enumerable: true,
    get() {
      return loadPublicModule(PUBLIC_MAP[key]);
    },
  });
}

module.exports = api;
