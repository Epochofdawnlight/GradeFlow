<script setup lang="ts">
/**
 * 第十轮：继续任务前的变更确认弹窗。
 *
 * 触发时机（由 Workbench 决定）：
 * - 点击「继续」时 `getResumeInfo` 检测到暂停期间配置/区域/机读/名册/记忆/模型或答卷有变更；
 * - 点击「重新批阅全部」时总是先打开本弹窗确认（避免误覆盖已完成与人工复核结果）。
 *
 * 两种继续方式：
 * - 沿用原配置继续（snapshot）：使用任务开始时的快照，只处理待续/失败答卷，已完成份不重做；
 * - 按新配置重新批阅全部（regrade）：按当前已保存配置重批全部，覆盖已完成与人工复核结果，重置检查点。
 *
 * 覆盖保护：当 `manualReviewedCount > 0` 时，`.resume-regrade-btn` 必须勾选
 * `.resume-regrade-confirm-check` 后才可点击；`manualReviewedCount === 0` 时勾选框可见但不必勾选。
 * 勾选状态在每次打开 / 切换任务时重置。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { NButton } from 'naive-ui';
import type { WenyanResumeInfo } from '@preload/contracts';

const props = withDefaults(
  defineProps<{
    show: boolean;
    info: WenyanResumeInfo | null;
    busy?: boolean;
  }>(),
  {
    busy: false,
  },
);

const emit = defineEmits<{
  (e: 'snapshot'): void;
  (e: 'regrade', options?: { forceOcr?: boolean }): void;
  (e: 'cancel'): void;
}>();

const JOB_KIND_LABELS: Record<string, string> = {
  grading: '批阅',
  trial: '试阅',
  omr: '选择题批改',
  identity: '身份识别',
};

const kindLabel = computed(
  () => JOB_KIND_LABELS[props.info?.job?.kind ?? 'grading'] ?? '批阅',
);

function statusText(status: string | undefined): string {
  switch (status) {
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
      return status ? String(status) : '';
  }
}

/* --------------------------------------------------------------------------
 * 变更字段归一化
 * 后端 `changedFields` 可能是英文 key（config/regions/omr/roster/memory/model/
 * papersAdded/papersRemoved），也可能是中文标签或带数量的短语；这里统一映射成
 * 约定文案：配置/评分细则、框选区域、机读配置、名册、提示词记忆、模型绑定、新增/删除答卷。
 * 同时合并 `changed` 布尔/数量，保证列表完整且不重复。
 * ------------------------------------------------------------------------ */
const FIELD_LABELS: Record<string, string> = {
  config: '配置/评分细则',
  regions: '框选区域',
  omr: '机读配置',
  roster: '名册',
  memory: '提示词记忆',
  model: '模型绑定',
  papersAdded: '新增答卷',
  papersRemoved: '删除答卷',
};

function countSuffix(count: number): string {
  return Number.isFinite(count) && count > 0 ? `（${count} 份）` : '';
}

function normalizeField(raw: string, info: WenyanResumeInfo | null): string {
  const text = String(raw ?? '').trim();
  if (!text) {
    return '';
  }
  const sepIndex = text.search(/[:：=]/);
  const head = (sepIndex >= 0 ? text.slice(0, sepIndex) : text).trim();
  const tail = sepIndex >= 0 ? text.slice(sepIndex + 1).trim() : '';
  const lower = head.toLowerCase();

  // 新增/删除答卷：统一成「新增答卷（N 份）」/「删除答卷（N 份）」，数量优先取文本里的数字。
  if (
    lower === 'papersadded' ||
    lower === 'papersremoved' ||
    /^(新增|删除)答卷/.test(head)
  ) {
    const isAdded = lower === 'papersadded' || head.startsWith('新增');
    const fromText = text.match(/(\d+)/);
    const fallback = isAdded
      ? Number(info?.changed?.papersAdded ?? 0)
      : Number(info?.changed?.papersRemoved ?? 0);
    const count =
      fromText && fromText[1] !== undefined
        ? Number(fromText[1])
        : Number.isFinite(fallback)
          ? fallback
          : 0;
    return `${isAdded ? '新增答卷' : '删除答卷'}${countSuffix(count)}`;
  }

  // 后端用 `papers` 表示答卷增减；具体数量由 changed.papersAdded / papersRemoved 展开，
  // 这里返回空串跳过，避免把原始英文 key 直接展示给用户或与「新增/删除答卷」重复。
  if (lower === 'papers' || head === 'papers' || head === '答卷') {
    return '';
  }

  // 英文 key（大小写不敏感）
  const matchedKey = Object.keys(FIELD_LABELS).find(
    (key) => key.toLowerCase() === lower,
  );
  if (matchedKey) {
    return FIELD_LABELS[matchedKey]!;
  }

  // 中文标签 / 常见别名
  if (/^配置|^评分细则|^考试配置/.test(head)) {
    return '配置/评分细则';
  }
  if (/^框选区域|^区域/.test(head)) {
    return '框选区域';
  }
  if (/^机读/.test(head)) {
    return '机读配置';
  }
  if (/^名册|^学生名册/.test(head)) {
    return '名册';
  }
  if (/^提示词记忆|^记忆/.test(head)) {
    return '提示词记忆';
  }
  if (/^模型/.test(head)) {
    return '模型绑定';
  }
  // 兜底：后端可能已返回完整中文短语，原样展示。
  return text;
}

