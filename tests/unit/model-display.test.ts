import { describe, expect, it } from 'vitest';
import {
  formatCallContext,
  formatQuestionLabel,
} from '../../src/renderer/src/components/models/modelDisplay';

describe('formatQuestionLabel（第八轮：仅题号形态包「第…题」，语义标签原样保留）', () => {
  it('题号形态规范化', () => {
    expect(formatQuestionLabel('37')).toBe('第 37 题');
    expect(formatQuestionLabel('37（1）')).toBe('第 37（1） 题');
    expect(formatQuestionLabel('16(1)')).toBe('第 16(1) 题');
    expect(formatQuestionLabel('第37（1）题')).toBe('第 37（1） 题');
    expect(formatQuestionLabel('第 37（1） 题')).toBe('第 37（1） 题');
    expect(formatQuestionLabel('第16题')).toBe('第 16 题');
    expect(formatQuestionLabel('第37（1）、37（2）题')).toBe(
      '第 37（1）、37（2） 题',
    );
    expect(formatQuestionLabel('37（1）、37（2）')).toBe('第 37（1）、37（2） 题');
    expect(formatQuestionLabel('第1–5题')).toBe('第 1–5 题');
    expect(formatQuestionLabel('1-5')).toBe('第 1-5 题');
  });

  it('语义标签不再被包成「第…题」', () => {
    expect(formatQuestionLabel('评分细则讨论')).toBe('评分细则讨论');
    expect(formatQuestionLabel('长期记忆')).toBe('长期记忆');
    expect(formatQuestionLabel('长期记忆（全局）')).toBe('长期记忆（全局）');
    expect(formatQuestionLabel('参考答案生成')).toBe('参考答案生成');
    expect(formatQuestionLabel('整卷评分细则')).toBe('整卷评分细则');
    expect(formatQuestionLabel('区域识别第1批')).toBe('区域识别第1批');
    expect(formatQuestionLabel('第37（1）、…')).toBe('第37（1）、…');
  });

  it('空值返回空串', () => {
    expect(formatQuestionLabel('')).toBe('');
    expect(formatQuestionLabel(null)).toBe('');
    expect(formatQuestionLabel(undefined)).toBe('');
    expect(formatQuestionLabel('   ')).toBe('');
  });
});

describe('formatCallContext（用量/监控共用上下文）', () => {
  it('学生 + 题号', () => {
    expect(
      formatCallContext('陈逸涵(65分)1面_01', '第37（1）题'),
    ).toBe('陈逸涵(65分)1面_01 · 第 37（1） 题');
    expect(formatCallContext('某学生(65分)1面_01', '37（1）')).toBe(
      '某学生(65分)1面_01 · 第 37（1） 题',
    );
  });

  it('语义标签不出现「第…题」', () => {
    expect(formatCallContext(null, '评分细则讨论')).toBe('评分细则讨论');
    expect(formatCallContext('', '长期记忆')).toBe('长期记忆');
    expect(formatCallContext(null, '参考答案生成')).toBe('参考答案生成');
    expect(formatCallContext('', '整卷评分细则')).toBe('整卷评分细则');
  });

  it('无上下文时回退', () => {
    expect(formatCallContext(null, null, '全局 / 未关联答卷')).toBe(
      '全局 / 未关联答卷',
    );
    expect(formatCallContext(null, null, '—')).toBe('—');
  });
});
