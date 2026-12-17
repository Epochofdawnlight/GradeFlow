'use strict';

/**
 * 评分引擎：把「识别出的学生作答」与「预设标准答案 + 评分规则」做确定性比对。
 *
 * 设计要点：
 * 1. 客观题由本地规则打分（稳定、可复现、可审计），大模型只负责「看清并抄录」。
 * 2. 主观题（type=ai）由大模型在第二次调用中给分，但分数仍会被 clamp 到 [0, 满分]。
 * 3. 不设人工复核门禁（用户要求，2026-11-26）：任何情况都直接给分并计入总分，
 *    不确定的情形（漏识别、把握低、判分失败等）降级为提示（infoNotes），算不出分按 0 分计。
 */

// 图形作答档位（'' / 'figure' / 'mixed'）的判定与提示词侧共用同一个函数，
// 免得两处各写一份 `q.visual === true` 之类的解释，日后加档位时漏改一边。
const { visualModeOf } = require('./prompts');

// 需剥离的标点：全角 + 半角都覆盖（全角会先被转半角，故两形都要进集合）。
// 小数点不在集合内，由 normalizeText 用占位符单独保护（仅数字上下文保留）。
const PUNCT_TO_STRIP = /[。．，,、；;：:！!？?（）()《》【】\[\]“”‘’"'~～·・]/g;
const DECIMAL_PLACEHOLDER = '\u0001'; // 文本中几乎不可能出现的控制字符，用于保护数值小数点

function toHalfWidth(str) {
  return String(str)
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ');
}

/**
 * 文本归一化：全角转半角、去首尾空白、折叠空白、按需忽略大小写与标点。
 * 剥离标点前先转半角，再剥半角标点集——修复"全角逗号转半角后漏剥"导致的默写误判。
 * 数值小数点（12.5 / 12．5）用占位符保留，句末句点则照常剥离。
 */
function normalizeText(input, opts = {}) {
  if (input === null || input === undefined) return '';
  let out = toHalfWidth(String(input));
  if (opts.trim !== false) out = out.trim();
  if (opts.collapseSpace !== false) out = out.replace(/\s+/g, ' ');
  if (opts.stripPunctuation !== false) {
    // 先保护"数字.数字"里的小数点（含省略整数位的 .5），再剥离标点，最后还原
    out = out.replace(/(\d)\.(\d)/g, '$1' + DECIMAL_PLACEHOLDER + '$2')
      .replace(PUNCT_TO_STRIP, '')
      .split(DECIMAL_PLACEHOLDER).join('.');
  }
  if (!opts.caseSensitive) out = out.toLowerCase();
  return out;
}

/** 从文本中提取第一个数值（支持百分号、千分位、负号）。 */
function parseNumber(input) {
  if (input === null || input === undefined) return null;
  const text = toHalfWidth(String(input)).replace(/,/g, '');
  const m = text.match(/[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

// 模型分值和普通数值题分开解析，避免把满分、题号当作实得分。
function earnedScore(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const text = toHalfWidth(raw).trim();
  const values = [...text.matchAll(/(?:实得|得分|最终得分|实际得分|得|给分|给)\s*[:=为]?\s*([-+]?\d*\.?\d+)/g)];
  if (values.length === 1) return parseNumber(values[0][1]);
  if (/^(?:分数[:=]?\s*)?[-+]?\d*\.?\d+\s*(?:\/\s*\d+(?:\.\d+)?)?\s*分?[。.]?$/.test(text)) return parseNumber(text);
  return null;
}

/** 把标准答案/学生答案拆成多空。 */
function splitBlanks(input, sep = '|', splitOnSemicolon = true) {
  if (input === null || input === undefined) return [];
  let text = toHalfWidth(String(input)).trim();
  if (!text) return [];
  const seps = [];
  if (sep) seps.push(sep);
  if (splitOnSemicolon) seps.push(';');
  if (seps.length) {
    const pattern = seps
      .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('|');
    text = text.split(new RegExp(pattern)).join('\u0001');
  }
  // 把 "1)" / "（1）" 这类小题编号标记也视为分隔符（不影响 "1.5" 这类数值）
  text = text.replace(/(?:\d+[)）]|[（(]\s*\d+\s*[)）])(?!\d)/g, '\u0001');

  const parts = [];
  for (const chunk of text.split('\u0001')) {
    const c = chunk.trim();
    if (!c) continue;
    // 剥离 "1." / "1 " 等残留的小题编号前缀
    parts.push(c.replace(/^(?:\d+[\s.、．](?!\d)|[（(]\s*\d+\s*[)）])\s*/, ''));
  }
  return parts;
}

function roundScore(value, step) {
  // NaN/Infinity 必须收敛为 0：否则 keywordPoints 配错时分数变 NaN，
  // 后续 `NaN < maxScore` 恒为 false 会把错题误标 correct，污染总分。
  if (!Number.isFinite(value)) return 0;
  if (!step || step <= 0) return Math.round(value * 100) / 100;
  const r = Math.round(value / step) * step;
  return Math.round(r * 100) / 100;
}

/**
 * 区分两类模型备注（黑名单制，仅用于措辞区分，不做任何拦截）：
 *  - 异常措辞：明确表达「看不清 / 无法辨认 / 存疑 / 无法判断」等真正影响判分的情形，
 *    提示前加「AI 备注（请留意）」前缀以引起注意；
 *  - 陈述性备注：其余一律原样作为普通提示展示。
 * 两类都照常计分（复核机制已移除，2026-11-26）。
 * 采用黑名单而非白名单的原因：模型备注是自由文本，措辞无法穷举（例如「有涂改痕迹」
 * 「划掉重写，原文保留」这类陈述性说明此前被误判为异常）。
 * 识别把握不足另由 confidenceThreshold 独立输出提示，不依赖备注措辞。
 */
const NEED_REVIEW_NOTE_RE = /无法辨认|辨认不清|看不清|字迹模糊|模糊不清|涂改不清|涂改处有歧义|存疑|不确定|无法判断|难以判断|难以辨认|无法确认|请人工核|需人工确认|无法识读|无法识别/;

function isInfoNote(note) {
  const t = String(note || '').trim();
  if (!t) return true;
  return !NEED_REVIEW_NOTE_RE.test(t);
}

/**
 * 单题比对。返回 { score, maxScore, matched, reason, detail }
 */
function gradeQuestion(question, studentAnswer) {
  const maxScore = Number(question.points) || 0;
  const type = question.passModeOverride === 'manual' ? 'manual' : (question.type || 'exact');
  const answer = studentAnswer === null || studentAnswer === undefined ? '' : String(studentAnswer);
  const answerTrimmed = answer.trim();

  const base = { score: 0, maxScore, matched: false, reason: '', detail: {} };

  if (type === 'manual') {
    return { ...base, reason: '人工批改', detail: { pending: true, manual: true } };
  }

  // 图形作答题的识别结果本来就只有「已作图 / 空白」，文字为空是设计如此，
  // 不能在这里短路成「未作答」——那会把模型看图给出的初判整个丢掉。
  if (!answerTrimmed && !visualModeOf(question)) {
    return { ...base, reason: '未作答' };
  }

  switch (type) {
    case 'exact': {
      const opts = {
        caseSensitive: !!question.caseSensitive,
        stripPunctuation: question.stripPunctuation !== false
      };
      const target = normalizeText(answerTrimmed, opts);
      const candidates = [];
      const raw = question.standard ?? '';
      const list = Array.isArray(raw) ? raw : String(raw).split('\n');
      for (const item of list) {
        if (item === undefined || item === null) continue;
        candidates.push(normalizeText(item, opts));
      }
      if (!candidates.some((c) => c !== '')) {
        return { ...base, reason: '未配置标准答案', detail: { pending: true } };
      }
      const hit = candidates.find((c) => c !== '' && c === target);
      if (hit !== undefined) {
        return { ...base, matched: true, score: maxScore, reason: '与标准答案一致', detail: { hit } };
      }
      // 宽松包含：学生答案包含标准答案（如多写了引导语）
      if (question.allowContains) {
        const relaxed = candidates.find((c) => c && target.includes(c));
        if (relaxed !== undefined) {
          return { ...base, matched: true, score: maxScore, reason: '包含标准答案', detail: { hit: relaxed } };
        }
      }
      return { ...base, reason: '与标准答案不一致', detail: { candidates } };
    }

    case 'numeric': {
      const s = parseNumber(answer);
      const t = parseNumber(question.standard);
      if (t === null) {
        return { ...base, reason: '未配置标准答案或标准答案非数值', detail: { pending: true } };
      }
      if (s === null) {
        return { ...base, reason: '未能从作答中解析出数值，需人工确认', detail: { pending: true } };
      }
      const tol = Number(question.tolerance ?? 0);
      const relTol = Number(question.toleranceType === 'rel' ? tol : 0);
      const absTol = question.toleranceType === 'rel' ? 0 : tol;
      const diff = Math.abs(s - t);
      const ok = diff <= absTol + Math.abs(t) * relTol;
      return {
        ...base,
        matched: ok,
        score: ok ? maxScore : 0,
        reason: ok ? '数值正确' : `数值偏差 ${roundScore(diff, 0.01)}${question.unit ? ' ' + question.unit : ''}`,
        detail: { student: s, standard: t, diff: roundScore(diff, 0.0001) }
      };
    }

    case 'multi': {
      const sep = question.separator ?? '|';
      const splitOnSemicolon = question.splitOnSemicolon !== false;
      const std = splitBlanks(question.standard, sep, splitOnSemicolon);
      const stu = splitBlanks(answer, sep, splitOnSemicolon);
      const opts = {
        caseSensitive: !!question.caseSensitive,
        stripPunctuation: question.stripPunctuation !== false
      };
      const normStd = std.map((s) => normalizeText(s, opts));
      const normStu = stu.map((s) => normalizeText(s, opts));

      if (normStd.length === 0) {
        return { ...base, reason: '未配置标准答案，无法比对', detail: { pending: true } };
      }

      const used = new Array(normStu.length).fill(false);
      let hitCount = 0;
      const missed = [];
      const pairs = [];
      // ignoreOrder=true：全量搜索未使用项（顺序无关）；
      // 默认 false：从第 lastIdx+1 个开始单调前进匹配，调换顺序不再拿满分。
      const ignoreOrder = !!question.ignoreOrder;
      let lastIdx = -1;
      for (const s of normStd) {
        let idx = -1;
        const from = ignoreOrder ? 0 : lastIdx + 1;
        for (let i = from; i < normStu.length; i++) {
          if (!used[i] && normStu[i] === s) { idx = i; break; }
        }
        if (idx >= 0) {
          used[idx] = true;
          lastIdx = idx;
          hitCount += 1;
          pairs.push({ std: s, stu: normStu[idx], hit: true });
        } else {
          missed.push(s);
          pairs.push({ std: s, stu: '', hit: false });
        }
      }

      const ratio = hitCount / normStd.length;
      let score;
      if (question.partialCredit === false) {
        score = hitCount === normStd.length ? maxScore : 0;
      } else {
        score = maxScore * ratio;
      }
      // 取整统一交给 gradeSheet 按全局粒度处理，此处保留原始比例
      return {
        ...base,
        matched: hitCount === normStd.length,
        score,
        reason: hitCount === normStd.length
          ? `全部 ${normStd.length} 空正确`
          : `${hitCount}/${normStd.length} 空正确${missed.length ? '，缺：' + missed.join('、') : ''}`,
        detail: { pairs, missed, hitCount, total: normStd.length, ratio }
      };
    }

    case 'keyword': {
      const keywords = Array.isArray(question.keywords)
        ? question.keywords
        : String(question.keywords || '').split(/[,，;；\n]/).filter(Boolean);
      if (keywords.length === 0) {
        return { ...base, reason: '未配置关键词', detail: { pending: true } };
      }
      const text = normalizeText(answer, { caseSensitive: !!question.caseSensitive, stripPunctuation: false });
      const hit = keywords.filter((k) => text.includes(normalizeText(k, { caseSensitive: !!question.caseSensitive, stripPunctuation: false })));
      // keywordPoints 配成非数值时回退到均分，避免 NaN 分数污染总分与状态。
      let per = question.keywordPoints !== undefined && question.keywordPoints !== null
        ? Number(question.keywordPoints)
        : maxScore / keywords.length;
      if (!Number.isFinite(per) || per < 0) per = maxScore / keywords.length;
      let score = question.allOrNothing
        ? (hit.length === keywords.length ? maxScore : 0)
        : Math.min(maxScore, hit.length * per);
      // 取整统一交给 gradeSheet 按全局粒度处理
      return {
        ...base,
        matched: hit.length === keywords.length,
        score,
        reason: `命中关键词 ${hit.length}/${keywords.length}（${hit.join('、') || '无'}）`,
        detail: { hit, missed: keywords.filter((k) => !hit.includes(k)), per: roundScore(per, 0.01) }
      };
    }

    case 'regex': {
      if (!question.regex) {
        return { ...base, reason: '未配置正则规则', detail: { pending: true } };
      }
      // P0 加固：非法正则（如 '(' / '[a-'）不得抛错中断整卷判分；
      // 病态正则（如 (a+)+$）配超长作答会触发 ReDoS，故对作答长度设上限。
      const pattern = String(question.regex);
      let re;
      try {
        re = new RegExp(pattern);
      } catch (e) {
        return {
          ...base,
          reason: '正则规则无效（' + (e && e.message ? e.message : '语法错误') + '），按 0 分计',
          detail: { pending: true, regexError: true }
        };
      }
      const REGEX_INPUT_LIMIT = 2000;
      const probe = answerTrimmed.length > REGEX_INPUT_LIMIT
        ? answerTrimmed.slice(0, REGEX_INPUT_LIMIT) : answerTrimmed;
      let ok = false;
      try {
        ok = re.test(probe);
      } catch (e) {
        return {
          ...base,
          reason: '正则匹配失败，按 0 分计',
          detail: { pending: true, regexError: true }
        };
      }
      return {
        ...base,
        matched: ok,
        score: ok ? maxScore : 0,
        reason: ok ? '符合正则规则' : `未匹配规则 ${pattern}`,
        detail: answerTrimmed.length > REGEX_INPUT_LIMIT ? { truncated: true } : {}
      };
    }

    case 'ai': {
      // AI 判分结果由大模型在第二阶段给出，此处仅作兜底
      const ai = question.__aiResult;
      if (!ai || ai.score === undefined || ai.score === null) {
        return { ...base, reason: 'AI 判分未完成，按 0 分计', detail: { pending: true } };
      }
      const bd = Array.isArray(ai.breakdown) ? ai.breakdown : null;
      // 程序侧确定性加总：当存在合法正向分项明细（每项 0 <= score <= max 且 max > 0）时，
      // 直接由程序按 sum(breakdown.score) 核算总分并按本题满分封顶，彻底消除低量化模型加法算错。
      const validPositiveBd = bd && bd.length > 0
        && bd.every((b) => b && Number.isFinite(Number(b.score)) && Number.isFinite(Number(b.max))
          && Number(b.max) > 0 && Number(b.score) >= 0 && Number(b.score) <= Number(b.max));
      let score = validPositiveBd
        ? bd.reduce((acc, b) => acc + Number(b.score), 0)
        : earnedScore(ai.score);
      if (score === null) {
        const shown = String(ai.score).replace(/\s+/g, ' ').trim().slice(0, 24) || '（空）';
        return {
          ...base,
          reason: 'AI 返回的分值「' + shown + '」无法解析',
          detail: { pending: true, unparsedScore: shown }
        };
      }
      score = Math.max(0, Math.min(maxScore, score));
      if (question.minScoreRatio !== undefined && question.minScoreRatio !== null) {
        const floor = maxScore * Number(question.minScoreRatio);
        if (score > 0 && score < floor) score = floor;
      }
      // 取整统一交给 gradeSheet 按全局粒度处理
      const fallbackReason = bd && bd.length
        ? '按评分细则给分：' + bd.map((b) => `${b.name || '得分点'} ${b.score}/${b.max}`).join('，')
        : 'AI 按评分细则给分';
      return {
        ...base,
        matched: score >= maxScore - 1e-6,
        score,
        reason: ai.reason || fallbackReason,
        detail: { ai }
      };
    }

    case 'manual':
    default: {
      return { ...base, reason: '需人工判分', detail: { pending: true } };
    }
  }
}

/**
 * 对整张答题卡打分。
 *
 * 设计（用户明确要求，2026-11-26）：**不设人工复核门禁**——
 * 任何情况都直接给分（correct/wrong），分数一律计入总分；
 * 原先会触发「待复核」的情形（漏识别、空白、把握不足、uncertain、
 * 判分失败、异常备注等）全部降级为普通提示（infoNotes），只提示、不拦截。
 * 算不出分的题（模型没给分 / manual / 配置缺失）按 0 分计，并附提示文字。
 * reviewReasons 字段保留但恒为空数组，counts.review 恒为 0，兼容前端与历史数据。
 *
 * @param {Array} questions 题目配置
 * @param {Array} items 识别结果 [{ qid, answer, confidence, note, score?, reason?, uncertain? }]
 * @param {Object} rubric 全局参数
 */
function gradeSheet(questions, items, rubric = {}) {
  const threshold = rubric.confidenceThreshold ?? 0.75;
  const rounding = rubric.rounding ?? 0.5;
  const itemMap = new Map();
  for (const it of items || []) {
    if (!it) continue;
    itemMap.set(String(it.qid).trim(), it);
  }

  const results = [];
  for (const q of questions) {
    const qid = String(q.id).trim();
    const it = itemMap.get(qid) || null;
    const answer = it ? (it.answer ?? '') : '';
    const confidence = it && typeof it.confidence === 'number' ? it.confidence : (it ? 0 : 0);

    // AI 判分结果注入
    const qForGrade = { ...q };
    if (q.type === 'ai' && it && it.aiScore !== undefined && it.aiScore !== null) {
      qForGrade.__aiResult = { score: it.aiScore, reason: it.aiReason, breakdown: it.aiBreakdown, certainty: it.aiCertainty };
    }

    const graded = gradeQuestion(qForGrade, answer);
    let score = roundScore(graded.score, rounding);
    if (score > graded.maxScore) score = graded.maxScore;

    // 客观题的「柔性扣分」：由 AI 依据扣分条件做减法，只能扣、不能突破上限
    let deduction = null;
    if (q.type !== 'ai' && it && typeof it.aiDeduction === 'number' && it.aiDeduction > 0) {
      const d = Math.min(it.aiDeduction, score);
      score = roundScore(score - d, rounding);
      deduction = { deduction: d, reason: it.aiDeductionReason || '' };
    }

    // 原「复核原因」全部降级为提示：只说明情况，不改变分数与状态
    const infoNotes = [];
    // 识别、评分和证据的异常均进入教师复核列表。
    let needsAttention = false;
    const isManualOnly = q.type === 'manual' || q.passModeOverride === 'manual';
    // 图形作答档位：'figure' 纯图形（文字为空是设计如此）/ 'mixed' 图文混合（文字照判、图也照判）
    const vmode = visualModeOf(q);
    // 图形作答题的 answer 只是「已作图 / 空白」的登记，不能按「作答为空」塌成 blank 态
    const blankAnswer = it && !String(answer).trim() && !vmode;
    if (isManualOnly) {
      infoNotes.push('本题设为仅人工批改，已跳过 AI 识别与判分');
      needsAttention = true;
    } else if (!it || it.missing || (it.failed && blankAnswer)) { infoNotes.push('模型未返回该题结果，按 0 分计，请留意核对'); needsAttention = true; }
    else if (blankAnswer) { infoNotes.push('作答为空，按 0 分计'); needsAttention = true; }
    // 同样是 0 分，三种来路对老师意义完全不同：没识别到、没作答、识别到了但模型给的分值读不出。
    // 界面上靠 infoNotes 能分，导出层以前塌成一个 0 / 一个 ×，所以把状态显式带出来（v1.7.7 审计 A5）。
    const zeroReason = isManualOnly ? 'manual'
      : (!it || it.missing || (it.failed && blankAnswer) ? 'missing'
      : blankAnswer ? 'blank'
      : (graded.detail && graded.detail.unparsedScore ? 'unparsed' : ''));
    if (zeroReason === 'unparsed') needsAttention = true;
    // 2.5.x：历史结果里存量的「重叠/贴边」文案在汇总处过滤——不重阅，提示也立即消失
    const cleanIssue = (s) => String(s || '').split('，').filter((x) => x && !/手动画框已有重叠|笔迹贴边/.test(x)).join('，');
    const issues = [it?.reviewIssue,cleanIssue(it?.imageIssue),it?.failed?'部分区域未能识别，请核对':''].filter(Boolean);
    if (it && it.scoreConflict) issues.push('重复或歧义题号，已保留明确匹配的结果');
    if (q.type === 'ai' && it) {
      const value = earnedScore(it.aiScore);
      const hasValidPositiveBd = Array.isArray(it.aiBreakdown) && it.aiBreakdown.length > 0
        && it.aiBreakdown.every((b) => b && b.score != null && Number.isFinite(Number(b.score))
          && Number.isFinite(Number(b.max)) && Number(b.max) > 0
          && Number(b.score) >= 0 && Number(b.score) <= Number(b.max));
      if (!hasValidPositiveBd && value !== null && (value < 0 || value > graded.maxScore)) {
        issues.push('模型分值越界，已限制到本题范围');
      }
      if (Array.isArray(it.aiBreakdown) && it.aiBreakdown.length) {
        const bd = it.aiBreakdown;
        const sum = bd.reduce((s, b) => s + Number(b.score), 0);
        // 仅在出现负分、超单点上限或不可解析分项时标需复核；合法正向分项已由程序侧直接加总并封顶。
        if (!Number.isFinite(sum) || bd.some((b) => b.score == null || Number(b.score) < 0 || Number(b.score) > Number(b.max))) {
          issues.push('分项存在负分或超出单点上限，请核对分项给分');
        }
      }
    }
    if (issues.length) { needsAttention = true; infoNotes.push(...issues); }
    /* 图形作答题：模型看原图给初判，把握度低于阈值（或干脆没给）时必须让老师复核。
       阈值复用「识别把握」那一条，不新增设置项；把握度数字始终写进提示，便于判断。 */
    if (vmode) {
      const cert = it && Number.isFinite(Number(it.aiCertainty)) ? Number(it.aiCertainty) : null;
      if (cert === null || cert < threshold) {
        infoNotes.push((vmode === 'mixed' ? '图文题初判把握' : '图形题初判把握')
          + (cert === null ? '未给出' : '仅 ' + cert.toFixed(2))
          + '（低于 ' + threshold + '），请对照原图复核');
        needsAttention = true;
      }
    }
    if (it && it.confidence !== undefined && it.confidence !== null && Number(it.confidence) < threshold && !blankAnswer) {
      needsAttention = true;
      infoNotes.push(`识别把握较低（${Number(it.confidence).toFixed(2)} < ${threshold}），请留意核对`);
    }
    if (it && it.uncertain && !blankAnswer) { needsAttention = true; infoNotes.push('AI 表示结果不确定，请留意核对'); }
    if (graded.detail && graded.detail.pending && !blankAnswer) {
      infoNotes.push(graded.reason + '，已按 0 分计，可在改分面板修正');
      needsAttention = true;
    }
    // 模型备注：异常措辞也仅作提示（黑名单保留用于措辞区分，不再触发任何拦截）
    if (it && it.note) {
      infoNotes.push(isInfoNote(it.note) ? it.note : `AI 备注（请留意）：${it.note}`);
    }

    const status = score < graded.maxScore - 1e-6 ? 'wrong' : 'correct';

    const aiDetail = graded.detail && graded.detail.ai ? graded.detail.ai : null;
    const reason = deduction
      ? `${graded.reason}；按扣分条件扣 ${deduction.deduction} 分${deduction.reason ? '（' + deduction.reason + '）' : ''}`
      : graded.reason;

    results.push({
      qid,
      label: q.label || '',
      type: q.type || 'exact',
      points: graded.maxScore,
      studentAnswer: String(answer),
      standard: q.standard ?? '',
      score,
      maxScore: graded.maxScore,
      zeroReason,
      scoreIssues: issues,
      assessments: it?.assessments,
      gradeMissing: !!(it?.invalidPlan || it?.failed || q.type === 'ai' && !zeroReason && graded.detail.pending),
      uncertain: !!(it && it.uncertain),
      visual: vmode,
      status,
      reviewReasons: [], // 复核机制已移除：恒为空，保留字段兼容前端与历史数据
      infoNotes,
      needsAttention,
      reason,
      confidence: it ? it.confidence ?? null : null,
      detail: graded.detail || {},
      breakdown: (it && Array.isArray(it.aiBreakdown) && it.aiBreakdown.length)
        ? it.aiBreakdown
        : (aiDetail && Array.isArray(aiDetail.breakdown) ? aiDetail.breakdown : null),
      deduction,
      pages: it && Array.isArray(it.pages) && it.pages.length ? it.pages : null,
      merged: !!(it && it.merged),
      // 跨页/跨栏合并痕迹：fragments = 合并了几段，sourceQids = 模型原始题号
      fragments: it && it.fragments ? it.fragments : 1,
      sourceQids: it && Array.isArray(it.sourceQids) && it.sourceQids.length ? it.sourceQids : null,
      rawQid: it && it.rawQid ? String(it.rawQid) : qid,
      qidMode: it && it.qidMode ? it.qidMode : 'exact',
      qidNote: it && it.qidNote ? it.qidNote : '',
      manual: false
    });
  }

  const total = roundScore(results.reduce((s, r) => s + r.score, 0), 0.01);
  const fullScore = roundScore(results.reduce((s, r) => s + r.maxScore, 0), 0.01);
  const wrong = results.filter((r) => r.status === 'wrong');
  const review = []; // 复核机制已移除：恒为空数组，保留字段兼容

  return {
    results,
    total,
    fullScore,
    wrong,
    review,
    counts: {
      total: results.length,
      correct: results.filter((r) => r.status === 'correct').length,
      wrong: wrong.length,
      review: 0
    }
  };
}

module.exports = {
  normalizeText,
  parseNumber,
  earnedScore,
  splitBlanks,
  roundScore,
  gradeQuestion,
  gradeSheet
};
