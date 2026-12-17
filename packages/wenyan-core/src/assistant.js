'use strict';

/**
 * 文砚阅卷助手：对话式理解阅卷需求，识别消息里的题目材料 / 标准答案 / 要求，
 * 并给出可应用到工具的草稿；同时可提出"阅卷习惯"的更新建议（需用户确认才生效）。
 *
 * 边界：本模块只做「对话 + 结构化抽取 + 记忆更新建议」，不生成评分细则（复用 /api/reference）、
 * 不写题目字段（复用前端应用函数）、不改任何状态。
 */

const { callChat, extractJson, describeJsonFailure, LlmError } = require('./llm');
const { subjectContextLine, ASSISTANT_SUBJECT_NOTE } = require('./prompts');
const MemoryStore = require('../public/memory-store.js');
const { buildQidIndex, matchQid } = require('./qid');

const ASSISTANT_SPLIT_MARKER = '【整段答案拆题模式】';

/**
 * 助手回复解析失败时进对话历史的占位（1.2.28）。
 * 占位要留在界面上让老师知道上一条没接住，但不能再发给模型：
 * 那坨半截 JSON 既占额度，又会诱导模型下一轮照抄同样的坏格式。
 */
const ASSISTANT_UNPARSABLE_REPLY = '（助手未给出可解析的回复，本次没有生成草稿，原因见下方展开）';
// 诊断块的原文预览长度：400 字经常连断点都盖不住，放宽到 1200 便于老师整段复制回来定位。
const ASSISTANT_DIAGNOSTIC_PREVIEW = 1200;
function isUnparsableAssistantReply(content) {
  return String(content || '').indexOf(ASSISTANT_UNPARSABLE_REPLY) === 0;
}

const ASSISTANT_SYSTEM_PROMPT = [
  '你是「文砚阅卷助手」，帮助老师完成答题卡阅卷的配置工作。',
  '你的能力：理解老师的阅卷需求；从老师发送的文字里按具体题号区分「题干/材料」「标准答案」；',
  '在老师明确要求记住某种长期做法时，提出结构化的长期记忆更新建议。',
  '你绝不臆造题目内容；没有明确给出的信息就留空。',
  '回复必须是纯 JSON 对象，直接从 { 开始、以 } 结束，不要 Markdown 代码块或解释文字。',
  '',
  '输出格式：',
  '{',
  '  "reply": "给老师看的自然语言回复",',
  '  "parsed": null 或 {',
  '     "qids": ["16", "17"],',
  '     "materials": {"16": "题干/材料文本（没有就空字符串）"},',
  '     "answers": {"16": "标准答案文本（没有就空字符串）"},',
  '     "visual": {"16": "mixed"}（可选，只在该题含画图作答时给；值只能是 "mixed"）',
  '  },',
  '  "memoryUpdate": null 或 {',
  '     "suggestions": [',
  '       { "action": "add|replace|disable|reclassify",',
  '         "category": "当前长期记忆上下文列出的分类名称或 key",',
  '         "targetId": "已有条目 id（replace/disable/reclassify 时必填）",',
  '         "text": "新增或替换后的记忆文本（add/replace 时必填）",',
  '         "reason": "给老师看的简短理由" }',
  '     ]',
  '  }',
  '}',
  '',
  '规则：',
  '1. 只有当老师消息里确实包含题号 + 材料/答案中的至少一项时，parsed 才非 null；否则为 null；',
  '2. qids 用消息里出现的题号原样写法（如 16、16（1）、17）；',
  '3. 老师只是聊天或提问时，parsed 与 memoryUpdate 都为 null，只在 reply 里回答；',
  '4. 只有老师明确说「以后都这样」「记住」「默认按这个来」等长期意图时，memoryUpdate 才非 null；',
  '5. 长期记忆默认用 add；只有明确指出旧内容不对或重复时，才用 replace / disable；归类错了用 reclassify；',
  '6. category 必须从「可选分类」中选一个，可使用分类名称或括号里的 key；targetId 必须来自下方当前记忆里给出的 id；',
  '7. 不要输出「待归类」条目，也不要删除、覆盖老师没有明确提到的记忆；',
  '8. reply 要简洁、友好、中文，说明你理解了什么、接下来可以做什么；',
  '9. 严禁输出总体要求、总体评分要求或跨题总体细则字段；整卷总体尺度由老师自己在「本次阅卷总体说明」里维护，parsed 只处理具体题号的材料和标准答案。',
  '10. 老师消息以【整段答案拆题模式】开头时，后续内容是一整段带题号的参考答案：只按出现的题号逐题拆成 qids/materials/answers；没有写「题干 / 材料」或「标准答案 / 答案」标签的内容归入该题标准答案；不要把同一段内容复制到所有题号，也不要臆造未给出的题号。',
  '11. 判断题目是否含画图作答：参考答案或题干里出现「如图」「见附图」「装置图」「画出…图」「结构简式」「电子式」「系谱图」「电路图」「受力图」「坐标图/图像」这类线索时，在 parsed.visual 里给该题号填 "mixed"（图文混合）。'
    + '**只允许填 "mixed"**：混合档下文字照常判分、图形另发原图给老师复核，猜错代价小；填成纯图形会让程序忽略学生写的文字，代价大，所以一律不许输出。没有线索就不要给这个键。'
].join('\n');

