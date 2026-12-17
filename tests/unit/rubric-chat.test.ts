import { describe, expect, it } from 'vitest';
import type { LlmClient } from '@main/llm/llmClient';
import type { ResolvedModelSnapshot } from '@main/llm/types';
import type {
  WenyanAssistantAttachment,
  WenyanExamConfig,
  WenyanRubricChatMessage,
  WenyanRubricChatSuggestion,
} from '@preload/contracts';
import {
  ASSISTANT_MODEL_UNBOUND_MESSAGE,
  buildRubricChatMessages,
  buildRubricChatProjectContext,
  generateRubricChatReply,
  parseRubricChatReply,
  RUBRIC_CHAT_FALLBACK_REPLY,
  RUBRIC_CHAT_LIMITS,
  type RubricChatProjectContext,
} from '@main/wenyan/rubricChat';
import {
  generateReferenceAnswerFromImages,
  resolveReferenceAnswerQuestionLabel,
} from '@main/wenyan/referenceAnswer';

function makeConfig(
  overrides: Partial<WenyanExamConfig> = {},
): WenyanExamConfig {
  return {
    projectId: 'proj-1',
    subject: '数学',
    stage: '高一',
    notes: '写错题号不给分；计算题需写出关键步骤。',
    referenceText: '参考答案原文：第 16 题函数单调性证明……',
    materials: {},
    questions: [
      {
        id: '16',
        label: '函数单调性证明',
        type: 'ai',
        points: 12,
        standard: '任取 x1<x2，作差得 f(x1)-f(x2)<0，故单调递增。',
        rubric: { text: '任取并作差得 2 分；判断符号得 2 分；结论得 2 分。' },
      },
      {
        id: '17',
        label: '数列求和',
        type: 'ai',
        points: 10,
        standard: 'Sn = n(n+1)/2',
        rubric: { text: '公式正确 4 分；代入计算 4 分；结论 2 分。' },
      },
    ],
    confidenceThreshold: 0.75,
    rounding: 0.5,
    ignoreRedInk: false,
    recognitionEngine: 'cloud',
    passMode: 'two-pass',
    updatedAt: null,
    ...overrides,
  };
}

function makeManyQuestionsConfig(count: number): WenyanExamConfig {
  return makeConfig({
    questions: Array.from({ length: count }, (_, index) => ({
      id: String(index + 1),
      label: `题目 ${index + 1}`,
      type: 'ai',
      points: 5,
      standard: `标准答案 ${index + 1}`,
      rubric: { text: `细则 ${index + 1}` },
    })),
  });
}

function makeProjectContext(
  config: WenyanExamConfig = makeConfig(),
): RubricChatProjectContext {
  return buildRubricChatProjectContext({
    project: {
      id: 'proj-1',
      name: '高一数学期中',
      settings: {
        gradingConcurrency: 2,
        defaultImageDetail: 'high',
        scanMarginRatio: 1.25,
        enableScanPostProcess: true,
        skipScanProcessing: false,
        drawRegions: true,
      },
    },
    config,
    omr: {
      enabled: true,
      questionCount: 3,
      optionCount: 4,
      answerKey: '1.A 2.B 3.C',
      scores: [2, 3, 4],
      modes: ['single', 'partial', 'exact'],
      multiMaxSelect: 4,
      wrongPoint: -0.5,
      regions: [{}, {}],
    },
  });
}

