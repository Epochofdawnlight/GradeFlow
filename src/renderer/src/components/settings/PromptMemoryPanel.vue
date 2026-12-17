<script setup lang="ts">
/**
 * 全局设置 → 提示词：老师个人阅卷习惯的长期记忆（Markdown 文档 + 阅卷助手 · 长期记忆）。
 *
 * - 文档：新建 / 导入 .md / 选中 / 编辑（标题、Markdown 正文、预览、启用）/ 保存 / 两步确认删除；
 * - 前缀：启用的文档由后端拼成可复用前缀（`state.prefixPreview`），`查看前缀` 只读预览；
 * - 阅卷助手（长期记忆）：对话后后端自动应用新增/更新/删除并保存，返回最新 state；UI 用 applied
 *   摘要定位到对应文档并刷新列表 / 选中项 / 前缀预览，不做逐条确认；支持图片/文档附件；
 * - 错误统一在顶部 `.memory-error` 内联展示（加载失败带重试）；成功操作显示 `.memory-notice`；
 * - 布局：文档列 / 聊天列可拖拽调宽（`ResizeHandle`，localStorage 持久化；窄屏自动堆叠并隐藏手柄）。
 */
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { NButton, NSpin } from 'naive-ui';
import type {
  PromptMemoryDocument,
  PromptMemoryMessage,
  PromptMemoryState,
} from '@preload/contracts';
import ResizeHandle from '@/components/common/ResizeHandle.vue';
import MarkdownRenderer from '@/components/MarkdownRenderer.vue';
import {
  ASSISTANT_ATTACHMENT_ACCEPT,
  ATTACHMENT_KIND_LABELS,
  readAssistantAttachmentFiles,
  toAssistantAttachment,
  type AssistantAttachmentItem,
} from '@/utils/assistantAttachments';
import { readStoredWidth } from '@/utils/resizable';

/** 新文档默认启用（与后端 create 缺省保持一致，便于“记住即生效”）。 */
const NEW_DOC_ENABLED = true;
const MAX_TITLE = 80;
const MAX_CONTENT = 20000;
const MAX_DOCUMENTS = 30;
const MAX_CHAT_CHARS = 6000;
const NEW_DRAFT_KEY = '__new__';

const CHAT_SUGGESTIONS = [
  '记住：主观题只写关键词、未结合材料分析的，最多给一半分',
  '把“不写原因”的扣分习惯写进长期记忆',
];

const contentPlaceholder =
  '用 Markdown 写下你的阅卷习惯，例如：\n- 主观题只写关键词、未结合材料分析的，最多给一半分\n- 不写原因的题目，最多给 1 分';

const MEMORY_DOCS_WIDTH_STORAGE_KEY = 'neuromark.memory.docsWidth';
const MEMORY_CHAT_WIDTH_STORAGE_KEY = 'neuromark.memory.chatWidth';
const MEMORY_DOCS_WIDTH_DEFAULT = 190;
const MEMORY_DOCS_WIDTH_MIN = 150;
const MEMORY_DOCS_WIDTH_MAX = 300;
const MEMORY_CHAT_WIDTH_DEFAULT = 440;
const MEMORY_CHAT_WIDTH_MIN = 340;
const MEMORY_CHAT_WIDTH_MAX = 640;

interface MemoryDraft {
  id: string | null;
  title: string;
  content: string;
  enabled: boolean;
}

type EditorMode = 'edit' | 'preview';

const state = ref<PromptMemoryState>({
  documents: [],
  messages: [],
  prefixPreview: '',
});

const loading = ref(true);
const loadFailed = ref(false);
const error = ref('');
const notice = ref('');

const selectedId = ref<string | null>(null);
const hasDraft = ref(false);
const draft = ref<MemoryDraft>(blankDraft());
const editorMode = ref<EditorMode>('edit');
const confirmingDelete = ref(false);

const savingDoc = ref(false);
const deleting = ref(false);
const importing = ref(false);

const prefixOpen = ref(false);

const chatInput = ref('');
const chatSending = ref(false);
const clearingChat = ref(false);
const chatComposing = ref(false);

/* ---- 附件（图片 / 文本 / PDF / Word，发给后端由阅卷助手解析） ---- */
const chatAttachments = ref<AssistantAttachmentItem[]>([]);
const attachError = ref('');
const attachReading = ref(false);
const attachInputRef = ref<HTMLInputElement | null>(null);
let attachmentEpoch = 0;

/* ---- 第十轮：单次调用暂停 / 继续 / 待续回合持久化 ---- */
const MEMORY_PENDING_STORAGE_KEY = 'gradeflow.memory.pending';
const MEMORY_PENDING_ATTACHMENT_NOTE =
  '附件较大，未能随待续草稿保存；当前页面内仍保留附件。';
const MEMORY_PENDING_STORAGE_FAILED_NOTE =
  '无法写入本地待续草稿；当前页面内仍保留输入与附件。';

interface MemoryPendingTurn {
  message: string;
  attachments: AssistantAttachmentItem[];
  savedAt: string;
}

/** 当前暂停待续的回合（输入/附件已还原到输入区）；`null` 表示没有暂停态。 */
const pausedMemoryTurn = ref<MemoryPendingTurn | null>(null);
/** 待续草稿写入 localStorage 降级/失败时的内联提示。 */
const pendingMemoryNote = ref('');
/** 已点击“停止生成”，等待在途请求以中止错误收口（防重复点击）。 */
const chatStopping = ref(false);
/** 当前在途单次调用的 operationId（供停止按钮取消）；空串表示没有在途调用。 */
let activeChatOperationId = '';

/* ---- 可拖拽列宽（桌面三栏；≤1359 自动两栏并隐藏手柄） ---- */
const memoryDocsWidth = ref(
  readStoredWidth({
    storageKey: MEMORY_DOCS_WIDTH_STORAGE_KEY,
    defaultWidth: MEMORY_DOCS_WIDTH_DEFAULT,
    min: MEMORY_DOCS_WIDTH_MIN,
    max: MEMORY_DOCS_WIDTH_MAX,
  }),
);
const memoryChatWidth = ref(
  readStoredWidth({
    storageKey: MEMORY_CHAT_WIDTH_STORAGE_KEY,
    defaultWidth: MEMORY_CHAT_WIDTH_DEFAULT,
    min: MEMORY_CHAT_WIDTH_MIN,
    max: MEMORY_CHAT_WIDTH_MAX,
  }),
);

const titleInputRef = ref<HTMLInputElement | null>(null);
const importInputRef = ref<HTMLInputElement | null>(null);
const chatInputRef = ref<HTMLTextAreaElement | null>(null);
const chatScrollerRef = ref<HTMLElement | null>(null);

/** 切换文档时暂存未保存草稿（按 id / `__new__`），避免丢失输入。 */
const draftCache = new Map<string, MemoryDraft>();
/** 本次会话内 assistant 消息 → 自动应用摘要（历史消息无此字段）。 */
const appliedByMessageId = new Map<string, string[]>();
/** 本次会话内 assistant 消息 → 后端 reply（若与 state 中内容不一致时优先展示 reply）。 */
const replyOverrideById = new Map<string, string>();

const documents = computed(() => state.value.documents);
const messages = computed(() => state.value.messages);
// 与后端前缀口径一致：启用且正文非空的文档才会真正进入阅卷前缀。
const enabledCount = computed(
  () =>
    state.value.documents.filter(
      (doc) => doc.enabled && doc.content.trim().length > 0,
    ).length,
);
const enabledSummary = computed(() =>
  enabledCount.value > 0
    ? `已启用 ${enabledCount.value} 篇 · 将作为阅卷前缀`
    : '已启用 0 篇 · 启用后作为阅卷前缀',
);

const draftIsDirty = computed(() => {
  if (!hasDraft.value) {
    return false;
  }
  const current = draft.value;
  if (current.id == null) {
    return (
      current.title.trim() !== '' ||
      current.content !== '' ||
      current.enabled !== NEW_DOC_ENABLED
    );
  }
  const persisted = state.value.documents.find(
    (doc) => doc.id === current.id,
  );
  if (!persisted) {
    return true;
  }
  return (
    current.title !== persisted.title ||
    current.content !== persisted.content ||
    current.enabled !== persisted.enabled
  );
});

const editorStateLabel = computed(() => {
  if (savingDoc.value) {
    return '保存中…';
  }
  if (deleting.value) {
    return '删除中…';
  }
  if (importing.value) {
    return '导入中…';
  }
  if (!hasDraft.value) {
    return '';
  }
  if (draft.value.id === null) {
    return draftIsDirty.value ? '有未保存更改' : '新文档';
  }
  return draftIsDirty.value ? '有未保存更改' : '已保存';
});

const chatBusy = computed(
  () => chatSending.value || loading.value || attachReading.value,
);
const canSend = computed(
  () =>
    (chatInput.value.trim().length > 0 || chatAttachments.value.length > 0) &&
    !chatBusy.value,
);

/* ------------------------------------------------------------------ helpers */
function blankDraft(): MemoryDraft {
  return { id: null, title: '', content: '', enabled: NEW_DOC_ENABLED };
}

function cloneDraft(doc: PromptMemoryDocument): MemoryDraft {
  return {
    id: doc.id,
    title: doc.title,
    content: doc.content,
    enabled: doc.enabled,
  };
}

function describeError(errorValue: unknown, fallback: string): string {
  let message = '';
  if (errorValue instanceof Error) {
    message = errorValue.message;
  } else if (typeof errorValue === 'string') {
    message = errorValue;
  }
  message = message
    .replace(/^Error invoking remote method '[^']+':\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim();
  return message || fallback;
}

