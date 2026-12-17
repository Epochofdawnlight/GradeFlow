<script setup lang="ts">
/**
 * 第十轮：通用任务坞（Workbench 内 sticky，所有页签可见）。
 *
 * 一个项目同一时间只展示一个任务（activeJob 优先，其次 resumableJob）：
 * - 活动状态（排队/进行中/正在暂停/正在继续/正在取消）：暂停 / 完成当前份后暂停 / 取消任务；
 * - 可继续状态（已暂停/已中断/部分失败/失败待重试）：继续 / 重新批阅全部 / 放弃任务；
 * - 终态（已完成/已取消）：理论上不会传入（由 Workbench 的 currentTaskJob 过滤），保险起见不显示操作。
 *
 * 该组件只负责展示与发事件，不直接调用 store / preload；全部动作由 Workbench 统一处理
 * （其中“继续”走 getResumeInfo → 变更弹窗/直接 snapshot 的完整流程）。
 */
import { computed } from 'vue';
import { NButton } from 'naive-ui';
import type { WenyanGradingJob, WenyanJobItem } from '@preload/contracts';

const props = withDefaults(
  defineProps<{
    job: WenyanGradingJob | null;
    items?: WenyanJobItem[];
    busy?: boolean;
  }>(),
  {
    items: () => [],
    busy: false,
  },
);

const emit = defineEmits<{
  (e: 'pause'): void;
  (e: 'pause-after'): void;
  (e: 'resume'): void;
  (e: 'regrade'): void;
  (e: 'cancel'): void;
}>();

/** kind 标签：批阅 / 试阅 / 选择题批改 / 身份识别。 */
const JOB_KIND_LABELS: Record<string, string> = {
  grading: '批阅',
  trial: '试阅',
  omr: '选择题批改',
  identity: '身份识别',
};

const ACTIVE_STATUSES = new Set([
  'queued',
  'running',
  'pausing',
  'resuming',
  'cancelling',
]);
const RESUMABLE_STATUSES = new Set([
  'paused',
  'interrupted',
  'partial',
  'failed',
]);

const kindLabel = computed(
  () => JOB_KIND_LABELS[props.job?.kind ?? 'grading'] ?? '批阅',
);

function statusText(job: WenyanGradingJob): string {
  switch (job.status) {
    case 'queued':
    case 'running':
      return '进行中';
    case 'pausing':
      return '正在暂停';
    case 'paused':
      return '已暂停';
    case 'resuming':
      return '正在继续';
    case 'interrupted':
      return '已中断';
    case 'cancelling':
      return '正在取消';
    case 'cancelled':
      return '已取消';
    case 'completed':
      return '已完成';
    case 'partial':
      return '部分失败';
    case 'failed':
      return '失败待重试';
    default:
      return String(job.status);
  }
}

const status = computed(() => props.job?.status ?? '');
const statusLabel = computed(() =>
  props.job ? statusText(props.job) : '',
);
const isActive = computed(() => ACTIVE_STATUSES.has(status.value));
const isResumable = computed(() => RESUMABLE_STATUSES.has(status.value));

const completedCount = computed(() => props.job?.completed ?? 0);
const failedCount = computed(() => props.job?.failed ?? 0);
const totalCount = computed(() => props.job?.total ?? props.items?.length ?? 0);
const pendingCount = computed(() => {
  const job = props.job;
  if (!job) {
    return 0;
  }
  if (typeof job.pending === 'number' && Number.isFinite(job.pending)) {
    return Math.max(0, job.pending);
  }
  return Math.max(0, totalCount.value - completedCount.value - failedCount.value);
});
const countsText = computed(
  () =>
    `已完成 ${completedCount.value} / 共 ${totalCount.value} · 待续 ${pendingCount.value} · 失败 ${failedCount.value}`,
);

const currentPaper = computed(() => props.job?.currentPaperLabel || '—');

