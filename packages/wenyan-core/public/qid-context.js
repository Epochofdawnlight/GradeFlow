'use strict';
/**
 * 题号上下文归并（浏览器 / Node 双用）。
 *
 * 输入是按用户框选顺序排列的区域识别结果；输出是带有大题号、来源说明与冲突提示的题目条目。
 * 核心规则：裸小问（（2）/②）不独立成题，继承最近一次明确出现的大题号；
 * 没有上下文时保留为待确认，绝不用裸小问的数字本身冒充大题号。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.QidContext = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫';

  function toHalfWidth(str) {
    return String(str === undefined || str === null ? '' : str)
      .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
      .replace(/\u3000/g, ' ');
  }

  function subFromCircled(s) {
    const idx = s.search(/[①②③④⑤⑥⑦⑧⑨⑩⑪⑫]/);
    return idx < 0 ? '' : String(CIRCLED.indexOf(s.charAt(idx)) + 1);
  }

  function isBareSubQid(raw) {
    const s = toHalfWidth(raw).trim();
    return /^\(\s*(\d+)\s*\)$/.test(s) || /^[①②③④⑤⑥⑦⑧⑨⑩⑪⑫]$/.test(s);
  }

  /** 「共6分」「6分」「分值6」这类是分值说明，不是题号。 */
  function isScoreOnlyText(raw) {
    const s = toHalfWidth(raw).trim();
    return /^(共|合计|满分|本?题)?\s*\d+\s*分$/.test(s) || /^分值\s*\d+$/.test(s);
  }

  /** 剥掉「（7分）」「(6分)」这类跟题号连写的分值尾巴——模型常把「（2）（7分）」整串回传，
   *  不剥会被当成主号 2 撞选择题题号（2026-12-15 实测答题卡「(2)(7分)」栏头）。 */
  function stripScoreTail(s) {
    return String(s || '').replace(/[(（]\s*\d+(?:\.\d+)?\s*分\s*[)）]/g, '').trim();
  }

  /** 解析题号；返回 null 表示不是可用题号（如「材料一」「共6分」）。 */
  function parseQidOrNull(raw) {
    const original = String(raw === undefined || raw === null ? '' : raw);
    const core = stripScoreTail(toHalfWidth(original));
    const s = core
      .trim()
      .replace(/^第\s*/, '')
      .replace(/\s*题\s*$/, '')
      .replace(/^[Qq]\s*/, '')
      .replace(/^第\s*/, '')
      .trim();
    if (!s || isScoreOnlyText(original) || !core) return null;

    if (isBareSubQid(core)) {
      const bare = core;
      const digits = bare.match(/^\(\s*(\d+)\s*\)$/);
      return { base: '', sub: digits ? String(Number(digits[1])) : subFromCircled(bare), bareSub: true };
    }

    const digits = s.match(/\d+/);
    if (!digits) return null;
    const base = digits[0];
    const bracket = s.match(/[(\[]\s*(\d+)\s*[)\]]/);
    const sub = bracket ? String(Number(bracket[1])) : subFromCircled(s);
    return { base, sub, bareSub: false };
  }

  function normalizeBase(raw) {
    const p = parseQidOrNull(raw);
    return p && !p.bareSub && /^\d+$/.test(p.base) ? p.base : '';
  }

  function displayQid(base, sub) {
    if (!base) return '';
    return sub ? base + '（' + sub + '）' : base;
  }

  function normalizeKey(base, sub) {
    if (!base) return '';
    return base + (sub ? '(' + sub + ')' : '');
  }

  /**
   * 按区域顺序归并裸小问。
   * @param {{regionResults: Array<{source:Number, baseHint:String, qids:Array<{raw:String, score:Number|null}>}>}} input
   */
  function resolveQidEntries(input) {
    const regionResults = Array.isArray(input && input.regionResults) ? input.regionResults : [];
    const entries = [];
    const seen = new Set();
    let currentBase = '';
    let currentBaseSrc = 0;

    regionResults.forEach((region, regionIndex) => {
      const hint = normalizeBase(region && region.baseHint);
      if (hint) { currentBase = hint; currentBaseSrc = regionIndex + 1; }
      const qids = Array.isArray(region && region.qids) ? region.qids : [];

      qids.forEach((item) => {
        const raw = String((item && (item.raw !== undefined ? item.raw : item.qid)) || item || '').trim();
        if (!raw) return;
        const p = parseQidOrNull(raw);
        if (!p) return;

        let base = p.base;
        let sub = p.sub;
        let baseSource = p.bareSub ? '' : '识别题号';
        let baseSrcRegion = regionIndex + 1;
        let conflict = '';

        if (p.bareSub) {
          if (!currentBase) {
            entries.push({
              raw,
              base: '',
              sub,
              score: item && typeof item === 'object' ? item.score : null,
              source: regionIndex + 1,
              baseSource: '',
              pending: true,
              isParent: false,
              conflict: ''
            });
            return;
          }
          base = currentBase;
          baseSrcRegion = currentBaseSrc;
          baseSource = hint && currentBase === hint ? '区域指定 ' + base : '继承 ' + base + '（区域 ' + currentBaseSrc + '）';
        } else {
          if (hint && p.base !== hint) {
            conflict = '区域指定 ' + hint + '，但识别到 ' + displayQid(p.base, p.sub);
          }
          currentBase = p.base;
          currentBaseSrc = regionIndex + 1;
          baseSrcRegion = regionIndex + 1;
        }

        const display = displayQid(base, sub);
        const key = normalizeKey(base, sub);
        if (!key) return;
        if (seen.has(key)) return;
        seen.add(key);
        entries.push({
          raw: display,
          base,
          sub,
          score: item && typeof item === 'object' ? item.score : null,
          source: regionIndex + 1,
          baseSource,
          baseSrcRegion,
          pending: false,
          isParent: false,
          conflict
        });
      });
    });

    // 同族一旦出现小问，裸母题只作分组提示，不单独建题
    const basesWithSub = new Set(entries.filter((x) => !x.pending && x.sub).map((x) => x.base));
    entries.forEach((x) => {
      if (!x.pending && !x.sub && basesWithSub.has(x.base)) x.isParent = true;
    });
    return entries;
  }

  return { isBareSubQid, isScoreOnlyText, parseQidOrNull, normalizeBase, displayQid, resolveQidEntries };
});
