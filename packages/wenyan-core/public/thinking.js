/* 思考强度适配器（2.8.x）：把统一的 关/低/中/高 翻译成各家接口的原生请求参数。
 * 浏览器 / Node 双用（UMD）——界面用 WYThinking 出提示文案，llm.js 用它拼请求体。
 * 原则：认不出的风格绝不盲发参数；「附加请求体」永远最后合并、手写的赢。 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WYThinking = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const LEVELS = ['', 'off', 'low', 'medium', 'high'];
  const STYLES = ['auto', 'openai', 'deepseek', 'claude', 'qwen', 'ollama', 'gemini', 'custom'];
  const STYLE_LABELS = { openai: 'OpenAI', deepseek: 'DeepSeek', claude: 'Claude',
    qwen: 'Qwen / 本地', ollama: 'Ollama', gemini: 'Gemini', custom: '自定义' };

  /** 按模型名与地址猜参数风格；猜不出归 custom（不盲发）。 */
  function detectStyle(model, url) {
    const m = String(model || '').toLowerCase();
    const u = String(url || '').toLowerCase();
    if (/deepseek/.test(m) || /deepseek|api\.ds\.|api\.deepseek/.test(u)) return 'deepseek';
    if (/claude|anthropic/.test(m) || /anthropic|claude/.test(u)) return 'claude';
    if (/gemini|generativelanguage/.test(m) || /generativelanguage|googleapis/.test(u)) return 'gemini';
    if (/:11434/.test(u) || /ollama/.test(m) || /ollama/.test(u)) return 'ollama';
    if (/\b(gpt-5|o[134](?:-|$))/.test(m) || /api\.openai\.com/.test(u)) return 'openai';
    if (/qwen|qwq|kolibiri|nemotron|granite|gemma|internvl/.test(m) ||
        /localhost|127\.0\.0\.1|0\.0\.0\.0|192\.168\.|10\.\d+\.\d+\.\d+/.test(u)) return 'qwen';
    return 'custom';
  }

  /**
   * (level, style) → 请求体补丁。
   * 返回 { patch:{要合并进 body 的键}, strip:[要删掉的键], raiseMax:最大 Token 下限, note:界面说明 }
   */
  function thinkPatch(level, style) {
    const out = { patch: {}, strip: [], raiseMax: 0, note: '' };
    if (!level || LEVELS.indexOf(level) <= 0) return out;
    if (style === 'custom' || !STYLE_LABELS[style]) {
      out.note = '自定义风格不自动发送参数，请在「高级设置 → 附加请求体」自行书写';
      return out;
    }
    if (level === 'off') {
      if (style === 'openai') out.patch.reasoning_effort = 'minimal';
      else if (style === 'deepseek') out.patch.thinking = { type: 'disabled' };
      else if (style === 'qwen') out.patch.chat_template_kwargs = { enable_thinking: false };
      else if (style === 'ollama') out.patch.think = false;
      else if (style === 'gemini') out.note = 'Gemini 兼容接口不支持思考开关参数，可在附加请求体里写 thinkingConfig';
      else if (style === 'claude') out.note = 'Claude 新模型无法保证完全关闭思考，建议改用「低」';
      return out;
    }
    if (style === 'openai') out.patch.reasoning_effort = level;
    else if (style === 'deepseek') {
      out.patch.thinking = { type: 'enabled' };
      out.patch.reasoning_effort = level === 'low' ? 'low' : 'high';
      out.strip = ['temperature', 'presence_penalty', 'frequency_penalty'];
      out.note = 'DeepSeek 开思考时不支持温度等采样参数（已自动不发）；「中 / 高」都按 high 发送';
    } else if (style === 'claude') {
      out.patch.thinking = { type: 'adaptive' };
      out.patch.output_config = { effort: level };
      out.raiseMax = 6000;
      out.note = 'Claude 思考需预留输出额度（最大 Token 不足时自动抬高）';
    } else if (style === 'qwen') {
      out.patch.chat_template_kwargs = { enable_thinking: true };
      out.note = '本地 Qwen 类模型仅支持开 / 关：低·中·高都按「开」发送';
    } else if (style === 'ollama') out.patch.think = level;
    else if (style === 'gemini') out.note = 'Gemini 预算制需原生接口，兼容模式不发送参数';
    return out;
  }

  /** 归一化持久化值：脏数据一律回落到「跟随模型默认 / 自动识别」。 */
  function clean(v) {
    const o = (v && typeof v === 'object') ? v : {};
    return {
      level: LEVELS.indexOf(o.level) >= 0 ? o.level : '',
      style: STYLES.indexOf(o.style) >= 0 ? o.style : 'auto'
    };
  }

  return { LEVELS, STYLES, STYLE_LABELS, detectStyle, thinkPatch, clean };
});
