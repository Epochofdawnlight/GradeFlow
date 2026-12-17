<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  watch,
  watchEffect,
} from 'vue';

interface PaperManagerPaper {
  id: string;
  paperCode: string;
  pageCount: number;
}

interface FailedDeletion {
  id: string;
  paperCode: string;
  message: string;
}

const props = defineProps<{
  show: boolean;
  projectId: string;
  papers: PaperManagerPaper[];
}>();

const emit = defineEmits<{
  (event: 'update:show', value: boolean): void;
  (event: 'deleted', ids: string[]): void;
}>();

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'a[href]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

const dialogRef = ref<HTMLElement | null>(null);
const allCheckboxRef = ref<HTMLInputElement | null>(null);
const selectedIds = ref<string[]>([]);
const removedIds = ref<string[]>([]);
const failedItems = ref<FailedDeletion[]>([]);
const confirming = ref(false);
const deleting = ref(false);
const errorMessage = ref('');
const errorTitle = ref('');
const progress = reactive({ current: 0, total: 0 });

/** 关闭/重置时递增，用于丢弃迟到或已失焦的异步结果。 */
let opToken = 0;
let lastActive: HTMLElement | null = null;

const projectMissing = computed(() => !props.projectId);
const displayPapers = computed<PaperManagerPaper[]>(() => {
  const list = Array.isArray(props.papers) ? props.papers : [];
  return list.filter((paper) => !removedIds.value.includes(paper.id));
});
const selectedCount = computed(
  () =>
    displayPapers.value.filter((paper) => selectedIds.value.includes(paper.id))
      .length,
);
const allSelected = computed(
  () =>
    displayPapers.value.length > 0 &&
    displayPapers.value.every((paper) => selectedIds.value.includes(paper.id)),
);
const someSelected = computed(
  () => selectedCount.value > 0 && !allSelected.value,
);
const canDelete = computed(
  () => selectedCount.value > 0 && !deleting.value && !projectMissing.value,
);
const canConfirmDelete = computed(
  () => selectedCount.value > 0 && !deleting.value && !projectMissing.value,
);
const failedMap = computed(() => {
  const map = new Map<string, string>();
  for (const item of failedItems.value) {
    map.set(item.id, item.message);
  }
  return map;
});
const deleteProgressText = computed(
  () =>
    `正在删除 ${Math.min(progress.current, progress.total)} / ${progress.total} 份答卷…`,
);

function isSelected(id: string): boolean {
  return selectedIds.value.includes(id);
}

function errorText(error: unknown, fallback: string): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '';
  const cleaned = raw
    .replace(/^Error invoking remote method '[^']+':\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim();
  return cleaned || fallback;
}

function reset(): void {
  opToken += 1;
  selectedIds.value = [];
  removedIds.value = [];
  failedItems.value = [];
  confirming.value = false;
  deleting.value = false;
  errorMessage.value = '';
  errorTitle.value = '';
  progress.current = 0;
  progress.total = 0;
}

function close(): void {
  if (deleting.value) {
    return;
  }
  emit('update:show', false);
}

function onOverlayClick(): void {
  if (deleting.value) {
    return;
  }
  close();
}

function onCancel(): void {
  if (deleting.value) {
    return;
  }
  close();
}

/** 确认步骤中返回重选；不清空已选答卷，便于调整后再次删除。 */
function backToSelect(): void {
  if (deleting.value) {
    return;
  }
  confirming.value = false;
}

function togglePaper(id: string): void {
  if (deleting.value) {
    return;
  }
  selectedIds.value = selectedIds.value.includes(id)
    ? selectedIds.value.filter((item) => item !== id)
    : [...selectedIds.value, id];
  errorMessage.value = '';
  errorTitle.value = '';
  failedItems.value = [];
}

function toggleAll(): void {
  if (deleting.value) {
    return;
  }
  selectedIds.value = allSelected.value
    ? []
    : displayPapers.value.map((paper) => paper.id);
  errorMessage.value = '';
  errorTitle.value = '';
  failedItems.value = [];
}

function startConfirm(): void {
  if (!canDelete.value || deleting.value) {
    return;
  }
  errorMessage.value = '';
  errorTitle.value = '';
  failedItems.value = [];
  confirming.value = true;
}

