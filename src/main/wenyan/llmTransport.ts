import type { LlmUsageSource, ModelRole } from '@preload/contracts';
import { ModelGatewayError } from '@main/llm/errors';
import type { LlmClient } from '@main/llm/llmClient';
import type { LlmUsageContext, WenyanUsageMeta } from '@main/llm/types';

export type WenyanLlmErrorCtor = new (
  code: string,
  message: string,
  details?: Record<string, unknown>,
) => Error;

export type WenyanFetch = (
  url: string,
  init: RequestInit,
  context: {
    config: any;
    label: string;
    attempt: number;
    /** Round 7: paper/student/question context passed from wenyan-core. */
    meta?: WenyanUsageMeta;
    /**
     * 调用方显式指定的角色（第十一轮）：单次调用合并模式（识别+判分同一次请求）由
     * 判分模型完成，调用方传 `grader`，覆盖按 label 前缀（区域识别→vision）的默认路由。
     */
    role?: ModelRole;
  },
) => Promise<Response>;

export const WENYAN_TRANSPORT_GLOBAL = '__NEUROMARK_WENYAN_TRANSPORT__';

export interface WenyanTransportOptions {
  /**
   * Upstream JSON repair helper, called only for the rubric-generation reply.
   * Some models wrap the rubric in fenced JSON but leave bare quotes inside the
   * rubric text; upstream's reference.js calls extractJson() without
   * repairBareQuotes. Repairing in the transport keeps the upstream algorithm
   * untouched while still using its own repair routine.
   */
  repairJson?: (text: string) => unknown;
}

function responseHeaders(headers: Headers): Headers {
  const next = new Headers(headers);
  next.delete('content-length');
  next.delete('content-encoding');
  return next;
}

async function repairRubricResponse(
  response: Response,
  repairJson: (text: string) => unknown,
): Promise<Response> {
  const rawText = await response.text();
  let outer: any;
  try {
    outer = JSON.parse(rawText);
  } catch {
    return new Response(rawText, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders(response.headers),
    });
  }
  const message = outer?.choices?.[0]?.message;
  const content = message?.content;
  if (typeof content !== 'string') {
    return new Response(rawText, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders(response.headers),
    });
  }
  let repaired: unknown = null;
  try {
    repaired = repairJson(content);
  } catch {
    repaired = null;
  }
  if (
    repaired &&
    typeof repaired === 'object' &&
    Array.isArray((repaired as { items?: unknown }).items)
  ) {
    message.content = JSON.stringify(repaired, null, 2);
    return new Response(JSON.stringify(outer), {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders(response.headers),
    });
  }
  return new Response(rawText, {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders(response.headers),
  });
}

function toUpstreamCode(code: string): string {
  if (code === 'MODEL_ROLE_UNBOUND' || code === 'MODEL_KEY_MISSING') {
    return 'CONFIG_MISSING';
  }
  if (code === 'VALIDATION_FAILED') {
    return 'CONFIG_INVALID';
  }
  return code;
}

/**
 * Upstream labels its OCR/transcription calls. Those requests use the
 * `vision` role slot even though the engine's channel is a shallow copy of the
 * main grading channel. Grading, deduction and rubric assistant calls keep
 * their primary role.
 */
export function resolveWenyanRoleForLabel(label: string): ModelRole | undefined {
  const text = String(label || '').trim();
  if (/^(区域识别|单图抄录)/.test(text)) {
    return 'vision';
  }
  if (/^(题号识别|手写答案表|机读定位)/.test(text)) {
    return 'omr_qid';
  }
  return undefined;
}

/**
 * Maps an upstream 文砚判 label (plus the resolved/channel role as fallback) to
 * the unified usage `source` bucket. Careful ordering:
 * - `参考答案` is upstream's rubric generation (reference text -> rubrics), so
 *   it belongs to `wenyan-rubric`.
 * - Only labels for the new "从题目图片生成参考答案" capability (or an explicit
 *   `source: 'wenyan-reference'` on `LlmClient.complete`) go to
 *   `wenyan-reference`.
 * - `test` (upstream connectivity probe) is not recorded.
 */
