'use strict';

/**
 * 阅卷流水线：单张答题卡 → 识别 → 规则比对打分 → 提示（不设人工复核门禁）。
 *
 * 评分细则（评分维度/得分点/扣分条件/评分说明）的三种作用：
 *   1) type=ai 的主观题：细则作为 AI 判分的核心依据；
 *   2) 填了「扣分条件」的客观题：规则先给基础分，AI 只做减法（柔性扣分）；
 *   3) 所有题目：细则作为提示词中的统一口径，影响 AI 的判断尺度。
 */

const { callChat, extractJson, salvageResultItems, describeJsonFailure, LlmError } = require('./llm');
const { buildAiGradingMessages, buildDeductionMessages, buildRegionOcrMessages, buildRegionPlainOcrMessages, buildIdentityPlainOcrMessages, visualModeOf } = require('./prompts');
const { gradeSheet, earnedScore } = require('./grader');
const { demoOcr, demoAiGrade, demoDeduction, demoRegionOcr } = require('./demo');
const { ensureRubric, mentionsDeduction, baseOfQid, materialForQuestion } = require('./rubric');
const { buildQidIndex, matchQid, parseQid, normalizeQid, QID_MODE_TEXT } = require('./qid');
const { ocrDataUrl, localOcrAvailable } = require('./ocr-local');

/**
 * 题型归一化：把历史遗留 / 非法的 type 值映射到合法评分方式。
 * 背景：早期「识别题号生成题目」「助手草稿生成题目」写入过 type='essay'，
 * 该值不在合法集合内，导致：前端行内按钮文字为空（隐形按钮）、
 * 后端 gradeQuestion 落 default 记 0 分、AI 判分与扣分环节都不收它。
 * 映射策略：essay（主观问答的遗留写法）→ ai；其余未知值 → exact（与「新增题目」默认一致）。
 */
const LEGACY_TYPE_MAP = { essay: 'ai' };
const VALID_QUESTION_TYPES = ['exact', 'numeric', 'multi', 'keyword', 'regex', 'ai', 'manual', 'choice'];

function normalizeQuestionType(type) {
  const t = String(type || '').trim();
  if (!t) return 'exact';
  if (LEGACY_TYPE_MAP[t]) return LEGACY_TYPE_MAP[t];
  return VALID_QUESTION_TYPES.indexOf(t) >= 0 ? t : 'exact';
}

function clampConfidence(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

/** 解析模型返回的 region 序号；非法值返回 0，避免回退到第 1 块区域造成串题。 */
function parseRegionNo(rawRegion, maxRegion) {
  const n = Number(rawRegion);
  const validType = typeof rawRegion === 'number' ||
    (typeof rawRegion === 'string' && String(rawRegion).trim() !== '');
  const limit = Math.max(1, Math.round(Number(maxRegion) || 0));
  return validType && Number.isInteger(n) && n >= 1 && n <= limit ? n : 0;
}

/* ---------------- 第十四轮：按大题（同材料题组）分组 + 上下文预算 ----------------
 * 背景：旧版单次合并只在“区域数 <= 8”时把整卷所有主观题塞进 1 次请求；小练
 * （1 道大题 3 个小问）已接近 20K，期中/期末多道大题大卷会直接撞上下文。
 * 新规则：
 *  - 以题号主号（21（1）→ 21）为“大题”分组；同一大题的小问保持同组（共用材料/
 *    规则只发一次，小练仍然 1 次调用）；
 *  - 多道大题自动拆成多组，每组单独识别/判分；大题级失败隔离与重试；
 *  - 单组超出 prompt 预算（或 single 模式超过 8 张区域图）时，先按材料拆，再按
 *    小问拆；
 *  - 两组都按“同材料优先、大题边界、上下文预算”动态决定。
 */
const TARGET_GROUP_MAX_REGIONS = 8;
function estimatePromptTextTokens(text) {
  const s = String(text || '');
  const ascii = (s.match(/[\x00-\x7f]/g) || []).length;
  return Math.ceil(ascii / 4) + s.length - ascii;
}
function promptBudgetForChannel(channel) {
  const contextLimit = Number(channel && channel.contextLimit) || 0;
  const budget = Number(channel && channel.reasoningBudgetTokens) || 0;
  // 没有显式思考预算时，按 Qwen4 当前长尾 9k 思考 + 5k 答案预留；有预算按预算算。
  // 只用于分组决策，不改变请求参数本身（预算字段由 LlmClient 发送）。
  const thinkingReserve = budget > 0 ? budget : 9000;
  const answerReserve = 5000;
  if (contextLimit > 0) {
    return Math.max(2500, contextLimit - thinkingReserve - answerReserve);
  }
  return 8000;
}
function estimateGroupPromptTokens({ targets, materials, joint, regions }) {
  const list = Array.isArray(targets) ? targets : [];
  const matMap = new Map();
  for (const t of list) {
    const q = t && t.question;
    if (!q) continue;
    const m = materialForQuestion(q, materials);
    if (m && !matMap.has(m)) matMap.set(m, true);
  }
  let tokens = joint ? 1500 : 900; // OCR/合并指令 + 公共规则 + 系统提示
  tokens += 350; // 输出格式 + 合并/收尾说明
  for (const mat of matMap.keys()) tokens += estimatePromptTextTokens(mat);
  for (const t of list) {
    const q = t && t.question;
    if (!q) continue;
    tokens += estimatePromptTextTokens(q.standard || '');
    tokens += estimatePromptTextTokens(renderRubricTextForEstimate(q));
    if (q.pointPlan) tokens += estimatePromptTextTokens(JSON.stringify(q.pointPlan));
    if (Array.isArray(q.anchors) && q.anchors.length) {
      tokens += estimatePromptTextTokens(JSON.stringify(q.anchors));
    }
    tokens += 60;
    if (!joint) tokens += estimatePromptTextTokens(t.answer || '');
    else tokens += 12;
  }
  if (joint) {
    tokens += 40 + 3 * (Array.isArray(regions) ? regions.length : 4);
    tokens += 60; // 图片标签
  }
  // 2026-12-17 校准：12.16 小练 3 小问实测 prompt 5107，本估算（×1.25）仅 3340；
  // 预算判断必须偏保守（宁可多拆一组，不可把 20K 塞爆），统一按 ×1.9 上浮。
  return Math.ceil(tokens * 1.9);
}
function renderRubricTextForEstimate(q) {
  // 避免在分组阶段引入 rubric 渲染依赖环；按题目 rubric 原始结构粗略估算。
  try {
    if (q && q.rubric) return JSON.stringify(q.rubric);
  } catch (_) { /* noop */ }
  return '';
}
function groupTargetsByBigQuestion({ targets, materials = {}, regions = [], joint = false, channel = null }) {
  const limit = promptBudgetForChannel(channel);
  const all = (Array.isArray(targets) ? targets : []).filter((t) => t && t.question);
  const byBase = new Map();
  for (const t of all) {
    const q = t.question;
    const base = baseOfQid(q.id) || String(q.id || '').trim();
    if (!byBase.has(base)) byBase.set(base, []);
    byBase.get(base).push(t);
  }
  const makeGroup = (base, list, regionsForGroup) => {
    const qids = new Set(list.map((t) => normalizeQid(t.question.id)));
    const regs = joint
      ? (regions || []).filter((r) => r && qids.has(normalizeQid(r.qid)))
      : [];
    return {
      base,
      label: base,
      targets: list,
      questions: list.map((t) => t.question),
      qids,
      regions: regs,
      materialKeys: Array.from(new Set(list.map((t) => materialForQuestion(t.question, materials) || ''))),
    };
  };
  const split = (group) => {
    const est = estimateGroupPromptTokens({ targets: group.targets, materials, joint, regions: group.regions });
    const tooManyRegions = joint && group.regions.length > TARGET_GROUP_MAX_REGIONS;
    if (est <= limit && !tooManyRegions) return [group];
    // 1) 先按材料拆（同材料共用，不重复发材料）
    if (group.targets.length > 1 && group.materialKeys.length > 1) {
      const byMat = new Map();
      for (const t of group.targets) {
        const key = materialForQuestion(t.question, materials) || '';
        if (!byMat.has(key)) byMat.set(key, []);
        byMat.get(key).push(t);
      }
      if (byMat.size > 1) {
        const out = [];
        let mi = 0;
        for (const list of byMat.values()) {
          mi += 1;
          const sub = makeGroup(group.base, list, null);
          sub.label = group.base + '·材料' + mi;
          out.push(...split(sub));
        }
        return out;
      }
    }
    // 2) 再按小问拆（每个题号单独一组；多块区域仍归同题）
    if (group.targets.length > 1) {
      const out = [];
      for (const t of group.targets) {
        const qids = new Set([normalizeQid(t.question.id)]);
        const regs = joint ? (regions || []).filter((r) => r && qids.has(normalizeQid(r.qid))) : [];
        const sub = makeGroup(group.base, [t], null);
        sub.label = String(t.question.id || group.base);
        sub.regions = regs;
        sub.qids = qids;
        out.push(...split(sub));
      }
      return out;
    }
    // 单题仍超预算：无法再按题目拆；joint 若区域超过 8 交给调用方回退两遍。
    return [group];
  };
  return Array.from(byBase.entries()).flatMap(([base, list]) => split(makeGroup(base, list, null)));
}

/** 从模型返回的 sheet 元信息中读取身份字段（年级/班级/姓名/考号）。 */
function identityFromSheetMeta(meta) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const studentId = m.student_id || m.studentId || '';
  const studentName = m.student_name || m.studentName || '';
  const klass = m.class_name || m.class || m.className || '';
  return {
    studentId: studentId ? String(studentId) : '',
    studentName: studentName ? String(studentName) : '',
    grade: m.grade ? String(m.grade) : '',
    className: klass ? String(klass) : ''
  };
}

/* ------------------------- 小问归位 ------------------------- */

/** 识别答案里的 (1)(2) 这类小问标记。 */
function splitSubparts(text) {
  const t = String(text === undefined || text === null ? '' : text);
  const marks = [];
  const re = /[（(\[]\s*(\d+)\s*[)）\]]/g;
  let m;
  while ((m = re.exec(t)) !== null) {
    marks.push({ sub: String(Number(m[1])), start: m.index, end: m.index + m[0].length });
  }
  if (!marks.length) return [{ sub: null, text: t.trim() }];
  const segs = [];
  if (marks[0].start > 0) {
    const head = t.slice(0, marks[0].start).trim();
    if (head) segs.push({ sub: null, text: head });
  }
  marks.forEach((mk, i) => {
    const end = i + 1 < marks.length ? marks[i + 1].start : t.length;
    segs.push({ sub: mk.sub, text: t.slice(mk.end, end).trim() });
  });
  return segs;
}

function hasSubpart(segs) {
  return segs.some((s) => s.sub !== null);
}

/**
 * 合并同一题的多段作答。
 * · 优先做「包含」判断，避免重复拼接；
 * · 两段都带小问标记时，按小问号归位（(1) 在前、(2) 在后），同小问的内容再拼接；
 * · 其余情况按顺序直接拼接。
 */
function mergeAnswers(a, b) {
  const ta = String(a || '').trim();
  const tb = String(b || '').trim();
  if (!ta) return tb;
  if (!tb) return ta;
  if (ta === tb) return ta;
  if (tb.indexOf(ta) >= 0) return tb;
  if (ta.indexOf(tb) >= 0) return ta;

  const segsA = splitSubparts(ta);
  const segsB = splitSubparts(tb);
  if (!hasSubpart(segsA) || !hasSubpart(segsB)) {
    return ta + '\n' + tb;
  }

  const map = new Map();
  const push = (s) => {
    const key = s.sub === null ? '__head__' : s.sub;
    if (!map.has(key)) map.set(key, { sub: s.sub, texts: [] });
    if (s.text) map.get(key).texts.push(s.text);
  };
  segsA.forEach(push);
  segsB.forEach(push);

  const head = map.get('__head__');
  const parts = [];
  if (head && head.texts.length) parts.push(head.texts.join('\n'));
  Array.from(map.keys())
    .filter((k) => k !== '__head__')
    .sort((x, y) => Number(x) - Number(y))
    .forEach((k) => {
      const item = map.get(k);
      parts.push(`(${k}) ${item.texts.join('\n')}`);
    });
  return parts.join('\n');
}

/**
 * 2.7.x 旁批程序缝合（第二档）：模型把拿不准归位的小字放进 edits
 * （anchor=旁边正文原词，insert=小字原文，where=before/after），这里做
 * 确定性合并——anchor 在 answer 中逐字命中且唯一才插入；空/未命中/多处命中
 * 一律句尾追加【旁批?原文】并记 note。铁律：insert 内容绝不丢弃。
 */
function applyRegionEdits(regResults, logger = () => {}) {
  let applied = 0, flagged = 0;
  (regResults || []).forEach((r) => {
    if (!r || !Array.isArray(r.edits) || !r.edits.length) return;
    r.edits.forEach((e) => {
      const ins = String((e && e.insert) || '').trim();
      if (!ins) return;
      const anchor = String((e && e.anchor) || '').trim();
      const text = String(r.answer || '');
      let pos = -1;
      if (anchor && text.includes(anchor)) {
        const first = text.indexOf(anchor);
        if (text.indexOf(anchor, first + 1) < 0) pos = e.where === 'before' ? first : first + anchor.length;
      }
      if (pos >= 0) {
        r.answer = text.slice(0, pos) + ins + text.slice(pos);
        applied++;
      } else {
        r.answer = (text ? text + ' ' : '') + '【旁批?' + ins + '】';
        r.note = [r.note, '旁批未能归位'].filter(Boolean).join('，');
        flagged++;
      }
    });
    r.edits = [];
  });
  if (applied || flagged) logger('增补归位：程序缝合 ' + applied + ' 条旁批'
    + (flagged ? '，' + flagged + ' 条位置存疑已标【旁批?】' : ''));
  return { applied, flagged };
}

