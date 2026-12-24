<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { NButton, NInput, NTag, useMessage } from 'naive-ui';
import MarkdownRenderer from '@/components/MarkdownRenderer.vue';
import ModelPicker from '@/components/models/ModelPicker.vue';
import { useProjectsStore } from '@/stores/projects';
import { useWenyanStore } from '@/stores/wenyan';

interface ToolStepView {
  id: string;
  action: string;
  riskLevel: 'read' | 'write' | 'destructive';
  args: Record<string, unknown>;
  status: 'running' | 'done' | 'error' | 'awaiting_approval' | 'rejected';
  summary: string;
  deepLinks?: Array<{ label: string; uri: string }>;
}

interface PendingApprovalView {
  id: string;
  action: string;
  args: Record<string, unknown>;
  summary: string;
  resolved?: 'approved' | 'rejected';
}

interface AgentMessage {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  toolSteps: ToolStepView[];
  pendingApproval: PendingApprovalView | null;
  attachments: Array<{ name: string; filePath?: string }>;
  createdAt: string;
}

interface PendingAttachment {
  name: string;
  filePath?: string;
  mimeType?: string;
  dataUrl?: string;
  text?: string;
}

const props = withDefaults(
  defineProps<{
    projectId: string;
    sessionId?: string;
    compact?: boolean;
  }>(),
  {
    sessionId: '',
    compact: false,
  },
);

const emit = defineEmits<{
  (e: 'session-created', sessionId: string): void;
  (e: 'updated'): void;
}>();

const router = useRouter();
const message = useMessage();
const projectsStore = useProjectsStore();
const wenyanStore = useWenyanStore();

const localSessionId = ref(props.sessionId);
const messages = ref<AgentMessage[]>([]);
const liveSteps = ref<ToolStepView[]>([]);
const inputText = ref('');
const sending = ref(false);
const resolvingApprovalId = ref('');
const pendingAttachments = ref<PendingAttachment[]>([]);
const dragActive = ref(false);
const listRef = ref<HTMLElement | null>(null);
const fileInputRef = ref<HTMLInputElement | null>(null);

const effectiveSessionId = computed(() => props.sessionId || localSessionId.value);

const quickPrompts = [
  '检查当前项目进度，告诉我下一步该做什么',
  '根据当前已批改结果，帮我做一份讲评课错因聚类与讲评提纲',
  '帮我导出本项目的按班横向 A4 成绩与失分反馈表 PDF（仅显示学号）',
  '帮我核对名册匹配情况，并梳理当前项目的题目与评分细则',
];

async function scrollToBottom(): Promise<void> {
  await nextTick();
  if (listRef.value) {
    listRef.value.scrollTop = listRef.value.scrollHeight;
  }
}

async function ensureSessionAndLoad(): Promise<void> {
  if (!props.projectId) {
    messages.value = [];
    return;
  }
  let sid = props.sessionId || localSessionId.value;
  if (!sid) {
    const sessions = await window.neuromark.agent.listSessions(props.projectId);
    if (sessions.length) {
      sid = sessions[0].id;
    } else {
      const created = await window.neuromark.agent.createSession(props.projectId, '新对话');
      sid = created.id;
      emit('session-created', sid);
    }
    localSessionId.value = sid;
  }
  messages.value = await window.neuromark.agent.listMessages(sid);
  await scrollToBottom();
}

watch(
  () => [props.projectId, props.sessionId] as const,
  ([nextPid, nextSid], prev) => {
    const prevPid = prev?.[0];
    if (nextPid !== prevPid) {
      localSessionId.value = nextSid || '';
    } else if (nextSid) {
      localSessionId.value = nextSid;
    }
    void ensureSessionAndLoad();
  },
  { immediate: true },
);

let unsubscribeEvent: (() => void) | null = null;

onMounted(() => {
  unsubscribeEvent = window.neuromark.agent.onEvent((event: any) => {
    if (!event || event.sessionId !== effectiveSessionId.value) return;
    if (event.type === 'step' && event.step) {
      const idx = liveSteps.value.findIndex((s) => s.id === event.step.id);
      if (idx >= 0) {
        liveSteps.value.splice(idx, 1, event.step);
      } else {
        liveSteps.value.push(event.step);
      }
      void scrollToBottom();
    }
  });
});

onBeforeUnmount(() => {
  unsubscribeEvent?.();
});

