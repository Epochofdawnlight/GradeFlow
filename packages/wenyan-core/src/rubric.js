'use strict';

/**
 * 评分细则数据模型（单框自由文本版）。
 *
 * 用户在「详细评分标准」里一次性写完全部细则，例如：
 *   评分维度：知识准确 4 分、要点齐全 3 分、表达规范 1 分
 *   得分点：写出光能转化为化学能得 3 分；写出制造有机物得 2 分
 *   扣分条件：每出现一处科学性错误扣 2 分
 *   说明：表述不同但含义一致同样给满分
 *
 * 这段文字会原样进入提示词，作为 AI 判分的依据；不再拆分成多个字段。
 * 为兼容旧版本配置，结构化的 dimensions/points/deductions/notes 会被自动展平成文本。
 *
 * 文科材料题另有「题干 / 材料」：按大题主号（如 16）共享，16（1）/16（2）自动继承。
 * 材料只在「评分细则生成」与「AI 判分」时作为依据，不进入 OCR 抄写提示，
 * 避免模型拿材料去"纠正"或补全学生实际写下的字。
 */

const { parseQid } = require('./qid');

/** 空白细则 */
function emptyRubric() {
  return { text: '' };
}

function cleanText(v) {
  return v === undefined || v === null ? '' : String(v);
}

/**
 * 把旧版本的结构化细则展平成一段可读文本，避免用户已配置的细则丢失。
 */
function flattenLegacyRubric(src) {
  const lines = [];
  const dims = Array.isArray(src.dimensions) ? src.dimensions : [];
  const pts = Array.isArray(src.points) ? src.points : [];
  const deds = Array.isArray(src.deductions) ? src.deductions : [];
  const notes = cleanText(src.notes);

  if (dims.length) {
    lines.push('评分维度：');
    dims.forEach((d) => {
      if (!d || (!d.name && !d.note)) return;
      lines.push(`  - ${cleanText(d.name)}（${Number(d.score) || 0} 分）${cleanText(d.note) ? '：' + cleanText(d.note) : ''}`);
    });
  }
  if (pts.length) {
    lines.push('得分点：');
    pts.forEach((p) => {
      if (!p || !p.text) return;
      lines.push(`  - ${cleanText(p.text)}（${Number(p.score) || 0} 分）`);
    });
  }
  if (deds.length) {
    lines.push('扣分条件：');
    deds.forEach((d) => {
      if (!d || !d.condition) return;
      lines.push(`  - ${cleanText(d.condition)}：扣 ${Math.abs(Number(d.score) || 0)} 分`);
    });
  }
  if (notes) lines.push('说明：' + notes);
  return lines.join('\n');
}

/**
 * 归一化细则：得到 { text } 单一结构。
 * @param {Object|String} rubric 原始细则（可能是旧结构，也可以直接是一段文字）
 */
function normalizeRubric(rubric) {
  let src = rubric;
  if (typeof src === 'string') src = { text: src };
  if (!src || typeof src !== 'object') src = {};
  let text = typeof src.text === 'string' ? src.text : '';
  if (!text.trim()) {
    text = flattenLegacyRubric(src);
  }
  // 老配置里的 keyPoints（纯文本数组）也一并并入
  const legacyPoints = Array.isArray(src.keyPoints) ? src.keyPoints.filter(Boolean) : [];
  if (legacyPoints.length && !/得分点/.test(text)) {
    const block = '得分点：\n' + legacyPoints.map((p) => `  - ${cleanText(p)}`).join('\n');
    text = text.trim() ? text.trim() + '\n' + block : block;
  }
  return { text: text.trim() };
}

/** 确保题目带有规范化后的细则对象（就地返回）。 */
function ensureRubric(question) {
  if (!question) return emptyRubric();
  const src = question.rubric && typeof question.rubric === 'object' ? question.rubric : {};
  // 旧版结构化细则先展平成文本，避免已配置的细则丢失
  let text = typeof src.text === 'string' ? src.text : '';
  if (!text.trim()) text = flattenLegacyRubric(src);
  // 老配置里的 keyPoints（纯文本数组）也一并并入
  const legacyPoints = []
    .concat(Array.isArray(src.keyPoints) ? src.keyPoints : [])
    .concat(Array.isArray(question.keyPoints) ? question.keyPoints : [])
    .filter(Boolean)
    .map((p) => cleanText(p));
  if (legacyPoints.length && !/得分点/.test(text)) {
    const block = '得分点：\n' + legacyPoints.map((p) => `  - ${p}`).join('\n');
    text = text.trim() ? text.trim() + '\n' + block : block;
  }
  question.rubric = { text: text.trim() };
  return question.rubric;
}

/** 细则是否为空。 */
function hasRubric(rubric) {
  return !!(rubric && String(rubric.text || '').trim());
}

/**
 * 细则中是否写到了扣分要求。
 * 写了"扣/减分"类表述的客观题，会额外走一次 AI 扣分判断。
 */
function mentionsDeduction(rubric) {
  const text = rubric && String(rubric.text || '');
  if (!text.trim()) return false;
  return /扣\s*\d|扣除|倒扣|减\s*\d|每错|每漏|每处/.test(text);
}