const changedLabels = computed<string[]>(() => {
  const info = props.info;
  if (!info) {
    return [];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (label: string) => {
    const value = String(label ?? '').trim();
    if (value && !seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  };
  for (const raw of info.changedFields ?? []) {
    push(normalizeField(String(raw ?? ''), info));
  }
  const changed = info.changed;
  if (changed) {
    if (changed.config) {
      push(FIELD_LABELS.config!);
    }
    if (changed.regions) {
      push(FIELD_LABELS.regions!);
    }
    if (changed.omr) {
      push(FIELD_LABELS.omr!);
    }
    if (changed.roster) {
      push(FIELD_LABELS.roster!);
    }
    if (changed.memory) {
      push(FIELD_LABELS.memory!);
    }
    if (changed.model) {
      push(FIELD_LABELS.model!);
    }
    if (Number(changed.papersAdded) > 0) {
      push(`新增答卷${countSuffix(Number(changed.papersAdded))}`);
    }
    if (Number(changed.papersRemoved) > 0) {
      push(`删除答卷${countSuffix(Number(changed.papersRemoved))}`);
    }
  }
  return out;
});

const hasChanged = computed(() => changedLabels.value.length > 0);

const pendingCount = computed(
  () => props.info?.pendingPaperIds?.length ?? props.info?.job?.pending ?? 0,
);
const completedCount = computed(
  () => props.info?.completedPaperIds?.length ?? props.info?.job?.completed ?? 0,
);
const failedCount = computed(
  () => props.info?.failedPaperIds?.length ?? props.info?.job?.failed ?? 0,
);
const totalCount = computed(
  () =>
    props.info?.job?.total ??
    pendingCount.value + completedCount.value + failedCount.value,
);
const manualCount = computed(() => props.info?.manualReviewedCount ?? 0);

const regradeConfirmed = ref(false);
const forceOcr = ref(false);

// 每次打开弹窗 / 切换任务时重置勾选状态，避免上一次的确认被复用。
watch(
  () => [props.show, props.info?.job?.id] as const,
  () => {
    regradeConfirmed.value = false;
    forceOcr.value = false;
  },
);

const showOcrReuseOption = computed(
  () =>
    props.info?.job?.kind === 'grading' || props.info?.job?.kind === 'trial',
);

const regradeNeedsConfirm = computed(() => manualCount.value > 0);
const regradeDisabled = computed(
  () =>
    props.busy || (regradeNeedsConfirm.value && !regradeConfirmed.value),
);

const regradeConfirmText = computed(() => {
  if (manualCount.value > 0) {
    return `我已知晓：按新配置重新批阅全部会覆盖已完成的 ${completedCount.value} 份结果，其中含 ${manualCount.value} 份人工复核结果`;
  }
  return `我已知晓：按新配置重新批阅全部会覆盖已完成的 ${completedCount.value} 份结果`;
});

const snapshotDesc = computed(
  () =>
    `仅处理待续与失败答卷，保留已完成的 ${completedCount.value} 份及人工复核结果。`,
);

const regradeDesc = computed(
  () =>
    `按当前配置重批全部 ${totalCount.value} 份；覆盖已有结果。`,
);

function handleBackdrop(): void {
  if (props.busy) {
    return;
  }
  emit('cancel');
}

function handleKeydown(event: KeyboardEvent): void {
  if (!props.show || event.key !== 'Escape') {
    return;
  }
  event.preventDefault();
  if (!props.busy) {
    emit('cancel');
  }
}

onMounted(() => {
  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', handleKeydown);
  }
});

onBeforeUnmount(() => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleKeydown);
  }
});
</script>

