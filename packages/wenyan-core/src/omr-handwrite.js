'use strict';

/**
 * 手写答案表识别：把「印刷体题号行 + 手写答案行」整块交给视觉模型，一次认完整块。
 *
 * 与机读卡填涂识别的分工：
 *   - 填涂框：本地 canvas 比黑度，不调模型；
 *   - 手写表格：整块一次调用，模型按图中印刷体题号对齐，返回「题号 → 字母」。
 *
 * 刻意不做逐格识别，也不做模板坐标：答题卡每行题数不定、可能多行，
 * 逐格既慢又会在行数不一致时整体错位。
 *
 * 坐标只用于在底图上画格子框，绝不参与判分——模型框歪不影响成绩。
 *
 * 输出约定（qid 为整张卡的真实题号）：
 *   { answers: [ { qid, letter, raw, flag, box } ], covered, total }
 *   flag：'' 正常 · '改涂' 同格多字母取最后 · '形近' 数字/形近字归一 · '越界' 认成非选项 · '空缺' 没认到
 */

const llm = require('./llm');
const { extractJson, LlmError } = llm;
// callChat 走 llm 命名空间取，便于单测替换模型返回而不发真实请求。

const LETTERS_ALL = 'ABCDEFGH';

/** 手写常见形近：仅在目标字母属于本题选项时才归一，否则保留原样标越界。 */
const CONFUSABLE = { '0': 'D', '3': 'E', '4': 'A', '6': 'G', '8': 'B', 'O': 'D', 'Q': 'O' };

const RECOGNIZE_SYSTEM_PROMPT = [
  '你是一名答题卡手写字识别助手。',
  '你的职责是：读出手写答案表里每一格的字母答案，并按图中印刷体题号对应好。',
  '严格禁止：输出解释文字、Markdown 代码块、思考过程。',
  '回复必须直接从 { 开始、以 } 结束。',
  '看不清或写的是别的字符时，照你看到的原样写，不要为了凑成合法选项而猜。'
].join('\n');

/** 全角转半角，便于统一处理手写字母与数字。 */
function toHalf(str) {
  return String(str == null ? '' : str).replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
}

/**
 * 把一个识别结果归一成选项字母。
 * @param {string} raw 模型看到的原始字符
 * @param {string[]} letters 本题合法选项字母
 */
function normalizeLetter(raw, letters) {
  const src = String(raw == null ? '' : raw);
  const cleaned = toHalf(src).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!cleaned) return { letter: '', raw: src.trim(), flag: '空缺' };
  const legal = [];
  for (const c of cleaned) if (letters.indexOf(c) >= 0) legal.push(c);
  if (legal.length > 1) return { letter: legal[legal.length - 1], raw: cleaned, flag: '改涂' };
  if (legal.length === 1) return { letter: legal[0], raw: cleaned, flag: '' };
  const mapped = CONFUSABLE[cleaned];
  if (mapped && letters.indexOf(mapped) >= 0) return { letter: mapped, raw: cleaned, flag: '形近' };
  return { letter: '', raw: cleaned, flag: '越界' };
}

function resolveExpectedQids(questionNumbers, n, start) {
  if (Array.isArray(questionNumbers) && questionNumbers.length > 0) {
    const cleaned = questionNumbers
      .map((q) => String(q == null ? '' : q).replace(/^第\s*|\s*题$/g, '').trim())
      .filter(Boolean);
    if (cleaned.length > 0) {
      const out = [];
      let cursor = Number.isFinite(Number(cleaned[cleaned.length - 1]))
        ? Math.round(Number(cleaned[cleaned.length - 1])) + 1
        : start + cleaned.length;
      for (let i = 0; i < n; i++) {
        out.push(i < cleaned.length ? cleaned[i] : String(cursor++));
      }
      return { qids: out, isCustom: true };
    }
  }
  return {
    qids: Array.from({ length: n }, (_, i) => String(start + i)),
    isCustom: false
  };
}

/**
 * 构造识别提示词（含图片）。
 * @param {Object} p { imageDataUrl, questionCount, questionStart, questionNumbers, optionCount }
 */
