import fs from 'node:fs/promises';
import sharp from 'sharp';
import { z } from 'zod';
import type { LlmClient } from '@main/llm/llmClient';
import type { ResolvedModelSnapshot } from '@main/llm/types';
import { ANSWER_GENERATION_SYSTEM_PROMPT } from '@main/prompts/answer-generator/system';
import { buildAnswerGenerationUserPrompt } from '@main/prompts/answer-generator/user';
import { ANSWER_GENERATION_JSON_CONTRACT } from '@main/prompts/answer-generator/schema';
import { OperationCancelledError } from '@main/services/operationRegistry';

const MAX_REFERENCE_IMAGES = 12;
const MAX_REFERENCE_IMAGE_SIDE = 2200;
/** 第十轮：单次调用暂停/停止时的统一中文提示（与 operationRegistry 约定一致）。 */
const PAUSED_GENERATION_MESSAGE = '已暂停本次生成';

function isAbortLikeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const candidate = error as {
    code?: unknown;
    name?: unknown;
    message?: unknown;
  };
  return (
    candidate.code === 'ABORTED' ||
    candidate.code === 'OPERATION_CANCELLED' ||
    candidate.name === 'AbortError' ||
    candidate.name === 'OperationCancelledError' ||
    /已暂停|已停止|已取消/.test(String(candidate.message ?? ''))
  );
}

const referenceAnswerResponseSchema = z.object({
  summary: z.string().optional().default(''),
  assumptions: z.array(z.string()).optional().default([]),
  referenceAnswerMarkdown: z.string().trim().min(1),
});

export interface GenerateReferenceAnswerInput {
  /** Data URLs (preferred for renderer file inputs). */
  images?: string[];
  /** Local image paths (for direct IPC / tests). */
  imagePaths?: string[];
  /** Optional teacher instructions. */
  prompt?: string;
  /**
   * Round 7: optional paper/question context for usage accounting + model
   * monitor. Reference answers are usually generated for the whole exam, so
   * these stay null unless a caller supplies a specific paper/qid.
   */
  paperId?: string | null;
  paperLabel?: string | null;
  questionId?: string | null;
  questionLabel?: string | null;
  /** 第十轮：单次调用暂停/停止用的操作 ID（wenyanService 负责注册并转成 signal）。 */
  operationId?: string;
  /** 第十轮：中止信号（由 operationRegistry.begin(operationId).signal 传入）。 */
  signal?: AbortSignal;
}

function cleanContextText(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text ? text : null;
}

/**
 * 参考答案生成的用量 `questionLabel`（第八轮语义化日志）：
 * - 调用方明确给了 questionLabel 则原样使用；
 * - 给了具体题目 → `第X题`；
 * - 没有题目上下文（整卷从题目图片生成参考答案）→ 语义标签 `参考答案生成`
 *   （不再是 null / 第…题），用量页与模型监控原样展示。
 */
export function resolveReferenceAnswerQuestionLabel(input: {
  paperId?: string | null;
  questionId?: string | null;
  questionLabel?: string | null;
}): string | null {
  const explicit = cleanContextText(input?.questionLabel);
  if (explicit) {
    return explicit;
  }
  const questionId = cleanContextText(input?.questionId);
  if (questionId) {
    return `第${questionId}题`;
  }
  return '参考答案生成';
}

export interface GenerateReferenceAnswerResult {
  markdown: string;
  summary: string;
  assumptions: string[];
}

function extractImageBufferFromDataUrl(source: string): Buffer {
  const matched = source.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/);
  if (!matched) {
    throw new Error('图片数据格式无效，无法读取题目图片。');
  }
  return Buffer.from(matched[1], 'base64');
}

async function normalizeImageToJpegBuffer(source: string): Promise<Buffer> {
  const inputBuffer = source.startsWith('data:image/')
    ? extractImageBufferFromDataUrl(source)
    : await fs.readFile(source);

  return sharp(inputBuffer, { animated: false, density: 192 })
    .rotate()
    .flatten({ background: '#ffffff' })
    .resize({
      width: MAX_REFERENCE_IMAGE_SIDE,
      height: MAX_REFERENCE_IMAGE_SIDE,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .jpeg({ quality: 82, mozjpeg: true })
    .toBuffer();
}

function findFirstJsonObject(rawText: string): string {
  const trimmed = rawText
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '');

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    return trimmed;
  }

  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index];

    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === '\\') {
        escaped = true;
        continue;
      }
      if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }

    if (char === '{') {
      if (depth === 0) {
        start = index;
      }
      depth += 1;
    }

    if (char === '}') {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        return trimmed.slice(start, index + 1);
      }
    }
  }

  throw new Error('模型返回中未找到合法 JSON 对象。');
}

