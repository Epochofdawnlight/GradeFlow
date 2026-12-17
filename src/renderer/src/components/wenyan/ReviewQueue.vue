<script setup lang="ts">
/**
 * 需复核清单（第七轮）：
 * 选择题批阅 / 结果复核共用的“哪些学生、哪道题需要复核”入口。
 * - 默认折叠为一行摘要（人数 / 题数 + 前几项预览），点击展开完整清单；
 * - 点击任意一项 emit('select', item)，由父级切到该答卷并定位题目；
 * - 全部已复核时显示完成态，不占空间。
 */
import { computed, ref, watch } from 'vue';
import type { ReviewQueueItem } from '@/utils/review';

const props = withDefaults(
  defineProps<{
    items: ReviewQueueItem[];
    title?: string;
    /** 受控展开（可选）；不传时用内部状态。 */
    expanded?: boolean;
    defaultExpanded?: boolean;
    emptyText?: string;
    /** 是否在每条里显示“选择题 / 主观题”标签。 */
    showKind?: boolean;
    /** 摘要里最多预览几项。 */
    previewCount?: number;
  }>(),
  {
    title: '需复核清单',
    expanded: undefined,
    defaultExpanded: false,
    emptyText: '全部已复核，没有待处理的题目。',
    showKind: false,
    previewCount: 3,
  },
);

const emit = defineEmits<{
  (event: 'select', item: ReviewQueueItem): void;
  (event: 'update:expanded', value: boolean): void;
}>();

const innerOpen = ref(props.defaultExpanded);
const open = computed(() =>
  props.expanded === undefined ? innerOpen.value : props.expanded,
);

watch(
  () => props.expanded,
  (value) => {
    if (value !== undefined) {
      innerOpen.value = value;
    }
  },
);

const peopleCount = computed(
  () => new Set(props.items.map((item) => item.paperId)).size,
);
const clear = computed(() => props.items.length === 0);
const preview = computed(() => {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const item of props.items) {
    const label = `${item.studentName} ${item.questionTitle || `第 ${item.qid} 题`}`;
    if (seen.has(label)) {
      continue;
    }
    seen.add(label);
    lines.push(label);
    if (lines.length >= props.previewCount) {
      break;
    }
  }
  return lines;
});

function toggle(): void {
  if (clear.value) {
    return;
  }
  const next = !open.value;
  innerOpen.value = next;
  emit('update:expanded', next);
}

function handleSelect(item: ReviewQueueItem): void {
  emit('select', item);
}
</script>

<template>
  <section
    class="review-queue"
    :class="{ 'is-open': open, 'is-clear': clear }"
    data-review-queue
    :data-open="open ? 'true' : 'false'"
  >
    <button
      type="button"
      class="review-queue-toggle"
      :aria-expanded="open"
      :disabled="clear"
      @click="toggle"
    >
      <span class="review-queue-mark" aria-hidden="true">
        <svg
          viewBox="0 0 24 24"
          width="16"
          height="16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.9"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M12 3.5 21 20H3L12 3.5Z" />
          <path d="M12 9.5v5" />
          <path d="M12 17.2v.2" />
        </svg>
      </span>
      <span class="review-queue-heading">
        <span class="review-queue-title">{{ title }}</span>
        <span class="review-queue-summary">
          <template v-if="clear">全部已复核</template>
          <template v-else>
            <strong class="review-queue-count">{{ items.length }}</strong>
            题 · <strong class="review-queue-people">{{ peopleCount }}</strong>
            人待复核
          </template>
        </span>
      </span>
      <span v-if="!clear && !open" class="review-queue-preview">
        <template v-for="(line, index) in preview" :key="line">
          <span class="review-queue-preview-item">{{ line }}</span>
          <span
            v-if="index < preview.length - 1"
            class="review-queue-preview-sep"
            aria-hidden="true"
            >·</span
          >
        </template>
        <span v-if="items.length > preview.length" class="review-queue-more">
          等
        </span>
      </span>
      <span v-else-if="!clear" class="review-queue-preview review-queue-preview--hint">
        点击学生 / 题号可直接跳转复核
      </span>
      <span v-if="!clear" class="review-queue-action">
        {{ open ? '收起' : '展开清单' }}
        <svg
          viewBox="0 0 24 24"
          width="13"
          height="13"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          :class="{ 'is-flipped': open }"
          aria-hidden="true"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </span>
    </button>

    <div v-if="clear" class="review-queue-clear" role="status">
      {{ emptyText }}
    </div>

    <div v-else-if="open" class="review-queue-body">
      <ul class="review-queue-list">
        <li v-for="item in items" :key="item.key" class="review-queue-row">
          <button
            type="button"
            class="review-queue-item"
            :data-paper-id="item.paperId"
            :data-qid="item.qid"
            :data-kind="item.kind"
            :title="`去复核：${item.studentName} · ${item.questionTitle}`"
            @click="handleSelect(item)"
          >
            <span class="review-queue-student">{{ item.studentName }}</span>
            <span class="review-queue-qid">{{ item.questionTitle }}</span>
            <span v-if="showKind" class="review-queue-kind">
              {{ item.kind === 'omr' ? '选择题' : '主观题' }}
            </span>
            <span class="review-queue-reason">{{ item.reason }}</span>
            <span class="review-queue-go" aria-hidden="true">去复核 →</span>
          </button>
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
.review-queue {
  border: 1px solid rgba(245, 158, 11, 0.28);
  border-radius: 16px;
  background:
    linear-gradient(120deg, rgba(255, 251, 235, 0.92), rgba(255, 255, 255, 0.88));
  box-shadow: 0 8px 20px rgba(180, 83, 9, 0.06);
  min-width: 0;
  overflow: hidden;
}

