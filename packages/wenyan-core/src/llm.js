'use strict';

/**
 * 可配置的外部 AI 大模型接口客户端（OpenAI 兼容 /chat/completions）。
 *
 * 能力：超时控制、指数退避重试、鉴权方式切换、附加请求头、错误归一化、日志脱敏。
 */

const { startAttempt, waitRetry } = require('./scheduler');
const DEFAULT_ENDPOINT_SUFFIX = '/chat/completions';

class LlmError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'LlmError';
    this.code = code;
    this.details = details || {};
  }
}

/** 日志脱敏：任何情况下都不打印完整 Key。 */
function maskKey(key) {
  if (!key) return '(未设置)';
  const s = String(key);
  if (s.length <= 8) return '***';
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

function maskHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    out[k] = /key|token|secret|authorization/i.test(k) ? maskKey(v) : v;
  }
  return out;
}

function resolveEndpoint(config) {
  if (config.endpoint && String(config.endpoint).trim()) {
    return String(config.endpoint).trim();
  }
  const base = String(config.baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new LlmError('CONFIG_MISSING', '未配置接口地址（Base URL）');
  return base + DEFAULT_ENDPOINT_SUFFIX;
}

function buildHeaders(config) {
  const headers = { 'Content-Type': 'application/json' };
  const authType = config.authType || 'bearer';
  if (authType === 'bearer' && config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  } else if (authType === 'x-api-key' && config.apiKey) {
    headers['x-api-key'] = config.apiKey;
  }
  if (config.extraHeaders && String(config.extraHeaders).trim()) {
    let extra;
    try {
      extra = JSON.parse(config.extraHeaders);
    } catch (e) {
      throw new LlmError('CONFIG_INVALID', '附加请求头不是合法的 JSON');
    }
    if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
      for (const [k, v] of Object.entries(extra)) headers[k] = String(v);
    }
  }
  return headers;
}

/**
 * 从模型返回文本中提取 JSON。
 *
 * 推理模型（DeepSeek-R1/Qwen3/o1）回退后的 reasoning_content 常混着大段思考文字，
 * 简单取「第一个 { 到最后一个 }」会被思考文字里的花括号切坏。这里改成：
 *   1) 逐个 { 扫描，用括号配对找出每一个**完整**候选对象；
 *   2) 收集所有代码块（```json ... ```）；
 *   3) 按「结构特征」优先选最像答题结果的那个（含 items/results/sheet 等键）；
 *   4) 兜底修复尾随逗号、全角冒号引号、外层 [ ... ] 包裹。
 */
/**
 * 剥掉模型把思考过程混进正文时常见的 <think>...</think> 包裹。
 * 思考段里经常出现示例 JSON（如 {"answer":"A"}），不剥掉会被误当成最终答案。
 */
function stripThinkTags(text) {
  return String(text === null || text === undefined ? '' : text)
    .replace(/<think\b[^>]*>[\s\S]*?<\/think\s*>/gi, '')
    .replace(/<think\b[^>]*>[\s\S]*$/i, '') // 未闭合的思考块：丢到结尾
    .trim();
}

/**
 * 把 JSON 字符串字面量内部的非法字符修复为合法转义：
 *   1) 所有 < 0x20 的裸控制字符（换行/回车/制表符/退格/换页/\u0001 等）→ \n \r \t \uXXXX；
 *   2) 裸反斜杠（后面不跟合法转义字符 " \ / b f n r t u）→ 双写为 \\。
 *
 * 背景：模型把思考过程写进 reason 等字段时，常带未转义的换行，
 * 导致整份返回 JSON.parse 失败（Bad control character in string literal），
 * extractJson 兜底只捞到第一个内层小对象，results 数组整体丢失、全部题目按 0 分计。
 * 状态机只在字符串内部做替换，字符串外的换行（合法排版）保持原样。
 */