/** 组装对话消息：把长期记忆作为 system 之外的一条固定上下文注入。 */
function buildAssistantMessages({ memory = {}, history = [], message = '', questions = [], subject = '', stage = '' }) {
  const categories = MemoryStore.getCategories(memory).filter((c) => c.key !== 'unclassified');
  const catLines = categories.length
    ? categories.map((c) => '- ' + c.label + '（key: ' + c.key + '）').join('\n')
    : '- 其他（key: other）';
  const mem = [
    '【当前长期记忆（全局一份，按类别整理；仅启用条目）】',
    MemoryStore.serializeForPrompt(memory),
    '',
    '【可选分类】',
    catLines,
    '说明：每条末尾的 [id:...] 用于在 replace / disable / reclassify 建议中指定目标条目；',
    'memoryUpdate.suggestions[].category 只能使用上面列出的分类名称或 key，未知分类会被程序归到「其他」。'
  ].join('\n');

  const messages = [{ role: 'system', content: ASSISTANT_SYSTEM_PROMPT }];
  messages.push({ role: 'system', content: mem });
  // 试卷批改区当前题号（1.2.1）：模型必须以这份清单为准，清单外的题号会被服务端硬丢弃。
  const qList = Array.isArray(questions) ? questions : [];
  const qIds = qList.map((q) => String((q && q.id) || '').trim()).filter(Boolean);
  messages.push({
    role: 'system',
    content: '【试卷批改区当前题号（硬约束）】\n'
      + (qIds.length
        ? qIds.join('、') + '\n你只能使用上述题号输出 qids / materials / answers；严禁生成清单外的题号，也不要把多出的小问拆成新题。模型返回后程序还会按这份清单逐条校验，清单外的题号会被自动丢弃。'
        : '（当前批改区还没有题目。你可以先整理材料与答案，但写回时需要批改区先有对应题号。）')
  });
  const scopeLine = subjectContextLine({ subject, stage, note: ASSISTANT_SUBJECT_NOTE });
  if (scopeLine) messages.push({ role: 'system', content: scopeLine });

  // 图形作答题（结构式 / 图像 / 电路图 / 系谱图）：助手没有看图能力，
  // 只能负责把可核对的结构要素列成采分点，绝不假装写出可判分的"文字答案"。
  const visualIds = qList.map((q) => (q && q.visual
    ? String(q.id || '').trim() + (q.visual === 'mixed' ? '（图文混合）' : '（纯图形）')
    : '')).filter(Boolean);
  if (visualIds.length) {
    messages.push({
      role: 'system',
      content: '【图形作答题 · 硬约束】\n'
        + '以下题号学生含画图作答：' + visualIds.join('、') + '。\n'
        + '对这些题：answers 里不要试图给出图形答案，只写文字化的结构描述（如「苯环，1 号位连羟基」），'
        + '拿不准就留空；materials / 细则草稿必须给出**可逐项核对、各配分值**的结构要素清单'
        + '（如「环骨架 2 分；键型表意 1 分；取代基位置 2 分；电荷与孤对电子标注 1 分」），'
        + '并明确写出「图形本身需人工核对」。禁止使用「画出正确结构即得满分」这类无法拆分的表述。\n'
        + '标了「图文混合」的题：必须把文字要点（方程式、计算步骤、单位、结论）与图形要素**分成两组分别列分值**，'
        + '两组之和等于该题满分；只写图形要素会把文字部分的分漏掉。'
    });
  }
  const hist = Array.isArray(history) ? history.slice(-20) : [];
  for (const h of hist) {
    if (!h) continue;
    const role = h.role === 'assistant' ? 'assistant' : 'user';
    const content = String(h.content || '').slice(0, 4000);
    if (!content) continue;
    // 解析失败留下的占位不参与上下文（1.2.28）
    if (role === 'assistant' && isUnparsableAssistantReply(content)) continue;
    messages.push({ role, content });
  }
  messages.push({ role: 'user', content: String(message || '').slice(0, 30000) });
  return messages;
}