function historyMessage(
  id: string,
  role: 'user' | 'assistant',
  content: string,
  suggestions?: WenyanRubricChatSuggestion[],
): WenyanRubricChatMessage {
  return {
    id,
    role,
    content,
    ...(suggestions ? { suggestions } : {}),
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

function contentText(item: { content: unknown }): string {
  if (typeof item.content === 'string') {
    return item.content;
  }
  return JSON.stringify(item.content);
}

/** 从 system prompt 中取出 `当前项目：…` 后的项目上下文 JSON。 */
function extractContextJson(systemContent: string): Record<string, any> {
  const projectLine = systemContent.indexOf('当前项目：');
  expect(projectLine).toBeGreaterThanOrEqual(0);
  const braceStart = systemContent.indexOf('{', projectLine);
  const end = systemContent.indexOf('\n\n【抽样试阅结果', braceStart);
  expect(braceStart).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(braceStart);
  return JSON.parse(systemContent.slice(braceStart, end)) as Record<string, any>;
}

interface CapturedRequest {
  messages: Array<{ role: string; content: unknown }>;
  temperature?: number;
  maxTokens?: number;
  source?: string;
  label?: string;
  paperId?: string | null;
  paperLabel?: string | null;
  questionId?: string | null;
  questionLabel?: string | null;
}

function createFakeClient(content: string) {
  const calls: Array<{ snapshot: unknown; request: CapturedRequest }> = [];
  const llmClient = {
    complete: async (snapshot: unknown, request: CapturedRequest) => {
      calls.push({ snapshot, request });
      return { content, usage: { totalTokens: 123 } };
    },
  } as unknown as LlmClient;
  return { calls, llmClient };
}

const snapshot = {
  role: 'rubric_assistant',
  profile: { supportsVision: false },
} as unknown as ResolvedModelSnapshot;

const visionSnapshot = {
  role: 'rubric_assistant',
  profile: { supportsVision: true },
} as unknown as ResolvedModelSnapshot;

const PNG_1X1_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/**
 * qwen4 真实返回（2026-12-16 实测，节选完整原文）：reply / rubric / reason 里的
 * 英文双引号没有按 JSON 规则转义，直接 JSON.parse 会失败；旧解析器会误判为
 * “残缺 JSON”并回退成“模型没有返回可读的回复，请重试。”。
 */
const QWEN4_BAD_JSON_RAW = String.raw`{"reply":"第 17 题的评分细则整体分值分配合理，但存在以下几个容易争议的地方：\n\n1. **"配方 2 分"表述模糊**：学生可能用公式法（顶点坐标 x = -b/2a）而非配方法求最小值，是否同样给 2 分？建议改为"将 f(x) 化为顶点式 (x-2)²-1 或等价形式得 2 分"，明确接受不同写法。\n\n2. **两个"最小值 -1"的关系未说明**：全局最小值和区间 [0,3] 上的最小值恰好都是 -1（因为顶点 x=2 落在区间内），学生可能只写一个 -1。细则中"最小值 1 分，区间最值各 1 分"容易让阅卷老师困惑——这个 -1 到底算哪个分？建议明确：若两个最小值相同，写出其中一个且说明理由即可得满分。\n\n3. **缺少过程分的边界情况**：如果学生配方正确但计算最大值时出错（如写成 2），是否扣分？建议补充"结果错误但方法正确的酌情扣 1 分"之类的兜底规则。\n\n以下是第 17 题的 rubric 改写稿，供参考。","suggestions":[{"qid":"17","rubric":"① 将 f(x) 化为顶点式 (x-2)²-1（或通过其他正确方法得到等价形式），得 2 分；仅写出展开式未化简不得分。\n② 由顶点式得出函数最小值为 -1，得 1 分。\n③ 在区间 [0,3] 上求出最大值为 f(3)=3，得 1 分。\n④ 在区间 [0,3] 上求出最小值为 -1（顶点 x=2∈[0,3]），得 1 分。若学生将②与④合并书写（只写一个 -1 但说明是全局及区间最小值），视为②④均正确，共得 2 分。\n补充：方法正确但最终数值计算错误，该步最多得一半分（向下取整）。","reason":"原细则"配方 2 分"未覆盖公式法等等价写法；两个最小值 -1 的归属不清，容易漏判或重复扣分；缺少计算错误的兜底规则。改写后每一步得分条件明确、边界情况有约定，便于阅卷老师统一口径。"}]}`;

// ===========================================================================
// 项目上下文 + system prompt
// ===========================================================================

describe('buildRubricChatProjectContext', () => {
  it('构造完整项目上下文：项目/考试配置/题目/材料映射/项目设置/机读摘要', () => {
    const config = makeConfig({ materials: { '16': '阅读材料 A' } });
    const context = makeProjectContext(config);
    expect(context.project).toEqual({ id: 'proj-1', name: '高一数学期中' });
    expect(context.examConfig).toEqual({
      subject: '数学',
      stage: '高一',
      notes: '写错题号不给分；计算题需写出关键步骤。',
      referenceText: '参考答案原文：第 16 题函数单调性证明……',
      confidenceThreshold: 0.75,
      rounding: 0.5,
      ignoreRedInk: false,
      recognitionEngine: 'cloud',
      passMode: 'two-pass',
    });
    expect(context.questions).toEqual([
      {
        id: '16',
        label: '函数单调性证明',
        type: 'ai',
        points: 12,
        standard: '任取 x1<x2，作差得 f(x1)-f(x2)<0，故单调递增。',
        rubric: '任取并作差得 2 分；判断符号得 2 分；结论得 2 分。',
      },
      {
        id: '17',
        label: '数列求和',
        type: 'ai',
        points: 10,
        standard: 'Sn = n(n+1)/2',
        rubric: '公式正确 4 分；代入计算 4 分；结论 2 分。',
      },
    ]);
    expect(context.materials).toEqual({ '16': '阅读材料 A' });
    expect(context.projectSettings).toEqual({
      name: '高一数学期中',
      gradingConcurrency: 2,
      defaultImageDetail: 'high',
      scanMarginRatio: 1.25,
      enableScanPostProcess: true,
      skipScanProcessing: false,
      drawRegions: true,
    });
    expect(context.omrConfig).toEqual({
      enabled: true,
      questionCount: 3,
      optionCount: 4,
      answerKey: '1.A 2.B 3.C',
      scores: [2, 3, 4],
      modes: ['single', 'partial', 'exact'],
      multiMaxSelect: 4,
      wrongPoint: -0.5,
      regionCount: 2,
    });
  });

  it('缺省/越界值退化：默认项目设置与机读；不抛错、不泄漏区域几何', () => {
    const context = buildRubricChatProjectContext({
      config: makeConfig(),
      project: { id: '', name: '  ', settings: { gradingConcurrency: 99 } },
      omr: {
        enabled: false,
        questionCount: 2,
        optionCount: 99,
        scores: [3, -1],
        modes: ['partial', 'bogus'],
        multiMaxSelect: 99,
        wrongPoint: -2.5,
        regions: [{}, {}, {}, {}],
      },
    });
    expect(context.project).toEqual({ id: 'proj-1', name: '' });
    expect(context.projectSettings).toMatchObject({
      name: '',
      // 项目设置按真实值展示（仅兜底）；edits 才做 clamp。
      gradingConcurrency: 99,
      defaultImageDetail: 'high',
      scanMarginRatio: 1,
      enableScanPostProcess: false,
      skipScanProcessing: false,
      drawRegions: false,
    });
    expect(context.omrConfig).toMatchObject({
      questionCount: 2,
      optionCount: 8,
      scores: [3, 2],
      modes: ['partial', 'single'],
      multiMaxSelect: 7,
      wrongPoint: -2.5,
      regionCount: 4,
    });
    expect(context.omrConfig).not.toHaveProperty('regions');
  });
});

describe('buildRubricChatMessages：通用阅卷助手 system prompt', () => {
  it('注入完整项目上下文 JSON（项目名/id、考试配置、题目、材料、项目设置、机读摘要）', () => {
    const config = makeConfig({
      materials: { '16': '阅读材料：函数单调性背景', '17': '' },
      notes: '写错题号不给分；计算题需写出关键步骤。',
      referenceText: '参考答案原文：第 16 题函数单调性证明……',
      questions: [
        {
          id: '16',
          label: '函数单调性证明',
          type: 'ai',
          points: 12,
          standard: '标准答案 16',
          rubric: { text: '细则 16 文本' },
          keywords: ['关键词机密'],
          tolerance: 0.01,
          secretField: 'SHOULD_NOT_LEAK',
        },
        {
          id: '17',
          label: '数列求和',
          type: 'ai',
          points: 10,
          standard: '标准答案 17',
          rubric: { text: '细则 17 文本' },
        },
      ],
    });
    const projectContext = makeProjectContext(config);
    const [system] = buildRubricChatMessages({
      config,
      projectContext,
      history: [],
      message: '帮我看看当前设置是否合理',
    });
    const content = String(system.content);

    expect(system.role).toBe('system');
    expect(content).toContain('你是“阅流阅卷助手”');
    expect(content).toContain('本项目的通用配置 agent');
    expect(content).toContain('【当前项目上下文（JSON，只读参考；字段含义见上）】');
    expect(content).toContain('当前项目：高一数学期中（id: proj-1）');

    const context = extractContextJson(content);
    expect(context.project).toEqual({ id: 'proj-1', name: '高一数学期中' });
    expect(context.examConfig).toEqual({
      subject: '数学',
      stage: '高一',
      notes: '写错题号不给分；计算题需写出关键步骤。',
      referenceText: '参考答案原文：第 16 题函数单调性证明……',
      confidenceThreshold: 0.75,
      rounding: 0.5,
      ignoreRedInk: false,
      recognitionEngine: 'cloud',
      passMode: 'two-pass',
    });
    // 题目只带 id / label / type / points / standard / rubric，不泄露其它字段。
    expect(context.questions).toEqual([
      {
        id: '16',
        label: '函数单调性证明',
        type: 'ai',
        points: 12,
        standard: '标准答案 16',
        rubric: '细则 16 文本',
      },
      {
        id: '17',
        label: '数列求和',
        type: 'ai',
        points: 10,
        standard: '标准答案 17',
        rubric: '细则 17 文本',
      },
    ]);
    expect(context.materials).toEqual({
      '16': '阅读材料：函数单调性背景',
      '17': '',
    });
    expect(context.projectSettings).toEqual({
      name: '高一数学期中',
      gradingConcurrency: 2,
      defaultImageDetail: 'high',
      scanMarginRatio: 1.25,
      enableScanPostProcess: true,
      skipScanProcessing: false,
      drawRegions: true,
    });
    expect(context.omrConfig).toEqual({
      enabled: true,
      questionCount: 3,
      optionCount: 4,
      answerKey: '1.A 2.B 3.C',
      scores: [2, 3, 4],
      modes: ['single', 'partial', 'exact'],
      multiMaxSelect: 4,
      wrongPoint: -0.5,
      regionCount: 2,
    });
    expect(context.omrConfig).not.toHaveProperty('regions');
    expect(context.omrConfig).not.toHaveProperty('layout');
    expect(content).not.toContain('关键词机密');
    expect(content).not.toContain('SHOULD_NOT_LEAK');
    expect(content).not.toContain('tolerance');

    // 通用 agent 的能力/边界/自动执行/输出契约。
    for (const keyword of [
      '【你可以修改的内容】',
      '【你不能通过这些修改的内容】',
      '自动执行规则',
      '系统会自动写入题目并保存',
      '不需要老师逐条确认',
      '老师发来参考答案/答案文本',
      '不要臆造题目内容',
      '不要伪造 edits',
      '一次最多 20 条',
      '控制在 120–350 字',
      'JSON 转义硬性要求',
      '不要直接写英文双引号',
      '必须转义为 \\"',
      '换行请写成 \\n',
      '不要输出尾逗号',
      '如果当前题目列表为空：suggestions 必须为 []',
    ]) {
      expect(content).toContain(keyword);
    }
    // JSON 输出契约的键与关键规则。
    for (const keyword of [
      '"suggestions"',
      '"edits"',
      '"examConfig"',
      '"materials"',
      '"projectSettings"',
      '"omrConfig"',
      '"addQuestions"',
      '"deleteQuestionIds"',
      '"reply"',
      '整表替换',
      '清空用 null',
      '新题请放这里',
      'scores/modes 如提供请给出与 questionCount 对齐的完整数组',
      '禁止出现 regions/layout/locatedBoxes 等几何字段',
      '必须存在于当前 questions',
      'deleteQuestionIds 与 addQuestions 中相同 id',
      '按题号顺序，同一道题最多一条',
    ]) {
      expect(content).toContain(keyword);
    }
    // 不再声称只能改评分细则或不能改分值/题型。
    expect(content).not.toContain('只处理评分细则');
    expect(content).not.toContain('不要修改分值、题型');
    expect(content).not.toContain('文砚评分细则助手');
  });

  it('抽样试阅结果注入 system prompt；未附带时给出占位', () => {
    const config = makeConfig();
    const summary =
      '【试阅 workflow-a · 高一1班 / 张三 / 2026001】总分 3 / 10\n- 第 16 题（题号 16） 1/5｜作答：证明过程不完整｜问题：步骤分不清｜依据：缺少定号步骤';
    const withTrial = buildRubricChatMessages({
      config,
      history: [],
      message: '根据试阅结果改细则',
      trialSummary: summary,
    });
    const systemWith = contentText(withTrial[0]);
    expect(systemWith).toContain(
      '【抽样试阅结果（正式批阅前的试阅，不是最终成绩）】',
    );
    expect(systemWith).toContain('总分 3 / 10');
    expect(systemWith).toContain('步骤分不清');
    expect(systemWith).toContain('重新试阅验证');

    const withoutTrial = buildRubricChatMessages({
      config,
      history: [],
      message: '普通讨论',
    });
    expect(contentText(withoutTrial[0])).toContain('本次未附带试阅结果');
  });

  it('空配置：上下文给出空值/空题目与空映射，不抛错', () => {
    const config = makeConfig({
      subject: '',
      stage: '',
      notes: '',
      referenceText: '',
      questions: [],
      materials: {},
    });
    const [system] = buildRubricChatMessages({
      config,
      history: [],
      message: '帮我看看',
    });
    const content = contentText(system);
    const context = extractContextJson(content);
    expect(context.examConfig.subject).toBe('');
    expect(context.examConfig.stage).toBe('');
    expect(context.examConfig.notes).toBe('');
    expect(context.examConfig.referenceText).toBe('');
    expect(context.questions).toEqual([]);
    expect(context.materials).toEqual({});
    expect(content).toContain('当前项目：（未命名项目）（id: proj-1）');
    expect(content).toContain('（本次未附带试阅结果）');
    expect(content).toContain('如果当前题目列表为空：suggestions 必须为 []');
    expect(content).toContain('"questions": []');
  });

  it('截断参考答案、notes 与超长材料；历史 assistant 回复仍截断', () => {
    const longMaterials: Record<string, string> = {};
    for (let index = 0; index < 40; index += 1) {
      longMaterials[String(index + 1)] = `${'材'.repeat(1000)}MATERIAL_TAIL_${index}`;
    }
    const config = makeConfig({
      notes: `${'注'.repeat(1600)}NOTES_TAIL`,
      referenceText: `${'参'.repeat(6100)}REFERENCE_TAIL`,
      materials: longMaterials,
    });
    const history = [
      historyMessage(
        'h1',
        'assistant',
        `开头标记${'回'.repeat(3000)}ASSISTANT_TAIL`,
      ),
    ];
    const messages = buildRubricChatMessages({
      config,
      history,
      message: '继续',
    });
    const system = contentText(messages[0]);
    const context = extractContextJson(system);

    expect(context.examConfig.notes).toContain('注'.repeat(100));
    expect(context.examConfig.notes).not.toContain('NOTES_TAIL');
    expect(context.examConfig.notes).toContain('已截断');
    expect(context.examConfig.notes.length).toBeLessThan(1700);
    expect(context.examConfig.referenceText).toContain('参'.repeat(100));
    expect(context.examConfig.referenceText).not.toContain('REFERENCE_TAIL');
    expect(context.examConfig.referenceText).toContain('已截断');
    expect(context.examConfig.referenceText.length).toBeLessThan(6200);
    // 材料按总上限平均截断，不会把整份 4 万字材料塞进提示词。
    const materialsJson = JSON.stringify(context.materials);
    expect(materialsJson).not.toContain('MATERIAL_TAIL');
    expect(materialsJson).toContain('已截断');
    expect(materialsJson.length).toBeLessThan(
      RUBRIC_CHAT_LIMITS.contextMaterialsChars + 2000,
    );

    const assistant = messages[1];
    expect(assistant.role).toBe('assistant');
    const assistantText = contentText(assistant);
    expect(assistantText).toContain('开头标记');
    expect(assistantText).not.toContain('ASSISTANT_TAIL');
    expect(assistantText).toContain('已截断');
    expect(assistantText.length).toBeLessThan(2600);
  });

  it('顺序为 system → 历史 → 本次 user；assistant 只回灌 content，不塞 suggestions', () => {
    const history: WenyanRubricChatMessage[] = [
      historyMessage('h1', 'user', '请检查第 16 题。\n重点看步骤分。'),
      historyMessage('h2', 'assistant', '第 16 题的第 2 个采分点表述偏模糊。', [
        {
          qid: '16',
          rubric: 'SUGGESTION_SECRET_RUBRIC',
          reason: 'SUGGESTION_SECRET_REASON',
        },
      ]),
      historyMessage('h3', 'user', '那第 17 题呢？'),
      historyMessage('h4', 'assistant', '第 17 题分值分配基本合理。'),
    ];
    const messages = buildRubricChatMessages({
      config: makeConfig(),
      history,
      message: '帮我改写第 16 题细则',
    });

    expect(messages.map((item) => item.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
    ]);
    expect(messages[1]).toEqual({
      role: 'user',
      content: '请检查第 16 题。\n重点看步骤分。',
    });
    expect(messages[2]).toEqual({
      role: 'assistant',
      content: '第 16 题的第 2 个采分点表述偏模糊。',
    });
    expect(messages[messages.length - 1]).toEqual({
      role: 'user',
      content: '帮我改写第 16 题细则',
    });
    expect(
      messages.some((item) => contentText(item).includes('SUGGESTION_SECRET')),
    ).toBe(false);
  });

  it('只注入最近 12 条历史消息', () => {
    const history: WenyanRubricChatMessage[] = Array.from(
      { length: 20 },
      (_, index) => ({
        id: `m${index}`,
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `历史消息 ${index}`,
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    const messages = buildRubricChatMessages({
      config: makeConfig(),
      history,
      message: '现在的问题',
    });
    const conversation = messages.slice(1);

    expect(RUBRIC_CHAT_LIMITS.historyMessages).toBe(12);
    expect(conversation).toHaveLength(13);
    expect(conversation[0]).toEqual({ role: 'user', content: '历史消息 8' });
    expect(conversation[10]).toEqual({ role: 'user', content: '历史消息 18' });
    expect(conversation[11]).toEqual({
      role: 'assistant',
      content: '历史消息 19',
    });
    expect(conversation[12]).toEqual({ role: 'user', content: '现在的问题' });
    expect(messages.some((item) => contentText(item) === '历史消息 7')).toBe(
      false,
    );
  });
});

describe('阅卷助手：长期阅卷记忆前缀仍最前', () => {
  const config = makeConfig();
  const MEMORY_PREFIX = [
    '【教师长期阅卷习惯 · 长期记忆（长期有效，Markdown 文档）】',
    '以下是老师长期积累的阅卷习惯与评分口径（可复用前缀，在每次阅卷、评分细则讨论与参考答案生成中生效）；若与当次题目的标准答案或评分细则明确冲突，以题目评分细则为准。',
    '## 文档 1：历史题扣分习惯\n历史大题只写关键词、未结合材料分析的，最多给一半分。',
    '【长期记忆结束】',
  ].join('\n\n');

  it('teacherMemoryPrefix 放在 system 最前（在“你是阅流阅卷助手”之前），trialSummary 与上下文仍注入', () => {
    const summary =
      '【试阅 workflow-a · 高一1班 / 张三 / 2026001】总分 3 / 10\n- 第 16 题（题号 16） 1/5｜作答：证明过程不完整｜问题：步骤分不清';
    const projectContext = makeProjectContext(config);
    const withMemory = buildRubricChatMessages({
      config,
      projectContext,
      history: [],
      message: '按参考答案更新全部题目的评分细则',
      teacherMemoryPrefix: MEMORY_PREFIX,
      trialSummary: summary,
    });
    const content = contentText(withMemory[0]);
    expect(withMemory[0].role).toBe('system');
    expect(content.startsWith(MEMORY_PREFIX)).toBe(true);
    expect(content.indexOf(MEMORY_PREFIX)).toBe(0);
    // 前缀在最前；随后是角色/规则（“你是阅流阅卷助手”），再到项目上下文/试阅/输出格式。
    expect(content.indexOf('你是“阅流阅卷助手”')).toBeGreaterThan(
      content.indexOf('【长期记忆结束】'),
    );
    expect(content).toContain(`${MEMORY_PREFIX}\n\n你是“阅流阅卷助手”`);
    expect(content.indexOf('历史大题只写关键词')).toBeLessThan(
      content.indexOf('你是“阅流阅卷助手”'),
    );
    // trialSummary 仍完整注入（位于项目上下文/规则之后）。
    expect(content).toContain(
      '【抽样试阅结果（正式批阅前的试阅，不是最终成绩）】',
    );
    expect(content).toContain('总分 3 / 10');
    expect(content).toContain('步骤分不清');
    expect(content.indexOf('【抽样试阅结果')).toBeGreaterThan(
      content.indexOf('你是“阅流阅卷助手”'),
    );
    // 项目上下文不丢。
    expect(content).toContain('当前项目：高一数学期中（id: proj-1）');
    expect(extractContextJson(content).questions).toHaveLength(2);
    // 前缀不进 user 消息。
    expect(withMemory[withMemory.length - 1]).toEqual({
      role: 'user',
      content: '按参考答案更新全部题目的评分细则',
    });
    // 历史仍在前缀之后、user 之前。
    const withHistory = buildRubricChatMessages({
      config,
      history: [historyMessage('h1', 'assistant', '上一轮回复')],
      message: '继续',
      teacherMemoryPrefix: MEMORY_PREFIX,
    });
    expect(withHistory.map((item) => item.role)).toEqual([
      'system',
      'assistant',
      'user',
    ]);
    expect(contentText(withHistory[1])).toBe('上一轮回复');
  });

  it('无前缀 / 空白前缀时 system prompt 与无前缀版逐字一致', () => {
    const config = makeConfig();
    const base = buildRubricChatMessages({
      config,
      history: [],
      message: '这份细则有哪些容易争议的地方？',
    });
    const baseContent = contentText(base[0]);
    expect(baseContent.startsWith('你是“阅流阅卷助手”')).toBe(true);
    expect(baseContent).not.toContain('教师长期阅卷习惯');
    expect(baseContent).not.toContain('【长期记忆结束】');

    const blank = buildRubricChatMessages({
      config,
      history: [],
      message: '这份细则有哪些容易争议的地方？',
      teacherMemoryPrefix: '   \n\t ',
    });
    expect(contentText(blank[0])).toBe(baseContent);

    const withEmpty = buildRubricChatMessages({
      config,
      history: [],
      message: '这份细则有哪些容易争议的地方？',
      teacherMemoryPrefix: '',
    });
    expect(contentText(withEmpty[0])).toBe(baseContent);
  });
});

// ===========================================================================
// parseRubricChatReply：基础容错与 suggestions
// ===========================================================================

describe('parseRubricChatReply：基础 JSON / 容错', () => {
  const config = makeConfig({
    questions: [
      {
        id: '16',
        label: '函数单调性证明',
        type: 'ai',
        points: 12,
        standard: '标准答案 16',
        rubric: { text: '细则 16' },
      },
      {
        id: '17',
        label: '数列求和',
        type: 'ai',
        points: 10,
        standard: '标准答案 17',
        rubric: { text: '细则 17' },
      },
      {
        id: '16(1)',
        label: '第 16 题第 1 问',
        type: 'ai',
        points: 6,
        standard: '标准答案 16(1)',
        rubric: { text: '细则 16(1)' },
      },
    ],
  });

  it('直接 JSON：trim reply 与建议字段（label/type/points/standard/rubric/reason），忽略未知字段', () => {
    const raw = JSON.stringify({
      reply: ' 第 16 题整体可判，但第 2 个采分点偏模糊。 ',
      suggestions: [
        {
          qid: '16',
          label: ' 新标题 ',
          type: 'exact',
          points: 15,
          standard: ' 新标准答案 ',
          rubric: ' 写出定义得 2 分；判断符号得 2 分。 ',
          reason: ' 原细则缺少步骤分。 ',
          secretField: 'SHOULD_NOT_LEAK',
          unknownNested: { a: 1 },
        },
      ],
    });
    const result = parseRubricChatReply(raw, config);

    expect(result).toEqual({
      reply: '第 16 题整体可判，但第 2 个采分点偏模糊。',
      suggestions: [
        {
          qid: '16',
          label: '新标题',
          type: 'exact',
          points: 15,
          standard: '新标准答案',
          rubric: '写出定义得 2 分；判断符号得 2 分。',
          reason: '原细则缺少步骤分。',
        },
      ],
      edits: null,
    });
    expect(result.suggestions[0]).not.toHaveProperty('secretField');
  });

  it('剥离 ```json 围栏后解析', () => {
    const raw = [
      '```json',
      JSON.stringify({
        reply: '围栏 JSON 也能解析。',
        suggestions: [{ qid: '16', rubric: '新细则' }],
      }),
      '```',
    ].join('\n');
    expect(parseRubricChatReply(raw, config)).toEqual({
      reply: '围栏 JSON 也能解析。',
      suggestions: [{ qid: '16', rubric: '新细则' }],
      edits: null,
    });
  });

  it('容忍 JSON 前后的解释文字', () => {
    const raw = `好的，我先分析一下。\n${JSON.stringify({
      reply: '建议第 16 题补充步骤分。',
      suggestions: [{ qid: '16', rubric: '写出定义 2 分。' }],
    })}\n以上供参考。`;
    expect(parseRubricChatReply(raw, config)).toEqual({
      reply: '建议第 16 题补充步骤分。',
      suggestions: [{ qid: '16', rubric: '写出定义 2 分。' }],
      edits: null,
    });
  });

  it('reply 内含花括号/引号且尾部还有花括号时仍能提取正确 JSON', () => {
    const payload = {
      reply:
        '学生写 {x|x>0} 或 "x>0" 都可；注意反斜杠 \\ 与右花括号 } 的情况。',
      suggestions: [{ qid: '16', rubric: '细节补充' }],
    };
    const raw = `分析如下：${JSON.stringify(payload)} 补充说明：{备注}`;
    expect(parseRubricChatReply(raw, config)).toEqual({
      reply: payload.reply,
      suggestions: [{ qid: '16', rubric: '细节补充' }],
      edits: null,
    });
  });

  it('题号规范化：第 16 题 / 17. / 第16题（1） 均回填为题目原始 id', () => {
    const raw = JSON.stringify({
      reply: '题号规范化测试',
      suggestions: [
        { qid: '第 16 题', rubric: 'A' },
        { qid: '17.', standard: 'B' },
        { qid: '第16题（1）', rubric: 'C' },
      ],
    });
    expect(parseRubricChatReply(raw, config).suggestions).toEqual([
      { qid: '16', rubric: 'A' },
      { qid: '17', standard: 'B' },
      { qid: '16(1)', rubric: 'C' },
    ]);
  });

  it('数字题号与全角题号都可匹配', () => {
    const raw = JSON.stringify({
      reply: '数字与全角题号',
      suggestions: [
        { qid: 16, rubric: '数字题号' },
        { qid: '１７', standard: '全角题号' },
      ],
    });
    expect(parseRubricChatReply(raw, config).suggestions).toEqual([
      { qid: '16', rubric: '数字题号' },
      { qid: '17', standard: '全角题号' },
    ]);
  });

  it('拒绝未知题号，同一题号只保留第一条有效建议', () => {
    const raw = JSON.stringify({
      reply: '只保留有效题号',
      suggestions: [
        { qid: '99', rubric: '未知题号' },
        { qid: '第 16 题', rubric: '第一版' },
        { qid: '16', rubric: '第二版', standard: '不应出现' },
        { qid: '16(2)', rubric: '不存在的子题' },
        { qid: '17', rubric: '第 17 题' },
      ],
    });
    const result = parseRubricChatReply(raw, config);
    expect(result.suggestions).toEqual([
      { qid: '16', rubric: '第一版' },
      { qid: '17', rubric: '第 17 题' },
    ]);
    expect(result.edits).toBeNull();
  });

  it('容忍非法 suggestions：过滤空项/坏题号/空内容，至少一个修改字段有效才保留', () => {
    const raw = JSON.stringify({
      reply: '容错测试',
      suggestions: [
        null,
        'not-an-object',
        42,
        [],
        { rubric: '缺少题号' },
        { qid: { nested: true }, rubric: '题号是对象' },
        { qid: '16', reason: '只有理由' },
        { qid: '16', standard: '   ', rubric: '' },
        { qid: '16', type: '不存在的题型', points: -5 },
        { qid: '16', standard: '有效标准答案' },
        { qid: '17', rubric: '有效细则', reason: '  ' },
        { qid: '17', rubric: '重复题号' },
      ],
    });
    const result = parseRubricChatReply(raw, config);
    expect(result.reply).toBe('容错测试');
    expect(result.suggestions).toEqual([
      { qid: '16', standard: '有效标准答案' },
      { qid: '17', rubric: '有效细则' },
    ]);
    expect('reason' in result.suggestions[0]).toBe(false);
    expect('rubric' in result.suggestions[0]).toBe(false);
    expect('standard' in result.suggestions[1]).toBe(false);
    expect('reason' in result.suggestions[1]).toBe(false);
  });

  it('suggestions 非数组或缺失时回退为空数组，仍保留 reply', () => {
    expect(
      parseRubricChatReply(JSON.stringify({ reply: '只有回复' }), config),
    ).toEqual({ reply: '只有回复', suggestions: [], edits: null });
    expect(
      parseRubricChatReply(
        JSON.stringify({ reply: '建议字段类型错误', suggestions: 'oops' }),
        config,
      ),
    ).toEqual({ reply: '建议字段类型错误', suggestions: [], edits: null });
    expect(
      parseRubricChatReply(
        JSON.stringify({ reply: '建议项是对象', suggestions: { qid: '16' } }),
        config,
      ),
    ).toEqual({ reply: '建议项是对象', suggestions: [], edits: null });
  });

  it('数值型 standard/rubric 转成字符串；rubric 兼容 {text}', () => {
    const raw = JSON.stringify({
      reply: '数值答案',
      suggestions: [
        { qid: '17', standard: 42, rubric: 0 },
        { qid: '16', rubric: { text: '对象里的细则' }, label: 123 },
      ],
    });
    expect(parseRubricChatReply(raw, config).suggestions).toEqual([
      { qid: '17', standard: '42', rubric: '0' },
      { qid: '16', label: '123', rubric: '对象里的细则' },
    ]);
  });

  it('一次最多保留 20 条建议（支持一次改多题）', () => {
    const many = makeManyQuestionsConfig(24);
    const raw = JSON.stringify({
      reply: '多条建议',
      suggestions: Array.from({ length: 24 }, (_, index) => ({
        qid: String(index + 1),
        rubric: `细则 ${index + 1}`,
      })),
    });
    const result = parseRubricChatReply(raw, many);
    expect(RUBRIC_CHAT_LIMITS.maxSuggestions).toBe(20);
    expect(result.suggestions).toHaveLength(RUBRIC_CHAT_LIMITS.maxSuggestions);
    expect(result.suggestions.map((item) => item.qid)).toEqual(
      Array.from({ length: 20 }, (_, index) => String(index + 1)),
    );
  });

  it('非 JSON 回退：纯文本原样作为 reply，suggestions 为空、edits 为 null', () => {
    const raw = '这份细则整体清晰，但第 16 题的步骤分可以再细化。';
    expect(parseRubricChatReply(raw, config)).toEqual({
      reply: raw,
      suggestions: [],
      edits: null,
    });
  });

  it('非 JSON 回退：Markdown 代码围栏会被剥离', () => {
    const raw = ['```markdown', '## 分析', '- 第 16 题步骤分偏少。', '```'].join(
      '\n',
    );
    expect(parseRubricChatReply(raw, config)).toEqual({
      reply: '## 分析\n- 第 16 题步骤分偏少。',
      suggestions: [],
      edits: null,
    });
  });

  it('空输出 / 空 reply / 无法救出的残缺 JSON 回退到友好提示且不抛错', () => {
    for (const raw of ['', '   \n  ', null as unknown as string, '{}']) {
      expect(parseRubricChatReply(raw, config)).toEqual({
        reply: RUBRIC_CHAT_FALLBACK_REPLY,
        suggestions: [],
        edits: null,
      });
    }
    expect(
      parseRubricChatReply(JSON.stringify({ reply: '   ' }), config),
    ).toEqual({
      reply: RUBRIC_CHAT_FALLBACK_REPLY,
      suggestions: [],
      edits: null,
    });
    // 残缺到连 reply 都救不出来：不把残缺 JSON 原文展示给老师。
    for (const raw of ['{', '{"reply":', '{not json at all']) {
      expect(parseRubricChatReply(raw, config)).toEqual({
        reply: RUBRIC_CHAT_FALLBACK_REPLY,
        suggestions: [],
        edits: null,
      });
    }
  });

  it('截断 JSON：能救出 reply（suggestions 为空、edits 为 null），不丢可读中文回复', () => {
    expect(
      parseRubricChatReply('{"reply":"分析到一半，建议第 16 题', config),
    ).toEqual({
      reply: '分析到一半，建议第 16 题',
      suggestions: [],
      edits: null,
    });
    expect(
      parseRubricChatReply(
        '{"reply":"分析如下","suggestions":[{"qid":"16","rubric":"还没写完',
        config,
      ),
    ).toEqual({ reply: '分析如下', suggestions: [], edits: null });
    const raw =
      '{"reply":"第 16 题建议补充步骤分，并明确判断对象。","suggestions":[{"qid":"16","rubric":"① 任取';
    expect(parseRubricChatReply(raw, config)).toEqual({
      reply: '第 16 题建议补充步骤分，并明确判断对象。',
      suggestions: [],
      edits: null,
    });
  });

  it('真实坏格式（qwen4 实测）：字符串内英文双引号未转义也能解析 reply 与 suggestions', () => {
    const result = parseRubricChatReply(QWEN4_BAD_JSON_RAW, config);
    expect(result.reply).not.toBe(RUBRIC_CHAT_FALLBACK_REPLY);
    expect(result.reply).toContain('**"配方 2 分"表述模糊**');
    expect(result.reply).toContain('以下是第 17 题的 rubric 改写稿');
    expect(result.suggestions).toHaveLength(1);
    expect(result.suggestions[0].qid).toBe('17');
    expect(result.suggestions[0].standard).toBeUndefined();
    expect(result.suggestions[0].rubric).toContain(
      '④ 在区间 [0,3] 上求出最小值为 -1',
    );
    expect(result.suggestions[0].reason).toContain('原细则"配方 2 分"未覆盖');
    expect(result.edits).toBeNull();
  });

  it('坏格式：字符串内裸换行/制表符 + 尾逗号 + 未转义英文引号', () => {
    const raw =
      '{"reply":"第一行\n第二行 "配方 2 分" 不够清楚\t请确认","suggestions":[{"qid":"16","rubric":"① 写"顶点式"得 2 分；\n② 结论得 1 分",},],}';
    const result = parseRubricChatReply(raw, config);
    expect(result.reply).toBe('第一行\n第二行 "配方 2 分" 不够清楚\t请确认');
    expect(result.suggestions).toEqual([
      { qid: '16', rubric: '① 写"顶点式"得 2 分；\n② 结论得 1 分' },
    ]);
    expect(result.edits).toBeNull();
  });

  it('坏格式：正文里的引号列举（"a", "b"）不会被误判为结构闭合', () => {
    const raw =
      '{"reply":"他写了"配方", "最小值" 两处，注意区分","suggestions":[]}';
    expect(parseRubricChatReply(raw, config)).toEqual({
      reply: '他写了"配方", "最小值" 两处，注意区分',
      suggestions: [],
      edits: null,
    });
  });

  it('坏格式：中文弯引号被当作 JSON 结构引号', () => {
    const raw =
      '{“reply”:“建议第 16 题补充定义域约定”,“suggestions”:[{“qid”:“16”,“rubric”:“写“顶点式”得 2 分”}]}';
    const result = parseRubricChatReply(raw, config);
    expect(result.reply).toBe('建议第 16 题补充定义域约定');
    expect(result.suggestions).toEqual([
      { qid: '16', rubric: '写"顶点式"得 2 分' },
    ]);
  });

  it('坏格式：LaTeX 单反斜杠不被当成 JSON 控制字符', () => {
    const raw =
      '{"reply":"注意 \\frac{1}{2}、\\underline{x} 与 \\neq 0 的写法","suggestions":[]}';
    expect(parseRubricChatReply(raw, config).reply).toBe(
      '注意 \\frac{1}{2}、\\underline{x} 与 \\neq 0 的写法',
    );
  });

  it('坏格式：JSON 前后带解释文字且字符串内有未转义引号', () => {
    const raw = `好的，分析如下：\n{"reply":"第 16 题写"配方"不够清楚，建议改为"写出顶点式"。","suggestions":[{"qid":"16","rubric":"改为"写出顶点式"得 2 分。"}]}\n希望有帮助。`;
    const result = parseRubricChatReply(raw, config);
    expect(result.reply).toBe(
      '第 16 题写"配方"不够清楚，建议改为"写出顶点式"。',
    );
    expect(result.suggestions).toEqual([
      { qid: '16', rubric: '改为"写出顶点式"得 2 分。' },
    ]);
  });

  it('二次转义的换行（字面量 \\n）还原为真实换行，保留 \\neq 等 LaTeX', () => {
    const raw = JSON.stringify({
      reply: '第一行\\n第二行，注意 \\neq 0 的写法',
      suggestions: [
        {
          qid: '16',
          rubric: '① 任取\\n② 作差\\n③ 注意 \\neq 0',
          reason: '换行被二次转义',
        },
      ],
    });
    const result = parseRubricChatReply(raw, config);
    expect(result.reply).toBe('第一行\n第二行，注意 \\neq 0 的写法');
    expect(result.suggestions).toEqual([
      {
        qid: '16',
        rubric: '① 任取\n② 作差\n③ 注意 \\neq 0',
        reason: '换行被二次转义',
      },
    ]);
  });

  it('reply 为空但 suggestions 有效时保留建议并给出回退提示', () => {
    const raw = JSON.stringify({
      reply: '   ',
      suggestions: [{ qid: '16', rubric: '建议细则' }],
    });
    expect(parseRubricChatReply(raw, config)).toEqual({
      reply: RUBRIC_CHAT_FALLBACK_REPLY,
      suggestions: [{ qid: '16', rubric: '建议细则' }],
      edits: null,
    });
  });

  it('题号无效时清空建议但保留 reply', () => {
    const raw = JSON.stringify({
      reply: '只讨论，不建议改题。',
      suggestions: [{ qid: '不存在', rubric: '不应保留' }],
    });
    expect(parseRubricChatReply(raw, config)).toEqual({
      reply: '只讨论，不建议改题。',
      suggestions: [],
      edits: null,
    });
  });
});

// ===========================================================================
// parseRubricChatReply：edits 白名单校验
// ===========================================================================

describe('parseRubricChatReply：通用 edits 解析与校验', () => {
  const config = makeConfig({
    questions: [
      {
        id: '16',
        label: '函数单调性证明',
        type: 'ai',
        points: 12,
        standard: '标准答案 16',
        rubric: { text: '细则 16' },
      },
      {
        id: '17',
        label: '数列求和',
        type: 'ai',
        points: 10,
        standard: '标准答案 17',
        rubric: { text: '细则 17' },
      },
      {
        id: '18',
        label: '立体几何',
        type: 'ai',
        points: 12,
        standard: '标准答案 18',
        rubric: { text: '细则 18' },
      },
      {
        id: '16(1)',
        label: '第 16 题第 1 问',
        type: 'ai',
        points: 6,
        standard: '标准答案 16(1)',
        rubric: { text: '细则 16(1)' },
      },
    ],
  });

  it('完整 edits：白名单字段保留，未知键/未知字段/几何字段/非法值被剥离', () => {
    const raw = JSON.stringify({
      reply: '已按要求修改项目设置并新增一道题。',
      suggestions: [
        {
          qid: '16',
          label: '新标题',
          type: 'exact',
          points: 15,
          rubric: '新细则',
        },
      ],
      edits: {
        examConfig: {
          subject: ' 物理 ',
          stage: '高二',
          notes: '新备注',
          referenceText: '新参考答案',
          confidenceThreshold: 0.8,
          rounding: 0.5,
          ignoreRedInk: true,
          recognitionEngine: 'local',
          passMode: 'single',
          unknownKey: 'x',
          questions: [],
          materials: {},
        },
        materials: {
          '16': ' 材料 A ',
          '17': 3,
          18: true,
          bad: { nested: true },
        },
        projectSettings: {
          name: ' 新项目名 ',
          gradingConcurrency: 3,
          defaultImageDetail: 'auto',
          scanMarginRatio: 1.5,
          enableScanPostProcess: true,
          skipScanProcessing: true,
          drawRegions: true,
          studentRoster: 'hack',
          analytics: { passLine: 0.9 },
        },
        omrConfig: {
          enabled: true,
          questionCount: 4,
          optionCount: 5,
          answerKey: ' 1.A 2.B 3.C 4.D ',
          scores: [2, 3, 4, 5],
          modes: ['single', 'partial', 'exact', 'single'],
          multiMaxSelect: 5,
          wrongPoint: -0.5,
          regions: [{ x: 0, y: 0 }],
          layout: { columns: 9 },
          ruleOverrides: [],
        },
        addQuestions: [
          {
            id: '40',
            label: '新题',
            type: 'ai',
            points: 8,
            standard: '测试答案',
            rubric: '答出测试答案得 8 分',
          },
        ],
        deleteQuestionIds: ['17', '不存在'],
        roster: [],
      },
    });
    const result = parseRubricChatReply(raw, config);
    expect(result.reply).toBe('已按要求修改项目设置并新增一道题。');
    expect(result.suggestions).toEqual([
      {
        qid: '16',
        label: '新标题',
        type: 'exact',
        points: 15,
        rubric: '新细则',
      },
    ]);
    expect(result.edits).toEqual({
      examConfig: {
        subject: '物理',
        stage: '高二',
        notes: '新备注',
        referenceText: '新参考答案',
        confidenceThreshold: 0.8,
        rounding: 0.5,
        ignoreRedInk: true,
        recognitionEngine: 'local',
        passMode: 'single',
      },
      materials: { '16': '材料 A', '17': 3, '18': true },
      projectSettings: {
        name: '新项目名',
        gradingConcurrency: 3,
        defaultImageDetail: 'auto',
        scanMarginRatio: 1.5,
        enableScanPostProcess: true,
        skipScanProcessing: true,
        drawRegions: true,
      },
      omrConfig: {
        enabled: true,
        questionCount: 4,
        optionCount: 5,
        answerKey: '1.A 2.B 3.C 4.D',
        scores: [2, 3, 4, 5],
        modes: ['single', 'partial', 'exact', 'single'],
        multiMaxSelect: 5,
        wrongPoint: -0.5,
      },
      addQuestions: [
        {
          id: '40',
          label: '新题',
          type: 'ai',
          points: 8,
          standard: '测试答案',
          rubric: '答出测试答案得 8 分',
        },
      ],
      deleteQuestionIds: ['17'],
    });
    // 白名单外字段不出现。
    expect(result.edits).not.toHaveProperty('roster');
    expect(result.edits?.examConfig).not.toHaveProperty('unknownKey');
    expect(result.edits?.examConfig).not.toHaveProperty('questions');
    expect(result.edits?.projectSettings).not.toHaveProperty('studentRoster');
    expect(result.edits?.projectSettings).not.toHaveProperty('analytics');
    expect(result.edits?.omrConfig).not.toHaveProperty('regions');
    expect(result.edits?.omrConfig).not.toHaveProperty('layout');
    expect(result.edits?.omrConfig).not.toHaveProperty('ruleOverrides');
    expect(result.edits?.materials).not.toHaveProperty('bad');
  });

  it('materials：null 清空；{} 视为无修改；含空串值保留', () => {
    expect(
      parseRubricChatReply(
        JSON.stringify({ reply: '清空材料', edits: { materials: null } }),
        config,
      ),
    ).toEqual({
      reply: '清空材料',
      suggestions: [],
      edits: { materials: null },
    });
    expect(
      parseRubricChatReply(
        JSON.stringify({ reply: '空对象', edits: { materials: {} } }),
        config,
      ),
    ).toEqual({ reply: '空对象', suggestions: [], edits: null });
    expect(
      parseRubricChatReply(
        JSON.stringify({
          reply: '保留空值',
          edits: { materials: { '16': '  ', '17': '内容' } },
        }),
        config,
      ).edits,
    ).toEqual({ materials: { '16': '', '17': '内容' } });
    // 容错：整表被二次编码成 JSON 字符串；坏字符串忽略。
    expect(
      parseRubricChatReply(
        JSON.stringify({
          reply: '字符串材料',
          edits: { materials: '{"16":"字符串材料"}' },
        }),
        config,
      ).edits,
    ).toEqual({ materials: { '16': '字符串材料' } });
    expect(
      parseRubricChatReply(
        JSON.stringify({ reply: '坏字符串', edits: { materials: 'oops' } }),
        config,
      ).edits,
    ).toBeNull();
  });

  it('空 edits / 仅未知字段 / 仅非法值 → edits 为 null；reply 照常返回', () => {
    for (const edits of [
      undefined,
      null,
      {},
      [],
      'oops',
      { examConfig: {} },
      { projectSettings: { unknown: 1 } },
      { omrConfig: { regions: [{ x: 0 }], layout: { columns: 2 } } },
      { addQuestions: [], deleteQuestionIds: ['不存在'] },
      { deleteQuestionIds: '16' },
    ]) {
      const payload: Record<string, unknown> = { reply: '没有有效修改' };
      if (edits !== undefined) {
        payload.edits = edits;
      }
      const result = parseRubricChatReply(JSON.stringify(payload), config);
      expect(result.reply).toBe('没有有效修改');
      expect(result.suggestions).toEqual([]);
      expect(result.edits).toBeNull();
    }
  });

  it('只有 edits 没有 reply 时：保留 edits，reply 用兜底提示', () => {
    const result = parseRubricChatReply(
      JSON.stringify({
        reply: '',
        edits: { examConfig: { notes: '新备注' } },
      }),
      config,
    );
    expect(result).toEqual({
      reply: RUBRIC_CHAT_FALLBACK_REPLY,
      suggestions: [],
      edits: { examConfig: { notes: '新备注' } },
    });
  });

  it('examConfig：清空字符串允许；越界数值 clamp；非法枚举/数值丢弃', () => {
    const cleared = parseRubricChatReply(
      JSON.stringify({
        reply: '清空备注',
        edits: {
          examConfig: {
            subject: '',
            stage: null,
            notes: '   ',
            referenceText: '',
          },
        },
      }),
      config,
    );
    expect(cleared.edits).toEqual({
      examConfig: { subject: '', stage: '', notes: '', referenceText: '' },
    });

    const clamped = parseRubricChatReply(
      JSON.stringify({
        reply: '越界值',
        edits: {
          examConfig: {
            confidenceThreshold: 5,
            rounding: 999,
            recognitionEngine: 'gpu',
            passMode: 'three-pass',
            ignoreRedInk: 'yes',
          },
        },
      }),
      config,
    );
    expect(clamped.edits).toEqual({
      examConfig: { confidenceThreshold: 1, rounding: 100 },
    });

    const invalid = parseRubricChatReply(
      JSON.stringify({
        reply: '非法值',
        edits: {
          examConfig: {
            confidenceThreshold: 'abc',
            rounding: 0,
            ignoreRedInk: 1,
            recognitionEngine: 'gpu',
            passMode: 'three-pass',
          },
        },
      }),
      config,
    );
    expect(invalid.edits).toBeNull();
  });

  it('长文本截断：examConfig/referenceText/projectSettings.name/suggestion 字段', () => {
    const raw = JSON.stringify({
      reply: '长文本',
      suggestions: [
        {
          qid: '16',
          label: '标'.repeat(300),
          standard: '答'.repeat(25_000),
          rubric: '细'.repeat(25_000),
          reason: '因'.repeat(1000),
        },
      ],
      edits: {
        examConfig: {
          subject: '学'.repeat(300),
          stage: '段'.repeat(300),
          notes: '注'.repeat(25_000),
          referenceText: '参'.repeat(420_000),
        },
        projectSettings: { name: '名'.repeat(200) },
      },
    });
    const result = parseRubricChatReply(raw, config);
    const suggestion = result.suggestions[0];
    expect(suggestion.label!.length).toBeLessThanOrEqual(
      RUBRIC_CHAT_LIMITS.questionLabelChars,
    );
    expect(suggestion.standard!.length).toBeLessThanOrEqual(
      RUBRIC_CHAT_LIMITS.suggestionTextChars,
    );
    expect(suggestion.rubric!.length).toBeLessThanOrEqual(
      RUBRIC_CHAT_LIMITS.suggestionTextChars,
    );
    expect(suggestion.standard).toContain('已截断');
    expect(suggestion.reason!.length).toBeLessThanOrEqual(
      RUBRIC_CHAT_LIMITS.suggestionReasonChars,
    );
    const examConfig = result.edits!.examConfig!;
    expect(String(examConfig.subject).length).toBeLessThanOrEqual(
      RUBRIC_CHAT_LIMITS.examSubjectChars,
    );
    expect(String(examConfig.stage).length).toBeLessThanOrEqual(
      RUBRIC_CHAT_LIMITS.examStageChars,
    );
    expect(String(examConfig.notes).length).toBeLessThanOrEqual(
      RUBRIC_CHAT_LIMITS.examNotesChars,
    );
    expect(String(examConfig.referenceText).length).toBeLessThanOrEqual(
      RUBRIC_CHAT_LIMITS.examReferenceTextChars,
    );
    expect(String(examConfig.notes)).toContain('已截断');
    expect(String(examConfig.referenceText)).toContain('已截断');
    expect(
      String(result.edits!.projectSettings!.name).length,
    ).toBeLessThanOrEqual(RUBRIC_CHAT_LIMITS.projectNameChars);
  });

  it('projectSettings：各字段 clamp / 枚举校验', () => {
    const result = parseRubricChatReply(
      JSON.stringify({
        reply: '项目设置',
        edits: {
          projectSettings: {
            name: ' 新名称 ',
            gradingConcurrency: 0,
            defaultImageDetail: 'ULTRA',
            scanMarginRatio: 0.2,
            enableScanPostProcess: 'true',
            skipScanProcessing: false,
            drawRegions: true,
          },
        },
      }),
      config,
    );
    expect(result.edits).toEqual({
      projectSettings: {
        name: '新名称',
        gradingConcurrency: 1,
        scanMarginRatio: 1,
        skipScanProcessing: false,
        drawRegions: true,
      },
    });

    const upper = parseRubricChatReply(
      JSON.stringify({
        reply: '并发上限',
        edits: { projectSettings: { gradingConcurrency: 99 } },
      }),
      config,
    );
    expect(upper.edits).toEqual({ projectSettings: { gradingConcurrency: 32 } });

    // 空名称/纯空白不生效。
    const blankName = parseRubricChatReply(
      JSON.stringify({
        reply: '空名',
        edits: { projectSettings: { name: '   ' } },
      }),
      config,
    );
    expect(blankName.edits).toBeNull();
  });

  it('omrConfig：只允许基础项；数值/数组/枚举校验与对齐', () => {
    const clamped = parseRubricChatReply(
      JSON.stringify({
        reply: '机读设置',
        edits: {
          omrConfig: {
            enabled: false,
            questionCount: 999,
            optionCount: 1,
            multiMaxSelect: 99,
            wrongPoint: -99999,
            answerKey: '答'.repeat(5000),
          },
        },
      }),
      config,
    );
    const omr = clamped.edits!.omrConfig!;
    expect(omr.questionCount).toBe(100);
    expect(omr.optionCount).toBe(2);
    expect(omr.multiMaxSelect).toBe(7);
    expect(omr.wrongPoint).toBe(-1000);
    expect(String(omr.answerKey).length).toBeLessThanOrEqual(
      RUBRIC_CHAT_LIMITS.answerKeyChars,
    );
    expect(omr.answerKey).toContain('已截断');
    expect(omr.enabled).toBe(false);

    // 显式清空答案键（""）有效。
    expect(
      parseRubricChatReply(
        JSON.stringify({
          reply: '清空答案键',
          edits: { omrConfig: { answerKey: '' } },
        }),
        config,
      ).edits,
    ).toEqual({ omrConfig: { answerKey: '' } });

    // 非法数组/枚举：整字段丢弃；scores 超过 questionCount 时截齐。
    const invalid = parseRubricChatReply(
      JSON.stringify({
        reply: '非法机读',
        edits: {
          omrConfig: {
            scores: [2, -1, 3],
            modes: ['single', 'weird'],
            multiMaxSelect: 'abc',
          },
        },
      }),
      config,
    );
    expect(invalid.edits).toBeNull();

    const aligned = parseRubricChatReply(
      JSON.stringify({
        reply: '数组对齐',
        edits: {
          omrConfig: {
            questionCount: 2,
            scores: [3, 4, 5],
            modes: ['partial', 'exact', 'single'],
          },
        },
      }),
      config,
    );
    expect(aligned.edits).toEqual({
      omrConfig: {
        questionCount: 2,
        scores: [3, 4],
        modes: ['partial', 'exact'],
      },
    });
  });

  it('addQuestions：新题号允许；与现有未删除题号冲突跳过；删除后可同号替换；无 id 保留', () => {
    const raw = JSON.stringify({
      reply: '增删题目',
      edits: {
        deleteQuestionIds: ['第 17 题'],
        addQuestions: [
          { id: '16', label: '重复 16', points: 5 },
          { id: '17', label: '替换 17', points: 5 },
          { label: '无 id 新题', standard: 'S' },
          { id: '41', label: 'A' },
          { id: '41', label: '重复 41' },
          { id: '42', label: '  ', standard: '', rubric: '' },
          {
            id: '43',
            label: 'Essay 题',
            type: 'essay',
            points: '7.5',
            rubric: { text: '对象细则' },
          },
          { id: '44', label: '非法题型', type: 'weird', points: -1 },
          { id: '第 16 题', label: '带第字的新 id' },
        ],
      },
    });
    const result = parseRubricChatReply(raw, config);
    expect(result.edits).toEqual({
      addQuestions: [
        { id: '17', label: '替换 17', points: 5 },
        { label: '无 id 新题', standard: 'S' },
        { id: '41', label: 'A' },
        {
          id: '43',
          label: 'Essay 题',
          type: 'ai',
          points: 7.5,
          rubric: '对象细则',
        },
        { id: '44', label: '非法题型' },
      ],
      deleteQuestionIds: ['17'],
    });
    // 新题号 40 / 41 等不与现有题号冲突时允许；suggestions 不接受不存在的题号。
    const added40 = parseRubricChatReply(
      JSON.stringify({
        reply: '新增 40',
        suggestions: [{ qid: '40', points: 8 }],
        edits: {
          addQuestions: [{ id: '40', points: 8, standard: '测试答案' }],
        },
      }),
      config,
    );
    expect(added40.suggestions).toEqual([]);
    expect(added40.edits).toEqual({
      addQuestions: [{ id: '40', points: 8, standard: '测试答案' }],
    });
  });

  it('deleteQuestionIds：必须存在；规范化题号并去重；与 suggestions 冲突时以删除为准', () => {
    const raw = JSON.stringify({
      reply: '删除第 17、16(1) 题',
      suggestions: [
        { qid: '17', rubric: '不应保留（已删除）' },
        { qid: '16', rubric: '保留' },
      ],
      edits: {
        deleteQuestionIds: ['第 17 题', '17', '不存在', '16(1)', '16(1)'],
      },
    });
    const result = parseRubricChatReply(raw, config);
    expect(result.edits).toEqual({ deleteQuestionIds: ['17', '16(1)'] });
    expect(result.suggestions).toEqual([{ qid: '16', rubric: '保留' }]);
    // 同一题既在 suggestions 又在 deleteQuestionIds：以删除为准，suggestion 被丢弃。
    const conflict = parseRubricChatReply(
      JSON.stringify({
        reply: '冲突',
        suggestions: [{ qid: '16', rubric: '被删' }],
        edits: { deleteQuestionIds: ['16'] },
      }),
      config,
    );
    expect(conflict.suggestions).toEqual([]);
    expect(conflict.edits).toEqual({ deleteQuestionIds: ['16'] });
  });

  it('addQuestions 最多 20 道；deleteQuestionIds 最多 100 个（且需存在）', () => {
    const adds = Array.from({ length: 25 }, (_, index) => ({
      label: `新题 ${index + 1}`,
    }));
    const many = makeManyQuestionsConfig(120);
    const raw = JSON.stringify({
      reply: '批量',
      edits: {
        addQuestions: adds,
        deleteQuestionIds: many.questions.map((question) => question.id),
      },
    });
    const result = parseRubricChatReply(raw, many);
    expect(result.edits!.addQuestions).toHaveLength(20);
    expect(result.edits!.deleteQuestionIds).toHaveLength(
      RUBRIC_CHAT_LIMITS.maxDeleteQuestions,
    );
    expect(result.edits!.deleteQuestionIds![0]).toBe('1');
    expect(result.edits!.deleteQuestionIds![99]).toBe('100');
  });

  it('坏 JSON 里的 edits 仍能救出 reply；suggestions 为空、edits 为 null', () => {
    const raw = '{"reply":"只救回复","edits":{"examConfig":{"notes":"截断';
    const result = parseRubricChatReply(raw, config);
    expect(result.reply).toBe('只救回复');
    expect(result.suggestions).toEqual([]);
    expect(result.edits).toBeNull();
  });

  it('围栏 + 前后文字里的 edits 正常解析', () => {
    const raw = [
      '收到，我先读取要求：',
      '```json',
      JSON.stringify({
        reply: '已修改备注并新增题目。',
        edits: {
          examConfig: { notes: '阅卷助手测试备注' },
          addQuestions: [
            {
              id: '40',
              type: 'ai',
              points: 8,
              standard: '测试答案',
              rubric: '答出测试答案得 8 分',
            },
          ],
        },
      }),
      '```',
      '（已自动保存）',
    ].join('\n');
    const result = parseRubricChatReply(raw, config);
    expect(result.reply).toBe('已修改备注并新增题目。');
    expect(result.edits).toEqual({
      examConfig: { notes: '阅卷助手测试备注' },
      addQuestions: [
        {
          id: '40',
          type: 'ai',
          points: 8,
          standard: '测试答案',
          rubric: '答出测试答案得 8 分',
        },
      ],
    });
  });
});

// ===========================================================================
// generateRubricChatReply
// ===========================================================================

describe('generateRubricChatReply', () => {
  const config = makeConfig();

  it('显式传 source/label/采样参数与语义 questionLabel，消息与 buildRubricChatMessages 一致，并过滤建议', async () => {
    const raw = JSON.stringify({
      reply: '第 16 题建议补充步骤分，并明确边界情况。',
      suggestions: [
        {
          qid: '第 16 题',
          rubric:
            '任取并作差得 2 分；判断符号得 2 分；结论得 2 分；未说明单调性定义扣 1 分。',
          reason: '原细则缺少步骤分。',
          secretField: 'SHOULD_NOT_LEAK',
        },
        { qid: '99', rubric: '未知题号应被丢弃' },
        {
          qid: '17',
          standard: 'Sn = n(n+1)/2（n∈N*）',
          label: '数列求和（新）',
          type: 'exact',
          points: 12,
        },
      ],
    });
    const { calls, llmClient } = createFakeClient(raw);
    const history: WenyanRubricChatMessage[] = [
      historyMessage('h1', 'user', '第 16 题采分点清楚吗？'),
      historyMessage('h2', 'assistant', '第 2 个采分点偏模糊。', [
        { qid: '16', rubric: 'HISTORY_SUGGESTION_SECRET' },
      ]),
    ];
    const message = '帮我改写第 16 题细则';

    const result = await generateRubricChatReply({
      llmClient,
      snapshot,
      config,
      history,
      message,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].snapshot).toBe(snapshot);
    const request = calls[0].request;
    expect(request.source).toBe('wenyan-rubric');
    expect(request.label).toBe('评分细则讨论');
    expect(request.questionLabel).toBe('评分细则讨论');
    expect(request.questionId).toBeNull();
    expect(request.paperId).toBeNull();
    expect(request.paperLabel).toBeNull();
    expect(request.temperature).toBe(0.25);
    expect(request.maxTokens).toBe(5000);
    expect(request.messages).toEqual(
      buildRubricChatMessages({ config, history, message }),
    );
    expect(request.messages[0].role).toBe('system');
    expect(contentText(request.messages[0])).toContain('“阅流阅卷助手”');
    expect(request.messages[request.messages.length - 1]).toEqual({
      role: 'user',
      content: message,
    });
    expect(
      request.messages.some((item) =>
        contentText(item).includes('HISTORY_SUGGESTION_SECRET'),
      ),
    ).toBe(false);

    expect(result.reply).toBe('第 16 题建议补充步骤分，并明确边界情况。');
    expect(result.suggestions).toEqual([
      {
        qid: '16',
        rubric:
          '任取并作差得 2 分；判断符号得 2 分；结论得 2 分；未说明单调性定义扣 1 分。',
        reason: '原细则缺少步骤分。',
      },
      {
        qid: '17',
        label: '数列求和（新）',
        type: 'exact',
        points: 12,
        standard: 'Sn = n(n+1)/2（n∈N*）',
      },
    ]);
    expect(result.suggestions[0]).not.toHaveProperty('secretField');
    expect(result.edits).toBeNull();
  });

  it('项目上下文（项目名/id、材料、机读、项目设置）随 projectContext 注入模型，并返回 edits', async () => {
    const projectConfig = makeConfig({
      materials: { '16': '阅读材料 A' },
      notes: '写错题号不给分',
    });
    const projectContext = makeProjectContext(projectConfig);
    const raw = JSON.stringify({
      reply: '已修改材料映射、备注并新增第 40 题。',
      suggestions: [],
      edits: {
        examConfig: { notes: '阅卷助手测试备注' },
        materials: { '16': '附件材料A' },
        projectSettings: { gradingConcurrency: 2 },
        addQuestions: [
          {
            id: '40',
            type: 'ai',
            points: 8,
            standard: '测试答案',
            rubric: '答出测试答案得 8 分',
          },
        ],
      },
    });
    const { calls, llmClient } = createFakeClient(raw);
    const result = await generateRubricChatReply({
      llmClient,
      snapshot,
      config: projectConfig,
      projectContext,
      history: [],
      message: '请按附件里的要求修改项目设置',
    });
    const request = calls[0].request;
    const system = contentText(request.messages[0]);
    expect(system).toContain('当前项目：高一数学期中（id: proj-1）');
    const context = extractContextJson(system);
    expect(context.materials).toEqual({ '16': '阅读材料 A' });
    expect(context.projectSettings.gradingConcurrency).toBe(2);
    expect(context.omrConfig.answerKey).toBe('1.A 2.B 3.C');
    expect(result.edits).toEqual({
      examConfig: { notes: '阅卷助手测试备注' },
      materials: { '16': '附件材料A' },
      projectSettings: { gradingConcurrency: 2 },
      addQuestions: [
        {
          id: '40',
          type: 'ai',
          points: 8,
          standard: '测试答案',
          rubric: '答出测试答案得 8 分',
        },
      ],
    });
    expect(result.reply).toContain('已修改');
  });

  it('模型返回围栏 JSON 时正常解析（含 edits）', async () => {
    const raw = [
      '```json',
      JSON.stringify({
        reply: '围栏 JSON 也能解析。',
        suggestions: [{ qid: '16', rubric: '新细则' }],
        edits: { examConfig: { notes: '围栏备注' } },
      }),
      '```',
    ].join('\n');
    const { llmClient } = createFakeClient(raw);
    const result = await generateRubricChatReply({
      llmClient,
      snapshot,
      config,
      history: [],
      message: '帮我改写第 16 题细则',
    });
    expect(result).toEqual({
      reply: '围栏 JSON 也能解析。',
      suggestions: [{ qid: '16', rubric: '新细则' }],
      edits: { examConfig: { notes: '围栏备注' } },
    });
  });

  it('真实坏 JSON（未转义英文引号）经 generate 仍返回可读回复与建议', async () => {
    const { llmClient } = createFakeClient(QWEN4_BAD_JSON_RAW);
    const result = await generateRubricChatReply({
      llmClient,
      snapshot,
      config,
      history: [],
      message:
        '请检查第 17 题的评分细则是否容易判分，并给出第 17 题的 rubric 改写稿。',
    });
    expect(result.reply).not.toBe(RUBRIC_CHAT_FALLBACK_REPLY);
    expect(result.reply).toContain('配方 2 分');
    expect(result.reply).toContain('以下是第 17 题的 rubric 改写稿');
    expect(result.suggestions).toHaveLength(1);
    expect(result.suggestions[0].qid).toBe('17');
    expect(result.suggestions[0].rubric).toContain(
      '④ 在区间 [0,3] 上求出最小值为 -1',
    );
    expect(result.edits).toBeNull();
  });

  it('模型返回非 JSON 时回退为原文回复且不抛错', async () => {
    const { llmClient } = createFakeClient(
      '这份细则整体可判，但第 16 题步骤分偏少。',
    );
    const result = await generateRubricChatReply({
      llmClient,
      snapshot,
      config,
      history: [],
      message: '帮我看看',
    });
    expect(result).toEqual({
      reply: '这份细则整体可判，但第 16 题步骤分偏少。',
      suggestions: [],
      edits: null,
    });
  });

  it('模型调用错误向上抛出，由上层转成友好消息', async () => {
    const failingClient = {
      complete: async () => {
        throw new Error('模型调用失败：请求超时');
      },
    } as unknown as LlmClient;
    await expect(
      generateRubricChatReply({
        llmClient: failingClient,
        snapshot,
        config,
        history: [],
        message: '帮我看看',
      }),
    ).rejects.toThrow('模型调用失败：请求超时');
  });

  it('空消息且无附件不调用模型，直接抛出友好错误；网关未初始化也给出中文错误', async () => {
    const { calls, llmClient } = createFakeClient('不应被调用');
    await expect(
      generateRubricChatReply({
        llmClient,
        snapshot,
        config,
        history: [],
        message: '   ',
      }),
    ).rejects.toThrow('请输入想讨论的内容。');
    expect(calls).toHaveLength(0);

    await expect(
      generateRubricChatReply({
        llmClient: null as unknown as LlmClient,
        snapshot,
        config,
        history: [],
        message: '帮我看看',
      }),
    ).rejects.toThrow('模型网关未初始化，无法使用阅卷助手。');
  });

  it('仅附件（空消息）可发送：文本附件进入模型 user 内容；附件正文不改变原消息（无附件时保持纯文本）', async () => {
    const attachment: WenyanAssistantAttachment = {
      name: '要求.md',
      mimeType: 'text/markdown',
      text: '# 要求\n把备注改为：阅卷助手测试备注',
    };
    const { calls, llmClient } = createFakeClient(
      JSON.stringify({
        reply: '已按附件把备注改为“阅卷助手测试备注”。',
        edits: { examConfig: { notes: '阅卷助手测试备注' } },
      }),
    );
    const result = await generateRubricChatReply({
      llmClient,
      snapshot,
      config,
      history: [],
      message: '',
      attachments: [attachment],
    });
    expect(result.reply).toContain('阅卷助手测试备注');
    expect(result.edits).toEqual({
      examConfig: { notes: '阅卷助手测试备注' },
    });
    const request = calls[0].request;
    const last = request.messages[request.messages.length - 1];
    expect(last.role).toBe('user');
    const content = contentText(last);
    expect(content).toContain('[附件：要求.md]');
    expect(content).toContain('【附件文本：要求.md（text/markdown）】');
    expect(content).toContain('把备注改为：阅卷助手测试备注');
    // 原始 message 为空，不额外注入占位文字。
    expect(content.startsWith('[附件：要求.md]')).toBe(true);
  });

  it('图片附件：视觉模型进入 image_url 内容块；非视觉模型给中文错误且不调用模型', async () => {
    const image: WenyanAssistantAttachment = {
      name: '题目.png',
      mimeType: 'image/png',
      dataUrl: PNG_1X1_DATA_URL,
    };
    const visionClient = createFakeClient(
      JSON.stringify({ reply: '看到图片了。', suggestions: [] }),
    );
    await generateRubricChatReply({
      llmClient: visionClient.llmClient,
      snapshot: visionSnapshot,
      config,
      history: [],
      message: '看图',
      attachments: [image],
    });
    const visionRequest = visionClient.calls[0].request;
    const last = visionRequest.messages[visionRequest.messages.length - 1];
    expect(Array.isArray(last.content)).toBe(true);
    const blocks = last.content as Array<Record<string, any>>;
    expect(blocks[0].type).toBe('text');
    expect(String(blocks[0].text)).toContain('[附件：题目.png]');
    expect(blocks.some((block) => block.type === 'image_url')).toBe(true);
    expect(
      blocks.find((block) => block.type === 'image_url')!.image_url.url,
    ).toBe(PNG_1X1_DATA_URL);

    const nonVisionClient = createFakeClient('不应被调用');
    await expect(
      generateRubricChatReply({
        llmClient: nonVisionClient.llmClient,
        snapshot,
        config,
        history: [],
        message: '看图',
        attachments: [image],
      }),
    ).rejects.toThrow(
      '当前模型不支持图片识别，无法读取阅卷助手收到的图片附件《题目.png》',
    );
    expect(nonVisionClient.calls).toHaveLength(0);
  });

  it('用量上下文：显式题目/试卷透传；显式 questionLabel 优先于默认语义标签', async () => {
    const { calls, llmClient } = createFakeClient(
      JSON.stringify({ reply: '好的。', suggestions: [] }),
    );
    await generateRubricChatReply({
      llmClient,
      snapshot,
      config,
      history: [],
      message: '第 16 题',
      paperId: 'paper-1',
      paperLabel: '某学生卷',
      questionId: '16',
    });
    expect(calls[0].request).toMatchObject({
      paperId: 'paper-1',
      paperLabel: '某学生卷',
      questionId: '16',
      questionLabel: '第16题',
    });
    await generateRubricChatReply({
      llmClient,
      snapshot,
      config,
      history: [],
      message: '自定义',
      questionId: '16',
      questionLabel: '自定义范围',
    });
    expect(calls[1].request.questionLabel).toBe('自定义范围');
  });
});

// ===========================================================================
// 长期阅卷记忆前缀 + generate
// ===========================================================================

describe('阅卷助手：长期阅卷记忆前缀透传', () => {
  const config = makeConfig();
  const MEMORY_PREFIX = [
    '【教师长期阅卷习惯 · 长期记忆（长期有效，Markdown 文档）】',
    '以下是老师长期积累的阅卷习惯与评分口径（可复用前缀，在每次阅卷、评分细则讨论与参考答案生成中生效）；若与当次题目的标准答案或评分细则明确冲突，以题目评分细则为准。',
    '## 文档 1：历史题扣分习惯\n历史大题只写关键词、未结合材料分析的，最多给一半分。',
    '【长期记忆结束】',
  ].join('\n\n');

  it('generateRubricChatReply 把 teacherMemoryPrefix 透传给模型（source/label/温度/语义 questionLabel 不变）', async () => {
    const raw = JSON.stringify({
      reply: '已按长期记忆中的历史题扣分习惯更新第 16 题细则。',
      suggestions: [
        { qid: '16', rubric: '只写关键词最多给一半分；未结合材料分析再扣 1 分。' },
      ],
    });
    const { calls, llmClient } = createFakeClient(raw);
    const result = await generateRubricChatReply({
      llmClient,
      snapshot,
      config,
      history: [],
      message: '按参考答案更新全部题目的评分细则',
      teacherMemoryPrefix: MEMORY_PREFIX,
      trialSummary: '【试阅】第 16 题步骤分不清',
    });
    expect(calls).toHaveLength(1);
    const request = calls[0].request;
    expect(request.source).toBe('wenyan-rubric');
    expect(request.label).toBe('评分细则讨论');
    expect(request.questionLabel).toBe('评分细则讨论');
    expect(request.temperature).toBe(0.25);
    expect(request.maxTokens).toBe(5000);
    const system = contentText(request.messages[0]);
    expect(system.startsWith(MEMORY_PREFIX)).toBe(true);
    expect(system.indexOf('你是“阅流阅卷助手”')).toBeGreaterThan(
      system.indexOf('【长期记忆结束】'),
    );
    expect(system).toContain('【试阅】第 16 题步骤分不清');
    expect(request.messages[request.messages.length - 1]).toEqual({
      role: 'user',
      content: '按参考答案更新全部题目的评分细则',
    });
    expect(result.reply).toContain('长期记忆');
    expect(result.suggestions).toHaveLength(1);
    expect(result.suggestions[0].rubric).toContain('只写关键词最多给一半分');
    expect(result.edits).toBeNull();

    // 不传前缀时不出现记忆字样（保持旧行为）。
    const plain = createFakeClient(raw);
    await generateRubricChatReply({
      llmClient: plain.llmClient,
      snapshot,
      config,
      history: [],
      message: '按参考答案更新全部题目的评分细则',
    });
    const plainSystem = contentText(plain.calls[0].request.messages[0]);
    expect(plainSystem.startsWith('你是“阅流阅卷助手”')).toBe(true);
    expect(plainSystem).not.toContain('教师长期阅卷习惯');
  });
});

// ===========================================================================
// 用量上下文语义标签（参考答案生成）
// ===========================================================================

describe('用量上下文语义标签：参考答案生成', () => {
  it('resolveReferenceAnswerQuestionLabel：无题目/试卷上下文 → 参考答案生成；有题目 → 第X题；显式优先', () => {
    expect(resolveReferenceAnswerQuestionLabel({})).toBe('参考答案生成');
    expect(
      resolveReferenceAnswerQuestionLabel({
        paperId: null,
        questionId: null,
        questionLabel: null,
      }),
    ).toBe('参考答案生成');
    expect(resolveReferenceAnswerQuestionLabel({ paperId: 'p-1' })).toBe(
      '参考答案生成',
    );
    expect(resolveReferenceAnswerQuestionLabel({ questionId: '39' })).toBe(
      '第39题',
    );
    expect(
      resolveReferenceAnswerQuestionLabel({
        questionId: '39',
        questionLabel: '第 39 题（自定义）',
      }),
    ).toBe('第 39 题（自定义）');
  });

  it('generateReferenceAnswerFromImages：默认 questionLabel 为「参考答案生成」，带题目上下文时透传', async () => {
    const response = JSON.stringify({
      summary: '测试',
      assumptions: [],
      referenceAnswerMarkdown: '参考答案正文',
    });
    const { calls, llmClient } = createFakeClient(response);
    await generateReferenceAnswerFromImages({
      llmClient,
      snapshot,
      images: [PNG_1X1_DATA_URL],
      prompt: '生成参考答案',
    });
    expect(calls[0].request).toMatchObject({
      source: 'wenyan-reference',
      label: '从题目图片生成参考答案',
      paperId: null,
      paperLabel: null,
      questionId: null,
      questionLabel: '参考答案生成',
    });

    const withQuestion = createFakeClient(response);
    await generateReferenceAnswerFromImages({
      llmClient: withQuestion.llmClient,
      snapshot,
      images: [PNG_1X1_DATA_URL],
      paperId: 'p-1',
      paperLabel: '某学生卷',
      questionId: '39',
      questionLabel: null,
    });
    expect(withQuestion.calls[0].request).toMatchObject({
      paperId: 'p-1',
      paperLabel: '某学生卷',
      questionId: '39',
      questionLabel: '第39题',
    });
  });
});

// ===========================================================================
// 未绑定模型文案
// ===========================================================================

describe('未绑定“细则与助手”模型的统一文案', () => {
  it('ASSISTANT_MODEL_UNBOUND_MESSAGE 为通用措辞（不承诺模型中心角色绑定 UI）', () => {
    expect(ASSISTANT_MODEL_UNBOUND_MESSAGE).toBe(
      '请先在模型中心选择/绑定“细则与助手”模型（阅卷助手使用），再试。',
    );
  });
});
