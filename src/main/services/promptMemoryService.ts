import { eq } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import type {
  PromptMemoryChatInput,
  PromptMemoryChatResult,
  PromptMemoryDocument,
  PromptMemoryDocumentInput,
  PromptMemoryMessage,
  PromptMemoryState,
} from '@preload/contracts';
import { getDatabase } from '@main/database/client';
import { appSettingsTable } from '@main/database/schema';
import type { LlmClient } from '@main/llm/llmClient';
import type { ModelRegistry } from '@main/llm/registry';
import { buildAssistantAttachmentPrompt } from '@main/wenyan/assistantAttachments';
import {
  OperationCancelledError,
  operationRegistry,
} from './operationRegistry';
import {
  PROMPT_MEMORY_DELETE_NOT_FOUND,
  PROMPT_MEMORY_EMPTY_MESSAGE,
  PROMPT_MEMORY_LIMITS,
  PROMPT_MEMORY_LLM_UNAVAILABLE,
  PROMPT_MEMORY_MESSAGE_TOO_LONG,
  PROMPT_MEMORY_MISSING_ID,
  PROMPT_MEMORY_NO_CHANGE_REPLY,
  PROMPT_MEMORY_ROLE_UNBOUND,
  PROMPT_MEMORY_SAVE_NOT_FOUND,
  PROMPT_MEMORY_TOO_MANY_DOCUMENTS,
  applyPromptMemoryOperations,
  buildPromptMemoryChatMessages,
  buildPromptMemoryPrefix,
  buildPromptMemoryState,
  countEnabledPromptMemoryDocuments,
  normalizePromptMemoryStore,
  parsePromptMemoryAssistantReply,
  validatePromptMemoryDocumentFields,
  type PromptMemoryStore,
} from '@main/prompts/prompt-memory';

/**
 * 全局「提示词管理」后端：长期阅卷记忆（Markdown 文档）+ 记忆助手。
 *
 * 存储：`app_settings` 表里独立的 key=`prompt-memory`（JSON `{documents, messages}`），
 * 不读写 `global` 键，因此不会覆盖外观/统计口径设置。
 *
 * 前缀注入：
 * - `getPromptMemoryPrefix()` → 字符串（启用且非空文档拼成；无则 ''）；
 * - `getPromptMemoryInjection()` → `{ prefix, count }`，count 为实际进入前缀的文档数；
 * - `getEnabledPromptMemoryCount()` → count；
 * 由 wenyanService 在批阅（grading.memoryPrefix → 判分/扣分/单次模式/复评）、
 * 细则讨论（rubricChat）与参考答案生成（referenceAnswer）时注入。
 *
 * 记忆助手（sendChat）：
 * - 角色 `rubric_assistant`，`llmClient.complete(snapshot, { temperature: 0.2,
 *   maxTokens: 3000, source: 'wenyan-rubric', label: '长期记忆管理' })`；
 * - 模型输出 `{reply, operations}` → 宽松解析 → 自动应用 operations → 落库；
 * - 成功才把 user + assistant 消息持久化（保留最近 40），失败不落库、不产生重复 user；
 * - 返回 `{state, reply, applied}`；applied 摘要固定 `新建《…》/更新《…》/删除《…》`。
 */

export const PROMPT_MEMORY_SETTING_KEY = 'prompt-memory';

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

/** 读 app_settings 的 prompt-memory JSON；任何异常（表/JSON 损坏）都退化为空记忆，不阻塞批阅。 */
function readPromptMemoryStore(): PromptMemoryStore {
  try {
    const row = getDatabase()
      .select()
      .from(appSettingsTable)
      .where(eq(appSettingsTable.key, PROMPT_MEMORY_SETTING_KEY))
      .get();
    if (!row) {
      return { documents: [], messages: [] };
    }
    const parsed = JSON.parse(row.valueJson) as unknown;
    return normalizePromptMemoryStore(parsed);
  } catch {
    return { documents: [], messages: [] };
  }
}

