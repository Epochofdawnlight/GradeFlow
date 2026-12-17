'use strict';

/**
 * 知识点标签生成（1.1.6）：把助手草稿里已生成的「材料 / 答案」按题号整理成
 * 每题的知识点标签（主 / 次），供薄弱分析统计使用。
 *
 * 边界：
 * 1) 只做结构化抽取，不改判分、不写成绩、不设门禁；
 * 2) 题号用 buildQidIndex + matchQid 对齐到题目清单，与参考答案模块同一套口径；
 * 3) 知识点必须是教材官方说法，模型给不出就留空——禁止编造；
 * 4) 失败一律抛 LlmError，由路由层转成「提示手动填写」的降级，不阻断阅卷。
 */

const { callChat, extractJson, LlmError } = require('./llm');
const { buildQidIndex, matchQid } = require('./qid');
const { subjectContextLine, KNOWLEDGE_SUBJECT_NOTE } = require('./prompts');

const KNOWLEDGE_SYSTEM_PROMPT = [
  '你是「知识点标注助手」，帮助老师为每道题标注教材上的知识点名称，用于统计班级薄弱知识点。',
  '输入是若干道题的题号、题干材料、标准答案，以及本卷的学段与学科（可能缺省）。',
  '给出了学段时，知识点必须落在该学段教材范围内：初中题不要标成只有高中才学的知识点。',
  '回复必须是纯 JSON 对象，直接从 { 开始、以 } 结束，不要 Markdown 代码块或解释文字。',
  '',
  '输出格式：',
  '{',
  '  "items": [',
  '    { "qid": "题号原样写法", "primary": "主知识点", "secondary": "次要知识点或空字符串" }',
  '  ]',
  '}',
  '',
  '规则：',
  '1. primary / secondary 必须是教材或课程标准里的官方知识点名称（如「函数单调性」「牛顿第二定律」「定语从句」）；',
  '2. 每道题最多一个 primary、一个 secondary；secondary 确实没有就填空字符串；',
  '3. 无法从材料判断知识点时，两个字段都填空字符串，严禁臆造、严禁用泛泛的「综合能力」充数；',
  '4. qid 用输入里的题号原样写法，不要改题号、不要漏题、不要新增题；',
  '5. secondary 应是该题确实涉及、但相对次要的另一个具体知识点，不要重复 primary。'
].join('\n');

function buildKnowledgeMessages({ subject, stage = '', entries }) {
  const lines = entries.map((e) => [
    '题号：' + e.qid,
    '题干/材料：' + (e.material || '（无）'),
    '标准答案：' + (e.answer || '（无）')
  ].join('\n'));
  // 带上学段能显著减少错标：初中卷不会被标成「导数应用」这类高考知识点。
  // 语境行走全局统一的 subjectContextLine；老师没选时保留原来的降级文案。
  const scopeLine = subjectContextLine({ subject, stage, note: KNOWLEDGE_SUBJECT_NOTE });
  return [
    { role: 'system', content: KNOWLEDGE_SYSTEM_PROMPT },
    { role: 'user', content: (scopeLine || '本卷范围：（老师未选择学段与学科，请按题目内容判断）')
      + '\n\n' + lines.join('\n\n---\n\n') }
  ];
}

/** 离线演示通道：返回示范性标签，不发起外部请求。 */
function demoKnowledge({ entries }) {
  const demo = {
    '数学': ['函数单调性', '导数应用'],
    '语文': ['文言实词', '材料概括'],
    '英语': ['定语从句', '词义辨析'],
    '物理': ['牛顿第二定律', '受力分析'],
    '化学': ['氧化还原反应', '化学平衡'],
    '生物': ['细胞呼吸', '遗传规律'],
    '政治': ['唯物辩证法', '公民权利'],
    '历史': ['工业革命', '近代化进程'],
    '地理': ['气候类型', '区位分析']
  };
  const pair = demo['数学'];
  const items = entries.map((e, i) => ({
    qid: e.qid,
    primary: pair[0] + '（演示）',
    secondary: i % 2 === 0 ? pair[1] + '（演示）' : ''
  }));
  return { items, demo: true };
}

/**
 * 把模型返回的知识点按题号对齐到题目清单。
 * 返回 { byQid: Map<qid, {primary,secondary}>, unmatched: [] }。
 */
function mergeKnowledgeItems(rawList, questions) {
  const list = Array.isArray(questions) ? questions : [];
  const index = buildQidIndex(list.map((q) => q.id));
  const byQid = new Map();
  const unmatched = [];

  for (const it of Array.isArray(rawList) ? rawList : []) {
    if (!it || typeof it !== 'object') continue;
    const rawQid = String(it.qid ?? it.id ?? '').trim();
    if (!rawQid) continue;
    const hit = matchQid(rawQid, index);
    if (!hit) { unmatched.push(rawQid); continue; }
    const primary = String(it.primary ?? '').trim().slice(0, 80);
    const secondary = String(it.secondary ?? '').trim().slice(0, 80);
    if (!primary && !secondary) continue; // 模型明确给不出 → 留空，不写入
    byQid.set(hit.qid, { primary, secondary, qidMode: hit.mode });
  }
  return { byQid, unmatched };
}

/**
 * 生成知识点标签。
 * @param {Object} args { channel, subject, entries:[{qid,material,answer}], questions, logger }
 * @returns {Promise<{byQid:Map, unmatched:string[], demo:boolean, raw:string}>}
 */
async function generateKnowledgeTags({ channel, subject = '', stage = '', entries = [], questions = [], logger = () => {} }) {
  const list = Array.isArray(entries) ? entries.filter((e) => e && String(e.qid || '').trim()) : [];
  if (!list.length) {
    throw new LlmError('NO_SOURCE', '还没有可用于生成知识点的材料或答案草稿');
  }
  if (!Array.isArray(questions) || !questions.length) {
    throw new LlmError('NO_QUESTIONS', '还没有配置题目，请先识别题号或新增题目');
  }

  if (channel && channel.channel === 'demo') {
    logger('演示通道：使用内置示范知识点，不发起任何外部请求');
    const out = demoKnowledge({ entries: list });
    const merged = mergeKnowledgeItems(out.items, questions);
    return { ...merged, demo: true, raw: JSON.stringify(out.items, null, 2) };
  }

  const messages = buildKnowledgeMessages({ subject, stage, entries: list });
  logger('调用大模型：按题号生成知识点标签');
  const res = await callChat(channel, messages, {
    timeoutMs: channel.timeoutMs,
    maxRetries: channel.maxRetries,
    logger: (m) => logger(m),
    label: '知识点标签'
  });
  const parsed = extractJson(res.content);
  const rawList = parsed && Array.isArray(parsed.items) ? parsed.items : [];
  if (!rawList.length) {
    throw new LlmError('BAD_RESPONSE', '模型没有返回可用的知识点，请重试或手动填写');
  }
  const merged = mergeKnowledgeItems(rawList, questions);
  if (!merged.byQid.size && merged.unmatched.length) {
    throw new LlmError('QID_UNMATCHED', '模型返回的题号无法对齐到题目清单，请手动填写');
  }
  return { ...merged, demo: false, raw: res.content };
}

module.exports = { generateKnowledgeTags, mergeKnowledgeItems, demoKnowledge, KNOWLEDGE_SYSTEM_PROMPT };