/** 合并两次出现的同一道题（通常是答题区跨页或跨栏被切开）。 */
function mergeDuplicateItems(items) {
  const map = new Map();
  const order = [];
  for (const it of items) {
    const prev = map.get(it.qid);
    if (!prev) {
      map.set(it.qid, it);
      order.push(it.qid);
      continue;
    }
    const a = String(prev.answer || '').trim();
    const b = String(it.answer || '').trim();
    if (b && a) prev.answer = mergeAnswers(a, b);
    else if (b) prev.answer = b;

    prev.confidence = Math.min(prev.confidence, it.confidence);
    const notes = [prev.note, it.note].filter(Boolean);
    const uniqNotes = Array.from(new Set(notes.join('；').split('；').map((s) => s.trim()).filter(Boolean)));
    prev.note = uniqNotes.join('；');
    prev.merged = true;
    prev.fragments = (prev.fragments || 1) + 1;
    // 原始题号集合：模型这一段写的是什么题号（可能是 16（2）这种小问写法）
    const prevSrc = Array.isArray(prev.sourceQids) && prev.sourceQids.length
      ? prev.sourceQids
      : (prev.rawQid ? [prev.rawQid] : []);
    prev.sourceQids = Array.from(new Set(prevSrc.concat([it.rawQid || it.qid]))).filter(Boolean);
    prev.qidModes = Array.from(new Set([...(prev.qidModes || []), it.qidMode].filter(Boolean)));
    const pages = Array.from(new Set([...(prev.pages || []), ...(it.pages || [])])).sort((a, b) => a - b);
    prev.pages = pages;
  }
  return order.map((qid) => map.get(qid));
}

/**
 * 按「归一化题号」在 items 中查找对应项。
 *
 * 背景：识别阶段 normalizeItems 已把 items[].qid 归一为配置写法（常为全角括号，如 16（1）），
 * 但判分 / 扣分阶段模型按自己习惯回题号（常为半角，如 16(1)），两者裸字符串相等会匹配失败，
 * 导致 AI 分数注入不进去 → 该题落「AI 判分未完成，需人工复核」。这里统一按 normalizeQid 匹配，
 * 复用 qid.js 的族归一逻辑，兼容全角/半角/圈码等写法漂移。
 *
 * @param {Array} items normalizeItems 产出的题目数组
 * @param {String} qid 模型返回的题号原文
 * @returns {Object|null} 命中的 item，未命中返回 null
 */
function gradeMatches(list, items, targets, field, log) {
  const valid = new Set(targets.map(t => String(t.id).trim()));
  const selected = new Map();
  for (const r of list) {
    if (!r || r[field] == null) continue;
    const raw = String(r.qid ?? r.id ?? r.question ?? '').trim();
    const key = normalizeQid(raw);
    const exact = items.filter(i => i.qid === raw);
    const normalized = items.filter(i => normalizeQid(i.qid) === key);
    const family = items.filter(i => parseQid(i.qid).base === parseQid(raw).base);
    const pool = exact.length ? exact : normalized.length ? normalized : family;
    const rank = exact.length ? 3 : normalized.length ? 2 : 1;
    if (!key || pool.length !== 1 || !valid.has(pool[0].qid)
      || (rank === 1 && parseQid(raw).sub && parseQid(pool[0].qid).sub)) {
      for (const it of pool) if (valid.has(it.qid)) it.scoreConflict = true;
      log('题号无法唯一对应本组，未写入：' + raw.slice(0,40));
      continue;
    }
    const it = pool[0], old = selected.get(it);
    if (old) {
      it.scoreConflict = true;
      if (old.rank >= rank) continue;
    }
    selected.set(it, {it,r,rank});
  }
  return [...selected.values()];
}

function findItemByQid(items, qid) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return null;
  // P0 修复：与识别阶段 normalizeItems / mergeRegionResults 用同一套「归一 + 族匹配」，
  // 否则模型把全角写半角、把 16 写成 16（1）、把 16（2）写成 16（3）都会精确匹配失败，
  // 分数静默丢失（界面显示「AI 判分未完成」）。先精确、再按主号族兜底。
  const index = buildQidIndex(list.map((i) => String((i && i.qid) ?? '')));
  const hit = matchQid(qid, index);
  if (!hit) return null;
  // 族匹配兜底命中规范题号后，回 items 取对应项；优先精确 qid，再归一键。
  const direct = list.find((i) => String((i && i.qid) ?? '').trim() === hit.qid);
  if (direct) return direct;
  return list.find((i) => normalizeQid((i && i.qid) ?? '') === normalizeQid(hit.qid)) || null;
}

/**
 * 注入告警：模型返回的题号在识别结果里找不到对应项时，明确记日志，
 * 杜绝「分数静默丢弃、界面只显示『AI 判分未完成』」的观测盲区。
 * @param {Array} list 模型返回的结果数组（含 qid 字段）
 * @param {Array} items 识别归一后的题目数组
 * @param {String} label 环节名称（用于日志文案）
 * @param {Function} pushLog 日志函数
 * @returns {Array<String>} 未匹配到的题号原文列表
 */
function logUnmatchedQids(list, items, label, pushLog) {
  const missed = [];
  for (const r of Array.isArray(list) ? list : []) {
    if (!r) continue;
    // 抢救解析捞回的条目可能用 id / question 作题号字段
    const raw = String((r.qid !== undefined ? r.qid : (r.id !== undefined ? r.id : r.question)) ?? '').trim();
    if (!raw) continue;
    if (!findItemByQid(items, raw)) missed.push(raw);
  }
  if (missed.length) {
    pushLog(`提示：${label}返回了无法匹配到识别结果的题号（分数未采纳，请核对题号写法）：${missed.join('、')}`);
  }
  return missed;
}

/**
 * 把模型返回的 items 规整为统一结构。
 * 题号先做「归一化 + 族匹配」，模型写法与配置不一致时归并到同一题，不直接丢弃。
 */
function normalizeItems(rawItems, questions) {
  const index = buildQidIndex(questions.map((q) => q.id));
  const items = [];
  const unknownQids = [];
  const unassigned = [];
  for (const it of Array.isArray(rawItems) ? rawItems : []) {
    if (!it) continue;
    const rawQid = String(it.qid ?? it.id ?? it.question ?? '').trim();
    // 兼容模型用 text / content 等字段名回填答案
    const rawAnswer = it.answer !== undefined && it.answer !== null ? it.answer
      : (it.text !== undefined && it.text !== null ? it.text
        : (it.content !== undefined && it.content !== null ? it.content : ''));
    const answer = rawAnswer === undefined || rawAnswer === null ? '' : String(rawAnswer);
    if (!rawQid) {
      // 模型没给题号：保留原文交给界面提示教师核对，绝不静默丢弃
      if (answer.trim()) {
        unassigned.push({
          qid: '（无题号）',
          answer: answer.slice(0, 500),
          note: it.note ? String(it.note).slice(0, 200) : '模型未给出题号，请人工核对',
          confidence: clampConfidence(it.confidence)
        });
      }
      continue;
    }
    const hit = matchQid(rawQid, index);
    if (!hit) {
      // 匹配不上：保留原文，交给界面提示教师人工核对，绝不静默丢弃
      unassigned.push({
        qid: rawQid,
        answer: answer.slice(0, 500),
        note: it.note ? String(it.note).slice(0, 200) : '',
        confidence: clampConfidence(it.confidence)
      });
      continue;
    }
    const pages = Array.isArray(it.pages)
      ? it.pages.map((p) => Number(p)).filter((p) => Number.isFinite(p) && p > 0)
      : [];
    items.push({
      qid: hit.qid,
      rawQid,
      qidMode: hit.mode,
      qidNote: QID_MODE_TEXT[hit.mode] || '',
      answer,
      confidence: clampConfidence(it.confidence),
      note: it.note ? String(it.note).slice(0, 300) : '',
      uncertain: !!it.uncertain,
      pages: pages.length ? Array.from(new Set(pages)).sort((a, b) => a - b) : [1],
      // 保留区域合并留下的痕迹
      merged: !!it.merged,
      fragments: it.fragments || 1,
      sourceQids: Array.isArray(it.sourceQids) && it.sourceQids.length ? it.sourceQids.slice() : [rawQid],
      qidModes: [hit.mode],
      headFrom: it.headFrom || '',
      failed: !!it.failed,
      missing: !!it.missing, failed: !!it.failed,
      regionCount: it.regionCount || 0,
      // 单次调用模式下模型会把分数一起返回：这里保留原文，交给 grader 统一解析。
      // 早一步 Number() 会让「3.5分」变成 NaN，最后被静默记 0 分（v1.7.7 审计 A2）。
      aiScore: it.score === undefined || it.score === null ? null
        : (typeof it.score === 'number' ? it.score : String(it.score).slice(0, 40)),
      aiReason: it.reason ? String(it.reason).slice(0, 300) : '',
      aiBreakdown: normalizeBreakdown(it.breakdown),
      aiDeduction: null,
      aiDeductionReason: ''
    });
  }
  // 同一题号出现多次 → 合并为一道题（跨页 / 跨栏场景）
  const merged = mergeDuplicateItems(items);
  // 补齐模型漏掉的题目
  for (const q of questions) {
    const qid = String(q.id).trim();
    if (!merged.some((i) => i.qid === qid)) {
      merged.push({ missing: true, qid, rawQid: qid, qidMode: 'exact', qidNote: '', answer: '', confidence: 0, note: '模型未返回该题结果', uncertain: true, pages: [1], merged: false, fragments: 1, sourceQids: [qid], qidModes: [], aiScore: null, aiReason: '', aiBreakdown: null, aiDeduction: null, aiDeductionReason: '' });
    }
  }
  return { items: merged, unknownQids, unassigned };
}

/** 规整 AI 返回的判分明细。 */
// 仅在没有取得完整结果列表时尝试修复正文里的裸引号。
function parseGradingJson(text) {
  const first = extractJson(text);
  if (Array.isArray(first?.results)) return first;
  // 极窄无损白名单：低量化模型偶发将 "uncertain":false 漏打右引号为 "uncertain:false，
  // 若仅补齐此布尔字段名引号即可标准解析，则直接采用而不误标整卷「需复核」。
  const boolKeyFixed = String(text || '').replace(/"uncertain\s*:\s*(true|false)\b/g, '"uncertain":$1');
  if (boolKeyFixed !== text) {
    const clean = extractJson(boolKeyFixed);
    if (Array.isArray(clean?.results)) return clean;
  }
  const repaired = extractJson(text,{repairBareQuotes:true,preferredKeys:['results']});
  if (!Array.isArray(repaired?.results)) return first;
  return {...repaired,results:repaired.results.map(row=>row && typeof row==='object'
    ? {...row,uncertain:true,repaired:true} : row)};
}

function normalizeBreakdown(raw) {
  if (!Array.isArray(raw)) return null;
  const out = raw
    .filter((b) => b && (b.name || b.note))
    .map((b) => ({
      name: String(b.name || '').trim(),
      score: earnedScore(b.score),
      evidence: typeof b.evidence === 'string' ? b.evidence.trim() : '',
      max: Number.isFinite(Number(b.max)) ? Number(b.max) : 0,
      note: String(b.note || '').trim()
    }));
  return out.length ? out : null;
}

/**
 * 识别专用通道：若配置了 channel.recognition（baseUrl / apiKey / model 任一非空），
 * 返回一个仅覆盖这几项的浅拷贝通道，供「文字识别 / 抄录」请求使用；判分、扣分、助手仍用主通道。
 * 三项都留空则原样返回主通道（行为不变）。
 */
function recognitionChannel(channel) {
  const rc = channel && channel.recognition;
  if (!rc || (!String(rc.baseUrl || '').trim() && !String(rc.model || '').trim() && !String(rc.apiKey || '').trim())) {
    return channel;
  }
  const merged = Object.assign({}, channel);
  if (channel.policy?.recognition) merged.policy = channel.policy.recognition;
  if (String(rc.baseUrl || '').trim()) {
    merged.baseUrl = rc.baseUrl.trim();
    merged.endpoint = '';
    let sameHost = false;
    try { sameHost = new URL(channel.endpoint || channel.baseUrl).origin === new URL(merged.baseUrl).origin; } catch (_) {}
    if (!sameHost) { merged.apiKey = ''; merged.extraHeaders = ''; merged.extraBody = ''; }
  }
  if (String(rc.model || '').trim()) merged.model = rc.model.trim();
  if (String(rc.apiKey || '').trim()) merged.apiKey = rc.apiKey.trim();
  return merged;
}

/* ============================================================
 * 按题号指定判分接入（1.3.1）
 *
 * 规则来自全局设置里的进阶项：{ qid, name, channel }，channel 只带「连到哪儿、
 * 用什么模型、请求参数」这几类字段。判分模式、并发数、识别引擎一律跟主通道走：
 * 前两者决定整批的调用结构，按题生效会让同一份卷子的前后两半口径不同且无法解释。
 * ============================================================ */

/** 允许按题覆盖的通道字段（白名单，其余全部继承主通道）。 */
const QUESTION_CHANNEL_FIELDS = [
  'policy', 'channel', 'baseUrl', 'apiKey', 'model', 'endpoint', 'authType',
  'extraHeaders', 'extraBody', 'temperature', 'maxTokens', 'timeoutMs', 'maxRetries', 'thinking'
];
const QUESTION_RULE_LIMIT = 20;
/** 一份卷子最多拆成「主通道 + 4 个指定接入」共 5 次判分请求；超出部分的规则直接丢弃。 */
const QUESTION_ACCESS_GROUP_LIMIT = 4;
/** 确定性失败（配置/鉴权/额度类）：同一批里后续答卷不再重复请求该接入，直接走主通道。
 *  CONTENT_FILTERED / CONTEXT_TOO_LONG 不在其列——那是单份卷的问题，不该让整个接入被拉黑。 */
const RULE_FATAL_CODES = new Set(['CONFIG_MISSING', 'CONFIG_INVALID', 'AUTH_FAILED', 'QUOTA_EXCEEDED', 'BAD_REQUEST', 'NOT_FOUND']);

function str(v, max) { return String(v === undefined || v === null ? '' : v).slice(0, max) }
function num(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, n));
}