<template>
  <Teleport to="body">
    <div
      v-if="show && info"
      class="resume-dialog-backdrop"
      @click.self="handleBackdrop"
    >
      <section
        class="resume-dialog glass-panel"
        role="dialog"
        aria-modal="true"
        aria-label="继续任务前确认"
        :data-kind="info.job?.kind"
        :data-status="info.job?.status"
      >
        <header class="resume-dialog-head">
          <div class="resume-dialog-heading">
            <div class="resume-dialog-eyebrow">
              {{ kindLabel }}任务 · {{ statusText(info.job?.status) }}
            </div>
            <h3 class="resume-dialog-title">继续任务前确认</h3>
          </div>
          <span v-if="busy" class="resume-dialog-busy" role="status">
            正在处理…
          </span>
        </header>

        <div class="resume-dialog-body">
          <div class="resume-dialog-counts" aria-label="任务进度">
            <span class="resume-pending-count">待续 {{ pendingCount }} 份</span>
            <span class="resume-completed-count">
              已完成 {{ completedCount }} 份
            </span>
            <span class="resume-failed-count">失败 {{ failedCount }} 份</span>
            <span class="resume-manual-count">
              人工复核 {{ manualCount }} 份
            </span>
            <span class="resume-total-count">共 {{ totalCount }} 份</span>
          </div>

          <div v-if="hasChanged" class="resume-dialog-changed">
            <div class="resume-dialog-changed-title">
              检测到以下变更（暂停期间配置 / 数据已改动）
            </div>
            <ul class="resume-changed-list">
              <li v-for="label in changedLabels" :key="label">
                {{ label }}
              </li>
            </ul>
            <div class="resume-dialog-changed-hint">
              「沿用原配置继续」会忽略这些改动，只补未完成 / 失败答卷；「按新配置重新批阅全部」会按当前已保存的配置重批全部。
            </div>
          </div>
          <div v-else class="resume-dialog-unchanged">
            未检测到配置 / 区域 / 名册等变更；可沿用原配置继续，或按当前配置重新批阅全部。
          </div>

          <div
            v-if="manualCount > 0"
            class="resume-manual-warning"
            role="alert"
          >
            有 {{ manualCount }} 份已完成结果带人工复核标记；按新配置重新批阅全部会覆盖这些人工复核结果，请谨慎操作。
          </div>

          <div class="resume-options">
            <section class="resume-option resume-option-snapshot">
              <div class="resume-option-head">
                <span class="resume-option-title">沿用原配置继续</span>
                <span class="resume-option-tag">推荐</span>
              </div>
              <p class="resume-option-desc">{{ snapshotDesc }}</p>
            </section>

            <section class="resume-option resume-option-regrade">
              <div class="resume-option-head">
                <span class="resume-option-title">按新配置重新批阅全部</span>
              </div>
              <p class="resume-option-desc">{{ regradeDesc }}</p>
              <div class="resume-regrade-warning">
                重批会覆盖已完成 {{ completedCount }} 份结果{{
                  manualCount > 0 ? `（其中人工复核 ${manualCount} 份）` : ''
                }}，且不会保留本轮已完成的检查点。
              </div>
              <label
                v-if="showOcrReuseOption"
                class="resume-regrade-confirm"
              >
                <input
                  v-model="forceOcr"
                  type="checkbox"
                  class="resume-regrade-force-ocr-check"
                  :disabled="busy"
                />
                <span>强制重新 OCR 识别（默认两步阅卷自动复用已有抄录，只重跑判分）</span>
              </label>
              <label class="resume-regrade-confirm">
                <input
                  v-model="regradeConfirmed"
                  type="checkbox"
                  class="resume-regrade-confirm-check"
                  :disabled="busy"
                />
                <span>{{ regradeConfirmText }}</span>
              </label>
            </section>
          </div>
        </div>

        <footer class="resume-dialog-actions">
          <n-button
            class="resume-cancel-btn"
            size="small"
            secondary
            :disabled="busy"
            @click="emit('cancel')"
          >
            取消
          </n-button>
          <n-button
            class="resume-snapshot-btn"
            size="small"
            type="primary"
            :disabled="busy"
            @click="emit('snapshot')"
          >
            沿用原配置继续
          </n-button>
          <n-button
            class="resume-regrade-btn"
            size="small"
            type="error"
            secondary
            :disabled="regradeDisabled"
            :title="
              regradeNeedsConfirm && !regradeConfirmed
                ? '请先勾选确认：重新批阅全部会覆盖人工复核结果'
                : undefined
            "
            @click="emit('regrade', { forceOcr })"
          >
            按新配置重新批阅全部
          </n-button>
        </footer>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.resume-dialog-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(15, 23, 42, 0.42);
  -webkit-backdrop-filter: blur(3px);
  backdrop-filter: blur(3px);
  overflow-y: auto;
}