function truncate(text: string, max = 140): string {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** 最近一行日志，其次 summary；再其次失败项错误，让用户知道为什么停下。 */
const lastLogLine = computed(() => {
  const job = props.job;
  if (!job) {
    return '';
  }
  const logs = (job.logs ?? []).filter((line) => String(line ?? '').trim());
  if (logs.length) {
    return truncate(logs[logs.length - 1] ?? '');
  }
  if (job.summary?.trim()) {
    return truncate(job.summary);
  }
  const failedItem = (props.items ?? []).find(
    (item) => item.status === 'failed' && item.error,
  );
  if (failedItem) {
    return truncate(`${failedItem.paperCode || failedItem.paperId}：${failedItem.error}`);
  }
  return '';
});

const noteText = computed(() => {
  if (!props.job) {
    return '';
  }
  if (isResumable.value) {
    return `已完成的 ${completedCount.value} 份结果会保留；继续时只处理待续与失败的答卷。`;
  }
  return `已完成的 ${completedCount.value} 份结果会保留；暂停或取消不会丢失已完成结果。`;
});

const pauseDisabled = computed(
  () =>
    props.busy ||
    ['pausing', 'cancelling', 'resuming'].includes(status.value),
);
const cancelDisabled = computed(
  () => props.busy || status.value === 'cancelling',
);

const dockClasses = computed(() => ({
  'is-running': isActive.value,
  'is-paused': status.value === 'paused',
  'is-interrupted': status.value === 'interrupted',
  'is-partial': status.value === 'partial',
  'is-failed': status.value === 'failed',
  'is-resumable': isResumable.value,
}));

const statusClass = computed(() => `is-${status.value || 'idle'}`);
</script>

<template>
  <section
    v-if="job"
    class="task-dock glass-panel"
    :class="dockClasses"
    :data-kind="job.kind"
    :data-status="job.status"
    role="region"
    aria-label="当前任务"
  >
    <div class="task-dock-main">
      <div class="task-dock-heading">
        <span class="task-dock-title">{{ kindLabel }}任务</span>
        <span class="task-dock-status" :class="statusClass">
          {{ statusLabel }}
        </span>
        <span class="task-dock-counts">{{ countsText }}</span>
      </div>
      <div class="task-dock-meta">
        <span class="task-dock-current">当前答卷：{{ currentPaper }}</span>
        <span
          v-if="lastLogLine"
          class="task-dock-log"
          :title="lastLogLine"
        >
          {{ lastLogLine }}
        </span>
      </div>
      <div class="task-dock-note">{{ noteText }}</div>
    </div>

    <div class="task-dock-actions">
      <template v-if="isActive">
        <n-button
          class="task-pause-btn"
          size="small"
          secondary
          :loading="job.status === 'pausing'"
          :disabled="pauseDisabled"
          @click="emit('pause')"
        >
          暂停
        </n-button>
        <n-button
          class="task-pause-after-btn"
          size="small"
          secondary
          :disabled="pauseDisabled"
          @click="emit('pause-after')"
        >
          完成当前份后暂停
        </n-button>
        <n-button
          class="task-cancel-btn"
          size="small"
          type="error"
          secondary
          :loading="job.status === 'cancelling'"
          :disabled="cancelDisabled"
          @click="emit('cancel')"
        >
          取消任务
        </n-button>
      </template>
      <template v-else-if="isResumable">
        <n-button
          class="task-resume-btn"
          size="small"
          type="primary"
          :loading="busy"
          :disabled="busy"
          @click="emit('resume')"
        >
          继续
        </n-button>
        <n-button
          class="task-regrade-btn"
          size="small"
          secondary
          :disabled="busy"
          @click="emit('regrade')"
        >
          重新批阅全部
        </n-button>
        <n-button
          class="task-cancel-btn"
          size="small"
          type="error"
          secondary
          :disabled="busy"
          @click="emit('cancel')"
        >
          放弃任务
        </n-button>
      </template>
    </div>
  </section>
</template>

<style scoped>
.task-dock {
  position: sticky;
  /* Chromium 实测：sticky 的 top 相对滚动容器内容区顶部生效；.shell-content 有
     padding-top = --top-bar-safe-space + 24px 的顶栏安全区（同 ResultReviewPanel 的
     原卡 sticky 处理），因此 top = 104 - safe-space → 实际固定位置 = 128px（顶栏底边约
     110–118px 之下），不会压住顶栏，也不会浮在页面中部。 */
  top: calc(104px - var(--top-bar-safe-space, 142px));
  z-index: 30;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px 18px;
  min-width: 0;
  padding: 12px 18px;
  border-radius: 18px;
  border-left: 4px solid rgba(var(--accent-rgb), 0.55);
  background: rgba(255, 255, 255, 0.96);
  box-shadow:
    0 14px 34px rgba(24, 54, 73, 0.12),
    0 2px 8px rgba(24, 54, 73, 0.06);
  -webkit-backdrop-filter: blur(12px);
  backdrop-filter: blur(12px);
}

.task-dock.is-paused {
  border-left-color: #d97706;
}

.task-dock.is-interrupted {
  border-left-color: #ea580c;
}

.task-dock.is-partial,
.task-dock.is-failed {
  border-left-color: #dc2626;
}

.task-dock-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1 1 320px;
}

.task-dock-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  min-width: 0;
}

.task-dock-title {
  font-size: 13px;
  font-weight: 800;
  color: #0f172a;
  white-space: nowrap;
}

.task-dock-status {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 999px;
  background: rgba(var(--accent-rgb), 0.12);
  color: var(--accent-ink);
  font-size: 11px;
  font-weight: 700;
  line-height: 1.6;
  white-space: nowrap;
}

.task-dock-status.is-paused {
  background: rgba(217, 119, 6, 0.14);
  color: #92400e;
}

.task-dock-status.is-interrupted {
  background: rgba(234, 88, 12, 0.14);
  color: #9a3412;
}

.task-dock-status.is-partial,
.task-dock-status.is-failed {
  background: rgba(220, 38, 38, 0.12);
  color: #b91c1c;
}

.task-dock-status.is-completed {
  background: rgba(22, 163, 74, 0.12);
  color: #15803d;
}

.task-dock-counts {
  font-size: 12px;
  font-weight: 700;
  color: #334155;
  white-space: nowrap;
}

.task-dock-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 14px;
  min-width: 0;
  font-size: 11.5px;
  color: #64748b;
}

.task-dock-current {
  font-weight: 600;
  color: #475569;
  white-space: nowrap;
}

.task-dock-log {
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.task-dock-note {
  font-size: 11px;
  line-height: 1.5;
  color: #94a3b8;
}

.task-dock-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex: 0 0 auto;
}

.task-dock-actions :deep(.n-button) {
  flex: 0 0 auto;
}

@media (max-width: 900px) {
  .task-dock {
    align-items: flex-start;
  }

  .task-dock-actions {
    justify-content: flex-start;
  }
}
</style>
