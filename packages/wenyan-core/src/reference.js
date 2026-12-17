'use strict';

/**
 * 参考答案生成模块：把老师写的「参考答案」原文，转换成每道题一份「评分细则」文本。
 *
 * 特点：
 * 1) 直接调用配置好的大模型接口（服务端转发，API Key 不出本机）；
 * 2) 题号用「归一化 + 题号族匹配」对齐到「试卷批改」里的题目，模型写成 16（2）/16② 也认；
 * 3) 返回的是纯文本，可在界面里手动改；也支持只重新生成某一道题。
 */

const { callChat, extractJson, LlmError } = require('./llm');
const { buildReferenceRubricMessages } = require('./prompts');
const { buildQidIndex, matchQid } = require('./qid');
const { materialForQuestion } = require('./rubric');

/** 离线演示通道：按题目清单生成一份示范性细则，不发起任何外部请求。 */
function demoReferenceRubric({ questions, only = null, materials = {} }) {
  const list = (questions || []).filter((q) => !only || String(q.id).trim() === String(only).trim());
  return list.map((q) => {
    const max = Number(q.points) || 0;
    const lines = [];
    lines.push('（演示数据，仅用于验证流程）');
    lines.push('评分维度：');
    lines.push(`  - 要点齐全（${max} 分）：答出参考答案中的主要要点即可得分，要点缺失按比例扣减。`);
    if (q.standard) lines.push(`参考要点：${String(q.standard).slice(0, 60)}`);
    const material = materialForQuestion(q, materials);
    if (material) {
      lines.push(`  - 结合材料（${max} 分）：需对照材料有效概括；大量照抄原文不给该项分。`);
      lines.push(`题干材料：${String(material).replace(/\s+/g, ' ').slice(0, 80)}`);
    }
    lines.push('扣分条件：');
    lines.push('  - 出现一处明显错误，扣 1 分');
    lines.push('说明：表述不同但含义一致，同样给分。');
    const standard = q.standard ? String(q.standard) : '（演示：请在参考答案原文中写明该题标准答案）';
    return { qid: String(q.id), rawQid: String(q.id), sourceQids: [String(q.id)], standard, rubric: lines.join('\n'), note: '演示通道生成的示例细则', matched: true, qidMode: 'exact', merged: false };
  });
}

/**
 * 把模型返回的细则条目，按「归一化题号 + 题号族匹配」对齐到题目清单。
 *
 * 关键点：同一道题的不同小问（如 16（1）/16（2））必须合并成一份细则，
 * 而不是"后一条覆盖前一条"—— 否则第 16 题只会有 (2) 的评分标准，(1) 直接丢失。
 *
 * @param {Array} rawList 模型返回的条目
 * @param {Array} questions 题目清单
 * @param {Object} opts { fillMissing=true } 是否为未输出的题补空行（单题重生成时设 false）
 */
function mergeReferenceItems(rawList, questions, opts = {}) {
  const list = Array.isArray(questions) ? questions : [];
  const index = buildQidIndex(list.map((q) => q.id));
  const byQid = new Map();
  const order = [];

  for (const it of Array.isArray(rawList) ? rawList : []) {
    if (!it) continue;
    const rawQid = String(it.qid ?? it.id ?? '').trim();
    if (!rawQid) continue;
    const hit = matchQid(rawQid, index);
    const qid = hit ? hit.qid : rawQid;
    const text = String(it.rubric ?? it.text ?? '').trim();
    const standard = String(it.standard ?? '').trim();
    const note = it.note ? String(it.note).slice(0, 200) : '';

    const existing = byQid.get(qid);
    if (existing) {
      // 同一道题的不同小问 → 合并成一份细则，绝不丢弃后一条
      if (text) {
        existing.rubric = existing.rubric ? (existing.rubric + '\n' + text) : text;
      }
      if (standard) {
        existing.standard = existing.standard ? (existing.standard + '\n' + standard) : standard;
      }
      if (note && existing.note.indexOf(note) < 0) {
        existing.note = ((existing.note ? existing.note + '；' : '') + note).slice(0, 200);
      }
      if (rawQid !== existing.rawQid) existing.sourceQids.push(rawQid);
      existing.merged = true;
      if (existing.qidMode === 'exact' && hit && hit.mode !== 'exact') existing.qidMode = hit.mode;
      continue;
    }

    byQid.set(qid, {
      qid,
      rawQid,
      sourceQids: [rawQid],
      qidMode: hit ? hit.mode : 'unmatched',
      standard,
      rubric: text,
      note,
      matched: !!hit,
      merged: false
    });
    order.push(qid);
  }

  const items = order.map((qid) => byQid.get(qid));

  // 题目清单里有、但模型没输出的题，补一条空结果提示教师手写
  // 单题模式（fillMissing=false）不补，避免把其它题也带回来
  if (opts.fillMissing !== false) {
    list.forEach((q) => {
      const qid = String(q.id).trim();
      if (!byQid.has(qid)) {
        items.push({ qid, rawQid: qid, sourceQids: [qid], qidMode: 'missing', standard: q.standard ? String(q.standard) : '', rubric: '', note: '参考答案中未找到该题，请手动填写', matched: true, merged: false });
      }
    });
  }

  return items;
}