const VALID_ESCAPE_CHARS = '"\\/bfnrtu';
function escapeControlCharsInStrings(src) {
  let out = '';
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src.charAt(i);
    if (inStr) {
      if (escaped) { out += ch; escaped = false; continue; }
      if (ch === '\\') {
        const next = src.charAt(i + 1);
        if (next && VALID_ESCAPE_CHARS.indexOf(next) >= 0) {
          out += '\\';
          escaped = true;
        } else {
          out += '\\\\'; // 裸反斜杠（如数学答案 "y = kx \ 1"）→ 双写；next 若为引号仍按字符串结束处理
        }
        continue;
      }
      if (ch === '"') { inStr = false; out += ch; continue; }
      const code = src.charCodeAt(i);
      if (code < 0x20) {
        if (ch === '\n') out += '\\n';
        else if (ch === '\r') out += '\\r';
        else if (ch === '\t') out += '\\t';
        else out += '\\u' + code.toString(16).padStart(4, '0');
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"') inStr = true;
    out += ch;
  }
  if (escaped) out += '\\\\'; // 悬空反斜杠兜底，避免丢字符
  return out;
}

/**
 * 把字符串值内部的裸半角双引号转义成 \"（1.2.28，仅助手链路启用）。
 *
 * 背景：历史/语文材料里满是引文，模型经常写成
 *   "16（1）": "……开通漕渠的建议："渠下民田万余顷……"汉武帝赞同……"
 * 这个裸 " 会让 JSON 字符串提前结束，整份对象语法作废，
 * extractJson 连内层片段都捞不到（字符串边界已彻底错乱），
 * 表现为「模型明明回全了、助手却没给出回复、草稿一条没有」。
 *
 * 判定规则：遇到 " 时向后看第一个非空格字符——
 * 是 , : } ] 换行或已到文末 → 这是合法的字符串收尾；
 * 否则（如紧跟汉字、书名号、全角逗号）→ 这是正文里的引号，转义掉。
 * 只在原样解析已经失败后才作为候选尝试，因此不会让本来能解析的返回变更坏。
 */
const STRING_END_AFTER = /[,:\}\]\r\n]/;
function escapeBareQuotesInStrings(src) {
  const text = String(src === null || src === undefined ? '' : src);
  let out = '';
  let inStr = false;
  let escaped = false;
  let fixed = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (inStr) {
      if (escaped) { out += ch; escaped = false; continue; }
      if (ch === '\\') { out += ch; escaped = true; continue; }
      if (ch === '"') {
        let k = i + 1;
        while (k < text.length && (text.charAt(k) === ' ' || text.charAt(k) === '\t')) k++;
        const next = text.charAt(k);
        if (next === '' || STRING_END_AFTER.test(next)) {
          inStr = false;
          out += ch;
        } else {
          out += '\\"';
          fixed++;
        }
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"') inStr = true;
    out += ch;
  }
  if (escaped) out += '\\\\';
  return { text: out, fixed };
}

/** 从 JSON.parse 的报错里取出字符位置，并给出前后各 80 字的上下文，供诊断展示。 */
function parseErrorHint(src) {
  const text = String(src === null || src === undefined ? '' : src);
  if (!text) return null;
  try {
    JSON.parse(text);
    return null;
  } catch (e) {
    const msg = String((e && e.message) || '');
    // Node 有两种措辞：短文本给「at position N」，长文本只给「..."片段" is not valid JSON」，
    // 后者用片段反查位置，否则老师看到的永远只是一句「解析失败」。
    const short = (msg.replace(/\.\.\.[\s\S]*$/, '').replace(/\s+in JSON[\s\S]*$/, '').trim()) || msg.slice(0, 80);
    let pos = -1;
    const byPos = msg.match(/position (\d+)/);
    const byLineCol = msg.match(/line (\d+) column (\d+)/);
    const bySnippet = msg.match(/"([\s\S]{1,120}?)"\s+is not valid JSON/);
    if (byPos) pos = Number(byPos[1]);
    else if (byLineCol) {
      const lines = text.split('\n');
      const upto = lines.slice(0, Math.max(0, Number(byLineCol[1]) - 1)).reduce((n, l) => n + l.length + 1, 0);
      pos = upto + Math.max(0, Number(byLineCol[2]) - 1);
    } else if (bySnippet) {
      const at = text.indexOf(bySnippet[1]);
      if (at >= 0) pos = at + Math.floor(bySnippet[1].length / 2);
    }
    if (pos < 0 || pos > text.length) return { message: short, position: -1, context: '' };
    return {
      message: short,
      position: pos,
      context: text.slice(Math.max(0, pos - 80), pos + 80)
    };
  }
}

/** 对单个 JSON 片段做与 extractJson 相同的归一化修复，逐个候选尝试解析。 */
function parseJsonFragment(frag) {
  const s = String(frag).trim();
  if (!s) return null;
  const candidates = [s];
  const escapedCtl = escapeControlCharsInStrings(s);
  if (escapedCtl !== s) candidates.push(escapedCtl);
  const half = s.replace(/：/g, ':').replace(/，/g, ',').replace(/[“"]/g, '"').replace(/[”"]/g, '"');
  if (half !== s) {
    candidates.push(half);
    candidates.push(escapeControlCharsInStrings(half));
  }
  const base = candidates.slice();
  base.forEach((c) => candidates.push(c.replace(/,\s*([}\]])/g, '$1')));
  for (const c of candidates) {
    try {
      const v = JSON.parse(c);
      if (v && typeof v === 'object') return v;
    } catch (e) { /* 尝试下一个候选 */ }
  }
  return null;
}

/**
 * 逐项抢救解析（salvage）：整份 JSON 因个别条目含非法内容（裸双引号、截断等）
 * 无法整体解析时，从每个 `{` 起做括号配对，把每一个**平衡**的片段单独解析，
 * 只采纳含 qid 的单题条目（或含 results/items 数组的完整结构）。
 *
 * 效果：从「一处坏、整卷 0 分全复核」降级为「一处坏、只坏那一题」。
 * 坏条目本身（如 reason 内含裸双引号导致字符串边界无法判定）解析不了，
 * 对应题目照常走人工复核——这正是复核机制该干的活。
 */
function salvageResultItems(text) {
  const raw = stripThinkTags(text);
  if (!raw || raw.indexOf('{') < 0) return [];
  const out = [];
  const seen = new Set();
  const push = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    // 与 pipeline.normalizeItems 的字段兼容一致：qid / id / question 任一即可
    if (obj.qid === undefined && obj.id === undefined && obj.question === undefined) return;
    const qidVal = obj.qid !== undefined ? obj.qid : (obj.id !== undefined ? obj.id : obj.question);
    if (qidVal === null || !String(qidVal).trim()) return;
    const key = String(qidVal) + '|' + JSON.stringify(obj);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(obj);
  };
  for (let i = 0; i < raw.length; i++) {
    if (raw.charAt(i) !== '{') continue;
    // 从当前 { 起做括号配对（跳过字符串内部的花括号）
    let depth = 0;
    let inStr = false;
    let escaped = false;
    let end = -1;
    for (let j = i; j < raw.length; j++) {
      const ch = raw.charAt(j);
      if (inStr) {
        if (escaped) { escaped = false; continue; }
        if (ch === '\\') { escaped = true; continue; }
        if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) { end = j; break; }
      }
    }
    if (end < 0) continue; // 不平衡（截断/裸引号扰乱配对）：跳过，从下一个 { 再试
    const frag = raw.slice(i, end + 1);
    const parsed = parseJsonFragment(frag);
    const before = out.length;
    if (parsed) {
      if (Array.isArray(parsed.results)) parsed.results.forEach(push);
      else if (Array.isArray(parsed.items)) parsed.items.forEach(push);
      else push(parsed);
    }
    // 只有确实捞到条目才跳过内部；解析失败或没捞到时继续扫描内层片段——
    // 「整份坏、内部条目好」正是抢救解析要覆盖的主场景。
    if (out.length > before) i = end;
  }
  return out;
}

