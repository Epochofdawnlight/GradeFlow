'use strict';

/**
 * 题号识别：把框选的题号区域小图交给视觉模型，识别其中出现的题号。
 * 只做识别与归一化，不写题目清单、不改动任何状态——由前端确认后再生成题目条目。
 */

const { callChat, extractJson, LlmError } = require('./llm');
const { buildQidDetectMessages } = require('./prompts');
const { parseQid, normalizeQid } = require('./qid');

/** 裸小问：只有小问号、没有大题号，如「（2）」「②」。必须先交给上下文补全，不能当完整题号。
 *  先剥「（2）（7分）」这类连写分值尾（与前端 qid-context 同规则），否则会被当主号 2。 */
function stripScoreTail(raw) {
  return String(raw === undefined || raw === null ? '' : raw)
    .replace(/[(（]\s*\d+(?:\.\d+)?\s*分\s*[)）]/g, '').trim();
}
function isBareSubQid(raw) {
  const s = stripScoreTail(raw);
  return /^[（(]\s*\d+\s*[)）]$/.test(s) || /^[①②③④⑤⑥⑦⑧⑨⑩⑪⑫]$/.test(s);
}

/** 「共6分」「6分」「分值6」这类是分值说明，不是题号。 */
function isScoreOnlyText(raw) {
  const s = String(raw === undefined || raw === null ? '' : raw).trim();
  return /^(共|合计|满分|本?题)?\s*\d+\s*分$/.test(s) || /^分值\s*\d+$/.test(s);
}

/** 把模型给出的分值归一为数字；空值/非法值返回 null，绝不让模型猜分。 */
function parseDetectedScore(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(String(value).replace(/分/g, '').trim());
  if (!Number.isFinite(n) || n < 0 || n > 200) return null;
  return Math.round(n * 100) / 100;
}

/** 解析模型返回的题号列表，去重并归一化；分值只做透传，最终由用户确认。 */
function parseDetectedQids(rawContent) {
  const parsed = extractJson(rawContent);
  const list = parsed && Array.isArray(parsed.qids) ? parsed.qids : [];
  const seen = new Set();
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const raw = String((item && (item.qid ?? item.raw ?? item.text)) || item || '').trim();
    if (!raw || isScoreOnlyText(raw)) continue;
    const bareSub = isBareSubQid(raw);
    const p = parseQid(raw);
    // 完整题号必须有数字主号；裸小问留待前端按区域上下文补全；「材料」「答案」这类文字不当题号
    if (!bareSub && !/^\d+$/.test(String(p.base || ''))) continue;
    // 裸小问不能用规范化题号去重：不同区域的「（2）」要等上下文补全后再判断是否为同一题
    const key = bareSub ? '' : normalizeQid(raw);
    const dedupeKey = bareSub ? ('bare:' + i + ':' + raw) : key;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({
      raw,
      normalized: key,
      base: bareSub ? '' : p.base,
      sub: bareSub ? '' : p.sub,
      bareSub,
      score: parseDetectedScore(item && typeof item === 'object' ? (item.score ?? item.points) : null)
    });
  }
  return out;
}

/** 调用视觉模型识别题号。 */
async function detectQids({ channel, imageDataUrl, subMode = 'split', logger = () => {}, ignoreRedInk = false, signal = null }) {
  if (signal?.aborted) {
    throw new LlmError('ABORTED', '已取消');
  }
  if (!channel || channel.channel !== 'custom') {
    throw new LlmError('CONFIG_MISSING', '题号识别需要自定义视觉模型接口，请在「全局设置」中配置支持图片的模型');
  }
  const dataUrl = String(imageDataUrl || '');
  if (!/^data:image\//.test(dataUrl)) {
    throw new LlmError('NO_IMAGE', '没有可用的题号区域图片，请先在预览图上框选题号');
  }
  const messages = buildQidDetectMessages({ imageDataUrl: dataUrl, subMode, ignoreRedInk });
  logger('调用视觉模型：识别题号');
  const res = await callChat(channel, messages, {
    timeoutMs: channel.timeoutMs,
    maxRetries: channel.maxRetries,
    logger: (m) => logger(m),
    label: '题号识别',
    signal
  });
  if (signal?.aborted) {
    throw new LlmError('ABORTED', '已取消');
  }
  const qids = parseDetectedQids(res.content);
  return { qids, raw: String(res.content).slice(0, 5000), demo: false };
}

/** 演示通道：从 dataURL 无法真实识别，返回空列表并提示，由前端手动补录兜底。 */
function demoDetectQids() {
  return { qids: [], raw: '', demo: true, note: '演示通道不发起外部请求，请手动输入题号' };
}

module.exports = { detectQids, demoDetectQids, parseDetectedQids, parseDetectedScore, isBareSubQid, isScoreOnlyText };