function buildRecognizeMessages({ imageDataUrl, questionCount, questionStart, questionNumbers, optionCount }) {
  const n = Math.max(1, Math.min(100, Math.round(Number(questionCount) || 15)));
  const opt = Math.max(2, Math.min(8, Math.round(Number(optionCount) || 4)));
  const start = Math.max(1, Math.round(Number(questionStart) || 1));
  const letters = LETTERS_ALL.slice(0, opt).split('');
  const end = start + n - 1;
  const { qids, isCustom } = resolveExpectedQids(questionNumbers, n, start);
  const firstQ = /^\d+$/.test(qids[0]) ? Number(qids[0]) : JSON.stringify(qids[0]);
  const qDesc = isCustom
    ? `本块共 ${n} 道题，图中印刷体题号依次为：${qids.join('、')}（注意题号可能不连续）。可选字母只有 ${letters.join('/')}。`
    : `本块共 ${n} 道题，题号从 ${start} 到 ${end}。可选字母只有 ${letters.join('/')}。`;
  const qRule = isCustom
    ? `1. q 必须是图中真实题号（${qids.join('、')} 每个都要有一项，顺序不限）；`
    : `1. q 必须是图中真实题号（${start}—${end} 每个都要有一项，顺序不限）；`;
  const text = [
    '这张图片是一张答题卡上的「选择题答案表」局部：表里有一行印刷体题号，和一行（或多行）学生手写的字母答案。',
    '',
    qDesc,
    '题号可能排成一行，也可能分成多行、每行题数不等——一律以图中印刷体题号为准，不要按你自己数的顺序出题号。',
    '',
    '请输出 JSON（只输出 JSON 对象）：',
    `{ "answers": [ { "q": ${firstQ}, "a": "B", "box": [x1, y1, x2, y2] }, ... 共 ${n} 项 ] }`,
    '',
    '要求：',
    qRule,
    '2. a 只写学生手写的原始内容，通常是一个字母；没写就留空字符串；',
    '3. 同一格里学生划掉重写了，a 只写最后留下的那个，并给这一项加 "note":"改涂"；',
    '4. 看不清、或写的不是字母（比如写成数字），a 照你看到的原样写，不要改成合法选项；',
    '5. box 是这一格答案单元在本图中的位置，用 0~1000 的整数 [左上x, 左上y, 右下x, 右下y]；无法定位就省略 box；',
    '6. 只输出 JSON，不要任何解释文字。'
  ].join('\n');

  return [
    { role: 'system', content: RECOGNIZE_SYSTEM_PROMPT },
    { role: 'user', content: [
      { type: 'text', text },
      { type: 'image_url', image_url: { url: String(imageDataUrl || ''), detail: 'high' } }
    ] }
  ];
}

function clamp01(v) { const n = Number(v); return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : null; }

/** 把模型给的 0~1000 块内坐标换算成整页归一化坐标，供底图叠加层直接画。 */
function boxToPage(box, region) {
  if (!Array.isArray(box) || box.length < 4 || !region) return null;
  const rx = clamp01(region.x), ry = clamp01(region.y), rw = Number(region.w), rh = Number(region.h);
  if (rx === null || ry === null || !(rw > 0) || !(rh > 0)) return null;
  let x1 = clamp01(Number(box[0]) / 1000), y1 = clamp01(Number(box[1]) / 1000);
  let x2 = clamp01(Number(box[2]) / 1000), y2 = clamp01(Number(box[3]) / 1000);
  if (x1 === null || y1 === null || x2 === null || y2 === null) return null;
  if (x2 < x1) { const t = x1; x1 = x2; x2 = t; }
  if (y2 < y1) { const t = y1; y1 = y2; y2 = t; }
  return {
    x: rx + x1 * rw, y: ry + y1 * rh,
    w: Math.max(0.001, (x2 - x1) * rw), h: Math.max(0.001, (y2 - y1) * rh)
  };
}

/** 把模型返回的各种写法摊平成 规范题号字符串 → 原始项。 */
function collectItems(parsed) {
  const map = new Map();
  const put = (q, item) => {
    const key = String(q == null ? '' : q).replace(/^第\s*|\s*题$/g, '').trim();
    if (!key) return;
    if (!map.has(key)) map.set(key, item);
  };
  if (Array.isArray(parsed)) {
    parsed.forEach((it, i) => {
      if (typeof it === 'string') put(i + 1, { a: it });
      else if (it && typeof it === 'object') put(it.q != null ? it.q : it.qid != null ? it.qid : it.题号 != null ? it.题号 : i + 1, it);
    });
    return map;
  }
  if (parsed && typeof parsed === 'object') {
    const list = Array.isArray(parsed.answers) ? parsed.answers
      : Array.isArray(parsed.result) ? parsed.result
      : Array.isArray(parsed.答案) ? parsed.答案 : null;
    if (list) {
      list.forEach((it, i) => {
        if (typeof it === 'string') put(i + 1, { a: it });
        else if (it && typeof it === 'object') put(it.q != null ? it.q : it.qid != null ? it.qid : it.题号 != null ? it.题号 : i + 1, it);
      });
      return map;
    }
    // 直接给映射的写法：{"1":"B","2":"A","10":"C"}
    Object.keys(parsed).forEach((k) => {
      const v = parsed[k];
      if (/^\d+$/.test(k.trim())) put(k, typeof v === 'string' ? { a: v } : v);
    });
  }
  return map;
}

/**
 * 解析模型返回 → 按真实题号对齐的答案数组。
 * @param {string} content 模型原文
 * @param {Object} p { questionCount, questionStart, questionNumbers, optionCount, region }
 */
