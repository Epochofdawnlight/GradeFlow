'use strict';

/**
 * 整体教师建议：把一名学生的全部主观题作答 / 得分 / 得分点明细汇总成一段 ≤100 字的建议。
 * · 本地规则（默认、零成本）：基于真实得分明细拼装，不臆断；
 * · AI 增强（可选）：复用 callChat，一次请求生成一段纯文本；
 * · 演示通道：离线模拟，便于无 Key 验证流程。
 *
 * 注意：模型拿到的是 OCR 转写文字，看不到手写笔迹，因此不生成「字迹书写」相关判断。
 */

const { callChat, LlmError } = require('./llm');
const { subjectScope } = require('./prompts');

const ADVICE_MAX_CHARS = 100;

/** 构建给模型的提示词：只要一段纯文本，不要 JSON、不要 Markdown。
 *  opts: { subject, dims } —— 按科目注入评价维度；字迹类维度会被剔除（模型看不到手写图）。 */
function buildAdviceMessages(student, opts) {
  const o = opts || {};
  const subject = String(o.subject || '').trim();
  // 学段与学科合成一行「高中 · 化学」；任一未选只写有的那个，都没选则整行不出现
  const scope = subjectScope({ subject, stage: String(o.stage || '').trim() });
  const HANDWRITING_RE = /字迹|书写|卷面|工整/;
  const dims = (Array.isArray(o.dims) ? o.dims : [])
    .map((d) => String(d || '').trim())
    .filter((d) => d && !HANDWRITING_RE.test(d));
  const name = String((student && student.name) || '该学生').slice(0, 60);
  const items = Array.isArray(student && student.items) ? student.items : [];
  const lines = items.map((it, i) => {
    const qid = String(it.qid || ('第' + (i + 1) + '题')).slice(0, 40);
    const got = Number(it.score);
    const full = Number(it.points);
    const scoreText = Number.isFinite(got) && Number.isFinite(full)
      ? got + '/' + full : '未提供';
    const detail = String(it.breakdownText || '').slice(0, 300) || '无得分点明细';
    const deduction = String(it.deductionText || '').slice(0, 200);
    const answer = String(it.answer || '').replace(/\s+/g, ' ').slice(0, 400) || '（未识别到作答）';
    return [
      '- 题号 ' + qid + '，得分 ' + scoreText,
      '  得分点明细：' + detail,
      deduction ? '  扣分说明：' + deduction : '',
      '  学生作答：' + answer
    ].filter(Boolean).join('\n');
  });

  const maxChars = Number(o.maxChars) > 0 ? Number(o.maxChars) : ADVICE_MAX_CHARS;
  const minChars = Number(o.minChars) > 0 ? Number(o.minChars) : 0;

  return [
    {
      role: 'system',
      content: [
        '你是一位阅卷教师在给班主任写简短的答题反馈。',
        scope ? ('本次考试范围：' + scope + '。') : '',
        '只输出一段面向学生的整体建议，' + maxChars + ' 字以内' + (minChars ? ('，且不少于 ' + minChars + ' 字') : '') + '，不要题号列表、不要 JSON、不要 Markdown、不要引号。',
        dims.length
          ? ('评价角度（只写该生确实存在问题的角度，没问题的不要提）：' + dims.join('、') + '。')
          : '内容只围绕三类：① 主要丢分点（依据得分点明细）；② 语言表达问题（术语、分点、错别字等，仅依据给定的文字作答）；③ 下一步复习方向。',
        '严禁评价字迹、书写、卷面——你看不到原始手写图片。',
        '没有证据的内容不要编造；信息不足时给出稳妥的通用建议。'
      ].filter(Boolean).join('\n')
    },
    {
      role: 'user',
      content: [
        '学生：' + name,
        '以下是该生各主观题的判分情况：',
        '',
        lines.join('\n') || '（没有主观题作答数据）',
        '',
        '请给出一段 ' + maxChars + ' 字以内' + (minChars ? ('、不少于 ' + minChars + ' 字') : '') + '的整体教师建议。'
      ].join('\n')
    }
  ];
}

/** 把模型返回收敛为一段 ≤maxChars 字的纯文本；失败返回空串由调用方留空。 */
function normalizeAdvice(raw, maxChars) {
  const cap = Number(maxChars) > 0 ? Number(maxChars) : ADVICE_MAX_CHARS;
  let s = raw === undefined || raw === null ? '' : String(raw);
  // 去掉可能的 Markdown 代码围栏与常见标签
  s = s.replace(/```[a-zA-Z]*\s*/g, '').replace(/```/g, '');
  s = s.replace(/^\s*(教师建议|建议)[:：]\s*/, '');
  s = s.replace(/^[>"'\s]+|[>"'\s]+$/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (s.length > cap) s = s.slice(0, cap - 1) + '…';
  return s;
}

/**
 * 本地规则生成整体教师建议（零成本、离线可用）。
 * 只依据真实得分明细与扣分说明，语言问题用保守启发式，不臆断、不评字迹。
 */
function buildLocalAdvice(student) {
  const items = Array.isArray(student && student.items) ? student.items : [];
  const weak = [];
  items.forEach((it) => {
    const got = Number(it.score);
    const full = Number(it.points);
    if (Number.isFinite(got) && Number.isFinite(full) && full > 0 && got / full < 0.6) {
      const qid = String(it.qid || '').replace(/\s+/g, '');
      const bd = Array.isArray(it.breakdown) ? it.breakdown : [];
      const lost = bd.filter((b) => Number(b.score) < Number(b.max))
        .map((b) => String(b.name || '').trim())
        .filter(Boolean);
      const detail = lost.length ? lost.slice(0, 2).join('、') + '失分较多'
        : (String(it.deductionText || '').trim().slice(0, 24) || '要点覆盖不足');
      weak.push(qid ? qid + '：' + detail : detail);
    }
  });

  let lang = '';
  const answers = items.map((it) => String(it.answer || '')).join(' ');
  if (/(因此所以|然后呢|就是|大概|好像|可能吧)/.test(answers)) lang = '表达偏口语，建议改用学科术语';
  else if (!/[；;。]/.test(answers) && answers.trim()) lang = '作答未分点，建议按要点分层表述';

  const parts = [];
  parts.push(weak.length
    ? '主要失分在' + weak.slice(0, 2).join('；') + '。'
    : '各题要点覆盖较完整，继续保持。');
  if (lang) parts.push(lang + '。');
  parts.push('建议对照评分细则补牢薄弱要点，答题时分点作答、术语规范。');
  return normalizeAdvice(parts.join(''));
}

/** 演示通道：本地规则基础上给一句固定的模拟反馈。 */
function demoAdvice(student) {
  const base = buildLocalAdvice(student);
  return normalizeAdvice(base || '整体作答尚可，建议继续巩固要点覆盖与分点表达。');
}

/** AI 增强：一次请求生成整段建议。opts: { channel, student, subject, stage, dims, maxChars, minChars, logger } */
async function generateAdvice({ channel, student, subject, stage, dims, maxChars, minChars, logger = () => {} }) {
  const messages = buildAdviceMessages(student, { subject, stage, dims, maxChars, minChars });
  logger('生成教师建议：' + String((student && student.name) || '学生'));
  const res = await callChat(channel, messages, { temperature: 0.2, maxTokens: Math.max(300, (Number(maxChars) || 100) * 3) });
  return normalizeAdvice(res && res.content, maxChars);
}

module.exports = {
  ADVICE_MAX_CHARS,
  buildAdviceMessages,
  normalizeAdvice,
  buildLocalAdvice,
  demoAdvice,
  generateAdvice
};
