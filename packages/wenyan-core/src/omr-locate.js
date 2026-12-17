'use strict';

/**
 * 机读卡填涂框自动定位：把填涂区图片交给视觉大模型，让它返回每个选项方框的精确坐标。
 *
 * 输出约定（归一化 0~1000 坐标，左上原点）：
 *   { "boxes": [
 *       [ [x1,y1,x2,y2], [x1,y1,x2,y2], ... ],   // 第1题 A/B/C/D 四个框
 *       ...                                       // 共 questionCount 题
 *     ] }
 * 每题 optionCount 个框，按选项 A/B/C/D…（最多 A—H）顺序；坐标为方框边界。
 *
 * 这是纯"定位"，不做填涂识别；识别仍由本地 canvas 完成（图片不出域给第三方以外的用途）。
 */

const { callChat, extractJson, LlmError } = require('./llm');

const LOCATE_SYSTEM_PROMPT = [
  '你是一名精准的图像坐标标注助手。',
  '你的唯一职责是：在给定图片里找出机读卡选择题的选项方框，并输出每个方框的边界坐标。',
  '严格禁止：输出解释文字、Markdown 代码块、思考过程。',
  '回复必须直接从 { 开始、以 } 结束。',
  '坐标使用 0~1000 的整数，表示相对图片宽高的比例（左上角为 0,0，右下角为 1000,1000）。'
].join('\n');

function clamp(v, lo, hi) { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : lo; }

/**
 * 构造定位提示词（含图片）。
 * @param {Object} p { imageDataUrl, questionCount, optionCount, columns, questionStart }
 */
function buildLocateMessages({ imageDataUrl, questionCount, optionCount, columns, questionStart }) {
  const n = clamp(questionCount, 1, 100);
  const opt = clamp(optionCount, 2, 8);
  const cols = Math.max(1, Math.min(20, Math.round(Number(columns) || 1)));
  const start = Math.max(1, Math.round(Number(questionStart) || 1));
  const perCol = Math.ceil(n / cols);
  const letters = 'ABCDEFGH'.slice(0, opt).split('');
  const layoutHint = cols > 1
    ? `本块内分 ${cols} 栏、每栏约 ${perCol} 题，按先左栏后右栏、每栏从上到下的顺序排列。`
    : '本块内题目从上到下纵向排列。';
  const text = [
    '这张图片是一张机读卡填涂区中的一块（整张卡可能有多块）。请逐题找出每个选项的小方框，并给出它的边界坐标。',
    '',
    `这一块共有 ${n} 道题（本块第一题是整张卡的第 ${start} 题），每题 ${opt} 个选项（${letters.join('/')}），选项按 A 到 ${letters[opt - 1]} 的顺序排列。${layoutHint}`,
    '',
    '请输出 JSON（只输出 JSON 对象）：',
    `{ "boxes": [`,
    `  [ [x1,y1,x2,y2], ... 共 ${opt} 个框 ],  // 第1题各选项框`,
    `  ... 共 ${n} 题`,
    `] }`,
    '',
    '要求：',
    '1. 每个框用 [x1,y1,x2,y2] 表示，x1/y1 是左上角、x2/y2 是右下角，均为 0~1000 的整数；',
    '2. 框要贴合选项小方框的内边缘（就是学生用 2B 铅笔涂黑的那个小格子），不要框到题号数字；',
    '3. boxes 数组必须正好 ' + n + ' 项，每项正好 ' + opt + ' 个框；',
    '4. 按题号顺序、选项顺序输出，不要打乱；',
    '5. 若某题确实没有选项框，用空数组 [] 占位，保证数组长度正确。'
  ].join('\n');

  const content = [
    { type: 'text', text },
    { type: 'image_url', image_url: { url: String(imageDataUrl || ''), detail: 'high' } }
  ];
  return [
    { role: 'system', content: LOCATE_SYSTEM_PROMPT },
    { role: 'user', content }
  ];
}

