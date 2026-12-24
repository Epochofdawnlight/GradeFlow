<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  NButton,
  NEmpty,
  NInput,
  NInputNumber,
  NSelect,
  NSwitch,
  NTag,
  useMessage,
} from 'naive-ui';
import type {
  PaperRecord,
  ResultRecord,
  WenyanQuestion,
  WenyanRawResult,
  WenyanRegion,
} from '@preload/contracts';
import { useProjectsStore } from '@/stores/projects';
import QuestionCropViewer from '@/components/wenyan/QuestionCropViewer.vue';
import {
  buildPipelineEntries,
  buildPipelineQuestions,
  buildQuickScoreButtons,
  normalizePipelineQid,
  type PipelineEntry,
  type PipelineFilter,
  type PipelineSort,
} from '@/utils/questionPipeline';

const INSTANT_CLICK_KEY = 'neuromark.pipeline.instantClick';
const BLIND_MODE_KEY = 'neuromark.pipeline.blindMode';

const props = withDefaults(
  defineProps<{
    projectId: string;
    papers: PaperRecord[];
    results: ResultRecord[];
    rawResults: WenyanRawResult[];
    regions?: WenyanRegion[];
    configQuestions?: WenyanQuestion[];
  }>(),
  {
    regions: () => [],
    configQuestions: () => [],
  },
);

const message = useMessage();
const projectsStore = useProjectsStore();

function readBoolPref(key: string, fallback: boolean): boolean {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === '1') return true;
    if (raw === '0') return false;
  } catch {
    // ignore storage errors
  }
  return fallback;
}

const selectedQid = ref('');
const filter = ref<PipelineFilter>('all');
const sort = ref<PipelineSort>('paper');
const instantClick = ref(readBoolPref(INSTANT_CLICK_KEY, true));
const blindMode = ref(readBoolPref(BLIND_MODE_KEY, false));
const fullPage = ref(false);
const activePaperId = ref('');

const scoreDraft = ref<number>(0);
const noteDraft = ref('');
const saving = ref(false);
const showOcrText = ref(false);
const showRubricRef = ref(false);

interface UndoSnapshot {
  paperId: string;
  questionId: string;
  prevScore: number;
  prevNote: string;
  prevAnchor: boolean;
}
const undoStack = ref<UndoSnapshot[]>([]);

watch(instantClick, (val) => {
  try {
    window.localStorage.setItem(INSTANT_CLICK_KEY, val ? '1' : '0');
  } catch {
    // ignore
  }
});

watch(blindMode, (val) => {
  try {
    window.localStorage.setItem(BLIND_MODE_KEY, val ? '1' : '0');
  } catch {
    // ignore
  }
});

const filterOptions = [
  { label: '全部答卷', value: 'all' },
  { label: '仅待复核（含仅人工）', value: 'attention' },
  { label: '未复核', value: 'unreviewed' },
  { label: '未满分', value: 'not-full' },
  { label: '0 分 / 空白', value: 'zero' },
];

const sortOptions = [
  { label: '答卷顺序', value: 'paper' },
  { label: '得分由低到高', value: 'score-asc' },
  { label: '得分由高到低', value: 'score-desc' },
];

const questions = computed(() =>
  buildPipelineQuestions({
    configQuestions: props.configQuestions,
    results: props.results,
    rawResults: props.rawResults,
  }),
);

watch(
  questions,
  (list) => {
    if (!list.length) {
      selectedQid.value = '';
      return;
    }
    const exists = list.some(
      (q) => normalizePipelineQid(q.qid) === normalizePipelineQid(selectedQid.value),
    );
    if (!exists) {
      // 优先选中存在待复核或纯人工的题
      const firstAttention = list.find((q) => q.attentionCount > 0 || q.isManual);
      selectedQid.value = (firstAttention ?? list[0]).qid;
    }
  },
  { immediate: true },
);