/** 写 prompt-memory JSON（只 upsert 自己的 key，不动 global）。 */
function writePromptMemoryStore(
  documents: PromptMemoryDocument[],
  messages: PromptMemoryMessage[],
): void {
  const db = getDatabase();
  const now = new Date().toISOString();
  const valueJson = JSON.stringify({ documents, messages });
  const existing = db
    .select()
    .from(appSettingsTable)
    .where(eq(appSettingsTable.key, PROMPT_MEMORY_SETTING_KEY))
    .get();
  if (existing) {
    db.update(appSettingsTable)
      .set({ valueJson, updatedAt: now })
      .where(eq(appSettingsTable.key, PROMPT_MEMORY_SETTING_KEY))
      .run();
  } else {
    db.insert(appSettingsTable)
      .values({ key: PROMPT_MEMORY_SETTING_KEY, valueJson, updatedAt: now })
      .run();
  }
}

export interface PromptMemoryInjection {
  /** 供 system prompt 最前使用的可复用前缀；未启用任何非空文档时为 ''。 */
  prefix: string;
  /** 实际进入前缀的启用文档数（N 篇）。 */
  count: number;
}

/**
 * 读取当前长期记忆注入内容（prefix + 实际注入的文档数）。
 * 纯读取，任何异常都退化为 `{prefix: '', count: 0}`，保证批阅/讨论不被记忆读取阻塞。
 */
export function getPromptMemoryInjection(): PromptMemoryInjection {
  const { documents } = readPromptMemoryStore();
  return {
    prefix: buildPromptMemoryPrefix(documents),
    count: countEnabledPromptMemoryDocuments(documents),
  };
}

/** 可复用前缀（字符串）；无启用文档或读取失败返回 ''。 */
export function getPromptMemoryPrefix(): string {
  return getPromptMemoryInjection().prefix;
}

/** 启用且正文非空、实际进入前缀的文档数（供观测/排查）。 */
export function getEnabledPromptMemoryCount(): number {
  return getPromptMemoryInjection().count;
}

export class PromptMemoryService {
  constructor(
    private readonly registry: ModelRegistry,
    private readonly llmClient: LlmClient | null,
  ) {}

  getState(): PromptMemoryState {
    const { documents, messages } = readPromptMemoryStore();
    return buildPromptMemoryState(documents, messages);
  }

  /**
   * 保存文档（新建或更新）：
   * - 无 id（或空 id）：新建，enabled 缺省 true；文档数上限 30；
   * - 带 id：更新标题/正文/启用态（enabled 缺省保留原值）；id 不存在抛中文错误；
   * - 标题 trim 后 1–80 字；content 允许空串、≤20000 字；仅改自己的 key。
   */
  saveDocument(input: PromptMemoryDocumentInput): PromptMemoryState {
    const { documents, messages } = readPromptMemoryStore();
    const fields = validatePromptMemoryDocumentFields({
      title: input?.title,
      content: input?.content,
    });
    if (!fields.ok) {
      throw new Error(fields.error);
    }
    const id = String(input?.id ?? '').trim();
    const now = new Date().toISOString();
    let nextDocuments: PromptMemoryDocument[];
    if (id) {
      const index = documents.findIndex((doc) => doc.id === id);
      if (index < 0) {
        throw new Error(PROMPT_MEMORY_SAVE_NOT_FOUND);
      }
      const existing = documents[index];
      const enabled =
        typeof input?.enabled === 'boolean' ? input.enabled : existing.enabled;
      nextDocuments = documents.map((doc, i) =>
        i === index
          ? {
              ...doc,
              title: fields.title,
              content: fields.content,
              enabled,
              updatedAt: now,
            }
          : doc,
      );
    } else {
      if (documents.length >= PROMPT_MEMORY_LIMITS.maxDocuments) {
        throw new Error(PROMPT_MEMORY_TOO_MANY_DOCUMENTS);
      }
      let newId = nanoid(12);
      let guard = 0;
      while (
        (!newId || documents.some((doc) => doc.id === newId)) &&
        guard < 20
      ) {
        newId = nanoid(12);
        guard += 1;
      }
      nextDocuments = [
        ...documents,
        {
          id: newId,
          title: fields.title,
          content: fields.content,
          enabled: typeof input?.enabled === 'boolean' ? input.enabled : true,
          createdAt: now,
          updatedAt: now,
        },
      ];
    }
    writePromptMemoryStore(nextDocuments, messages);
    return buildPromptMemoryState(nextDocuments, messages);
  }

