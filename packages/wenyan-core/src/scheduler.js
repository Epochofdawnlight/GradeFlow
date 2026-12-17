'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const sheets = new AsyncLocalStorage();

async function runMeasured(fn) {
  const started = Date.now();
  const usage = {
    calls: 0, retries: 0, fallbacks: 0, failures: 0, errors: {},
    inputTokens: 0, outputTokens: 0, estimated: 0, cost: 0,
    unpriced: 0, elapsedMs: 0, waitMs: 0, byModel: {}
  };
  return sheets.run(usage, async () => {
    try { return { result: await fn(), usage }; }
    catch (err) { if (err instanceof Error) err.usage = usage; throw err; }
    finally { usage.elapsedMs = Date.now() - started; }
  });
}

function cancelled() {
  return Object.assign(new Error('已取消'), { code: 'ABORTED' });
}

async function waitRetry(ms, signal) {
  const start = Date.now();
  try { await delay(ms, null, { signal: signal || undefined }); }
  catch (error) { if (signal && signal.aborted) throw cancelled(); throw error; }
  finally {
    const usage = sheets.getStore();
    if (usage) usage.waitMs += Date.now() - start;
  }
}

function positive(value, fallback = 0) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// 以发出请求的时刻计入滑动窗口。长请求结束时仅更新原来的预约，不重复计数。
class Scheduler {
  constructor(windowMs = 60000) {
    this.windowMs = windowMs;
    this.groups = new Map();
  }

  acquire(key, policy, tokens, signal) {
    if (signal && signal.aborted) return Promise.reject(cancelled());
    const model = policy.model || '';
    const cap = Math.min(8, positive(policy.concurrency, 2));
    const rpm = positive(policy.rpm);
    const tpm = positive(policy.tpm);
    if (tpm && tokens > tpm) {
      const usage = sheets.getStore();
      if (usage) {
        usage.failures++;
        usage.errors.TPM_EXCEEDED = (usage.errors.TPM_EXCEEDED || 0) + 1;
      }
      return Promise.reject(Object.assign(new Error('单次预计用量超过 TPM，请调高限额或缩小单次请求'), { code: 'TPM_EXCEEDED' }));
    }
    let group = this.groups.get(key);
    if (!group) {
      group = { queue: [], active: new Set(), history: [], timer: null, blockedUntil: 0 };
      this.groups.set(key, group);
    }
    return new Promise((resolve, reject) => {
      const job = { resolve, model, cap, rpm, tpm, tokens, signal };
      job.abort = () => {
        group.queue.splice(group.queue.indexOf(job), 1);
        reject(cancelled());
        this.pump(key, group);
      };
      group.queue.push(job);
      if (signal) signal.addEventListener('abort', job.abort, { once: true });
      this.pump(key, group);
    });
  }

  pump(key, group) {
    clearTimeout(group.timer);
    const now = Date.now();
    const { history, active, queue } = group;
    while (history.length && history[0].expires <= now) history.shift();
    let wake = Infinity;
    const waiting = new Set();
    // 同一模型按先进先出。某个模型达到限额时，其他模型仍可使用该接口。
    for (const job of queue.slice()) {
      if (group.blockedUntil > now) { wake = group.blockedUntil; break; }
      if (waiting.has(job.model)) continue;
      const cap = Math.min(job.cap, ...Array.from(active, slot => slot.cap));
      if (active.size >= cap) break;
      if (job.rpm || job.tpm) {
        const records = history.filter(r => r.model === job.model);
        if ((job.rpm && records.length >= job.rpm) ||
            (job.tpm && records.reduce((n, r) => n + r.tokens, job.tokens) > job.tpm)) {
          waiting.add(job.model);
          wake = Math.min(wake, records[0].expires);
          continue;
        }
      }
      queue.splice(queue.indexOf(job), 1);
      if (job.signal) job.signal.removeEventListener('abort', job.abort);
      const slot = { expires: now + this.windowMs, cap: job.cap, tokens: job.tokens, model: job.model };
      history.push(slot);
      active.add(slot);
      job.resolve((actual, cooldown = 0) => {
        if (!active.delete(slot)) return;
        if (Number.isFinite(actual)) slot.tokens = Math.max(0, actual);
        group.blockedUntil = Math.max(group.blockedUntil, Date.now() + cooldown);
        this.pump(key, group);
      });
    }
    if (!queue.length && !active.size) {
      wake = Math.max(group.blockedUntil, history.length ? history[history.length - 1].expires : 0);
      if (wake <= now) { this.groups.delete(key); return; }
    }
    if (Number.isFinite(wake)) {
      group.timer = setTimeout(() => this.pump(key, group), Math.max(1, wake - now));
      if (!queue.length) group.timer.unref();
    }
  }
}