function extractJson(text, opts = {}) {
  if (text === null || text === undefined) return null;
  let raw = stripThinkTags(text);
  if (!raw) return null;

  const candidates = [];

  // 1) 所有代码块内容
  const fencedMatches = raw.matchAll(/```(?:json|JSON)?\s*([\s\S]*?)```/g);
  for (const m of fencedMatches) {
    if (m[1] && m[1].trim()) candidates.push(m[1].trim());
  }

  // 2) 逐个 { 扫描，按括号配对截取完整对象（跳过字符串内的花括号）
  function scanBraces(src) {
    for (let i = 0; i < src.length; i++) {
      if (src.charAt(i) !== '{') continue;
      let depth = 0;
      let inStr = false;
      let escaped = false;
      for (let j = i; j < src.length; j++) {
        const ch = src.charAt(j);
        if (inStr) {
          if (escaped) { escaped = false; continue; }
          if (ch === '\\') { escaped = true; continue; }
          if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') { inStr = true; continue; }
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            candidates.push(src.slice(i, j + 1));
            break;
          }
        }
      }
    }
  }
  scanBraces(raw);

  // 3) 全文与首尾花括号（保留原有兜底）
  candidates.push(raw);
  const firstBrace = raw.indexOf('{');
  const lastBrace = raw.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(raw.slice(firstBrace, lastBrace + 1));
  }

  // 归一化：修复常见生成瑕疵
  function normalize(c) {
    const out = [];
    const s = String(c).trim();
    out.push(s);
    // 字符串内裸控制字符 → 转义；裸反斜杠 → 双写（模型把思考过程/数学式写进字段值的常见瑕疵）
    const escapedCtl = escapeControlCharsInStrings(s);
    if (escapedCtl !== s) out.push(escapedCtl);
    // 全角冒号/引号/逗号 → 半角
    const half = s.replace(/：/g, ':').replace(/，/g, ',')
      .replace(/[“"]/g, '"').replace(/[”"]/g, '"');
    if (half !== s) {
      out.push(half);
      const halfEsc = escapeControlCharsInStrings(half);
      if (halfEsc !== half) out.push(halfEsc); // 全角修复 + 控制字符修复组合
    }
    // 尾随逗号
    out.push(s.replace(/,\s*([}\]])/g, '$1'));
    out.push(escapedCtl.replace(/,\s*([}\]])/g, '$1'));
    if (half !== s) out.push(half.replace(/,\s*([}\]])/g, '$1'));
    // 外层 [ { ... } ] 包裹
    out.push(s.replace(/^\[\s*/, '').replace(/\s*\]$/, ''));
    // 字符串内裸半角双引号 → 转义（1.2.28）：由调用方按需开启。
    if (opts.repairBareQuotes) {
      const bare = escapeBareQuotesInStrings(s);
      if (bare.fixed > 0) {
        out.push(bare.text);
        out.push(escapeControlCharsInStrings(bare.text));
        out.push(bare.text.replace(/,\s*([}\]])/g, '$1'));
      }
    }
    return out;
  }

  // 结构特征打分：默认面向阅卷结果；助手场景可用 preferredKeys 改为面向 reply 等键。
  // 旧的打分表会把思考片段里的 {"answer":"A"} 当成比最终 {"reply":"..."} 更好的候选。
  const GOOD_KEYS = ['items', 'results', 'sheet', 'question', 'answer', 'head', 'student_id', 'student_name'];
  const preferred = Array.isArray(opts.preferredKeys) ? opts.preferredKeys.filter(Boolean) : [];
  function score(obj) {
    if (!obj || typeof obj !== 'object') return -1;
    let n = 0;
    const keys = Object.keys(obj);
    if (preferred.length) {
      // 只按助手输出的结构打分，避免阅卷键抢走最终答案
      preferred.forEach((k, i) => { if (keys.indexOf(k) >= 0) n += 100 - i; });
      return n;
    }
    GOOD_KEYS.forEach((k) => { if (keys.indexOf(k) >= 0) n += 10; });
    if (Array.isArray(obj.items)) n += Math.min(20, obj.items.length * 2);
    if (Array.isArray(obj.results)) n += Math.min(20, obj.results.length * 2);
    return n;
  }

  let best = null;
  let bestScore = -1;
  for (const c of candidates) {
    if (!c) continue;
    for (const normalized of normalize(c)) {
      let parsed = null;
      try { parsed = JSON.parse(normalized); }
      catch (e) { continue; }
      if (!parsed || typeof parsed !== 'object') continue;
      const s = score(parsed);
      if (s > bestScore) { bestScore = s; best = parsed; }
    }
  }
  return best;
}