  /**
   * 删除文档；不存在的 id 抛中文错误（非幂等），避免 UI 静默误以为删成功。
   * 文档删除不影响消息记录。
   */
  deleteDocument(id: string): PromptMemoryState {
    const targetId = String(id ?? '').trim();
    if (!targetId) {
      throw new Error(PROMPT_MEMORY_MISSING_ID);
    }
    const { documents, messages } = readPromptMemoryStore();
    const index = documents.findIndex((doc) => doc.id === targetId);
    if (index < 0) {
      throw new Error(PROMPT_MEMORY_DELETE_NOT_FOUND);
    }
    const nextDocuments = documents.filter((_, i) => i !== index);
    writePromptMemoryStore(nextDocuments, messages);
    return buildPromptMemoryState(nextDocuments, messages);
  }

  /** 清空记忆助手对话消息（不影响文档/前缀）。 */
  clearMessages(): PromptMemoryState {
    const { documents } = readPromptMemoryStore();
    writePromptMemoryStore(documents, []);
    return buildPromptMemoryState(documents, []);
  }

  /**
   * 阅卷助手（长期记忆管理）一轮对话：
   * - 校验消息（有附件时可为空，1–6000 字）与角色绑定（未绑定给中文错误）；
   * - 附件经 `buildAssistantAttachmentPrompt` 处理（图片 → 图片块；文本/.docx/PDF →
   *   文本/图片；非视觉模型收到图片/PDF 给中文错误）；附件不落库；
   * - system = 当前文档 JSON + 规则 + 输出格式；历史最近 12 条；本次 user（含附件内容）；
   * - 模型输出宽松解析 → 自动应用 operations → 落库（最近 40 条消息）；
   * - 返回 `{state, reply, applied}`；无变化 applied=[]、文档/消息不变（仍追加本轮 user+assistant）。
   * - LLM 调用失败/未绑定/附件非法：直接 reject，不落库 user/assistant（重试不会重复 user 消息）。
   * - 第十轮暂停/停止：`input.operationId`（未传 options.signal 时自动注册 operationRegistry）或
   *   `options.signal` 中止在途请求；抛 `OperationCancelledError('已暂停本次生成')`，不写文档/消息。
   */
  async sendChat(
    input: PromptMemoryChatInput,
    options?: { signal?: AbortSignal },
  ): Promise<PromptMemoryChatResult> {
    // 第十轮：单次调用暂停/停止。
    // - 优先使用调用方传入的 signal（如 IPC/服务层统一 begin 后传入）；
    // - 未传 signal 且带 input.operationId 时，这里自行注册 operationRegistry，
    //   这样 IPC 只传 input 也能被 window.neuromark.operations.cancel(id) 中止；
    // - 中止统一抛 OperationCancelledError('已暂停本次生成')，文档/消息不落库
    //   （继续=同一输入重发，成功才写 user+assistant，不产生重复 user）。
    const externalSignal = options?.signal;
    const operationId = String(input?.operationId ?? '').trim();
    const handle =
      !externalSignal && operationId
        ? operationRegistry.begin(operationId)
        : null;
    const signal = externalSignal ?? handle?.signal;
    try {
      return await this.sendChatWithSignal(input, signal);
    } finally {
      handle?.end();
    }
  }

