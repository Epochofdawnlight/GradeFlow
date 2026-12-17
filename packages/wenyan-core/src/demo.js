'use strict';

/**
 * 离线演示通道：不发起任何外部网络请求，用确定性伪随机数据模拟一次「识别 + 判分」，
 * 用于在未配置真实 API Key 时验证整条流水线（上传 → 识别 → 打分 → 提示核对 → 人工校正 → 导出）。
 *
 * 产出的作答数据带有固定的「演示」标记，界面会明确提示不会计入真实成绩。
 */

const { normalizeRubric, parseRubricText } = require('./rubric');

function hashString(str) {
  let h = 5381;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WRONG_POOL = {
  text: [' Demonstration 答案 ', '（原句略有出入）', '学生改写版本，关键词有缺'],
  numeric: ['9.8', '12.5001', '待定', '-3'],
  choice: ['A', 'C', 'D'],
  multi: ['光合作用|二氧化碳', '呼吸作用|氧气']
};

function pickWrong(question, rand) {
  const type = question.type || 'exact';
  if (type === 'numeric') return WRONG_POOL.numeric[Math.floor(rand() * WRONG_POOL.numeric.length)];
  if (type === 'multi') return WRONG_POOL.multi[Math.floor(rand() * WRONG_POOL.multi.length)];
  if (type === 'exact' && typeof question.standard === 'string' && /^[A-D]$/.test(question.standard.trim())) {
    return WRONG_POOL.choice[Math.floor(rand() * WRONG_POOL.choice.length)];
  }
  return WRONG_POOL.text[Math.floor(rand() * WRONG_POOL.text.length)];
}

function standardToText(standard) {
  if (standard === null || standard === undefined) return '';
  if (Array.isArray(standard)) return standard.join(' / ');
  return String(standard);
}

/**
 * 模拟识别结果。
 * @param {Object} params { sheetName, questions, pages }
 */
function demoOcr({ sheetName, questions, pages }) {
  const pageCount = Math.max(1, (pages && pages.length) || 1);
  const rand = mulberry32(hashString(sheetName || 'demo') + 20260101);
  const items = [];
  for (const q of questions) {
    const roll = rand();
    let answer;
    let confidence;
    let note = '';
    if (roll < 0.14) {
      answer = '';
      confidence = 0;
      note = '演示数据：该题区域空白';
    } else if (roll < 0.3) {
      answer = pickWrong(q, rand);
      confidence = 0.6 + rand() * 0.35;
    } else {
      answer = standardToText(q.standard);
      confidence = 0.86 + rand() * 0.13;
    }
    items.push({ qid: q.id, answer, confidence: Number(confidence.toFixed(2)), note, pages: [1] });
  }

  // 多页演示：把第一题的作答拆到第 2 页，模拟"同一题答题区跨页"
  if (pageCount > 1 && items.length) {
    const first = items[0];
    const head = String(first.answer || '').split('\n')[0];
    const tail = '（续写于第 2 页）';
    first.answer = head;
    first.pages = [1];
    items.unshift({
      qid: first.qid,
      answer: tail,
      confidence: Math.max(0, first.confidence - 0.05),
      note: '',   // 2.5.x：不再演示「跨页合并」备注文案（合并行为本身保留）
      pages: [2]
    });
  }

  const sheet = {
    grade: '高三',
    class_name: '5班',
    student_id: 'DEMO-' + String(hashString(sheetName || 'demo')).slice(0, 6),
    student_name: '演示学生',
    quality: {
      blur: false,
      cropped: false,
      comment: '演示数据，非真实图像识别结果'
    }
  };
  const raw = JSON.stringify({ sheet, items }, null, 2);
  return { sheet, items, raw };
}

/** 模拟主观题 AI 判分（依据评分细则：优先按维度，其次按得分点）。 */
function demoAiGrade({ sheetName, questions, items }) {
  const rand = mulberry32(hashString((sheetName || 'demo') + 'ai') + 77);
  const results = [];
  for (const q of questions) {
    const it = items.find((i) => String(i.qid) === String(q.id));
    const answer = it ? String(it.answer || '') : '';
    const max = Number(q.points) || 0;
    const parsed = parseRubricText(normalizeRubric(q.rubric).text);
    const dims = parsed.dimensions;
    const pts = parsed.points;
    const deductions = parsed.deductions;

    if (!answer.trim()) {
      results.push({ qid: q.id, score: 0, reason: '未作答', uncertain: true, breakdown: null });
      continue;
    }

    let score = 0;
    let reason = '';
    let breakdown = null;

    if (dims.length) {
      breakdown = dims.map((d) => {
        const full = Number(d.score) || 0;
        const ratio = 0.55 + rand() * 0.45;
        const s = Math.round(full * ratio * 2) / 2;
        return { name: d.name, score: s, max: full, note: s >= full ? '完全达到' : '部分达到' };
      });
      score = breakdown.reduce((s, b) => s + b.score, 0);
      reason = `演示判分：${breakdown.length} 个维度合计`;
    } else if (pts.length) {
      const hit = pts.filter((p) => answer.includes(p.text));
      score = hit.reduce((s, p) => s + (Number(p.score) || 0), 0);
      reason = `演示判分：命中要点 ${hit.length}/${pts.length}`;
    } else {
      const kp = Array.isArray(q.keyPoints) && q.keyPoints.length ? q.keyPoints : [];
      const hit = kp.filter((k) => answer.includes(k)).length;
      const base = kp.length ? hit / kp.length : (answer.trim() ? 0.75 : 0);
      score = Math.round(base * max * 2) / 2;
      reason = `演示判分：覆盖要点 ${hit}/${kp.length || 1}`;
    }

    // 扣分条件（演示：按确定性概率触发其中一条）
    if (deductions.length && rand() < 0.45) {
      const d = deductions[Math.floor(rand() * deductions.length)];
      const amount = Math.min(score, Number(d.score) || 0);
      score = Math.max(0, score - amount);
      reason += `；扣 ${amount} 分`;
    }

    score = Math.max(0, Math.min(max, Math.round(score * 2) / 2));
    results.push({
      qid: q.id,
      score,
      reason,
      uncertain: breakdown ? breakdown.some((b) => b.score <= 0) : false,
      breakdown
    });
  }
  return results;
}

/** 模拟客观题的扣分判定。 */
function demoDeduction({ sheetName, items }) {
  const rand = mulberry32(hashString((sheetName || 'demo') + 'ded') + 991);
  return items.map((it) => {
    const parsed = parseRubricText(normalizeRubric(it.question && it.question.rubric).text);
    const deductions = parsed.deductions;
    if (!deductions.length) return { qid: it.question.id, deduction: 0, reason: '' };
    if (rand() < 0.55) return { qid: it.question.id, deduction: 0, reason: '' };
    const d = deductions[Math.floor(rand() * deductions.length)];
    const amount = Math.min(Number(it.baseScore) || 0, Number(d.score) || 0);
    return { qid: it.question.id, deduction: amount, reason: `演示扣分：${d.condition}` };
  });
}

/**
 * 模拟「分栏识别」：把题目按栏均分，并让每一栏的第一题承接上一栏末尾的内容，
 * 用来验证「确定性合并」是否正确（跨栏续写的内容必须接回上一栏的最后一题）。
 */
function demoRegionOcr({ sheetName, questions, regions }) {
  const list = regions || [];
  const rand = mulberry32(hashString((sheetName || 'demo') + 'region') + 991);
  const stdByQid = new Map();
  (questions || []).forEach((q) => stdByQid.set(String(q.id).trim(), standardToText(q.standard)));

  return list.map((r, i) => {
    const qid = String(r.qid || '').trim();
    const std = stdByQid.get(qid);
    const base = std || '（演示：区域 ' + (i + 1) + ' 的作答）';
    const answer = base ? base.slice(0, 200) : '';
    return {
      regionIndex: i + 1,
      qid,
      part: Number(r.part) || 1,
      partCount: Number(r.partCount) || 1,
      page: Number(r.page) || 1,
      answer,
      confidence: Number((0.85 + rand() * 0.13).toFixed(2)),
      note: '',
      raw: JSON.stringify({ region: i + 1, qid, answer })
    };
  });
}

module.exports = { demoOcr, demoAiGrade, demoDeduction, demoRegionOcr };