const currentQuestion = computed(
  () =>
    questions.value.find(
      (q) => normalizePipelineQid(q.qid) === normalizePipelineQid(selectedQid.value),
    ) ?? null,
);

const entries = computed<PipelineEntry[]>(() => {
  if (!currentQuestion.value) return [];
  return buildPipelineEntries({
    qid: currentQuestion.value.qid,
    papers: props.papers,
    results: props.results,
    rawResults: props.rawResults,
    isManual: currentQuestion.value.isManual,
    filter: filter.value,
    sort: sort.value,
  });
});

const activeIndex = computed(() => {
  if (!entries.value.length) return -1;
  const idx = entries.value.findIndex((e) => e.paperId === activePaperId.value);
  return idx >= 0 ? idx : 0;
});

const currentEntry = computed<PipelineEntry | null>(() => {
  if (activeIndex.value < 0) return null;
  return entries.value[activeIndex.value] ?? null;
});

watch(
  [entries, () => currentQuestion.value?.qid],
  () => {
    if (!entries.value.length) {
      activePaperId.value = '';
      return;
    }
    if (!entries.value.some((e) => e.paperId === activePaperId.value)) {
      activePaperId.value = entries.value[0].paperId;
    }
  },
  { immediate: true },
);

watch(
  currentEntry,
  (entry) => {
    if (!entry) {
      scoreDraft.value = 0;
      noteDraft.value = '';
      return;
    }
    scoreDraft.value = entry.score;
    noteDraft.value = String(entry.scoreRow.teacherNote ?? '');
  },
  { immediate: true },
);

const currentRegions = computed(() => {
  const entry = currentEntry.value;
  const q = currentQuestion.value;
  if (!entry || !q) return [];
  const norm = normalizePipelineQid(q.qid);
  return (props.regions ?? []).filter(
    (r) =>
      r.paperId === entry.paperId &&
      r.kind === 'question' &&
      normalizePipelineQid(r.qid) === norm,
  );
});

const preloadPapers = computed<PaperRecord[]>(() => {
  if (activeIndex.value < 0) return [];
  const out: PaperRecord[] = [];
  for (let offset = 1; offset <= 2; offset += 1) {
    const next = entries.value[activeIndex.value + offset];
    if (next) out.push(next.paper);
  }
  return out;
});

const quickButtons = computed(() =>
  buildQuickScoreButtons(currentEntry.value?.maxScore ?? currentQuestion.value?.maxScore ?? 0),
);

const ocrAnswerText = computed(() => {
  const entry = currentEntry.value;
  if (!entry) return '';
  return String(
    entry.scoreRow.studentAnswer ?? entry.rawRow?.studentAnswer ?? '',
  ).trim();
});

function patchResultInStore(updated: ResultRecord): void {
  const detail = projectsStore.detail;
  if (!detail || detail.project.id !== props.projectId) {
    return;
  }
  const idx = detail.results.findIndex((r) => r.paperId === updated.paperId);
  if (idx >= 0) {
    detail.results.splice(idx, 1, updated);
  } else {
    detail.results.push(updated);
  }
}

function goOffset(delta: number): void {
  if (!entries.value.length) return;
  const nextIdx = Math.max(0, Math.min(entries.value.length - 1, activeIndex.value + delta));
  activePaperId.value = entries.value[nextIdx].paperId;
}