/** 题号的主号：16（1）/ 16② / 第16题 → 16；非数字题号按原文。 */
function baseOfQid(raw) {
  const p = parseQid(raw);
  return p.base || cleanText(raw).trim();
}

/**
 * 取某题可用的题干 / 材料。
 * 优先级：按完整题号存的材料 → 按大题主号共享的材料 → 题目自带的旧字段 material。
 */
function materialForQuestion(question, materials) {
  const m = materials && typeof materials === 'object' ? materials : {};
  const id = cleanText(question && question.id).trim();
  const base = baseOfQid(id);
  const keys = [id, base].filter(Boolean);
  for (const key of keys) {
    const val = cleanText(m[key]).trim();
    if (val) return val;
  }
  return cleanText(question && question.material).trim();
}

/**
 * 渲染成给 AI 阅读的中文评分细则区块。
 * @param {Object} question 题目
 * @param {String} globalNotes 整卷总体评分说明
 * @param {Object} materials 题干/材料表：{ '16': '材料一……' }
 * @param {Boolean} onlyRubric 2.5.x：只渲染细则本体（总体说明/材料由调用方在
 *   提示词静态区各放一份并按编号引用，避免每题重复内嵌拖短前缀缓存）
 */
function renderRubricText(question, globalNotes = '', materials = {}, onlyRubric = false) {
  const r = normalizeRubric(question && question.rubric);
  const blocks = [];
  const gn = cleanText(globalNotes).trim();
  if (gn && !onlyRubric) {
    blocks.push('【本次阅卷总体说明】\n' + gn);
  }
  const material = materialForQuestion(question, materials);
  if (material && !onlyRubric) {
    blocks.push([
      '【本题题干 / 材料】（请对照材料判断学生是否照抄原文、是否有效概括；具体给分以评分细则为准）',
      material
    ].join('\n'));
  }
  if (r.text) {
    blocks.push('【本题评分细则】（请严格按此给分）\n' + r.text);
  }
  return blocks.join('\n\n');
}

/** 一行摘要，用于界面提示。 */
function rubricSummary(rubric) {
  const text = rubric && String(rubric.text || '').trim();
  if (!text) return '尚未填写';
  const lines = text.split('\n').filter((l) => l.trim()).length;
  return `已填写（${text.length} 字${lines > 1 ? ' / ' + lines + ' 行' : ''}）`;
}

/**
 * 把自由文本细则解析成结构化条目（供离线演示通道与界面摘要使用）。
 * 识别「评分维度 / 得分点 / 扣分条件」三类小节，以及行尾的「（N 分）」「扣 N 分」。
 * 解析失败不会报错，一律返回空数组（真实判分仍以原文交给大模型）。
 */
function parseRubricText(text) {
  const out = { dimensions: [], points: [], deductions: [] };
  const src = String(text || '');
  if (!src.trim()) return out;

  let section = '';
  const pushLine = (sec, line) => {
    if (!sec || !line) return;
    if (sec === 'notes') return; // 说明类文字不参与打分
    if (sec === 'deductions') {
      const m = line.match(/(?:扣|减|倒扣)\s*(\d+(?:\.\d+)?)\s*分/);
      const score = m ? Math.abs(Number(m[1])) : 1;
      const condition = line.replace(/(?:每[^，。；、]{0,8})?\s*(?:扣|减|倒扣)\s*\d+(?:\.\d+)?\s*分\s*[，,。；;、]?/, '').trim() || line;
      out.deductions.push({ condition, score });
      return;
    }
    const m = line.match(/[（(]\s*(\d+(?:\.\d+)?)\s*分\s*[)）]/);
    const score = m ? Number(m[1]) : 0;
    const name = (m ? line.slice(0, m.index) : line).replace(/[：:]\s*$/, '').trim();
    const note = m ? line.slice(m.index + m[0].length).replace(/^[：:]\s*/, '').trim() : '';
    if (sec === 'dimensions') out.dimensions.push({ name, score, note });
    else out.points.push({ text: name, score, note });
  };

  src.split(/\r?\n/).forEach((raw) => {
    let line = String(raw || '').trim();
    if (!line) return;
    line = line.replace(/^[-*•·—]+\s*/, '').replace(/^[（(]?\d+[)）]\s*/, '').trim();
    const head = line.match(/^(评分维度|维度|得分点|得分要点|要点|扣分条件|扣分项|扣分|评分说明|说明|备注)\s*[：:]\s*(.*)$/);
    if (head) {
      const key = head[1];
      if (/维度/.test(key)) section = 'dimensions';
      else if (/得分点|要点/.test(key)) section = 'points';
      else if (/扣分/.test(key)) section = 'deductions';
      else section = 'notes';
      const rest = (head[2] || '').trim();
      if (rest) pushLine(section, rest);
      return;
    }
    if (!section && /(扣|减)\s*\d+\s*分/.test(line)) section = 'deductions';
    pushLine(section, line);
  });

  return out;
}

module.exports = {
  emptyRubric,
  normalizeRubric,
  ensureRubric,
  hasRubric,
  mentionsDeduction,
  baseOfQid,
  materialForQuestion,
  renderRubricText,
  rubricSummary,
  flattenLegacyRubric,
  parseRubricText
};