const scheduler = new Scheduler();

function textTokens(text) {
  const s = String(text || '');
  const ascii = (s.match(/[\x00-\x7f]/g) || []).length;
  return Math.ceil(ascii / 4) + s.length - ascii;
}

function estimateInput(messages) {
  let n = 0;
  for (const message of messages) {
    n += 4;
    if (!Array.isArray(message.content)) n += textTokens(message.content);
    else for (const part of message.content) {
      n += part.type === 'image_url' ? 1024 : textTokens(part.text);
    }
  }
  return n;
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function endpointKey(url) {
  try {
    const parsed = new URL(url);
    return digest(parsed.origin + parsed.pathname.replace(/\/+$/, ''));
  } catch { return digest(url); }
}

async function startAttempt(url, body, config, attempt, fallback) {
  const policy = config.policy || {};
  const start = Date.now();
  const usage = sheets.getStore();
  const input = estimateInput(body.messages);
  const reserve = input + positive(body.max_tokens || body.max_completion_tokens, 512);
  const model = digest(String(body.model));
  const release = await scheduler.acquire(endpointKey(url), {
    model, concurrency: policy.concurrency || config.concurrency, rpm: policy.rpm, tpm: policy.tpm
  }, reserve, config.signal);
  if (usage) {
    usage.waitMs += Date.now() - start;
    usage.calls++;
    if (attempt) usage.retries++;
    else if (fallback) usage.fallbacks++;
  }
  return (error, raw, output, cooldown) => {
    const prompt = raw && (raw.prompt_tokens ?? raw.input_tokens);
    const completion = raw && (raw.completion_tokens ?? raw.output_tokens);
    const estimated = !(Number.isFinite(prompt) && Number.isFinite(completion));
    const inputTokens = Number.isFinite(prompt) ? Math.max(0, prompt) : input;
    const outputTokens = Number.isFinite(completion) ? Math.max(0, completion) : textTokens(output);
    // 失败且没有回传 usage 时保留预约，费用未知，不将其计成已确认消耗。
    const unknown = error && !raw;
    release(unknown ? undefined : inputTokens + outputTokens, cooldown);
    if (!usage) return;
    if (error) usage.errors[error.code] = (usage.errors[error.code] || 0) + 1;
    const id = digest(endpointKey(url) + model).slice(0, 12);
    const row = usage.byModel[id] ||= { calls: 0, failures: 0, inputTokens: 0, outputTokens: 0, cost: 0, estimated: 0, unpriced: 0 };
    row.calls++;
    const priced = [policy.inputPrice, policy.outputPrice].every(v => Number.isFinite(v) && v >= 0);
    for (const stats of [row, usage]) {
      if (error) stats.failures++;
      if (unknown || !priced) stats.unpriced++;
      if (unknown) continue;
      if (estimated) stats.estimated++;
      stats.inputTokens += inputTokens;
      stats.outputTokens += outputTokens;
      if (priced) stats.cost += (inputTokens * policy.inputPrice + outputTokens * policy.outputPrice) / 1e6;
    }
  };
}

module.exports = { Scheduler, startAttempt, waitRetry, runMeasured };