async function commitScore(
  targetScore: number,
  options: { advance?: boolean; isAnchor?: boolean; recordUndo?: boolean } = {},
): Promise<void> {
  const entry = currentEntry.value;
  const q = currentQuestion.value;
  if (!entry || !q || saving.value) return;

  const clamped = Math.min(
    entry.maxScore,
    Math.max(0, Math.round(Number(targetScore) * 100) / 100),
  );
  const nextPaperBeforeSave =
    options.advance !== false
      ? (entries.value[activeIndex.value + 1]?.paperId ?? '')
      : '';

  if (options.recordUndo !== false) {
    undoStack.value.push({
      paperId: entry.paperId,
      questionId: entry.scoreRow.questionId,
      prevScore: entry.score,
      prevNote: String(entry.scoreRow.teacherNote ?? ''),
      prevAnchor: entry.isAnchor,
    });
    if (undoStack.value.length > 30) {
      undoStack.value.shift();
    }
  }

  saving.value = true;
  try {
    const updated = await window.neuromark.wenyan.reviewQuestionScore(
      props.projectId,
      {
        paperId: entry.paperId,
        questionId: entry.scoreRow.questionId,
        score: clamped,
        teacherNote: noteDraft.value,
        isAnchor: options.isAnchor !== undefined ? options.isAnchor : entry.isAnchor,
      },
    );
    patchResultInStore(updated);
    scoreDraft.value = clamped;

    if (options.advance !== false) {
      if (nextPaperBeforeSave && entries.value.some((e) => e.paperId === nextPaperBeforeSave)) {
        activePaperId.value = nextPaperBeforeSave;
      } else if (entries.value.length && activeIndex.value < entries.value.length - 1) {
        activePaperId.value = entries.value[activeIndex.value + 1].paperId;
      } else if (!entries.value.length) {
        message.success(`第 ${q.qid} 题当前筛选下已全部复核完成！`);
      }
    }
  } catch (err) {
    message.error(err instanceof Error ? err.message : '保存单题复核失败');
  } finally {
    saving.value = false;
  }
}

function handleQuickScoreClick(value: number): void {
  scoreDraft.value = value;
  if (instantClick.value) {
    void commitScore(value, { advance: true });
  }
}

function nudgeScore(delta: number): void {
  const entry = currentEntry.value;
  if (!entry) return;
  const next = Math.min(
    entry.maxScore,
    Math.max(0, Math.round((scoreDraft.value + delta) * 100) / 100),
  );
  scoreDraft.value = next;
}

function toggleAnchor(): void {
  const entry = currentEntry.value;
  if (!entry || saving.value) return;
  const nextAnchor = !entry.isAnchor;
  void commitScore(scoreDraft.value, {
    advance: false,
    isAnchor: nextAnchor,
    recordUndo: false,
  }).then(() => {
    message.success(nextAnchor ? '已标记为本题标杆例卷' : '已取消标杆例卷标记');
  });
}

async function handleUndo(): Promise<void> {
  const last = undoStack.value.pop();
  if (!last || saving.value) return;
  saving.value = true;
  try {
    const updated = await window.neuromark.wenyan.reviewQuestionScore(
      props.projectId,
      {
        paperId: last.paperId,
        questionId: last.questionId,
        score: last.prevScore,
        teacherNote: last.prevNote,
        isAnchor: last.prevAnchor,
      },
    );
    patchResultInStore(updated);
    if (entries.value.some((e) => e.paperId === last.paperId)) {
      activePaperId.value = last.paperId;
    } else {
      filter.value = 'all';
      activePaperId.value = last.paperId;
    }
    message.info('已撤回上一份修改');
  } catch (err) {
    message.error(err instanceof Error ? err.message : '撤回失败');
  } finally {
    saving.value = false;
  }
}

// 键盘极速打分缓冲：支持两位数与小数连按，例如 "1" + "2" → 12、"1" + "2" + "." + "5" → 12.5
const keyBuffer = ref('');
let keyBufferTimer: ReturnType<typeof setTimeout> | null = null;

function clearKeyBuffer(): void {
  keyBuffer.value = '';
  if (keyBufferTimer) {
    clearTimeout(keyBufferTimer);
    keyBufferTimer = null;
  }
}