async function addFiles(fileList: FileList | File[]): Promise<void> {
  const files = Array.from(fileList);
  for (const file of files) {
    if (pendingAttachments.value.length >= 8) {
      message.warning('一次最多附带 8 个文件。');
      break;
    }
    const filePath = window.neuromark.app.getPathForFile?.(file) || undefined;
    const item: PendingAttachment = {
      name: file.name,
      filePath,
      mimeType: file.type || 'application/octet-stream',
    };
    if (file.type.startsWith('image/') && file.size <= 4 * 1024 * 1024) {
      item.dataUrl = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => resolve('');
        reader.readAsDataURL(file);
      });
    } else if (!filePath && /\.(txt|md|json|csv)$/i.test(file.name) && file.size <= 250_000) {
      item.text = await file.text().catch(() => '');
    }
    pendingAttachments.value.push(item);
  }
}

function handleFilePick(event: Event): void {
  const input = event.target as HTMLInputElement | null;
  if (input?.files?.length) {
    void addFiles(input.files);
    input.value = '';
  }
}

function handleDrop(event: DragEvent): void {
  dragActive.value = false;
  if (sending.value) return;
  const files = event.dataTransfer?.files;
  if (files?.length) {
    void addFiles(files);
  }
}

function handlePaste(event: ClipboardEvent): void {
  if (sending.value) return;
  const dt = event.clipboardData;
  if (!dt) return;
  const files: File[] = [];
  if (dt.files && dt.files.length > 0) {
    for (const f of Array.from(dt.files)) {
      files.push(f);
    }
  } else if (dt.items && dt.items.length > 0) {
    for (const item of Array.from(dt.items)) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
  }
  if (files.length > 0) {
    event.preventDefault();
    void addFiles(files);
  }
}

function removeAttachment(idx: number): void {
  pendingAttachments.value.splice(idx, 1);
}

function openDeepLink(uri: string): void {
  if (!uri.startsWith('gradeflow://')) return;
  try {
    const parsed = new URL(uri);
    const host = parsed.hostname;
    const pathname = parsed.pathname.replace(/^\/+/, '');
    const routePath = pathname ? `/${host}/${pathname}` : `/${host}`;
    const query: Record<string, string> = {};
    parsed.searchParams.forEach((v, k) => {
      query[k] = v;
    });
    void router.push({ path: routePath, query });
  } catch {
    // ignore
  }
}

async function handleSend(customPrompt?: string): Promise<void> {
  if (!props.projectId || sending.value) return;
  const text = (customPrompt ?? inputText.value).trim();
  if (!text && !pendingAttachments.value.length) return;

  let sid = effectiveSessionId.value;
  if (!sid) {
    const created = await window.neuromark.agent.createSession(props.projectId, '新对话');
    sid = created.id;
    localSessionId.value = sid;
    emit('session-created', sid);
  }

  // 彻底去除 Vue 3 响应式 Proxy，避免 Electron IPC Structured Clone 报 "An object could not be cloned"
  const rawAttachments: PendingAttachment[] = pendingAttachments.value.map((a) => ({
    name: String(a.name ?? ''),
    ...(a.filePath ? { filePath: String(a.filePath) } : {}),
    ...(a.mimeType ? { mimeType: String(a.mimeType).slice(0, 240) } : {}),
    ...(a.dataUrl ? { dataUrl: String(a.dataUrl) } : {}),
    ...(a.text !== undefined ? { text: String(a.text) } : {}),
  }));
  const prevInput = inputText.value;
  if (!customPrompt) inputText.value = '';
  pendingAttachments.value = [];
  liveSteps.value = [];
  sending.value = true;

  // Optimistic user bubble
  const optimisticId = `local_${Date.now()}`;
  messages.value.push({
    id: optimisticId,
    sessionId: sid,
    role: 'user',
    content: text || '（已附带文件，请帮我处理）',
    toolSteps: [],
    pendingApproval: null,
    attachments: rawAttachments.map((a) => ({ name: a.name, filePath: a.filePath })),
    createdAt: new Date().toISOString(),
  });
  await scrollToBottom();

  try {
    await window.neuromark.agent.send({
      sessionId: sid,
      projectId: props.projectId,
      content: text || '请读取我附带的文件，并告诉我如何配置或下一步操作。',
      attachments: rawAttachments,
    });
    messages.value = await window.neuromark.agent.listMessages(sid);
    void projectsStore.loadProjectDetail(props.projectId).catch(() => undefined);
    void wenyanStore.load(props.projectId).catch(() => undefined);
    emit('updated');
  } catch (err) {
    // 发送失败时恢复输入框与附件，避免老师重复选择文件
    messages.value = messages.value.filter((m) => m.id !== optimisticId);
    if (!customPrompt && !inputText.value) {
      inputText.value = prevInput;
    }
    if (!pendingAttachments.value.length && rawAttachments.length) {
      pendingAttachments.value = rawAttachments;
    }
    message.error(err instanceof Error ? err.message : '阅卷助手调用失败');
  } finally {
    sending.value = false;
    liveSteps.value = [];
    await scrollToBottom();
  }
}

