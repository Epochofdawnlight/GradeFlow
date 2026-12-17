/**
 * 模型调用展示用纯函数（第七轮：实时监控 / 用量上下文共用）。
 *
 * 这里只做格式化，不发请求；ModelMonitorPanel 与 UsagePanel 共用同一套
 * “学生 · 题号”与速度/百分比/耗时文案，避免两处口径漂移。
 */
import type {
  ModelMonitorCall,
  ModelMonitorGatewayActivity,
  ModelMonitorGatewayRequest,
} from '@preload/contracts';

/** 无数据占位。 */
export const DASH = '—';

/**
 * 题号形态：`37`、`37（1）`、`16(1)`、`37（1）（2）`、`1–5` / `1-5` 等。
 * 只有整段（按顿号/逗号/分号/空格切分后的每一项）都是题号时才包「第…题」。
 */
const QID_TOKEN_RE =
  /^\d+(?:\s*[（(]\s*\d+\s*[)）])*(?:\s*[-–—~～至]\s*\d+(?:\s*[（(]\s*\d+\s*[)）])*)?$/;

/** 题号内的空白规范化（只作用于题号形态，语义标签保持原样）。 */
function normalizeQidInner(inner: string): string {
  return inner
    .replace(/\s*([-–—~～至])\s*/g, '$1')
    .replace(/\s*([、,，;；])\s*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function isQidInner(inner: string): boolean {
  const cleaned = normalizeQidInner(inner);
  if (!cleaned) {
    return false;
  }
  const tokens = cleaned
    .split(/[、,，;；\s]+/)
    .map((token) => token.trim())
    .filter(Boolean);
  if (!tokens.length) {
    return false;
  }
  return tokens.every((token) => QID_TOKEN_RE.test(token));
}

/**
 * 把题目标签规范成“第 37（1） 题”，但**只对题号形态生效**。
 *
 * - 题号：`37` → `第 37 题`；`37（1）` → `第 37（1） 题`；`16(1)` → `第 16(1) 题`；
 *   `第37（1）题` → `第 37（1） 题`；`第37（1）、37（2）题` → `第 37（1）、37（2） 题`；
 *   `1–5` → `第 1–5 题`；
 * - 语义标签（第八轮语义化用量上下文）：`评分细则讨论`、`长期记忆`、`长期记忆（全局）`、
 *   `参考答案生成`、`整卷评分细则` 等原样返回，不再被硬包成「第…题」；
 * - 含非题号片段的列表（如 `第37（1）、…`）也原样返回，避免误改。
 */
export function formatQuestionLabel(label: string | null | undefined): string {
  const raw = (label ?? '').trim();
  if (!raw) {
    return '';
  }
  // 只剥掉整体的「第 … 题」外壳；语义标签（如 `评分细则讨论`）不会命中。
  let inner = raw;
  if (inner.startsWith('第')) {
    inner = inner.replace(/^第\s*/, '');
  }
  if (inner.endsWith('题')) {
    inner = inner.replace(/\s*题$/, '');
  }
  inner = inner.trim();
  if (!isQidInner(inner)) {
    return raw;
  }
  return `第 ${normalizeQidInner(inner)} 题`;
}

/**
 * 组装“学生 · 题号”上下文；两者都没有时返回 fallback。
 * 用量页 fallback 为 `全局 / 未关联答卷`；监控列表 fallback 为 `—`。
 */
export function formatCallContext(
  paperLabel: string | null | undefined,
  questionLabel: string | null | undefined,
  fallback: string = DASH,
): string {
  const parts: string[] = [];
  const paper = (paperLabel ?? '').trim();
  if (paper) {
    parts.push(paper);
  }
  const question = formatQuestionLabel(questionLabel);
  if (question) {
    parts.push(question);
  }
  return parts.length ? parts.join(' · ') : fallback;
}

/** 整数（带千分位）；null/NaN → `—`。 */
export function formatInteger(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) {
    return DASH;
  }
  return Math.round(value).toLocaleString('en-US');
}

/** 速度：`38.6 tok/s`；无数据 → `—`。 */
export function formatTokPerSecond(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) {
    return DASH;
  }
  return `${value.toFixed(1)} tok/s`;
}

/**
 * 百分比：传入 0..1 的比例（如 `0.066` → `6.6%`、`0` → `0.0%`）。
 * 若后端直接给百分数（> 1）也按百分数展示，避免 100 倍误差。
 */
export function formatPercent(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) {
    return DASH;
  }
  const pct = value <= 1 ? value * 100 : value;
  return `${pct.toFixed(1)}%`;
}

/** 毫秒：`7,959 ms`；无数据 → `—`。 */
export function formatMilliseconds(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) {
    return DASH;
  }
  return `${formatInteger(value)} ms`;
}