function handleKeydown(event: KeyboardEvent): void {
  const target = event.target as HTMLElement | null;
  if (
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.isContentEditable)
  ) {
    return;
  }
  if (!currentEntry.value || saving.value) return;

  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
    event.preventDefault();
    void handleUndo();
    return;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return;

  if (event.key === 'Enter') {
    event.preventDefault();
    clearKeyBuffer();
    void commitScore(scoreDraft.value, { advance: true });
    return;
  }
  if (event.key === 'ArrowLeft') {
    event.preventDefault();
    clearKeyBuffer();
    goOffset(-1);
    return;
  }
  if (event.key === 'ArrowRight') {
    event.preventDefault();
    clearKeyBuffer();
    goOffset(1);
    return;
  }
  if (event.code === 'Space') {
    event.preventDefault();
    fullPage.value = !fullPage.value;
    return;
  }
  if (/^[0-9.]$/.test(event.key)) {
    event.preventDefault();
    if (event.key === '.' && keyBuffer.value.includes('.')) return;
    const candidate = `${keyBuffer.value}${event.key}`;
    const parsedCandidate = Number(candidate);
    // 如果当前缓冲区拼上新按键已超过满分，说明用户是在重新输入一个新分数（如刚按过 8 想改按 6）
    if (
      keyBuffer.value &&
      event.key !== '.' &&
      Number.isFinite(parsedCandidate) &&
      parsedCandidate > currentEntry.value.maxScore
    ) {
      keyBuffer.value = event.key;
    } else {
      keyBuffer.value = candidate;
    }
    if (keyBufferTimer) clearTimeout(keyBufferTimer);
    keyBufferTimer = setTimeout(() => {
      keyBuffer.value = '';
      keyBufferTimer = null;
    }, 1500);
    const parsed = Number(keyBuffer.value);
    if (Number.isFinite(parsed)) {
      scoreDraft.value = Math.min(currentEntry.value.maxScore, Math.max(0, parsed));
    }
    return;
  }
  if (event.key === 'Backspace' && keyBuffer.value) {
    event.preventDefault();
    keyBuffer.value = keyBuffer.value.slice(0, -1);
    const parsed = keyBuffer.value ? Number(keyBuffer.value) : 0;
    if (Number.isFinite(parsed)) {
      scoreDraft.value = Math.min(currentEntry.value.maxScore, Math.max(0, parsed));
    }
  }
}

watch(
  () => entries.value.length,
  (len) => {
    if (len === 0 && filter.value !== 'all' && props.papers.length > 0) {
      filter.value = 'all';
    }
  },
);

onMounted(() => {
  window.addEventListener('keydown', handleKeydown);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleKeydown);
  clearKeyBuffer();
});
</script>