async function runDelete(): Promise<void> {
  if (!canConfirmDelete.value || deleting.value) {
    return;
  }
  if (!props.projectId) {
    errorTitle.value = '删除答卷失败';
    errorMessage.value = '缺少项目信息，无法删除答卷。';
    return;
  }
  const targets = displayPapers.value.filter((paper) =>
    selectedIds.value.includes(paper.id),
  );
  if (!targets.length) {
    return;
  }
  const token = opToken;
  errorMessage.value = '';
  errorTitle.value = '';
  failedItems.value = [];
  deleting.value = true;
  confirming.value = true;
  progress.current = 0;
  progress.total = targets.length;
  const removed: string[] = [];
  const failed: FailedDeletion[] = [];
  try {
    for (let index = 0; index < targets.length; index += 1) {
      if (token !== opToken) {
        return;
      }
      const paper = targets[index];
      progress.current = index + 1;
      try {
        await window.neuromark.projects.removePaper(props.projectId, paper.id);
        removed.push(paper.id);
      } catch (error) {
        failed.push({
          id: paper.id,
          paperCode: paper.paperCode,
          message: errorText(error, '删除失败，请重试。'),
        });
      }
    }
    if (token !== opToken) {
      return;
    }

    if (removed.length) {
      removedIds.value = Array.from(new Set([...removedIds.value, ...removed]));
    }

    if (failed.length) {
      const failedText = failed
        .map((item) => `${item.paperCode}（${item.message}）`)
        .join('；');
      failedItems.value = failed;
      selectedIds.value = failed.map((item) => item.id);
      confirming.value = false;
      errorTitle.value = removed.length ? '部分答卷未能删除' : '答卷未能删除';
      errorMessage.value = removed.length
        ? `已删除 ${removed.length} 份答卷；以下 ${failed.length} 份删除失败：${failedText}。`
        : `以下 ${failed.length} 份答卷删除失败：${failedText}。`;
      if (removed.length) {
        emit('deleted', removed);
      }
      return;
    }

    selectedIds.value = [];
    confirming.value = false;
    errorMessage.value = '';
    errorTitle.value = '';
    failedItems.value = [];
    emit('deleted', removed);
    emit('update:show', false);
  } finally {
    if (token === opToken) {
      deleting.value = false;
      progress.current = 0;
      progress.total = 0;
    }
  }
}

function onAfterLeave(): void {
  reset();
}