/**
 * 清洗按题规则：只认白名单题号与通道字段，越界字段丢弃、取值夹到合法区间、题号去重、上限 20 条。
 * 幂等：已清洗过的规则再过一遍结果不变。
 */
function parseQuestionChannelRules(raw) {
  const arr = Array.isArray(raw) ? raw : [];
  const out = [];
  const seen = new Set();
  const sigs = [];
  for (const item of arr) {
    if (out.length >= QUESTION_RULE_LIMIT) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const qid = str(item.qid, 24).trim();
    const parsed = parseQid(qid);
    if (!parsed.base || seen.has(parsed.key)) continue;
    const src = item.channel && typeof item.channel === 'object' && !Array.isArray(item.channel) ? item.channel : null;
    if (!src) continue;
    const over = {};
    for (const k of QUESTION_CHANNEL_FIELDS) if (src[k] !== undefined) over[k] = src[k];
    if (over.channel !== undefined) over.channel = over.channel === 'demo' ? 'demo' : 'custom';
    if (over.baseUrl !== undefined) over.baseUrl = str(over.baseUrl, 500).trim();
    if (over.endpoint !== undefined) over.endpoint = str(over.endpoint, 500).trim();
    if (over.model !== undefined) over.model = str(over.model, 200).trim();
    if (over.apiKey !== undefined) over.apiKey = str(over.apiKey, 500);
    if (over.authType !== undefined) {
      over.authType = over.authType === 'none' ? 'none' : (over.authType === 'x-api-key' ? 'x-api-key' : 'bearer');
    }
    if (over.extraHeaders !== undefined) over.extraHeaders = str(over.extraHeaders, 2000);
    if (over.extraBody !== undefined) over.extraBody = str(over.extraBody, 2000);
    if (over.temperature !== undefined) over.temperature = num(over.temperature, 0, 0, 2);
    if (over.maxTokens !== undefined) over.maxTokens = num(over.maxTokens, 2048, 1, 200000);
    if (over.timeoutMs !== undefined) over.timeoutMs = num(over.timeoutMs, 120000, 1000, 600000);
    if (over.maxRetries !== undefined) over.maxRetries = num(over.maxRetries, 2, 0, 5);
    if (src.contextLimit !== undefined) over.contextLimit = Number(src.contextLimit) || 0;
    if (src.reasoningBudgetTokens !== undefined) over.reasoningBudgetTokens = Number(src.reasoningBudgetTokens) || 0;
    if (src.__neuromark && typeof src.__neuromark === 'object') over.__neuromark = src.__neuromark;
    const name = str(item.name, 40).trim() || parsed.key;
    // 组数上限：多条规则指向同一接入时只算一组，仍受 4 组约束
    const sig = JSON.stringify(over);
    if (src.__neuromarkSnapshots && typeof src.__neuromarkSnapshots === 'object') {
      over.__neuromarkSnapshots = src.__neuromarkSnapshots;
    }
    if (!sigs.includes(sig) && sigs.length >= QUESTION_ACCESS_GROUP_LIMIT) continue;
    if (!sigs.includes(sig)) sigs.push(sig);
    out.push({ qid: parsed.raw || qid, parsed, name, channel: over, sig });
    seen.add(parsed.key);
  }
  return out;
}

/**
 * 建规则索引。匹配口径（与设置里的说明一致）：
 *   写「16」   → 命中题号 16 本身，以及 16(1) / 16（2） / 16③ 等同族小问；
 *   写「16（2）」→ 只命中 16(2) 这一小问，不牵连 16(3)，也不覆盖整题。
 * 因此带小问的规则不进 parents，主号族匹配只认无小问的规则。
 */
function buildQuestionChannelIndex(rules) {
  const exact = new Map();
  const parents = new Map();
  for (const rule of parseQuestionChannelRules(rules)) {
    if (!exact.has(rule.parsed.key)) exact.set(rule.parsed.key, rule);
    if (!rule.parsed.sub && !parents.has(rule.parsed.base)) parents.set(rule.parsed.base, rule);
  }
  return { exact, parents };
}

function matchQuestionChannel(index, qid) {
  if (!index) return null;
  const p = parseQid(qid);
  if (!p.base) return null;
  const hit = index.exact.get(p.key);
  if (hit) return hit;
  return p.sub ? (index.parents.get(p.base) || null) : null;
}

/** 主通道 + 规则 → 该题实际使用的通道对象（未命中规则即原样返回主通道）。 */
function questionChannel(mainChannel, rule) {
  if (!rule) return mainChannel;
  return Object.assign({}, mainChannel, rule.channel, {
    passMode: mainChannel.passMode,
    concurrency: mainChannel.concurrency,
    recognitionEngine: mainChannel.recognitionEngine,
    recogCompat: mainChannel.recogCompat,
    recognition: null
  });
}

/**
 * 把待判分的题目按「所用接入」分组：同一接入的题目合并成一次请求。
 * 返回的组按 主通道 → 各指定接入 的顺序排列；未命中任何规则时只有一组（与 1.3.0 行为一致）。
 */
function groupByQuestionChannel(mainChannel, index, targets, deadRules) {
  const main = { rule: null, rules: [], chan: mainChannel, items: [] };
  const groups = [main];
  const bySig = new Map();
  for (const t of targets || []) {
    const rule = index ? matchQuestionChannel(index, t.question && t.question.id) : null;
    if (!rule || (deadRules && deadRules.has(rule.parsed.key))) { main.items.push(t); continue; }
    let g = bySig.get(rule.sig);
    if (!g) {
      g = { rule, rules: [rule], chan: questionChannel(mainChannel, rule), items: [] };
      bySig.set(rule.sig, g);
      groups.push(g);
    } else if (!g.rules.some((x) => x.parsed.key === rule.parsed.key)) {
      g.rules.push(rule);
    }
    g.items.push(t);
  }
  return groups.filter((g) => g.items.length);
}

/** 组标签：主通道组返回空串，指定接入组返回「第 16、18 题」；无组时返回「指定接入」。 */
function groupQids(group) {
  return group && group.rules && group.rules.length
    ? '第 ' + group.rules.map((r) => r.qid).join('、') + ' 题'
    : '指定接入';
}

/** 组标签：主通道组返回空串，指定接入组返回「第 16、18 题 →「存档名 · 模型」」。 */
function questionGroupLabel(group) {
  if (!group.rule) return '';
  return groupQids(group) + ' →「' + group.rule.name + ' · ' + (group.chan.model || '未填模型名') + '」';
}

/**
 * 逐组发一次判分请求：指定接入失败时降级主通道重试一次；
 * 属确定性配置/鉴权错误则把该组全部规则记入 deadRules，本批后续答卷不再重复踩。
 * 返回 { res, err }，err 为空表示拿到结果。
 */
async function askGradingGroup({ mainChannel, group, messages, pushLog, label, signal, deadRules, meta }) {
  const chan = group.chan;
  const call = (c, lbl) => callChat(c, messages(c), {
    timeoutMs: c.timeoutMs, maxRetries: c.maxRetries,
    logger: (m) => pushLog(m), label: lbl, signal, meta
  });
  try {
    return { res: await call(chan, label) };
  } catch (err) {
    if (!group.rule) return { err };
    if (signal && signal.aborted) return { err };
    pushLog('提示：' + groupQids(group) + '指定的接入「' + group.rule.name + '」判分失败（'
      + (err && err.code ? err.code : 'ERROR') + '），已改用主通道重判这些题');
    if (err && RULE_FATAL_CODES.has(err.code) && deadRules) {
      for (const r of group.rules) deadRules.add(r.parsed.key);
    }
    try {
      return { res: await call(mainChannel, label) };
    } catch (err2) { return { err: err2 } }
  }
}

/**
 * 按「答题区域」识别：把圈好的区域分批发给模型，然后按标注顺序确定性归位。
 *
 * 归位是**零推理**的：区域 i 在标注时就绑定了题号，模型返回的 region 序号
 * 直接决定它属于哪道题。同一题的多块区域按 part 顺序拼接。
 *
 * @returns {{ results:Array, errors:Array, raw:string, identity:Object|null, unassigned:Array }}
 */