/**
 * 助手链路专用通道配置。
 * qwen3.8-flash 等混合思考模型默认开启思考，容易把思考文字/示例 JSON 混进 content，
 * 导致助手拿不到 reply。这里只给助手调用默认关闭思考，不碰测试连接与阅卷链路。
 * 用户显式写了 enable_thinking 时尊重其选择；response_format 在部分网关会直接 400，助手链路不使用。
 */
function buildAssistantChannel(channel) {
  const out = Object.assign({}, channel);
  let extra = {};
  if (channel && channel.extraBody) {
    try {
      const parsed = JSON.parse(channel.extraBody);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) extra = Object.assign({}, parsed);
    } catch (_) {
      return out; // 非法 JSON 由 callChat 统一报 CONFIG_INVALID，这里不掩盖
    }
  }
  if (!Object.prototype.hasOwnProperty.call(extra, 'enable_thinking')) extra.enable_thinking = false;
  delete extra.response_format;
  out.extraBody = JSON.stringify(extra);
  return out;
}

/** 解析失败时给老师看的诊断：不含 Key，只给原因、断点位置与原文预览。 */
function diagnoseAssistantFailure(rawText, meta = {}) {
  const d = describeJsonFailure(rawText);
  const reasonText = {
    reasoning_in_content: '模型输出了思考文字而不是 JSON',
    no_json_object: '模型返回了纯文字，未按约定输出 JSON',
    truncated: 'JSON 输出被截断',
    unbalanced_braces: 'JSON 花括号不配对，通常是输出被截断',
    json_parse_failed: '模型输出的 JSON 有一处写法不合语法，程序没能读进来'
  }[d.reason] || d.reason;
  const lines = ['原因：' + reasonText];
  // 「JSON 解析失败」是花括号配平时的兜底值，等于没说；补上 JSON.parse 的真实断点。
  if (d.parseError && d.parseError.position >= 0) {
    lines.push('断点：第 ' + d.parseError.position + ' 个字符附近（' + d.parseError.message + '）');
    if (d.parseError.context) lines.push('断点上下文：' + d.parseError.context);
  }
  if (meta.finishReason) {
    lines.push('结束原因：' + meta.finishReason +
      (meta.finishReason === 'length' ? '（输出被截断，可把「最大 Token」调大）' : ''));
  }
  if (meta.messageKeys) lines.push('返回字段：' + meta.messageKeys);
  if (d.hasFence) lines.push('检测到 Markdown 代码块');
  if (d.reasoningLike) lines.push('内容看起来是模型的思考过程');
  lines.push('原文预览：' + d.preview.slice(0, ASSISTANT_DIAGNOSTIC_PREVIEW));
  return { reason: d.reason, text: lines.join('\n'), preview: d.preview.slice(0, ASSISTANT_DIAGNOSTIC_PREVIEW) };
}