function onDocumentKeydown(event: KeyboardEvent): void {
  if (!props.show) {
    return;
  }
  if (event.key === 'Escape') {
    if (deleting.value) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    close();
    return;
  }
  if (event.key !== 'Tab') {
    return;
  }
  const root = dialogRef.value;
  if (!root) {
    return;
  }
  const focusables = Array.from(
    root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).filter(
    (element) =>
      element.getClientRects().length > 0 &&
      element.getAttribute('aria-hidden') !== 'true',
  );
  if (!focusables.length) {
    event.preventDefault();
    root.focus();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement as HTMLElement | null;
  if (!active || !root.contains(active)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
    return;
  }
  const activeIndex = focusables.indexOf(active);
  if (event.shiftKey) {
    if (activeIndex <= 0) {
      event.preventDefault();
      last.focus();
    }
  } else if (activeIndex === -1 || activeIndex === focusables.length - 1) {
    event.preventDefault();
    first.focus();
  }
}

watch(
  () => props.show,
  async (visible) => {
    if (visible) {
      reset();
      lastActive =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      await nextTick();
      if (props.show) {
        dialogRef.value?.focus();
      }
    } else {
      opToken += 1;
      const target = lastActive;
      lastActive = null;
      if (target && document.contains(target)) {
        try {
          target.focus();
        } catch {
          // Ignore focus restore failures after the trigger was removed.
        }
      }
    }
  },
  { immediate: true },
);

watch(
  () => props.projectId,
  () => {
    if (props.show) {
      reset();
    }
  },
);

// 父组件刷新答卷列表后，移除已不存在的选择，避免选中幽灵答卷。
watch(
  () => props.papers,
  (list) => {
    if (deleting.value) {
      return;
    }
    const visible = new Set(
      (Array.isArray(list) ? list : [])
        .map((paper) => paper.id)
        .filter((id) => !removedIds.value.includes(id)),
    );
    const next = selectedIds.value.filter((id) => visible.has(id));
    if (next.length !== selectedIds.value.length) {
      selectedIds.value = next;
    }
    if (confirming.value && next.length === 0) {
      confirming.value = false;
    }
  },
  { deep: true },
);

// 选择变化为空时自动退出确认态。
watch(selectedCount, (count) => {
  if (confirming.value && count === 0 && !deleting.value) {
    confirming.value = false;
  }
});

// 原生 indeterminate 只能通过 DOM 属性设置。
watchEffect(() => {
  const checkbox = allCheckboxRef.value;
  if (checkbox) {
    checkbox.indeterminate = someSelected.value;
  }
});

onMounted(() => {
  document.addEventListener('keydown', onDocumentKeydown, true);
});

onBeforeUnmount(() => {
  opToken += 1;
  document.removeEventListener('keydown', onDocumentKeydown, true);
  const target = lastActive;
  lastActive = null;
  if (target && document.contains(target)) {
    try {
      target.focus();
    } catch {
      // Ignore focus restore failures.
    }
  }
});
</script>

<template>
  <Teleport to="body">
    <Transition name="pm-fade" @after-leave="onAfterLeave">
      <div
        v-if="show"
        class="pm-overlay"
        data-testid="paper-manager-overlay"
        @mousedown.self="onOverlayClick"
      >
        <section
          ref="dialogRef"
          class="paper-manager"
          role="dialog"
          aria-modal="true"
          aria-labelledby="paper-manager-title"
          aria-describedby="paper-manager-desc"
          :aria-busy="deleting ? 'true' : 'false'"
          tabindex="-1"
        >
          <header class="pm-head">
            <div class="pm-head-main">
              <div class="pm-eyebrow">
                <span class="pm-eyebrow-dot" aria-hidden="true"></span>
                阅流 · 答卷管理
              </div>
              <h2 id="paper-manager-title" class="pm-title">管理答卷</h2>
              <p id="paper-manager-desc" class="pm-subtitle">
                勾选要移除的答卷；支持全选与批量删除，删除后无法恢复。
              </p>
            </div>
            <button
              type="button"
              class="pm-close"
              aria-label="关闭管理答卷"
              :disabled="deleting"
              @click="close"
            >
              <svg
                viewBox="0 0 24 24"
                width="17"
                height="17"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                aria-hidden="true"
              >
                <path d="M6 6l12 12M18 6 6 18" />
              </svg>
            </button>
          </header>

          <div class="pm-body">
            <div class="pm-note" role="note">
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
                  d="M12 3.5 2.9 19a1 1 0 0 0 .9 1.5h16.4a1 1 0 0 0 .9-1.5L12 3.5Z"
                />
                <path d="M12 9.5v4.4" />
                <path d="M12 17.1h.01" />
              </svg>
              <span>
                删除答卷会同时移除其原卷、批阅结果与框选区域，且不可恢复；有进行中的后台任务时请先停止或等待完成。
              </span>
            </div>

            <div
              v-if="!displayPapers.length"
              class="paper-manager-empty"
              role="status"
            >
              <div class="pm-empty-icon" aria-hidden="true">
                <svg
                  viewBox="0 0 24 24"
                  width="24"
                  height="24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.7"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                >
                  <path
                    d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"
                  />
                  <path d="M14 3v5h5" />
                  <path d="M9 13h6" />
                  <path d="M9 17h4" />
                </svg>
              </div>
              <div class="pm-empty-title">还没有答卷</div>
              <div class="pm-empty-desc">
                先通过“导入答卷”添加图片或
                PDF；导入后可在这里勾选并删除部分答卷。
              </div>
            </div>

            <template v-else>
              <div class="pm-toolbar">
                <label class="pm-all-label">
                  <input
                    ref="allCheckboxRef"
                    type="checkbox"
                    class="paper-manager-all"
                    :checked="allSelected"
                    :disabled="deleting"
                    aria-label="全选"
                    @change="toggleAll"
                  />
                  <span>全选</span>
                </label>
                <div class="paper-manager-count" aria-live="polite">
                  已选 <strong>{{ selectedCount }}</strong> /
                  {{ displayPapers.length }} 份
                </div>
              </div>

              <div class="paper-manager-list" role="list" aria-label="答卷列表">
                <label
                  v-for="(paper, index) in displayPapers"
                  :key="paper.id"
                  class="paper-manager-item"
                  :class="{
                    'is-selected': isSelected(paper.id),
                    'is-failed': failedMap.has(paper.id),
                  }"
                  :data-paper-id="paper.id"
                  :data-paper-code="paper.paperCode"
                  role="listitem"
                >
                  <input
                    type="checkbox"
                    class="paper-manager-check"
                    :checked="isSelected(paper.id)"
                    :disabled="deleting"
                    :aria-label="`选择第 ${index + 1} 份答卷 ${paper.paperCode}`"
                    @change="togglePaper(paper.id)"
                  />
                  <span class="pm-item-index" aria-hidden="true">
                    {{ String(index + 1).padStart(2, '0') }}
                  </span>
                  <span class="pm-item-main">
                    <span class="pm-item-code" :title="paper.paperCode">
                      {{ paper.paperCode }}
                    </span>
                    <span class="pm-item-meta">
                      {{ paper.pageCount }} 页 · 第 {{ index + 1 }} 份答卷
                    </span>
                    <span
                      v-if="failedMap.has(paper.id)"
                      class="paper-manager-item-error"
                    >
                      {{ failedMap.get(paper.id) }}
                    </span>
                  </span>
                  <span
                    v-if="failedMap.has(paper.id)"
                    class="pm-item-badge is-failed"
                  >
                    删除失败
                  </span>
                  <span
                    v-else-if="isSelected(paper.id)"
                    class="pm-item-badge is-selected"
                  >
                    已选
                  </span>
                </label>
              </div>
            </template>
          </div>

          <div v-if="errorMessage" class="paper-manager-error" role="alert">
            <svg
              viewBox="0 0 24 24"
              width="16"
              height="16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.9"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <circle cx="12" cy="12" r="9" />
              <path d="M12 7.5v5.2" />
              <path d="M12 16.4h.01" />
            </svg>
            <div class="pm-error-main">
              <div class="pm-error-title">
                {{ errorTitle || '删除答卷失败' }}
              </div>
              <div class="pm-error-text">{{ errorMessage }}</div>
            </div>
          </div>

          <footer class="pm-foot">
            <div class="pm-foot-status" role="status" aria-live="polite">
              <template v-if="deleting">
                <span class="pm-spinner" aria-hidden="true"></span>
                <span>{{ deleteProgressText }}</span>
              </template>
              <template v-else-if="confirming">
                <span class="pm-confirm-text">
                  即将删除选中的
                  <strong>{{ selectedCount }}</strong> 份答卷，删除后不可恢复。
                </span>
                <button
                  type="button"
                  class="paper-manager-back-btn"
                  :disabled="deleting"
                  @click="backToSelect"
                >
                  返回重选
                </button>
              </template>
              <template v-else-if="projectMissing">
                <span>缺少项目信息，无法删除答卷。</span>
              </template>
              <template v-else>
                <span>
                  已选 <strong>{{ selectedCount }}</strong> 份{{
                    selectedCount
                      ? '，删除后不可恢复'
                      : '；勾选答卷后可批量删除'
                  }}
                </span>
              </template>
            </div>
            <div class="pm-foot-actions">
              <button
                type="button"
                class="paper-manager-cancel-btn"
                :disabled="deleting"
                @click="onCancel"
              >
                取消
              </button>
              <button
                v-if="!confirming"
                type="button"
                class="paper-manager-delete-btn"
                :disabled="!canDelete"
                @click="startConfirm"
              >
                <svg
                  viewBox="0 0 24 24"
                  width="15"
                  height="15"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.9"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M4 7h16" />
                  <path d="M9.5 7V4.8h5V7" />
                  <path
                    d="M6.5 7l.8 12.2a1.6 1.6 0 0 0 1.6 1.5h6.2a1.6 1.6 0 0 0 1.6-1.5L17.5 7"
                  />
                  <path d="M10 11v5.4" />
                  <path d="M14 11v5.4" />
                </svg>
                删除所选
              </button>
              <button
                v-else
                type="button"
                class="paper-manager-confirm-btn"
                :disabled="!canConfirmDelete"
                @click="runDelete"
              >
                <span
                  v-if="deleting"
                  class="pm-spinner"
                  aria-hidden="true"
                ></span>
                <svg
                  v-else
                  viewBox="0 0 24 24"
                  width="15"
                  height="15"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.9"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M4 7h16" />
                  <path d="M9.5 7V4.8h5V7" />
                  <path
                    d="M6.5 7l.8 12.2a1.6 1.6 0 0 0 1.6 1.5h6.2a1.6 1.6 0 0 0 1.6-1.5L17.5 7"
                  />
                  <path d="M10 11v5.4" />
                  <path d="M14 11v5.4" />
                </svg>
                {{ deleting ? '正在删除…' : '确认删除' }}
              </button>
            </div>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.pm-overlay {
  position: fixed;
  inset: 0;
  z-index: 2600;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 24px;
  overflow-y: auto;
  background:
    radial-gradient(
      1050px 500px at 14% 4%,
      rgba(var(--accent-bright-rgb, 15, 139, 141), 0.18),
      transparent 62%
    ),
    radial-gradient(
      900px 460px at 90% 98%,
      rgba(15, 86, 97, 0.2),
      transparent 60%
    ),
    rgba(8, 32, 41, 0.46);
  backdrop-filter: blur(10px) saturate(1.05);
  -webkit-backdrop-filter: blur(10px) saturate(1.05);
}

