import type { LlmUsageSource } from '@preload/contracts';

/**
 * 用量来源的纯展示映射（不依赖数据库/Electron）。
 *
 * 单独抽出来，供 `LlmUsageService`（用量记录页）与 `ModelCallTracker`
 * （模型实时监控）共用同一份中文来源标签，避免两处文案漂移。
 */
export function getSourceLabel(source: LlmUsageSource): string {
  switch (source) {
    case 'answer-generation':
      return '参考答案生成';
    case 'grading-paper':
      return '答卷批阅';
    case 'grading-rubric':
      return '评分标准整理';
    case 'settings-test':
      return '连接测试';
    case 'smart-name-match':
      return '智能核名';
    case 'score-postprocess-ai-script':
      return 'AI脚本生成';
    case 'wenyan-grading':
      return '阅流 · 主判分';
    case 'wenyan-rubric':
      return '阅流 · 细则/参考答案';
    case 'wenyan-knowledge':
      return '阅流 · 知识点标注';
    case 'wenyan-omr':
      return '阅流 · 机读与题号';
    case 'wenyan-vision':
      return '阅流 · 视觉识别';
    case 'wenyan-reference':
      return '阅流 · 题目图片生成参考答案';
    default:
      return source;
  }
}

/**
 * Calls that are traced by the model monitor but deliberately do not produce a
 * usage row (e.g. connection tests / probes) are reported under this bucket.
 */
export const DIAGNOSTIC_USAGE_SOURCE = 'diagnostic';
export const DIAGNOSTIC_USAGE_LABEL = '连接测试/诊断';

/** Resolves the monitor/usage `source` + Chinese `sourceLabel` pair. */
export function describeUsageSource(
  source: LlmUsageSource | string | null | undefined,
): { source: string; sourceLabel: string } {
  if (typeof source === 'string' && source.trim()) {
    return {
      source,
      sourceLabel: getSourceLabel(source as LlmUsageSource),
    };
  }
  return {
    source: DIAGNOSTIC_USAGE_SOURCE,
    sourceLabel: DIAGNOSTIC_USAGE_LABEL,
  };
}