/**
 * 解析失败时用的诊断信息：原文摘要 + 花括号配对情况。
 */
function describeJsonFailure(text) {
  const raw = String(text === undefined || text === null ? '' : text);
  let opens = 0;
  let closes = 0;
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charAt(i);
    if (inStr) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') opens++;
    else if (ch === '}') closes++;
  }
  const trimmed = raw.trim();
  const noJsonObject = opens === 0 && closes === 0;
  const unbalancedTail = raw.lastIndexOf('{') > raw.lastIndexOf('}');
  const looksTruncated = opens > closes && (trimmed.charAt(0) === '{' || unbalancedTail);
  const reasoningLike = /^(我们需要|我们来看|让我|我需要|We need|Let me)/i.test(trimmed) ||
    /思考过程|分析一下|先看看|需要注意/.test(trimmed.slice(0, 120));
  let reason = 'json_parse_failed';
  if (noJsonObject && reasoningLike) reason = 'reasoning_in_content';
  else if (noJsonObject) reason = 'no_json_object';
  else if (looksTruncated) reason = 'truncated';
  else if (opens !== closes) reason = 'unbalanced_braces';

  // 花括号配平时上面四个分支都命中不了，reason 会落到默认值 json_parse_failed，
  // 单看这句话等于没说。补一份 JSON.parse 的真实报错位置与断点上下文（1.2.28）。
  let parseError = null;
  if (reason === 'json_parse_failed') {
    const fenced = trimmed.match(/```(?:json|JSON)?\s*([\s\S]*?)```/);
    parseError = parseErrorHint(fenced && fenced[1].trim() ? fenced[1].trim() : trimmed);
  }

  return {
    preview: raw.slice(0, 1200),
    length: raw.length,
    openBraces: opens,
    closeBraces: closes,
    hasFence: /```/.test(raw),
    noJsonObject: noJsonObject,
    plainTextLikely: noJsonObject && !/```/.test(raw) && !/[\[\]]/.test(raw),
    reasoningLike: reasoningLike,
    looksTruncated: looksTruncated,
    parseError: parseError,
    reason: reason
  };
}

const TRANSIENT = new Set(['NETWORK_ERROR', 'SERVER_ERROR', 'RATE_LIMITED', 'TIMEOUT']);

function retryAfterMs(res) {
  const value = res.headers && res.headers.get && res.headers.get('retry-after');
  if (!value) return 0;
  const ms = Number.isFinite(Number(value)) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.min(600000, Math.max(0, ms)) : 0;
}

/**
 * 平台返回的「额度 / 套餐」类错误常被放在 401/403/429 里，不能一律翻译成鉴权失败。
 * 这里从错误体里提取可读信息，既用于分类，也用于把真实原因透出给用户。
 */
const QUOTA_HINT_RE = /insufficient[_ -]?quota|quota[_ -]?(exceeded|exhausted|used[_ -]?up)|out[_ -]?of[_ -]?(quota|credits?|balance)|credits?[_ -]?(exhausted|insufficient|depleted|used[_ -]?up)|balance[_ -]?(insufficient|not enough|depleted)|unpurchased|not[_ -]?purchased|payment[_ -]?required|billing|欠费|额度(不足|耗尽|用完)|余额(不足|耗尽)|未开通|套餐(已)?到期|资源包(已)?用完/i;

/**
 * 单卷属性类拒绝：内容审查拦截、上下文/输入超长。它们只说明「这一份」过不去，
 * 换一份可能就正常。以前它们和「模型名/地址写错」共用 BAD_REQUEST，而 BAD_REQUEST 在
 * server.js 的 CHANNEL_FATAL_CODES 里，于是敏感卷或超长卷会让整批中止、续跑再撞同一次
 * （v1.7.7 审计 B1）。现在单独成码，不进任何中断名单。
 */
const CONTENT_FILTER_RE = /content[_ -]?(filter|policy|moderation|safety)|safety[_ -]?(settings|policy)|moderation|data[_ -]?inspection|prohibited|敏感|违规|违禁|不适宜|内容审查|风控/i;
const CONTEXT_LENGTH_RE = /context[_ -]?length|maximum context|input is too long|prompt is too long|too many tokens|token[_ -]?limit|exceeds?[^.]{0,24}(context|token|length)|超出[^.]{0,12}(上下文|长度|窗口)|上下文[^.]{0,4}(过|超)长|长度超限/i;