.paper-manager {
  position: relative;
  display: flex;
  flex-direction: column;
  width: min(680px, 100%);
  max-height: min(840px, calc(100vh - 48px));
  margin: auto;
  overflow: hidden;
  color: var(--text, #163243);
  background: linear-gradient(
    168deg,
    rgba(255, 255, 255, 0.98) 0%,
    rgba(246, 252, 252, 0.97) 58%,
    rgba(240, 249, 249, 0.97) 100%
  );
  border: 1px solid rgba(255, 255, 255, 0.78);
  border-radius: 24px;
  box-shadow:
    0 32px 90px rgba(6, 34, 43, 0.34),
    0 10px 28px rgba(6, 34, 43, 0.16),
    inset 0 1px 0 rgba(255, 255, 255, 0.9);
  outline: none;
}

.paper-manager:focus-visible {
  outline: 2px solid var(--accent-bright, #0f8b8d);
  outline-offset: 3px;
}

.paper-manager :where(button, input):focus-visible {
  outline: 2px solid var(--accent-bright, #0f8b8d);
  outline-offset: 2px;
}

/* ---------- Header ---------- */
.pm-head {
  position: relative;
  display: flex;
  flex: none;
  gap: 16px;
  align-items: flex-start;
  justify-content: space-between;
  padding: 20px 24px 16px;
  overflow: hidden;
  background:
    radial-gradient(
      420px 150px at 0% 0%,
      rgba(var(--accent-bright-rgb, 15, 139, 141), 0.14),
      transparent 70%
    ),
    linear-gradient(180deg, rgba(255, 255, 255, 0.6), rgba(255, 255, 255, 0));
  border-bottom: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.1);
}

.pm-head::after {
  position: absolute;
  top: 0;
  left: 24px;
  width: 58px;
  height: 3px;
  content: '';
  background: linear-gradient(
    90deg,
    var(--accent-bright, #0f8b8d),
    rgba(var(--accent-bright-rgb, 15, 139, 141), 0)
  );
  border-radius: 0 0 999px 999px;
}

.pm-head-main {
  min-width: 0;
}

.pm-eyebrow {
  display: inline-flex;
  gap: 7px;
  align-items: center;
  color: var(--accent-ink, #0f5661);
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.08em;
}

.pm-eyebrow-dot {
  width: 7px;
  height: 7px;
  background: linear-gradient(
    135deg,
    var(--accent-bright, #0f8b8d),
    var(--accent, #0e7a7c)
  );
  border-radius: 999px;
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb, 14, 122, 124), 0.12);
}

.pm-title {
  margin: 6px 0 0;
  color: #0d2c3a;
  font-size: 21px;
  font-weight: 700;
  letter-spacing: 0.01em;
  line-height: 1.3;
}

.pm-subtitle {
  margin: 5px 0 0;
  color: #5b7181;
  font-size: 12.5px;
  line-height: 1.6;
}

.pm-close {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  color: #4e6777;
  cursor: pointer;
  background: rgba(255, 255, 255, 0.72);
  border: 1px solid rgba(119, 152, 173, 0.22);
  border-radius: 11px;
  transition:
    color 0.16s ease,
    background 0.16s ease,
    border-color 0.16s ease,
    transform 0.16s ease;
}

.pm-close:hover:not(:disabled) {
  color: #b42318;
  background: #fff;
  border-color: rgba(180, 35, 24, 0.28);
  transform: translateY(-1px);
}

.pm-close:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

/* ---------- Body ---------- */
.pm-body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 11px;
  min-height: 0;
  padding: 15px 24px 14px;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.pm-body::-webkit-scrollbar,
.paper-manager-list::-webkit-scrollbar {
  width: 8px;
  height: 8px;
}

.pm-body::-webkit-scrollbar-thumb,
.paper-manager-list::-webkit-scrollbar-thumb {
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.22);
  border: 2px solid transparent;
  border-radius: 999px;
  background-clip: padding-box;
}

.pm-body::-webkit-scrollbar-track,
.paper-manager-list::-webkit-scrollbar-track {
  background: transparent;
}

.pm-note {
  display: flex;
  flex: none;
  gap: 7px;
  align-items: flex-start;
  padding: 9px 11px;
  color: #84520f;
  font-size: 12px;
  line-height: 1.6;
  background: #fffaf0;
  border: 1px solid rgba(196, 128, 28, 0.24);
  border-radius: 11px;
}

.pm-note svg {
  flex: none;
  margin-top: 1px;
  color: #c07a1a;
}

/* ---------- Empty ---------- */
.paper-manager-empty {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 5px;
  align-items: center;
  justify-content: center;
  padding: 30px 18px 28px;
  text-align: center;
  background: linear-gradient(
    170deg,
    rgba(var(--accent-bright-rgb, 15, 139, 141), 0.05),
    rgba(255, 255, 255, 0.72) 60%
  );
  border: 1px dashed rgba(119, 152, 173, 0.36);
  border-radius: 16px;
}

.pm-empty-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 52px;
  height: 52px;
  margin-bottom: 4px;
  color: var(--accent, #0e7a7c);
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.075);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.16);
  border-radius: 16px;
}

.pm-empty-title {
  color: #1d3d4c;
  font-size: 14px;
  font-weight: 650;
  line-height: 1.45;
}

.pm-empty-desc {
  max-width: 360px;
  color: #6a7f8d;
  font-size: 12.5px;
  line-height: 1.65;
}

/* ---------- Toolbar / list ---------- */
.pm-toolbar {
  display: flex;
  flex: none;
  gap: 10px;
  align-items: center;
  justify-content: space-between;
  padding: 0 2px;
}

.pm-all-label {
  display: inline-flex;
  gap: 8px;
  align-items: center;
  color: #34505f;
  font-size: 12.5px;
  font-weight: 650;
  cursor: pointer;
  user-select: none;
}

.paper-manager-count {
  color: #5b7181;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.paper-manager-count strong {
  color: var(--accent-ink, #0f5661);
  font-weight: 700;
}

.paper-manager-all,
.paper-manager-check {
  flex: none;
  width: 17px;
  height: 17px;
  margin: 0;
  cursor: pointer;
  accent-color: var(--accent, #0e7a7c);
}

.paper-manager-all:disabled,
.paper-manager-check:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.paper-manager-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
  max-height: min(52vh, 440px);
  padding-right: 4px;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.paper-manager-item {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  padding: 10px 11px;
  cursor: pointer;
  background: rgba(255, 255, 255, 0.86);
  border: 1px solid rgba(119, 152, 173, 0.2);
  border-radius: 13px;
  box-shadow: 0 2px 8px rgba(16, 56, 74, 0.03);
  transition:
    border-color 0.16s ease,
    background 0.16s ease,
    box-shadow 0.16s ease;
}

.paper-manager-item:hover {
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.34);
  box-shadow: 0 5px 14px rgba(var(--accent-rgb, 14, 122, 124), 0.08);
}

.paper-manager-item.is-selected {
  background: linear-gradient(
    150deg,
    rgba(var(--accent-bright-rgb, 15, 139, 141), 0.12),
    rgba(255, 255, 255, 0.97) 66%
  );
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.52);
  box-shadow:
    0 6px 16px rgba(var(--accent-rgb, 14, 122, 124), 0.11),
    inset 0 0 0 1px rgba(var(--accent-bright-rgb, 15, 139, 141), 0.14);
}

.paper-manager-item.is-failed {
  background: #fff7f6;
  border-color: rgba(196, 60, 40, 0.42);
  box-shadow: 0 4px 12px rgba(196, 60, 40, 0.08);
}

.paper-manager-check {
  margin-top: 5px;
}

.pm-item-index {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  margin-top: 1px;
  color: var(--accent-ink, #0f5661);
  font-size: 11px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.085);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.14);
  border-radius: 9px;
}

