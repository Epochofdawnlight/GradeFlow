'use strict';

/**
 * 细则可懂度审阅（1.3.8）：让"马上要按这份细则判卷"的模型自己指出读不懂的地方。
 *
 * 与静态规则的分工：静态只做三件绝不会错的事实核对（细则为空、满分声明与题目分值不一致、
 * 细则里出现别的小问题号）；"这句话到底能不能稳定判分"必须靠真实模型读，
 * 因为各科老师的写法差异无法用规则穷举——1.3.6 用规则做分值加总，
 * 就把两位老师的正常细则报成了超纲，频繁误报会让人不敢再用这个功能。
 *
 * 三条红线：不改老师的口径、允许模型回答"没问题"、失败只说"暂时看不了"。
 */

const { callChat, extractJson } = require('./llm');
const { subjectScope } = require('./prompts');

const REVIEW_MAX_ITEMS = 3;
const REVIEW_QUOTE_MAX = 80;
const REVIEW_TEXT_MAX = 500;

/** 拼提示词。措辞的要点：问"你能不能执行"，不问"写得好不好"。 */
function buildReviewMessages({ id, points, standard, materials, rubric, subject, stage }) {
  const scope = subjectScope({ subject: String(subject || '').trim(), stage: String(stage || '').trim() });
  const qid = String(id || '本题').slice(0, 40);
  const rubricText = String(rubric || '').trim();
  const materialText = String(materials || '').replace(/\s+/g, ' ').trim().slice(0, 600);
  const standardText = String(standard || '').replace(/\s+/g, ' ').trim().slice(0, 400);

  return [
    {
      role: 'system',
      content: [
        '你是一位正在判卷的老师，马上要按这份评分细则给一份真实答卷打分。',
        '你的任务不是评价这份细则写得好不好，也不是替学生打分，而是找出你自己读完之后仍然无法确定该给几分的地方。',
        scope ? ('本次考试范围：' + scope + '。') : '',
        '回答规则：',
        '1. 只报你真的无法执行的句子，最多 ' + REVIEW_MAX_ITEMS + ' 条；如果整份细则你能够稳定判分，就只回答 {"questions": []}，不要为了凑数编问题；',
        '2. 每条必须原样引用细则里卡住你的那半句（不超过 25 字），不要改写；',
        '3. 每条写清你卡在哪：不知道该给几分、不知道什么情况算命中、两句话要求冲突，或者这句话你理解成两种意思都能判，但两种判法分数会差；',
        '4. 每条给一个可以直接抄进细则的改法，保持老师原意，不要改变分值口径，不要新增要求；',
        '5. 不要评价这份细则的教学水平，不要建议增加得分点，不要讨论学生答案；',
        '6. 用 JSON 回答：{"questions":[{"quote":"…","stuck":"…","fix":"…"}]}'
      ].filter(Boolean).join('\n')
    },
    {
      role: 'user',
      content: [
        '题目：' + qid,
        '本题分值：' + (Number(points) > 0 ? Number(points) + ' 分' : '未设置'),
        '标准答案：' + (standardText || '（未提供）'),
        materialText ? ('题干 / 材料：' + materialText) : '题干 / 材料：（未提供）',
        '',
        '评分细则原文：',
        '"""',
        rubricText,
        '"""',
        '',
        '请按规则回答。'
      ].join('\n')
    }
  ];
}

/**
 * 收敛模型返回。
 * @returns {Array|null} 数组为审阅结果（可为空数组，表示模型认为能稳定判分）；null 表示没解析成功
 */
function normalizeReview(raw) {
  const obj = extractJson(raw, { preferred: ['questions'] });
  if (!obj || !Array.isArray(obj.questions)) return null;
  const seen = new Set();
  const items = [];
  obj.questions.forEach((q) => {
    if (!q || typeof q !== 'object') return;
    const quote = String(q.quote || '').replace(/\s+/g, ' ').trim().slice(0, REVIEW_QUOTE_MAX);
    const stuck = String(q.stuck || '').replace(/\s+/g, ' ').trim().slice(0, REVIEW_TEXT_MAX);
    const fix = String(q.fix || '').replace(/\s+/g, ' ').trim().slice(0, REVIEW_TEXT_MAX);
    if (!quote || !stuck) return;
    const key = quote.slice(0, 25);
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ quote, stuck, fix });
  });
  return items.slice(0, REVIEW_MAX_ITEMS);
}

/**
 * 调用模型审阅一道题的细则。
 * @param {Object} opts { channel, question, subject, stage, materials, logger }
 * @returns {Promise<Array>} 空数组表示模型认为细则可以稳定判分
 */
async function reviewRubric(opts) {
  const q = (opts && opts.question) || {};
  const rubric = q.rubric && typeof q.rubric === 'object' ? String(q.rubric.text || '') : '';
  const messages = buildReviewMessages({
    id: q.id,
    points: q.points,
    standard: q.standard,
    materials: (opts && opts.materials) || q.materials || '',
    rubric,
    subject: (opts && opts.subject) || '',
    stage: (opts && opts.stage) || ''
  });
  (opts.logger || (() => {}))('细则可懂度审阅：' + String(q.id || '本题'));
  const res = await callChat(opts.channel, messages, { temperature: 0.1, maxTokens: 900 });
  const items = normalizeReview(res && res.content);
  if (items === null) {
    const err = new Error('模型返回的内容无法解析成审阅结果');
    err.code = 'REVIEW_PARSE';
    throw err;
  }
  return items;
}

module.exports = {
  REVIEW_MAX_ITEMS,
  buildReviewMessages,
  normalizeReview,
  reviewRubric
};