  /**
   * sendChat 的实际执行体（带中止信号）：
   * 校验 → 解析附件 → 调模型（signal 透传到 llmClient.complete）→ 成功才应用操作并落库。
   * 任一阶段已中止或模型因中止失败：抛 OperationCancelledError，不写任何文档/消息。
   */
  private async sendChatWithSignal(
    input: PromptMemoryChatInput,
    signal?: AbortSignal,
  ): Promise<PromptMemoryChatResult> {
    const throwIfAborted = (): void => {
      if (signal?.aborted) {
        throw new OperationCancelledError(PAUSED_GENERATION_MESSAGE);
      }
    };
    const message = String(input?.message ?? '').trim();
    const attachments = Array.isArray(input?.attachments)
      ? input.attachments
      : [];
    // 第八轮：允许“仅附件、不写文字”发送；两者都空才报错。
    if (!message && !attachments.length) {
      throw new Error(PROMPT_MEMORY_EMPTY_MESSAGE);
    }
    if (Array.from(message).length > PROMPT_MEMORY_LIMITS.maxMessageChars) {
      throw new Error(PROMPT_MEMORY_MESSAGE_TOO_LONG);
    }
    const llmClient = this.llmClient;
    if (!llmClient || typeof llmClient.complete !== 'function') {
      throw new Error(PROMPT_MEMORY_LLM_UNAVAILABLE);
    }
    let snapshot;
    try {
      snapshot = this.registry.resolveRole('rubric_assistant');
    } catch {
      throw new Error(PROMPT_MEMORY_ROLE_UNBOUND);
    }
    throwIfAborted();
    // 附件先解析成模型内容（图片/PDF 需要模型支持视觉；失败给中文错误且不调用模型）。
    const attachmentPrompt = await buildAssistantAttachmentPrompt({
      message,
      attachments,
      supportsVision: Boolean(snapshot?.profile?.supportsVision),
      assistantName: '阅卷助手（长期记忆管理）',
    });
    // 附件处理期间可能已收到暂停：不再调用模型，也不落库。
    throwIfAborted();
    const stored = readPromptMemoryStore();
    const messages = buildPromptMemoryChatMessages({
      documents: stored.documents,
      history: stored.messages,
      message,
      userContent: attachmentPrompt.content,
    });
    let result;
    try {
      result = await llmClient.complete(snapshot, {
        messages,
        temperature: 0.2,
        maxTokens: 3000,
        source: 'wenyan-rubric',
        label: '长期记忆管理',
        // Round 7/8: 阅卷助手（长期记忆）是全局调用（不关联任何答卷/题目）；
        // 用量/监控里用语义标签 `长期记忆` 标明范围（不再显示成“第…题”）。
        paperId: null,
        paperLabel: null,
        questionId: null,
        questionLabel: '长期记忆',
        // 第十轮：暂停/停止时中止在途请求（网关把中止映射为 ABORTED）。
        signal,
      });
    } catch (error) {
      if (signal?.aborted || isAbortLikeError(error)) {
        throw new OperationCancelledError(PAUSED_GENERATION_MESSAGE);
      }
      throw error;
    }
    // 响应已返回但期间收到暂停：按暂停处理，不应用 operations、不写文档/消息
    // （继续时重发同一输入，成功后才落库，避免产生半截状态或重复 user）。
    throwIfAborted();
    const parsed = parsePromptMemoryAssistantReply(result?.content);
    const now = new Date().toISOString();
    const appliedResult = applyPromptMemoryOperations(
      stored.documents,
      parsed.operations,
      { now: () => now },
    );
    const applied = appliedResult.applied;
    let reply = parsed.reply;
    if (!reply) {
      reply = applied.length
        ? `已自动应用：${applied.join('；')}`
        : PROMPT_MEMORY_NO_CHANGE_REPLY;
    }
    if (appliedResult.skipped > 0) {
      reply = `${reply}\n\n（有 ${appliedResult.skipped} 项操作未通过校验或超出限制，未应用。）`;
    }
    // 只有成功才持久化 user + assistant（失败不落库，重试不产生重复 user 消息）。
    // 附件不落库：用户消息只保留原消息 + `[附件：文件名…]`，不写入附件正文/base64。
    const userMessage: PromptMemoryMessage = {
      id: nanoid(12),
      role: 'user',
      content: attachmentPrompt.visibleText,
      createdAt: now,
    };
    const assistantMessage: PromptMemoryMessage = {
      id: nanoid(12),
      role: 'assistant',
      content: reply,
      createdAt: now,
    };
    const nextMessages = [
      ...stored.messages,
      userMessage,
      assistantMessage,
    ].slice(-PROMPT_MEMORY_LIMITS.maxMessages);
    const nextDocuments = appliedResult.documents;
    writePromptMemoryStore(nextDocuments, nextMessages);
    return {
      state: buildPromptMemoryState(nextDocuments, nextMessages),
      reply,
      applied,
    };
  }
}