/**
 * 解析模型返回的 boxes → 归一化的采样框（0~1，相对填涂区图片）。
 * @returns {Array<Array<{x,y,w,h}>>}
 */
function parseLocatedBoxes(rawContent, questionCount, optionCount) {
  const parsed = extractJson(rawContent);
  const boxes = parsed && Array.isArray(parsed.boxes) ? parsed.boxes : [];
  const n = clamp(questionCount, 1, 100);
  const opt = clamp(optionCount, 2, 8);
  const out = [];
  for (let qi = 0; qi < n; qi++) {
    const row = boxes[qi];
    const cells = [];
    if (Array.isArray(row)) {
      for (let ci = 0; ci < opt; ci++) {
        const b = row[ci];
        if (Array.isArray(b) && b.length >= 4) {
          let x1 = clamp(b[0], 0, 1000) / 1000;
          let y1 = clamp(b[1], 0, 1000) / 1000;
          let x2 = clamp(b[2], 0, 1000) / 1000;
          let y2 = clamp(b[3], 0, 1000) / 1000;
          if (x2 < x1) { const t = x1; x1 = x2; x2 = t; }
          if (y2 < y1) { const t = y1; y1 = y2; y2 = t; }
          cells.push({ x: x1, y: y1, w: Math.max(0.001, x2 - x1), h: Math.max(0.001, y2 - y1) });
        } else {
          cells.push(null);
        }
      }
    } else {
      for (let ci = 0; ci < opt; ci++) cells.push(null);
    }
    out.push(cells);
  }
  const valid = out.reduce((s, row) => s + row.filter(Boolean).length, 0);
  if (!valid) throw new LlmError('BAD_RESPONSE', '模型没有返回可用的选项框坐标，请用手动方式框选填涂区');
  return out;
}

/** 统计定位完整度，供界面提示。 */
function coverage(boxes) {
  let total = 0, valid = 0;
  (boxes || []).forEach((row) => (row || []).forEach((c) => { total++; if (c) valid++; }));
  return { total, valid, ratio: total ? valid / total : 0 };
}

/**
 * 调用视觉模型定位填涂框。
 * @param {Object} p { channel, imageDataUrl, questionCount, optionCount, columns, questionStart, logger, signal }
 */
async function locateOmrBoxes({ channel, imageDataUrl, questionCount = 15, optionCount = 4, columns = 1, questionStart = 1, logger = () => {}, signal = null }) {
  if (!channel || channel.channel !== 'custom') {
    throw new LlmError('CONFIG_MISSING', '自动定位需要自定义视觉模型接口，请在「全局设置」中配置支持图片的模型');
  }
  const dataUrl = String(imageDataUrl || '');
  if (!/^data:image\//.test(dataUrl)) {
    throw new LlmError('NO_IMAGE', '没有可用的填涂区图片，请先上传答题卡原图');
  }
  // 第十轮：单次调用暂停/停止——已中止则不再发起请求；请求中由 callChat 抛 ABORTED。
  if (signal && signal.aborted) {
    throw new LlmError('ABORTED', '已取消');
  }
  const messages = buildLocateMessages({ imageDataUrl: dataUrl, questionCount, optionCount, columns, questionStart });
  logger('调用视觉模型：定位机读卡选项框坐标');
  const res = await callChat(channel, messages, {
    timeoutMs: channel.timeoutMs,
    maxRetries: channel.maxRetries,
    logger: (m) => logger(m),
    label: '机读定位',
    signal
  });
  // 响应到达后信号才中止：不返回本次部分定位结果，按中止处理（调用方继续=重新定位）。
  if (signal && signal.aborted) {
    throw new LlmError('ABORTED', '已取消');
  }
  const boxes = parseLocatedBoxes(res.content, questionCount, optionCount);
  return { boxes, raw: String(res.content).slice(0, 20000), demo: false, coverage: coverage(boxes) };
}

module.exports = {
  locateOmrBoxes,
  buildLocateMessages,
  parseLocatedBoxes,
  coverage,
  LOCATE_SYSTEM_PROMPT
};