<template>
  <div class="pipeline-review">
    <!-- 顶部题号胶囊条 -->
    <div class="pipeline-qbar">
      <button
        v-for="q in questions"
        :key="q.normQid"
        type="button"
        class="pipeline-qpill"
        :class="{
          'is-active': normalizePipelineQid(q.qid) === normalizePipelineQid(selectedQid),
          'is-manual': q.isManual,
        }"
        @click="selectedQid = q.qid"
      >
        <span class="pipeline-qpill-title">第 {{ q.qid }} 题</span>
        <span v-if="q.isManual" class="pipeline-qpill-badge is-manual">人工</span>
        <span class="pipeline-qpill-progress">{{ q.reviewedCount }}/{{ q.totalCount }}</span>
        <span v-if="q.attentionCount > 0" class="pipeline-qpill-attn">
          待 {{ q.attentionCount }}
        </span>
        <span v-if="q.anchorCount > 0" class="pipeline-qpill-anchor">
          ★{{ q.anchorCount }}
        </span>
      </button>
    </div>

    <!-- 筛选、排序与开关栏 -->
    <div class="pipeline-toolbar">
      <div class="pipeline-toolbar-group">
        <n-select
          v-model:value="filter"
          size="small"
          :options="filterOptions"
          style="width: 175px"
        />
        <n-select
          v-model:value="sort"
          size="small"
          :options="sortOptions"
          style="width: 145px"
        />
      </div>
      <div class="pipeline-toolbar-group">
        <span class="pipeline-hotkeys-pill" title="支持连续按键输入两位数和小数（如连按 1 和 2 得 12 分，按 Backspace 退格），再按 Enter 保存并跳下一份">
          <kbd>0–9</kbd> 连续按键（支持两位/小数）· <kbd>Enter</kbd> 保存下一份 · <kbd>←/→</kbd> 切卷 · <kbd>Space</kbd> 整页
        </span>
        <label class="pipeline-toggle">
          <n-switch v-model:value="instantClick" size="small" />
          <span>点选分值即保存跳转</span>
        </label>
        <label class="pipeline-toggle">
          <n-switch v-model:value="blindMode" size="small" />
          <span>盲评隐藏姓名</span>
        </label>
        <span v-if="entries.length" class="pipeline-counter">
          第 {{ activeIndex + 1 }} / {{ entries.length }} 份
        </span>
      </div>
    </div>

    <!-- 主工作区：左图右打分 -->
    <div v-if="currentEntry && currentQuestion" class="pipeline-main">
      <div class="pipeline-left">
        <QuestionCropViewer
          v-model:full-page="fullPage"
          :paper="currentEntry.paper"
          :regions="currentRegions"
          :preload-papers="preloadPapers"
        />
      </div>

      <aside class="pipeline-right">
        <div class="pipeline-card">
          <div class="pipeline-student-head">
            <div class="pipeline-student-meta">
              <strong class="pipeline-student-name">
                {{ blindMode ? `匿名答卷 #${activeIndex + 1}` : currentEntry.studentName }}
              </strong>
              <span class="pipeline-paper-code">{{ currentEntry.paperLabel }}</span>
            </div>
            <div class="pipeline-student-tags">
              <n-tag
                size="small"
                round
                :bordered="false"
                :type="currentEntry.reviewed ? 'success' : 'warning'"
              >
                {{ currentEntry.reviewed ? '已复核' : '待复核' }}
              </n-tag>
              <n-button
                size="tiny"
                :type="currentEntry.isAnchor ? 'warning' : 'default'"
                :secondary="currentEntry.isAnchor"
                :quaternary="!currentEntry.isAnchor"
                :disabled="saving"
                @click="toggleAnchor"
              >
                {{ currentEntry.isAnchor ? '★ 已设为标杆' : '☆ 设为标杆例卷' }}
              </n-button>
            </div>
          </div>

          <div
            v-if="currentEntry.attentionReasons.length"
            class="pipeline-attn-card"
            :class="{ 'is-resolved': currentEntry.reviewed }"
            role="status"
          >
            <div class="pipeline-attn-head">
              <span class="pipeline-attn-badge">
                {{ currentEntry.reviewed ? '原 AI 复核提示（已复核）' : '⚠ AI 建议人工复核' }}
              </span>
              <span
                v-if="
                  currentEntry.rawRow &&
                  typeof currentEntry.rawRow.confidence === 'number'
                "
                class="pipeline-attn-conf"
              >
                识别置信度 {{ Math.round(currentEntry.rawRow.confidence * 100) }}%
              </span>
            </div>
            <ul class="pipeline-attn-list">
              <li
                v-for="(reason, idx) in currentEntry.attentionReasons"
                :key="idx"
              >
                {{ reason }}
              </li>
            </ul>
          </div>

          <!-- 大号分值输入 + 快捷分值网格 -->
          <div class="pipeline-score-box">
            <div class="pipeline-score-input-row">
              <span class="pipeline-score-label">得分</span>
              <n-input-number
                v-model:value="scoreDraft"
                size="large"
                :min="0"
                :max="currentEntry.maxScore"
                :step="0.5"
                :disabled="saving"
                class="pipeline-score-number"
              />
              <span class="pipeline-score-max">/ {{ currentEntry.maxScore }} 分</span>
              <span v-if="keyBuffer" class="pipeline-keybuf-pill">
                按键：{{ keyBuffer }}
              </span>
              <n-button size="small" secondary :disabled="saving" @click="nudgeScore(-0.5)">
                -0.5
              </n-button>
              <n-button size="small" secondary :disabled="saving" @click="nudgeScore(0.5)">
                +0.5
              </n-button>
            </div>

            <div class="pipeline-quick-grid">
              <button
                v-for="val in quickButtons"
                :key="val"
                type="button"
                class="pipeline-quick-btn"
                :class="{ 'is-active': Math.abs(scoreDraft - val) < 1e-6 }"
                :disabled="saving"
                @click="handleQuickScoreClick(val)"
              >
                {{ val }}
              </button>
            </div>

            <div class="pipeline-actions">
              <n-button
                type="primary"
                block
                :loading="saving"
                @click="commitScore(scoreDraft, { advance: true })"
              >
                {{
                  Math.abs(scoreDraft - currentEntry.score) < 1e-6 && !currentQuestion.isManual
                    ? '确认当前分并下一份 (Enter)'
                    : '保存并下一份 (Enter)'
                }}
              </n-button>
              <div class="pipeline-nav-row">
                <n-button
                  size="small"
                  secondary
                  :disabled="saving || activeIndex <= 0"
                  @click="goOffset(-1)"
                >
                  ← 上一份
                </n-button>
                <n-button
                  size="small"
                  secondary
                  :disabled="saving || activeIndex >= entries.length - 1"
                  @click="goOffset(1)"
                >
                  下一份 →
                </n-button>
                <n-button
                  size="small"
                  quaternary
                  :disabled="saving || !undoStack.length"
                  @click="handleUndo"
                >
                  撤回 (Ctrl+Z)
                </n-button>
              </div>
            </div>
          </div>

          <!-- 备注 -->
          <div class="pipeline-note-box">
            <n-input
              v-model:value="noteDraft"
              size="small"
              placeholder="复核备注（可选）"
              :disabled="saving"
            />
          </div>

          <!-- 自适应参考区：纯人工题直接展示评分细则；AI题展示得分点拆解 -->
          <div v-if="currentQuestion.isManual" class="pipeline-ref-card">
            <div class="pipeline-ref-title">参考答案与评分细则</div>
            <p v-if="currentQuestion.standard" class="pipeline-ref-text">
              <strong>参考答案：</strong>{{ currentQuestion.standard }}
            </p>
            <p v-if="currentQuestion.rubricText" class="pipeline-ref-text">
              <strong>评分细则：</strong>{{ currentQuestion.rubricText }}
            </p>
            <p
              v-if="!currentQuestion.standard && !currentQuestion.rubricText"
              class="pipeline-ref-empty"
            >
              未填写本题评分细则
            </p>
          </div>

          <div v-else class="pipeline-ref-card">
            <div class="pipeline-ref-head">
              <span class="pipeline-ref-title">AI 判分依据</span>
              <div class="pipeline-ref-toggles">
                <button
                  v-if="ocrAnswerText"
                  type="button"
                  class="pipeline-link-btn"
                  @click="showOcrText = !showOcrText"
                >
                  {{ showOcrText ? '收起抄录' : '看 OCR 抄录' }}
                </button>
                <button
                  v-if="currentQuestion.rubricText || currentQuestion.standard"
                  type="button"
                  class="pipeline-link-btn"
                  @click="showRubricRef = !showRubricRef"
                >
                  {{ showRubricRef ? '收起细则' : '看评分细则' }}
                </button>
              </div>
            </div>

            <div
              v-if="currentEntry.scoreRow.scoreBreakdown?.length"
              class="pipeline-breakdown"
            >
              <div
                v-for="(item, idx) in currentEntry.scoreRow.scoreBreakdown"
                :key="idx"
                class="pipeline-bd-row"
              >
                <span class="pipeline-bd-name">{{ item.criterion || `得分点 ${idx + 1}` }}</span>
                <span class="pipeline-bd-score">{{ item.score }}/{{ item.maxScore }}</span>
              </div>
            </div>
            <p v-if="currentEntry.scoreRow.reasoning" class="pipeline-ref-text">
              {{ currentEntry.scoreRow.reasoning }}
            </p>

            <div v-if="showOcrText && ocrAnswerText" class="pipeline-sub-block">
              <div class="pipeline-sub-label">OCR 抄录原文</div>
              <div class="pipeline-sub-body">{{ ocrAnswerText }}</div>
            </div>
            <div
              v-if="showRubricRef && (currentQuestion.rubricText || currentQuestion.standard)"
              class="pipeline-sub-block"
            >
              <div class="pipeline-sub-label">标准答案与细则</div>
              <div class="pipeline-sub-body">
                {{ [currentQuestion.standard, currentQuestion.rubricText].filter(Boolean).join('\n') }}
              </div>
            </div>
          </div>

          <div class="pipeline-shortcut-bar">
            <span>数字键直接输分</span>
            <span>Enter 保存并下一份</span>
            <span>Space 切整页</span>
            <span>←/→ 翻卷</span>
          </div>
        </div>
      </aside>
    </div>

    <div v-else class="pipeline-empty">
      <n-empty
        :description="
          questions.length
            ? '当前筛选条件下没有需要复核的答卷'
            : '暂无可复核的主观题结果'
        "
      >
        <template v-if="questions.length && filter !== 'all'" #extra>
          <n-button size="small" secondary @click="filter = 'all'">
            查看本题全部答卷
          </n-button>
        </template>
      </n-empty>
    </div>
  </div>