export function resolveWenyanUsageSource(
  label: string,
  role?: ModelRole,
): LlmUsageSource | null {
  const text = String(label || '').trim();
  if (text === 'test') {
    return null;
  }
  // 单次调用合并（识别+判分同一次请求）显式走 grader：费用/用量归到“主判分”，
  // 不要因为 label 以「区域识别」开头而归到视觉识别。
  if (role === 'grader' && /^(区域识别|单图抄录)/.test(text)) {
    return 'wenyan-grading';
  }
  if (/从题目图片|题目图片生成|参考答案生成/.test(text)) {
    return 'wenyan-reference';
  }
  if (/知识点/.test(text)) {
    return 'wenyan-knowledge';
  }
  if (/参考答案|评分细则|细则|阅卷助手|教研助手/.test(text)) {
    return 'wenyan-rubric';
  }
  if (/题号识别|手写答案表|机读定位|机读|题号/.test(text)) {
    return 'wenyan-omr';
  }
  if (/区域识别|单图抄录|视觉|OCR/i.test(text)) {
    return 'wenyan-vision';
  }
  if (/判分|扣分|复评|仲裁|评分/.test(text)) {
    return 'wenyan-grading';
  }
  switch (role) {
    case 'vision':
      return 'wenyan-vision';
    case 'omr_qid':
      return 'wenyan-omr';
    case 'rubric_assistant':
      return 'wenyan-rubric';
    case 'grader':
      return 'wenyan-grading';
    default:
      return 'wenyan-grading';
  }
}

function cleanMetaText(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text ? text : null;
}

/**
 * Round 7: maps the upstream `meta` (paper / student / question context from
 * `packages/wenyan-core`) into the flat usage context stored on the row and
 * reported to the model monitor.
 *
 * `paperLabel` is `paperCode || name || paperId` (built upstream); a known
 * `studentName` is only appended when the label does not already contain it,
 * so real paper codes like `杜秋辰(67.50分)1面` stay clean while generic codes
 * such as `1班-01` still identify the student.
 */
export function resolveWenyanUsageContext(
  label: string,
  source: LlmUsageSource,
  meta?: WenyanUsageMeta | null,
): LlmUsageContext {
  const raw = meta && typeof meta === 'object' ? meta : {};
  const paperId = cleanMetaText(raw.paperId);
  const studentName = cleanMetaText(raw.studentName);
  // paperLabel = paperCode || name || paperId; a known student name is only
  // appended when the label does not already contain it.
  let paperLabel = cleanMetaText(raw.paperLabel) || paperId;
  if (studentName) {
    if (!paperLabel) {
      paperLabel = studentName;
    } else if (!paperLabel.includes(studentName)) {
      paperLabel = `${paperLabel} · ${studentName}`;
    }
  }
  const questionId = cleanMetaText(raw.questionId);
  let questionLabel = cleanMetaText(raw.questionLabel);
  if (!questionLabel && questionId) {
    questionLabel = `第${questionId}题`;
  }
  return {
    source,
    label,
    paperId,
    paperLabel,
    questionId,
    questionLabel,
  };
}

/**
 * Adapts the 文砚判 callChat transport seam to the unified LlmClient. The
 * upstream module remains responsible for retries/timeouts, so this adapter
 * performs exactly one HTTP attempt. HTTP failures are returned as Response
 * objects (not thrown) so upstream classifyHttp() keeps its error codes.
 */
export function createWenyanTransport(
  llmClient: LlmClient,
  LlmErrorCtor: WenyanLlmErrorCtor,
  options: WenyanTransportOptions = {},
): WenyanFetch {
  return async (url, init, context) => {
    try {
      // 调用方显式指定（如单次调用合并请求 → grader）优先于 label 默认路由。
      const role = context.role ?? resolveWenyanRoleForLabel(context.label);
      const channelRole = (
        context.config?.__neuromark as { role?: ModelRole } | undefined
      )?.role;
      const usageSource = resolveWenyanUsageSource(
        context.label,
        role ?? channelRole,
      );
      const response = await llmClient.sendOnceForWenyan({
        channel: context.config,
        url,
        init,
        role,
        label: context.label,
        // `test` / probes resolve to null and are deliberately not recorded.
        usage: usageSource
          ? resolveWenyanUsageContext(context.label, usageSource, context.meta)
          : undefined,
      });
      if (
        options.repairJson &&
        context.label === '参考答案' &&
        response.ok
      ) {
        return await repairRubricResponse(response, options.repairJson);
      }
      return response;
    } catch (error) {
      if (error instanceof ModelGatewayError) {
        throw new LlmErrorCtor(
          toUpstreamCode(error.code),
          error.message,
          error.details,
        );
      }
      throw error;
    }
  };
}

export function setWenyanTransport(
  transport: WenyanFetch | null,
): void {
  const globalObject = globalThis as Record<string, unknown>;
  if (transport) {
    globalObject[WENYAN_TRANSPORT_GLOBAL] = transport;
  } else {
    delete globalObject[WENYAN_TRANSPORT_GLOBAL];
  }
}