async function handleAbort(): Promise<void> {
  if (!effectiveSessionId.value) return;
  await window.neuromark.agent.abort(effectiveSessionId.value);
}

async function handleApproval(
  msg: AgentMessage,
  approved: boolean,
): Promise<void> {
  if (!msg.pendingApproval || resolvingApprovalId.value) return;
  resolvingApprovalId.value = msg.pendingApproval.id;
  try {
    await window.neuromark.agent.resolveApproval({
      sessionId: msg.sessionId,
      messageId: msg.id,
      approvalId: msg.pendingApproval.id,
      approved,
    });
    messages.value = await window.neuromark.agent.listMessages(msg.sessionId);
    void projectsStore.loadProjects().catch(() => undefined);
    void projectsStore.loadProjectDetail(props.projectId).catch(() => undefined);
    void wenyanStore.load(props.projectId).catch(() => undefined);
    emit('updated');
    await scrollToBottom();
  } catch (err) {
    message.error(err instanceof Error ? err.message : '执行确认操作失败');
  } finally {
    resolvingApprovalId.value = '';
  }
}

function handleTextareaKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void handleSend();
  }
}

function stepIcon(status: ToolStepView['status']): string {
  switch (status) {
    case 'done':
      return '✓';
    case 'error':
      return '✗';
    case 'awaiting_approval':
      return '⚠';
    case 'rejected':
      return '⊘';
    default:
      return '⋯';
  }
}
</script>