function providerHint(bodyText) {
  const raw = String(bodyText == null ? '' : bodyText).trim();
  if (!raw) return '';
  let parsed = raw;
  try {
    const obj = JSON.parse(raw);
    const err = obj && (obj.error || obj);
    parsed = [err && err.message, err && err.code, err && err.type].filter(Boolean).join(' / ') || raw;
  } catch (_) { /* 非 JSON 错误体直接使用原文 */ }
  return String(parsed).replace(/\s+/g, ' ').slice(0, 240);
}

function classifyHttp(status, bodyText) {
  const body = String(bodyText == null ? '' : bodyText).slice(0, 500);
  const hint = providerHint(body);

  // 优先级高于状态码：同一个 403 既可能是 Key 错，也可能是额度不足，以错误体为准。
  if ((status === 400 || status === 401 || status === 402 || status === 403 || status === 429) && QUOTA_HINT_RE.test(body)) {
    return new LlmError('QUOTA_EXCEEDED',
      `模型额度不足或未开通（HTTP ${status}）${hint ? '：' + hint : '，请到模型平台检查额度与套餐'}`,
      { status, body, providerHint: hint });
  }
  if (status === 401 || status === 403) {
    return new LlmError('AUTH_FAILED', `鉴权失败（HTTP ${status}），请检查 API Key 与鉴权方式${hint ? '：' + hint : ''}`, {
      status,
      body,
      providerHint: hint
    });
  }
  if (status === 429) {
    return new LlmError('RATE_LIMITED', `触发接口限流（HTTP 429），建议降低并发或稍后重试${hint ? '：' + hint : ''}`, {
      status,
      body,
      providerHint: hint
    });
  }
  if (status === 413 || (status === 400 && CONTEXT_LENGTH_RE.test(body))) {
    return new LlmError('CONTEXT_TOO_LONG',
      `本份答卷超出模型上下文长度（HTTP ${status}），可调小「图像最长边」或把答题区域拆细后单独重阅${hint ? '：' + hint : ''}`, {
      status,
      body,
      providerHint: hint
    });
  }
  if ((status === 400 || status === 451) && CONTENT_FILTER_RE.test(body)) {
    return new LlmError('CONTENT_FILTERED',
      `本份答卷被接口内容审查拒绝（HTTP ${status}），属单份问题不影响其它答卷；可换模型或人工判该份${hint ? '：' + hint : ''}`, {
      status,
      body,
      providerHint: hint
    });
  }
  if (status === 400 || status === 404 || status === 422) {
    return new LlmError('BAD_REQUEST', `接口拒绝请求（HTTP ${status}），请检查模型名、请求体或接口地址${hint ? '：' + hint : ''}`, {
      status,
      body,
      providerHint: hint
    });
  }
  if (status >= 500) {
    return new LlmError('SERVER_ERROR', `模型服务异常（HTTP ${status}），将自动重试`, {
      status,
      body,
      providerHint: hint
    });
  }
  return new LlmError('BAD_RESPONSE', `接口返回异常状态（HTTP ${status}）`, {
    status,
    body,
    providerHint: hint
  });
}

/**
 * 第十三轮：消费 OpenAI 兼容的 SSE 流，聚合成与非流式等价的
 * `chat.completion` JSON 文本，交给原有 JSON 解析/推理字段择优逻辑。
 *
 * 为什么必须流式：网关对非流式请求要等模型全部生成完才回 HTTP 响应头；
 * Node/Electron 内置 undici 的 fetch 默认 headersTimeout=300s，会在应用
 * 600s 超时之前先断开，并且客户端断开会让 Strata 网关进入 uncertain 锁队列。
 * 流式下 prefill/首 token 后就会返回响应头并持续推 chunk，绕过 300s 限制。
 */