function regionOutputIndex(origin, fallback) {
  const n = Number(origin && origin.regionIndex);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

async function ocrRegions({ joint, regions, channel, questions, globalNotes = '', logger = () => {}, concurrency = 2, batchSize = 8, identityDataUrl = '', signal = null, subject = '', stage = '', ignoreRedInk = false, memoryPrefix = '', usageMeta = {}, batchOffset = 0, materials = null }) {
  const list = (regions || []).filter((r) => r && r.dataUrl);
  const results = [];
  const errors = [];
  const unassigned = [];
  const rawParts = [];
  let identity = null;

  if (!list.length) return { results, errors, raw: '', identity: null, unassigned };

  // 分批：一次请求最多带 batchSize 张区域图，避免单次请求图片过多
  const batches = [];
  for (let i = 0; i < list.length; i += batchSize) {
    batches.push(list.slice(i, i + batchSize));
  }

  let cursor = 0;
  const limit = Math.max(1, Math.min(Number(concurrency) || 2, 8));
  const workers = [];
  for (let w = 0; w < limit; w++) {
    workers.push((async () => {
      while (cursor < batches.length) {
        const bi = cursor++;
        const batch = batches[bi];
        // 每批内的区域重新编号 1..N，输出时用 region 字段回传
        const numbered = batch.map((r, i) => ({
          index: i + 1,
          qid: r.qid,
          part: r.part,
          partCount: r.partCount,
          page: r.page,
          dataUrl: r.dataUrl
        }));
        try {
          const messages = buildRegionOcrMessages({
            questions,
            regions: numbered,
            globalNotes,
            subject,
            stage,
            ignoreRedInk,
            identityDataUrl: bi === 0 ? identityDataUrl : '',
            materials: joint ? null : materials
          });
          if (joint) {
            // 单次调用模式：识别与判分共用一次模型请求，长期阅卷记忆前缀同样放在 system 最前。
            messages[0].content = [String(memoryPrefix || '').trim(), '先按区域忠实抄录，随后按题评分。只返回一个 JSON 对象，禁止自行改变区域对应题号。'].filter(Boolean).join('\n\n');
            messages[1].content.push({type:'text',text:joint.text});
          }
          const res = await callChat(channel, messages, {
            timeoutMs: channel.timeoutMs,
            maxRetries: channel.maxRetries,
            logger: (m) => logger(m),
            label: '区域识别第' + (batchOffset + bi + 1) + '批',
            signal,
            // 单次调用合并模式：本次请求同时完成“识别 + 判分”，必须走判分模型（grader）。
            // 不能按 label 前缀交给 vision，否则用户选了 qwen4 判分模型却实际发给 OCR 模型。
            role: joint ? 'grader' : undefined,
            // 该批区域覆盖的题号/题号区间；同一批内可能含多道题（如 37（1）…39）。
            meta: buildUsageMeta(null, Object.assign({}, usageMeta, { qids: batch.map((r) => r && r.qid) }))
          });
          const parsed = extractJson(res.content);
          if (joint && Array.isArray(parsed?.grades)) joint.grades = parsed.grades;
          const batchRaw = String(res.content === undefined || res.content === null ? '' : res.content).slice(0, 6000);
          if (bi === 0 && parsed && parsed.sheet) identity = identityFromSheetMeta(parsed.sheet);
          const arr = parsed && Array.isArray(parsed.results) ? parsed.results : salvageResultItems(
            res.content.replace(/"region"\s*:/g,'"qid":"region","region":')).filter(r=>r.region!=null);
          if (!Array.isArray(parsed?.results) && arr.length) logger('识别返回 JSON 结构不完整，已启用逐项抢救');
          const parseFailed = !parsed || typeof parsed !== 'object';
          if (parseFailed) {
            const diag = describeJsonFailure(res.content);
            logger('[区域识别第' + (batchOffset + bi + 1) + '批] 返回内容无法解析为 JSON：花括号 ' +
              diag.openBraces + '/' + diag.closeBraces + (diag.looksTruncated ? '（疑似截断）' : ''));
            errors.push({
              batch: batchOffset + bi + 1,
              message: '返回内容无法解析为 JSON' + (
                diag.looksTruncated ? '（疑似输出被截断，请调大最大 Token）' :
                diag.noJsonObject ? '（模型未返回 JSON 对象，而是纯文本/说明文字）' : ''
              ),
              details: diag,
              regions: numbered.map((x) => x.index)
            });
          }
          const seenIdx = new Set();
          arr.forEach((r) => {
            if (!r || typeof r !== 'object') return;
            const rawRegion = r.region;
            const regionNo = parseRegionNo(rawRegion, numbered.length);
            const answer = r.answer !== undefined && r.answer !== null ? String(r.answer)
              : (r.text !== undefined && r.text !== null ? String(r.text) : '');
            if (!regionNo) {
              // 非法序号绝不能回退到第 1 块区域：那会把 A 题作答塞进 B 题。
              // 保留原文到 unassigned / errors，交人工核对。
              const shown = rawRegion === undefined || rawRegion === null || String(rawRegion).trim() === ''
                ? '（未提供）' : String(rawRegion).slice(0, 40);
              errors.push({
                batch: batchOffset + bi + 1,
                message: '模型返回了无法识别的区域序号 ' + shown + '，该条作答未自动归位，请人工核对',
                region: shown,
                answer: answer.slice(0, 200)
              });
              unassigned.push({
                qid: '（第' + (bi + 1) + '批 区域 ' + shown + '）',
                answer: answer.slice(0, 500),
                note: '模型返回的 region 序号不在本批 1..' + numbered.length + ' 范围内，未自动归位',
                confidence: clampConfidence(r.confidence)
              });
              return;
            }
            const src = numbered.find((x) => x.index === regionNo);
            if (!src) return;
            seenIdx.add(src.index);
            // 回写区域序号：归位时按"标注"而不是模型返回值来定题号；
            // 第十四轮支持按大题分组时保留原始全卷区域序号（origin.regionIndex）。
            const origin = batch[src.index - 1];
            const globalIndex = regionOutputIndex(origin, bi * batchSize + src.index);
            if (origin && typeof origin === 'object') origin.regionIndex = globalIndex;
            results.push({
              regionIndex: globalIndex,
              qid: src.qid,
              part: src.part,
              partCount: src.partCount,
              page: src.page,
              answer,
              confidence: clampConfidence(r.confidence),
              note: r.note ? String(r.note).slice(0, 300) : '',
              // 2.7.x 第二档：模型交出的旁批编辑事件必须随结果透传，缝合在归位前统一做
              edits: Array.isArray(r.edits) ? r.edits.slice(0, 8) : [],
              raw: batchRaw
            });
          });
          // 模型没回的块 → 明确标记为空，绝不静默丢弃
          numbered.forEach((x) => {
            if (seenIdx.has(x.index)) return;
            const origin = batch[x.index - 1];
            const globalIndex = regionOutputIndex(origin, bi * batchSize + x.index);
            if (origin && typeof origin === 'object') origin.regionIndex = globalIndex;
            results.push({
              regionIndex: globalIndex,
              qid: x.qid,
              part: x.part,
              partCount: x.partCount,
              page: x.page,
              answer: '',
              confidence: 0,
              note: parseFailed ? '该批返回内容无法解析为 JSON' : '模型未返回该区域的内容',
              failed: true,
              raw: batchRaw
            });
          });
          rawParts.push('--- 第' + (batchOffset + bi + 1) + '批区域 ---\n' + String(res.content).slice(0, 5000));
        } catch (err) {
          let msg = err && err.message ? err.message : String(err);
          if (err && err.code === 'CONTEXT_TOO_LONG') {
            const model = String(channel && channel.model || '当前模型');
            msg += joint
              ? `（本次单次调用合并请求由判分模型 ${model} 处理；可改用两遍判分并在「识别模型」选用大上下文模型，或减少一次发送的区域）`
              : `（当前识别模型 ${model}；可在「识别模型」切换为大上下文模型，或减少一次发送的区域）`;
          }
          errors.push({
            batch: batchOffset + bi + 1,
            code: err.code, message: msg,
            regions: numbered.map((x) => x.index)
          });
          // ★ 批次失败也要为每块区域生成显式结果。
          // 否则 mergeRegionResults 会以为"这些题根本没圈"，误报「未圈定答题区域」。
          // 带 failed 标记，界面可明确显示"识别失败"，而不是错误的"未圈定"。
          numbered.forEach((x) => {
            const origin = batch[x.index - 1];
            const globalIndex = regionOutputIndex(origin, bi * batchSize + x.index);
            if (origin && typeof origin === 'object') origin.regionIndex = globalIndex;
            results.push({
              regionIndex: globalIndex,
              qid: x.qid,
              part: x.part,
              partCount: x.partCount,
              page: x.page,
              answer: '',
              confidence: 0,
              note: '该批区域识别失败（' + msg.slice(0, 120) + '）',
              failed: true,
              raw: ''
            });
          });
          rawParts.push('--- 第' + (batchOffset + bi + 1) + '批区域 ---\n(识别失败：' + msg.slice(0, 200) + ')');
        }
      }
    })());
  }
  await Promise.all(workers);

  results.sort((a, b) => a.regionIndex - b.regionIndex);
  return { results, errors, raw: rawParts.join('\n\n'), identity, unassigned };
}

/**
 * 本地 OCR 引擎识别「答题区域」（PaddleOCR-VL-1.8 GGUF + llama.cpp 原生本地通道）。
 *
 * 与 ocrRegions（云端视觉模型）产出**完全相同的 results 形状**，
 * 下游 mergeRegionResults / gradeSheet 零改动。归属依据仍是人工标注的
 * regionIndex → qid，本地引擎只负责"把这块图里的字抄出来"，职责与
 * 云端识别一致（题号与像素位置的对应关系由老师圈定，引擎零推理）。
 *
 * 识别文本整理规则：
 *   - 逐框按「行聚类 + 行内从左到右」排序（box 左上角坐标），还原自然阅读顺序；
 *   - 行间用换行连接；置信度取全部框 score 的均值（空白区域记 0）；
 *   - 单框识别失败（如图片损坏）标记 failed，按现有语义以 0 分计并附提示。
 *
 * @param {Object} params { regions, logger, signal }
 * @returns {Promise<{results, errors, raw, identity, unassigned}>}
 */
async function ocrRegionsLocal({ regions, logger = () => {}, signal = null }) {
  const list = (regions || []).filter((r) => r && r.dataUrl);
  const results = [];
  const errors = [];
  const rawParts = [];

  if (!list.length) return { results, errors, raw: '', identity: null, unassigned: [] };

  for (let i = 0; i < list.length; i++) {
    if (signal && signal.aborted) throw new Error('用户停止阅卷');
    const r = list[i];
    const regionIndex = i + 1;
    r.regionIndex = regionIndex;
    const t0 = Date.now();
    const out = await ocrDataUrl(r.dataUrl);
    const elapsed = Date.now() - t0;

    if (!out.ok) {
      // 识别失败（图片损坏 / 引擎异常）：显式生成失败结果，绝不静默丢弃
      errors.push({
        batch: 'local',
        message: '区域 ' + regionIndex + '（第 ' + r.qid + ' 题）本地识别失败：' + String(out.message || ('code=' + out.code)).slice(0, 120),
        regions: [regionIndex]
      });
      results.push({
        regionIndex,
        qid: r.qid,
        part: Number(r.part) || 1,
        partCount: Number(r.partCount) || 1,
        page: Number(r.page) || 0,
        answer: '',
        confidence: 0,
        note: '本地识别失败（' + String(out.message || ('code=' + out.code)).slice(0, 80) + '）',
        failed: true,
        raw: ''
      });
      logger(`本地识别 区域${regionIndex}（第${r.qid}题）失败：${String(out.message || '').slice(0, 60)}`);
      continue;
    }

    // 阅读顺序还原：按行聚类（y 中心相近视为同一行），行内按 x 排序
    const items = out.items.map((it) => {
      const box = Array.isArray(it.box) && it.box.length >= 4 ? it.box : null;
      let cx = 0; let cy = 0;
      if (box) {
        const xs = box.map((p) => Number(p && p[0]) || 0);
        const ys = box.map((p) => Number(p && p[1]) || 0);
        cx = (Math.min(...xs) + Math.max(...xs)) / 2;
        cy = (Math.min(...ys) + Math.max(...ys)) / 2;
      }
      return { text: it.text, score: it.score, cx, cy };
    });
    const lineH = 18; // 行聚类容差（像素）：区域裁剪图字号通常 ≥20px
    items.sort((a, b) => a.cy - b.cy || a.cx - b.cx);
    const lines = [];
    items.forEach((it) => {
      const last = lines[lines.length - 1];
      if (last && Math.abs(it.cy - last.cy) <= lineH) {
        last.texts.push(it);
        last.cy = (last.cy * (last.texts.length - 1) + it.cy) / last.texts.length;
      } else {
        lines.push({ cy: it.cy, texts: [it] });
      }
    });
    const answer = lines
      .map((ln) => ln.texts.sort((a, b) => a.cx - b.cx).map((t) => t.text).join(''))
      .filter((s) => s.trim())
      .join('\n');
    const scores = items.map((it) => it.score);
    const confidence = scores.length
      ? Number((scores.reduce((s, v) => s + v, 0) / scores.length).toFixed(3))
      : 0;

    results.push({
      regionIndex,
      qid: r.qid,
      part: Number(r.part) || 1,
      partCount: Number(r.partCount) || 1,
      page: Number(r.page) || 0,
      answer,
      confidence: answer.trim() ? confidence : 0,
      note: '',
      failed: false,
      engine: 'local',
      raw: '（本地识别）' + answer
    });
    rawParts.push('--- 区域 ' + regionIndex + '（本地识别，' + elapsed + 'ms）---\n' + (answer || '(空白)'));
    logger(`本地识别 区域${regionIndex}（第${r.qid}题）完成：${items.length} 个文本块，置信度 ${confidence.toFixed(2)}，${elapsed}ms`);
  }

  results.sort((a, b) => a.regionIndex - b.regionIndex);
  return { results, errors, raw: rawParts.join('\n\n'), identity: null, unassigned: [] };
}

/**
 * 本地 OCR 尝试从身份信息区图片提取年级/班级/姓名（尽力而为）。
 * 只认「字段名：值」的印刷/手写格式，提取不到一律留空——宁缺毋滥，
 * 身份信息错了比缺了更糟。失败不影响阅卷主流程。
 */
async function identityFromLocalOcr(identityDataUrl) {
  if (!identityDataUrl) return null;
  try {
    const out = await ocrDataUrl(identityDataUrl);
    if (!out.ok || !out.items.length) return null;
    return identityFromText(out.items.map((it) => it.text).join(' '));
  } catch (_) {
    return null;
  }
}

/** 从一段抄录文本里正则提取年级/班级/姓名/考号；提取不到一律留空。 */
function identityFromText(text) {
  const t = String(text || '');
  const pick = (re) => { const m = re.exec(t); return m ? String(m[1] || '').trim().slice(0, 30) : ''; };
  const identity = {
    studentId: pick(/考号[:：]?\s*([A-Za-z0-9]+)/),
    studentName: pick(/姓名[:：]?\s*([\u4e00-\u9fa5·]{2,6})/),
    grade: pick(/年级[:：]?\s*([\u4e00-\u9fa5A-Za-z0-9]{1,10})/),
    className: pick(/班级[:：]?\s*([\u4e00-\u9fa5A-Za-z0-9()（）]{1,12})/)
  };
  if (!identity.studentId && !identity.studentName && !identity.grade && !identity.className) return null;
  return identity;
}

/* ------------------------- 用量/监控上下文（paper / 学生 / 题目） ------------------------- */

/**
 * 模型调用的 paper / 学生 / 题目上下文（round 7）。
 *
 * 由 pipeline 在每次 callChat 时生成并通过 `opts.meta` 交给桥接层：
 *   - 主进程 `llmTransport` 把它映射为用量记录与模型监控里的
 *     `paperId / paperLabel / questionId / questionLabel`；
 *   - 全局调用（细则讨论、长期记忆管理、参考答案）由主进程直接传，不经过这里。
 *
 * 约定：`paperLabel = paper.paperCode || paper.name || paperId`；
 * `studentName` 来自名册/抄录结果（`sheet.studentName`、`sheet.reuseSheet.student_name`
 * 或 OCR 身份），由 transport 在 label 未包含姓名时追加；
 * `questionId` 是去重题号用「、」连接；`questionLabel` 形如 `第37（1）题`。
 * 所有字段只在非空时写入，避免给老调用增加空 meta。
 */
function usageText(value, max) {
  const raw = String(value === undefined || value === null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return '';
  const limit = Number(max) > 0 ? Math.floor(Number(max)) : 240;
  return raw.slice(0, limit);
}

function usageQids(list) {
  const out = [];
  const items = Array.isArray(list) ? list : [list];
  items.forEach((raw) => {
    const qid = usageText(raw, 40);
    if (qid && out.indexOf(qid) < 0) out.push(qid);
  });
  return out;
}

/** 题号 → `37（1）、37（2）`（无题号返回 ''）。 */
function usageQuestionId(qids) {
  return usageQids(qids).join('、');
}

/** 题号 → `第37（1）题` / `第37（1）、37（2）题`（无题号返回 ''）。 */
function usageQuestionLabel(qids) {
  const joined = usageQuestionId(qids);
  return joined ? '第' + joined + '题' : '';
}

/**
 * @param {Object} sheet 当前答卷（`id`=paperId，`name`=paperCode，可带 `studentName` / `reuseSheet`）
 * @param {Object} extra 额外上下文：`paperId/paperLabel/studentName/qids/questionId/questionLabel`
 */
function buildUsageMeta(sheet, extra) {
  const s = sheet && typeof sheet === 'object' ? sheet : {};
  const src = extra && typeof extra === 'object' ? extra : {};
  const reuseStudent = s.reuseSheet && typeof s.reuseSheet === 'object'
    ? s.reuseSheet.student_name
    : '';
  const paperId = usageText(src.paperId || s.paperId || s.id, 240);
  // paperLabel = paper.paperCode || paper.name || paperId（真实数据 paperCode 已含学生姓名）。
  const paperLabel = usageText(src.paperLabel || s.paperLabel || s.name || s.paperCode, 240) || paperId;
  const studentName = usageText(src.studentName || s.studentName || reuseStudent, 80);
  const qids = usageQids(src.qids || src.questionId || []);
  const questionId = qids.length ? qids.join('、') : usageText(src.questionId, 160);
  const questionLabel = usageText(src.questionLabel, 240) || usageQuestionLabel(qids);
  const meta = {};
  if (paperId) meta.paperId = paperId;
  if (paperLabel) meta.paperLabel = paperLabel;
  if (studentName) meta.studentName = studentName;
  if (questionId) meta.questionId = questionId;
  if (questionLabel) meta.questionLabel = questionLabel;
  return meta;
}

/** 机读/手写块题号区间 → meta（如 `1-5` / `第1–5题`；单题 `3` / `第3题`）。 */
function buildOmrUsageMeta(paper, start, count, extra) {
  const base = buildUsageMeta(null, {
    paperId: paper && paper.id,
    paperLabel: paper && (paper.paperCode || paper.name),
    studentName: extra && extra.studentName,
  });
  const first = Number(start);
  const total = Number(count);
  if (!Number.isFinite(first) || !Number.isFinite(total) || total <= 0) {
    return base;
  }
  const last = first + Math.round(total) - 1;
  const rangeId = last > first ? first + '-' + last : String(first);
  const rangeLabel = last > first ? '第' + first + '–' + last + '题' : '第' + first + '题';
  return Object.assign({}, base, { questionId: rangeId, questionLabel: rangeLabel });
}

/**
 * 「自建模型兼容模式」：逐区域单图请求，只要求模型输出纯文本抄录。
 *
 * 面向指令跟随能力较弱的自建 / 小参数视觉模型。这类模型单图抄字没问题，
 * 但守不住「一次 8 张图 → 8 个 region 序号」的对应关系（实际表现为只回
 * region 1、2，且 2 重复多次），导致其余区域被当成「模型未返回」按 0 分计。
 * 每块单独一次请求、只发 1 张图、且不要 JSON，序号对应问题从根上消失：
 * 返回内容天然属于这一块区域，因此本函数**不产生 unassigned**。
 *
 * 产出与 ocrRegions / ocrRegionsLocal 完全相同的 results 形状，
 * 下游 mergeRegionResults / gradeSheet 零改动。
 *
 * @param {Object} params { regions, channel, globalNotes, logger, concurrency, identityDataUrl, signal }
 */
async function ocrRegionsPlain({ regions, channel, questions = [], materials = null, globalNotes = '', logger = () => {}, concurrency = 2, identityDataUrl = '', signal = null, subject = '', stage = '', ignoreRedInk = false, usageMeta = {} }) {
  const qById = new Map((questions || []).map((q) => [String(q && q.id || ''), q]));
  const list = (regions || []).filter((r) => r && r.dataUrl);
  const results = new Array(list.length).fill(null);
  const rawParts = new Array(list.length).fill('');
  const errors = [];

  if (!list.length) return { results: [], errors, raw: '', identity: null, unassigned: [] };

  let cursor = 0;
  const limit = Math.max(1, Math.min(Number(concurrency) || 2, 8));
  const workers = [];
  for (let w = 0; w < limit; w++) {
    workers.push((async () => {
      while (cursor < list.length) {
        const i = cursor++;
        const r = list[i];
        const regionIndex = i + 1;
        r.regionIndex = regionIndex;
        const base = {
          regionIndex,
          qid: r.qid,
          part: Number(r.part) || 1,
          partCount: Number(r.partCount) || 1,
          page: Number(r.page) || 0
        };
        const t0 = Date.now();
        try {
          const qForMat = qById.get(String(r.qid || '')) || { id: String(r.qid || '') };
          const regionMaterial = materials ? String(materialForQuestion(qForMat, materials) || '') : '';
          const res = await callChat(channel, buildRegionPlainOcrMessages({
            region: { qid: r.qid, part: base.part, partCount: base.partCount, dataUrl: r.dataUrl },
            globalNotes,
            subject,
            stage,
            ignoreRedInk,
            material: regionMaterial
          }), {
            timeoutMs: channel.timeoutMs,
            maxRetries: channel.maxRetries,
            logger: (m) => logger(m),
            label: '单图抄录 区域' + regionIndex,
            signal,
            meta: buildUsageMeta(null, Object.assign({}, usageMeta, { qids: [r.qid] }))
          });
          const answer = normalizePlainTranscript(res.content);
          const blank = !answer;
          results[i] = Object.assign({}, base, {
            // 纯文本抄录没有模型自评置信度：给中性值，避免整卷误报「把握较低」
            answer,
            confidence: blank ? 0 : 0.9,
            note: blank ? '该区域未见手写内容，按未作答处理' : '',
            failed: false,
            engine: 'plain',
            raw: '（单图抄录）' + (answer || '(空白)')
          });
          rawParts[i] = '--- 区域 ' + regionIndex + '（单图抄录，' + (Date.now() - t0) + 'ms）---\n' + (answer || '(空白)');
          logger(`单图抄录 区域${regionIndex}（第${r.qid}题）完成：${answer.length} 字，${Date.now() - t0}ms`);
        } catch (err) {
          const msg = err && err.message ? err.message : String(err);
          errors.push({code:err.code, batch: 'plain', message: '区域 ' + regionIndex + '（第 ' + r.qid + ' 题）识别失败：' + msg.slice(0, 120), regions: [regionIndex] });
          results[i] = Object.assign({}, base, {
            answer: '', confidence: 0, note: '该区域识别失败（' + msg.slice(0, 120) + '）',
            failed: true, engine: 'plain', raw: ''
          });
          rawParts[i] = '--- 区域 ' + regionIndex + '（单图抄录失败）---\n' + msg.slice(0, 200);
          logger(`单图抄录 区域${regionIndex}（第${r.qid}题）失败：${msg.slice(0, 60)}`);
        }
      }
    })());
  }
  await Promise.all(workers);

  let identity = null;
  if (identityDataUrl) {
    try {
      const res = await callChat(channel, buildIdentityPlainOcrMessages(identityDataUrl, ignoreRedInk), {
        timeoutMs: channel.timeoutMs,
        maxRetries: 0,
        logger: (m) => logger(m),
        label: '单图抄录 身份信息',
        signal,
        // 身份区不属于任何题目：只带答卷/学生上下文（学生姓名此时尚未识别）。
        meta: buildUsageMeta(null, usageMeta)
      });
      identity = identityFromText(normalizePlainTranscript(res.content));
    } catch (_) {
      /* 身份信息取不到不影响判分，留空即可 */
    }
  }

  const filled = results.filter((x) => x && String(x.answer || '').trim()).length;
  return {
    results: results.filter(Boolean),
    errors,
    raw: rawParts.filter(Boolean).join('\n\n') + (filled === 0 ? '\n\n（全部区域都抄到空白：请确认模型支持图片输入，或关掉兼容模式改用常规识别）' : ''),
    identity,
    unassigned: []
  };
}

/**
 * 清理单图抄录返回：去掉代码块标记、外层引号和「学生作答：」这类前缀，
 * 识别 NO_ANSWER 与模型拒答式的空内容。
 */
function normalizePlainTranscript(content) {
  let s = String(content === undefined || content === null ? '' : content);
  s = s.replace(/```[a-zA-Z]*\n?/g, '').replace(/```/g, '').trim();
  // 有的模型会无视"只要纯文本"仍然回 JSON：捞出其中的作答字段，
  // 绝不能把整段 {"results":[...]} 当成学生写的答案送进判分。
  // 必须放在剥引号之前——输出被截断时结尾引号本就不存在。
  if (/^[{[]/.test(s)) {
    const extracted = extractAnswerFields(s);
    if (extracted) s = extracted;
  }
  s = s.replace(/^[\s"'“”‘’]+/, '').replace(/[\s"'“”‘’]+$/, '');
  s = s.replace(/^(学生作答|作答|答案|内容|文本)[:：]\s*/i, '');
  s = s.replace(/\r\n/g, '\n');
  // 逐行去掉空白行，保留内部换行结构
  s = s.split('\n').map((line) => line.replace(/[ \t]+$/, '')).filter((line, idx, arr) => line.trim() || (idx > 0 && arr[idx - 1].trim())).join('\n').trim();
  if (/^(NO_ANSWER|NONE|无|空白|未作答|没有作答|无作答内容)[。.\s]*$/i.test(s)) return '';
  // 模型把「无内容」说成一句完整的话时同样按未作答处理
  if (/^(这块|这张|该|图中|图片中)?(区域|图片)?(没有|未见|无)(任何)?(手写的?|学生)?(内容|作答|文字)/.test(s) && s.length <= 30) return '';
  // 明显是在复述指令或自我解释，而不是抄录内容
  if (/^(我无法|抱歉|对不住|作为|我是一个)/.test(s) && s.length <= 60) return '';
  return s.slice(0, 8000);
}

/**
 * 从模型返回的 JSON 里递归捞出 answer / text 字段（兼容模式下的兜底）。
 * 解析失败时退化为正则提取 "answer": "..."，能捞一条是一条。
 */
function extractAnswerFields(blobText) {
  const raw = String(blobText || '');
  const out = [];
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch (_) { parsed = null; }
  if (parsed && typeof parsed === 'object') {
    const walk = (node, depth) => {
      if (depth > 5 || !node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach((n) => walk(n, depth + 1)); return; }
      Object.keys(node).forEach((k) => {
        const v = node[k];
        if ((k === 'answer' || k === 'text') && typeof v === 'string' && v.trim()) out.push(v.trim());
        else if (k !== 'sheet' && k !== 'confidence' && k !== 'region') walk(v, depth + 1);
      });
    };
    walk(parsed, 0);
  }
  if (!out.length) {
    const re = /"(?:answer|text)"\s*:\s*"((?:[^"\\]|\\.)*)(?:"|$)/g;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const v = String(m[1] || '').replace(/\\"/g, '"').trim();
      if (v) out.push(v);
    }
  }
  return out.join('\n').slice(0, 8000);
}

/**
 * 把「按区域识别」的结果按题号归位。
 * 同一题的多块区域按 part 顺序拼接；标注了但模型没返回的块会被标出来。
 */
function mergeRegionResults(regionResults, regions, questions) {
  const list = Array.isArray(questions) ? questions : [];
  const qIndex = buildQidIndex(list.map((q) => String(q.id).trim()));
  const byQid = new Map();
  const order = [];
  const unassigned = [];
  // 标注用的是"主号"（如 16，无小问）时，视为覆盖整个题号族（16（1）/16（2））。
  const coveredBases = new Set();

  // ★ 归位的唯一依据是「人工标注」：区域序号 → 标注信息（题号 / 第几块 / 第几页）。
  // 模型返回的 qid 一律不采信 —— 它只负责把字抄出来。
  const regList = (regions || []).filter((r) => r);
  const byRegion = new Map();
  regList.forEach((reg, i) => {
    const key = Number(reg.regionIndex) || (i + 1);
    byRegion.set(key, reg);
    const rp = parseQid(reg.qid);
    if (rp.base && !rp.sub) coveredBases.add(rp.base);
  });

  (regionResults || []).forEach((r) => {
    const key = Number(r.regionIndex);
    const reg = byRegion.get(key);
    // 优先用标注的题号；标注缺失时才退回模型给的题号
    const rawQid = String((reg && reg.qid) || r.qid || '').trim();
    const hit = matchQid(rawQid, qIndex);
    // 匹配到题清单里的规范题号；匹配不上则保留原写法（内容不丢，交给上层提示）
    const qid = hit ? hit.qid : rawQid;
    const part = (reg && Number(reg.part)) || Number(r.part) || 1;
    const partCount = (reg && Number(reg.partCount)) || Number(r.partCount) || 1;
    const page = (reg && Number(reg.page)) || Number(r.page) || 0;

    if (!qid) {
      unassigned.push({
        qid: '（区域 ' + r.regionIndex + ' 无题号）',
        answer: String(r.answer || '').slice(0, 500),
        note: '该区域没有绑定题号',
        confidence: r.confidence
      });
      return;
    }
    if (!byQid.has(qid)) {
      byQid.set(qid, {
        qid, parts: [], confidence: 1, note: '',
        failed: false, qidMode: hit ? hit.mode : 'exact', sourceQids: []
      });
      order.push(qid);
    }
    const bucket = byQid.get(qid);
    if (bucket.sourceQids.indexOf(rawQid) < 0) bucket.sourceQids.push(rawQid);
    bucket.parts.push({
      part: part,
      answer: String(r.answer || ''),
      confidence: r.confidence,
      page: page
    });
    bucket.confidence = Math.min(bucket.confidence, r.confidence);
    if (r.failed) bucket.failed = true;
    if (r.note) bucket.note = bucket.note ? (bucket.note + '；' + r.note).slice(0, 300) : String(r.note).slice(0, 300);
  });

  // 已标注、但模型完全没回这块区域 → 提醒人工核对（按区域序号判定，不用题号）
  regList.forEach((reg, i) => {
    const qid = String(reg.qid || '').trim();
    if (!qid) return;
    const key = Number(reg.regionIndex) || (i + 1);
    if (!byRegion.has(key)) return;
    if (!(regionResults || []).some((r) => Number(r.regionIndex) === key)) {
      unassigned.push({
        qid: qid,
        answer: '',
        note: '已标注该题区域，但模型没有返回内容，请人工核对',
        confidence: 0
      });
    }
  });

  const items = order.map((qid) => {
    const b = byQid.get(qid);
    b.parts.sort((x, y) => (x.part || 1) - (y.part || 1));
    const answer = b.parts.map((p) => p.answer).filter((s) => String(s).trim()).join('\n');
    const pages = Array.from(new Set(b.parts.map((p) => p.page).filter((p) => Number(p) > 0))).sort((a, b2) => a - b2);
    return {
      qid,
      rawQid: b.sourceQids[0] || qid,
      sourceQids: b.sourceQids.length ? b.sourceQids : [qid],
      qidMode: b.qidMode,
      qidNote: QID_MODE_TEXT[b.qidMode] || '',
      answer,
      confidence: b.confidence,
      note: b.note,
      uncertain: !!b.failed,
      failed: !!b.failed,
      pages: pages.length ? pages : [1],
      merged: b.parts.length > 1,
      fragments: b.parts.length,
      headFrom: '',
      regionCount: b.parts.length
    };
  });

  // 题清单里但没有标注区域的题：补一条空结果，按 0 分计并附提示。
  // 若该题所属题号族已被"主号标注"覆盖（16 覆盖 16（1）/16（2）），不再误报未圈定。
  list.forEach((q) => {
    const qid = String(q.id).trim();
    if (byQid.has(qid)) return;
    const pq = parseQid(qid);
    if (pq.base && coveredBases.has(pq.base)) return;
    items.push({
      qid,
      rawQid: qid,
      sourceQids: [qid],
      qidMode: 'exact',
      qidNote: '',
      answer: '',
      confidence: 0,
      note: '未圈定答题区域', missing: true,
      uncertain: true,
      pages: [1],
      merged: false,
      fragments: 0,
      headFrom: '',
      regionCount: 0
    });
  });

  return { items, unassigned };
}

/**
 * 分析单张答题卡。
 * @param {Object} params { sheet:{id,name,regions,identityDataUrl}, channel, grading:{questions,...}, logger }
 */
/**
 * 收集图形作答题的判分附图。
 *
 * 学生图：region 模式把该题圈定的**全部**裁图按标注顺序取回（一块都不能少——
 * 只发第一块会让"左边写方程式、右边画装置"这类题的另一半静默不判）；
 * 只发送与本题匹配的裁图，没有裁图时不发送其他图。
 * 参考图：老师在题编辑器上传的 `q.refImage`（dataURL，随 snapshot.grading 一起归档）。
 * 一张图都取不到的题不进列表——提示词因此不会附图形题规则，非图形卷逐字不变。
 *
 * @returns {Array<{qid: string, urls: string[], refUrl: string}>}
 */
function collectVisualImages(questions, sheet) {
  const list = Array.isArray(questions) ? questions.filter((q) => q && q.visual) : [];
  if (!list.length) return [];
  const byQid = new Map();
  (Array.isArray(sheet && sheet.regions) ? sheet.regions : []).forEach((r) => {
    const key = normalizeQid(r && r.qid);
    if (!key || !r.dataUrl) return;
    if (!byQid.has(key)) byQid.set(key, []);
    byQid.get(key).push(r.dataUrl);
  });
  return list.map((q) => {
    const urls = byQid.get(normalizeQid(q.id)) || [];
    if (!urls.length) return null;
    const refUrl = typeof q.refImage === 'string' && /^data:image\//.test(q.refImage) ? q.refImage : '';
    return { qid: String(q.id), urls, refUrl };
  }).filter(Boolean);
}

async function analyzeSheet(params) {
  const { sheet, channel, grading, logger = () => {}, signal = null } = params;
  const questions = (Array.isArray(grading.questions) ? grading.questions : []).map((q) => {
    ensureRubric(q);
    // 服务端兜底归一化：即使前端传来遗留值（如 essay），判分链路也按合法类型执行
    q.type = normalizeQuestionType(q.type);
    // 图形作答档位同样归一：历史快照里的布尔 true 归到 'figure'，非法值归到 ''
    if (q) q.visual = visualModeOf(q);
    return q;
  });
  const materials = grading.materials && typeof grading.materials === 'object' ? grading.materials : {};
  const rubric = {
    confidenceThreshold: grading.confidenceThreshold ?? 0.75,
    rounding: grading.rounding ?? 0.5
  };
  const globalNotes = String(grading.notes || '');
  // 老师长期阅卷记忆前缀（全局「提示词管理」启用的 Markdown 文档拼成，由 startGrading 注入
  // grading.memoryPrefix）；判分 / 扣分 / 单次模式 / 复评的所有 build*Messages 都带上它。
  const memoryPrefix = typeof grading.memoryPrefix === 'string' ? grading.memoryPrefix : '';
  // 学科 / 学段语境（1.2.26）：识别、判分、扣分、单次模式都带上。
  // 任一为空则提示词里整行不出现，未填卷子的行为与旧版本一致。
  const subject = String(grading.subject || '');
  const stage = String(grading.stage || '');
  /* 忽略老师红笔批改（1.7.7）：由「答卷导入 → 忽略红笔批改」开关控制，默认关闭 */
  const ignoreRedInk = !!grading.ignoreRedInk;
  /* 图形作答题（理科结构式 / 受力图 / 函数图像 / 系谱图）：识别阶段只登记画没画，
   * 判分阶段必须把学生原图交给模型，否则图在中间一步就被压成乱码文字。 */
  const visualImages = collectVisualImages(questions, sheet);
  // 按题指定接入（1.3.1 / 0.4.0 增强）：无论全局是两步还是单次模式，都允许按题覆盖判分模型。
  const qchDead = (params.qchState && params.qchState.dead) || new Set();
  const qchIndex = channel.channel === 'demo'
    ? null : buildQuestionChannelIndex(grading.questionChannels);
  const questionOcrChannels = grading.questionOcrChannels && typeof grading.questionOcrChannels === 'object'
    ? grading.questionOcrChannels : {};
  const isManualQuestion = (q) => Boolean(q && (q.type === 'manual' || q.passModeOverride === 'manual'));
  const effectivePassModeOf = (q) => {
    if (isManualQuestion(q)) return 'manual';
    if (q && q.passModeOverride === 'single') return 'single';
    if (q && q.passModeOverride === 'two-pass') return 'two-pass';
    return channel.passMode === 'single' ? 'single' : 'two-pass';
  };
  const manualQidSet = new Set(questions.filter(isManualQuestion).map((q) => normalizeQid(q.id)));
  // 用量/监控的答卷上下文：paperId / paperLabel / studentName（题号在各调用点补）。
  // sheet.id = paperId，sheet.name = paperCode；gradeOnly 的 reuseSheet.student_name 可作姓名。
  const usageBaseMeta = buildUsageMeta(sheet);
  const startedAt = Date.now();

  const regions = (Array.isArray(sheet.regions) ? sheet.regions : [])
    .filter(r => r && r.dataUrl && String(r.qid ?? '').trim() &&
      !manualQidSet.has(normalizeQid(r.qid)) &&
      questions.some(q => !isManualQuestion(q) && normalizeQid(q.id) === normalizeQid(r.qid)));
  // 记住全卷区域序号：按大题分组后 ocrRegions 仍按原始序号回写，归位不串题。
  regions.forEach((r, i) => {
    if (!(Number.isFinite(Number(r.regionIndex)) && Number(r.regionIndex) > 0)) r.regionIndex = i + 1;
  });
  const hasReuse = Array.isArray(sheet.reuseItems) && sheet.reuseItems.length;
  const hasCached = Array.isArray(sheet.cachedItems) && sheet.cachedItems.length;
  const hasAnyAutoQuestion = questions.some((q) => !isManualQuestion(q));
  if (!hasAnyAutoQuestion && questions.length > 0) {
    const manualGraded = gradeSheet(questions, [], rubric);
    return {
      sheetId: sheet.id,
      name: sheet.name,
      pageCount: Number(sheet.pageCount) || 1,
      columnCount: 0,
      columnMode: 'region',
      status: 'done',
      recognitionDone: true,
      error: null,
      studentId: String(sheet.studentId || ''),
      studentName: String(sheet.studentName || ''),
      grade: '',
      className: String(sheet.className || ''),
      quality: null,
      items: [],
      raw: '',
      logs: ['本卷全部题目设为仅人工批改，已跳过 AI 识别与判分'],
      elapsedMs: Date.now() - startedAt,
      results: manualGraded.results,
      total: manualGraded.total,
      fullScore: manualGraded.fullScore,
      counts: manualGraded.counts,
      wrong: manualGraded.wrong,
      review: manualGraded.review
    };
  }
  if ((!regions.length && !hasReuse && !hasCached) || (sheet.columnMode && sheet.columnMode !== 'region')) {
    // 2.4.0：仅补判分（reuseItems）允许没有裁图——抄录已在，非图形题不需要图；
    // 图形题缺图时判分段自然跳过它们。
    return {sheetId:sheet.id, name:sheet.name, status:'error', results:[],
      error:{code:'REGIONS_REQUIRED',message:'仅支持教师标注的答题区，请先圈定题目并检查题号。'}};
  }

  const base = {
    sheetId: sheet.id,
    name: sheet.name,
    pageCount: Number(sheet.pageCount) || 1,
    columnCount: regions.length,
    columnMode: 'region',
    status: 'pending',
    // 第十轮：抄录（含 reuseItems 复用）完成前为 false；完成后置 true，供调用方在
    // 判分前暂停/失败时保存“抄录检查点”，继续时只判分、不重新识别。
    recognitionDone: false,
    error: null,
    studentId: '',
    studentName: '',
    grade: '',
    className: '',
    quality: null,
    items: [],
    raw: '',
    logs: [],
    elapsedMs: 0
  };

  const pushLog = (msg) => {
    base.logs.push(msg);
    logger(`${sheet.name} · ${msg}`);
  };

  try {
    // 0.4.0：按单题有效批阅模式分流（支持单题独立设为单次调用、两步阅卷或仅人工）。
    // 仅非人工、非图形、未开兼容模式的 AI 题且有效模式为 single 时走单次合并；
    // 若全局为 single 且启用了本地 PaddleOCR，只有显式单题覆盖为 single 的题才走单次调用。
    const jointTargets = questions.filter((q) => {
      if (isManualQuestion(q) || q.type !== 'ai' || q.visual || channel.recogCompat) return false;
      if (effectivePassModeOf(q) !== 'single') return false;
      if (q.passModeOverride !== 'single' && channel.recognitionEngine === 'local') return false;
      return regions.some((r) => normalizeQid(r.qid) === normalizeQid(q.id));
    });
    let jointGroups = [];
    if (jointTargets.length && channel.channel !== 'demo') {
      // 先按单题指定的判分通道分桶，再在桶内按大题/同材料分组，避免不同模型串组。
      const chBuckets = groupByQuestionChannel(
        channel,
        qchIndex,
        jointTargets.map((q) => ({ question: q })),
        qchDead
      );
      for (const bucket of chBuckets) {
        const sub = groupTargetsByBigQuestion({
          targets: bucket.items,
          materials,
          regions,
          joint: true,
          channel: bucket.chan
        });
        if (sub.some((g) => g.regions.length > TARGET_GROUP_MAX_REGIONS)) {
          continue;
        }
        for (const g of sub) {
          g.channel = bucket.chan;
          g.channelRule = bucket.rule;
          jointGroups.push(g);
        }
      }
    }
    const buildJointText = (list) => '完成抄录后按以下规则基于各区域对应原文独立判分。' +
      buildAiGradingMessages({items:list.map(question=>({question,answer:'见本题区域',confidence:1})),
        globalNotes,materials,subject,stage,memoryPrefix})[1].content +
      '\n合并输出格式覆盖前文：保留 sheet 与区域 results，判分结果单独放入 grades 数组，每题一条含 qid、score、reason 和 breakdown。';
    for (const g of jointGroups) {
      g.joint = { grades: [], text: buildJointText(g.questions) };
    }
    const joint = jointGroups.length ? { grades: [], groups: jointGroups } : null;
    const jointQidSet = new Set(jointGroups.flatMap((g) => g.questions.map((q) => normalizeQid(q.id))));
    if (jointGroups.length) {
      pushLog(`单次调用题组：${jointGroups.map((g) => `第${g.label}题${g.channelRule ? '（' + g.channelRule.name + '）' : ''}`).join('、')}，共 ${jointGroups.length} 组`);
    }
    if (manualQidSet.size) {
      pushLog(`已跳过 ${manualQidSet.size} 道仅人工批改题目（不调用 OCR 与 AI 判分）`);
    }
    let parsed = null;
    let rawText = '';
    let segUnassigned = [];

    if (Array.isArray(sheet.reuseItems) && sheet.reuseItems.length) {
      /* 仅补判分（2.4.0）：抄录与身份沿用上一轮结果，跳过全部识别调用——
         判分超时/失败的卷几秒补完，不再重烧视觉 token。 */
      pushLog('仅补判分：沿用上一轮抄录的作答原文与身份（' + sheet.reuseItems.length + ' 题），不发起任何识别请求');
      parsed = { sheet: sheet.reuseSheet || {}, items: JSON.parse(JSON.stringify(sheet.reuseItems)) };
      rawText = String(sheet.reuseRaw || '');
      segUnassigned = segUnassigned.concat(Array.isArray(sheet.reuseUnassigned) ? sheet.reuseUnassigned : []);
      base.recognitionEngine = 'reused';
      if (Array.isArray(sheet.reuseRegionResults)) base.regionResults = JSON.parse(JSON.stringify(sheet.reuseRegionResults));
    } else {
      /* ================= 按答题区域识别模式（人工圈定，零推理归位） ================= */
      const qCount = regions.length;
      const qidCount = new Set(regions.map((r) => String(r.qid || '').trim())).size;
      pushLog(`采用答题区域识别：共圈定 ${qCount} 块区域、覆盖 ${qidCount} 道题，逐块抄录后按标注归位`);

      let regResults = [];
      let identity = null;
      const allErrors = [];
      const rawChunks = [];
      let identitySent = false;
      const reusedNormQids = new Set();

      // 0.4.0：按题复用已有 OCR 抄录（两步阅卷指纹命中时直接跳过对应题目的 OCR）
      const cachedByNormQid = new Map();
      if (Array.isArray(sheet.cachedItems)) {
        for (const c of sheet.cachedItems) {
          if (!c || typeof c.answer !== 'string') continue;
          const k = normalizeQid(c.qid);
          if (k && !jointQidSet.has(k) && !manualQidSet.has(k)) {
            cachedByNormQid.set(k, c);
          }
        }
      }

      if (channel.channel === 'demo') {
        pushLog('演示通道：使用内置离线模拟数据，不发起任何外部请求');
        regResults = demoRegionOcr({ sheetName: sheet.name, questions: questions.filter((q) => !isManualQuestion(q)), regions });
        identity = identityFromSheetMeta(demoOcr({ sheetName: sheet.name, questions, pages: [] }).sheet);
        base.recognitionEngine = 'demo';
      } else {
        const useCompat = channel.recogCompat === true;
        let batchOffset = 0;

        // 1) 单次调用题组（图片直发各自判分模型）
        if (jointGroups.length) {
          for (let gi = 0; gi < jointGroups.length; gi++) {
            if (signal && signal.aborted) break;
            const g = jointGroups[gi];
            const gChan = g.channel || channel;
            const callGroup = () => ocrRegions({
              joint: g.joint,
              regions: g.regions,
              channel: gChan,
              questions: g.questions,
              globalNotes,
              subject,
              stage,
              ignoreRedInk,
              logger: (m) => pushLog(m),
              concurrency: channel.concurrency,
              identityDataUrl: !identitySent ? (sheet.identityDataUrl || '') : '',
              memoryPrefix,
              signal,
              usageMeta: usageBaseMeta,
              batchOffset
            });
            identitySent = true;
            let gout = await callGroup();
            const groupErrors = Array.isArray(gout.errors) ? gout.errors : [];
            const allFailed = !(gout.results || []).length || (gout.results || []).every((r) => r.failed);
            const hardContext = groupErrors.some((e) => e.code === 'CONTEXT_TOO_LONG');
            if ((allFailed || groupErrors.length > 0) && !hardContext && !(signal && signal.aborted)) {
              pushLog(`第${g.label}题组识别异常，按大题隔离重试一次（不影响其他题组）`);
              const retry = await callGroup();
              const retryFailed = !(retry.results || []).length || (retry.results || []).every((r) => r.failed);
              if (!retryFailed || (retry.errors || []).length < groupErrors.length) {
                gout = retry;
              } else if ((retry.errors || []).length) {
                gout.errors = [...groupErrors, ...(retry.errors || [])];
              }
            }
            regResults.push(...(gout.results || []));
            allErrors.push(...(gout.errors || []));
            if (gout.raw) rawChunks.push(gout.raw);
            segUnassigned = segUnassigned.concat(gout.unassigned || []);
            if (gout.identity && !identity) identity = gout.identity;
            batchOffset += Math.max(1, Math.ceil(g.regions.length / 8));
          }
          joint.grades = jointGroups.flatMap((g) => (g.joint && Array.isArray(g.joint.grades) ? g.joint.grades : []));
        }

        // 2) 两步阅卷题目：先命中 OCR 缓存直接复用，未命中按「本地/全局云端/单题自定义云端」分桶识别
        const twoPassRegions = regions.filter((r) => !jointQidSet.has(normalizeQid(r.qid)));
        for (const r of twoPassRegions) {
          const nk = normalizeQid(r.qid);
          const cached = cachedByNormQid.get(nk);
          if (cached && !reusedNormQids.has(nk)) {
            reusedNormQids.add(nk);
            regResults.push({
              qid: r.qid,
              regionIndex: r.regionIndex,
              part: 1,
              partCount: 1,
              answer: cached.answer,
              confidence: clampConfidence(cached.confidence),
              note: cached.note || '沿用已识别原文'
            });
          }
        }
        // 若某缓存题在本次未裁图（全部两步题走缓存时），也把缓存项注入 regResults
        for (const [nk, cached] of cachedByNormQid.entries()) {
          if (!reusedNormQids.has(nk)) {
            reusedNormQids.add(nk);
            regResults.push({
              qid: cached.qid,
              regionIndex: regResults.length + 1,
              part: 1,
              partCount: 1,
              answer: cached.answer,
              confidence: clampConfidence(cached.confidence),
              note: cached.note || '沿用已识别原文'
            });
          }
        }
        if (reusedNormQids.size > 0) {
          pushLog(`已复用 ${reusedNormQids.size} 道题的已有 OCR 抄录，跳过重复识别`);
        }

        const uncachedRegions = twoPassRegions.filter((r) => !reusedNormQids.has(normalizeQid(r.qid)));
        if (uncachedRegions.length) {
          // 分桶：local / cloud-default / cloud-custom:<key>
          const localRegs = [];
          const cloudBuckets = new Map();
          const defaultRecogChan = recognitionChannel(channel);
          for (const r of uncachedRegions) {
            const nk = normalizeQid(r.qid);
            const ocrCfg = questionOcrChannels[nk] || null;
            const wantLocal = ocrCfg
              ? ocrCfg.engine === 'local'
              : channel.recognitionEngine === 'local';
            if (wantLocal) {
              localRegs.push(r);
            } else {
              const bucketKey = ocrCfg && ocrCfg.channel ? `custom:${ocrCfg.profileId || nk}` : 'default';
              if (!cloudBuckets.has(bucketKey)) {
                cloudBuckets.set(bucketKey, {
                  chan: (ocrCfg && ocrCfg.channel) ? ocrCfg.channel : defaultRecogChan,
                  label: (ocrCfg && ocrCfg.label) || '',
                  regions: []
                });
              }
              cloudBuckets.get(bucketKey).regions.push(r);
            }
          }

          if (localRegs.length) {
            const localOk = localOcrAvailable();
            if (localOk.available) {
              pushLog(`采用本地 PaddleOCR-VL-1.8 引擎识别 ${localRegs.length} 块区域：逐块抄录，原图不出本机`);
              const out = await ocrRegionsLocal({ regions: localRegs, logger: (m) => pushLog(m), signal });
              regResults.push(...(out.results || []));
              if (!identity && !identitySent && sheet.identityDataUrl) {
                identity = await identityFromLocalOcr(sheet.identityDataUrl || '');
                identitySent = true;
              }
              segUnassigned = segUnassigned.concat(out.unassigned || []);
              allErrors.push(...(out.errors || []));
              base.recognitionEngine = 'local';
            } else {
              pushLog(`本地 OCR 引擎不可用（${localOk.reason || '未知原因'}），已回退云端视觉模型识别`);
              if (!cloudBuckets.has('default')) {
                cloudBuckets.set('default', { chan: defaultRecogChan, label: '', regions: [] });
              }
              cloudBuckets.get('default').regions.push(...localRegs);
            }
          }

          for (const [bKey, bucket] of cloudBuckets.entries()) {
            if (!bucket.regions.length || (signal && signal.aborted)) continue;
            if (bKey !== 'default' && bucket.label) {
              pushLog(`按题指定识别模型「${bucket.label}」处理 ${bucket.regions.length} 块区域`);
            }
            if (useCompat) {
              pushLog('已开启自建模型兼容模式：每块区域单独识别（一次只发 1 张图、只抄纯文本，不要求 JSON）' +
                (channel.concurrency > 1 ? `，并发 ${channel.concurrency}` : ''));
            }
            const out = useCompat
              ? await ocrRegionsPlain({
                  regions: bucket.regions,
                  channel: bucket.chan,
                  questions: questions.filter((q) => !isManualQuestion(q)),
                  materials,
                  globalNotes,
                  subject,
                  stage,
                  ignoreRedInk,
                  logger: (m) => pushLog(m),
                  concurrency: channel.concurrency,
                  identityDataUrl: !identitySent ? (sheet.identityDataUrl || '') : '',
                  signal,
                  usageMeta: usageBaseMeta
                })
              : await ocrRegions({
                  joint: null,
                  regions: bucket.regions,
                  channel: bucket.chan,
                  questions: questions.filter((q) => !isManualQuestion(q)),
                  materials,
                  globalNotes,
                  subject,
                  stage,
                  ignoreRedInk,
                  logger: (m) => pushLog(m),
                  concurrency: channel.concurrency,
                  identityDataUrl: !identitySent ? (sheet.identityDataUrl || '') : '',
                  memoryPrefix,
                  signal,
                  usageMeta: usageBaseMeta,
                  batchOffset
                });
            identitySent = true;
            regResults.push(...(out.results || []));
            allErrors.push(...(out.errors || []));
            if (out.raw) rawChunks.push(out.raw);
            segUnassigned = segUnassigned.concat(out.unassigned || []);
            if (out.identity && !identity) identity = out.identity;
            batchOffset += Math.max(1, Math.ceil(bucket.regions.length / 8));
            base.recognitionEngine = useCompat ? 'cloud-compat' : 'cloud';
          }
        } else if (reusedNormQids.size > 0 && !jointGroups.length) {
          base.recognitionEngine = 'cached';
        }

        regResults.sort((a, b) => (a.regionIndex || 0) - (b.regionIndex || 0));
        if (allErrors.length) {
          pushLog(`注意：${allErrors.length} 处区域识别异常，相关内容已保留待人工核对`);
          base.regionErrors = allErrors;
        }
      }
      if (identity) {
        base.studentId = identity.studentId;
        base.studentName = identity.studentName;
        base.grade = identity.grade;
        base.className = identity.className;
      }

      if (!regResults.length || regResults.every(r=>r.failed)) {
        const err=base.regionErrors?.[0];
        throw Object.assign(new Error(err?.message||'本卷区域均未识别成功'),{code:err?.code||'OCR_FAILED'});
      }
      applyRegionEdits(regResults, pushLog);
      const regionsForMerge = reusedNormQids.size
        ? regions.filter((r) => !reusedNormQids.has(normalizeQid(r.qid)))
        : regions;
      const merged = mergeRegionResults(
        regResults,
        regionsForMerge,
        questions.filter((q) => !isManualQuestion(q))
      );
      parsed = { sheet: identity || {}, items: merged.items };
      segUnassigned = segUnassigned.concat(merged.unassigned || []);
      rawText = regResults
        .map((r) => '--- 区域 ' + r.regionIndex + '（第 ' + r.qid + ' 题，第 ' + r.part + ' 块）---\n' + (r.raw || '(无返回)'))
        .join('\n\n');
      base.regionResults = regResults.map((r) => ({
        regionIndex: r.regionIndex,
        qid: r.qid,
        part: r.part,
        partCount: r.partCount,
        confidence: r.confidence,
        answerLen: String(r.answer || '').length,
        note: r.note || '',
        failed: !!r.failed,
        error: r.error || ''
      }));
      const filled = regResults.filter((r) => String(r.answer || '').trim()).length;
      const failedCount = regResults.filter((r) => r.failed).length;
      pushLog(`区域识别完成：${qidCount} 道题、${qCount} 块区域，其中 ${filled} 块抄录到内容` +
        (failedCount ? `；⚠ ${failedCount} 块识别失败（已按 0 分计并附提示，未误判为未圈定）` : ''));
    }

    const sheetMeta = parsed.sheet || {};
    const modelIdentity = identityFromSheetMeta(sheetMeta);
    // 第十四轮：已绑定名册/已知身份优先。跳过身份区图片后，模型可能不返回 sheet，
    // 也可能凭答题卡印刷/猜测给出名字；名册关联的学号/姓名/班级必须压过模型输出。
    const knownIdentity = identityFromSheetMeta({
      student_id: sheet.studentId,
      student_name: sheet.studentName,
      class_name: sheet.className
    });
    const identity = {
      studentId: knownIdentity.studentId || modelIdentity.studentId,
      studentName: knownIdentity.studentName || modelIdentity.studentName,
      grade: modelIdentity.grade || knownIdentity.grade,
      className: knownIdentity.className || modelIdentity.className
    };
    base.studentId = identity.studentId;
    base.studentName = identity.studentName;
    base.grade = identity.grade;
    base.className = identity.className;
    base.quality = sheetMeta.quality || null;
    base.raw = String(rawText).slice(0, 20000);

    const norm = normalizeItems(parsed.items, questions);
    const items = norm.items;
    const unknownQids = norm.unknownQids;
    // 未归属内容来自「确定性合并」阶段，也要一并保留
    const unassigned = segUnassigned.concat(norm.unassigned || []);
    if (unknownQids.length) {
      pushLog(`提示：模型返回了无法解析的题号（已忽略）：${unknownQids.join('、')}`);
    }
    if (unassigned.length) {
      base.unassigned = unassigned;
      pushLog(`提示：有 ${unassigned.length} 段作答没能归到任何题目，已保留待人工核对：${unassigned.map((u) => u.qid).join('、')}`);
    }
    base.items = items;
    // 第十轮：抄录/归一化已完成（含 reuseItems 仅补判分路径）→ 标记识别检查点可用。
    // 此时 base.raw / base.regionResults / 学生字段 / base.unassigned 均已就绪。
    base.recognitionDone = true;
    // 识别完成、判分开始前收到暂停/取消（signal 已中止）：抛 PAUSED，交由 catch
    // 返回 error，但保留 items/raw/regionResults/学生字段与 recognitionDone=true，
    // 调用方据此保存抄录检查点；继续时走 reuseItems 只判分、不重新识别。
    if (signal?.aborted) {
      throw Object.assign(new Error('已暂停'), { code: 'PAUSED' });
    }

    /* ---------- 第 2 步：主观题按评分细则判分 ---------- */
    const aiQuestions = questions.filter(q => {
      if (isManualQuestion(q)) return false;
      const it = items.find(i=>normalizeQid(i.qid)===normalizeQid(q.id));
      return q.type==='ai' && it && !it.missing && !it.failed && (q.visual || String(it.answer||'').trim()) && (!q.visual || visualImages.some(img=>img.qid===String(q.id)));
    });
    if (aiQuestions.length) {
      if (channel.channel === 'demo') {
        pushLog('演示通道：模拟主观题按细则判分');
        const aiResults = demoAiGrade({ sheetName: sheet.name, questions: aiQuestions, items });
        for (const {r,it} of gradeMatches(aiResults, items, aiQuestions, 'score', pushLog)) {
          if (it) {
            it.aiScore = r.score;
            it.aiReason = r.reason;
            it.uncertain = !!r.uncertain;
            it.aiBreakdown = r.breakdown || null;
          }
        }
      } else {
        pushLog('调用大模型：第 2 步 主观题按评分细则判分');
        for (const {r,it} of gradeMatches(joint?.grades||[],items,aiQuestions,'score',pushLog)) {
          if (!it || require('./grader').earnedScore(r.score)===null) continue;
          Object.assign(it,{aiScore:r.score,aiReason:String(r.reason||''),aiBreakdown:normalizeBreakdown(r.breakdown),uncertain:!!r.uncertain});
        }
        const aiTargets = aiQuestions
          .map((q) => {
            const it = findItemByQid(items, q.id);
            return it && it.aiScore==null ? { question: q, answer: it.answer, confidence: it.confidence } : null;
          })
          .filter(Boolean);
        if (aiTargets.length) {
          const groups = groupByQuestionChannel(channel, qchIndex, aiTargets, qchDead);
          if (groups.length > 1) {
            pushLog('按题指定接入生效：' + groups.map((g) => (g.rule
              ? questionGroupLabel(g)
              : `其余 ${g.items.length} 题 → 主通道`)).join('；'));
          }
          for (const channelGroup of groups) {
            if (signal && signal.aborted) break;
            // 第十四轮：按大题/同材料拆分组；同组小问共用规则/材料只发一次。
            const subGroups = groupTargetsByBigQuestion({ targets: channelGroup.items, materials, joint: false, channel });
            if (subGroups.length > 1) {
              pushLog((channelGroup.rule ? '指定接入' : '主通道') + '按大题/同材料拆分判分：' +
                subGroups.map((sg) => `第${sg.label}题`).join('、') + `，共 ${subGroups.length} 组`);
            }
            for (const group of subGroups.map((sg) => Object.assign({}, channelGroup, { items: sg.targets, _subLabel: sg.label }))) {
              if (signal && signal.aborted) break;
              const items2 = group.items;
            // 该判分组覆盖的题号（主通道组=全部待判题；指定接入组=该组题号）。
            const gradingMeta = buildUsageMeta(null, Object.assign({}, usageBaseMeta, {
              qids: items2.map((t) => t && t.question && t.question.id)
            }));
            const gradingCall = () => askGradingGroup({
              mainChannel: channel,
              group,
              messages: () => buildAiGradingMessages({ items: items2, globalNotes, materials, subject, stage, images: visualImages, memoryPrefix }),
              pushLog,
              label: group.rule
                ? ('判分·第' + group.rules.map((r) => r.qid).join('、') + '题')
                : (subGroups.length > 1 ? ('判分·第' + group._subLabel + '题') : '判分'),
              signal,
              deadRules: qchDead,
              meta: gradingMeta
            });
            let { res: res2, err } = await gradingCall();
            const retryable = err && !(signal && signal.aborted) && err.code !== 'CONTEXT_TOO_LONG';
            if (retryable) {
              pushLog(`第${group._subLabel}题组判分异常（${err.code || 'ERROR'}：${err.message}），按大题隔离重试一次（不影响其他题组）`);
              ({ res: res2, err } = await gradingCall());
            }
            if (err) {
              if (signal?.aborted) throw err;
              pushLog(`主观题判分失败（${err.code || 'ERROR'}：${err.message}），第${group._subLabel}题组按 0 分计并附提示`);
              continue;
            }
            const parsed2 = parseGradingJson(res2.content);
            // 兜底：模型只回单个 {qid,score,...} 对象（未包 results 数组）时也采纳
            let list = parsed2 && Array.isArray(parsed2.results) ? parsed2.results
              : (parsed2 && parsed2.qid !== undefined ? [parsed2] : []);
            if (!(parsed2 && Array.isArray(parsed2.results))) {
              // L3 逐项抢救解析：整份 JSON 非法（裸引号/截断等）时，extractJson 往往
              // 只捞到第一个内层小对象（单对象兜底会把它当成唯一结果，其余题全部丢失）。
              // 只要没拿到完整 results 数组就尝试抢救：逐个括号平衡的片段单独解析，
              // 捞回条数更多时采用——从「一处坏、全卷 0 分」降级为「一处坏、只坏那一题」。
              const salvaged = salvageResultItems(res2.content);
              if (salvaged.length > list.length) {
                list = salvaged;
                pushLog(`主观题判分 JSON 无法整体解析，已启用逐项抢救：捞回 ${salvaged.length} 条结果（未能捞回的题按 0 分计并附提示）`);
              }
            }
            if (!list.length) {
              // 带上解析结果摘要，便于区分「模型真没给分」与「JSON 解析降级只捞到内层对象」
              const diag = describeJsonFailure(res2.content);
              const parsedKeys = parsed2 && typeof parsed2 === 'object' ? Object.keys(parsed2).join('、') : '（无）';
              pushLog(`主观题判分返回为空，相关题按 0 分计并附提示（解析出的顶层字段：${parsedKeys}；原文预览：${String(diag.preview || '').slice(0, 200)}）`);
            }
            for (const {r,it} of gradeMatches(list, items, items2.map(t => t.question), 'score', pushLog)) {
              if (it && r.score !== undefined) {
                if (r.repaired) it.reviewIssue = '模型返回的引号格式异常，已尝试修复，请核对分数与原文';
                it.aiScore = r.score; // 同上：保留原文，由 grader 统一解析并标注不可解析
                it.aiReason = r.reason ? String(r.reason) : '';
                it.uncertain = !!r.uncertain;
                it.aiCertainty = Number.isFinite(Number(r.certainty)) ? Number(r.certainty) : null;
                it.aiBreakdown = normalizeBreakdown(r.breakdown);
              }
            }
            logUnmatchedQids(list, items, '主观题判分', pushLog);
            base.raw += '\n\n--- 主观题判分原文' + (group.rule ? '（' + groupQids(group) + ' · ' + group.rule.name + '）' : '') + ' ---\n' + String(res2.content).slice(0, 8000);
            }
          }
        }
      }
    }

    for (const it of items) {
      const flags=regions.filter(r=>normalizeQid(r.qid)===normalizeQid(it.qid))
        .flatMap(r=>Array.isArray(r.warnings)?r.warnings:[])
        // 2.5.x：「重叠/贴边」两类提示彻底移除——旧标注负载/旧数据里残留的文案
        // 在这里一并过滤；其余告警（疑似空白、低质量等真信号）保留并照常触发复评。
        .filter(w => !/手动画框已有重叠|笔迹贴边/.test(String(w)));
      if (flags.length) {it.imageIssue=[...new Set(flags)].join('，').slice(0,200);it.uncertain=true;}
    }
    for (const q of aiQuestions) {
      const it=findItemByQid(items,q.id);
      if (!it || signal?.aborted) continue;
      await require('./second-read').assess(q,it,channel.channel==='demo'?{}:channel,async(c,label)=>{
        const messages=buildAiGradingMessages({items:[{question:q,answer:it.answer,confidence:it.confidence}],
          globalNotes,materials,subject,stage,images:visualImages.filter(im=>im.qid===String(q.id)),memoryPrefix});
        // 复评/仲裁只针对当前这一题：label 由 second-read 传入（复评/仲裁）。
        const secondReadMeta = buildUsageMeta(null, Object.assign({}, usageBaseMeta, { qids: [q.id] }));
        const res=await callChat(c,messages,{signal,label,logger:pushLog,timeoutMs:c.timeoutMs,maxRetries:c.maxRetries,meta:secondReadMeta});
        const list=parseGradingJson(res.content)?.results;
        if(!Array.isArray(list)||list.length!==1||list[0]?.repaired||normalizeQid(list[0].qid)!==normalizeQid(q.id)) throw new Error('复评题号不一致');
        return {...list[0],breakdown:normalizeBreakdown(list[0].breakdown)};
      });
    }
    if (signal?.aborted) throw Object.assign(new Error('已停止'),{code:'ABORTED'});
    /* ---------- 第 3 步：规则打分（先算基础分） ---------- */
    let graded = gradeSheet(questions, items, rubric);

    /* ---------- 第 4 步：客观题柔性扣分（仅细则中写有扣分要求的题） ---------- */
    const dedQuestions = questions.filter(
      (q) => q.type !== 'ai' && q.type !== 'manual' && mentionsDeduction(q.rubric)
    );
    if (dedQuestions.length) {
      const targets = dedQuestions
        .map((q) => {
          const it = findItemByQid(items, q.id);
          const r = graded.results.find((x) => x.qid === String(q.id).trim());
          if (!it || !r) return null;
          return { question: q, answer: it.answer, confidence: it.confidence, baseScore: r.score };
        })
        .filter(Boolean);
      if (targets.length) {
        try {
          if (channel.channel === 'demo') {
            pushLog('演示通道：模拟客观题扣分判定');
            const demoRes = demoDeduction({ sheetName: sheet.name, items: targets });
            for (const d of demoRes) {
              const it = findItemByQid(items, d.qid);
              if (it) {
                it.aiDeduction = Number(d.deduction) || 0;
                it.aiDeductionReason = d.reason || '';
              }
            }
          } else {
            pushLog('调用大模型：第 3 步 依据扣分条件判定扣分');
            const dedGroups = groupByQuestionChannel(channel, qchIndex, targets, qchDead);
            if (dedGroups.length > 1) {
              pushLog('扣分判定按题指定接入生效：' + dedGroups.map((g) => (g.rule
                ? questionGroupLabel(g)
                : `其余 ${g.items.length} 题 → 主通道`)).join('；'));
            }
            for (const group of dedGroups) {
              if (signal && signal.aborted) break;
              const items3 = group.items;
              const deductionMeta = buildUsageMeta(null, Object.assign({}, usageBaseMeta, {
                qids: items3.map((t) => t && t.question && t.question.id)
              }));
              const { res: res3, err } = await askGradingGroup({
                mainChannel: channel,
                group,
                messages: () => buildDeductionMessages({ items: items3, globalNotes, materials, subject, stage, memoryPrefix }),
                pushLog,
                label: group.rule ? ('扣分·' + groupQids(group)) : '扣分',
                signal,
                deadRules: qchDead,
                meta: deductionMeta
              });
              if (err) {
                pushLog(`扣分判定失败（${err.code || 'ERROR'}：${err.message}），相关题目按基础分计`);
                continue;
              }
              const parsed3 = extractJson(res3.content);
              // 兜底：模型只回单个 {qid,deduction,...} 对象（未包 results 数组）时也采纳
              let list3 = parsed3 && Array.isArray(parsed3.results) ? parsed3.results
                : (parsed3 && parsed3.qid !== undefined ? [parsed3] : []);
              if (!(parsed3 && Array.isArray(parsed3.results))) {
                // L3 逐项抢救解析（同判分环节）：坏一题不拖垮全部扣分判定
                const salvaged3 = salvageResultItems(res3.content);
                if (salvaged3.length > list3.length) {
                  list3 = salvaged3;
                  pushLog(`扣分判定 JSON 无法整体解析，已启用逐项抢救：捞回 ${salvaged3.length} 条结果`);
                }
              }
              for (const {r,it} of gradeMatches(list3, items, items3.map(t => t.question), 'deduction', pushLog)) {
                if (it && r.deduction !== undefined) {
                  it.aiDeduction = Math.max(0, Number(r.deduction) || 0);
                  it.aiDeductionReason = r.reason ? String(r.reason) : '';
                  if (r.uncertain) it.uncertain = true;
                }
              }
              logUnmatchedQids(list3, items, '扣分判定', pushLog);
              base.raw += '\n\n--- 扣分判定原文' + (group.rule ? '（' + groupQids(group) + ' · ' + group.rule.name + '）' : '') + ' ---\n' + String(res3.content).slice(0, 6000);
            }
          }
        } catch (e) {
          pushLog(`扣分判定失败（${e.code || 'ERROR'}：${e.message}），相关题目按基础分计`);
        }
        // 合并扣分后重新计算总分
        graded = gradeSheet(questions, items, rubric);
      }
    }

  if (graded.results.length && graded.results.every(r=>r.gradeMissing || r.zeroReason==='missing'))
    throw Object.assign(new Error('没有有效判分结果'),{code:'NO_GRADES'});
  base.status = 'done';
  base.results = graded.results;
  base.total = graded.total;
  base.fullScore = graded.fullScore;
  base.counts = graded.counts;
  base.wrong = graded.wrong.map((r) => r.qid);
  base.review = []; // 复核机制已移除，恒为空
  base.elapsedMs = Date.now() - startedAt;
  pushLog(
    `完成：得分 ${graded.total}/${graded.fullScore}，错题 ${graded.counts.wrong} 题`
  );
  return base;
} catch (err) {
  const code = err instanceof LlmError ? err.code : (err.code || 'INTERNAL');
  const message = err && err.message ? err.message : String(err);
  base.status = 'error';
  base.error = { code, message, details: err && err.details ? err.details : null };
  base.elapsedMs = Date.now() - startedAt;
  // 失败保留抄录，供教师核查或仅重试判分。
  const fallback = gradeSheet(
    questions,
    base.items || questions.map((q) => ({
      missing:true, qid: q.id,
      answer: '',
      confidence: 0,
      note: `识别失败：${message}，全卷按 0 分计，请核对后重跑或手工改分`,
      uncertain: true
    })),
    { ...rubric, confidenceThreshold: 2 }
  );
  base.results = fallback.results.map((r) => ({
    ...r,
    infoNotes: [`接口异常：${message}，本卷按 0 分计`].concat(r.infoNotes || []),
    needsAttention: true
  }));
  base.total = 0;
  base.fullScore = fallback.fullScore;
  base.counts = {
    total: fallback.results.length,
    correct: 0,
    wrong: fallback.results.length,
    review: 0
  };
  base.wrong = fallback.results.map((r) => r.qid);
  base.review = [];
  // 第十轮：暂停/取消/中断不是“判分失败”，不要写“全卷按 0 分计”误导老师；
  // 已完成的抄录/机读由任务层保留，继续时复用检查点或重跑当前阶段。
  if (signal?.aborted || code === 'ABORTED' || code === 'PAUSED') {
    pushLog(`已暂停/中断：${message}（保留已完成/抄录检查点，不写入 0 分结果）`);
  } else {
    pushLog(`失败：${code} - ${message}（全卷按 0 分计，已附提示）`);
  }
  return base;
}
}

module.exports = {
  analyzeSheet,
  applyRegionEdits,
  collectVisualImages,
  recognitionChannel,
  parseQuestionChannelRules,
  buildQuestionChannelIndex,
  matchQuestionChannel,
  questionChannel,
  groupByQuestionChannel,
  groupTargetsByBigQuestion,
  promptBudgetForChannel,
  estimateGroupPromptTokens,
  questionGroupLabel,
  groupQids,
  QUESTION_CHANNEL_FIELDS,
  QUESTION_RULE_LIMIT,
  QUESTION_ACCESS_GROUP_LIMIT,
  normalizeQuestionType,
  findItemByQid,
  logUnmatchedQids,
  parseRegionNo,
  normalizeItems,
  normalizeBreakdown, parseGradingJson,
  mergeDuplicateItems,
  mergeAnswers,
  splitSubparts,
  ocrRegions,
  ocrRegionsLocal,
  ocrRegionsPlain,
  normalizePlainTranscript,
  extractAnswerFields,
  identityFromText,
  mergeRegionResults,
  // Round 7 usage/monitor context helpers (paper / student / question labels).
  buildUsageMeta,
  buildOmrUsageMeta,
  usageQuestionId,
  usageQuestionLabel
};