.resume-dialog {
  display: flex;
  flex-direction: column;
  gap: 14px;
  width: min(760px, 100%);
  max-height: calc(100vh - 48px);
  overflow-y: auto;
  padding: 20px 22px;
  border-radius: 22px;
  background: #ffffff;
  box-shadow:
    0 28px 70px rgba(15, 23, 42, 0.28),
    0 6px 18px rgba(15, 23, 42, 0.12);
}

.resume-dialog-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.resume-dialog-heading {
  min-width: 0;
}

.resume-dialog-eyebrow {
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: var(--accent-ink, #0f5661);
}

.resume-dialog-title {
  margin: 3px 0 0;
  font-size: 18px;
  font-weight: 800;
  color: #0f172a;
}

.resume-dialog-busy {
  flex: 0 0 auto;
  padding: 3px 9px;
  border-radius: 999px;
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.12);
  color: var(--accent-ink, #0f5661);
  font-size: 11.5px;
  font-weight: 700;
}

.resume-dialog-body {
  display: flex;
  flex-direction: column;
  gap: 11px;
  min-width: 0;
}

.resume-dialog-counts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12px;
  font-weight: 700;
}

.resume-dialog-counts > span {
  display: inline-flex;
  align-items: center;
  padding: 3px 9px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.06);
  color: #334155;
  line-height: 1.5;
  white-space: nowrap;
}

.resume-dialog-counts .resume-pending-count {
  background: rgba(217, 119, 6, 0.14);
  color: #92400e;
}

.resume-dialog-counts .resume-completed-count {
  background: rgba(22, 163, 74, 0.12);
  color: #15803d;
}

.resume-dialog-counts .resume-failed-count {
  background: rgba(220, 38, 38, 0.12);
  color: #b91c1c;
}

.resume-dialog-counts .resume-manual-count {
  background: rgba(124, 58, 237, 0.12);
  color: #5b21b6;
}

.resume-dialog-changed {
  padding: 10px 12px;
  border: 1px solid rgba(217, 119, 6, 0.32);
  border-radius: 14px;
  background: rgba(254, 243, 199, 0.5);
}

.resume-dialog-changed-title {
  font-size: 12.5px;
  font-weight: 800;
  color: #92400e;
}

.resume-changed-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 7px 0 0;
  padding: 0;
  list-style: none;
}

.resume-changed-list li {
  padding: 2px 9px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.88);
  border: 1px solid rgba(217, 119, 6, 0.28);
  color: #92400e;
  font-size: 12px;
  font-weight: 700;
  line-height: 1.6;
}

.resume-dialog-changed-hint {
  margin-top: 7px;
  font-size: 11.5px;
  line-height: 1.6;
  color: #92400e;
}

.resume-dialog-unchanged {
  padding: 8px 11px;
  border-radius: 12px;
  background: rgba(15, 23, 42, 0.04);
  color: #475569;
  font-size: 12px;
  line-height: 1.6;
}

.resume-manual-warning {
  padding: 8px 11px;
  border: 1px solid rgba(220, 38, 38, 0.28);
  border-radius: 12px;
  background: rgba(254, 226, 226, 0.6);
  color: #b91c1c;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.resume-options {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.resume-option {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  padding: 11px 12px;
  border: 1px solid rgba(119, 152, 173, 0.26);
  border-radius: 14px;
  background: rgba(248, 250, 252, 0.9);
}

.resume-option-snapshot {
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.34);
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.05);
}

.resume-option-regrade {
  border-color: rgba(220, 38, 38, 0.22);
  background: rgba(254, 242, 242, 0.5);
}

.resume-option-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.resume-option-title {
  font-size: 13px;
  font-weight: 800;
  color: #0f172a;
}

.resume-option-tag {
  padding: 1px 7px;
  border-radius: 999px;
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.14);
  color: var(--accent-ink, #0f5661);
  font-size: 10.5px;
  font-weight: 700;
  line-height: 1.6;
}

.resume-option-desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.65;
  color: #334155;
}

.resume-option-fit {
  margin: 0;
  font-size: 11px;
  line-height: 1.55;
  color: #64748b;
}

.resume-regrade-warning {
  padding: 6px 8px;
  border-radius: 9px;
  background: rgba(220, 38, 38, 0.08);
  color: #b91c1c;
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.resume-regrade-confirm {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  font-size: 11.5px;
  line-height: 1.55;
  color: #7f1d1d;
  cursor: pointer;
}

.resume-regrade-confirm-check {
  flex: 0 0 auto;
  width: 14px;
  height: 14px;
  margin: 2px 0 0;
  accent-color: #b91c1c;
  cursor: pointer;
}

.resume-dialog-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 4px;
}

@media (max-width: 720px) {
  .resume-options {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