.paper-manager-item.is-selected .pm-item-index {
  color: #fff;
  background: linear-gradient(
    135deg,
    var(--accent-bright, #0f8b8d),
    var(--accent, #0e7a7c)
  );
  border-color: transparent;
  box-shadow: 0 3px 8px rgba(var(--accent-rgb, 14, 122, 124), 0.26);
}

.pm-item-main {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.pm-item-code {
  overflow: hidden;
  color: #143946;
  font-size: 13px;
  font-weight: 650;
  line-height: 1.45;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pm-item-meta {
  color: #6e8290;
  font-size: 11.5px;
  line-height: 1.5;
}

.paper-manager-item-error {
  margin-top: 2px;
  color: #a1281b;
  font-size: 11.5px;
  font-weight: 550;
  line-height: 1.55;
  word-break: break-word;
}

.pm-item-badge {
  display: inline-flex;
  flex: none;
  align-items: center;
  align-self: center;
  height: 23px;
  padding: 0 8px;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.02em;
  border-radius: 7px;
}

.pm-item-badge.is-selected {
  color: var(--accent-ink, #0f5661);
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.11);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.2);
}

.pm-item-badge.is-failed {
  color: #a1281b;
  background: #fdeceb;
  border: 1px solid rgba(196, 60, 40, 0.24);
}

/* ---------- Error ---------- */
.paper-manager-error {
  display: flex;
  flex: none;
  gap: 8px;
  align-items: flex-start;
  padding: 10px 24px;
  color: #a1281b;
  background: #fff4f2;
  border-top: 1px solid rgba(196, 60, 40, 0.18);
  border-bottom: 1px solid rgba(196, 60, 40, 0.14);
}

.paper-manager-error > svg {
  flex: none;
  margin-top: 2px;
}

.pm-error-main {
  min-width: 0;
}

.pm-error-title {
  color: #8f1f14;
  font-size: 12.5px;
  font-weight: 700;
  line-height: 1.5;
}

.pm-error-text {
  margin-top: 1px;
  font-size: 12px;
  line-height: 1.6;
  word-break: break-word;
}

/* ---------- Footer ---------- */
.pm-foot {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  gap: 10px 16px;
  align-items: center;
  justify-content: space-between;
  padding: 13px 24px 16px;
  background: rgba(255, 255, 255, 0.68);
  border-top: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.1);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
}

.pm-foot-status {
  display: flex;
  flex: 1 1 200px;
  gap: 7px;
  align-items: center;
  min-width: 0;
  color: #5b7181;
  font-size: 12px;
  line-height: 1.5;
}

.pm-foot-status strong {
  color: var(--accent-ink, #0f5661);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.pm-confirm-text {
  color: #7a3a12;
  font-weight: 550;
}

.pm-confirm-text strong {
  color: #a1281b;
}

.paper-manager-back-btn {
  flex: none;
  height: auto;
  padding: 2px 4px;
  margin-left: 4px;
  color: var(--accent-ink, #0f5661);
  font-size: 12px;
  font-weight: 650;
  line-height: 1.4;
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
  background: transparent;
  border: 0;
  border-radius: 6px;
  transition: color 0.16s ease;
}

.paper-manager-back-btn:hover:not(:disabled) {
  color: var(--accent, #0e7a7c);
}

.paper-manager-back-btn:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.pm-foot-actions {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  justify-content: flex-end;
}

.paper-manager-cancel-btn,
.paper-manager-delete-btn,
.paper-manager-confirm-btn {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  justify-content: center;
  height: 37px;
  padding: 0 15px;
  font-size: 13px;
  font-weight: 650;
  white-space: nowrap;
  cursor: pointer;
  border-radius: 11px;
  transition:
    transform 0.16s ease,
    box-shadow 0.16s ease,
    background 0.16s ease,
    border-color 0.16s ease,
    color 0.16s ease;
}

.paper-manager-cancel-btn {
  color: #4c6474;
  background: rgba(255, 255, 255, 0.86);
  border: 1px solid rgba(119, 152, 173, 0.28);
}

.paper-manager-cancel-btn:hover:not(:disabled) {
  color: #23404f;
  background: #fff;
  border-color: rgba(119, 152, 173, 0.46);
}

.paper-manager-delete-btn {
  color: #b42318;
  background: rgba(255, 255, 255, 0.92);
  border: 1px solid rgba(180, 35, 24, 0.32);
  box-shadow: 0 4px 12px rgba(180, 35, 24, 0.08);
}

.paper-manager-delete-btn:hover:not(:disabled) {
  background: #fff5f4;
  border-color: rgba(180, 35, 24, 0.52);
  box-shadow: 0 7px 18px rgba(180, 35, 24, 0.14);
  transform: translateY(-1px);
}

.paper-manager-confirm-btn {
  min-width: 112px;
  color: #fff;
  background: linear-gradient(135deg, #e2603f 0%, #c2412c 100%);
  border: 1px solid transparent;
  box-shadow:
    0 9px 22px rgba(194, 65, 44, 0.3),
    inset 0 1px 0 rgba(255, 255, 255, 0.22);
}

.paper-manager-confirm-btn:hover:not(:disabled) {
  box-shadow:
    0 12px 28px rgba(194, 65, 44, 0.36),
    inset 0 1px 0 rgba(255, 255, 255, 0.26);
  transform: translateY(-1px);
}

.paper-manager-cancel-btn:active:not(:disabled),
.paper-manager-delete-btn:active:not(:disabled),
.paper-manager-confirm-btn:active:not(:disabled) {
  transform: translateY(0);
}

.paper-manager-cancel-btn:disabled,
.paper-manager-delete-btn:disabled,
.paper-manager-confirm-btn:disabled {
  cursor: not-allowed;
  opacity: 0.52;
  box-shadow: none;
  transform: none;
}

.pm-spinner {
  display: inline-block;
  flex: none;
  width: 14px;
  height: 14px;
  border: 2px solid rgba(255, 255, 255, 0.42);
  border-top-color: #fff;
  border-radius: 999px;
  animation: pm-spin 0.72s linear infinite;
}

@keyframes pm-spin {
  to {
    transform: rotate(360deg);
  }
}

/* ---------- Transition ---------- */
.pm-fade-enter-active,
.pm-fade-leave-active {
  transition: opacity 0.18s ease;
}

.pm-fade-enter-active .paper-manager,
.pm-fade-leave-active .paper-manager {
  transition:
    transform 0.22s cubic-bezier(0.22, 1, 0.36, 1),
    opacity 0.18s ease;
}

.pm-fade-enter-from,
.pm-fade-leave-to {
  opacity: 0;
}

.pm-fade-enter-from .paper-manager,
.pm-fade-leave-to .paper-manager {
  opacity: 0;
  transform: translateY(14px) scale(0.985);
}

/* ---------- Responsive ---------- */
@media (max-width: 640px) {
  .pm-overlay {
    padding: 12px;
  }

  .paper-manager {
    max-height: calc(100vh - 24px);
    border-radius: 19px;
  }

  .pm-head {
    padding: 16px 16px 13px;
  }

  .pm-head::after {
    left: 16px;
  }

  .pm-body {
    padding: 13px 16px;
  }

  .paper-manager-error {
    padding: 9px 16px;
  }

  .pm-foot {
    padding: 12px 16px 14px;
  }

  .paper-manager-list {
    max-height: min(48vh, 360px);
  }

  .pm-item-badge {
    display: none;
  }
}

@media (max-width: 460px) {
  .pm-foot-actions {
    width: 100%;
  }

  .pm-foot-actions > button {
    flex: 1 1 auto;
  }
}

@media (prefers-reduced-motion: reduce) {
  .pm-fade-enter-active,
  .pm-fade-leave-active,
  .pm-fade-enter-active .paper-manager,
  .pm-fade-leave-active .paper-manager {
    transition: none;
  }

  .pm-spinner {
    animation-duration: 1.6s;
  }
}
</style>