</template>

<style scoped>
.pipeline-review {
  flex: 1 1 0;
  min-height: 0;
  height: 100%;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.pipeline-hotkeys-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 10px;
  border-radius: 999px;
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.09);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.22);
  color: var(--accent-ink, #0f5661);
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
}

.pipeline-hotkeys-pill kbd {
  padding: 0 4px;
  border-radius: 4px;
  background: #ffffff;
  border: 1px solid rgba(15, 23, 42, 0.14);
  font-family: inherit;
  font-size: 11px;
  font-weight: 700;
}

.pipeline-qbar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.pipeline-qpill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 999px;
  border: 1px solid rgba(15, 23, 42, 0.12);
  background: rgba(255, 255, 255, 0.85);
  color: #334155;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.15s ease;
}

.pipeline-qpill:hover {
  border-color: var(--accent-bright, #0e7a7c);
}

.pipeline-qpill.is-active {
  border-color: var(--accent-bright, #0e7a7c);
  background: var(--accent-soft, rgba(14, 122, 124, 0.12));
  color: var(--accent-ink, #0f5661);
}

.pipeline-qpill-badge.is-manual {
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(245, 158, 11, 0.16);
  color: #b45309;
  font-size: 11px;
}

.pipeline-qpill-progress {
  font-size: 11.5px;
  color: #64748b;
  font-variant-numeric: tabular-nums;
}

.pipeline-qpill-attn {
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(239, 68, 68, 0.12);
  color: #b91c1c;
  font-size: 11px;
}

.pipeline-qpill-anchor {
  color: #d97706;
  font-size: 11px;
}

.pipeline-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 8px 12px;
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.78);
  border: 1px solid rgba(15, 23, 42, 0.08);
}

.pipeline-toolbar-group {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.pipeline-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: #334155;
  cursor: pointer;
}

.pipeline-counter {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--accent-ink, #0f5661);
  font-variant-numeric: tabular-nums;
}

.pipeline-main {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 360px;
  gap: 14px;
  min-height: 540px;
}

.pipeline-left {
  min-width: 0;
}

.pipeline-right {
  min-width: 0;
}

.pipeline-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.92);
  border: 1px solid rgba(15, 23, 42, 0.08);
}