.review-queue.is-clear {
  border-color: rgba(15, 118, 110, 0.18);
  background: linear-gradient(120deg, rgba(236, 253, 245, 0.85), rgba(255, 255, 255, 0.85));
  box-shadow: none;
}

.review-queue-toggle {
  display: flex;
  gap: 10px;
  align-items: center;
  width: 100%;
  padding: 11px 14px;
  color: inherit;
  text-align: left;
  cursor: pointer;
  background: transparent;
  border: 0;
}

.review-queue-toggle:disabled {
  cursor: default;
}

.review-queue-toggle:focus-visible {
  outline: 2px solid var(--accent-bright, #0f8b8d);
  outline-offset: -2px;
}

.review-queue-mark {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  color: #b45309;
  background: rgba(254, 243, 199, 0.95);
  border: 1px solid rgba(245, 158, 11, 0.3);
  border-radius: 10px;
}

.review-queue.is-clear .review-queue-mark {
  color: #0f766e;
  background: rgba(204, 251, 241, 0.8);
  border-color: rgba(15, 118, 110, 0.2);
}

.review-queue-heading {
  display: flex;
  flex: none;
  gap: 9px;
  align-items: baseline;
  min-width: 0;
}

.review-queue-title {
  color: #78350f;
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.01em;
  white-space: nowrap;
}

.review-queue.is-clear .review-queue-title {
  color: #115e59;
}

.review-queue-summary {
  color: #92400e;
  font-size: 12px;
  white-space: nowrap;
}

.review-queue.is-clear .review-queue-summary {
  color: #0f766e;
}

.review-queue-count,
.review-queue-people {
  font-size: 13px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.review-queue-preview {
  display: flex;
  flex: 1;
  gap: 6px;
  align-items: center;
  min-width: 0;
  overflow: hidden;
  color: #92400e;
  font-size: 12px;
  white-space: nowrap;
}

.review-queue-preview-item {
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 170px;
}

.review-queue-preview-sep {
  color: #d97706;
}

.review-queue-more {
  flex: none;
  color: #b45309;
}

.review-queue-preview--hint {
  color: #a16207;
  font-size: 11.5px;
}

.review-queue-action {
  display: inline-flex;
  flex: none;
  gap: 4px;
  align-items: center;
  margin-left: auto;
  color: #b45309;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}

.review-queue.is-clear .review-queue-action {
  display: none;
}

.review-queue-action svg {
  transition: transform 0.16s ease;
}

.review-queue-action svg.is-flipped {
  transform: rotate(180deg);
}

.review-queue-clear {
  padding: 0 14px 11px 54px;
  color: #0f766e;
  font-size: 12px;
}

.review-queue-body {
  padding: 0 10px 10px;
  border-top: 1px dashed rgba(217, 119, 6, 0.18);
}

.review-queue-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 236px;
  padding: 8px 0 0;
  margin: 0;
  overflow-y: auto;
  list-style: none;
  scrollbar-width: thin;
}

.review-queue-row {
  margin: 0;
}

.review-queue-item {
  display: grid;
  grid-template-columns: minmax(88px, max-content) minmax(84px, max-content) max-content minmax(0, 1fr) max-content;
  gap: 8px;
  align-items: center;
  width: 100%;
  padding: 7px 9px;
  color: #1f2937;
  text-align: left;
  cursor: pointer;
  background: rgba(255, 255, 255, 0.62);
  border: 1px solid transparent;
  border-radius: 10px;
  transition: background 0.14s ease, border-color 0.14s ease, transform 0.14s ease;
}

.review-queue-item:hover {
  background: #fff;
  border-color: rgba(245, 158, 11, 0.38);
  transform: translateX(1px);
}

.review-queue-item:focus-visible {
  outline: 2px solid var(--accent-bright, #0f8b8d);
  outline-offset: 1px;
}

.review-queue-student {
  overflow: hidden;
  font-size: 12.5px;
  font-weight: 650;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.review-queue-qid {
  overflow: hidden;
  color: #334155;
  font-size: 12px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.review-queue-kind {
  padding: 1px 6px;
  color: #92400e;
  font-size: 10.5px;
  background: rgba(254, 243, 199, 0.9);
  border-radius: 999px;
}

.review-queue-reason {
  overflow: hidden;
  color: #6b7280;
  font-size: 11.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.review-queue-go {
  color: #b45309;
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
}

@media (max-width: 900px) {
  .review-queue-preview {
    display: none;
  }

  .review-queue-item {
    grid-template-columns: max-content max-content minmax(0, 1fr) max-content;
  }

  .review-queue-reason {
    display: none;
  }
}
</style>
