<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from 'vue';
import { NButton, NSpin, useDialog } from 'naive-ui';
import type {
  WenyanAssistantEdits,
  WenyanRubricChatMessage,
  WenyanRubricChatSuggestion,
} from '@preload/contracts';
import MarkdownRenderer from '@/components/MarkdownRenderer.vue';
import {
  ASSISTANT_ATTACHMENT_ACCEPT,
  ATTACHMENT_KIND_LABELS,
  readAssistantAttachmentFiles,
  toAssistantAttachment,
  type AssistantAttachmentItem,
} from '@/utils/assistantAttachments';

/**
 * 阅卷助手（原“评分细则讨论”面板）—— “评分细则”tab 的 chatbot 主界面（通用执行 agent）。
 *
 * 老师直接说要求或贴参考答案、发图片/文档；模型回复里带 suggestions / edits 时，
 * 本组件会在发送成功后自动一次性 `emit('apply-suggestions', suggestions, edits)`，
 * 由父组件写入右侧评分细则/项目设置并自动保存、切到副栏、高亮题目——不再逐条点按钮。
 * 建议卡只读展示“已自动应用”，本次回复的 edits 以摘要展示；本组件不直接改父数据。
 *
 * 布局：填满父容器高度（父组件给 `height: calc(100vh - …)` 的定高）；
 * 标题栏与输入区固定，消息区 `.chat-scroll` 内部滚动。父容器未定高时以
 * `min-height: 520px` 兜底，不会塌陷。
 */
const props = defineProps<{
  projectId: string;
  disabled?: boolean;
  /** 抽样试阅场景：把试阅答卷的结果作为上下文注入对话（由服务端汇总）。 */
  samplePaperIds?: string[];
}>();

const emit = defineEmits<{
  (
    event: 'apply-suggestions',
    suggestions: WenyanRubricChatSuggestion[],
    edits?: WenyanAssistantEdits | null,
  ): void;
}>();

const dialog = useDialog();

const MAX_MESSAGE_CHARS = 6000;
/** agent 风格起始指令：点击后直接发送，模型会自动改写并应用。 */
const STARTER_QUESTIONS = [
  '按参考答案更新全部题目的评分细则',
  '把第 17 题改得更好判分',
  '这些题的分值分配合理吗？',
] as const;

const TYPE_LABELS: Record<string, string> = {
  ai: '主观题（AI 判分）',
  exact: '精确匹配',
  numeric: '数值题',
  multi: '多空题',
  keyword: '关键词题',
  regex: '正则题',
  manual: '仅人工判分',
  choice: '选择题',
};
const EXAM_FIELD_LABELS: Record<string, string> = {
  subject: '学科',
  stage: '学段',
  notes: '备注',
  referenceText: '参考答案',
  confidenceThreshold: '识别阈值',
  rounding: '取整粒度',
  ignoreRedInk: '忽略红笔',
  recognitionEngine: '识别方式',
  passMode: '批阅模式',
};
const PROJECT_FIELD_LABELS: Record<string, string> = {
  name: '项目名称',
  gradingConcurrency: '批阅并发',
  defaultImageDetail: '图像细节',
  scanMarginRatio: '扫描裕度',
  enableScanPostProcess: '扫描后处理',
  skipScanProcessing: '跳过扫描处理',
  drawRegions: '绘制批阅区域',
};
const OMR_FIELD_LABELS: Record<string, string> = {
  enabled: '启用机读',
  questionCount: '题量',
  optionCount: '选项数',
  answerKey: '答案键',
  scores: '每题分值',
  modes: '判分方式',
  multiMaxSelect: '多选上限',
  wrongPoint: '错选扣分',
};

const messages = ref<WenyanRubricChatMessage[]>([]);
const draft = ref('');
const loading = ref(false);
const sending = ref(false);
const clearing = ref(false);
const loadError = ref('');
const sendError = ref('');
const isComposing = ref(false);
const messagesRef = ref<HTMLElement | null>(null);
const textareaRef = ref<HTMLTextAreaElement | null>(null);

/* ---- 附件（图片 / 文本 / PDF / Word）与本次回复的 edits 摘要 ---- */
const attachments = ref<AssistantAttachmentItem[]>([]);
const attachError = ref('');
const attachReading = ref(false);
const attachInputRef = ref<HTMLInputElement | null>(null);
/** 本次会话内 assistant 消息 id → 后端返回的 edits（历史消息不持久化 edits，仅实时回复展示）。 */
const editsByMessageId = ref<Record<string, WenyanAssistantEdits>>({});
/** 附件读取的会话序号：切项目/清空后丢弃迟到的读取结果。 */
let attachmentEpoch = 0;

/**
 * 请求序号：切项目 / 新发送 / 清空 / 卸载时递增，旧请求回来时因 token 不一致
 * 被丢弃，避免把上一个项目的会话写到当前面板。
 */
let activeToken = 0;
let unmounted = false;
/** 发送/清空后若父组件正在自动保存（disabled），保存结束后再把焦点还给输入框。 */
let pendingFocus = false;

/* ---------- 第十轮：单次调用暂停 / 继续 / 待续回合本地持久化 ---------- */
const PENDING_STORAGE_PREFIX = 'gradeflow.chat.pending.';
const PENDING_ATTACHMENT_NOTE =
  '附件较大，未能随待续草稿保存；当前页面内仍保留附件。';
const PENDING_STORAGE_FAILED_NOTE =
  '无法写入本地待续草稿；当前页面内仍保留输入与附件。';

interface PendingChatTurn {
  message: string;
  attachments: AssistantAttachmentItem[];
  savedAt: string;
}

/** 当前暂停待续的回合（输入/附件已还原到输入区）；`null` 表示没有暂停态。 */
const pausedTurn = ref<PendingChatTurn | null>(null);
/** 待续草稿写入 localStorage 降级/失败时的内联提示。 */
const pendingStorageNote = ref('');
/** 已点击“停止生成”，等待在途请求以中止错误收口（防重复点击）。 */
const stopping = ref(false);
/** 当前在途单次调用的 operationId（供停止按钮取消）；空串表示没有在途调用。 */
let activeOperationId = '';