/**
 * 生成评分细则。
 * @param {Object} params { channel, questions, referenceText, only, materials, memory, logger, subject, stage, signal }
 */
async function generateReferenceRubrics({ channel, questions, referenceText = '', only = null, materials = {}, memory = null, logger = () => {}, subject = '', stage = '', signal = null }) {
  const list = Array.isArray(questions) ? questions : [];
  if (!list.length) {
    const err = new LlmError('NO_QUESTIONS', '还没有配置题目，请先在「试卷批改」里添加题目');
    throw err;
  }
  const text = String(referenceText || '').trim();
  if (!text && !only) {
    const err = new LlmError('NO_REFERENCE', '请先粘贴参考答案原文');
    throw err;
  }

  if (signal && signal.aborted) {
    throw new LlmError('ABORTED', '已取消');
  }

  if (channel.channel === 'demo') {
    logger('演示通道：使用内置离线示例细则，不发起任何外部请求');
    const items = demoReferenceRubric({ questions: list, only, materials });
    return { items, raw: JSON.stringify({ items }, null, 2), demo: true };
  }

  const messages = buildReferenceRubricMessages({ questions: list, referenceText: text, only, materials, memory, subject, stage });
  logger('调用大模型：把参考答案整理成评分细则');
  const res = await callChat(channel, messages, {
    timeoutMs: channel.timeoutMs,
    maxRetries: channel.maxRetries,
    logger: (m) => logger(m),
    label: '参考答案',
    signal
  });
  // 第十轮：单次调用暂停/停止。callChat 在请求中中止会抛 ABORTED；响应到达后若
  // 信号才中止，也在这里抛出，避免把已暂停的生成结果当作成功返回。
  if (signal && signal.aborted) {
    throw new LlmError('ABORTED', '已取消');
  }

  const parsed = extractJson(res.content);
  let rawList = parsed && Array.isArray(parsed.items) ? parsed.items : [];
  if (!rawList.length) {
    throw new LlmError('BAD_RESPONSE', '模型没有返回可用的评分细则，请重试或调整参考答案原文');
  }

  // 单题模式后端兜底：即使模型自作主张返回了其它题，也只保留目标题那一条。
  let targetQid = null;
  if (only) {
    const index = buildQidIndex(list.map((q) => q.id));
    const targetHit = matchQid(only, index);
    targetQid = targetHit ? targetHit.qid : String(only).trim();
    const filtered = rawList.filter((it) => {
      const hit = matchQid(String((it && (it.qid ?? it.id)) || ''), index);
      const qid = hit ? hit.qid : String((it && (it.qid ?? it.id)) || '').trim();
      return qid === targetQid;
    });
    // P0 修复：单题重生成若匹配不到目标题，绝不能挪用别的题条目并强制改 qid
    // ——那会把 A 题的细则写成 B 题的（张冠李戴），且表面看不出错。宁可明确失败让用户重试。
    if (!filtered.length) {
      throw new LlmError('BAD_RESPONSE',
        '模型未返回题号「' + targetQid + '」对应的细则（返回的题号：'
        + rawList.map((it) => String((it && (it.qid ?? it.id)) || '?')).slice(0, 5).join('、')
        + '）。请重试，或在参考答案里补足该题内容。');
    }
    rawList = filtered;
    // 仅把题号写法统一到配置的规范题号（matchQid 已确认确属同一题），
    // 不再把无关条目强行改号。
    rawList.forEach((it) => { if (it && typeof it === 'object') it.qid = targetQid; });
  }

  const items = mergeReferenceItems(rawList, list, { fillMissing: !only });
  return { items, raw: String(res.content).slice(0, 20000), demo: false };
}

module.exports = { generateReferenceRubrics, demoReferenceRubric, mergeReferenceItems };
