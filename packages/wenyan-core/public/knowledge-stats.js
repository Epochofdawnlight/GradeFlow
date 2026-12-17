'use strict';
/**
 * 薄弱知识点统计（1.1.6；学情稿 S1 修正口径）：纯本地计算，不调模型、不碰判分。
 *
 * 口径（S1 起）：
 *  1. 只有 primary 参与 got/full/rate/weak 的累加；
 *  2. secondary 只统计"出现次数"和"关联题号清单"（relatedQuestions），
 *     不参与得分率计算、不参与薄弱判定；
 *  3. 分值加权：得分率 = Σ得分 / Σ满分（仅 primary）；
 *  4. 薄弱阈值与最小判定题数可由 opts 覆盖，默认沿用常量；
 *  5. 至少 minQuestions 道 primary 题才判定，否则标「样本不足」，不计入薄弱。
 *
 * 浏览器 / Node 双用，便于单测。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.KnowledgeStats = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const WEAK_THRESHOLD = 0.6;
  const MIN_QUESTIONS = 2;

  /**
   * @param {Array} questions 题目清单，每题 { id, points, knowledgePoints:{primary,secondary} }
   * @param {Array} results 逐题判分结果 [{ qid, score, full }]
   * @param {Object} [opts] { weakThreshold, minQuestions }
   * @returns {Array} 知识点统计 [{ knowledge, role, got, full, count, rate, weak, enough, relatedQuestions }]
   *   role: 'primary'（参与判定）| 'secondary'（仅关联提示）
   *   count：primary 出现次数（用于判定）；relatedCount：primary+secondary 全部出现次数
   */
  function aggregate(questions, results, opts) {
    const list = Array.isArray(questions) ? questions : [];
    const rs = Array.isArray(results) ? results : [];
    const weakThreshold = opts && Number.isFinite(opts.weakThreshold) ? opts.weakThreshold : WEAK_THRESHOLD;
    const minQuestions = opts && Number.isFinite(opts.minQuestions) ? opts.minQuestions : MIN_QUESTIONS;
    const buckets = new Map();

    const ensure = (name) => {
      const key = String(name || '').trim();
      if (!key) return null;
      let b = buckets.get(key);
      if (!b) { b = { knowledge: key, got: 0, full: 0, count: 0, secondaryCount: 0, primary: false, qids: new Set() }; buckets.set(key, b); }
      return b;
    };
    // primary：全额计入得分/满分，并计一次判定题数
    const addPrimary = (name, score, full, qid) => {
      const b = ensure(name);
      if (!b) return;
      b.got += score; b.full += full; b.count += 1; b.primary = true; b.qids.add(qid);
    };
    // secondary：只记出现次数与关联题号，不动 got/full、不置 primary
    const addSecondary = (name, qid) => {
      const b = ensure(name);
      if (!b) return;
      b.secondaryCount += 1; b.qids.add(qid);
    };

    rs.forEach((r) => {
      if (!r) return;
      const qid = String(r.qid ?? '').trim();
      if (!qid) return;
      const q = list.find((x) => x && String(x.id).trim() === qid);
      if (!q) return;
      const kp = q.knowledgePoints || {};
      const score = Number(r.score);
      const full = Number(r.full !== undefined ? r.full : q.points);
      if (!Number.isFinite(score) || !Number.isFinite(full) || full <= 0) return;
      addPrimary(kp.primary, score, full, qid);
      addSecondary(kp.secondary, qid);
    });

    const out = [];
    buckets.forEach((b) => {
      const relatedQuestions = Array.from(b.qids);
      if (b.primary) {
        const rate = b.full > 0 ? b.got / b.full : 0;
        const enough = b.count >= minQuestions;
        out.push({
          knowledge: b.knowledge, role: 'primary',
          got: Math.round(b.got * 1000) / 1000,
          full: Math.round(b.full * 1000) / 1000,
          count: b.count, relatedCount: b.count + b.secondaryCount,
          rate: Math.round(rate * 1000) / 1000,
          enough,
          weak: enough && rate < weakThreshold,
          relatedQuestions
        });
      } else {
        // 纯次要知识点：仅作关联提示，不参与得分率与薄弱判定
        out.push({
          knowledge: b.knowledge, role: 'secondary',
          got: 0, full: 0, count: 0, relatedCount: b.secondaryCount,
          rate: 0, enough: false, weak: false,
          relatedQuestions
        });
      }
    });
    // primary 按得分率升序在前，secondary 关联项排在后面
    out.sort((a, b) => {
      if (a.role !== b.role) return a.role === 'primary' ? -1 : 1;
      if (a.role === 'primary') return a.rate - b.rate || a.knowledge.localeCompare(b.knowledge);
      return b.relatedCount - a.relatedCount || a.knowledge.localeCompare(b.knowledge);
    });
    return out;
  }

  return { aggregate, WEAK_THRESHOLD, MIN_QUESTIONS };
});