function parseRecognize(content, { questionCount, questionStart, questionNumbers, optionCount, region }) {
  const n = Math.max(1, Math.min(100, Math.round(Number(questionCount) || 15)));
  const opt = Math.max(2, Math.min(8, Math.round(Number(optionCount) || 4)));
  const start = Math.max(1, Math.round(Number(questionStart) || 1));
  const letters = LETTERS_ALL.slice(0, opt).split('');
  const { qids: expectedQids, isCustom } = resolveExpectedQids(questionNumbers, n, start);

  let parsed = null;
  let parsedOk = false;
  try { parsed = extractJson(content); parsedOk = parsed !== null && parsed !== undefined; } catch (e) { parsed = null; parsedOk = false; }
  let items = collectItems(parsed);
  if (!items.size && parsed && typeof parsed === 'object') {
    // 兜底：模型把答案串成一个字符串，如 {"answers":"BACDB"}
    const joined = parsed.answers || parsed.key || parsed.text || '';
    const chars = toHalf(joined).toUpperCase().replace(/[^A-Z0-9]/g, '').split('');
    if (chars.length) chars.forEach((c, i) => items.set(String(i + 1), { a: c }));
  }

  // 判断模型是按真实印刷体题号回传（如 1,2,5,6,7,10），还是忽略题号只按 1..N 顺序回传
  const customBeyondSeq = isCustom && expectedQids.some((q, idx) => q !== String(idx + 1) && items.has(q));
  const resolve = (offset) => {
    const expected = expectedQids[offset];
    if (items.has(expected)) return items.get(expected);
    if (!customBeyondSeq) {
      return items.get(String(start + offset)) || items.get(String(offset + 1));
    }
    return undefined;
  };

  const answers = [];
  let covered = 0;
  for (let i = 0; i < n; i++) {
    const expected = expectedQids[i];
    const item = resolve(i);
    const rawText = item ? (item.a != null ? item.a : item.answer != null ? item.answer : item.答案) : '';
    const norm = normalizeLetter(rawText, letters);
    const note = String((item && item.note) || '');
    let flag = norm.flag;
    if (!flag && /改|涂|重写|划掉/.test(note)) flag = '改涂';
    if (norm.letter) covered++;
    answers.push({
      qid: /^\d+$/.test(expected) ? Number(expected) : expected,
      slotIndex: i,
      letter: norm.letter,
      raw: norm.raw,
      flag,
      box: item && item.box ? boxToPage(item.box, region) : null
    });
  }
  // 第十二轮：学生客观题交白卷是合法作答状态，不是“识别失败”。
  // 判空条件：
  // - 模型返回了合法 JSON（如 {"answers":[]}、{}、[{q,a:""}] 或 "NO_ANSWER" 等空白标记），
  //   且所有格子都没有非空原始字符 → 视为“空白答案表”，按未作答/0 分计；
  // - 模型返回无法解析的乱码，或所有格子都读到了非空字符但不在选项内（越界），
  //   仍按 BAD_RESPONSE 走原有错误路径，避免把真正的识别异常吞成 0 分。
  const hasRawText = answers.some((answer) => String(answer.raw || '').trim().length > 0);
  const blankMarker = /^(NO_ANSWER|NONE|无|空白|未作答|没有作答|无作答内容)[。.\s]*$/i.test(
    String(content == null ? '' : content).trim()
  );
  const blank = covered === 0 && !hasRawText && (parsedOk || blankMarker);
  return { answers, covered, total: n, letters, blank };
}

/**
 * 调用视觉模型识别手写答案表。
 * @param {Object} p { channel, imageDataUrl, questionCount, questionStart, optionCount, region, logger }
 */
async function recognizeHandTable({ channel, imageDataUrl, questionCount = 15, questionStart = 1, questionNumbers = undefined, optionCount = 4, region = null, logger = () => {} }) {
  if (!channel || channel.channel !== 'custom') {
    throw new LlmError('CONFIG_MISSING', '手写答案表识别需要支持图片的自定义模型接口，请在「全局设置 → 模型与调用」中配置');
  }
  const dataUrl = String(imageDataUrl || '');
  if (!/^data:image\//.test(dataUrl)) {
    throw new LlmError('NO_IMAGE', '没有可用的答案表图片，请先导入答题卡原图并框选答案表区域');
  }
  const messages = buildRecognizeMessages({ imageDataUrl: dataUrl, questionCount, questionStart, questionNumbers, optionCount });
  logger('调用视觉模型：识别手写答案表');
  const res = await llm.callChat(channel, messages, {
    timeoutMs: channel.timeoutMs,
    maxRetries: channel.maxRetries,
    logger: (m) => logger(m),
    label: '手写答案表'
  });
  const out = parseRecognize(res.content, { questionCount, questionStart, questionNumbers, optionCount, region });
  if (!out.covered && !out.blank) {
    throw new LlmError('BAD_RESPONSE', '这一块没有认到任何手写字母，请确认框住的是答案行，或改用逐题人工核对');
  }
  if (out.blank) {
    logger('手写答案表：未检测到手写字母，按未作答（白卷）处理，不记为识别错误');
  }
  return { ...out, raw: String(res.content).slice(0, 20000), demo: false };
}

module.exports = {
  recognizeHandTable,
  buildRecognizeMessages,
  parseRecognize,
  normalizeLetter,
  boxToPage,
  collectItems,
  toHalf,
  CONFUSABLE,
  RECOGNIZE_SYSTEM_PROMPT
};