<template>
  <div
    class="agent-chat"
    :class="{ 'is-compact': compact, 'is-dragging': dragActive }"
    @dragover.prevent="dragActive = true"
    @dragleave.self="dragActive = false"
    @drop.prevent="handleDrop"
  >
    <div v-if="dragActive" class="agent-drop-overlay">
      松开即可添加任意文件给阅卷助手处理
    </div>

    <div ref="listRef" class="agent-messages">
      <div v-if="!messages.length && !sending" class="agent-welcome">
        <div class="agent-welcome-title">全权限 AI 阅卷助手</div>
        <p class="agent-welcome-sub">
          直接拖入试卷答案（DOCX/PDF）、名册（XLSX/CSV）或告诉我你想做什么，我会帮你自动配置，并在需要你动手框选或复核时提供直达入口。
        </p>
        <div class="agent-quick-grid">
          <button
            v-for="prompt in quickPrompts"
            :key="prompt"
            type="button"
            class="agent-quick-chip"
            @click="handleSend(prompt)"
          >
            {{ prompt }}
          </button>
        </div>
      </div>

      <article
        v-for="msg in messages"
        :key="msg.id"
        class="agent-msg"
        :class="`is-${msg.role}`"
      >
        <div v-if="msg.attachments?.length" class="agent-att-row">
          <n-tag
            v-for="(att, i) in msg.attachments"
            :key="i"
            size="small"
            round
            :bordered="false"
            type="info"
          >
            📎 {{ att.name }}
          </n-tag>
        </div>

        <details
          v-if="msg.toolSteps?.length"
          class="agent-tools-box"
          :open="msg.toolSteps.some((s) => s.status === 'error' || s.status === 'awaiting_approval')"
        >
          <summary class="agent-tools-summary">
            已调用 {{ msg.toolSteps.length }} 项工具
          </summary>
          <div class="agent-tools-list">
            <div
              v-for="step in msg.toolSteps"
              :key="step.id"
              class="agent-tool-item"
              :class="`is-${step.status}`"
            >
              <span class="agent-tool-icon">{{ stepIcon(step.status) }}</span>
              <div class="agent-tool-body">
                <div class="agent-tool-head">
                  <code>{{ step.action }}</code>
                  <span>{{ step.summary }}</span>
                </div>
                <details
                  v-if="step.args && Object.keys(step.args).length"
                  class="agent-tool-args"
                >
                  <summary>查看参数</summary>
                  <pre>{{ JSON.stringify(step.args, null, 2) }}</pre>
                </details>
                <div v-if="step.deepLinks?.length" class="agent-tool-links">
                  <button
                    v-for="link in step.deepLinks"
                    :key="link.uri"
                    type="button"
                    class="agent-link-pill"
                    @click="openDeepLink(link.uri)"
                  >
                    {{ link.label }} →
                  </button>
                </div>
              </div>
            </div>
          </div>
        </details>

        <div class="agent-bubble">
          <MarkdownRenderer v-if="msg.role === 'assistant'" :source="msg.content" />
          <div v-else class="agent-user-text">{{ msg.content }}</div>
        </div>

        <!-- 危险操作二次确认门禁卡片 -->
        <div
          v-if="msg.pendingApproval"
          class="agent-approval-card"
          :class="{ 'is-resolved': Boolean(msg.pendingApproval.resolved) }"
        >
          <div class="agent-approval-head">
            <n-tag size="small" type="error" :bordered="false">危险操作需二次确认</n-tag>
            <code>{{ msg.pendingApproval.action }}</code>
          </div>
          <p class="agent-approval-desc">{{ msg.pendingApproval.summary }}</p>
          <div
            v-if="!msg.pendingApproval.resolved"
            class="agent-approval-actions"
          >
            <n-button
              size="small"
              type="error"
              :loading="resolvingApprovalId === msg.pendingApproval.id"
              @click="handleApproval(msg, true)"
            >
              确认执行
            </n-button>
            <n-button
              size="small"
              secondary
              :disabled="Boolean(resolvingApprovalId)"
              @click="handleApproval(msg, false)"
            >
              取消
            </n-button>
          </div>
          <div v-else class="agent-approval-done">
            {{ msg.pendingApproval.resolved === 'approved' ? '已确认执行' : '已取消' }}
          </div>
        </div>
      </article>

      <!-- 实时工具执行进度 -->
      <div v-if="sending" class="agent-live-box">
        <div class="agent-live-title">阅卷助手正在处理…</div>
        <div v-for="step in liveSteps" :key="step.id" class="agent-tool-item" :class="`is-${step.status}`">
          <span class="agent-tool-icon">{{ stepIcon(step.status) }}</span>
          <div class="agent-tool-body">
            <code>{{ step.action }}</code>
            <span>{{ step.summary }}</span>
          </div>
        </div>
      </div>
    </div>

    <footer class="agent-composer">
      <div v-if="pendingAttachments.length" class="agent-pending-atts">
        <n-tag
          v-for="(att, idx) in pendingAttachments"
          :key="idx"
          size="small"
          closable
          @close="removeAttachment(idx)"
        >
          📎 {{ att.name }}
        </n-tag>
      </div>

      <n-input
        v-model:value="inputText"
        type="textarea"
        :autosize="{ minRows: compact ? 2 : 3, maxRows: 6 }"
        :disabled="sending"
        placeholder="输入你的需求，或直接粘贴 / 拖入任意文件（Enter 发送，Shift+Enter 换行）"
        @keydown="handleTextareaKeydown"
        @paste="handlePaste"
      />

      <div class="agent-composer-bar">
        <div class="agent-composer-left">
          <input
            ref="fileInputRef"
            type="file"
            multiple
            style="display: none"
            @change="handleFilePick"
          />
          <n-button
            size="small"
            secondary
            :disabled="sending"
            @click="fileInputRef?.click()"
          >
            + 附件
          </n-button>
          <ModelPicker role="rubric_assistant" compact />
        </div>
        <div class="agent-composer-right">
          <n-button
            v-if="sending"
            size="small"
            type="warning"
            secondary
            @click="handleAbort"
          >
            停止
          </n-button>
          <n-button
            v-else
            size="small"
            type="primary"
            :disabled="!inputText.trim() && !pendingAttachments.length"
            @click="handleSend()"
          >
            发送
          </n-button>
        </div>
      </div>
    </footer>
  </div>
</template>

<style scoped>
.agent-chat {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  height: 100%;
  min-height: 0;
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.88);
  border: 1px solid rgba(15, 23, 42, 0.08);
  overflow: hidden;
}