/** 耗时（秒，1 位小数，如 `174.2s`）。 */
export function formatDurationMs(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) {
    return DASH;
  }
  return `${(Math.max(0, value) / 1000).toFixed(1)}s`;
}

/** 进行中调用的已用时（秒，1 位小数，随 now 每 500ms 跳动）。 */
export function formatElapsedSeconds(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) {
    return DASH;
  }
  return `${Math.max(0, seconds).toFixed(1)}s`;
}

/** 采样时间 `HH:mm:ss`。 */
export function formatClock(iso: string | null | undefined): string {
  if (!iso) {
    return '';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return date.toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

const GATEWAY_STATE_LABELS: Record<string, string> = {
  unloaded: '未加载',
  idle: '空闲',
  reading: '读取提示词',
  prefill: '读取提示词',
  prefilling: '读取提示词',
  prompt: '读取提示词',
  prompting: '读取提示词',
  generating: '生成中',
  decode: '生成中',
  decoding: '生成中',
  running: '生成中',
  loading: '加载模型',
  switching: '切换模型',
  loaded: '已加载',
  stopped: '已停止',
  error: '异常',
  completed: '完成',
  failed: '失败',
};

/** 网关原始 state/phase/slot.state → 中文；未知值原样展示。 */
export function gatewayStateLabel(raw: string | null | undefined): string {
  const value = (raw ?? '').trim();
  if (!value) {
    return '';
  }
  return GATEWAY_STATE_LABELS[value.toLowerCase()] ?? value;
}

/** 网关当前活动：`空闲` / `读取提示词` / `生成中` / `未加载`；state 与 phase 不同时并列。 */
export function gatewayActivityLabel(
  activity: ModelMonitorGatewayActivity | null | undefined,
): string {
  if (!activity) {
    return '空闲';
  }
  const state = gatewayStateLabel(activity.state);
  const phase = gatewayStateLabel(activity.phase);
  if (state && phase && phase !== state) {
    return `${state} · ${phase}`;
  }
  return state || phase || '空闲';
}

/** 活动槽位状态（用于 title / aria）。 */
export function slotStateLabel(raw: string | null | undefined): string {
  return gatewayStateLabel(raw) || '空闲';
}

/** 应用内调用状态 → 中文。 */
export function callStatusLabel(status: string | null | undefined): string {
  switch (status) {
    case 'running':
      return '运行中';
    case 'completed':
      return '完成';
    case 'failed':
      return '失败';
    default:
      return status || DASH;
  }
}

/** 网关请求 finish 字段 → 中文。 */
export function gatewayFinishLabel(finish: string | null | undefined): string {
  switch ((finish ?? '').trim().toLowerCase()) {
    case 'stop':
      return '完成';
    case 'length':
      return '截断';
    case 'cancel':
    case 'cancelled':
    case 'canceled':
      return '已取消';
    case 'error':
    case 'failed':
      return '异常';
    default:
      return (finish ?? '').trim() || '完成';
  }
}

/**
 * token 复用率（0..1）：优先用网关实测的 `reusedTokens / promptTokens`，
 * 没有 token 数时退回后端算好的 `reuseRate`（0..1 比例）。
 */
export function reuseRatio(
  reusedTokens: number | null | undefined,
  promptTokens: number | null | undefined,
  fallbackRate?: number | null,
): number | null {
  if (
    reusedTokens != null &&
    promptTokens != null &&
    Number.isFinite(reusedTokens) &&
    Number.isFinite(promptTokens) &&
    promptTokens > 0
  ) {
    return reusedTokens / promptTokens;
  }
  if (fallbackRate != null && Number.isFinite(fallbackRate)) {
    return fallbackRate;
  }
  return null;
}

/** 调用已进行秒数（不早于 0）。 */
export function elapsedSecondsOf(startedAt: string, nowMs: number): number {
  const started = Date.parse(startedAt);
  if (Number.isNaN(started)) {
    return 0;
  }
  return Math.max(0, (nowMs - started) / 1000);
}

/** 应用内调用（进行中 / 最近）的展示字段。 */
export interface CallDisplay {
  context: string;
  taskLabel: string;
  taskSource: string;
  model: string;
  providerName: string;
  statusText: string;
  durationText: string;
  tokensText: string;
  inputText: string;
  outputText: string;
  prefillText: string;
  prefillSub: string;
  decodeText: string;
  decodeSub: string;
  reuseText: string;
  reuseSub: string;
}

function tokensPair(
  input: number | null | undefined,
  output: number | null | undefined,
): { text: string; inputText: string; outputText: string } {
  const inputText = input == null || !Number.isFinite(input) ? DASH : formatInteger(input);
  const outputText =
    output == null || !Number.isFinite(output) ? DASH : formatInteger(output);
  if (inputText === DASH && outputText === DASH) {
    return { text: DASH, inputText, outputText };
  }
  return { text: `${inputText} / ${outputText}`, inputText, outputText };
}

function engineMetrics(call: ModelMonitorCall): {
  prefillText: string;
  prefillSub: string;
  decodeText: string;
  decodeSub: string;
} {
  const engine = call.engine;
  if (engine) {
    return {
      prefillText: formatTokPerSecond(engine.prefillTokPerSecond),
      prefillSub: formatMilliseconds(engine.prefillMs),
      decodeText: formatTokPerSecond(engine.decodeTokPerSecond),
      decodeSub: formatMilliseconds(engine.decodeMs),
    };
  }
  if (call.estimatedDecodeTokPerSecond != null) {
    return {
      prefillText: DASH,
      prefillSub: DASH,
      decodeText: `≈ ${formatTokPerSecond(call.estimatedDecodeTokPerSecond)}`,
      decodeSub: '估算（无引擎实测）',
    };
  }
  return {
    prefillText: DASH,
    prefillSub: DASH,
    decodeText: DASH,
    decodeSub: '',
  };
}

/**
 * 把应用内调用整理成监控列表所需的全部文案。
 * `engine === null` 时 prefill/decode 显示 `—`；decode 有估算时显示 `≈ x tok/s`。
 */
export function describeCall(
  call: ModelMonitorCall,
  options: { fallbackContext?: string } = {},
): CallDisplay {
  const { prefillText, prefillSub, decodeText, decodeSub } = engineMetrics(call);
  const tokens = tokensPair(call.inputTokens, call.outputTokens);
  const engineReused = call.engine?.reusedTokens ?? null;
  const cacheRead = call.cacheReadTokens ?? null;
  const primaryReused = engineReused ?? cacheRead;
  const reuseText =
    primaryReused == null || !Number.isFinite(primaryReused)
      ? DASH
      : formatInteger(primaryReused);
  let reuseSub: string;
  if (cacheRead != null && Number.isFinite(cacheRead)) {
    reuseSub = `缓存读 ${formatInteger(cacheRead)}`;
  } else if (engineReused != null) {
    reuseSub = '网关复用';
  } else {
    reuseSub = DASH;
  }
  return {
    context: formatCallContext(
      call.paperLabel,
      call.questionLabel,
      options.fallbackContext ?? DASH,
    ),
    taskLabel: (call.label || call.sourceLabel || '').trim(),
    taskSource: (call.sourceLabel || '').trim(),
    model: (call.model || '').trim(),
    providerName: (call.providerName || '').trim(),
    statusText: callStatusLabel(call.status),
    durationText: formatDurationMs(call.durationMs),
    tokensText: tokens.text,
    inputText: tokens.inputText,
    outputText: tokens.outputText,
    prefillText,
    prefillSub,
    decodeText,
    decodeSub,
    reuseText,
    reuseSub,
  };
}

/** 网关最近请求（外部/未归属）的展示字段。 */
export interface GatewayRequestDisplay {
  context: string;
  taskLabel: string;
  whenText: string;
  durationText: string;
  tokensText: string;
  prefillText: string;
  prefillSub: string;
  decodeText: string;
  decodeSub: string;
  reuseText: string;
  reuseSub: string;
  statusText: string;
}

export function describeGatewayRequest(
  request: ModelMonitorGatewayRequest,
): GatewayRequestDisplay {
  const tokens = tokensPair(request.promptTokens, request.outputTokens);
  const reuseText =
    request.reusedTokens == null || !Number.isFinite(request.reusedTokens)
      ? DASH
      : formatInteger(request.reusedTokens);
  const reuseSub =
    request.promptTokens == null || !Number.isFinite(request.promptTokens)
      ? DASH
      : `提示 ${formatInteger(request.promptTokens)}`;
  return {
    context: '外部/未归属',
    taskLabel: '网关直连 · 未匹配',
    whenText: formatClock(request.startedAt),
    durationText: formatDurationMs(request.durationMs),
    tokensText: tokens.text,
    prefillText: formatTokPerSecond(request.prefillTokPerSecond),
    prefillSub: formatMilliseconds(request.prefillMs),
    decodeText: formatTokPerSecond(request.decodeTokPerSecond),
    decodeSub:
      request.firstTokenSeconds != null
        ? `首字 ${request.firstTokenSeconds.toFixed(1)}s`
        : formatMilliseconds(request.decodeMs),
    reuseText,
    reuseSub,
    statusText: gatewayFinishLabel(request.finish),
  };
}