/* ------------------------------------------------------------------ 第十轮：暂停 / 继续 / 待续回合持久化 */
function newMemoryOperationId(): string {
  try {
    if (
      typeof crypto !== 'undefined' &&
      typeof crypto.randomUUID === 'function'
    ) {
      return `memory-${crypto.randomUUID()}`;
    }
  } catch {
    // 忽略：退回时间戳 + 随机数。
  }
  return `memory-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 中止/暂停错误识别：服务端抛 OperationCancelledError；经 Electron IPC 包装后
 * message 常为 `Error invoking remote method ...: Error: 已暂停本次生成`，按子串/code 判定。
 */
function isMemoryAbortError(errorValue: unknown): boolean {
  if (typeof errorValue === 'string') {
    return /已暂停|已停止|已取消/.test(errorValue);
  }
  if (!errorValue || typeof errorValue !== 'object') {
    return false;
  }
  const candidate = errorValue as {
    code?: unknown;
    name?: unknown;
    message?: unknown;
  };
  if (
    candidate.code === 'OPERATION_CANCELLED' ||
    candidate.name === 'OperationCancelledError'
  ) {
    return true;
  }
  return /已暂停|已停止|已取消/.test(String(candidate.message ?? ''));
}

function normalizePendingMemoryKind(
  raw: unknown,
  record: Record<string, unknown>,
): AssistantAttachmentItem['kind'] {
  if (raw === 'image' || raw === 'text' || raw === 'file') {
    return raw;
  }
  // 兼容只存契约字段（无 kind）的待续草稿：按内容推断 chip 类型。
  const mime =
    typeof record.mimeType === 'string' ? record.mimeType.toLowerCase() : '';
  if (typeof record.dataUrl === 'string' || mime.startsWith('image/')) {
    return 'image';
  }
  if (typeof record.text === 'string' || mime.startsWith('text/')) {
    return 'text';
  }
  return 'file';
}

function cloneMemoryAttachmentItems(
  items: AssistantAttachmentItem[],
): AssistantAttachmentItem[] {
  return items.map((item) => ({ ...item }));
}

/** 从 localStorage 读回待续回合；结构非法或内容为空时视为没有。 */
function readMemoryPending(): MemoryPendingTurn | null {
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    const raw = window.localStorage.getItem(MEMORY_PENDING_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as {
      message?: unknown;
      attachments?: unknown;
      savedAt?: unknown;
    } | null;
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    const message = typeof parsed.message === 'string' ? parsed.message : '';
    const rawAttachments = Array.isArray(parsed.attachments)
      ? parsed.attachments
      : [];
    const items: AssistantAttachmentItem[] = [];
    rawAttachments.forEach((entry, index) => {
      if (!entry || typeof entry !== 'object') {
        return;
      }
      const record = entry as Record<string, unknown>;
      const name =
        typeof record.name === 'string' && record.name.trim()
          ? record.name
          : `附件${index + 1}`;
      const mimeType =
        typeof record.mimeType === 'string'
          ? record.mimeType
          : 'application/octet-stream';
      const item: AssistantAttachmentItem = {
        key:
          typeof record.key === 'string' && record.key
            ? record.key
            : `att-restored-${Date.now()}-${index}`,
        kind: normalizePendingMemoryKind(record.kind, record),
        name,
        mimeType,
      };
      if (typeof record.dataUrl === 'string') {
        item.dataUrl = record.dataUrl;
      }
      if (typeof record.text === 'string') {
        item.text = record.text;
      }
      if (typeof record.base64 === 'string') {
        item.base64 = record.base64;
      }
      if (item.dataUrl || item.text || item.base64) {
        items.push(item);
      }
    });
    if (!message.trim() && !items.length) {
      return null;
    }
    const savedAt =
      typeof parsed.savedAt === 'string' && parsed.savedAt
        ? parsed.savedAt
        : new Date().toISOString();
    return { message, attachments: items, savedAt };
  } catch {
    return null;
  }
}

/**
 * 写入待续回合：先尝试带附件完整保存；超出 localStorage 配额时退回只存文本，
 * 返回 `text-only` 供 UI 提示（当前页面内仍保留附件，继续/重试不受影响）。
 */
function persistMemoryPending(
  turn: MemoryPendingTurn,
): 'full' | 'text-only' | 'failed' {
  if (typeof window === 'undefined') {
    return 'failed';
  }
  try {
    window.localStorage.setItem(
      MEMORY_PENDING_STORAGE_KEY,
      JSON.stringify(turn),
    );
    return 'full';
  } catch {
    if (!turn.attachments.length) {
      try {
        window.localStorage.removeItem(MEMORY_PENDING_STORAGE_KEY);
      } catch {
        // 忽略
      }
      return 'failed';
    }
    try {
      window.localStorage.setItem(
        MEMORY_PENDING_STORAGE_KEY,
        JSON.stringify({ ...turn, attachments: [] }),
      );
      return 'text-only';
    } catch {
      try {
        window.localStorage.removeItem(MEMORY_PENDING_STORAGE_KEY);
      } catch {
        // 忽略
      }
      return 'failed';
    }
  }
}

function removeMemoryPending(): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.localStorage.removeItem(MEMORY_PENDING_STORAGE_KEY);
  } catch {
    // 忽略
  }
}

/** 与服务端持久化的 user 文本口径一致（`消息` + `[附件：文件名…]`）。 */
function memoryPendingVisibleText(
  message: string,
  items: AssistantAttachmentItem[],
): string {
  const names = items.map((item) => item.name).filter(Boolean);
  const marker = names.length ? `[附件：${names.join('、')}]` : '';
  return [message.trim(), marker].filter(Boolean).join('\n\n');
}

function normalizeMemoryComparableText(value: string): string {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 历史里是否已经出现过该待续回合：若匹配的 user 消息就是最后一条（已写入 user）
 * 或其后已有 assistant 回复，说明本轮实际已落库，本地 pending 属于陈旧数据。
 */
function isMemoryPendingStale(
  history: PromptMemoryMessage[],
  pending: MemoryPendingTurn,
): boolean {
  const names = pending.attachments.map((item) => item.name).filter(Boolean);
  const visible = normalizeMemoryComparableText(
    memoryPendingVisibleText(pending.message, pending.attachments),
  );
  const plain = normalizeMemoryComparableText(pending.message);
  const optimistic = normalizeMemoryComparableText(
    pending.message || (names.length ? `[附件：${names.join('、')}]` : ''),
  );
  const candidates = new Set([visible, plain, optimistic].filter(Boolean));
  if (!candidates.size) {
    return false;
  }
  for (let index = 0; index < history.length; index += 1) {
    const item = history[index];
    if (item.role !== 'user') {
      continue;
    }
    if (!candidates.has(normalizeMemoryComparableText(item.content))) {
      continue;
    }
    if (index === history.length - 1) {
      return true;
    }
    if (history.slice(index + 1).some((msg) => msg.role === 'assistant')) {
      return true;
    }
  }
  return false;
}

/** 历史加载成功后恢复待续回合；已发送/已回复的陈旧 pending 直接清理。 */
function restoreMemoryPending(history: PromptMemoryMessage[]): void {
  try {
    const pending = readMemoryPending();
    if (!pending) {
      return;
    }
    if (isMemoryPendingStale(history, pending)) {
      removeMemoryPending();
      return;
    }
    pausedMemoryTurn.value = pending;
    pendingMemoryNote.value = '';
    if (pending.message && !chatInput.value.trim()) {
      chatInput.value = pending.message;
    }
    attachmentEpoch += 1;
    chatAttachments.value = cloneMemoryAttachmentItems(pending.attachments);
    attachError.value = '';
    attachReading.value = false;
  } catch {
    // 待续草稿异常不影响正常会话加载。
  }
}

/**
 * 暂停当前在途回复：中止服务端单次调用；请求以中止错误收口后进入暂停态。
 * `cancel` 返回 false（尚未登记/已收口）时短暂重试，避免极快点击停止落空。
 */
function stopMemoryChat(): void {
  const operationId = activeChatOperationId;
  if (!chatSending.value || !operationId || chatStopping.value) {
    return;
  }
  chatStopping.value = true;
  const startedAt = Date.now();
  const attempt = (): void => {
    if (activeChatOperationId !== operationId || !chatSending.value) {
      if (activeChatOperationId === operationId) {
        chatStopping.value = false;
      }
      return;
    }
    try {
      void window.neuromark.operations
        .cancel(operationId)
        .catch(() => false)
        .then((cancelled) => {
          if (activeChatOperationId !== operationId || !chatSending.value) {
            return;
          }
          if (cancelled) {
            return;
          }
          if (Date.now() - startedAt < 2500) {
            window.setTimeout(attempt, 120);
          } else {
            chatStopping.value = false;
          }
        });
    } catch {
      chatStopping.value = false;
    }
  };
  attempt();
}

/** 继续生成：用暂停时保留的同一消息/附件重新发送（生成新的 operationId）。 */
function resumeMemoryChat(): void {
  const pending = pausedMemoryTurn.value;
  if (!pending || chatBusy.value) {
    return;
  }
  void sendChat(undefined, pending);
}

/** 放弃待续回合：清理本地 pending 并退出暂停态；输入区保持可编辑（不自动发送）。 */
function discardMemoryTurn(): void {
  if (chatBusy.value) {
    return;
  }
  pausedMemoryTurn.value = null;
  pendingMemoryNote.value = '';
  removeMemoryPending();
  clearFeedback();
  void nextTick(() => {
    chatInputRef.value?.focus();
  });
}

function timeValue(value: string | null | undefined): number {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function formatShortTime(value: string | null | undefined): string {
  if (!value) {
    return '';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  return `${mm}/${dd} ${hh}:${mi}`;
}

function normalizeState(raw: PromptMemoryState | null | undefined): PromptMemoryState {
  const documents = Array.isArray(raw?.documents)
    ? raw!.documents.filter(
        (doc): doc is PromptMemoryDocument =>
          Boolean(doc && typeof doc.id === 'string'),
      )
    : [];
  const messages = Array.isArray(raw?.messages)
    ? raw!.messages.filter(
        (msg): msg is PromptMemoryMessage =>
          Boolean(
            msg &&
              typeof msg.id === 'string' &&
              (msg.role === 'user' || msg.role === 'assistant'),
          ),
      )
    : [];
  return {
    documents,
    messages,
    prefixPreview: typeof raw?.prefixPreview === 'string' ? raw.prefixPreview : '',
  };
}

/** 写入 state，并清理已不存在文档的草稿缓存。 */
function setState(raw: PromptMemoryState | null | undefined): PromptMemoryState {
  const next = normalizeState(raw);
  state.value = next;
  const existing = new Set(next.documents.map((doc) => doc.id));
  for (const key of Array.from(draftCache.keys())) {
    if (key !== NEW_DRAFT_KEY && !existing.has(key)) {
      draftCache.delete(key);
    }
  }
  return next;
}

function clearFeedback(): void {
  error.value = '';
  notice.value = '';
}

function setDraft(doc: MemoryDraft | null): void {
  if (doc) {
    draft.value = { ...doc };
    hasDraft.value = true;
  } else {
    draft.value = blankDraft();
    hasDraft.value = false;
  }
}

function stashDraft(): void {
  if (hasDraft.value && draftIsDirty.value) {
    draftCache.set(draft.value.id ?? NEW_DRAFT_KEY, { ...draft.value });
  }
}

function focusTitle(): void {
  void nextTick(() => {
    titleInputRef.value?.focus();
    titleInputRef.value?.select?.();
  });
}

function scrollChatToBottom(): void {
  const el = chatScrollerRef.value;
  if (el) {
    el.scrollTop = el.scrollHeight;
  }
}

/**
 * 用 applied 摘要定位本轮被助手改动的文档：
 * - `新建《标题》`：同名时取列表末尾（后端 documents 按 createdAt 升序追加）；
 * - `更新《标题》` / `删除《标题》`：同名时取 updatedAt 最新者；已删除的匹配不到。
 * 多个操作按 applied 顺序，取第一个仍存在的目标；无则返回 null。
 */
function pickTargetFromApplied(
  applied: string[],
  next: PromptMemoryState,
): PromptMemoryDocument | null {
  for (const item of applied) {
    const match = item.match(/《([^》]+)》/);
    if (!match || !match[1].trim()) {
      continue;
    }
    const title = match[1].trim();
    const candidates = next.documents.filter((doc) => doc.title === title);
    if (!candidates.length) {
      continue;
    }
    if (/^新建/.test(item.trim())) {
      return candidates[candidates.length - 1];
    }
    return [...candidates].sort(
      (a, b) => timeValue(b.updatedAt) - timeValue(a.updatedAt),
    )[0];
  }
  return null;
}

/** 保存后从返回 state 中识别刚保存的文档（编辑按 id；新建按标题 + 最新时间）。 */
function resolveSavedDoc(
  next: PromptMemoryState,
  id: string | null | undefined,
  title: string,
): PromptMemoryDocument | null {
  if (id) {
    const byId = next.documents.find((doc) => doc.id === id);
    if (byId) {
      return byId;
    }
  }
  const sameTitle = next.documents.filter((doc) => doc.title === title);
  if (sameTitle.length) {
    return [...sameTitle].sort(
      (a, b) =>
        timeValue(b.updatedAt || b.createdAt) -
        timeValue(a.updatedAt || a.createdAt),
    )[0];
  }
  if (!id && next.documents.length) {
    return [...next.documents].sort(
      (a, b) => timeValue(b.createdAt) - timeValue(a.createdAt),
    )[0];
  }
  return null;
}

function appliedFor(message: PromptMemoryMessage): string[] {
  return appliedByMessageId.get(message.id) ?? [];
}

function displayContent(message: PromptMemoryMessage): string {
  return replyOverrideById.get(message.id) ?? message.content;
}

/* ------------------------------------------------------------------ load */
function applyInitialState(next: PromptMemoryState): void {
  draftCache.clear();
  appliedByMessageId.clear();
  replyOverrideById.clear();
  confirmingDelete.value = false;
  editorMode.value = 'edit';
  const first = next.documents[0] ?? null;
  selectedId.value = first?.id ?? null;
  setDraft(first ? cloneDraft(first) : null);
}

async function loadInitial(): Promise<void> {
  loading.value = true;
  loadFailed.value = false;
  error.value = '';
  notice.value = '';
  try {
    const next = setState(await window.neuromark.app.getPromptMemory());
    applyInitialState(next);
    // 第十轮：历史加载成功后恢复待续回合（已发送/已回复的陈旧 pending 会被清理）。
    restoreMemoryPending(next.messages);
  } catch (errorValue) {
    loadFailed.value = true;
    error.value = `读取提示词记忆失败：${describeError(errorValue, '请稍后重试。')}`;
    selectedId.value = null;
    setDraft(null);
    draftCache.clear();
    appliedByMessageId.clear();
    replyOverrideById.clear();
  } finally {
    loading.value = false;
    await nextTick();
    scrollChatToBottom();
  }
}

async function retryLoad(): Promise<void> {
  if (loading.value) {
    return;
  }
  await loadInitial();
}

/* ------------------------------------------------------------------ docs */
function selectDocument(id: string): void {
  clearFeedback();
  confirmingDelete.value = false;
  if (selectedId.value === id) {
    editorMode.value = 'edit';
    if (!draftIsDirty.value) {
      const doc = state.value.documents.find((item) => item.id === id);
      if (doc) {
        setDraft(cloneDraft(doc));
      }
    }
    return;
  }
  const doc = state.value.documents.find((item) => item.id === id);
  if (!doc) {
    return;
  }
  stashDraft();
  selectedId.value = id;
  const cached = draftCache.get(id);
  if (cached) {
    setDraft(cached);
    draftCache.delete(id);
  } else {
    setDraft(cloneDraft(doc));
  }
  editorMode.value = 'edit';
}

function newDocument(): void {
  clearFeedback();
  confirmingDelete.value = false;
  editorMode.value = 'edit';
  // 当前就是未保存的新草稿：保持它，避免输入丢失。
  if (hasDraft.value && draft.value.id === null && draftIsDirty.value) {
    focusTitle();
    return;
  }
  stashDraft();
  const cachedNew = draftCache.get(NEW_DRAFT_KEY);
  selectedId.value = null;
  if (cachedNew) {
    setDraft(cachedNew);
    draftCache.delete(NEW_DRAFT_KEY);
  } else {
    setDraft(blankDraft());
  }
  focusTitle();
}

function setEditorMode(mode: EditorMode): void {
  editorMode.value = mode;
}

function onDraftInput(): void {
  clearFeedback();
  confirmingDelete.value = false;
}

async function onEnabledChange(event: Event): Promise<void> {
  if (!hasDraft.value) {
    return;
  }
  const checked = (event.target as HTMLInputElement).checked;
  draft.value.enabled = checked;
  clearFeedback();
  confirmingDelete.value = false;
  if (draft.value.id != null) {
    // 已有文档：切换启用即保存（含当前草稿的其它字段），让前缀立即生效。
    // 新建未保存草稿（id 为 null）只改草稿，等“保存文档”。
    await persistDraft();
  }
}

function cancelDelete(): void {
  confirmingDelete.value = false;
}

/**
 * 保存当前草稿（新建或更新）；成功后以返回 state 为准，刷新选中项/前缀。
 * 用于「保存文档」按钮与已有文档的启用开关自动保存。
 */
async function persistDraft(): Promise<boolean> {
  if (!hasDraft.value || savingDoc.value || deleting.value || importing.value) {
    return false;
  }
  const current = draft.value;
  const title = current.title.trim();
  if (!title) {
    error.value = '请填写记忆文档标题（1–80 字）。';
    focusTitle();
    return false;
  }
  if (title.length > MAX_TITLE) {
    error.value = `记忆文档标题最多 ${MAX_TITLE} 字。`;
    focusTitle();
    return false;
  }
  if (current.content.length > MAX_CONTENT) {
    error.value = `记忆文档内容最多 ${MAX_CONTENT} 字。`;
    return false;
  }
  if (current.id == null && state.value.documents.length >= MAX_DOCUMENTS) {
    error.value = `最多保存 ${MAX_DOCUMENTS} 篇长期记忆文档，请先删除不用的文档。`;
    return false;
  }
  const editingId = current.id;
  savingDoc.value = true;
  try {
    const payload = {
      ...(editingId ? { id: editingId } : {}),
      title,
      content: current.content,
      enabled: current.enabled,
    };
    const next = setState(
      await window.neuromark.app.savePromptMemoryDocument(payload),
    );
    const saved = resolveSavedDoc(next, editingId, title);
    draftCache.delete(NEW_DRAFT_KEY);
    if (saved) {
      selectedId.value = saved.id;
      setDraft(cloneDraft(saved));
      draftCache.delete(saved.id);
    } else {
      selectedId.value = editingId;
      setDraft({
        id: editingId,
        title,
        content: current.content,
        enabled: current.enabled,
      });
    }
    confirmingDelete.value = false;
    notice.value = `已保存《${saved?.title ?? title}》。`;
    return true;
  } catch (errorValue) {
    error.value = `保存失败：${describeError(errorValue, '请稍后重试。')}`;
    return false;
  } finally {
    savingDoc.value = false;
  }
}

async function saveDocument(): Promise<void> {
  if (!hasDraft.value || savingDoc.value || deleting.value || importing.value) {
    return;
  }
  clearFeedback();
  confirmingDelete.value = false;
  await persistDraft();
}

async function deleteDocument(): Promise<void> {
  if (
    !hasDraft.value ||
    draft.value.id == null ||
    deleting.value ||
    savingDoc.value ||
    importing.value
  ) {
    return;
  }
  clearFeedback();
  if (!confirmingDelete.value) {
    confirmingDelete.value = true;
    return;
  }
  const targetId = draft.value.id;
  const targetTitle = draft.value.title.trim() || '未命名文档';
  const oldIndex = state.value.documents.findIndex(
    (doc) => doc.id === targetId,
  );
  deleting.value = true;
  try {
    const next = setState(
      await window.neuromark.app.deletePromptMemoryDocument(targetId),
    );
    draftCache.delete(targetId);
    const rest = next.documents;
    const nextIndex = oldIndex >= 0 ? Math.min(oldIndex, rest.length - 1) : 0;
    const nextDoc = rest[nextIndex] ?? null;
    selectedId.value = nextDoc?.id ?? null;
    if (nextDoc) {
      const cached = draftCache.get(nextDoc.id);
      setDraft(cached ?? cloneDraft(nextDoc));
      draftCache.delete(nextDoc.id);
    } else {
      setDraft(null);
    }
    confirmingDelete.value = false;
    editorMode.value = 'edit';
    notice.value = `已删除《${targetTitle}》。`;
  } catch (errorValue) {
    error.value = `删除失败：${describeError(errorValue, '请稍后重试。')}`;
  } finally {
    deleting.value = false;
  }
}

function triggerImport(): void {
  if (importing.value) {
    return;
  }
  importInputRef.value?.click();
}

async function onImportChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0] ?? null;
  // 允许重复选择同一个文件。
  input.value = '';
  if (!file || importing.value) {
    return;
  }
  clearFeedback();
  confirmingDelete.value = false;
  if (file.size > 2 * 1024 * 1024) {
    error.value = '导入失败：文件过大（最多 2 MB）。';
    return;
  }
  let text = '';
  try {
    text = await file.text();
  } catch {
    error.value = '导入失败：读取文件失败，请重试。';
    return;
  }
  if (!text.trim()) {
    error.value = '导入失败：文件内容为空。';
    return;
  }
  if (text.length > MAX_CONTENT) {
    error.value = `导入失败：记忆文档内容最多 ${MAX_CONTENT} 字。`;
    return;
  }
  if (state.value.documents.length >= MAX_DOCUMENTS) {
    error.value = `导入失败：最多保存 ${MAX_DOCUMENTS} 篇长期记忆文档，请先删除不用的文档。`;
    return;
  }
  const rawTitle = file.name.replace(/\.(md|markdown|txt)$/i, '').trim();
  const title = (rawTitle || '导入的记忆').slice(0, MAX_TITLE);
  stashDraft();
  importing.value = true;
  try {
    const next = setState(
      await window.neuromark.app.savePromptMemoryDocument({
        title,
        content: text,
        enabled: NEW_DOC_ENABLED,
      }),
    );
    const saved = resolveSavedDoc(next, null, title);
    if (saved) {
      selectedId.value = saved.id;
      setDraft(cloneDraft(saved));
      draftCache.delete(saved.id);
    } else {
      selectedId.value = null;
      setDraft({ id: null, title, content: text, enabled: NEW_DOC_ENABLED });
    }
    draftCache.delete(NEW_DRAFT_KEY);
    confirmingDelete.value = false;
    editorMode.value = 'edit';
    notice.value = `已导入《${saved?.title ?? title}》。`;
  } catch (errorValue) {
    // 保存失败：落到编辑器作为新草稿，便于手动保存/重试。
    selectedId.value = null;
    setDraft({ id: null, title, content: text, enabled: NEW_DOC_ENABLED });
    editorMode.value = 'edit';
    error.value = `导入失败：${describeError(
      errorValue,
      '已载入编辑器，可点“保存文档”重试。',
    )}`;
  } finally {
    importing.value = false;
  }
}

/* ------------------------------------------------------------------ prefix */
function togglePrefix(): void {
  prefixOpen.value = !prefixOpen.value;
}

/* ------------------------------------------------------------------ chat */
function onChatKeydown(event: KeyboardEvent): void {
  if (
    event.key !== 'Enter' ||
    event.shiftKey ||
    event.isComposing ||
    chatComposing.value
  ) {
    return;
  }
  event.preventDefault();
  if (canSend.value) {
    void sendChat();
  }
}

function onChatCompositionStart(): void {
  chatComposing.value = true;
}

function onChatCompositionEnd(): void {
  chatComposing.value = false;
}

/** 用最新 state 刷新文档 / 选中项 / 草稿（chat 自动应用后调用）。 */
function syncAfterChat(next: PromptMemoryState, applied: string[]): void {
  const previousId = selectedId.value;
  const hadDirtyDraft = hasDraft.value && draftIsDirty.value;
  if (hadDirtyDraft) {
    stashDraft();
  }
  setState(next);

  const appliedTarget = pickTargetFromApplied(applied, next);
  let target: PromptMemoryDocument | null = appliedTarget;
  if (!target && previousId) {
    target = next.documents.find((doc) => doc.id === previousId) ?? null;
  }
  if (!target) {
    // 没有 applied 目标、也没有原选中项时，选最新一篇（createdAt 升序末尾）。
    target = next.documents[next.documents.length - 1] ?? null;
  }
  confirmingDelete.value = false;
  if (!target) {
    selectedId.value = null;
    setDraft(null);
    editorMode.value = 'edit';
    return;
  }
  selectedId.value = target.id;
  const targetWasApplied =
    appliedTarget != null && target.id === appliedTarget.id;
  const cached = targetWasApplied ? undefined : draftCache.get(target.id);
  if (cached) {
    setDraft(cached);
    draftCache.delete(target.id);
  } else {
    setDraft(cloneDraft(target));
    draftCache.delete(target.id);
  }
  if (target.id !== previousId) {
    editorMode.value = 'edit';
  }
}

/* ------------------------------------------------------------------ 附件 */
function attachmentKindLabel(item: AssistantAttachmentItem): string {
  return ATTACHMENT_KIND_LABELS[item.kind] ?? '附件';
}

function triggerMemoryAttach(): void {
  if (chatSending.value || loading.value || attachReading.value) {
    return;
  }
  attachInputRef.value?.click();
}

async function onMemoryAttachChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  // 允许重复选择同一个文件。
  input.value = '';
  if (!files.length) {
    return;
  }
  attachError.value = '';
  const epoch = attachmentEpoch;
  attachReading.value = true;
  try {
    const { items, errors } = await readAssistantAttachmentFiles(
      files,
      chatAttachments.value.length,
    );
    if (epoch !== attachmentEpoch) {
      return;
    }
    if (items.length) {
      chatAttachments.value = [...chatAttachments.value, ...items];
    }
    attachError.value = errors.join(' ');
  } catch {
    if (epoch === attachmentEpoch) {
      attachError.value = '读取附件失败，请重试。';
    }
  } finally {
    if (epoch === attachmentEpoch) {
      attachReading.value = false;
    }
  }
}

function removeMemoryAttachment(key: string): void {
  chatAttachments.value = chatAttachments.value.filter(
    (item) => item.key !== key,
  );
  attachError.value = '';
}

async function sendChat(
  preset?: string,
  resumeTurn?: MemoryPendingTurn,
): Promise<void> {
  if (chatSending.value || loading.value || attachReading.value) {
    return;
  }
  const fromInput = !resumeTurn && typeof preset !== 'string';
  const message = String(
    resumeTurn
      ? resumeTurn.message
      : fromInput
        ? chatInput.value
        : (preset ?? ''),
  ).trim();
  const pendingAttachments = cloneMemoryAttachmentItems(
    resumeTurn ? resumeTurn.attachments : chatAttachments.value,
  );
  if (!message && !pendingAttachments.length) {
    return;
  }
  const outgoingAttachments = pendingAttachments.map(toAssistantAttachment);
  const localMessageContent =
    message || `[附件：${pendingAttachments.map((item) => item.name).join('、')}]`;
  clearFeedback();
  attachError.value = '';
  // 第十轮：每次发送（含继续）都生成新的 operationId；先写待续草稿，成功/放弃/清空时删除。
  const operationId = newMemoryOperationId();
  const savedAt = new Date().toISOString();
  activeChatOperationId = operationId;
  chatStopping.value = false;
  pausedMemoryTurn.value = null;
  const turnSnapshot: MemoryPendingTurn = {
    message,
    attachments: pendingAttachments,
    savedAt,
  };
  const persisted = persistMemoryPending(turnSnapshot);
  pendingMemoryNote.value =
    persisted === 'text-only'
      ? MEMORY_PENDING_ATTACHMENT_NOTE
      : persisted === 'failed'
        ? MEMORY_PENDING_STORAGE_FAILED_NOTE
        : '';
  // 先清空待发送附件（与消息对应）；失败/暂停时在 catch 里恢复，便于直接重试。
  // 继续生成时只移走本次重发的附件（按 key 去重），保留暂停期间新添加的其它附件。
  if (pendingAttachments.length) {
    const sentKeys = new Set(pendingAttachments.map((item) => item.key));
    chatAttachments.value = chatAttachments.value.filter(
      (item) => !sentKeys.has(item.key),
    );
  }
  chatSending.value = true;
  try {
    const result = await window.neuromark.app.sendPromptMemoryChat({
      message,
      ...(outgoingAttachments.length
        ? { attachments: outgoingAttachments }
        : {}),
      operationId,
    });
    // 成功落库：清理待续草稿与暂停态。
    removeMemoryPending();
    pausedMemoryTurn.value = null;
    pendingMemoryNote.value = '';
    let next = normalizeState(result?.state);
    const applied = Array.isArray(result?.applied)
      ? result.applied.filter(
          (item): item is string =>
            typeof item === 'string' && item.trim().length > 0,
        )
      : [];
    const replyText =
      typeof result?.reply === 'string' ? result.reply.trim() : '';
    const previousIds = new Set(state.value.messages.map((msg) => msg.id));
    let assistant =
      [...next.messages]
        .reverse()
        .find(
          (msg) => msg.role === 'assistant' && !previousIds.has(msg.id),
        ) ?? null;

    // 兜底：若后端未把本轮消息放进 state.messages，则本地补上本轮 user/assistant，
    // 保证 reply 与 applied 摘要可见（下次加载以服务端历史为准）。
    if (!assistant && replyText) {
      const now = new Date().toISOString();
      const hasNewUser = next.messages.some(
        (msg) => msg.role === 'user' && !previousIds.has(msg.id),
      );
      const extra: PromptMemoryMessage[] = [];
      if (!hasNewUser) {
        extra.push({
          id: `local-user-${Date.now()}`,
          role: 'user',
          content: localMessageContent,
          createdAt: now,
        });
      }
      assistant = {
        id: `local-assistant-${Date.now() + 1}`,
        role: 'assistant',
        content: replyText,
        createdAt: now,
      };
      extra.push(assistant);
      next = { ...next, messages: [...next.messages, ...extra] };
    }

    if (assistant) {
      if (applied.length) {
        appliedByMessageId.set(assistant.id, applied);
      } else {
        appliedByMessageId.delete(assistant.id);
      }
      if (replyText && replyText !== assistant.content) {
        replyOverrideById.set(assistant.id, replyText);
      } else {
        replyOverrideById.delete(assistant.id);
      }
    }

    syncAfterChat(next, applied);
    if (fromInput || (resumeTurn && chatInput.value.trim() === message)) {
      chatInput.value = '';
    }
    // 本轮回合已成功：移走本次发送的附件（暂停期间新加但未发送的保留）。
    if (pendingAttachments.length) {
      const sentKeys = new Set(pendingAttachments.map((item) => item.key));
      chatAttachments.value = chatAttachments.value.filter(
        (item) => !sentKeys.has(item.key),
      );
    }
    attachError.value = '';
    await nextTick();
    scrollChatToBottom();
  } catch (errorValue) {
    if (isMemoryAbortError(errorValue)) {
      // 暂停：不显示红色错误；保留输入/附件与待续回合（服务端中止时不落库）。
      if (!chatInput.value.trim() && message) {
        chatInput.value = message;
      }
      if (pendingAttachments.length) {
        chatAttachments.value = [...pendingAttachments, ...chatAttachments.value];
      }
      pausedMemoryTurn.value = turnSnapshot;
      const repersisted = persistMemoryPending(turnSnapshot);
      pendingMemoryNote.value =
        repersisted === 'text-only'
          ? MEMORY_PENDING_ATTACHMENT_NOTE
          : repersisted === 'failed'
            ? MEMORY_PENDING_STORAGE_FAILED_NOTE
            : '';
      error.value = '';
    } else {
      error.value = `发送失败：${describeError(errorValue, '请稍后重试。')}`;
      // 保留输入与待发送附件，便于直接重试。
      if (pendingAttachments.length) {
        chatAttachments.value = [...pendingAttachments, ...chatAttachments.value];
      }
      // 普通失败：清理待续草稿避免重启后误显示暂停；红色错误保持原行为。
      removeMemoryPending();
      pausedMemoryTurn.value = null;
      pendingMemoryNote.value = '';
      // 静默同步后端状态（若后端已记录消息/部分应用）；保留输入便于重试。
      try {
        const wasDirty = draftIsDirty.value;
        const previousSelected = selectedId.value;
        const synced = setState(await window.neuromark.app.getPromptMemory());
        if (!hasDraft.value || draft.value.id === null) {
          // 正在编辑未保存的新草稿：保留。
        } else if (
          previousSelected &&
          synced.documents.some((doc) => doc.id === previousSelected)
        ) {
          if (!wasDirty) {
            const fresh = synced.documents.find(
              (doc) => doc.id === previousSelected,
            );
            if (fresh) {
              setDraft(cloneDraft(fresh));
            }
          }
        } else {
          const first = synced.documents[0] ?? null;
          selectedId.value = first?.id ?? null;
          setDraft(first ? cloneDraft(first) : null);
          confirmingDelete.value = false;
        }
      } catch {
        // 忽略二次同步失败，保留原始错误提示。
      }
    }
  } finally {
    chatSending.value = false;
    activeChatOperationId = '';
    chatStopping.value = false;
    await nextTick();
    if (fromInput || resumeTurn) {
      chatInputRef.value?.focus();
    }
  }
}

async function clearChat(): Promise<void> {
  if (clearingChat.value || chatSending.value || loading.value || attachReading.value) {
    return;
  }
  clearFeedback();
  clearingChat.value = true;
  try {
    setState(await window.neuromark.app.clearPromptMemoryMessages());
    appliedByMessageId.clear();
    replyOverrideById.clear();
    attachmentEpoch += 1;
    chatAttachments.value = [];
    attachError.value = '';
    attachReading.value = false;
    // 第十轮：清空对话同步清掉待续草稿与暂停态。
    pausedMemoryTurn.value = null;
    pendingMemoryNote.value = '';
    removeMemoryPending();
    notice.value = '对话已清空。';
    await nextTick();
    scrollChatToBottom();
  } catch (errorValue) {
    error.value = `清空失败：${describeError(errorValue, '请稍后重试。')}`;
  } finally {
    clearingChat.value = false;
  }
}

watch(
  () => state.value.messages.length,
  async () => {
    await nextTick();
    scrollChatToBottom();
  },
);

onMounted(() => {
  void loadInitial();
});
</script>

<template>
  <div class="memory-panel">
    <header class="glass-panel memory-head">
      <div class="memory-head-copy">
        <h3 class="memory-heading">提示词管理</h3>
        <p class="memory-head-desc">
          把阅卷习惯写成 Markdown 长期记忆；启用后作为可复用前缀加入每次模型阅卷。
        </p>
      </div>
      <div class="memory-head-actions">
        <span
          class="memory-enabled-count"
          :class="{ 'is-empty': enabledCount === 0 }"
        >
          {{ enabledSummary }}
        </span>
        <button
          type="button"
          class="memory-prefix-toggle"
          :aria-expanded="prefixOpen"
          aria-controls="memory-prefix-preview"
          @click="togglePrefix"
        >
          <span
            class="memory-prefix-chevron"
            :class="{ 'is-open': prefixOpen }"
            aria-hidden="true"
          />
          查看前缀
        </button>
      </div>
    </header>

    <section
      v-if="prefixOpen"
      id="memory-prefix-preview"
      class="glass-panel memory-prefix-preview"
      aria-label="长期记忆前缀预览"
    >
      <div class="memory-prefix-head">
        <h3 class="memory-prefix-title">阅卷前缀预览</h3>
        <span class="memory-prefix-sub">只读 · 已保存的启用文档</span>
      </div>
      <pre v-if="state.prefixPreview" class="memory-prefix-text">{{ state.prefixPreview }}</pre>
      <p v-else class="memory-prefix-empty">启用任意文档后生成前缀</p>
    </section>

    <div v-if="error" class="memory-feedback memory-error" role="alert">
      <span class="memory-feedback-mark" aria-hidden="true">!</span>
      <span class="memory-feedback-copy">{{ error }}</span>
      <n-button
        v-if="loadFailed"
        class="memory-retry"
        size="tiny"
        secondary
        :loading="loading"
        @click="retryLoad"
      >
        重试
      </n-button>
    </div>
    <div
      v-else-if="notice"
      class="memory-feedback memory-notice"
      role="status"
      aria-live="polite"
    >
      <span class="memory-feedback-mark" aria-hidden="true">✓</span>
      <span class="memory-feedback-copy">{{ notice }}</span>
    </div>

    <div
      v-if="loading"
      class="glass-panel memory-loading"
      role="status"
      aria-live="polite"
    >
      <n-spin size="small" />
      <span>正在读取提示词记忆…</span>
    </div>

    <div
      v-else
      class="memory-layout"
      :style="{
        '--memory-docs-w': `${memoryDocsWidth}px`,
        '--memory-chat-w': `${memoryChatWidth}px`,
      }"
    >
      <ResizeHandle
        v-model="memoryDocsWidth"
        class="memory-docs-handle"
        :min="MEMORY_DOCS_WIDTH_MIN"
        :max="MEMORY_DOCS_WIDTH_MAX"
        :default-value="MEMORY_DOCS_WIDTH_DEFAULT"
        :storage-key="MEMORY_DOCS_WIDTH_STORAGE_KEY"
        panel-side="left"
        handle-key="memory-docs"
        label="调整记忆文档列宽度"
      />
      <ResizeHandle
        v-model="memoryChatWidth"
        class="memory-chat-handle"
        :min="MEMORY_CHAT_WIDTH_MIN"
        :max="MEMORY_CHAT_WIDTH_MAX"
        :default-value="MEMORY_CHAT_WIDTH_DEFAULT"
        :storage-key="MEMORY_CHAT_WIDTH_STORAGE_KEY"
        panel-side="right"
        handle-key="memory-chat"
        label="调整阅卷助手列宽度"
      />
      <!-- 文档列表 -->
      <aside
        class="glass-panel memory-card memory-docs"
        aria-labelledby="memory-docs-title"
      >
        <div class="memory-card-head">
          <h3 id="memory-docs-title" class="memory-card-title">记忆文档</h3>
          <span class="memory-docs-count">{{ documents.length }}</span>
        </div>
        <div class="memory-docs-actions">
          <n-button
            class="memory-new"
            size="small"
            secondary
            block
            @click="newDocument"
          >
            + 新建文档
          </n-button>
          <n-button
            class="memory-import-trigger"
            size="small"
            quaternary
            block
            :loading="importing"
            :disabled="importing"
            @click="triggerImport"
          >
            导入 .md
          </n-button>
          <input
            ref="importInputRef"
            class="memory-import"
            type="file"
            accept=".md,.markdown,.txt,text/markdown,text/plain"
            aria-label="导入 Markdown 记忆文档"
            @change="onImportChange"
          />
        </div>

        <ul v-if="documents.length" class="memory-doc-list">
          <li
            v-for="doc in documents"
            :key="doc.id"
            class="memory-doc-entry"
          >
            <button
              type="button"
              class="memory-doc-item"
              :class="{ 'is-selected': selectedId === doc.id }"
              :data-doc-id="doc.id"
              :aria-current="selectedId === doc.id ? 'true' : undefined"
              @click="selectDocument(doc.id)"
            >
              <span class="memory-doc-title">{{ doc.title }}</span>
              <span class="memory-doc-meta">
                <span class="memory-doc-badge" :class="{ 'is-on': doc.enabled }">
                  <span class="memory-doc-dot" aria-hidden="true" />
                  {{ doc.enabled ? '已启用' : '未启用' }}
                </span>
                <span
                  v-if="formatShortTime(doc.updatedAt)"
                  class="memory-doc-time"
                >
                  {{ formatShortTime(doc.updatedAt) }}
                </span>
              </span>
            </button>
          </li>
        </ul>
        <div v-else class="memory-docs-empty">
          <p class="memory-docs-empty-title">
            {{ loadFailed ? '读取失败' : '还没有文档' }}
          </p>
          <p class="memory-docs-empty-hint">
            {{ loadFailed ? '点上方“重试”再试一次。' : '新建，或让右侧阅卷助手帮你记住。' }}
          </p>
        </div>
      </aside>

      <!-- 编辑区 -->
      <section
        class="glass-panel memory-card memory-editor"
        aria-labelledby="memory-editor-title"
      >
        <template v-if="hasDraft">
          <div class="memory-editor-head">
            <div class="memory-editor-title-row">
              <h3 id="memory-editor-title" class="memory-card-title">
                {{ draft.id ? '编辑记忆' : '新建记忆' }}
              </h3>
              <span
                class="memory-editor-state"
                :class="{
                  'is-dirty': draftIsDirty,
                  'is-busy': savingDoc || deleting || importing,
                }"
                role="status"
                aria-live="polite"
              >
                {{ editorStateLabel }}
              </span>
            </div>
            <div
              class="memory-mode-switch"
              role="group"
              aria-label="编辑或预览"
            >
              <button
                type="button"
                class="memory-mode-btn memory-mode-edit"
                :class="{ 'is-active': editorMode === 'edit' }"
                :aria-pressed="editorMode === 'edit'"
                @click="setEditorMode('edit')"
              >
                编辑
              </button>
              <button
                type="button"
                class="memory-mode-btn memory-mode-preview memory-preview-toggle"
                :class="{ 'is-active': editorMode === 'preview' }"
                :aria-pressed="editorMode === 'preview'"
                @click="setEditorMode('preview')"
              >
                预览
              </button>
            </div>
          </div>

          <div class="memory-field">
            <label class="memory-label" for="memory-title-input">标题</label>
            <input
              id="memory-title-input"
              ref="titleInputRef"
              v-model="draft.title"
              class="memory-title-input"
              type="text"
              :maxlength="MAX_TITLE"
              aria-label="记忆文档标题"
              placeholder="例如：主观题扣分习惯"
              autocomplete="off"
              spellcheck="false"
              @input="onDraftInput"
            />
          </div>

          <div class="memory-content-field">
            <div class="memory-content-head">
              <label class="memory-label" for="memory-content-input">
                Markdown 正文
              </label>
              <span
                class="memory-content-count"
                :class="{ 'is-over': draft.content.length > MAX_CONTENT }"
              >
                {{ draft.content.length }} / {{ MAX_CONTENT }}
              </span>
            </div>
            <textarea
              v-if="editorMode === 'edit'"
              id="memory-content-input"
              v-model="draft.content"
              class="memory-content-input"
              aria-label="记忆文档内容"
              :placeholder="contentPlaceholder"
              spellcheck="false"
              @input="onDraftInput"
            />
            <div v-else class="memory-preview" aria-label="Markdown 预览">
              <MarkdownRenderer
                v-if="draft.content.trim()"
                :source="draft.content"
              />
              <p v-else class="memory-preview-empty">还没有内容</p>
            </div>
          </div>

          <div class="memory-editor-foot">
            <label class="memory-enabled-row">
              <input
                type="checkbox"
                class="memory-enabled"
                role="switch"
                :checked="draft.enabled"
                :aria-checked="draft.enabled ? 'true' : 'false'"
                aria-label="启用该记忆文档"
                :disabled="savingDoc || deleting || importing"
                @change="onEnabledChange"
              />
              <span class="memory-enabled-track" aria-hidden="true">
                <span class="memory-enabled-knob" />
              </span>
              <span class="memory-enabled-text">
                {{ draft.enabled ? '启用中 · 拼入阅卷前缀' : '未启用 · 不进入前缀' }}
              </span>
            </label>
            <div class="memory-editor-actions">
              <n-button
                v-if="draft.id"
                class="memory-delete"
                :class="{ 'memory-delete--confirm': confirmingDelete }"
                size="small"
                tertiary
                type="error"
                :loading="deleting"
                :disabled="savingDoc || deleting || importing"
                @click="deleteDocument"
              >
                {{ confirmingDelete ? '确认删除' : '删除文档' }}
              </n-button>
              <n-button
                v-if="confirmingDelete"
                class="memory-delete-cancel"
                size="small"
                secondary
                :disabled="deleting"
                @click="cancelDelete"
              >
                取消
              </n-button>
              <n-button
                class="memory-save"
                size="small"
                type="primary"
                :loading="savingDoc"
                :disabled="savingDoc || deleting || importing"
                @click="saveDocument"
              >
                保存文档
              </n-button>
            </div>
          </div>
          <p
            v-if="confirmingDelete"
            class="memory-delete-hint"
            role="status"
            aria-live="polite"
          >
            再点一次“确认删除”将删除《{{ draft.title.trim() || '未命名文档' }}》；其它文档不受影响。
          </p>
        </template>

        <div v-else class="memory-editor-empty">
          <div class="memory-empty-mark" aria-hidden="true">md</div>
          <h3 class="memory-empty-title">
            {{ loadFailed ? '暂时读不到提示词记忆' : '还没有记忆文档' }}
          </h3>
          <p class="memory-empty-desc">
            {{
              loadFailed
                ? '点上方“重试”后再试一次。'
                : '点左侧“+ 新建文档”写一篇，或在右侧告诉阅卷助手你的阅卷习惯。'
            }}
          </p>
        </div>
      </section>

      <!-- 阅卷助手（长期记忆） -->
      <aside
        class="glass-panel memory-card memory-chat"
        aria-labelledby="memory-chat-title"
      >
        <div class="memory-chat-head">
          <div class="memory-chat-head-copy">
            <h3 id="memory-chat-title" class="memory-card-title">
              阅卷助手
            </h3>
            <p class="memory-chat-copy">
              长期记忆管理 · 说出你的阅卷习惯，我会新建/更新/删除左侧 Markdown 文档并自动保存。
            </p>
          </div>
          <n-button
            class="memory-chat-clear"
            size="tiny"
            quaternary
            :loading="clearingChat"
            :disabled="chatBusy || clearingChat"
            @click="clearChat"
          >
            清空对话
          </n-button>
        </div>

        <div
          ref="chatScrollerRef"
          class="memory-chat-messages"
          role="log"
          aria-live="polite"
          aria-label="阅卷助手 · 长期记忆对话"
        >
          <template v-if="messages.length">
            <div
              v-for="msg in messages"
              :key="msg.id"
              class="memory-chat-message"
              :class="`memory-chat-message--${msg.role}`"
              :data-role="msg.role"
            >
              <div class="memory-chat-bubble">
                <span class="memory-chat-who">
                  {{ msg.role === 'user' ? '我' : '阅卷助手' }}
                </span>
                <p class="memory-chat-text">{{ displayContent(msg) }}</p>
                <p
                  v-if="msg.role === 'assistant' && appliedFor(msg).length"
                  class="memory-chat-applied"
                >
                  已自动应用：{{ appliedFor(msg).join('、') }}
                </p>
              </div>
            </div>
          </template>
          <div v-else class="memory-chat-empty">
            <div class="memory-chat-empty-mark" aria-hidden="true">✦</div>
            <div class="memory-chat-empty-title">说出你的阅卷习惯</div>
            <p class="memory-chat-empty-desc">我会直接改左侧 Markdown 并保存；也可以发图片或文档。</p>
            <div
              class="memory-chat-suggestions"
              role="group"
              aria-label="试试这样说"
            >
              <button
                v-for="suggestion in CHAT_SUGGESTIONS"
                :key="suggestion"
                type="button"
                class="memory-suggestion"
                :disabled="chatBusy"
                @click="sendChat(suggestion)"
              >
                {{ suggestion }}
              </button>
            </div>
          </div>
        </div>

        <div class="memory-chat-composer">
          <div
            v-if="pausedMemoryTurn"
            class="memory-chat-paused"
            role="status"
            aria-live="polite"
          >
            <div class="memory-chat-paused-main">
              <span class="memory-chat-paused-icon" aria-hidden="true">⏸</span>
              <div class="memory-chat-paused-copy">
                <span class="memory-chat-paused-text">
                  已暂停本次回复；输入与附件已保留
                </span>
                <span v-if="pendingMemoryNote" class="memory-chat-paused-note">
                  {{ pendingMemoryNote }}
                </span>
              </div>
            </div>
            <div class="memory-chat-paused-actions">
              <button
                type="button"
                class="memory-chat-resume-btn"
                :disabled="chatBusy"
                @click="resumeMemoryChat"
              >
                继续生成
              </button>
              <button
                type="button"
                class="memory-chat-discard-btn"
                :disabled="chatBusy"
                @click="discardMemoryTurn"
              >
                放弃
              </button>
            </div>
          </div>
          <div
            v-if="attachError"
            class="memory-attach-error"
            role="alert"
          >
            <span class="memory-feedback-mark" aria-hidden="true">!</span>
            <span class="memory-feedback-copy">{{ attachError }}</span>
          </div>
          <div
            v-if="chatAttachments.length"
            class="memory-attachments"
            aria-label="已添加的附件"
          >
            <span
              v-for="item in chatAttachments"
              :key="item.key"
              class="memory-attachment-chip"
              :data-kind="item.kind"
              :title="`${attachmentKindLabel(item)}：${item.name}`"
            >
              <span class="memory-attachment-kind" aria-hidden="true">
                {{
                  item.kind === 'image'
                    ? '图'
                    : item.kind === 'text'
                      ? '文'
                      : '档'
                }}
              </span>
              <span class="memory-attachment-name">{{ item.name }}</span>
              <button
                type="button"
                class="memory-attachment-remove"
                :disabled="chatBusy"
                :aria-label="`移除附件 ${item.name}`"
                title="移除附件"
                @click="removeMemoryAttachment(item.key)"
              >
                ×
              </button>
            </span>
          </div>
          <textarea
            ref="chatInputRef"
            v-model="chatInput"
            class="memory-chat-input"
            aria-label="给阅卷助手发消息"
            rows="2"
            placeholder="例如：记住，主观题只写关键词的最多给一半分"
            :maxlength="MAX_CHAT_CHARS"
            :disabled="chatBusy"
            @keydown="onChatKeydown"
            @compositionstart="onChatCompositionStart"
            @compositionend="onChatCompositionEnd"
          />
          <div class="memory-chat-composer-foot">
            <button
              type="button"
              class="memory-attach-button"
              :disabled="chatBusy"
              aria-label="添加图片或文档"
              title="添加图片或文档（图片 / PDF / Word / 文本）"
              @click="triggerMemoryAttach"
            >
              <svg
                viewBox="0 0 24 24"
                width="14"
                height="14"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path
                  d="M21 11.5l-8.6 8.6a5 5 0 0 1-7.1-7.1l8.6-8.6a3.4 3.4 0 0 1 4.8 4.8l-8.6 8.6a1.8 1.8 0 0 1-2.5-2.5l7.9-7.9"
                />
              </svg>
              <span>附件</span>
            </button>
            <input
              ref="attachInputRef"
              class="memory-attach-input"
              type="file"
              multiple
              :accept="ASSISTANT_ATTACHMENT_ACCEPT"
              aria-label="添加图片或文档"
              tabindex="-1"
              @change="onMemoryAttachChange"
            />
            <span class="memory-chat-hint">Enter 发送 · Shift+Enter 换行</span>
            <button
              v-if="chatSending"
              type="button"
              class="memory-chat-stop-btn"
              :disabled="chatStopping"
              aria-label="暂停本次回复"
              title="暂停本次回复（保留输入与附件，继续时重新发送）"
              @click="stopMemoryChat"
            >
              停止生成
            </button>
            <n-button
              class="memory-chat-send"
              size="small"
              type="primary"
              :loading="chatSending"
              :disabled="!canSend"
              @click="sendChat()"
            >
              发送
            </n-button>
          </div>
        </div>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.memory-panel {
  display: grid;
  gap: 12px;
  min-width: 0;
}

/* 顶部标题区 -------------------------------------------------------------- */
.memory-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 16px;
  min-width: 0;
  padding: 14px 18px;
}

.memory-head-copy {
  min-width: 0;
}

.memory-heading {
  margin: 0;
  color: #0f172a;
  font-size: 17px;
  font-weight: 800;
  letter-spacing: -0.01em;
  line-height: 1.35;
}

.memory-head-desc {
  margin: 4px 0 0;
  max-width: 680px;
  color: #64748b;
  font-size: 12.5px;
  line-height: 1.6;
}

.memory-head-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  flex: none;
}

.memory-enabled-count {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  color: var(--accent-ink, #0f5661);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  white-space: nowrap;
  background: var(--accent-soft, #e6f6f4);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.14);
  border-radius: 999px;
}

.memory-enabled-count.is-empty {
  color: #64748b;
  background: rgba(148, 163, 184, 0.14);
  border-color: rgba(148, 163, 184, 0.2);
}

.memory-prefix-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 30px;
  padding: 4px 11px;
  color: #0f172a;
  font: inherit;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.5;
  cursor: pointer;
  background: #ffffff;
  border: 1px solid rgba(148, 163, 184, 0.3);
  border-radius: 999px;
  transition:
    border-color 0.18s ease,
    background-color 0.18s ease;
}

.memory-prefix-toggle:hover {
  background: var(--accent-soft, #e6f6f4);
  border-color: var(--accent);
}

.memory-prefix-toggle:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.memory-prefix-chevron {
  width: 6px;
  height: 6px;
  margin-left: 1px;
  border-right: 1.6px solid currentColor;
  border-bottom: 1.6px solid currentColor;
  transform: rotate(-45deg);
  transition: transform 0.18s ease;
}

.memory-prefix-chevron.is-open {
  transform: rotate(45deg);
}

/* 前缀预览 ---------------------------------------------------------------- */
.memory-prefix-preview {
  min-width: 0;
  padding: 14px 18px;
}

.memory-prefix-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px 12px;
}

.memory-prefix-title {
  margin: 0;
  color: #0f172a;
  font-size: 13.5px;
  font-weight: 700;
  line-height: 1.4;
}

.memory-prefix-sub {
  color: #94a3b8;
  font-size: 12px;
  line-height: 1.5;
}

.memory-prefix-text {
  max-height: 280px;
  margin: 10px 0 0;
  padding: 10px 12px;
  overflow: auto;
  color: #334155;
  font-family: 'SF Mono', 'JetBrains Mono', 'Consolas', monospace;
  font-size: 12px;
  line-height: 1.7;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
  background: rgba(248, 250, 252, 0.86);
  border: 1px solid rgba(148, 163, 184, 0.2);
  border-radius: 12px;
}

.memory-prefix-empty {
  margin: 10px 0 0;
  padding: 14px 12px;
  color: #94a3b8;
  font-size: 12.5px;
  line-height: 1.6;
  text-align: center;
  background: rgba(248, 250, 252, 0.6);
  border: 1px dashed rgba(148, 163, 184, 0.34);
  border-radius: 12px;
}

/* 反馈条 ------------------------------------------------------------------ */
.memory-feedback {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 9px 13px;
  font-size: 12.5px;
  line-height: 1.6;
  border-radius: 13px;
}

.memory-feedback-mark {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 17px;
  height: 17px;
  color: #ffffff;
  font-size: 12px;
  font-weight: 700;
  line-height: 1;
  border-radius: 50%;
}

.memory-feedback-copy {
  flex: 1 1 auto;
  min-width: 0;
  overflow-wrap: anywhere;
}

.memory-error {
  color: #b42318;
  background: rgba(239, 68, 68, 0.07);
  border: 1px solid rgba(220, 38, 38, 0.2);
}

.memory-error .memory-feedback-mark {
  background: #dc2626;
}

.memory-notice {
  color: var(--accent-ink, #0f5661);
  background: var(--accent-soft, #e6f6f4);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.18);
}

.memory-notice .memory-feedback-mark {
  background: var(--accent, #0e7a7c);
}

.memory-retry {
  flex: none;
}

.memory-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  min-height: 200px;
  color: #64748b;
  font-size: 13px;
}

/* 三栏布局 ---------------------------------------------------------------- */
/* 第八轮：文档列 / 聊天列可拖拽调宽（默认 190 / 440；1467 内容宽 1039 时聊天 440 > 编辑 381）；
   间距 14。≥1360 三栏；900–1360 文档+编辑一行、聊天整行（手柄隐藏）；<900 单栏。 */
.memory-layout {
  position: relative;
  display: grid;
  grid-template-columns: var(--memory-docs-w, 190px) minmax(0, 1fr) var(--memory-chat-w, 440px);
  align-items: start;
  gap: 14px;
  min-width: 0;
}

/* 列宽手柄：绝对定位在两列之间的 14px 间隙里，不改变默认列宽。
   选择器带 `.resize-handle` 以提高优先级，覆盖 ResizeHandle 自带的 `position: relative`。 */
.memory-layout > .memory-docs-handle.resize-handle,
.memory-layout > .memory-chat-handle.resize-handle {
  position: absolute;
  top: 0;
  bottom: 0;
  z-index: 6;
  height: auto;
}

.memory-layout > .memory-docs-handle.resize-handle {
  left: calc(var(--memory-docs-w, 190px) + 1px);
  right: auto;
}

.memory-layout > .memory-chat-handle.resize-handle {
  right: calc(var(--memory-chat-w, 440px) + 1px);
  left: auto;
}

.memory-card {
  min-width: 0;
  padding: 14px;
}

.memory-card-title {
  margin: 0;
  color: #0f172a;
  font-size: 13.5px;
  font-weight: 700;
  line-height: 1.4;
}

/* 文档列表 ---------------------------------------------------------------- */
.memory-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.memory-docs-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 20px;
  padding: 0 6px;
  color: #475569;
  font-size: 12px;
  font-weight: 700;
  line-height: 1;
  background: rgba(148, 163, 184, 0.16);
  border-radius: 999px;
}

.memory-docs-actions {
  display: grid;
  gap: 5px;
  margin-top: 9px;
}

.memory-import {
  display: none;
}

.memory-doc-list {
  display: grid;
  gap: 6px;
  max-height: 430px;
  margin: 10px 0 0;
  padding: 0;
  overflow-y: auto;
  list-style: none;
  scrollbar-width: thin;
}

.memory-doc-entry {
  min-width: 0;
}

.memory-doc-item {
  display: flex;
  flex-direction: column;
  gap: 5px;
  width: 100%;
  min-width: 0;
  padding: 8px 9px;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  background: rgba(248, 250, 252, 0.82);
  border: 1px solid rgba(148, 163, 184, 0.2);
  border-radius: 11px;
  transition:
    border-color 0.18s ease,
    background-color 0.18s ease,
    box-shadow 0.18s ease;
}

.memory-doc-item:hover {
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.4);
}

.memory-doc-item.is-selected {
  background: var(--accent-soft, #e6f6f4);
  border-color: var(--accent, #0e7a7c);
  box-shadow: 0 0 0 2px rgba(var(--accent-rgb, 14, 122, 124), 0.12);
}

.memory-doc-item:focus-visible {
  outline: 2px solid var(--accent, #0e7a7c);
  outline-offset: 2px;
}

.memory-doc-title {
  display: -webkit-box;
  overflow: hidden;
  color: #0f172a;
  font-size: 12.5px;
  font-weight: 700;
  line-height: 1.45;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.memory-doc-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
  color: #64748b;
  font-size: 12px;
  line-height: 1.4;
}

.memory-doc-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: #64748b;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.4;
}

.memory-doc-badge.is-on {
  color: var(--accent-ink, #0f5661);
}

.memory-doc-dot {
  width: 6px;
  height: 6px;
  background: #94a3b8;
  border-radius: 50%;
}

.memory-doc-badge.is-on .memory-doc-dot {
  background: var(--accent, #0e7a7c);
}

.memory-doc-time {
  margin-left: auto;
  color: #94a3b8;
  font-size: 12px;
  line-height: 1.4;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.memory-docs-empty {
  padding: 14px 6px 8px;
  text-align: center;
}

.memory-docs-empty-title {
  margin: 0;
  color: #475569;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.5;
}

.memory-docs-empty-hint {
  margin: 4px 0 0;
  color: #94a3b8;
  font-size: 12px;
  line-height: 1.55;
}

/* 编辑区 ------------------------------------------------------------------ */
.memory-editor {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.memory-editor-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.memory-editor-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.memory-editor-state {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  color: #64748b;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.55;
  white-space: nowrap;
  background: rgba(148, 163, 184, 0.14);
  border-radius: 999px;
}

.memory-editor-state.is-dirty {
  color: #92400e;
  background: rgba(245, 158, 11, 0.15);
}

.memory-editor-state.is-busy {
  color: var(--accent-ink, #0f5661);
  background: var(--accent-soft, #e6f6f4);
}

.memory-mode-switch {
  display: inline-flex;
  padding: 2px;
  background: rgba(148, 163, 184, 0.14);
  border-radius: 999px;
}

.memory-mode-btn {
  min-height: 26px;
  padding: 2px 10px;
  color: #475569;
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  cursor: pointer;
  background: transparent;
  border: 0;
  border-radius: 999px;
}

.memory-mode-btn.is-active {
  color: var(--accent-ink, #0f5661);
  background: #ffffff;
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.1);
}

.memory-mode-btn:focus-visible {
  outline: 2px solid var(--accent, #0e7a7c);
  outline-offset: 1px;
}

.memory-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.memory-label {
  color: #475569;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
}

.memory-title-input {
  width: 100%;
  height: 40px;
  padding: 0 11px;
  color: #0f172a;
  font: inherit;
  font-size: 14px;
  font-weight: 700;
  line-height: 1.4;
  outline: none;
  background: #ffffff;
  border: 1px solid rgba(148, 163, 184, 0.34);
  border-radius: 11px;
  transition:
    border-color 0.18s ease,
    box-shadow 0.18s ease;
}

.memory-title-input::placeholder {
  color: #94a3b8;
  font-weight: 400;
}

.memory-title-input:focus {
  border-color: var(--accent, #0e7a7c);
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb, 14, 122, 124), 0.14);
}

.memory-content-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.memory-content-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.memory-content-count {
  color: #94a3b8;
  font-size: 12px;
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
}

.memory-content-count.is-over {
  color: #b42318;
  font-weight: 700;
}

.memory-content-input {
  width: 100%;
  min-height: 232px;
  max-height: 420px;
  padding: 10px 11px;
  color: #0f172a;
  font-family: 'SF Mono', 'JetBrains Mono', 'Consolas', monospace;
  font-size: 12.5px;
  line-height: 1.7;
  resize: vertical;
  outline: none;
  background: #ffffff;
  border: 1px solid rgba(148, 163, 184, 0.34);
  border-radius: 12px;
  transition:
    border-color 0.18s ease,
    box-shadow 0.18s ease;
}

.memory-content-input::placeholder {
  color: #94a3b8;
}

.memory-content-input:focus {
  border-color: var(--accent, #0e7a7c);
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb, 14, 122, 124), 0.14);
}

.memory-preview {
  min-height: 232px;
  max-height: 420px;
  padding: 10px 12px;
  overflow: auto;
  background: #ffffff;
  border: 1px solid rgba(148, 163, 184, 0.34);
  border-radius: 12px;
}

.memory-preview :deep(.markdown-body) {
  color: #334155;
  font-size: 13px;
  line-height: 1.7;
}

.memory-preview :deep(.markdown-body > :first-child) {
  margin-top: 0;
}

.memory-preview :deep(.markdown-body > :last-child) {
  margin-bottom: 0;
}

.memory-preview :deep(.markdown-body h1) {
  font-size: 18px;
}

.memory-preview :deep(.markdown-body h2) {
  font-size: 16px;
}

.memory-preview :deep(.markdown-body h3) {
  font-size: 14.5px;
}

.memory-preview :deep(.markdown-body ul),
.memory-preview :deep(.markdown-body ol) {
  padding-left: 20px;
}

.memory-preview :deep(.markdown-body pre) {
  padding: 10px;
  font-size: 12px;
  border-radius: 9px;
}

.memory-preview-empty {
  margin: 0;
  padding: 24px 0;
  color: #94a3b8;
  font-size: 12.5px;
  text-align: center;
}

.memory-editor-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 10px;
  padding-top: 2px;
}

.memory-enabled-row {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-height: 28px;
  cursor: pointer;
}

.memory-enabled {
  position: absolute;
  top: 50%;
  left: 0;
  z-index: 1;
  width: 36px;
  height: 22px;
  margin: 0;
  cursor: pointer;
  opacity: 0;
  transform: translateY(-50%);
}

.memory-enabled-track {
  position: relative;
  flex: none;
  display: inline-flex;
  align-items: center;
  width: 36px;
  height: 22px;
  padding: 2px;
  background: #cbd5e1;
  border-radius: 999px;
  transition: background-color 0.18s ease;
}

.memory-enabled-knob {
  width: 18px;
  height: 18px;
  background: #ffffff;
  border-radius: 50%;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.24);
  transition: transform 0.18s ease;
}

.memory-enabled:checked + .memory-enabled-track {
  background: var(--accent, #0e7a7c);
}

.memory-enabled:checked + .memory-enabled-track .memory-enabled-knob {
  transform: translateX(14px);
}

.memory-enabled:focus-visible + .memory-enabled-track {
  outline: 2px solid var(--accent, #0e7a7c);
  outline-offset: 2px;
}

.memory-enabled:disabled {
  cursor: not-allowed;
}

.memory-enabled:disabled + .memory-enabled-track {
  opacity: 0.6;
}

.memory-enabled-text {
  color: #475569;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
}

.memory-editor-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
  margin-left: auto;
}

.memory-delete-hint {
  margin: 0;
  padding: 7px 10px;
  color: #92400e;
  font-size: 12px;
  line-height: 1.55;
  background: rgba(245, 158, 11, 0.1);
  border: 1px solid rgba(217, 119, 6, 0.2);
  border-radius: 10px;
}

.memory-editor-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 330px;
  padding: 24px 16px;
  text-align: center;
}

.memory-empty-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 46px;
  height: 46px;
  color: var(--accent-ink, #0f5661);
  font-family: 'SF Mono', 'JetBrains Mono', 'Consolas', monospace;
  font-size: 13px;
  font-weight: 800;
  background: var(--accent-soft, #e6f6f4);
  border-radius: 15px;
}

.memory-empty-title {
  margin: 4px 0 0;
  color: #0f172a;
  font-size: 14px;
  font-weight: 700;
  line-height: 1.45;
}

.memory-empty-desc {
  margin: 0;
  max-width: 280px;
  color: #64748b;
  font-size: 12.5px;
  line-height: 1.65;
}

/* 阅卷助手（长期记忆） ---------------------------------------------------- */
.memory-chat {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.memory-chat-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.memory-chat .memory-card-title {
  font-size: 14.5px;
}

.memory-chat-head-copy {
  min-width: 0;
}

.memory-chat-copy {
  margin: 4px 0 0;
  color: #64748b;
  font-size: 12px;
  line-height: 1.55;
}

.memory-chat-clear {
  flex: none;
}

.memory-chat-messages {
  display: flex;
  flex-direction: column;
  gap: 11px;
  min-height: 420px;
  max-height: 60vh;
  padding: 4px 4px 4px 0;
  overflow-y: auto;
  scrollbar-width: thin;
}

.memory-chat-message {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.memory-chat-message--user {
  align-items: flex-end;
}

.memory-chat-message--assistant {
  align-items: flex-start;
}

.memory-chat-bubble {
  max-width: 94%;
  min-width: 0;
  padding: 10px 13px;
  font-size: 13px;
  line-height: 1.7;
  overflow-wrap: anywhere;
  border-radius: 14px;
}

.memory-chat-message--user .memory-chat-bubble {
  color: var(--accent-ink, #0f5661);
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.1);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.18);
  border-radius: 13px 13px 4px 13px;
}

.memory-chat-message--assistant .memory-chat-bubble {
  width: 100%;
  color: #334155;
  background: #ffffff;
  border: 1px solid rgba(148, 163, 184, 0.22);
  border-radius: 13px 13px 13px 4px;
}

.memory-chat-who {
  display: block;
  margin-bottom: 2px;
  color: #94a3b8;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.4;
}

.memory-chat-message--user .memory-chat-who {
  color: rgba(var(--accent-rgb, 14, 122, 124), 0.92);
}

.memory-chat-text {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.memory-chat-applied {
  margin: 6px 0 0;
  padding-top: 6px;
  color: var(--accent-ink, #0f5661);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.55;
  overflow-wrap: anywhere;
  border-top: 1px dashed rgba(var(--accent-rgb, 14, 122, 124), 0.22);
}

.memory-chat-empty {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 24px 12px;
  text-align: center;
}

.memory-chat-empty-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  color: var(--accent, #0e7a7c);
  font-size: 18px;
  line-height: 1;
  background: var(--accent-soft, #e6f6f4);
  border-radius: 14px;
}

.memory-chat-empty-title {
  margin: 3px 0 0;
  color: #0f172a;
  font-size: 14px;
  font-weight: 700;
  line-height: 1.45;
}

.memory-chat-empty-desc {
  margin: 0;
  color: #64748b;
  font-size: 12.5px;
  line-height: 1.6;
}

.memory-chat-suggestions {
  display: grid;
  gap: 6px;
  width: 100%;
  margin-top: 6px;
}

.memory-suggestion {
  width: 100%;
  padding: 8px 11px;
  color: #334155;
  font: inherit;
  font-size: 12.5px;
  line-height: 1.6;
  text-align: left;
  cursor: pointer;
  background: rgba(248, 250, 252, 0.86);
  border: 1px solid rgba(148, 163, 184, 0.24);
  border-radius: 11px;
  transition:
    border-color 0.18s ease,
    background-color 0.18s ease;
}

.memory-suggestion:hover {
  background: var(--accent-soft, #e6f6f4);
  border-color: var(--accent, #0e7a7c);
}

.memory-suggestion:focus-visible {
  outline: 2px solid var(--accent, #0e7a7c);
  outline-offset: 2px;
}

.memory-suggestion:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.memory-chat-composer {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 10px;
  border-top: 1px solid rgba(148, 163, 184, 0.2);
}

.memory-chat-input {
  width: 100%;
  min-height: 78px;
  max-height: 160px;
  padding: 10px 12px;
  color: #0f172a;
  font: inherit;
  font-size: 13px;
  line-height: 1.65;
  resize: vertical;
  outline: none;
  background: #ffffff;
  border: 1px solid rgba(148, 163, 184, 0.34);
  border-radius: 11px;
  transition:
    border-color 0.18s ease,
    box-shadow 0.18s ease;
}

.memory-chat-input::placeholder {
  color: #94a3b8;
}

.memory-chat-input:focus {
  border-color: var(--accent, #0e7a7c);
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb, 14, 122, 124), 0.14);
}

.memory-chat-input:disabled {
  background: #f8fafc;
  opacity: 0.75;
}

.memory-chat-composer-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.memory-chat-hint {
  flex: 1 1 auto;
  min-width: 0;
  color: #94a3b8;
  font-size: 12px;
  line-height: 1.5;
}

/* 暂停 / 待续提示 + 停止按钮（Round 10） ----------------------------------- */
.memory-chat-paused {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 10px;
  padding: 8px 10px;
  color: #92400e;
  font-size: 12.5px;
  line-height: 1.5;
  background: #fffbeb;
  border: 1px solid rgba(180, 83, 9, 0.24);
  border-radius: 10px;
}

.memory-chat-paused-main {
  display: flex;
  gap: 7px;
  align-items: flex-start;
  min-width: 0;
}

.memory-chat-paused-icon {
  flex: none;
  font-size: 13px;
  line-height: 1.45;
}

.memory-chat-paused-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.memory-chat-paused-text {
  font-weight: 600;
  overflow-wrap: anywhere;
}

.memory-chat-paused-note {
  color: #b45309;
  font-size: 12px;
  font-weight: 400;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.memory-chat-paused-actions {
  display: flex;
  flex: none;
  gap: 6px;
  align-items: center;
}

.memory-chat-resume-btn,
.memory-chat-discard-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 27px;
  padding: 3px 10px;
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.4;
  cursor: pointer;
  border-radius: 999px;
  transition:
    background-color 0.15s ease,
    border-color 0.15s ease,
    color 0.15s ease;
}

.memory-chat-resume-btn {
  color: #ffffff;
  background: var(--accent, #0e7a7c);
  border: 1px solid transparent;
}

.memory-chat-resume-btn:hover:not(:disabled) {
  filter: brightness(1.06);
}

.memory-chat-discard-btn {
  color: #475569;
  background: #ffffff;
  border: 1px solid rgba(15, 23, 42, 0.14);
}

.memory-chat-discard-btn:hover:not(:disabled) {
  color: #b91c1c;
  background: #fef2f2;
  border-color: rgba(185, 28, 28, 0.28);
}

.memory-chat-stop-btn {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  min-height: 28px;
  padding: 0 10px;
  color: #b45309;
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
  background: #fffbeb;
  border: 1px solid rgba(180, 83, 9, 0.32);
  border-radius: 9px;
  transition:
    background-color 0.15s ease,
    border-color 0.15s ease;
}

.memory-chat-stop-btn:hover:not(:disabled) {
  background: #fef3c7;
  border-color: rgba(180, 83, 9, 0.5);
}

.memory-chat-resume-btn:focus-visible,
.memory-chat-discard-btn:focus-visible,
.memory-chat-stop-btn:focus-visible {
  outline: 2px solid var(--accent, #0e7a7c);
  outline-offset: 2px;
}

.memory-chat-resume-btn:disabled,
.memory-chat-discard-btn:disabled,
.memory-chat-stop-btn:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

/* 阅卷助手附件：chips / 附件按钮 / 内联错误 --------------------------------- */
.memory-attach-input {
  display: none;
}

.memory-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.memory-attachment-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  min-height: 27px;
  padding: 2px 4px 2px 7px;
  color: #1e293b;
  font-size: 12.5px;
  line-height: 1.4;
  background: #ffffff;
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.22);
  border-radius: 999px;
}

.memory-attachment-kind {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 18px;
  height: 18px;
  color: var(--accent-ink, #0f5661);
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.1);
  border-radius: 6px;
}

.memory-attachment-name {
  min-width: 0;
  max-width: 200px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.memory-attachment-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 20px;
  height: 20px;
  padding: 0;
  color: #64748b;
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  background: transparent;
  border: 0;
  border-radius: 50%;
  transition:
    background-color 0.14s ease,
    color 0.14s ease;
}

.memory-attachment-remove:hover:not(:disabled) {
  color: #b91c1c;
  background: rgba(220, 38, 38, 0.09);
}

.memory-attachment-remove:focus-visible {
  outline: 2px solid var(--accent, #0e7a7c);
  outline-offset: 1px;
}

.memory-attachment-remove:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.memory-attach-button {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: none;
  height: 28px;
  padding: 0 9px;
  color: var(--accent-ink, #0f5661);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.07);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.18);
  border-radius: 9px;
  transition:
    background-color 0.15s ease,
    border-color 0.15s ease;
}

.memory-attach-button:hover:not(:disabled) {
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.13);
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.34);
}

.memory-attach-button:focus-visible {
  outline: 2px solid var(--accent, #0e7a7c);
  outline-offset: 2px;
}

.memory-attach-button:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.memory-attach-error {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 8px 11px;
  color: #b42318;
  font-size: 12px;
  line-height: 1.55;
  background: rgba(239, 68, 68, 0.07);
  border: 1px solid rgba(220, 38, 38, 0.2);
  border-radius: 11px;
}

.memory-attach-error .memory-feedback-mark {
  background: #dc2626;
}

/* 圆角 / 纯白主题下的内部小卡 --------------------------------------------- */
:global(html[data-radius='round']) .memory-doc-item,
:global(html[data-radius='round']) .memory-chat-bubble,
:global(html[data-radius='round']) .memory-title-input,
:global(html[data-radius='round']) .memory-content-input,
:global(html[data-radius='round']) .memory-preview,
:global(html[data-radius='round']) .memory-chat-input,
:global(html[data-radius='round']) .memory-suggestion,
:global(html[data-radius='round']) .memory-prefix-text {
  border-radius: 16px;
}

:global(html[data-surface='plain']) .memory-doc-item,
:global(html[data-surface='plain']) .memory-suggestion,
:global(html[data-surface='plain']) .memory-prefix-text {
  background: #ffffff;
}

:global(html[data-surface='plain']) .memory-doc-item.is-selected {
  background: var(--accent-soft, #e6f6f4);
}

/* 响应式 ------------------------------------------------------------------ */
/* 900–1360：文档 + 编辑第 1 行，阅卷助手整行占满第 2 行；列宽手柄隐藏（不参与拖拽）。 */
@media (max-width: 1359px) {
  .memory-layout {
    grid-template-columns: var(--memory-docs-w, 190px) minmax(0, 1fr);
  }

  .memory-chat {
    grid-column: 1 / -1;
  }

  .memory-layout > .memory-docs-handle.resize-handle,
  .memory-layout > .memory-chat-handle.resize-handle {
    display: none;
  }

  .memory-chat-messages {
    min-height: 320px;
    max-height: 52vh;
  }
}

/* <900：单栏；文档列表改为横向滑动条。 */
@media (max-width: 899px) {
  .memory-layout {
    grid-template-columns: minmax(0, 1fr);
  }

  .memory-chat-messages {
    min-height: 260px;
    max-height: 46vh;
  }

  .memory-docs-actions {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .memory-doc-list {
    display: flex;
    gap: 7px;
    max-height: none;
    padding-bottom: 3px;
    overflow-x: auto;
    overflow-y: hidden;
  }

  .memory-doc-entry {
    flex: 0 0 auto;
  }

  .memory-doc-item {
    width: 172px;
  }

  .memory-docs-empty {
    padding: 8px 4px;
    text-align: left;
  }
}

@media (max-width: 560px) {
  .memory-head {
    align-items: flex-start;
  }

  .memory-head-actions {
    width: 100%;
  }

  .memory-editor-actions {
    width: 100%;
    margin-left: 0;
  }

  .memory-chat-composer-foot {
    flex-wrap: wrap;
  }
}
</style>