async function readSseCompletionText(res) {
  const reader =
    res && res.body && typeof res.body.getReader === 'function'
      ? res.body.getReader()
      : null;
  if (!reader) return res.text();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let reasoningText = '';
  let usage = null;
  let finishReason;
  let id = '';
  let model = '';
  let created;
  let sawChunk = false;
  let sawDone = false;

  const handleData = (rawPayload) => {
    const payload = String(rawPayload || '').trim();
    if (!payload) return;
    if (payload === '[DONE]') {
      sawDone = true;
      return;
    }
    let chunk;
    try {
      chunk = JSON.parse(payload);
    } catch {
      return;
    }
    if (!chunk || typeof chunk !== 'object') return;
    sawChunk = true;
    if (chunk.error) {
      const message =
        typeof chunk.error === 'string'
          ? chunk.error
          : chunk.error.message || JSON.stringify(chunk.error);
      throw new LlmError('SERVER_ERROR', `模型流式响应返回错误：${String(message).slice(0, 300)}`);
    }
    if (chunk.id) id = String(chunk.id);
    if (chunk.model) model = String(chunk.model);
    if (chunk.created !== undefined) created = chunk.created;
    if (chunk.usage && typeof chunk.usage === 'object') usage = chunk.usage;
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null;
    if (!choice) return;
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
      finishReason = choice.finish_reason;
    }
    const delta =
      choice.delta && typeof choice.delta === 'object'
        ? choice.delta
        : choice.message && typeof choice.message === 'object'
          ? choice.message
          : {};
    if (typeof delta.content === 'string') {
      content += delta.content;
    } else if (Array.isArray(delta.content)) {
      for (const part of delta.content) {
        if (part && typeof part.text === 'string') content += part.text;
      }
    }
    if (typeof choice.text === 'string' && !delta.content) content += choice.text;
    if (typeof delta.reasoning_content === 'string') {
      reasoningText += delta.reasoning_content;
    } else if (typeof delta.reasoning === 'string') {
      reasoningText += delta.reasoning;
    }
  };

  const drainLines = () => {
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('data:')) continue;
      handleData(trimmed.slice(5));
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      drainLines();
    }
    buffer += decoder.decode();
    drainLines();
    const tail = buffer.trim();
    if (tail.startsWith('data:')) handleData(tail.slice(5));
  } finally {
    try {
      if (typeof reader.releaseLock === 'function') reader.releaseLock();
    } catch {
      /* noop */
    }
  }

  if (sawChunk && !sawDone && finishReason === undefined) {
    // 连接在流中途被干净地关闭（无 finish_reason / [DONE]）：按可重试网络中断处理，
    // 避免把半截内容当完整结果去解析。
    throw new LlmError('NETWORK_ERROR', '模型流式响应提前中断（未收到 finish_reason / [DONE]），请重试', {
      streamInterrupted: true,
    });
  }

  const message = { role: 'assistant', content };
  if (reasoningText) message.reasoning_content = reasoningText;
  const assembled = {
    id: id || undefined,
    object: 'chat.completion',
    created: created ?? Math.floor(Date.now() / 1000),
    model: model || undefined,
    choices: [
      {
        index: 0,
        message,
        finish_reason:
          finishReason !== undefined
            ? finishReason
            : sawChunk
              ? content || reasoningText
                ? 'stop'
                : null
              : null,
      },
    ],
  };
  if (usage) assembled.usage = usage;
  return JSON.stringify(assembled);
}

/**
 * 调用一次大模型并返回文本内容。
 * @param {Object} config 通道配置
 * @param {Array} messages 消息体
 * @param {Object} opts { timeoutMs, maxRetries, logger, label }
 */
async function callChat(config, messages, opts = {}) {
  try {
    return await callPrimary(config, messages, opts, false);
  } catch (error) {
    const backup = config?.policy?.backup;
    if (!backup || opts.label === 'test' || opts.signal?.aborted || !TRANSIENT.has(error.code)) throw error;
    if (opts.logger) opts.logger('主接入暂时不可用，本次改用备用接入');
    return callPrimary(backup, messages, { ...opts, timeoutMs: backup.timeoutMs, maxRetries: backup.maxRetries }, true);
  }
}

