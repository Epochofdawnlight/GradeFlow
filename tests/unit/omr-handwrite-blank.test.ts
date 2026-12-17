import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * 第十二轮：客观题白卷（手写答案表整块空白）不是识别错误。
 *
 * 旧行为：模型返回合法 JSON 但没有任何手写字母时，`recognizeHandTable` 抛
 * BAD_RESPONSE「这一块没有认到任何手写字母…」，整份答卷被记为批阅失败。
 * 新行为：合法空结果（{"answers":[]} / {} / 全空 a / NO_ANSWER）→ blank=true，
 * 按未作答/0 分计；只有乱码或“读到非空字符但不在选项内”才保留错误。
 */
const require = createRequire(import.meta.url);
const coreEntry = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../packages/wenyan-core/index.cjs',
);
const core = require(coreEntry) as any;
const { parseRecognize } = core.omrHandwrite;

const params = { questionCount: 3, questionStart: 1, optionCount: 4, region: null };

describe('omr-handwrite blank answer table', () => {
  it.each([
    ['empty answers array', '{"answers":[]}'],
    ['empty object', '{}'],
    ['all-empty answer items', JSON.stringify({ answers: [{ q: 1, a: '' }, { q: 2, a: '' }, { q: 3, a: '' }] })],
    ['NO_ANSWER marker', 'NO_ANSWER'],
    ['blank marker in Chinese', '空白'],
  ])('treats %s as blank (0 points), not a recognition error', (_label, content) => {
    const out = parseRecognize(content, params);
    expect(out.covered).toBe(0);
    expect(out.blank).toBe(true);
    expect(out.total).toBe(3);
    expect(out.answers).toHaveLength(3);
    expect(out.answers.every((a: any) => a.letter === '')).toBe(true);
  });

  it('still marks an unparseable/garbage response as non-blank (keeps BAD_RESPONSE path)', () => {
    const out = parseRecognize('这不是 JSON，也不是空白标记', params);
    expect(out.covered).toBe(0);
    expect(out.blank).toBe(false);
  });

  it('still marks out-of-range letters as non-blank (keeps 越界 note/error semantics)', () => {
    const out = parseRecognize(JSON.stringify({ answers: [{ q: 1, a: 'Z' }, { q: 2, a: 'Z' }, { q: 3, a: 'Z' }] }), params);
    expect(out.covered).toBe(0);
    expect(out.blank).toBe(false);
    expect(out.answers.every((a: any) => a.flag === '越界')).toBe(true);
  });

  it('keeps normal handwritten answers working (non-blank)', () => {
    const out = parseRecognize(
      JSON.stringify({ answers: [{ q: 1, a: 'a' }, { q: 2, a: 'B' }, { q: 3, a: 'C' }] }),
      params,
    );
    expect(out.covered).toBe(3);
    expect(out.blank).toBe(false);
    expect(out.answers.map((a: any) => a.letter)).toEqual(['A', 'B', 'C']);
  });
});