.pipeline-student-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.pipeline-student-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.pipeline-student-name {
  font-size: 16px;
  font-weight: 800;
  color: #0f172a;
}

.pipeline-paper-code {
  font-size: 12px;
  color: #64748b;
}

.pipeline-student-tags {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.pipeline-attn-banner {
  padding: 7px 10px;
  border-radius: 9px;
  background: rgba(245, 158, 11, 0.12);
  color: #92400e;
  font-size: 12px;
  font-weight: 600;
}

.pipeline-score-box {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.pipeline-score-input-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.pipeline-score-label {
  font-size: 13px;
  font-weight: 700;
  color: #334155;
}

.pipeline-score-number {
  width: 112px;
}

.pipeline-score-max {
  font-size: 13px;
  color: #64748b;
  margin-right: auto;
}

.pipeline-quick-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(44px, 1fr));
  gap: 6px;
}

.pipeline-quick-btn {
  height: 34px;
  border-radius: 9px;
  border: 1px solid rgba(15, 23, 42, 0.12);
  background: #ffffff;
  color: #1e293b;
  font-size: 13.5px;
  font-weight: 700;
  cursor: pointer;
  transition: all 0.12s ease;
}

.pipeline-quick-btn:hover:not(:disabled) {
  border-color: var(--accent-bright, #0e7a7c);
  background: var(--accent-soft, rgba(14, 122, 124, 0.1));
}

.pipeline-quick-btn.is-active {
  border-color: var(--accent-bright, #0e7a7c);
  background: var(--accent-bright, #0e7a7c);
  color: #ffffff;
}

.pipeline-actions {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.pipeline-nav-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.pipeline-ref-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 10px;
  background: rgba(248, 250, 252, 0.9);
  border: 1px solid rgba(15, 23, 42, 0.06);
  max-height: 260px;
  overflow: auto;
}

.pipeline-ref-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.pipeline-ref-title {
  font-size: 12.5px;
  font-weight: 700;
  color: #0f172a;
}

.pipeline-ref-toggles {
  display: flex;
  gap: 8px;
}

.pipeline-link-btn {
  border: none;
  background: transparent;
  padding: 0;
  color: var(--accent-ink, #0f5661);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.pipeline-link-btn:hover {
  text-decoration: underline;
}

.pipeline-breakdown {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.pipeline-bd-row {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: #334155;
}

.pipeline-bd-score {
  font-weight: 700;
  color: var(--accent-ink, #0f5661);
  white-space: nowrap;
}

.pipeline-ref-text {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: #475569;
  white-space: pre-wrap;
}

.pipeline-ref-empty {
  margin: 0;
  font-size: 12px;
  color: #94a3b8;
}

.pipeline-sub-block {
  padding-top: 6px;
  border-top: 1px dashed rgba(15, 23, 42, 0.1);
}

.pipeline-sub-label {
  font-size: 11px;
  font-weight: 700;
  color: #64748b;
  margin-bottom: 4px;
}

.pipeline-sub-body {
  font-size: 12px;
  line-height: 1.6;
  color: #334155;
  white-space: pre-wrap;
}

.pipeline-shortcut-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid rgba(15, 23, 42, 0.06);
  font-size: 11px;
  color: #94a3b8;
}

.pipeline-empty {
  padding: 48px 0;
}

.pipeline-keybuf-pill {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 700;
  color: #0f766e;
  background: #ccfbf1;
  border: 1px solid #5eead4;
  white-space: nowrap;
}

.pipeline-attn-card {
  padding: 8px 10px;
  border-radius: 10px;
  background: #fffbeb;
  border: 1px solid #fcd34d;
  color: #92400e;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.pipeline-attn-card.is-resolved {
  background: #f8fafc;
  border-color: #cbd5e1;
  color: #475569;
}

.pipeline-attn-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
}

.pipeline-attn-badge {
  font-weight: 700;
}

.pipeline-attn-conf {
  font-size: 11px;
  opacity: 0.85;
  white-space: nowrap;
}

.pipeline-attn-list {
  margin: 0;
  padding-left: 16px;
  font-size: 12px;
  line-height: 1.5;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

@media (max-width: 1080px) {
  .pipeline-main {
    grid-template-columns: 1fr;
  }
}
</style>