async function callPrimary(config, messages, opts, fallback) {
  const timeoutMs = Number(opts.timeoutMs ?? config?.timeoutMs ?? 120000);
  const maxRetries = Math.max(0, Math.min(5, Math.floor(Number(opts.maxRetries ?? config?.maxRetries ?? 2) || 0)));
  const policy = config?.policy || {};
  const logger = opts.logger || (() => {});
  const label = opts.label || 'llm';
  const outerSignal = opts.signal || null; // 外部取消信号（停止阅卷）：透传到 fetch，立即中止，不重试

  if (outerSignal && outerSignal.aborted) {
    throw new LlmError('ABORTED', '已取消');
  }

  if (!config || config.channel !== 'custom') {
    throw new LlmError('CONFIG_MISSING', '当前不是自定义接口通道');
  }
  if (!config.apiKey && (config.authType || 'bearer') !== 'none') {
    throw new LlmError('CONFIG_MISSING', '未填写 API Key');
  }
  if (!config.model) {
    throw new LlmError('CONFIG_MISSING', '未填写模型名称');
  }

  const url = resolveEndpoint(config);
  const headers = buildHeaders(config);
  const coreBody = {
    model: config.model,
    messages,
    temperature: Number.isFinite(Number(config.temperature)) ? Number(config.temperature) : 0
  };
  if (config.maxTokens) coreBody.max_tokens = Number(config.maxTokens);

  // 附加请求体参数：例如 DeepSeek V4.1 关闭思考模式 {"thinking":{"type":"disabled"}}
  let extraBody = {};
  if (config.extraBody) {
    let parsedExtra;
    try {
      parsedExtra = JSON.parse(config.extraBody);
    } catch (e) {
      throw new LlmError('CONFIG_INVALID', '附加请求体参数不是合法 JSON', {
        value: String(config.extraBody).slice(0, 200)
      });
    }
    if (!parsedExtra || typeof parsedExtra !== 'object' || Array.isArray(parsedExtra)) {
      throw new LlmError('CONFIG_INVALID', '附加请求体参数必须是 JSON 对象');
    }
    extraBody = parsedExtra;
  }
  // 核心字段始终以界面配置为准，附加参数只能补充其它字段
  const body = Object.assign({}, extraBody, coreBody);

  // 2.8.x 思考强度：统一档位 → 各家参数适配器。
  // 附加请求体里手写过的同名键一律不覆盖、不删除（手写的赢）；
  // policy.reasoning（按接入的调度覆盖）在下方继续生效，优先级最高。
  const thinking = require('../public/thinking.js');
  const thinkCfg = thinking.clean(config.thinking);
  if (thinkCfg.level) {
    const style = thinkCfg.style !== 'auto' ? thinkCfg.style
      : thinking.detectStyle(config.model, config.baseUrl || config.endpoint);
    const tp = thinking.thinkPatch(thinkCfg.level, style);
    Object.entries(tp.patch).forEach(([k, v]) => { if (!Object.hasOwn(extraBody, k)) body[k] = v; });
    tp.strip.forEach((k) => { if (!Object.hasOwn(extraBody, k)) delete body[k]; });
    if (tp.raiseMax && !Object.hasOwn(extraBody, 'max_tokens') && body.max_tokens) {
      body.max_tokens = Math.max(Number(body.max_tokens) || 0, tp.raiseMax);
    }
  }

  if (policy.jsonMode) body.response_format = { type: 'json_object' };
  if (['low', 'medium', 'high'].includes(policy.reasoning)) body.reasoning_effort = policy.reasoning;

  // 第十三轮：桌面端 bridge 调用默认走流式，避免非流式长请求撞 undici 300s
  // headersTimeout，并避免客户端 300s 断开触发 Strata 网关 uncertain 锁队列。
  // 附加请求体里显式写了 stream 时尊重手写值（手写的赢）。
  const useBridgeStream =
    typeof globalThis !== 'undefined' && !!globalThis.__NEUROMARK_WENYAN_TRANSPORT__;
  if (useBridgeStream && !Object.hasOwn(extraBody, 'stream')) body.stream = true;
  if (useBridgeStream && body.stream === true && !Object.hasOwn(extraBody, 'stream_options')) {
    body.stream_options = { include_usage: true };
  }

  let lastError = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (outerSignal && outerSignal.aborted) throw new LlmError('ABORTED', '已取消');
    let finish;
    try {
      finish = await startAttempt(url, body, { policy, concurrency: config.concurrency, signal: outerSignal }, attempt, fallback);
    } catch (e) {
      throw new LlmError(e.code || 'INTERNAL', e.message);
    }
    let failure = null, responseUsage = null, output = '', cooldown = 0;
    const controller = new AbortController();
    let abortedByCaller = false;
    const onOuterAbort = () => { abortedByCaller = true; controller.abort(); };
    if (outerSignal) {
      if (outerSignal.aborted) { abortedByCaller = true; controller.abort(); }
      else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();
    try {
      logger(`[${label}] 请求 · 第 ${attempt + 1} 次尝试`);
      // NEUROMARK_BRIDGE: route the single HTTP attempt through the unified gateway transport when present.
      // Round 7: usage/monitor context travels as `meta` (paper/student/question).
      // Call-site meta wins; channel-level meta is the fallback for OMR/qid helper modules.
      const __bridge = globalThis.__NEUROMARK_WENYAN_TRANSPORT__;
      const __meta = opts.meta || (config && config.__neuromarkMeta) || undefined;
      const __init = {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      };
      const res = __bridge
        ? await __bridge(url, __init, { config, label, attempt, meta: __meta, role: opts.role })
        : await fetch(url, __init);
      if (!res.ok) {
        const errorText = await res.text();
        const err = classifyHttp(res.status, errorText);
        if (TRANSIENT.has(err.code)) cooldown = retryAfterMs(res);
        throw err;
      }
      let text;
      const contentType = String(res.headers?.get?.('content-type') || '');
      if (contentType.toLowerCase().includes('text/event-stream')) {
        text = await readSseCompletionText(res);
      } else {
        text = await res.text();
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (e) {
        throw new LlmError('BAD_RESPONSE', '接口返回内容不是合法 JSON', { body: String(text).slice(0, 500) });
      }
      responseUsage = parsed?.usage || null;
      const choice = parsed && parsed.choices && parsed.choices[0];
      const msg = choice && choice.message ? choice.message : {};
      const finishReason = choice ? choice.finish_reason : undefined;
      let content =
        msg.content !== undefined
          ? msg.content
          : (choice && choice.text !== undefined ? choice.text : '');

      const reasoningText =
        (typeof msg.reasoning_content === 'string' ? msg.reasoning_content : '') ||
        (typeof msg.reasoning === 'string' ? msg.reasoning : '') ||
        (choice && typeof choice.reasoning_content === 'string' ? choice.reasoning_content : '') ||
        '';

      // ---- 兼容推理模型：在 content 与推理字段之间择优 ----
      // 有些网关把「思考过程」放进 content、最终 JSON 放进 reasoning_content；
      // 另一些模型正好相反。这里不再只看 content 是否为空，而是看哪一份能解析出 JSON。
      function hasJson(text) {
        if (typeof text !== 'string' || !text.trim()) return false;
        try {
          const v = extractJson(text);
          return !!(v && typeof v === 'object');
        } catch (e) { return false; }
      }
      const contentHasJson = hasJson(content);
      const reasoningHasJson = hasJson(reasoningText);
      if (!contentHasJson && reasoningHasJson) {
        content = reasoningText;
        logger(`[${label}] content 中没有可用 JSON，已改用 reasoning_content（推理模型字段择优）`);
      } else if (contentHasJson && reasoningHasJson) {
        logger(`[${label}] content 与 reasoning_content 均含 JSON，优先使用 content`);
      }
      // 旧行为保留：content 为空时直接用推理字段，交给下游诊断显示具体内容
      if ((typeof content !== 'string' || !content.trim()) && reasoningText.trim()) {
        content = reasoningText;
        logger(`[${label}] content 为空，已回退使用 reasoning_content（推理模型）`);
      }

      if (typeof content !== 'string' || !content.trim()) {
        // 生成可定位的诊断信息，而不是笼统一句"内容为空"
        let hint = '';
        if (finishReason === 'length') hint = '（输出被截断：finish_reason=length，请把「最大 Token」调大，如 4096/8192）';
        else if (finishReason === 'content_filter') hint = '（被内容安全策略拦截：finish_reason=content_filter）';
        else if (msg.refusal) hint = '（模型拒绝回答：' + String(msg.refusal).slice(0, 120) + '）';
        else if (finishReason) hint = '（finish_reason=' + String(finishReason) + '）';
        throw new LlmError('BAD_RESPONSE', '接口返回内容为空' + hint, {
          body: JSON.stringify(parsed).slice(0, 500),
          finishReason: finishReason || '',
          refusal: msg.refusal || '',
          messageKeys: Object.keys(msg).join(','),
          choiceCount: (parsed && parsed.choices && parsed.choices.length) || 0
        });
      }
      logger(`[${label}] 完成，耗时 ${Date.now() - startedAt}ms`);
      output = content === reasoningText ? content : content + reasoningText;
      return { content, raw: parsed, usage: parsed.usage || null, fallback };
    } catch (err) {
      if (abortedByCaller || outerSignal?.aborted) {
        failure = new LlmError('ABORTED', '已取消');
      } else if (err instanceof LlmError) {
        failure = err;
      } else if (err?.name === 'AbortError' || controller.signal.aborted) {
        failure = new LlmError('TIMEOUT', `请求超时（${timeoutMs}ms），可调大超时或更换更快的模型`, { timeoutMs });
      } else {
        const causeCode = String(err?.cause?.code || err?.code || '');
        if (causeCode === 'UND_ERR_HEADERS_TIMEOUT' || causeCode === 'UND_ERR_BODY_TIMEOUT') {
          // 非 bridge 路径（或旧网关）的 undici 超时：单独归类，不自动重试，
          // 避免一条超时后又把网关队列继续堵住。
          failure = new LlmError(
            'GATEWAY_TIMEOUT',
            causeCode === 'UND_ERR_HEADERS_TIMEOUT'
              ? '模型请求等待响应头超时（undici headersTimeout）。请检查网关/代理是否在固定时间断开，或把该通道改为流式/放宽 headersTimeout。'
              : '模型响应体读取超时（undici bodyTimeout）。请检查网关/代理空闲超时或降低并发。',
            { causeCode },
          );
        } else {
          failure = new LlmError('NETWORK_ERROR', '网络异常，请检查接口连接');
        }
      }
    } finally {
      clearTimeout(timer);
      if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
      finish(failure, responseUsage, output, cooldown);
    }
    lastError = failure;
    if (!TRANSIENT.has(failure.code) || attempt >= maxRetries) throw failure;
    const base = failure.code === 'RATE_LIMITED' ? 3000 : failure.code === 'SERVER_ERROR' ? 1500 : 1000;
    const wait = Math.max(cooldown, Math.min(600000, (Number(policy.retryDelayMs) || base) * 2 ** attempt));
    logger(`[${label}] ${failure.code}，${wait}ms 后重试`);
    try { await waitRetry(wait, outerSignal); }
    catch (e) { throw new LlmError(e.code || 'INTERNAL', e.message); }
  }
  throw lastError || new LlmError('INTERNAL', '调用失败');
}

/** 连通性测试：发一个极短的对话请求。 */
async function testConnection(config, logger = () => {}) {
  const res = await callChat(
    config,
    [
      { role: 'system', content: '你是连通性测试助手，只回复一个词。' },
      { role: 'user', content: 'ping' }
    ],
    // NEUROMARK_BRIDGE: local models may cold-start for 28-35s; do not cap connectivity tests at 30s.
    { timeoutMs: Math.max(60000, Number(config.timeoutMs) || 90000), maxRetries: 0, logger, label: 'test' }
  );
  return { ok: true, sample: String(res.content).slice(0, 120), usage: res.usage };
}

module.exports = {
  LlmError,
  callChat,
  testConnection,
  classifyHttp,
  extractJson,
  salvageResultItems,
  escapeControlCharsInStrings,
  escapeBareQuotesInStrings,
  parseErrorHint,
  stripThinkTags,
  describeJsonFailure,
  maskKey,
  maskHeaders,
  resolveEndpoint,
  buildHeaders
};