.agent-drop-overlay {
  position: absolute;
  inset: 0;
  z-index: 20;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(14, 122, 124, 0.14);
  backdrop-filter: blur(4px);
  border: 2px dashed var(--accent-bright, #0e7a7c);
  color: var(--accent-ink, #0f5661);
  font-size: 15px;
  font-weight: 700;
}

.agent-messages {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.agent-welcome {
  margin: auto;
  max-width: 560px;
  text-align: center;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 20px 10px;
}

.agent-welcome-title {
  font-size: 18px;
  font-weight: 800;
  color: #0f172a;
}

.agent-welcome-sub {
  margin: 0;
  font-size: 13px;
  line-height: 1.65;
  color: #64748b;
}

.agent-quick-grid {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  margin-top: 6px;
}

.agent-quick-chip {
  padding: 7px 12px;
  border-radius: 999px;
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.22);
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.06);
  color: var(--accent-ink, #0f5661);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.14s ease;
}

.agent-quick-chip:hover {
  background: var(--accent-bright, #0e7a7c);
  color: #ffffff;
}

.agent-msg {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-width: 92%;
}

.agent-msg.is-user {
  align-self: flex-end;
  align-items: flex-end;
}

.agent-msg.is-assistant {
  align-self: flex-start;
  align-items: flex-start;
  width: 100%;
}

.agent-bubble {
  padding: 10px 14px;
  border-radius: 14px;
  font-size: 13.5px;
  line-height: 1.65;
}

.agent-msg.is-user .agent-bubble {
  background: var(--accent-bright, #0e7a7c);
  color: #ffffff;
}

.agent-msg.is-assistant .agent-bubble {
  background: #f8fafc;
  border: 1px solid rgba(15, 23, 42, 0.08);
  color: #0f172a;
  width: 100%;
}

.agent-user-text {
  white-space: pre-wrap;
}

.agent-att-row,
.agent-pending-atts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.agent-tools-box {
  width: 100%;
  border-radius: 10px;
  background: rgba(241, 245, 249, 0.85);
  border: 1px solid rgba(15, 23, 42, 0.08);
  padding: 6px 10px;
  font-size: 12px;
}

.agent-tools-summary {
  cursor: pointer;
  font-weight: 700;
  color: #475569;
}

.agent-tools-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 6px;
}

.agent-tool-item {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  font-size: 12px;
  color: #334155;
}

.agent-tool-item.is-done .agent-tool-icon {
  color: #059669;
  font-weight: 800;
}

.agent-tool-item.is-error .agent-tool-icon {
  color: #dc2626;
  font-weight: 800;
}

.agent-tool-item.is-awaiting_approval .agent-tool-icon {
  color: #d97706;
  font-weight: 800;
}

.agent-tool-body {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.agent-tool-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.agent-tool-links {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.agent-link-pill {
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.3);
  background: #ffffff;
  color: var(--accent-ink, #0f5661);
  font-size: 11.5px;
  font-weight: 700;
  cursor: pointer;
}

.agent-link-pill:hover {
  background: var(--accent-bright, #0e7a7c);
  color: #ffffff;
}

.agent-approval-card {
  width: 100%;
  padding: 12px 14px;
  border-radius: 12px;
  background: rgba(254, 242, 242, 0.92);
  border: 1px solid rgba(239, 68, 68, 0.32);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.agent-approval-card.is-resolved {
  background: rgba(248, 250, 252, 0.9);
  border-color: rgba(148, 163, 184, 0.3);
}

.agent-approval-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.agent-approval-desc {
  margin: 0;
  font-size: 12.5px;
  color: #7f1d1d;
}

.agent-approval-actions {
  display: flex;
  gap: 8px;
}

.agent-approval-done {
  font-size: 12px;
  color: #64748b;
  font-weight: 600;
}

.agent-live-box {
  padding: 10px 12px;
  border-radius: 10px;
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.06);
  border: 1px dashed rgba(var(--accent-rgb, 14, 122, 124), 0.3);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.agent-live-title {
  font-size: 12px;
  font-weight: 700;
  color: var(--accent-ink, #0f5661);
}

.agent-composer {
  padding: 10px 12px;
  border-top: 1px solid rgba(15, 23, 42, 0.08);
  background: rgba(255, 255, 255, 0.96);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.agent-composer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.agent-composer-left,
.agent-composer-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.agent-tool-args {
  margin-top: 4px;
  font-size: 11px;
  color: #64748b;
}

.agent-tool-args summary {
  cursor: pointer;
  user-select: none;
}

.agent-tool-args pre {
  margin: 4px 0 0;
  padding: 6px 8px;
  border-radius: 6px;
  background: rgba(15, 23, 42, 0.05);
  color: #334155;
  font-size: 11px;
  line-height: 1.45;
  max-height: 140px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-all;
}
</style>
