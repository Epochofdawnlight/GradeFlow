'use strict';

/**
 * 题号归一化与「族匹配」。
 *
 * 背景：一份答题卡里一道大题可能含多个小问（如 16 含 (1)(2)），
 * 而大模型在抄录时给出的题号写法五花八门：
 *   "16" / "16(1)" / "16（2）" / "16②" / "第16题(2)" / "Q16" ...
 * 如果规则里配的是题号 "16"，模型返回 "16（2）" 就会被当成"配置外的题号"整条丢弃，
 * 于是「其实读到了，却没了」。本模块把这些写法统一成同一族，并归并到配置里的题号。
 *
 * 术语：
 *   主号 base = 题号里的数字主干（16）
 *   小问 sub  = 括号或圈码里的小问序号（2）
 *   规范键 key = base + '(sub)'，无小问时就是 base
 */

/** 全角转半角。 */
function toHalfWidth(str) {
  return String(str)
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ');
}

const CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫';

/**
 * 解析题号。
 * @param {String} raw 模型或配置里的题号原文
 * @returns {{base:String, sub:String, key:String, raw:String}}
 */
function parseQid(raw) {
  const original = String(raw === undefined || raw === null ? '' : raw);
  let s = toHalfWidth(original).trim();
  s = s.replace(/^第\s*/, '').replace(/\s*题\s*$/, '');
  s = s.replace(/^[Qq]\s*/, '').replace(/^第\s*/, '');
  s = s.trim();

  // 主号：第一段数字
  const digits = s.match(/\d+/);
  let base = digits ? digits[0] : '';
  if (!base) {
    // 没有数字的题号（如"材料一"）按原文当主号
    base = s.replace(/[^\w一-龥]/g, '');
  }

  // 小问号：括号内数字，或圈码
  let sub = '';
  const bracket = s.match(/^\D*\d+\s*(?:[.、]|题\s*第?)\s*(\d+)(?:问)?$/) || s.match(/[（(\[]\s*(\d+)\s*[)）\]]/);
  if (bracket) {
    sub = String(Number(bracket[1]));
  } else {
    // 圈码：①②③…（注意要逐字符匹配，不能拿整串去 indexOf）
    const idx = s.search(/[①②③④⑤⑥⑦⑧⑨⑩⑪⑫]/);
    if (idx >= 0) sub = String(CIRCLED.indexOf(s.charAt(idx)) + 1);
  }

  return { base, sub, key: base + (sub ? '(' + sub + ')' : ''), raw: original.trim() };
}

/** 归一化题号（返回规范键），用于比较。 */
function normalizeQid(raw) {
  return parseQid(raw).key;
}

/**
 * 建立题号索引。
 * @param {Array<String>} questionIds 规则里配置的题号
 */
function buildQidIndex(questionIds) {
  const exact = new Map();     // 规范键 → 配置题号
  const families = new Map();  // 主号 → [{qid, sub}]
  (questionIds || []).forEach((raw) => {
    const p = parseQid(raw);
    if (!p.base) return;
    const qid = String(raw).trim();
    if (!exact.has(p.key)) exact.set(p.key, qid);
    if (!families.has(p.base)) families.set(p.base, []);
    const fam = families.get(p.base);
    if (!fam.some((x) => x.sub === p.sub)) fam.push({ qid, sub: p.sub });
  });
  return { exact, families };
}

/**
 * 把模型给出的题号匹配到规则里的题号。
 *
 * 匹配顺序：
 *   1) 精确：归一化后完全相同（含"16" 配 "16"、"16(2)" 配 "16（2）"）
 *   2) 族匹配：主号相同即视为同族
 *      · 模型给了小问号、配置里只有主号 → 归主号（mode: family）
 *      · 模型给了小问号、配置里只有别的小问 → 归该族首题并标注（mode: family-sub）
 *      · 模型只给主号、配置里全是小问 → 归该族首题并标注歧义（mode: family-ambiguous）
 *   3) 匹配不上 → 返回 null（交由上层保留为"未归属"，不丢弃）
 *
 * @param {String} modelQid 模型返回的题号
 * @param {Object} index buildQidIndex 的结果
 */
function matchQid(modelQid, index) {
  const p = parseQid(modelQid);
  if (!p.base || !index) return null;

  if (index.exact.has(p.key)) {
    return { qid: index.exact.get(p.key), mode: 'exact', parsed: p };
  }

  const fam = index.families.get(p.base);
  if (fam && fam.length) {
    if (p.sub) {
      const hit = fam.find((x) => x.sub === p.sub);
      if (hit) return { qid: hit.qid, mode: 'exact', parsed: p };
      const parent = fam.find((x) => !x.sub);
      if (parent) return { qid: parent.qid, mode: 'family', parsed: p };
      return { qid: fam[0].qid, mode: 'family-sub', parsed: p };
    }
    const parent = fam.find((x) => !x.sub);
    if (parent) return { qid: parent.qid, mode: 'exact', parsed: p };
    if (fam.length === 1) return { qid: fam[0].qid, mode: 'family', parsed: p };
    return { qid: fam[0].qid, mode: 'family-ambiguous', parsed: p };
  }

  return null;
}

/** 匹配方式的说明文案。 */
const QID_MODE_TEXT = {
  exact: '',
  family: '题号写法不同，已按同一族归并',
  'family-sub': '小问未单独配置，已并入同族题目',
  'family-ambiguous': '同一族配置了多个小问，已并入其中一题，请核对'
};

module.exports = {
  toHalfWidth,
  parseQid,
  normalizeQid,
  buildQidIndex,
  matchQid,
  QID_MODE_TEXT
};
