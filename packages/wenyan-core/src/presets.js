'use strict';

/**
 * 默认评分配置与示例题库。
 * 评分规则字段说明见 README「评分规则」章节。
 */

const DEFAULT_CHANNEL = {
  channel: 'demo',          // 'demo' 离线演示 | 'custom' 自定义 OpenAI 兼容接口
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
  endpoint: '',             // 留空则使用 baseUrl + '/chat/completions'
  authType: 'bearer',       // bearer | x-api-key | none
  extraHeaders: '',         // JSON 字符串，附加请求头
  extraBody: '',            // JSON 字符串，附加请求体参数（如 DeepSeek 关闭思考）
  temperature: 0,
  maxTokens: 2048,
  timeoutMs: 120000,
  maxRetries: 2,
  concurrency: 2,
  passMode: 'two-pass',     // two-pass: 识别+判分多次调用 | single: 单次调用
  recognitionEngine: 'cloud', // cloud: 云端视觉模型识别（全部模式）| local: 本地 OCR 引擎（仅答题区域模式，自动回退云端）
  recogCompat: false,         // 自建模型兼容模式：仅「答题区域 + 云端」生效，逐区域单图请求、只抄纯文本（默认关闭）
  rememberKey: false,       // 是否把 API Key 记入浏览器 localStorage
  thinking: { level: '', style: 'auto' } // 2.8.x 思考强度：level 空=跟随模型默认；style auto=按模型名/地址自动识别
};

/**
 * 答题卡自动对齐配置（空白模板 + 四角黑方块 + ECC）。
 * 只影响机读卡批改链路；对齐失败一律降级原图，不影响判分。
 */
const DEFAULT_ALIGN = {
  enabled: false,           // 默认关闭：需老师先上传空白模板并确认开启
  minCorrelation: 0.85,     // ECC 相关系数低于此值标「需复核」（只提示、不拦分）
  maxSide: 1600,            // 送引擎前长边上限，越大越准但越慢
  motion: 'affine',         // affine | homography
  jpegQuality: 90,
  maxIterations: 500
};

const DEFAULT_RUBRIC = {
  questions: [],
  materials: {},            // 题干 / 材料：按大题主号共享，如 { '16': '材料一……' }
  notes: '',                // 整卷总体评分说明（会写进每一次 AI 判分）
  subject: '',              // 学科（1.2.26 起进提示词）：白名单外一律归零
  stage: '',                // 学段：初中 | 高中 | 空（未选择）
  confidenceThreshold: 0.75,   // 低于该置信度会附「把握较低」提示（不影响给分）
  rounding: 1,                 // 得分离散粒度：0.5 / 1（默认 1）
  emptyAnswerScore: 0,         // 未作答得分
  markWrongWhenMismatch: true
};

/**
 * 学科 / 学段白名单。学段与学科会被拼进大模型提示词，所以服务端只接受
 * 白名单内的值，其余一律归为「未选择」——与前端 public/app.js 的 SUBJECTS
 * 保持一致（契约测试逐项比对，防止两份清单漂移）。
 */
const SUBJECTS = ['语文', '数学', '英语', '物理', '化学', '生物', '政治', '历史', '地理'];
const STAGES = ['初中', '高中'];

/** 清洗学段/学科：白名单外的值（含被伪造的长文本）一律变空字符串。 */
function normalizeScope(src) {
  const o = src && typeof src === 'object' ? src : {};
  const subject = String(o.subject || '').trim();
  const stage = String(o.stage || '').trim();
  return {
    subject: SUBJECTS.indexOf(subject) >= 0 ? subject : '',
    stage: STAGES.indexOf(stage) >= 0 ? stage : ''
  };
}

/**
 * 评分细则示例模板（界面「填入示例」按钮使用），按场景分两类：
 *   subjective 主观题示例（维度 + 得分点 + 扣分条件 + 说明）
 *   objective  客观题示例（只写扣分要求即可触发"按细则扣分"）
 * 用户可直接在此基础上改成自己的内容，也可以整段替换成自由文本。
 */
const RUBRIC_SAMPLES = {
  subjective: [
    '评分维度：',
    '  - 知识准确（4 分）：需写出"光能转化为化学能"',
    '  - 要点齐全（3 分）：需说明制造有机物并释放氧气',
    '  - 表达规范（1 分）：语句通顺、用词准确',
    '得分点：',
    '  - 写出光能转化为化学能（3 分）',
    '  - 写出制造有机物（2 分）',
    '  - 写出释放氧气（1 分）',
    '扣分条件：',
    '  - 出现科学性错误，每处扣 2 分',
    '  - 要点缺失，每个扣 1 分',
    '说明：与标准答案表述不同但科学含义一致的，应给满分。'
  ].join('\n'),
  objective: [
    '扣分条件：',
    '  - 出现一处错别字或漏字，扣 1 分',
    '  - 字迹潦草无法辨认，扣 2 分',
    '说明：涂改处按最终笔迹判定。'
  ].join('\n')
};

/**
 * 示例题库：覆盖全部题型，便于首次打开即可跑通全流程。
 */
const PRESET_QUESTIONS = [
  {
    id: 'Q1',
    label: '填空题（默写）',
    type: 'exact',
    points: 4,
    standard: '会当凌绝顶，一览众山小',
    caseSensitive: false,
    acceptAlternatives: ['会当凌绝顶,一览众山小'],
    rubric: {
      text: [
        '扣分条件：',
        '  - 出现一处错别字或漏字，扣 1 分',
        '说明：标点符号不同不算错。'
      ].join('\n')
    }
  },
  {
    id: 'Q2',
    label: '单选题',
    type: 'exact',
    points: 3,
    standard: 'B',
    caseSensitive: false
  },
  {
    id: 'Q3',
    label: '计算题（数值，含容差）',
    type: 'numeric',
    points: 6,
    standard: '12.5',
    tolerance: 0.1,
    toleranceType: 'abs',
    unit: '平方厘米'
  },
  {
    id: 'Q4',
    label: '多空题（两空，部分给分）',
    type: 'multi',
    points: 5,
    standard: '光合作用|氧气',
    separator: '|',
    splitOnSemicolon: true,
    ignoreOrder: false
  },
  {
    id: 'Q5',
    label: '简答题（AI 智能判分）',
    type: 'ai',
    points: 8,
    standard: '光合作用把光能转化为化学能，制造有机物并释放氧气，是生态系统物质循环和能量流动的基础。',
    rubric: { text: RUBRIC_SAMPLES.subjective }
  },
  {
    id: 'Q6',
    label: '待人工判分题',
    type: 'manual',
    points: 4,
    standard: '由阅卷人现场判定'
  }
];

const DEFAULT_GRADING = {
  ...DEFAULT_RUBRIC,
  questions: PRESET_QUESTIONS
};

module.exports = {
  DEFAULT_CHANNEL,
  DEFAULT_ALIGN,
  DEFAULT_RUBRIC,
  DEFAULT_GRADING,
  PRESET_QUESTIONS,
  RUBRIC_SAMPLES,
  SUBJECTS,
  STAGES,
  normalizeScope
};