function newOperationId(prefix: string): string {
  try {
    if (
      typeof crypto !== 'undefined' &&
      typeof crypto.randomUUID === 'function'
    ) {
      return `${prefix}-${crypto.randomUUID()}`;
    }
  } catch {
    // 忽略：退回时间戳 + 随机数。
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 中止/暂停错误识别：服务端抛 OperationCancelledError；经 Electron IPC 包装后
 * message 常为 `Error invoking remote method ...: Error: 已暂停本次生成`，按子串/code 判定。
 */
function isAbortError(error: unknown): boolean {
  if (typeof error === 'string') {
    return /已暂停|已停止|已取消/.test(error);
  }
  if (!error || typeof error !== 'object') {
    return false;
  }
  const candidate = error as {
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

function pendingStorageKey(projectId: string): string {
  return `${PENDING_STORAGE_PREFIX}${projectId}`;
}

function normalizePendingKind(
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

/** 从 localStorage 读回待续回合；结构非法或内容为空时视为没有。 */
function readPendingTurn(projectId: string): PendingChatTurn | null {
  if (!projectId || typeof window === 'undefined') {
    return null;
  }
  try {
    const raw = window.localStorage.getItem(pendingStorageKey(projectId));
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
        kind: normalizePendingKind(record.kind, record),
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
function persistPendingTurn(
  projectId: string,
  turn: PendingChatTurn,
): 'full' | 'text-only' | 'failed' {
  if (!projectId || typeof window === 'undefined') {
    return 'failed';
  }
  const key = pendingStorageKey(projectId);
  try {
    window.localStorage.setItem(key, JSON.stringify(turn));
    return 'full';
  } catch {
    if (!turn.attachments.length) {
      try {
        window.localStorage.removeItem(key);
      } catch {
        // 忽略
      }
      return 'failed';
    }
    try {
      window.localStorage.setItem(
        key,
        JSON.stringify({ ...turn, attachments: [] }),
      );
      return 'text-only';
    } catch {
      try {
        window.localStorage.removeItem(key);
      } catch {
        // 忽略
      }
      return 'failed';
    }
  }
}

function removePendingTurn(projectId: string): void {
  if (!projectId || typeof window === 'undefined') {
    return;
  }
  try {
    window.localStorage.removeItem(pendingStorageKey(projectId));
  } catch {
    // 忽略
  }
}

function cloneAttachmentItems(
  items: AssistantAttachmentItem[],
): AssistantAttachmentItem[] {
  return items.map((item) => ({ ...item }));
}

/** 与服务端持久化的 user 文本口径一致（`消息` + `[附件：文件名…]`）。 */
function pendingVisibleText(
  message: string,
  items: AssistantAttachmentItem[],
): string {
  const names = items.map((item) => item.name).filter(Boolean);
  const marker = names.length ? `[附件：${names.join('、')}]` : '';
  return [message.trim(), marker].filter(Boolean).join('\n\n');
}

function normalizeComparableText(value: string): string {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 历史里是否已经出现过该待续回合：若匹配的 user 消息就是最后一条（已写入 user）
 * 或其后已有 assistant 回复，说明本轮实际已落库，本地 pending 属于陈旧数据。
 */
function isPendingStale(
  history: WenyanRubricChatMessage[],
  pending: PendingChatTurn,
): boolean {
  const names = pending.attachments.map((item) => item.name).filter(Boolean);
  const visible = normalizeComparableText(
    pendingVisibleText(pending.message, pending.attachments),
  );
  const plain = normalizeComparableText(pending.message);
  const optimistic = normalizeComparableText(
    pending.message || (names.length ? `[附件：${names.join('、')}]` : ''),
  );
  const candidates = new Set([visible, plain, optimistic].filter(Boolean));
  if (!candidates.size) {
    return false;
  }
  for (let index = 0; index < history.length; index += 1) {
    const message = history[index];
    if (message.role !== 'user') {
      continue;
    }
    if (!candidates.has(normalizeComparableText(message.content))) {
      continue;
    }
    if (index === history.length - 1) {
      return true;
    }
    if (history.slice(index + 1).some((item) => item.role === 'assistant')) {
      return true;
    }
  }
  return false;
}

/** 历史加载成功后恢复待续回合；已发送/已回复的陈旧 pending 直接清理。 */
function restorePendingForProject(projectId: string): void {
  try {
    const pending = readPendingTurn(projectId);
    if (!pending) {
      return;
    }
    if (isPendingStale(messages.value, pending)) {
      removePendingTurn(projectId);
      return;
    }
    pausedTurn.value = pending;
    pendingStorageNote.value = '';
    sendError.value = '';
    if (pending.message) {
      draft.value = pending.message;
    }
    attachmentEpoch += 1;
    attachments.value = cloneAttachmentItems(pending.attachments);
    attachError.value = '';
    attachReading.value = false;
  } catch {
    // 待续草稿异常不影响正常会话加载。
  }
}

/**
 * 暂停当前在途回复：中止服务端单次调用；请求以中止错误收口后进入暂停态。
 * 主进程的 sendRubricChat 先读取项目/试阅上下文再 `operationRegistry.begin`，
 * 极快点击“停止生成”可能早于登记；`cancel` 返回 false 时短暂重试，避免停止落空。
 */
function stopGenerating(): void {
  const operationId = activeOperationId;
  if (!sending.value || !operationId || stopping.value) {
    return;
  }
  stopping.value = true;
  const startedAt = Date.now();
  const attempt = (): void => {
    if (unmounted || activeOperationId !== operationId || !sending.value) {
      if (activeOperationId === operationId) {
        stopping.value = false;
      }
      return;
    }
    try {
      void window.neuromark.operations
        .cancel(operationId)
        .catch(() => false)
        .then((cancelled) => {
          if (unmounted || activeOperationId !== operationId || !sending.value) {
            return;
          }
          if (cancelled) {
            // 已登记并触发中止；等待在途请求以中止错误收口（发送流程会复位状态）。
            return;
          }
          if (Date.now() - startedAt < 2500) {
            window.setTimeout(attempt, 120);
          } else {
            stopping.value = false;
          }
        });
    } catch {
      stopping.value = false;
    }
  };
  attempt();
}

/** 继续生成：用暂停时保留的同一消息/附件重新发送（生成新的 operationId）。 */
function resumePausedTurn(): void {
  const pending = pausedTurn.value;
  if (!pending || composerDisabled.value) {
    return;
  }
  void sendMessage(undefined, { resumeTurn: pending });
}

/** 放弃待续回合：清理本地 pending 并退出暂停态；输入区保持可编辑（不自动发送）。 */
function discardPausedTurn(): void {
  if (composerDisabled.value) {
    return;
  }
  pausedTurn.value = null;
  pendingStorageNote.value = '';
  sendError.value = '';
  removePendingTurn(props.projectId);
  void focusComposer();
}

const panelBusy = computed(
  () =>
    loading.value || sending.value || clearing.value || attachReading.value,
);
const composerDisabled = computed(
  () => Boolean(props.disabled) || !props.projectId || panelBusy.value,
);
const chipsDisabled = computed(() => composerDisabled.value);
const canSend = computed(
  () =>
    !composerDisabled.value &&
    (draft.value.trim().length > 0 || attachments.value.length > 0),
);
const canClear = computed(
  () => !composerDisabled.value && messages.value.length > 0,
);
const hasMessages = computed(() => messages.value.length > 0);

function suggestionsOf(
  message: WenyanRubricChatMessage,
): WenyanRubricChatSuggestion[] {
  return Array.isArray(message.suggestions) ? message.suggestions : [];
}

function editsOf(message: WenyanRubricChatMessage): WenyanAssistantEdits | null {
  const edits = editsByMessageId.value[message.id];
  return edits && typeof edits === 'object' ? edits : null;
}

function typeLabel(type: string | null | undefined): string {
  const key = String(type ?? '').trim();
  if (!key) {
    return '';
  }
  return TYPE_LABELS[key] ?? key;
}

function fieldLabels(
  record: unknown,
  labels: Record<string, string>,
): string[] {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return [];
  }
  const keys = Object.keys(record as Record<string, unknown>).filter(
    (key) => (record as Record<string, unknown>)[key] !== undefined,
  );
  return keys.map((key) => labels[key] ?? key);
}

/** 把本次回复的 edits 汇总成聊天里可读的“已自动应用”摘要（与 Workbench 实际应用口径一致）。 */
function describeEdits(edits: WenyanAssistantEdits | null): string[] {
  if (!edits || typeof edits !== 'object') {
    return [];
  }
  const lines: string[] = [];
  const examLabels = fieldLabels(edits.examConfig, EXAM_FIELD_LABELS);
  if (examLabels.length) {
    lines.push(`已更新考试配置：${examLabels.join('、')}`);
  }
  if (edits.materials !== undefined) {
    const materialKeys =
      edits.materials && typeof edits.materials === 'object' && !Array.isArray(edits.materials)
        ? Object.keys(edits.materials)
        : [];
    lines.push(
      materialKeys.length
        ? `已写入材料映射（${materialKeys.length} 项）`
        : '已清空材料映射',
    );
  }
  const projectLabels = fieldLabels(edits.projectSettings, PROJECT_FIELD_LABELS);
  if (projectLabels.length) {
    lines.push(`已更新项目设置：${projectLabels.join('、')}`);
  }
  const omrLabels = fieldLabels(edits.omrConfig, OMR_FIELD_LABELS);
  if (omrLabels.length) {
    lines.push(`已更新机读设置：${omrLabels.join('、')}`);
  }
  if (Array.isArray(edits.addQuestions) && edits.addQuestions.length) {
    const names = edits.addQuestions
      .map((question) => String(question?.id ?? question?.label ?? '').trim())
      .filter(Boolean);
    const shown = names.slice(0, 6).join('、');
    lines.push(
      shown
        ? `已新增题目：${shown}${names.length > 6 ? ' 等' : ''}`
        : `已新增 ${edits.addQuestions.length} 道题`,
    );
  }
  if (Array.isArray(edits.deleteQuestionIds) && edits.deleteQuestionIds.length) {
    lines.push(`已删除题目：${edits.deleteQuestionIds.join('、')}`);
  }
  return lines;
}

function attachmentKindLabel(item: AssistantAttachmentItem): string {
  return ATTACHMENT_KIND_LABELS[item.kind] ?? '附件';
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatMessageTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  return sameDay ? time : `${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
}

function friendlyError(error: unknown, fallback: string): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '';
  const cleaned = raw
    .replace(/^Error invoking remote method '[^']*':\s*/i, '')
    .replace(/^(?:Error:\s*)+/i, '')
    .trim();
  if (!cleaned) {
    return fallback;
  }
  return cleaned.length > 400 ? `${cleaned.slice(0, 400)}…` : cleaned;
}

/**
 * 发送/清空结束后把焦点交还输入框：点起始问题或“发送”按钮后焦点不会丢到
 * 页面顶部，失败恢复输入后也能直接按 Enter 重试。
 */
async function focusComposer(): Promise<void> {
  await nextTick();
  if (unmounted) {
    return;
  }
  if (composerDisabled.value) {
    // 自动应用后父组件会短暂自动保存（disabled），保存结束再恢复焦点。
    pendingFocus = true;
    return;
  }
  pendingFocus = false;
  textareaRef.value?.focus();
}

async function scrollToBottom(smooth = true): Promise<void> {
  await nextTick();
  if (unmounted) {
    return;
  }
  const el = messagesRef.value;
  if (!el || typeof el.scrollTo !== 'function') {
    return;
  }
  const reduceMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // 空态/加载/加载失败时回到顶部（避免把居中的空态滚到底部、藏住图标与标题）；
  // 有消息或正在思考时滚到底部。长回复跳跃距离大时直接定位，短距离才用平滑滚动。
  const hasContent = messages.value.length > 0 || sending.value;
  const targetTop = hasContent
    ? Math.max(0, el.scrollHeight - el.clientHeight)
    : 0;
  const distance = Math.abs(targetTop - el.scrollTop);
  el.scrollTo({
    top: targetTop,
    behavior: smooth && !reduceMotion && distance <= 500 ? 'smooth' : 'auto',
  });
}

/**
 * 加载指定项目的会话。切换项目时取消旧请求并重置本地状态（含未发送草稿、
 * 待恢复焦点），旧请求的响应因 token 不一致会被忽略。
 */
async function loadHistoryForProject(projectId: string): Promise<void> {
  const token = ++activeToken;
  messages.value = [];
  draft.value = '';
  loadError.value = '';
  sendError.value = '';
  isComposing.value = false;
  pendingFocus = false;
  sending.value = false;
  clearing.value = false;
  // 第十轮：切项目/重载时清掉上一项目的暂停态与在途 operationId；待续草稿按项目恢复。
  pausedTurn.value = null;
  pendingStorageNote.value = '';
  stopping.value = false;
  activeOperationId = '';
  // 附件与本次会话的 edits 摘要属于当前项目会话：切项目时清空并作废迟到的读取结果。
  attachmentEpoch += 1;
  attachments.value = [];
  attachError.value = '';
  attachReading.value = false;
  editsByMessageId.value = {};

  if (!projectId) {
    loading.value = false;
    return;
  }

  loading.value = true;
  try {
    const state = await window.neuromark.wenyan.getRubricChat(projectId);
    if (token !== activeToken) {
      return;
    }
    messages.value = Array.isArray(state?.messages) ? state.messages : [];
    restorePendingForProject(projectId);
  } catch (error) {
    if (token !== activeToken) {
      return;
    }
    loadError.value = friendlyError(error, '加载讨论记录失败，请重试。');
  } finally {
    if (token === activeToken) {
      loading.value = false;
    }
  }
}

function retryLoad(): void {
  if (loading.value || !props.projectId) {
    return;
  }
  void loadHistoryForProject(props.projectId);
}

/* ------------------------------------------------------------------ 附件 */
function triggerAttach(): void {
  if (composerDisabled.value) {
    return;
  }
  attachInputRef.value?.click();
}

async function addAttachmentFiles(files: File[]): Promise<void> {
  if (!files.length || !props.projectId || props.disabled) {
    return;
  }
  attachError.value = '';
  const epoch = attachmentEpoch;
  const projectId = props.projectId;
  attachReading.value = true;
  try {
    const { items, errors } = await readAssistantAttachmentFiles(
      files,
      attachments.value.length,
    );
    if (epoch !== attachmentEpoch || unmounted || props.projectId !== projectId) {
      return;
    }
    if (items.length) {
      attachments.value = [...attachments.value, ...items];
    }
    attachError.value = errors.join(' ');
  } catch {
    if (epoch === attachmentEpoch && !unmounted) {
      attachError.value = '读取附件失败，请重试。';
    }
  } finally {
    if (epoch === attachmentEpoch && !unmounted) {
      attachReading.value = false;
    }
  }
}

async function onAttachChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  // 允许重复选择同一个文件。
  input.value = '';
  await addAttachmentFiles(files);
}

/* ------------------------------------------------------------------ 拖拽附件 */
const dragActive = ref(false);
let dragDepth = 0;

function dragHasFiles(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  if (!types) {
    return false;
  }
  return Array.from(types).includes('Files');
}

function handleDragEnter(event: DragEvent): void {
  if (composerDisabled.value || !dragHasFiles(event)) {
    return;
  }
  dragDepth += 1;
  dragActive.value = true;
}

function handleDragOver(event: DragEvent): void {
  if (composerDisabled.value || !dragHasFiles(event)) {
    return;
  }
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = 'copy';
  }
  dragActive.value = true;
}

function handleDragLeave(event: DragEvent): void {
  if (!dragActive.value) {
    return;
  }
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) {
    dragActive.value = false;
  }
}

function handleDrop(event: DragEvent): void {
  dragDepth = 0;
  dragActive.value = false;
  if (composerDisabled.value) {
    return;
  }
  const files = Array.from(event.dataTransfer?.files ?? []);
  if (!files.length) {
    return;
  }
  void addAttachmentFiles(files);
}

function removeAttachment(key: string): void {
  attachments.value = attachments.value.filter((item) => item.key !== key);
  attachError.value = '';
}

async function sendMessage(
  rawText?: string,
  options: { resumeTurn?: PendingChatTurn } = {},
): Promise<void> {
  const resumeTurn = options.resumeTurn;
  const text = String(
    resumeTurn ? resumeTurn.message : (rawText ?? draft.value),
  ).trim();
  const pendingAttachments = cloneAttachmentItems(
    resumeTurn ? resumeTurn.attachments : attachments.value,
  );
  if ((!text && !pendingAttachments.length) || composerDisabled.value) {
    return;
  }
  if (text.length > MAX_MESSAGE_CHARS) {
    sendError.value = `单条讨论内容请控制在 ${MAX_MESSAGE_CHARS} 字以内。`;
    return;
  }

  const projectId = props.projectId;
  const token = ++activeToken;
  sendError.value = '';
  attachError.value = '';
  const outgoingAttachments = pendingAttachments.map(toAssistantAttachment);
  // 每次发送（含继续）都生成新的 operationId，供停止按钮取消本次调用。
  const operationId = newOperationId('chat');
  const savedAt = new Date().toISOString();
  activeOperationId = operationId;
  stopping.value = false;

  // 新回合开始：旧暂停态让位；先写入待续草稿（进程被杀/窗口关闭后仍可恢复），成功后清除。
  pausedTurn.value = null;
  const turnSnapshot: PendingChatTurn = {
    message: text,
    attachments: pendingAttachments,
    savedAt,
  };
  const persisted = persistPendingTurn(projectId, turnSnapshot);
  pendingStorageNote.value =
    persisted === 'text-only'
      ? PENDING_ATTACHMENT_NOTE
      : persisted === 'failed'
        ? PENDING_STORAGE_FAILED_NOTE
        : '';

  // 先清空输入框/待发送附件（与发送中的气泡对应）；失败/暂停时在下方恢复，便于直接重试。
  // 点起始问题（chips）发送时，如果输入框里已有草稿则保留草稿。
  const previousDraft = draft.value;
  if (previousDraft.trim() === text) {
    draft.value = '';
  }
  if (pendingAttachments.length) {
    // 只移走本次发送的附件（按 key 去重），保留暂停期间新添加的其它附件。
    const sentKeys = new Set(pendingAttachments.map((item) => item.key));
    attachments.value = attachments.value.filter(
      (item) => !sentKeys.has(item.key),
    );
  }

  const optimisticContent =
    text || `[附件：${pendingAttachments.map((item) => item.name).join('、')}]`;
  const optimistic: WenyanRubricChatMessage = {
    id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    role: 'user',
    content: optimisticContent,
    createdAt: new Date().toISOString(),
  };
  messages.value = [...messages.value, optimistic];
  sending.value = true;
  void scrollToBottom(true);

  // 本次回复里的 suggestions + edits：发送成功后一次性自动应用（父组件写草稿/保存/高亮）。
  let autoApplySuggestions: WenyanRubricChatSuggestion[] = [];
  let autoApplyEdits: WenyanAssistantEdits | null = null;

  try {
    const result = await window.neuromark.wenyan.sendRubricChat(projectId, {
      message: text,
      ...(props.samplePaperIds?.length
        ? { samplePaperIds: [...props.samplePaperIds] }
        : {}),
      ...(outgoingAttachments.length
        ? { attachments: outgoingAttachments }
        : {}),
      operationId,
    });
    if (token !== activeToken) {
      return;
    }
    // 成功落库：清理待续草稿与暂停态。
    removePendingTurn(projectId);
    pausedTurn.value = null;
    pendingStorageNote.value = '';
    const returned = Array.isArray(result?.messages) ? result.messages : [];
    if (returned.length) {
      messages.value = returned;
    } else if (result?.assistant) {
      messages.value = [...messages.value, result.assistant];
    }
    // 以服务端返回的最后一条 assistant 为准；没有 messages 时退回 result.assistant。
    const lastReturned = returned.length
      ? returned[returned.length - 1]
      : undefined;
    const assistant =
      lastReturned?.role === 'assistant' ? lastReturned : result?.assistant;
    if (assistant?.role === 'assistant') {
      autoApplySuggestions = suggestionsOf(assistant);
      const rawEdits = result?.edits;
      if (rawEdits && typeof rawEdits === 'object') {
        autoApplyEdits = rawEdits;
        editsByMessageId.value = {
          ...editsByMessageId.value,
          [assistant.id]: rawEdits,
        };
      }
    }
  } catch (error) {
    if (token !== activeToken) {
      return;
    }
    // 回滚乐观消息，保留（恢复）输入内容与待发送附件；失败/暂停都不会自动应用。
    messages.value = messages.value.filter((item) => item.id !== optimistic.id);
    if (!draft.value.trim()) {
      draft.value = text;
    }
    if (pendingAttachments.length) {
      attachments.value = [...pendingAttachments, ...attachments.value];
    }
    if (isAbortError(error)) {
      // 暂停：不显示红色错误；保留待续回合与本地 pending，显示“继续生成 / 放弃”。
      sendError.value = '';
      pausedTurn.value = turnSnapshot;
      const repersisted = persistPendingTurn(projectId, turnSnapshot);
      pendingStorageNote.value =
        repersisted === 'text-only'
          ? PENDING_ATTACHMENT_NOTE
          : repersisted === 'failed'
            ? PENDING_STORAGE_FAILED_NOTE
            : '';
    } else {
      // 普通失败：保持原有行为（红色错误 + 输入恢复）；清理待续草稿避免重启后误显示暂停。
      removePendingTurn(projectId);
      pausedTurn.value = null;
      pendingStorageNote.value = '';
      sendError.value = friendlyError(error, '发送失败，请稍后重试。');
    }
  } finally {
    if (token === activeToken) {
      sending.value = false;
      activeOperationId = '';
      stopping.value = false;
    }
  }

  void scrollToBottom(true);
  void focusComposer();

  // 自动应用：一次 emit 全部 suggestions + edits（父组件会写入草稿/设置、自动保存、切副栏、高亮）。
  // 切项目/清空/发送失败/暂停时 token 已变或提前 return，不会触发；纯问答（无 suggestions 且无 edits）不 emit。
  if (autoApplySuggestions.length || autoApplyEdits) {
    emit(
      'apply-suggestions',
      autoApplySuggestions.map((suggestion) => ({ ...suggestion })),
      autoApplyEdits,
    );
  }
}

function sendStarter(question: string): void {
  if (chipsDisabled.value) {
    return;
  }
  void sendMessage(question);
}

function handleComposerKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter') {
    return;
  }
  // Shift+Enter 换行；中文输入法组词/确认候选时不发送。
  if (
    event.shiftKey ||
    event.isComposing ||
    isComposing.value ||
    event.keyCode === 229
  ) {
    return;
  }
  event.preventDefault();
  if (canSend.value) {
    void sendMessage();
  }
}

function handleCompositionStart(): void {
  isComposing.value = true;
}

function handleCompositionEnd(): void {
  isComposing.value = false;
}

async function clearConversation(): Promise<void> {
  if (!props.projectId || composerDisabled.value) {
    return;
  }
  const projectId = props.projectId;
  const token = ++activeToken;
  clearing.value = true;
  sendError.value = '';
  loadError.value = '';
  try {
    const state = await window.neuromark.wenyan.clearRubricChat(projectId);
    if (token !== activeToken) {
      return;
    }
    messages.value = Array.isArray(state?.messages) ? state.messages : [];
    draft.value = '';
    attachmentEpoch += 1;
    attachments.value = [];
    attachError.value = '';
    attachReading.value = false;
    editsByMessageId.value = {};
    // 第十轮：清空对话同步清掉待续草稿与暂停态。
    pausedTurn.value = null;
    pendingStorageNote.value = '';
    removePendingTurn(projectId);
  } catch (error) {
    if (token !== activeToken) {
      return;
    }
    sendError.value = friendlyError(error, '清空讨论记录失败，请重试。');
  } finally {
    if (token === activeToken) {
      clearing.value = false;
    }
  }
  void focusComposer();
}

function handleClearClick(): void {
  if (!canClear.value) {
    return;
  }
  dialog.warning({
    title: '清空讨论记录？',
    content:
      '清空后讨论消息无法恢复；已自动应用的项目设置与评分细则修改不受影响。',
    positiveText: '清空对话',
    negativeText: '取消',
    onPositiveClick: () => {
      void clearConversation();
    },
  });
}

onMounted(() => {
  void loadHistoryForProject(props.projectId);
});

watch(
  () => props.projectId,
  (projectId) => {
    void loadHistoryForProject(projectId);
  },
);

watch(
  () =>
    [
      messages.value.length,
      sending.value,
      loading.value,
      loadError.value,
    ] as const,
  () => {
    void scrollToBottom(true);
  },
);

// 自动应用后父组件会短暂进入保存状态（disabled）；保存结束把焦点还给输入框。
watch(composerDisabled, (disabled) => {
  if (!disabled && pendingFocus && !unmounted) {
    pendingFocus = false;
    void focusComposer();
  }
});

onBeforeUnmount(() => {
  unmounted = true;
  activeToken += 1;
});
</script>

<template>
  <section
    class="rubric-chat-panel glass-panel"
    :class="{ 'is-disabled': disabled, 'is-dragging': dragActive }"
    aria-label="阅卷助手"
    @dragenter.prevent="handleDragEnter"
    @dragover.prevent="handleDragOver"
    @dragleave.prevent="handleDragLeave"
    @drop.prevent="handleDrop"
  >
    <header class="chat-head">
      <div class="chat-head-main">
        <div class="chat-title-row">
          <span class="chat-mark" aria-hidden="true">
            <svg
              viewBox="0 0 24 24"
              width="18"
              height="18"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path
                d="M4.5 6.5A2.5 2.5 0 0 1 7 4h10a2.5 2.5 0 0 1 2.5 2.5v6A2.5 2.5 0 0 1 17 15H9.2l-3.6 3.4c-.5.5-1.1.1-1.1-.5V6.5Z"
              />
              <path d="M8 8.5h8M8 11.5h5" />
            </svg>
          </span>
          <div class="chat-title-text">
            <h3 class="chat-title">阅卷助手</h3>
            <p class="chat-subtitle">
              直接说要求或发图片/文档，我会改项目设置与评分细则并自动保存。
            </p>
          </div>
        </div>
      </div>
      <div class="chat-head-actions">
        <span class="chat-auto-pill">
          <span class="chat-auto-dot" aria-hidden="true"></span>
          自动应用
        </span>
        <n-button
          size="small"
          secondary
          :disabled="!canClear"
          :loading="clearing"
          aria-label="清空对话"
          @click="handleClearClick"
        >
          清空
        </n-button>
      </div>
    </header>

    <div
      ref="messagesRef"
      class="chat-scroll"
      role="region"
      aria-label="阅卷助手对话"
      tabindex="0"
    >
      <div v-if="loading" class="chat-state" role="status">
        <n-spin size="small" />
        <span>正在加载对话记录…</span>
      </div>

      <div
        v-else-if="loadError"
        class="chat-error chat-error--load"
        role="alert"
      >
        <div class="chat-error-text">
          <span class="chat-error-icon" aria-hidden="true">!</span>
          <span>{{ loadError }}</span>
        </div>
        <div class="chat-error-actions">
          <n-button size="small" secondary @click="retryLoad"
            >重新加载</n-button
          >
        </div>
      </div>

      <template v-else>
        <div v-if="!hasMessages" class="chat-empty">
          <div class="empty-hero">
            <span class="empty-mark" aria-hidden="true">
              <svg
                viewBox="0 0 24 24"
                width="30"
                height="30"
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path
                  d="M4.5 6.5A2.5 2.5 0 0 1 7 4h10a2.5 2.5 0 0 1 2.5 2.5v6A2.5 2.5 0 0 1 17 15H9.2l-3.6 3.4c-.5.5-1.1.1-1.1-.5V6.5Z"
                />
                <path d="M8 8.5h8M8 11.5h5" />
              </svg>
            </span>
            <p class="empty-title">说出你的要求</p>
            <p class="empty-desc">
              可改题目、评分细则、考试配置、材料映射、项目设置或机读设置；发图片、PDF、Word 或文本也可以。
            </p>
            <p v-if="!projectId" class="empty-note">请先选择或创建项目。</p>
          </div>
          <div class="empty-starters">
            <div class="empty-starters-label">试试这样说</div>
            <div class="empty-starter-grid" role="group" aria-label="起始问题">
              <button
                v-for="question in STARTER_QUESTIONS"
                :key="question"
                type="button"
                class="starter-chip"
                :disabled="chipsDisabled"
                @click="sendStarter(question)"
              >
                <span class="starter-text">{{ question }}</span>
                <span class="starter-arrow" aria-hidden="true">→</span>
              </button>
            </div>
          </div>
        </div>

        <ol
          v-else
          class="chat-messages"
          role="log"
          aria-label="阅卷助手消息"
          aria-live="polite"
          :aria-busy="sending"
        >
          <li
            v-for="message in messages"
            :key="message.id"
            class="chat-row"
            :class="`chat-row--${message.role}`"
          >
            <div class="chat-message" :class="`chat-message--${message.role}`">
              <div class="chat-meta">
                <span class="chat-author">
                  {{ message.role === 'user' ? '我' : '阅卷助手' }}
                </span>
                <time
                  v-if="formatMessageTime(message.createdAt)"
                  class="chat-time"
                  :datetime="message.createdAt"
                >
                  {{ formatMessageTime(message.createdAt) }}
                </time>
              </div>

              <div v-if="message.role === 'user'" class="user-bubble">
                {{ message.content }}
              </div>

              <div v-else class="assistant-bubble">
                <MarkdownRenderer
                  v-if="message.content"
                  :source="message.content"
                  class="chat-markdown"
                />
                <div
                  v-if="suggestionsOf(message).length"
                  class="suggestion-list"
                  role="group"
                  aria-label="已自动应用的修改"
                >
                  <div class="suggestion-list-title">
                    <span class="suggestion-list-icon" aria-hidden="true"
                      >✎</span
                    >
                    <span>自动应用</span>
                    <span class="suggestion-list-hint">
                      改动已写入项目设置与评分细则
                    </span>
                  </div>
                  <article
                    v-for="suggestion in suggestionsOf(message)"
                    :key="`${message.id}-${suggestion.qid}`"
                    class="suggestion-card"
                    :aria-label="`第 ${suggestion.qid} 题修改建议`"
                  >
                    <header class="suggestion-head">
                      <span class="suggestion-qid"
                        >第 {{ suggestion.qid }} 题</span
                      >
                      <span class="suggestion-tag">修改建议</span>
                    </header>
                    <div
                      v-if="
                        suggestion.label ||
                        suggestion.type ||
                        suggestion.points != null
                      "
                      class="suggestion-meta"
                    >
                      <span v-if="suggestion.label" class="suggestion-meta-chip">
                        标题：{{ suggestion.label }}
                      </span>
                      <span v-if="suggestion.type" class="suggestion-meta-chip">
                        题型：{{ typeLabel(suggestion.type) }}
                      </span>
                      <span
                        v-if="suggestion.points != null"
                        class="suggestion-meta-chip"
                      >
                        满分：{{ suggestion.points }} 分
                      </span>
                    </div>
                    <p v-if="suggestion.reason" class="suggestion-reason">
                      {{ suggestion.reason }}
                    </p>
                    <div v-if="suggestion.standard" class="suggestion-field">
                      <div class="suggestion-label">建议标准答案</div>
                      <pre
                        class="suggestion-text"
                        tabindex="0"
                        :aria-label="`第 ${suggestion.qid} 题建议标准答案`"
                        >{{ suggestion.standard }}</pre
                      >
                    </div>
                    <div v-if="suggestion.rubric" class="suggestion-field">
                      <div class="suggestion-label">建议评分细则</div>
                      <pre
                        class="suggestion-text"
                        tabindex="0"
                        :aria-label="`第 ${suggestion.qid} 题建议评分细则`"
                        >{{ suggestion.rubric }}</pre
                      >
                    </div>
                    <footer class="suggestion-foot">
                      <span class="suggestion-applied">
                        <span class="suggestion-applied-mark" aria-hidden="true"
                          >✓</span
                        >
                        已自动应用
                      </span>
                    </footer>
                  </article>
                </div>
                <div
                  v-if="describeEdits(editsOf(message)).length"
                  class="assistant-edits"
                  role="group"
                  aria-label="已自动应用的项目修改"
                >
                  <div class="assistant-edits-title">
                    <span class="suggestion-applied-mark" aria-hidden="true"
                      >✓</span
                    >
                    <span>已自动应用</span>
                  </div>
                  <ul class="assistant-edits-list">
                    <li
                      v-for="(line, index) in describeEdits(editsOf(message))"
                      :key="index"
                      class="assistant-edits-item"
                    >
                      {{ line }}
                    </li>
                  </ul>
                </div>
              </div>
            </div>
          </li>
        </ol>

        <div v-if="sending" class="chat-thinking" role="status">
          <span class="thinking-dots" aria-hidden="true"
            ><i></i><i></i><i></i
          ></span>
          <span>正在思考…</span>
        </div>
      </template>
    </div>

    <footer class="chat-composer">
      <div
        v-if="dragActive"
        class="composer-drop-overlay"
        role="status"
        aria-live="polite"
      >
        <span class="composer-drop-icon" aria-hidden="true">＋</span>
        <span>松开即可添加图片 / 文档到对话</span>
      </div>
      <div class="composer-inner">
        <div
          v-if="pausedTurn"
          class="chat-paused chat-pending"
          role="status"
          aria-live="polite"
        >
          <div class="chat-paused-main">
            <span class="chat-paused-icon" aria-hidden="true">⏸</span>
            <div class="chat-paused-copy">
              <span class="chat-paused-text">
                已暂停本次回复；输入与附件已保留
              </span>
              <span v-if="pendingStorageNote" class="chat-paused-note">
                {{ pendingStorageNote }}
              </span>
            </div>
          </div>
          <div class="chat-paused-actions">
            <button
              type="button"
              class="chat-resume-btn"
              :disabled="composerDisabled"
              @click="resumePausedTurn"
            >
              继续生成
            </button>
            <button
              type="button"
              class="chat-discard-btn"
              :disabled="composerDisabled"
              @click="discardPausedTurn"
            >
              放弃
            </button>
          </div>
        </div>
        <div
          v-if="attachError"
          class="chat-error chat-error--attach assistant-attach-error"
          role="alert"
        >
          <div class="chat-error-text">
            <span class="chat-error-icon" aria-hidden="true">!</span>
            <span>{{ attachError }}</span>
          </div>
        </div>
        <div
          v-if="attachments.length"
          class="composer-attachments"
          aria-label="已添加的附件"
        >
          <span
            v-for="item in attachments"
            :key="item.key"
            class="assistant-attachment-chip"
            :data-kind="item.kind"
            :title="`${attachmentKindLabel(item)}：${item.name}`"
          >
            <span class="assistant-attachment-kind" aria-hidden="true">
              {{
                item.kind === 'image'
                  ? '图'
                  : item.kind === 'text'
                    ? '文'
                    : '档'
              }}
            </span>
            <span class="assistant-attachment-name">{{ item.name }}</span>
            <button
              type="button"
              class="assistant-attachment-remove"
              :disabled="composerDisabled"
              :aria-label="`移除附件 ${item.name}`"
              title="移除附件"
              @click="removeAttachment(item.key)"
            >
              ×
            </button>
          </span>
        </div>
        <div v-if="sendError" class="chat-error chat-error--send" role="alert">
          <div class="chat-error-text">
            <span class="chat-error-icon" aria-hidden="true">!</span>
            <span>{{ sendError }}</span>
          </div>
        </div>
        <textarea
          ref="textareaRef"
          v-model="draft"
          class="composer-input"
          rows="3"
          :maxlength="MAX_MESSAGE_CHARS"
          :disabled="composerDisabled"
          placeholder="直接说要求或发图片/文档，例如：把第 17 题改得更好判分…"
          aria-label="输入给阅卷助手的内容"
          aria-describedby="rubric-chat-hint"
          @keydown="handleComposerKeydown"
          @compositionstart="handleCompositionStart"
          @compositionend="handleCompositionEnd"
        ></textarea>
        <div class="composer-foot">
          <button
            type="button"
            class="assistant-attach-button"
            :disabled="composerDisabled"
            aria-label="添加图片或文档"
            title="添加图片或文档（图片 / PDF / Word / 文本）"
            @click="triggerAttach"
          >
            <svg
              viewBox="0 0 24 24"
              width="15"
              height="15"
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
            class="assistant-attach-input"
            type="file"
            multiple
            :accept="ASSISTANT_ATTACHMENT_ACCEPT"
            aria-label="添加图片或文档"
            tabindex="-1"
            @change="onAttachChange"
          />
          <span id="rubric-chat-hint" class="composer-hint">
            Enter 发送 · Shift+Enter 换行
          </span>
          <span
            class="composer-count"
            :class="{ 'is-near-limit': draft.length > MAX_MESSAGE_CHARS - 500 }"
            aria-hidden="true"
          >
            {{ draft.length }}/{{ MAX_MESSAGE_CHARS }}
          </span>
          <button
            v-if="sending"
            type="button"
            class="chat-stop-btn"
            :disabled="stopping"
            aria-label="暂停本次回复"
            title="暂停本次回复（保留输入与附件，继续时重新发送）"
            @click="stopGenerating"
          >
            停止生成
          </button>
          <n-button
            class="composer-send"
            size="medium"
            type="primary"
            :loading="sending"
            :disabled="!canSend"
            aria-label="发送给阅卷助手"
            @click="sendMessage()"
          >
            发送
          </n-button>
        </div>
      </div>
    </footer>
  </section>
</template>

<style scoped>
.rubric-chat-panel {
  display: flex;
  flex-direction: column;
  width: 100%;
  min-width: 0;
  /* 主栏：填满父容器定高（父组件给 height: calc(100vh - …)）；未定高时按
     内容撑开并以 min-height 兜底，不塌陷、不再限制最大高度。 */
  height: 100%;
  min-height: 520px;
  overflow: hidden;
  container-type: inline-size;
  container-name: rubric-chat;
  background: rgba(255, 255, 255, 0.94);
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 20px;
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.05);
}

/* 标题栏 ------------------------------------------------------------------ */
.chat-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex: none;
  padding: 14px 16px 12px;
  background: rgba(247, 251, 251, 0.86);
  border-bottom: 1px solid rgba(15, 23, 42, 0.06);
}

.chat-head-main {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.chat-title-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
}

.chat-title-text {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.chat-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 34px;
  height: 34px;
  color: var(--accent);
  background: var(--accent-soft);
  border: 1px solid rgba(var(--accent-rgb), 0.14);
  border-radius: 10px;
}

.chat-title {
  margin: 0;
  font-size: 17px;
  font-weight: 700;
  line-height: 1.3;
  color: #0f172a;
  letter-spacing: 0.01em;
}

.chat-subtitle {
  margin: 0;
  font-size: 13px;
  line-height: 1.55;
  color: #64748b;
  overflow-wrap: anywhere;
}

.chat-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.chat-auto-pill {
  display: none;
  align-items: center;
  gap: 6px;
  min-height: 28px;
  padding: 3px 10px;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--accent-ink);
  white-space: nowrap;
  background: rgba(var(--accent-rgb), 0.07);
  border: 1px solid rgba(var(--accent-rgb), 0.16);
  border-radius: 999px;
}

.chat-auto-dot {
  width: 6px;
  height: 6px;
  background: var(--accent);
  border-radius: 50%;
}

/* 消息滚动区 -------------------------------------------------------------- */
.chat-scroll {
  display: flex;
  flex-direction: column;
  gap: 14px;
  flex: 1 1 auto;
  min-height: 0;
  padding: 16px 16px 8px;
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: rgba(100, 116, 139, 0.36) transparent;
}

.chat-scroll:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
  border-radius: 12px;
}

.chat-state {
  display: flex;
  flex: 1 0 auto;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 32px 12px;
  font-size: 13px;
  line-height: 1.6;
  color: #475569;
}

/* 空态 -------------------------------------------------------------------- */
.chat-empty {
  display: flex;
  flex: 1 0 auto;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  width: 100%;
  min-width: 0;
  padding: 8px 6px;
}

.empty-hero {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 5px;
  max-width: 620px;
  min-width: 0;
  text-align: center;
}

.empty-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 50px;
  height: 50px;
  margin-bottom: 0;
  color: var(--accent);
  background: rgba(var(--accent-rgb), 0.09);
  border: 1px solid rgba(var(--accent-rgb), 0.18);
  border-radius: 15px;
  box-shadow: 0 10px 24px rgba(var(--accent-rgb), 0.1);
}

.empty-title {
  margin: 0;
  font-size: 18px;
  font-weight: 700;
  line-height: 1.45;
  color: #0f172a;
  letter-spacing: 0.01em;
}

.empty-desc {
  margin: 0;
  max-width: 600px;
  font-size: 13.5px;
  line-height: 1.65;
  color: #475569;
  overflow-wrap: anywhere;
}

.empty-note {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: #b45309;
}

.empty-starters {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
  max-width: 560px;
  min-width: 0;
}

.empty-starters-label {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  color: #64748b;
  text-align: center;
  letter-spacing: 0.02em;
}

.empty-starter-grid {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.starter-chip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  min-height: 38px;
  padding: 7px 12px;
  font-family: inherit;
  font-size: 13px;
  line-height: 1.5;
  color: var(--accent-ink);
  text-align: left;
  cursor: pointer;
  background: rgba(var(--accent-rgb), 0.055);
  border: 1px solid rgba(var(--accent-rgb), 0.16);
  border-radius: 11px;
  transition:
    background-color 0.15s ease,
    border-color 0.15s ease,
    box-shadow 0.15s ease;
}

.starter-chip:hover:not(:disabled) {
  background: rgba(var(--accent-rgb), 0.1);
  border-color: rgba(var(--accent-rgb), 0.32);
  box-shadow: 0 4px 12px rgba(var(--accent-rgb), 0.08);
}

.starter-chip:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.starter-chip:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.starter-text {
  min-width: 0;
  overflow-wrap: anywhere;
}

.starter-arrow {
  flex: none;
  font-size: 13px;
  color: rgba(15, 86, 97, 0.7);
  transition: transform 0.15s ease;
}

.starter-chip:hover:not(:disabled) .starter-arrow {
  transform: translateX(2px);
}

/* 消息列表 ---------------------------------------------------------------- */
.chat-messages {
  display: flex;
  flex-direction: column;
  gap: 16px;
  width: 100%;
  max-width: 860px;
  padding: 0;
  margin: 0 auto;
  list-style: none;
}

.chat-row {
  display: flex;
  min-width: 0;
}

.chat-row--user {
  justify-content: flex-end;
}

.chat-row--assistant {
  justify-content: flex-start;
}

.chat-message {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.chat-message--user {
  align-items: flex-end;
  max-width: 82%;
}

.chat-message--assistant {
  align-items: stretch;
  width: 100%;
  max-width: 100%;
}

.chat-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 1.4;
  color: #64748b;
}

.chat-row--user .chat-meta {
  justify-content: flex-end;
}

.chat-author {
  font-weight: 600;
  color: #475569;
}

.chat-row--user .chat-author {
  color: var(--accent-ink);
}

.chat-time {
  color: #64748b;
  font-variant-numeric: tabular-nums;
}

.user-bubble {
  max-width: 100%;
  padding: 9px 13px;
  font-size: 14px;
  line-height: 1.68;
  color: #123b42;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
  background: rgba(var(--accent-rgb), 0.1);
  border: 1px solid rgba(var(--accent-rgb), 0.18);
  border-radius: 16px 16px 4px 16px;
}

.assistant-bubble {
  min-width: 0;
  max-width: 100%;
  padding: 12px 14px;
  color: #1e293b;
  background: #ffffff;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 16px 16px 16px 4px;
  box-shadow: 0 2px 10px rgba(15, 23, 42, 0.03);
  overflow-wrap: anywhere;
}

/* assistant 回复的 Markdown 轻量排版 */
.chat-markdown {
  font-size: 13.5px;
  line-height: 1.75;
  color: #1e293b;
}

.chat-markdown :deep(p) {
  margin: 0 0 8px;
}

.chat-markdown :deep(p:last-child) {
  margin-bottom: 0;
}

.chat-markdown :deep(ul),
.chat-markdown :deep(ol) {
  padding-left: 20px;
  margin: 4px 0 9px;
}

.chat-markdown :deep(li) {
  margin: 4px 0;
}

.chat-markdown :deep(li:last-child) {
  margin-bottom: 0;
}

.chat-markdown :deep(li > p) {
  margin: 0 0 4px;
}

.chat-markdown :deep(strong) {
  color: #0f172a;
  font-weight: 700;
}

.chat-markdown :deep(h1),
.chat-markdown :deep(h2),
.chat-markdown :deep(h3),
.chat-markdown :deep(h4) {
  margin: 12px 0 5px;
  font-size: 14.5px;
  font-weight: 700;
  line-height: 1.5;
  color: #0f172a;
}

.chat-markdown :deep(h1:first-child),
.chat-markdown :deep(h2:first-child),
.chat-markdown :deep(h3:first-child),
.chat-markdown :deep(h4:first-child) {
  margin-top: 0;
}

.chat-markdown :deep(blockquote) {
  padding: 4px 12px;
  margin: 8px 0;
  color: #475569;
  background: rgba(var(--accent-rgb), 0.04);
  border-left: 3px solid rgba(var(--accent-rgb), 0.35);
  border-radius: 0 8px 8px 0;
}

.chat-markdown :deep(blockquote > :last-child) {
  margin-bottom: 0;
}

.chat-markdown :deep(pre) {
  max-width: 100%;
  padding: 10px 12px;
  margin: 8px 0;
  overflow-x: auto;
  font-size: 12.5px;
  line-height: 1.65;
  border-radius: 10px;
  scrollbar-width: thin;
}

.chat-markdown :deep(code) {
  font-size: 12.5px;
}

.chat-markdown :deep(:not(pre) > code) {
  padding: 1px 5px;
  color: var(--accent-ink);
  background: rgba(var(--accent-rgb), 0.07);
  border-radius: 5px;
}

.chat-markdown :deep(a) {
  color: var(--accent-deep);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.chat-markdown :deep(hr) {
  margin: 10px 0;
  border: 0;
  border-top: 1px solid rgba(15, 23, 42, 0.1);
}

.chat-markdown :deep(.katex-display) {
  max-width: 100%;
  padding: 2px 0;
  overflow-x: auto;
  overflow-y: hidden;
}

.chat-markdown :deep(img) {
  max-width: 100%;
  height: auto;
}

.chat-markdown :deep(table) {
  display: block;
  max-width: 100%;
  overflow-x: auto;
  border-collapse: collapse;
}

.chat-markdown :deep(th),
.chat-markdown :deep(td) {
  padding: 6px 10px;
  font-size: 13px;
  line-height: 1.6;
  text-align: left;
  border: 1px solid rgba(15, 23, 42, 0.1);
}

.chat-markdown :deep(th) {
  font-weight: 600;
  color: #0f172a;
  background: #f8fafc;
}

/* 修改建议卡片 ------------------------------------------------------------ */
.suggestion-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.chat-markdown + .suggestion-list {
  padding-top: 12px;
  margin-top: 12px;
  border-top: 1px dashed rgba(15, 23, 42, 0.1);
}

.suggestion-list-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.5;
  color: var(--accent-ink);
}

.suggestion-list-icon {
  font-size: 13px;
  line-height: 1;
}

.suggestion-list-hint {
  font-size: 12px;
  font-weight: 400;
  color: #64748b;
}

.suggestion-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 12px 13px;
  background: #f7fbfb;
  border: 1px solid rgba(var(--accent-rgb), 0.18);
  border-left: 3px solid rgba(var(--accent-rgb), 0.55);
  border-radius: 12px;
}

.suggestion-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.suggestion-qid {
  display: inline-flex;
  align-items: center;
  min-height: 24px;
  padding: 2px 9px;
  font-size: 13px;
  font-weight: 700;
  line-height: 1.4;
  color: var(--accent-ink);
  background: rgba(var(--accent-rgb), 0.1);
  border-radius: 999px;
}

.suggestion-tag {
  font-size: 12px;
  line-height: 1.4;
  color: #64748b;
}

.suggestion-reason {
  margin: 0;
  font-size: 13px;
  line-height: 1.7;
  color: #334155;
  overflow-wrap: anywhere;
}

.suggestion-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.suggestion-label {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  color: #475569;
}

.suggestion-text {
  max-height: 140px;
  padding: 8px 10px;
  margin: 0;
  overflow-x: hidden;
  overflow-y: auto;
  font-family: inherit;
  font-size: 13px;
  line-height: 1.7;
  color: #0f172a;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
  background: #ffffff;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 9px;
  scrollbar-width: thin;
  scrollbar-color: rgba(100, 116, 139, 0.36) transparent;
}

.suggestion-text:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

.suggestion-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 1px;
}

.suggestion-applied {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.55;
  color: var(--accent-ink);
  overflow-wrap: anywhere;
}

.suggestion-applied-mark {
  flex: none;
  font-weight: 700;
}

.suggestion-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.suggestion-meta-chip {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  min-height: 22px;
  padding: 1px 8px;
  overflow-wrap: anywhere;
  font-size: 12px;
  line-height: 1.45;
  color: #475569;
  background: rgba(15, 23, 42, 0.04);
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 999px;
}

/* 本次回复的通用设置修改摘要（edits 不持久化，仅实时回复展示） ----------------- */
.assistant-edits {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
  padding: 9px 11px;
  margin-top: 10px;
  background: rgba(247, 251, 251, 0.9);
  border: 1px dashed rgba(var(--accent-rgb), 0.3);
  border-radius: 11px;
}

.chat-markdown + .assistant-edits,
.suggestion-list + .assistant-edits {
  margin-top: 12px;
}

.assistant-edits-title {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 12.5px;
  font-weight: 700;
  line-height: 1.5;
  color: var(--accent-ink);
}

.assistant-edits-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding-left: 18px;
  margin: 0;
  list-style: disc;
}

.assistant-edits-item {
  font-size: 12.5px;
  line-height: 1.6;
  color: #334155;
  overflow-wrap: anywhere;
}

/* 附件 chips + 附件按钮 ---------------------------------------------------- */
.composer-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.assistant-attachment-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  min-height: 28px;
  padding: 2px 4px 2px 7px;
  font-size: 12.5px;
  line-height: 1.4;
  color: #1e293b;
  background: #ffffff;
  border: 1px solid rgba(var(--accent-rgb), 0.22);
  border-radius: 999px;
}

.assistant-attachment-kind {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 18px;
  height: 18px;
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
  color: var(--accent-ink);
  background: rgba(var(--accent-rgb), 0.1);
  border-radius: 6px;
}

.assistant-attachment-name {
  min-width: 0;
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.assistant-attachment-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 20px;
  height: 20px;
  padding: 0;
  font-size: 14px;
  line-height: 1;
  color: #64748b;
  cursor: pointer;
  background: transparent;
  border: 0;
  border-radius: 50%;
  transition:
    background-color 0.14s ease,
    color 0.14s ease;
}

.assistant-attachment-remove:hover:not(:disabled) {
  color: #b91c1c;
  background: rgba(220, 38, 38, 0.09);
}

.assistant-attachment-remove:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

.assistant-attachment-remove:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.assistant-attach-input {
  display: none;
}

.assistant-attach-button {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: none;
  height: 30px;
  padding: 0 9px;
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  color: var(--accent-ink);
  cursor: pointer;
  background: rgba(var(--accent-rgb), 0.07);
  border: 1px solid rgba(var(--accent-rgb), 0.18);
  border-radius: 9px;
  transition:
    background-color 0.15s ease,
    border-color 0.15s ease;
}

.assistant-attach-button:hover:not(:disabled) {
  background: rgba(var(--accent-rgb), 0.13);
  border-color: rgba(var(--accent-rgb), 0.34);
}

.assistant-attach-button:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.assistant-attach-button:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.chat-error--attach {
  margin-bottom: 0;
}

/* 思考中 ------------------------------------------------------------------ */
.chat-thinking {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  max-width: 860px;
  padding: 2px 2px 6px;
  margin: 0 auto;
  font-size: 13px;
  line-height: 1.5;
  color: #475569;
}

.thinking-dots {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}

.thinking-dots i {
  width: 5px;
  height: 5px;
  background: var(--accent);
  border-radius: 50%;
  opacity: 0.35;
  animation: chat-dot 1.1s infinite ease-in-out;
}

.thinking-dots i:nth-child(2) {
  animation-delay: 0.15s;
}

.thinking-dots i:nth-child(3) {
  animation-delay: 0.3s;
}

@keyframes chat-dot {
  0%,
  80%,
  100% {
    opacity: 0.3;
    transform: translateY(0);
  }
  40% {
    opacity: 1;
    transform: translateY(-2px);
  }
}

/* 错误提示 ---------------------------------------------------------------- */
.chat-error {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  font-size: 13px;
  line-height: 1.55;
  color: #b91c1c;
  background: #fef2f2;
  border: 1px solid #fecaca;
  border-radius: 11px;
}

.chat-error--load {
  width: 100%;
  max-width: 640px;
  margin: 20px auto 0;
}

.chat-error-text {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  min-width: 0;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.chat-error-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 17px;
  height: 17px;
  margin-top: 1px;
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
  color: #ffffff;
  background: #dc2626;
  border-radius: 50%;
}

.chat-error-actions {
  display: flex;
  justify-content: flex-end;
}

/* 暂停 / 待续提示 + 停止按钮（Round 10） ----------------------------------- */
.chat-paused {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 9px 11px;
  font-size: 12.5px;
  line-height: 1.5;
  color: #92400e;
  background: #fffbeb;
  border: 1px solid rgba(180, 83, 9, 0.24);
  border-radius: 11px;
}

.chat-paused-main {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  min-width: 0;
}

.chat-paused-icon {
  flex: none;
  font-size: 13px;
  line-height: 1.45;
}

.chat-paused-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.chat-paused-text {
  font-weight: 600;
  overflow-wrap: anywhere;
}

.chat-paused-note {
  font-size: 12px;
  font-weight: 400;
  line-height: 1.5;
  color: #b45309;
  overflow-wrap: anywhere;
}

.chat-paused-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 6px;
}

.chat-resume-btn,
.chat-discard-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 28px;
  padding: 3px 11px;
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

.chat-resume-btn {
  color: #ffffff;
  background: var(--accent, #0e7a7c);
  border: 1px solid transparent;
}

.chat-resume-btn:hover:not(:disabled) {
  filter: brightness(1.06);
}

.chat-discard-btn {
  color: #475569;
  background: #ffffff;
  border: 1px solid rgba(15, 23, 42, 0.14);
}

.chat-discard-btn:hover:not(:disabled) {
  color: #b91c1c;
  background: #fef2f2;
  border-color: rgba(185, 28, 28, 0.28);
}

.chat-stop-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  min-height: 30px;
  padding: 0 11px;
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1;
  color: #b45309;
  cursor: pointer;
  background: #fffbeb;
  border: 1px solid rgba(180, 83, 9, 0.32);
  border-radius: 9px;
  transition:
    background-color 0.15s ease,
    border-color 0.15s ease;
}

.chat-stop-btn:hover:not(:disabled) {
  background: #fef3c7;
  border-color: rgba(180, 83, 9, 0.5);
}

.chat-resume-btn:focus-visible,
.chat-discard-btn:focus-visible,
.chat-stop-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.chat-resume-btn:disabled,
.chat-discard-btn:disabled,
.chat-stop-btn:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

/* 输入区 ------------------------------------------------------------------ */
.chat-composer {
  position: relative;
  display: flex;
  flex: none;
  flex-direction: column;
  padding: 10px 16px 12px;
  background: rgba(247, 251, 251, 0.9);
  border-top: 1px solid rgba(15, 23, 42, 0.06);
}

/* 第十四轮：拖拽文件/图片到聊天框（整块阅卷助手面板均可接收，松开即挂为附件）。 */
.composer-drop-overlay {
  position: absolute;
  inset: 6px 12px;
  z-index: 6;
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  font-weight: 650;
  color: var(--accent-ink, #0f5661);
  pointer-events: none;
  background: rgba(240, 253, 250, 0.94);
  border: 1.5px dashed rgba(var(--accent-rgb, 15, 139, 141), 0.62);
  border-radius: 14px;
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.08);
}

.composer-drop-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  font-size: 16px;
  font-weight: 700;
  line-height: 1;
  color: #fff;
  background: var(--accent, #0f8b8d);
  border-radius: 50%;
}

.rubric-chat-panel.is-dragging .chat-scroll {
  pointer-events: none;
}

.composer-inner {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  max-width: 860px;
  min-width: 0;
  margin: 0 auto;
}

.composer-input {
  width: 100%;
  min-height: 82px;
  max-height: 160px;
  padding: 10px 12px;
  overflow-y: auto;
  font-family: inherit;
  font-size: 14px;
  line-height: 1.65;
  color: #0f172a;
  resize: none;
  background: #ffffff;
  border: 1px solid rgba(15, 23, 42, 0.12);
  border-radius: 14px;
  scrollbar-width: thin;
  transition:
    border-color 0.15s ease,
    box-shadow 0.15s ease;
}

.composer-input::placeholder {
  color: #64748b;
}

.composer-input:focus {
  border-color: rgba(var(--accent-rgb), 0.55);
  outline: none;
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb), 0.14);
}

.composer-input:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.composer-input:disabled {
  color: #475569;
  cursor: not-allowed;
  background: #f1f5f9;
  border-color: rgba(15, 23, 42, 0.08);
  box-shadow: none;
}

.composer-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.composer-hint {
  font-size: 12px;
  line-height: 1.5;
  color: #64748b;
}

.composer-count {
  margin-left: auto;
  font-size: 12px;
  line-height: 1.5;
  color: #64748b;
  font-variant-numeric: tabular-nums;
}

.composer-count.is-near-limit {
  font-weight: 600;
  color: #b45309;
}

.composer-send {
  flex: none;
}

/* Naive UI 按钮的键盘焦点（Windows/Linux 下可见；全局 macOS 规则仍生效） */
.rubric-chat-panel :deep(.n-button:focus-visible) {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

/* 宽主栏（900–1100px）：更舒展的标题、空态三列起始问题、更宽的消息列 ------- */
@container rubric-chat (min-width: 760px) {
  .chat-head {
    gap: 16px;
    padding: 18px 22px 16px;
  }

  .chat-title-row {
    gap: 13px;
  }

  .chat-title-text {
    gap: 5px;
  }

  .chat-mark {
    width: 38px;
    height: 38px;
    border-radius: 12px;
  }

  .chat-title {
    font-size: 18px;
  }

  .chat-auto-pill {
    display: inline-flex;
  }

  .chat-scroll {
    gap: 18px;
    padding: 24px 24px 14px;
  }

  .chat-empty {
    gap: 30px;
    padding: 24px 12px;
  }

  .empty-hero {
    gap: 10px;
    max-width: 800px;
  }

  .empty-mark {
    width: 68px;
    height: 68px;
    margin-bottom: 6px;
    border-radius: 20px;
  }

  .empty-title {
    font-size: 21px;
  }

  .empty-desc {
    max-width: 760px;
    font-size: 14px;
  }

  .empty-starters {
    max-width: 860px;
  }

  .empty-starter-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
  }

  .starter-chip {
    align-items: flex-start;
    min-height: 60px;
    padding: 11px 13px;
    font-size: 13px;
    line-height: 1.6;
    border-radius: 12px;
  }

  .starter-arrow {
    margin-top: 2px;
  }

  .chat-messages {
    gap: 18px;
  }

  .chat-message--user {
    max-width: 78%;
  }

  .user-bubble {
    padding: 10px 14px;
    font-size: 14px;
  }

  .assistant-bubble {
    padding: 15px 18px;
    border-radius: 18px 18px 18px 5px;
  }

  .chat-markdown {
    font-size: 14px;
  }

  .chat-markdown :deep(h1),
  .chat-markdown :deep(h2),
  .chat-markdown :deep(h3),
  .chat-markdown :deep(h4) {
    font-size: 15px;
  }

  .chat-markdown :deep(pre) {
    font-size: 13px;
  }

  .chat-markdown :deep(code) {
    font-size: 13px;
  }

  .chat-markdown :deep(th),
  .chat-markdown :deep(td) {
    font-size: 13.5px;
  }

  .suggestion-list {
    gap: 12px;
  }

  .suggestion-card {
    gap: 9px;
    padding: 13px 15px;
    border-radius: 13px;
  }

  .suggestion-reason {
    font-size: 13.5px;
  }

  .suggestion-text {
    max-height: 168px;
    padding: 9px 11px;
    font-size: 13.5px;
  }

  .suggestion-foot {
    gap: 10px;
  }

  .chat-thinking {
    font-size: 13.5px;
  }

  .chat-error--load {
    margin-top: 28px;
  }

  .chat-composer {
    padding: 12px 24px 16px;
  }

  .composer-inner {
    gap: 10px;
  }

  .composer-input {
    min-height: 92px;
    padding: 11px 13px;
    font-size: 14px;
  }

  .composer-hint,
  .composer-count {
    font-size: 12px;
  }
}

/* 窄主栏（约 520–600px）：收紧留白，保证空态与输入区完整可见 ---------------- */
@container rubric-chat (max-width: 600px) {
  .chat-head {
    gap: 10px;
    padding: 12px 14px 10px;
  }

  .chat-title-row {
    gap: 9px;
  }

  .chat-mark {
    width: 32px;
    height: 32px;
    border-radius: 10px;
  }

  .chat-title {
    font-size: 17px;
  }

  .chat-scroll {
    gap: 12px;
    padding: 14px 12px 8px;
  }

  .chat-empty {
    gap: 12px;
    padding: 8px 4px;
  }

  .empty-hero {
    gap: 4px;
  }

  .empty-mark {
    width: 48px;
    height: 48px;
    margin-bottom: 0;
    border-radius: 14px;
  }

  .empty-title {
    font-size: 18px;
  }

  .empty-desc {
    font-size: 13px;
    line-height: 1.65;
  }

  .empty-starters {
    gap: 6px;
  }

  .starter-chip {
    min-height: 36px;
    padding: 7px 11px;
  }

  .chat-messages {
    gap: 14px;
  }

  .assistant-bubble {
    padding: 11px 12px;
    border-radius: 14px 14px 14px 4px;
  }

  .user-bubble {
    padding: 8px 12px;
    border-radius: 14px 14px 4px 14px;
  }

  .chat-markdown {
    font-size: 13.5px;
    line-height: 1.7;
  }

  .suggestion-card {
    padding: 10px 11px;
    gap: 7px;
  }

  .suggestion-text {
    max-height: 128px;
    padding: 7px 9px;
  }

  .chat-composer {
    padding: 8px 12px 10px;
  }

  .composer-inner {
    gap: 7px;
  }

  .composer-input {
    min-height: 76px;
    padding: 9px 11px;
    border-radius: 12px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .starter-chip,
  .starter-arrow,
  .composer-input,
  .chat-resume-btn,
  .chat-discard-btn,
  .chat-stop-btn {
    transition: none;
  }

  .thinking-dots i {
    animation: none;
    opacity: 0.7;
  }
}
</style>
