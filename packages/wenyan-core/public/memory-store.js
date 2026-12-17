'use strict';
/**
 * 条目化长期记忆（浏览器 / Node 双用）。
 * 负责旧两段文本迁移、条目规范化、提示词序列化与助手建议的安全应用。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MemoryStore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CATEGORIES = [
    { key: 'habit', label: '阅卷习惯' },
    { key: 'rule', label: '评分口径' },
    { key: 'qid', label: '题号与归类' },
    { key: 'material', label: '材料题口径' },
    { key: 'other', label: '其他' },
    { key: 'unclassified', label: '待归类' }
  ];
  const LABELS = {};
  CATEGORIES.forEach((c) => { LABELS[c.key] = c.label; });
  const ACTIONS = ['add', 'replace', 'disable', 'reclassify'];
  const MAX_ITEMS = 100;
  const MAX_TEXT = 1000;
  const MAX_LEGACY = 4000;
  const MAX_CATEGORIES = 30;
  const MAX_LABEL = 24;
  const CUSTOM_PREFIX = 'custom_';
  const BUILTIN_KEYS = new Set(CATEGORIES.map((c) => c.key));

  function clip(value, max) {
    const s = value === undefined || value === null ? '' : String(value);
    return s.length > max ? s.slice(0, max) : s;
  }

  /**
   * 分类表：内置分类始终存在且可改名，自定义分类可新增 / 改名 / 删除。
   * 分类 key 稳定不变；显示名只存在分类表里，所以改名不需要迁移已有记忆。
   */
  function normalizeCategories(raw) {
    const src = Array.isArray(raw) ? raw : [];
    const byKey = new Map();
    src.forEach((c) => {
      if (!c || typeof c !== 'object') return;
      const key = String(c.key || '').trim().slice(0, 60);
      if (!key) return;
      byKey.set(key, c);
    });

    const out = [];
    const usedLabels = new Set();
    function uniqueLabel(candidate, fallback) {
      let label = clip(String(candidate || '').trim(), MAX_LABEL) || fallback;
      if (usedLabels.has(label)) {
        let i = 2;
        while (usedLabels.has(label + '（' + i + '）') && i < 99) i++;
        label = (label + '（' + i + '）').slice(0, MAX_LABEL);
      }
      usedLabels.add(label);
      return label;
    }

    CATEGORIES.forEach((builtin) => {
      const srcCat = byKey.get(builtin.key);
      out.push({ key: builtin.key, label: uniqueLabel(srcCat && srcCat.label, builtin.label), builtin: true });
    });
    src.forEach((c) => {
      if (!c || typeof c !== 'object') return;
      const key = String(c.key || '').trim().slice(0, 60);
      if (!key || BUILTIN_KEYS.has(key) || key.indexOf(CUSTOM_PREFIX) !== 0) return;
      if (out.some((x) => x.key === key)) return;
      if (out.length >= MAX_CATEGORIES) return;
      out.push({ key, label: uniqueLabel(c.label, '自定义分类'), builtin: false });
    });
    return out;
  }

  function getCategories(memory) {
    return normalizeCategories(memory && memory.categories);
  }

  function categoryLabel(memory, key) {
    const found = getCategories(memory).find((c) => c.key === String(key || '').trim());
    return found ? found.label : (LABELS[key] || '其他');
  }

  /** 同时接受分类 key 与分类显示名；未知值一律落到 other，防止助手编造分类。 */
  function categoryOf(value, memory) {
    const raw = String(value === undefined || value === null ? '' : value).trim();
    if (!raw) return 'other';
    const list = getCategories(memory);
    const byKey = list.find((c) => c.key === raw);
    if (byKey) return byKey.key;
    const byLabel = list.find((c) => c.label === raw);
    return byLabel ? byLabel.key : 'other';
  }

  function categoryCount(memory, key) {
    const items = memory && Array.isArray(memory.items) ? memory.items : [];
    return items.filter((x) => x && x.category === key).length;
  }

  function addCategory(memory, label) {
    if (!memory || typeof memory !== 'object') return null;
    const name = clip(String(label || '').trim(), MAX_LABEL);
    if (!name) return null;
    const list = getCategories(memory);
    if (list.length >= MAX_CATEGORIES || list.some((c) => c.label === name)) return null;
    const key = CUSTOM_PREFIX + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    const cat = { key, label: name, builtin: false };
    list.push(cat);
    memory.categories = list;
    syncLegacy(memory);
    return cat;
  }

  function renameCategory(memory, key, label) {
    if (!memory || typeof memory !== 'object') return null;
    const name = clip(String(label || '').trim(), MAX_LABEL);
    if (!name) return null;
    const list = getCategories(memory);
    const target = list.find((c) => c.key === String(key || '').trim());
    if (!target || list.some((c) => c.key !== target.key && c.label === name)) return null;
    target.label = name;
    memory.categories = list;
    syncLegacy(memory);
    return target;
  }

  function deleteCategory(memory, key) {
    if (!memory || typeof memory !== 'object') return { ok: false, reason: '分类数据不可用' };
    const list = getCategories(memory);
    const target = list.find((c) => c.key === String(key || '').trim());
    if (!target) return { ok: false, reason: '分类不存在' };
    if (target.builtin) return { ok: false, reason: '内置分类不能删除' };
    if (categoryCount(memory, target.key) > 0) return { ok: false, reason: '请先改类' };
    memory.categories = list.filter((c) => c.key !== target.key);
    return { ok: true };
  }

  function makeId() {
    return 'mem-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function makeItem(category, text, source, memory) {
    const now = Date.now();
    return {
      id: makeId(),
      category: categoryOf(category, memory),
      text: clip(text, MAX_TEXT),
      source: String(source || 'manual').slice(0, 20),
      createdAt: now,
      updatedAt: now,
      enabled: true
    };
  }

  function syncLegacy(memory) {
    const items = Array.isArray(memory.items) ? memory.items : [];
    const enabled = items.filter((x) => x && x.enabled !== false && x.text);
    memory.habits = enabled.filter((x) => x.category === 'habit').map((x) => x.text).join('\n').slice(0, MAX_LEGACY);
    const rest = enabled.filter((x) => x.category !== 'habit' && x.category !== 'unclassified');
    const byCategory = {};
    rest.forEach((x) => {
      if (!byCategory[x.category]) byCategory[x.category] = [];
      byCategory[x.category].push(x.text);
    });
    memory.rules = getCategories(memory)
      .filter((c) => c.key !== 'habit' && c.key !== 'unclassified' && byCategory[c.key])
      .map((c) => '【' + c.label + '】\n' + byCategory[c.key].join('\n'))
      .join('\n\n')
      .slice(0, MAX_LEGACY);
    return memory;
  }

  /** 兼容旧 {habits, rules}；旧数据各转成一条初始条目，不丢弃原文。 */
  function normalizeMemory(raw) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const out = { habits: '', rules: '', items: [], categories: normalizeCategories(src.categories) };
    const list = Array.isArray(src.items) ? src.items : [];
    list.forEach((item) => {
      if (!item || typeof item !== 'object') return;
      const text = clip(item.text, MAX_TEXT).trim();
      if (!text) return;
      out.items.push({
        id: String(item.id || makeId()).slice(0, 60),
        category: categoryOf(item.category, out),
        text,
        source: String(item.source || 'manual').slice(0, 20),
        createdAt: Number(item.createdAt) || Date.now(),
        updatedAt: Number(item.updatedAt) || Date.now(),
        enabled: item.enabled !== false
      });
    });
    if (!out.items.length) {
      const habits = clip(src.habits, MAX_LEGACY).trim();
      const rules = clip(src.rules, MAX_LEGACY).trim();
      if (habits) out.items.push(makeItem('habit', habits, 'legacy', out));
      if (rules) out.items.push(makeItem('rule', rules, 'legacy', out));
    }
    if (out.items.length > MAX_ITEMS) out.items = out.items.slice(-MAX_ITEMS);
    return syncLegacy(out);
  }

  function addItem(memory, input) {
    if (!memory || typeof memory !== 'object') return null;
    const text = clip(input && input.text, MAX_TEXT).trim();
    if (!text) return null;
    const rawCategory = String(input && input.category || '').trim();
    const category = rawCategory === 'auto' ? 'unclassified' : categoryOf(rawCategory, memory);
    const item = makeItem(category, text, input && input.source, memory);
    if (!Array.isArray(memory.items)) memory.items = [];
    if (!Array.isArray(memory.categories)) memory.categories = normalizeCategories(null);
    memory.items.push(item);
    while (memory.items.length > MAX_ITEMS) memory.items.shift();
    syncLegacy(memory);
    return item;
  }

  /** 把助手输出统一成安全建议列表。 */
  function normalizeSuggestions(raw, memory) {
    if (!raw || typeof raw !== 'object') return [];
    const out = [];
    if (Array.isArray(raw.suggestions)) {
      raw.suggestions.forEach((s) => {
        if (!s || typeof s !== 'object') return;
        const action = String(s.action || '').trim();
        if (ACTIONS.indexOf(action) < 0) return;
        const category = categoryOf(s.category || 'other', memory);
        if (category === 'unclassified') return; // 待归类只能由用户手动选择，助手不得直接写入
        const item = {
          id: makeId(),
          action,
          category,
          targetId: String(s.targetId || '').slice(0, 60),
          text: clip(s.text, MAX_TEXT).trim(),
          reason: clip(s.reason, 300).trim(),
          source: 'assistant'
        };
        if (action === 'add' || action === 'replace') { if (!item.text) return; }
        out.push(item);
      });
    }
    if (!out.length) {
      ['habits', 'rules'].forEach((key) => {
        const value = raw[key];
        if (value === undefined || value === null) return;
        const text = clip(value, MAX_TEXT).trim();
        if (!text) return;
        out.push({
          id: makeId(),
          action: 'add',
          category: key === 'habits' ? 'habit' : 'rule',
          targetId: '',
          text,
          reason: '助手建议更新' + (key === 'habits' ? '阅卷习惯' : '评分口径'),
          source: 'assistant'
        });
      });
    }
    return out.slice(0, 10);
  }

  /** 采纳一条建议；返回操作说明，未找到目标则返回空串。 */
  function applySuggestion(memory, suggestion) {
    if (!memory || !suggestion || typeof suggestion !== 'object') return '';
    if (!Array.isArray(memory.items)) memory.items = [];
    const items = memory.items;
    const action = String(suggestion.action || '');
    const target = suggestion.targetId ? items.find((x) => x.id === suggestion.targetId) : null;
    const suggestedCategory = String(suggestion.category || '').trim();
    const resolvedCategory = suggestedCategory
      ? categoryOf(suggestedCategory, memory)
      : (target && target.category) || 'other';
    if (resolvedCategory === 'unclassified') return '';
    const label = categoryLabel(memory, resolvedCategory);

    if (action === 'add') {
      addItem(memory, { category: resolvedCategory, text: suggestion.text, source: 'assistant' });
      return '已新增到「' + label + '」';
    }
    if (action === 'replace') {
      if (suggestion.targetId && !target) return '';
      if (target) target.enabled = false;
      const next = addItem(memory, { category: resolvedCategory, text: suggestion.text, source: 'assistant' });
      if (!next) return '';
      return '已替换并归入「' + categoryLabel(memory, next.category) + '」';
    }
    if (action === 'disable') {
      if (!target) return '';
      target.enabled = false;
      target.updatedAt = Date.now();
      syncLegacy(memory);
      return '已停用一条记忆';
    }
    if (action === 'reclassify') {
      if (!target || !suggestedCategory) return '';
      target.category = resolvedCategory;
      target.updatedAt = Date.now();
      syncLegacy(memory);
      return '已归入「' + categoryLabel(memory, target.category) + '」';
    }
    return '';
  }

  /** 给助手看的分类文本；待归类与已停用条目不注入。 */
  function serializeForPrompt(memory) {
    const items = memory && Array.isArray(memory.items) ? memory.items : [];
    const lines = [];
    getCategories(memory).forEach((c) => {
      if (c.key === 'unclassified') return;
      const texts = items.filter((x) => x && x.enabled !== false && x.category === c.key && x.text)
        .slice(0, 20).map((x) => '- ' + x.text + ' [id:' + x.id + ']');
      if (!texts.length) return;
      lines.push('【' + c.label + '】');
      lines.push(texts.join('\n'));
    });
    if (lines.length) return lines.join('\n\n').slice(0, MAX_LEGACY);
    const legacy = memory || {};
    return ['【阅卷习惯】', legacy.habits || '（尚未设置）', '', '【评分口径】', legacy.rules || '（尚未设置）'].join('\n');
  }

  function inferCategory(text, memory) {
    const s = String(text || '');
    const custom = getCategories(memory).filter((c) => !c.builtin && c.label && s.indexOf(c.label) >= 0);
    if (custom.length) return custom[0].key;
    if (/题号|小问|大题|归类|归类|编号/.test(s)) return 'qid';
    if (/材料|照抄|原文|概括/.test(s)) return 'material';
    if (/扣分|扣\d|扣.*分|给分|分值|得分|评分/.test(s)) return 'rule';
    return 'habit';
  }

  return {
    CATEGORIES, LABELS, ACTIONS, MAX_ITEMS, MAX_TEXT, MAX_CATEGORIES, MAX_LABEL,
    normalizeCategories, getCategories, categoryLabel, categoryOf, categoryCount,
    addCategory, renameCategory, deleteCategory,
    normalizeMemory, syncLegacy, addItem, normalizeSuggestions,
    applySuggestion, serializeForPrompt, inferCategory, makeId
  };
});