function parseReferenceAnswerResponse(rawText: string): GenerateReferenceAnswerResult {
  const text = String(rawText || '').trim();
  if (!text) {
    throw new Error('模型返回为空，未生成可用的参考答案。');
  }

  try {
    const parsed = referenceAnswerResponseSchema.parse(
      JSON.parse(findFirstJsonObject(text)),
    );
    return {
      markdown: parsed.referenceAnswerMarkdown.trim(),
      summary: parsed.summary.trim(),
      assumptions: parsed.assumptions.map((item) => item.trim()).filter(Boolean),
    };
  } catch (error) {
    // Some models answer in Markdown despite the JSON contract. A non-empty
    // answer is still useful to the teacher; strip obvious code fences and keep
    // it as the reference text instead of discarding the whole generation.
    const stripped = text
      .replace(/^```(?:markdown|md)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    if (stripped.length >= 20 && !/^\{/.test(stripped)) {
      return {
        markdown: stripped,
        summary: '',
        assumptions: ['模型未按 JSON 结构返回，已直接采用返回的 Markdown 文本。'],
      };
    }
    throw new Error(
      `解析参考答案失败：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/**
 * Generate a reference answer from question images using the rubric_assistant
 * model. Used by “评分细则 → 从题目图片生成参考答案”; the result is returned for
 * the teacher to review before it is written into exam config referenceText.
 */
export async function generateReferenceAnswerFromImages(input: {
  llmClient: LlmClient;
  snapshot: ResolvedModelSnapshot;
  images?: string[];
  imagePaths?: string[];
  prompt?: string;
  /** Round 7: optional paper/question context for usage + model monitor. */
  paperId?: string | null;
  paperLabel?: string | null;
  questionId?: string | null;
  questionLabel?: string | null;
  /**
   * 老师长期阅卷记忆前缀（全局「提示词管理」启用的 Markdown 文档）。
   * 非空时放在 system content 最前（ANSWER_GENERATION_SYSTEM_PROMPT 之前）。
   */
  teacherMemoryPrefix?: string;
  /**
   * 第十轮：单次调用暂停/停止信号。中止时抛 OperationCancelledError('已暂停本次生成')，
   * 不写回任何内容（继续=同一输入重发）。
   */
  signal?: AbortSignal;
}): Promise<GenerateReferenceAnswerResult> {
  if (input.signal?.aborted) {
    throw new OperationCancelledError(PAUSED_GENERATION_MESSAGE);
  }
  const sources = [
    ...(Array.isArray(input.images) ? input.images : []),
    ...(Array.isArray(input.imagePaths) ? input.imagePaths : []),
  ]
    .map((item) => String(item ?? '').trim())
    .filter(Boolean);

  if (!sources.length) {
    throw new Error('请先选择至少一张题目图片。');
  }
  if (sources.length > MAX_REFERENCE_IMAGES) {
    throw new Error(`一次最多使用 ${MAX_REFERENCE_IMAGES} 张题目图片。`);
  }

  let imageUrls: string[];
  try {
    imageUrls = await Promise.all(
      sources.map(async (source) => {
        const jpegBuffer = await normalizeImageToJpegBuffer(source);
        return `data:image/jpeg;base64,${jpegBuffer.toString('base64')}`;
      }),
    );
  } catch (error) {
    throw new Error(
      `读取题目图片失败：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  // 图片预处理（sharp 压缩）期间可能收到暂停：不再发起模型请求。
  if (input.signal?.aborted) {
    throw new OperationCancelledError(PAUSED_GENERATION_MESSAGE);
  }

  const promptText =
    String(input.prompt ?? '').trim() ||
    '请根据题目图片生成完整、可直接用于阅卷的参考答案与评分要点。';
  // 长期阅卷记忆前缀放 system 最前；无前缀时与旧提示词逐字一致。
  const memoryPrefix = String(input.teacherMemoryPrefix ?? '').trim();
  const systemContent = [
    memoryPrefix,
    ANSWER_GENERATION_SYSTEM_PROMPT,
    ANSWER_GENERATION_JSON_CONTRACT,
  ]
    .filter(Boolean)
    .join('\n\n');
  const messages = [
    {
      role: 'system' as const,
      content: systemContent,
    },
    {
      role: 'user' as const,
      content: [
        {
          type: 'text' as const,
          text: buildAnswerGenerationUserPrompt({
            title: '题目图片参考答案',
            promptText,
            imageCount: imageUrls.length,
          }),
        },
        ...imageUrls.map((url) => ({
          type: 'image_url' as const,
          image_url: { url, detail: 'high' as const },
        })),
      ],
    },
  ];

  const paperId = cleanContextText(input.paperId);
  const questionId = cleanContextText(input.questionId);
  // 第八轮语义化日志：无题目/试卷上下文时用 `参考答案生成`，不再留空或包成“第…题”。
  const questionLabel = resolveReferenceAnswerQuestionLabel({
    paperId: input.paperId,
    questionId: input.questionId,
    questionLabel: input.questionLabel,
  });
  let result;
  try {
    result = await input.llmClient.complete(input.snapshot, {
      messages,
      temperature: 0.2,
      maxTokens: 9000,
      source: 'wenyan-reference',
      label: '从题目图片生成参考答案',
      paperId,
      // paperLabel = paperCode || name || paperId（调用方未给 label 时退回 id）。
      paperLabel: cleanContextText(input.paperLabel) || paperId,
      questionId,
      questionLabel,
      // 第十轮：暂停/停止时中止在途请求；网关把中止映射为 ABORTED，这里统一转成
      // OperationCancelledError（中文提示），渲染层识别后保留输入/图片、可继续重发。
      signal: input.signal,
    });
  } catch (error) {
    if (input.signal?.aborted || isAbortLikeError(error)) {
      throw new OperationCancelledError(PAUSED_GENERATION_MESSAGE);
    }
    throw error;
  }
  // 响应已返回但期间收到暂停：按暂停处理，不把本次生成结果交给调用方。
  if (input.signal?.aborted) {
    throw new OperationCancelledError(PAUSED_GENERATION_MESSAGE);
  }

  return parseReferenceAnswerResponse(result.content);
}