/**
 * 从模型原始返回中提取可读文字，作为「解析不出 JSON 时」的回复兜底。
 *
 * 背景：助手提示词要求模型只输出 JSON，但模型偶尔会直接回纯文字
 * （如「老师好！已为您提取第16、17、18题的题干材料……」）。旧逻辑此时
 * 只显示占位文案「（助手未给出文字回复，请重试）」，把模型真正说的话丢掉，
 * 表现为「助手无法正常回复」。这里解除该限制：模型说了话就把话还给老师，
 * 同时保留诊断块说明「这次没按 JSON 约定返回，材料/草稿未结构化」。
 *
 * 只影响助手回复的展示兜底：parsed / memoryUpdate 仍为 null（无结构化内容可抽取），
 * 诊断信息照常生成；其他模块、配置与阅卷链路不受影响。
 *
 * 1.2.28 补充：模型把坏掉的 JSON 包在 ``` 围栏里返回时，旧逻辑会因为文本
 * 以反引号开头而整坨铺进气泡——老师看到的是一墙代码，而且它还会作为「助手说过的话」
 * 进入下一轮上下文。现在先剥围栏，剥完只剩结构的就不展示，原文交给诊断块的复制按钮。
 */
function replyFromRaw(rawText) {
  let text = String(rawText === undefined || rawText === null ? '' : rawText).trim();
  if (!text) return '';
  // 思考标签已被 stripThinkTags 在 extractJson 内剥离，但原文可能残留未闭合思考块：去掉
  text = text.replace(/<think\b[^>]*>[\s\S]*?(<\/think\s*>|$)/gi, '');
  // 剥掉整段包裹的 Markdown 代码围栏（``` / ```json 与收尾的 ```）
  text = text.replace(/^\s*```[a-zA-Z]*[ \t]*\r?\n?/, '').replace(/\r?\n?\s*```\s*$/, '');
  const cleaned = text.trim();
  if (!cleaned) return '';
  // 纯 JSON 残留（如截断的 {"reply":、围栏内的整份结构）不适合作为回复展示
  if (/^[{[]/.test(cleaned)) return '';
  return cleaned.slice(0, 4000);
}

/* ---------------- 逐字段抢救（1.2.28 第二层兜底） ---------------- */

/** 对抢救出来的字符串做轻量反转义；这是失败路径，宁可少处理也不能抛异常。 */
function softUnescape(v) {
  return String(v === undefined || v === null ? '' : v)
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"');
}

/**
 * 从坏掉的 JSON 文本里抠出一个 "materials"/"answers" 段的键值对。
 * 键的判定要求前一个非空白字符是 { 或 ,（段首也算），且键后紧跟 : 和引号——
 * 正文里的引文（如 建议："渠下民田……"）前面是「：」、后面跟汉字，不会被误认成键。
 * 段末以下一个已知键为界，否则最后一个值会把后面的 answers 段整段吞进来。
 */
const SALVAGE_NEXT_SECTION = { materials: 'answers', answers: 'memoryUpdate' };
function salvageStringMap(text, sectionName) {
  const anchor = new RegExp('"' + sectionName + '"\\s*:\\s*\\{');
  const m = anchor.exec(text);
  const map = {};
  if (!m) return map;
  let rest = text.slice(m.index + m[0].length);
  const nextKey = SALVAGE_NEXT_SECTION[sectionName];
  if (nextKey) {
    // 正常写法是 }\n, "answers"；模型漏掉逗号时只剩 }\n "answers"，两种都要截住，
    // 否则本段最后一条会把下一个段整段吞成自己的值。
    let cut = rest.search(new RegExp(',\\s*"' + nextKey + '"\\s*:'));
    if (cut < 0) cut = rest.search(new RegExp('"\\s*\\}?\\s*"' + nextKey + '"\\s*:\\s*\\{'));
    if (cut > 0) rest = rest.slice(0, cut);
  }
  const hits = [];
  const keyRe = /"([^"\n]{1,24})"\s*:\s*"/g;
  let km;
  while ((km = keyRe.exec(rest)) !== null) {
    let p = km.index - 1;
    while (p >= 0 && /\s/.test(rest.charAt(p))) p--;
    // p < 0 说明这个键紧跟在段的 { 后面，同样是合法键位
    const prev = p < 0 ? '{' : rest.charAt(p);
    if (prev !== '{' && prev !== ',') continue;
    hits.push({ key: km[1], start: km.index, valueStart: km.index + km[0].length });
  }
  for (let i = 0; i < hits.length; i++) {
    const h = hits[i];
    if (Object.prototype.hasOwnProperty.call(map, h.key)) continue; // 同名键保留第一条
    let val;
    if (i + 1 < hits.length) {
      // 取到下一个键之前：依次剥掉条目收尾的引号与分隔逗号（模型常写成全角逗号）
      val = rest.slice(h.valueStart, hits[i + 1].start)
        .replace(/\s+$/, '')
        .replace(/[,,]$/, '')
        .replace(/\s+$/, '')
        .replace(/"$/, '');
    } else {
      const tail = rest.slice(h.valueStart);
      const close = tail.search(/"\s*[,}]/);
      val = close >= 0 ? tail.slice(0, close) : tail;
    }
    val = softUnescape(val).replace(/\s+$/, '');
    if (val.trim()) map[h.key] = val;
  }
  return map;
}

/** 整份 JSON 语法坏掉时的第二层兜底：按 reply / qids / materials / answers 逐段抠。 */
function salvageAssistantFields(text) {
  const raw = String(text === undefined || text === null ? '' : text);
  if (!raw || raw.indexOf('{') < 0) return null;
  let reply = '';
  const replyMatch = /"reply"\s*:\s*"/.exec(raw);
  if (replyMatch) {
    const start = replyMatch.index + replyMatch[0].length;
    const anchors = ['"parsed"', '"memoryUpdate"']
      .map((k) => raw.indexOf(k, start))
      .filter((p) => p > start);
    const end = anchors.length ? Math.min.apply(null, anchors) : raw.length;
    reply = softUnescape(raw.slice(start, end).replace(/[\s,]*"[\s,]*$/, '').replace(/\s+$/, ''));
  }
  const qids = [];
  const qm = /"qids"\s*:\s*\[([\s\S]*?)\]/.exec(raw);
  if (qm) {
    qm[1].split(',').forEach((x) => {
      const v = x.replace(/["\s]/g, '');
      if (v && qids.indexOf(v) < 0) qids.push(v);
    });
  }
  const materials = salvageStringMap(raw, 'materials');
  const answers = salvageStringMap(raw, 'answers');
  if (!reply && !Object.keys(materials).length && !Object.keys(answers).length) return null;
  const losses = [];
  qids.forEach((qid) => {
    if (!materials[qid] && !answers[qid]) {
      losses.push('题号「' + qid + '」的材料与标准答案都没能取出来，请手工填入');
    }
  });
  const hasMap = Object.keys(materials).length > 0 || Object.keys(answers).length > 0 || qids.length > 0;
  return {
    obj: { reply, parsed: hasMap ? { qids, materials, answers } : null },
    losses
  };
}

/**
 * 引号修复后的一致性自检：模型自己在 qids 里列出的题号，
 * materials / answers 却双双缺键——多半是上一个值把这条吞掉了（模型漏了逗号）。
 * 只在确实走修复的返回里检查，正常返回不加提示，免得噪音盖过有用信息。
 */
function repairedQidLosses(structured) {
  if (!structured || !Array.isArray(structured.qids)) return [];
  const out = [];
  structured.qids.forEach((qid) => {
    const hasM = Object.prototype.hasOwnProperty.call(structured.materials || {}, qid);
    const hasA = Object.prototype.hasOwnProperty.call(structured.answers || {}, qid);
    if (!hasM && !hasA) out.push('题号「' + qid + '」的材料与标准答案都没能取出来，请手工填入');
  });
  return out;
}

const ASSISTANT_PREFERRED_KEYS = ['reply', 'parsed', 'memoryUpdate'];

/**
 * 助手对「含画图作答」的猜测归一：只接受 'mixed'，其它值（含 'figure'）一律丢弃。
 * 理由见提示词规则 11——误判成混合只是多看一张图、文字照判；误判成纯图形会把
 * 学生写的方程式与计算过程整个忽略，代价不可接受。
 */
function normalizeVisualSuggestion(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  Object.keys(raw).forEach((k) => {
    const key = String(k || '').trim();
    if (key && String(raw[k] || '').trim().toLowerCase() === 'mixed') out[key] = 'mixed';
  });
  return out;
}

/** 解析助手输出，做容错；助手 JSON 以 reply/parsed/memoryUpdate 为优先键。 */function parseAssistantReply(rawContent, memory = {}, meta = {}) {
  const rawText = String(rawContent === undefined || rawContent === null ? '' : rawContent);
  let parsed = extractJson(rawText, { preferredKeys: ASSISTANT_PREFERRED_KEYS });
  // 第一层（1.2.28）：材料原文里的裸半角引号转义后重解。阅卷链路不走这条。
  let repaired = false;
  if (!parsed || !parsed.reply) {
    const fixed = extractJson(rawText, { preferredKeys: ASSISTANT_PREFERRED_KEYS, repairBareQuotes: true });
    if (fixed && fixed.reply) { parsed = fixed; repaired = true; }
  }
  let losses = [];
  // 第二层（1.2.28）：仍读不进来就逐字段抢救，把「一处坏、整条回复作废」降级为「一处坏、只少一条」。
  if (!parsed || !parsed.reply) {
    const salvaged = salvageAssistantFields(rawText);
    if (salvaged) { parsed = salvaged.obj; losses = salvaged.losses; }
  }
  const hasReply = !!(parsed && parsed.reply);
  // 解析不出 reply 时，把模型原始文字还给老师（解除「只显示占位文案」的限制）；
  // 确实一个字都没有时才回占位文案。
  const reply = hasReply ? String(parsed.reply) : (replyFromRaw(rawText) || ASSISTANT_UNPARSABLE_REPLY);
  let structured = null;
  if (parsed && parsed.parsed && typeof parsed.parsed === 'object') {
    const p = parsed.parsed;
    structured = {
      qids: Array.isArray(p.qids) ? p.qids.map((x) => String(x).trim()).filter(Boolean) : [],
      materials: p.materials && typeof p.materials === 'object' ? p.materials : {},
      answers: p.answers && typeof p.answers === 'object' ? p.answers : {},
      visual: normalizeVisualSuggestion(p.visual)
    };
  }
  if (repaired && structured) losses = losses.concat(repairedQidLosses(structured));
  let memoryUpdate = null;
  if (parsed && parsed.memoryUpdate && typeof parsed.memoryUpdate === 'object') {
    const suggestions = MemoryStore.normalizeSuggestions(parsed.memoryUpdate, memory);
    if (suggestions.length) memoryUpdate = { suggestions };
  }
  return {
    reply,
    parsed: structured,
    memoryUpdate,
    repairedQuotes: !!repaired,
    losses,
    raw: rawText.slice(0, 20000),
    diagnostics: hasReply ? null : diagnoseAssistantFailure(rawText, meta)
  };
}

/**
 * 硬过滤（1.2.1）：助手产出的题号必须与「试卷批改」区已有题目对齐。
 * 用 buildQidIndex + matchQid（与参考答案模块同款口径）；批改区不存在的题号整条丢弃，
 * 其材料/答案/细则一并剔除，绝不因为模型自造题号而在待应用区冒出新题。
 * @returns {{out:Object, dropped:string[]}} out 为过滤后的助手输出（含改写后的 reply）
 */
function filterParsedToQuestions(out, questions) {
  const src = out && typeof out === 'object' ? out : {};
  const parsed = src.parsed && typeof src.parsed === 'object' ? src.parsed : null;
  const list = Array.isArray(questions) ? questions : [];
  if (!parsed) return { out: src, dropped: [] };
  // 题目清单为空时不限制（老师还没配题，允许草稿暂存；写回端另有拦截）。
  if (!list.length) return { out: src, dropped: [] };

  const index = buildQidIndex(list.map((q) => q && q.id));
  const kept = [];
  const dropped = [];
  const materials = {};
  const answers = {};
  const qidNotes = {}; // 1.2.2：family 归并时标注来源题号
  (Array.isArray(parsed.qids) ? parsed.qids : []).forEach((raw) => {
    const qid = String(raw === undefined || raw === null ? '' : raw).trim();
    if (!qid) return;
    const hit = matchQid(qid, index);
    // 1.2.2：exact 与 family 放行（family 归并对象唯一，安全）；
    // family-sub / family-ambiguous 丢弃——多个候选无法确定，硬塞会写错别的题。
    if (!hit || (hit.mode !== 'exact' && hit.mode !== 'family')) { dropped.push(qid); return; }
    const canonical = hit.qid; // 对齐到批改区原样题号
    if (kept.indexOf(canonical) < 0) kept.push(canonical);
    if (hit.mode === 'family' && qid !== canonical) {
      qidNotes[canonical] = '题号「' + qid + '」已归入批改区题号「' + canonical + '」';
    }
    if (Object.prototype.hasOwnProperty.call(parsed.materials || {}, qid)) materials[canonical] = String(parsed.materials[qid]);
    if (Object.prototype.hasOwnProperty.call(parsed.answers || {}, qid)) answers[canonical] = String(parsed.answers[qid]);
  });

  let reply = String(src.reply || '');
  if (dropped.length) {
    const note = '已忽略批改区不存在的题号：' + dropped.join('、') + '。补充漏题请前往「试卷批改」。';
    reply = reply ? (reply + '\n\n' + note) : note;
  }
  return {
    out: Object.assign({}, src, {
      reply,
      parsed: { qids: kept, materials, answers, qidNotes }
    }),
    dropped
  };
}

/** 调用模型完成一次助手对话。 */
async function assistantChat({ channel, memory = {}, history = [], message = '', questions = [], logger = () => {}, subject = '', stage = '' }) {
  if (!channel || channel.channel !== 'custom') {
    throw new LlmError('CONFIG_MISSING', '阅卷助手需要自定义模型接口，请在「全局设置」中配置');
  }
  const text = String(message || '').trim();
  if (!text) throw new LlmError('NO_MESSAGE', '请输入消息内容');
  const messages = buildAssistantMessages({ memory, history, message, questions, subject, stage });
  const assistantChannel = buildAssistantChannel(channel);
  logger('调用模型：阅卷助手对话（默认关闭思考，避免思考文字污染 JSON）');
  const res = await callChat(assistantChannel, messages, {
    timeoutMs: assistantChannel.timeoutMs,
    maxRetries: assistantChannel.maxRetries,
    logger: (m) => logger(m),
    label: '阅卷助手'
  });
  const choice = res.raw && res.raw.choices && res.raw.choices[0];
  const msg = choice && choice.message ? choice.message : {};
  return parseAssistantReply(res.content, memory, {
    finishReason: choice ? choice.finish_reason : '',
    messageKeys: Object.keys(msg).join(',')
  });
}

/**
 * 「整段答案拆题模式」的演示通道版：按行首题号把一整段参考答案切成逐题草稿。
 * 真实模型由 ASSISTANT_SYSTEM_PROMPT 第 10 条约束；这里保证离线演示也能验证同一交互。
 */
function splitWholeReferenceAnswer(message) {
  const text = String(message || '').trim();
  if (text.indexOf(ASSISTANT_SPLIT_MARKER) !== 0) return null;
  const body = text.slice(ASSISTANT_SPLIT_MARKER.length).trim();
  if (!body) return null;

  const circled = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫';
  const headRe = /(?:^|\n)[ \t]*(?:第\s*)?(?:[Qq]\s*)?(\d{1,3})[ \t]*(?:[.、:：][ \t]*)?(?:[（(]\s*(\d{1,2})\s*[)）]|(①|②|③|④|⑤|⑥|⑦|⑧|⑨|⑩|⑪|⑫))?[ \t]*(?:[.、:：][ \t]*)?(?!\d)/g;
  const heads = [];
  const seen = new Set();
  let hm;
  while ((hm = headRe.exec(body)) !== null) {
    let raw = hm[1];
    if (hm[2]) raw += '（' + Number(hm[2]) + '）';
    else if (hm[3]) raw += '（' + (circled.indexOf(hm[3]) + 1) + '）';
    if (seen.has(raw)) continue;
    seen.add(raw);
    let start = hm.index;
    if (body[start] === '\n') start += 1;
    while (start < body.length && /\s/.test(body[start])) start += 1;
    heads.push({ qid: raw, start, contentStart: hm.index + hm[0].length });
  }
  if (!heads.length) return null;

  function labeled(block, labels) {
    const re = /(题干|材料|标准答案|答案)\s*(?:[:：]|是|为)/g;
    const marks = [];
    let lm;
    while ((lm = re.exec(block)) !== null) {
      marks.push({ label: lm[1], start: lm.index, end: lm.index + lm[0].length });
    }
    const idx = marks.findIndex((x) => labels.indexOf(x.label) >= 0);
    if (idx < 0) return '';
    const end = idx + 1 < marks.length ? marks[idx + 1].start : block.length;
    return block.slice(marks[idx].end, end).trim();
  }

  const qids = [];
  const materials = {};
  const answers = {};
  heads.forEach((head, idx) => {
    const nextStart = idx + 1 < heads.length ? heads[idx + 1].start : body.length;
    const block = body.slice(head.contentStart, nextStart).trim();
    const material = labeled(block, ['题干', '材料']);
    const answer = labeled(block, ['标准答案', '答案']) || (!material ? block : '');
    qids.push(head.qid);
    if (material) materials[head.qid] = material;
    if (answer) answers[head.qid] = answer;
  });

  const hasContent = qids.some((qid) => (materials[qid] || answers[qid] || '').trim());
  return hasContent ? { qids, materials, answers } : null;
}

/** 演示通道：给一个确定性的本地回复，便于无 API 时验证流程。 */
function demoAssistantChat({ message = '', memory = {} } = {}) {
  const text = String(message || '');
  const wantsRemember = /记住|以后|默认|长期/.test(text);
  const splitParsed = splitWholeReferenceAnswer(text);

  // 题号：支持 16、16（1）、第17题、Q18、16②；避免把 16（1） 误拆成 16 和 1
  const qids = [];
  const seenQids = new Set();
  const qidRe = /(?:第\s*)?(?:[Qq]\s*)?(\d{1,3})\s*(?:[（(]\s*(\d{1,2})\s*[)）]|(①|②|③|④|⑤|⑥|⑦|⑧|⑨|⑩|⑪|⑫))?/g;
  const circled = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫';
  let m;
  while ((m = qidRe.exec(text)) !== null) {
    let raw = m[1];
    if (m[2]) raw += '（' + Number(m[2]) + '）';
    else if (m[3]) raw += '（' + (circled.indexOf(m[3]) + 1) + '）';
    if (seenQids.has(raw)) continue;
    seenQids.add(raw);
    qids.push(raw);
  }

  // 按标签切分文本：只取具体题号的材料 / 标准答案，不生成总体要求
  const marks = [];
  const labelRe = /(题干|材料|标准答案|答案)\s*(?:[:：]|是|为)/g;
  let lm;
  while ((lm = labelRe.exec(text)) !== null) {
    marks.push({ label: lm[1], start: lm.index, end: lm.index + lm[0].length });
  }
  function valueOf(labels) {
    const idx = marks.findIndex((x) => labels.indexOf(x.label) >= 0);
    if (idx < 0) return '';
    const end = idx + 1 < marks.length ? marks[idx + 1].start : text.length;
    return text.slice(marks[idx].end, end).trim();
  }
  const materials = {};
  const answers = {};
  const materialText = valueOf(['题干', '材料']);
  const answerText = valueOf(['标准答案', '答案']);
  qids.forEach((qid) => {
    if (materialText) materials[qid] = materialText;
    if (answerText) answers[qid] = answerText;
  });

  const hasContent = !!(materialText || answerText);
  const parsed = splitParsed || (qids.length && hasContent ? {
    qids,
    materials,
    answers
  } : null);

  const replyPrefix = splitParsed
    ? '（演示通道）已按整段答案拆题模式处理。'
    : '（演示通道）我已收到你的描述。';
  return {
    reply: replyPrefix + (parsed
      ? '识别到题号 ' + parsed.qids.join('、') + '，已整理成草稿，可点「生成细则」继续。'
      : '可以告诉我题号、材料和标准答案。'),
    parsed,
    memoryUpdate: wantsRemember
      ? { suggestions: [{
        action: 'add',
        category: MemoryStore.inferCategory(text, memory),
        targetId: '',
        text: text.slice(0, 200),
        reason: '根据「记住 / 以后都这样」新增一条长期记忆'
      }] }
      : null,
    raw: '',
    demo: true
  };
}

module.exports = {
  ASSISTANT_SPLIT_MARKER,
  ASSISTANT_UNPARSABLE_REPLY,
  isUnparsableAssistantReply,
  splitWholeReferenceAnswer,
  ASSISTANT_SYSTEM_PROMPT,
  buildAssistantMessages,
  buildAssistantChannel,
  replyFromRaw,
  salvageAssistantFields,
  parseAssistantReply,
  normalizeVisualSuggestion,
  filterParsedToQuestions,
  assistantChat,
  demoAssistantChat
};
