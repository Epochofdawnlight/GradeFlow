<script setup lang="ts">
/**
 * 项目设置 → 统计口径：及格线 / 优秀线（整卷得分率）。
 * - 每个项目单独设置：读取 project.settings.analytics，保存写回该项目 settings；
 * - 只影响本项目学情与导出解读，不改成绩；不读写全局 app_settings；
 * - 校验 0 ≤ 及格 < 优秀 ≤ 100，非法值内联提示且不保存。
 */
import { computed, ref, watch } from 'vue';
import { NButton } from 'naive-ui';
import type {
  ProjectMeta,
  ProjectSettings,
  WenyanAnalyticsThresholds,
} from '@preload/contracts';
import { useProjectsStore } from '@/stores/projects';
import {
  ANALYTICS_DEFAULTS,
  formatPercent,
  sameAnalytics,
} from '@/utils/appearance';

const props = defineProps<{
  /** 当前项目 id；统计口径只作用于该项目。 */
  projectId: string;
}>();

const emit = defineEmits<{
  /** 保存成功后触发，携带服务端归一化后的 0–1 口径。 */
  (
    event: 'saved',
    payload: { passLine: number; excellentLine: number },
  ): void;
}>();

const projectsStore = useProjectsStore();

const DEFAULT_PASS_PCT = Math.round(ANALYTICS_DEFAULTS.passLine * 1000) / 10;
const DEFAULT_EXCELLENT_PCT =
  Math.round(ANALYTICS_DEFAULTS.excellentLine * 1000) / 10;

function defaultThresholds(): WenyanAnalyticsThresholds {
  return {
    passLine: ANALYTICS_DEFAULTS.passLine,
    excellentLine: ANALYTICS_DEFAULTS.excellentLine,
  };
}

/**
 * 与后端 `getAnalytics` 的归一化口径一致：0–1 得分率保留 3 位小数；
 * 缺省 / 非法 / 及格线不低于优秀线时回退默认口径（60% / 85%）。
 */
function normalizeProjectThresholds(
  value?: Partial<WenyanAnalyticsThresholds> | null,
): WenyanAnalyticsThresholds {
  const ratio = (input: unknown, fallback: number): number => {
    const num = Number(input);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(1, Math.max(0, Math.round(num * 1000) / 1000));
  };
  const passLine = ratio(value?.passLine, ANALYTICS_DEFAULTS.passLine);
  const excellentLine = ratio(
    value?.excellentLine,
    ANALYTICS_DEFAULTS.excellentLine,
  );
  if (!(passLine < excellentLine)) {
    return defaultThresholds();
  }
  return { passLine, excellentLine };
}

/** 0–1 得分率 → 输入框里展示的百分数文本（60 / 85 / 60.5）。 */
function ratioToInput(ratio: number): string {
  return String(Math.round(ratio * 1000) / 10);
}

/**
 * 输入框值 → 0–100 的百分数；非法返回 null。
 * 注意：Vue 对 `<input type="number">` 的 v-model 会自动转成 number，
 * 清空时又是空字符串，因此这里同时接受 number 与 string。
 */
function parsePercent(raw: string | number): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value)) {
    return null;
  }
  return value;
}

/** 0–100 百分数 → 0–1 得分率（保留 0.1% 精度，后端再归一到 3 位小数）。 */
function percentToRatio(pct: number): number {
  return Math.round(pct * 10) / 1000;
}

function formatPctValue(pct: number): string {
  return `${Math.round(pct * 10) / 10}%`;
}

function clampPct(value: number): number {
  return Math.min(100, Math.max(0, value));
}

/** 当前项目（含 settings.analytics）；加载失败/无项目时为 null。 */
const project = ref<ProjectMeta | null>(null);
/** 项目已保存的统计口径（来自 project.settings.analytics，默认 60% / 85%）。 */
const savedAnalytics = ref<WenyanAnalyticsThresholds>(defaultThresholds());
const passInput = ref(ratioToInput(ANALYTICS_DEFAULTS.passLine));
const excellentInput = ref(ratioToInput(ANALYTICS_DEFAULTS.excellentLine));
const errorMessage = ref('');
const successMessage = ref('');
const savedAt = ref('');
const loading = ref(false);
const saving = ref(false);
const loadError = ref('');

const passValue = computed(() => parsePercent(passInput.value));
const excellentValue = computed(() => parsePercent(excellentInput.value));

const passValid = computed(
  () =>
    passValue.value != null &&
    passValue.value >= 0 &&
    passValue.value <= 100,
);

const excellentValid = computed(
  () =>
    excellentValue.value != null &&
    excellentValue.value >= 0 &&
    excellentValue.value <= 100,
);

const passError = computed(() =>
  passValid.value ? '' : '请输入 0–100 的及格线（如 60）。',
);

const excellentError = computed(() =>
  excellentValid.value ? '' : '请输入 0–100 的优秀线（如 85）。',
);

const orderError = computed(() => {
  if (!passValid.value || !excellentValid.value) {
    return '';
  }
  if ((passValue.value as number) >= (excellentValue.value as number)) {
    return `优秀线必须高于及格线（当前及格线 ${formatPctValue(passValue.value as number)}，优秀线 ${formatPctValue(excellentValue.value as number)}）。`;
  }
  return '';
});

const validationOk = computed(
  () => passValid.value && excellentValid.value && !orderError.value,
);

const draft = computed<{ passLine: number; excellentLine: number } | null>(
  () => {
    if (!validationOk.value) {
      return null;
    }
    return {
      passLine: percentToRatio(passValue.value as number),
      excellentLine: percentToRatio(excellentValue.value as number),
    };
  },
);

const dirty = computed(() => {
  if (!draft.value) {
    return true;
  }
  return !sameAnalytics(draft.value, savedAnalytics.value);
});

const canSave = computed(
  () =>
    validationOk.value &&
    dirty.value &&
    !saving.value &&
    !loading.value &&
    Boolean(project.value),
);

type SaveState = 'saving' | 'invalid' | 'dirty' | 'error' | 'saved';

const saveState = computed<SaveState>(() => {
  if (loading.value || saving.value) {
    return 'saving';
  }
  if (!validationOk.value) {
    return 'invalid';
  }
  if (dirty.value) {
    return errorMessage.value ? 'error' : 'dirty';
  }
  if (loadError.value && !project.value) {
    return 'error';
  }
  return 'saved';
});

const saveStateLabel = computed(() => {
  switch (saveState.value) {
    case 'saving':
      return loading.value ? '加载中…' : '保存中…';
    case 'invalid':
      return '待修正';
    case 'dirty':
      return '有未保存更改';
    case 'error':
      return loadError.value && !project.value ? '未加载' : '保存失败';
    default:
      return '已保存';
  }
});

const savedAtLabel = computed(() => {
  if (!savedAt.value) {
    return '';
  }
  const date = new Date(savedAt.value);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
});

const saveStateHint = computed(() => {
  switch (saveState.value) {
    case 'saving':
      return loading.value ? '正在读取本项目口径…' : '正在保存…';
    case 'invalid':
      return '修正输入后才能保存。';
    case 'dirty':
      return '保存后本项目统计按新口径重算。';
    case 'error':
      return loadError.value && !project.value
        ? '未能读取本项目已保存口径，当前显示默认值（60% / 85%）。'
        : '输入已保留，可重试“保存统计口径”。';
    default:
      return savedAtLabel.value
        ? `已保存 · ${savedAtLabel.value}`
        : `当前为项目已保存口径（及格 ${savedPassSummary.value} · 优秀 ${savedExcellentSummary.value}）。`;
  }
});

const passSummary = computed(() =>
  passValid.value ? formatPctValue(passValue.value as number) : '—',
);
const excellentSummary = computed(() =>
  excellentValid.value ? formatPctValue(excellentValue.value as number) : '—',
);
const savedPassSummary = computed(() =>
  formatPercent(savedAnalytics.value.passLine),
);
const savedExcellentSummary = computed(() =>
  formatPercent(savedAnalytics.value.excellentLine),
);

const scalePass = computed(() =>
  passValid.value ? clampPct(passValue.value as number) : 0,
);
const scaleExcellent = computed(() => {
  const raw = excellentValid.value
    ? clampPct(excellentValue.value as number)
    : 100;
  return Math.max(scalePass.value, raw);
});
const scalePassLabel = computed(() => `${Math.round(scalePass.value * 10) / 10}%`);
const scaleExcellentLabel = computed(
  () => `${Math.round(scaleExcellent.value * 10) / 10}%`,
);

function clearFeedback(): void {
  errorMessage.value = '';
  successMessage.value = '';
}

function onInput(): void {
  clearFeedback();
}

/** 取当前项目最新的完整 settings（优先 store 详情，其次本地缓存/列表）。 */
function currentProjectMeta(): ProjectMeta | null {
  const projectId = props.projectId;
  if (!projectId) {
    return null;
  }
  if (projectsStore.detail?.project.id === projectId) {
    return projectsStore.detail.project;
  }
  if (project.value?.id === projectId) {
    return project.value;
  }
  return projectsStore.projects.find((item) => item.id === projectId) ?? null;
}

/**
 * 把项目数据同步到面板：
 * - `savedAnalytics` 始终跟随项目已保存口径；
 * - 输入框只在「重置 / 用户尚未编辑」时回填，避免覆盖正在输入的值。
 */
function applyProject(
  current: ProjectMeta | null,
  options: { resetInputs?: boolean } = {},
): void {
  const wasDirty = dirty.value;
  project.value = current;
  const next = normalizeProjectThresholds(current?.settings?.analytics);
  const changed = !sameAnalytics(next, savedAnalytics.value);
  savedAnalytics.value = next;
  if (options.resetInputs || !wasDirty) {
    passInput.value = ratioToInput(next.passLine);
    excellentInput.value = ratioToInput(next.excellentLine);
  }
  if (changed && !options.resetInputs) {
    // 外部（项目设置 / 阅卷助手 / 刷新）更新了口径：清掉过期的保存反馈。
    clearFeedback();
  }
}

let loadRequestId = 0;

async function loadProject(): Promise<void> {
  const projectId = props.projectId;
  const requestId = ++loadRequestId;
  loadError.value = '';
  if (!projectId) {
    project.value = null;
    savedAnalytics.value = defaultThresholds();
    passInput.value = ratioToInput(ANALYTICS_DEFAULTS.passLine);
    excellentInput.value = ratioToInput(ANALYTICS_DEFAULTS.excellentLine);
    loading.value = false;
    return;
  }
  // 先用同项目缓存（store 详情 / 列表）即时回填，随后回源取最新详情。
  const cached =
    (projectsStore.detail?.project.id === projectId
      ? projectsStore.detail.project
      : null) ??
    projectsStore.projects.find((item) => item.id === projectId) ??
    null;
  if (cached) {
    applyProject(cached, { resetInputs: true });
  }
  loading.value = true;
  try {
    const detail = await window.neuromark.projects.getDetail(projectId);
    if (requestId !== loadRequestId || props.projectId !== projectId) {
      return;
    }
    applyProject(detail.project, { resetInputs: !cached });
    loadError.value = '';
  } catch (error) {
    if (requestId !== loadRequestId || props.projectId !== projectId) {
      return;
    }
    const fallback = currentProjectMeta();
    if (fallback && fallback.id === projectId) {
      applyProject(fallback, { resetInputs: !cached });
    } else {
      project.value = null;
      savedAnalytics.value = defaultThresholds();
      passInput.value = ratioToInput(ANALYTICS_DEFAULTS.passLine);
      excellentInput.value = ratioToInput(ANALYTICS_DEFAULTS.excellentLine);
      loadError.value =
        error instanceof Error && error.message.trim()
          ? error.message
          : '加载项目设置失败。';
    }
  } finally {
    if (requestId === loadRequestId && props.projectId === projectId) {
      loading.value = false;
    }
  }
}

async function persistAnalytics(
  passPct: number,
  excellentPct: number,
  successCopy: string,
): Promise<boolean> {
  const projectId = props.projectId;
  if (!projectId || saving.value) {
    return false;
  }
  errorMessage.value = '';
  successMessage.value = '';
  const base = currentProjectMeta();
  if (!base || base.id !== projectId) {
    errorMessage.value = '未找到当前项目，无法保存统计口径。';
    return false;
  }
  // 写回项目完整 settings（只替换 analytics），避免覆盖并行数 / 名册 / 旧字段。
  const nextSettings: ProjectSettings = {
    ...base.settings,
    analytics: {
      passLine: percentToRatio(passPct),
      excellentLine: percentToRatio(excellentPct),
    },
  };
  saving.value = true;
  try {
    const updated = await projectsStore.updateProjectSettings(
      projectId,
      nextSettings,
    );
    // 刷新项目详情，保持工作台 / 项目设置 / 统计页与其他面板同步。
    let fresh: ProjectMeta | null = null;
    try {
      const detail = await projectsStore.loadProjectDetail(projectId);
      if (detail && detail.project.id === projectId) {
        fresh = detail.project;
      }
    } catch {
      // 详情刷新失败不影响已保存结果：回退使用 updateSettings 返回的归一化元数据。
    }
    if (props.projectId !== projectId) {
      return true;
    }
    const resolved =
      fresh ??
      (projectsStore.detail?.project.id === projectId
        ? projectsStore.detail.project
        : updated);
    applyProject(resolved, { resetInputs: true });
    loadError.value = '';
    savedAt.value = new Date().toISOString();
    successMessage.value = successCopy;
    const saved = normalizeProjectThresholds(resolved.settings?.analytics);
    emit('saved', {
      passLine: saved.passLine,
      excellentLine: saved.excellentLine,
    });
    return true;
  } catch (error) {
    if (props.projectId === projectId) {
      errorMessage.value =
        error instanceof Error && error.message.trim()
          ? error.message
          : '保存统计口径失败，请稍后重试。';
    }
    return false;
  } finally {
    saving.value = false;
  }
}

function saveAnalytics(): void {
  if (
    !validationOk.value ||
    passValue.value == null ||
    excellentValue.value == null ||
    saving.value
  ) {
    return;
  }
  void persistAnalytics(
    passValue.value,
    excellentValue.value,
    '统计口径已保存；本项目统计将按新口径重新计算。',
  );
}

async function restoreDefaults(): Promise<void> {
  if (saving.value || loading.value) {
    return;
  }
  clearFeedback();
  passInput.value = ratioToInput(ANALYTICS_DEFAULTS.passLine);
  excellentInput.value = ratioToInput(ANALYTICS_DEFAULTS.excellentLine);
  if (sameAnalytics(defaultThresholds(), savedAnalytics.value)) {
    successMessage.value = '当前已是默认口径（60% / 85%）。';
    return;
  }
  await persistAnalytics(
    DEFAULT_PASS_PCT,
    DEFAULT_EXCELLENT_PCT,
    '已恢复默认口径（60% / 85%）；本项目统计将按默认口径重新计算。',
  );
}

// 切换项目：清空反馈并重新读取该项目口径。
watch(
  () => props.projectId,
  () => {
    clearFeedback();
    savedAt.value = '';
    loadError.value = '';
    void loadProject();
  },
  { immediate: true },
);

// 同一项目的外部刷新（保存项目设置 / 阅卷助手更新 / 本组件保存后 loadProjectDetail）。
watch(
  () => {
    const detail = projectsStore.detail;
    if (!detail || detail.project.id !== props.projectId) {
      return null;
    }
    return detail.project;
  },
  (next) => {
    if (!next || next.id !== props.projectId) {
      return;
    }
    applyProject(next, { resetInputs: false });
  },
  { deep: true },
);
</script>

<template>
  <div class="analytics-panel">
    <div class="analytics-grid">
      <section
        class="glass-panel settings-card threshold-card"
        aria-labelledby="analytics-threshold-title"
      >
        <div class="card-head">
          <div>
            <h3 id="analytics-threshold-title" class="card-title">统计口径</h3>
            <p class="card-copy">
              统计口径为当前项目单独设置；按整卷得分率判定及格 / 优秀，不改成绩。
            </p>
          </div>
          <span class="scope-chip">本项目</span>
        </div>

        <div
          v-if="loadError"
          class="inline-feedback inline-feedback--error analytics-load-error"
          role="alert"
        >
          读取项目统计口径失败：{{ loadError }}
        </div>

        <div class="threshold-fields">
          <div class="threshold-field">
            <label class="threshold-label" for="analytics-pass-line">
              及格线（%）
            </label>
            <div
              class="threshold-control"
              :class="{ 'is-invalid': Boolean(passError) }"
            >
              <input
                id="analytics-pass-line"
                v-model="passInput"
                class="analytics-input analytics-pass-input"
                type="number"
                inputmode="decimal"
                min="0"
                max="100"
                step="1"
                aria-label="及格线"
                :aria-invalid="Boolean(passError)"
                :aria-describedby="
                  passError ? 'analytics-pass-error' : 'analytics-pass-hint'
                "
                @input="onInput"
              />
              <span class="threshold-unit" aria-hidden="true">%</span>
            </div>
            <p
              v-if="passError"
              id="analytics-pass-error"
              class="field-error"
              role="alert"
            >
              {{ passError }}
            </p>
            <p v-else id="analytics-pass-hint" class="field-hint">
              得分率 ≥ 及格线记为及格
            </p>
          </div>

          <div class="threshold-field">
            <label class="threshold-label" for="analytics-excellent-line">
              优秀线（%）
            </label>
            <div
              class="threshold-control"
              :class="{ 'is-invalid': Boolean(excellentError) }"
            >
              <input
                id="analytics-excellent-line"
                v-model="excellentInput"
                class="analytics-input analytics-excellent-input"
                type="number"
                inputmode="decimal"
                min="0"
                max="100"
                step="1"
                aria-label="优秀线"
                :aria-invalid="Boolean(excellentError)"
                :aria-describedby="
                  excellentError
                    ? 'analytics-excellent-error'
                    : 'analytics-excellent-hint'
                "
                @input="onInput"
              />
              <span class="threshold-unit" aria-hidden="true">%</span>
            </div>
            <p
              v-if="excellentError"
              id="analytics-excellent-error"
              class="field-error"
              role="alert"
            >
              {{ excellentError }}
            </p>
            <p v-else id="analytics-excellent-hint" class="field-hint">
              得分率 ≥ 优秀线记为优秀，须高于及格线
            </p>
          </div>
        </div>

        <p v-if="orderError" class="field-error field-error--order" role="alert">
          {{ orderError }}
        </p>

        <div class="threshold-scale" aria-hidden="true">
          <div class="scale-track">
            <span
              class="scale-zone scale-zone--pass"
              :style="{ width: `${scalePass}%` }"
            />
            <span
              class="scale-zone scale-zone--excellent"
              :style="{
                left: `${scalePass}%`,
                width: `${Math.max(0, scaleExcellent - scalePass)}%`,
              }"
            />
          </div>
          <div class="scale-labels">
            <span>0%</span>
            <span>及格 {{ scalePassLabel }}</span>
            <span>优秀 {{ scaleExcellentLabel }}</span>
            <span>100%</span>
          </div>
        </div>

        <dl class="threshold-summary">
          <div class="summary-item">
            <dt>当前及格线</dt>
            <dd>{{ passSummary }}</dd>
          </div>
          <div class="summary-item">
            <dt>当前优秀线</dt>
            <dd>{{ excellentSummary }}</dd>
          </div>
          <div class="summary-item summary-item--saved">
            <dt>本项目已保存口径</dt>
            <dd class="summary-saved">
              及格 {{ savedPassSummary }} · 优秀 {{ savedExcellentSummary }}
            </dd>
          </div>
        </dl>

        <div class="save-row">
          <div class="save-status">
            <span
              class="status-dot"
              :class="`status-dot--${saveState}`"
              aria-hidden="true"
            />
            <div class="save-status-copy">
              <span class="save-status-title" role="status" aria-live="polite">
                {{ saveStateLabel }}
              </span>
              <span class="save-status-hint">{{ saveStateHint }}</span>
            </div>
          </div>
          <div class="threshold-actions">
            <n-button
              class="analytics-restore"
              size="small"
              secondary
              :disabled="saving || loading"
              @click="restoreDefaults"
            >
              恢复默认
            </n-button>
            <n-button
              class="analytics-save"
              size="small"
              type="primary"
              :loading="saving"
              :disabled="!canSave"
              @click="saveAnalytics"
            >
              保存统计口径
            </n-button>
          </div>
        </div>

        <div
          v-if="errorMessage"
          class="inline-feedback inline-feedback--error"
          role="alert"
        >
          保存失败：{{ errorMessage }} 输入已保留，可重试。
        </div>
        <div
          v-else-if="successMessage"
          class="inline-feedback inline-feedback--success"
          role="status"
          aria-live="polite"
        >
          {{ successMessage }}
        </div>
      </section>

      <aside class="analytics-side">
        <section
          class="glass-panel settings-card explain-card"
          aria-labelledby="analytics-explain-title"
        >
          <h3 id="analytics-explain-title" class="card-title">口径说明</h3>

          <div class="formula-list">
            <div class="formula-row">
              <span class="formula-badge">及格率</span>
              <span class="formula-text">
                总分 ≥ 及格线 × 满分 的答卷 ÷ 参与统计答卷
              </span>
            </div>
            <div class="formula-row">
              <span class="formula-badge formula-badge--bright">优秀率</span>
              <span class="formula-text">
                总分 ≥ 优秀线 × 满分 的答卷 ÷ 参与统计答卷
              </span>
            </div>
          </div>

          <ul class="explain-list">
            <li>
              <strong>参与统计：</strong>仅已出分且参与统计的答卷；缺考 / 未参与不计入分母。
            </li>
            <li>
              <strong>不改成绩：</strong>只影响学情与导出解读。
            </li>
            <li>
              <strong>按项目生效：</strong>每个项目单独保存；保存后本项目统计按新口径计算，不影响其他项目。
            </li>
            <li>
              <strong>只读展示：</strong>「统计与导出」只读展示本项目口径。
            </li>
          </ul>
          <p class="explain-foot">
            保存后切到「统计与导出」即可查看本项目学情；其他项目互不影响。
          </p>
        </section>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.analytics-panel {
  display: grid;
  gap: 14px;
  min-width: 0;
}

.analytics-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr);
  align-items: start;
  gap: 14px;
  min-width: 0;
}

.settings-card {
  min-width: 0;
  padding: 18px 20px;
}

.card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
}

.card-title {
  margin: 0;
  color: #0f172a;
  font-size: 16px;
  font-weight: 700;
  letter-spacing: -0.01em;
  line-height: 1.4;
}

.card-copy {
  margin: 5px 0 0;
  max-width: 720px;
  color: #64748b;
  font-size: 12.5px;
  line-height: 1.65;
}

.scope-chip {
  flex: none;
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

.threshold-fields {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
  margin-top: 16px;
}

.threshold-field {
  min-width: 0;
}

.threshold-label {
  display: block;
  margin-bottom: 6px;
  color: #0f172a;
  font-size: 13px;
  font-weight: 700;
  line-height: 1.5;
}

.threshold-control {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 44px;
  padding: 0 12px;
  background: #ffffff;
  border: 1px solid rgba(148, 163, 184, 0.34);
  border-radius: 13px;
  transition:
    border-color 0.18s ease,
    box-shadow 0.18s ease;
}

.threshold-control:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb, 14, 122, 124), 0.14);
}

.threshold-control.is-invalid {
  border-color: rgba(220, 38, 38, 0.52);
  box-shadow: 0 0 0 3px rgba(220, 38, 38, 0.1);
}

.analytics-input {
  flex: 1 1 auto;
  width: 100%;
  min-width: 0;
  height: 100%;
  padding: 0;
  color: #0f172a;
  font: inherit;
  font-size: 16px;
  font-weight: 700;
  line-height: 1.4;
  font-variant-numeric: tabular-nums;
  background: transparent;
  border: 0;
  outline: none;
}

.analytics-input:focus-visible {
  outline: none;
}

.analytics-input::-webkit-outer-spin-button,
.analytics-input::-webkit-inner-spin-button {
  margin: 0;
  -webkit-appearance: none;
}

.analytics-input[type='number'] {
  -moz-appearance: textfield;
  appearance: textfield;
}

.threshold-unit {
  flex: none;
  color: #64748b;
  font-size: 13px;
  font-weight: 600;
  line-height: 1;
}

.field-hint {
  margin: 6px 0 0;
  color: #64748b;
  font-size: 12px;
  line-height: 1.6;
}

.field-error {
  margin: 6px 0 0;
  color: #b42318;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.6;
}

.field-error--order {
  margin-top: 12px;
  padding: 9px 12px;
  background: rgba(239, 68, 68, 0.06);
  border: 1px solid rgba(220, 38, 38, 0.18);
  border-radius: 12px;
}

.threshold-scale {
  margin-top: 18px;
}

.scale-track {
  position: relative;
  height: 10px;
  overflow: hidden;
  background: rgba(148, 163, 184, 0.16);
  border-radius: 999px;
}

.scale-zone {
  position: absolute;
  top: 0;
  bottom: 0;
}

.scale-zone--pass {
  left: 0;
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.22);
}

.scale-zone--excellent {
  background: linear-gradient(
    90deg,
    var(--accent, #0e7a7c),
    var(--accent-bright, #0f8b8d)
  );
}

.scale-labels {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 4px 10px;
  margin-top: 6px;
  color: #64748b;
  font-size: 12px;
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
}

.threshold-summary {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  margin: 16px 0 0;
}

.summary-item {
  padding: 11px 12px;
  background: rgba(248, 250, 252, 0.82);
  border: 1px solid rgba(148, 163, 184, 0.18);
  border-radius: 14px;
  min-width: 0;
}

.summary-item--saved {
  grid-column: 1 / -1;
  background: var(--accent-soft, #e6f6f4);
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.14);
}

.summary-item dt {
  color: #64748b;
  font-size: 12px;
  line-height: 1.5;
}

.summary-item dd {
  margin: 3px 0 0;
  color: #0f172a;
  font-size: 20px;
  font-weight: 700;
  line-height: 1.25;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}

.summary-item--saved dd {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.55;
}

.summary-saved {
  color: var(--accent-ink, #0f5661) !important;
}

.save-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid rgba(148, 163, 184, 0.2);
}

.save-status {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  min-width: 0;
}

.status-dot {
  flex: none;
  width: 9px;
  height: 9px;
  margin-top: 5px;
  border-radius: 50%;
}

.status-dot--saved {
  background: #16a34a;
  box-shadow: 0 0 0 3px rgba(22, 163, 74, 0.14);
}

.status-dot--dirty {
  background: #d97706;
  box-shadow: 0 0 0 3px rgba(217, 119, 6, 0.14);
}

.status-dot--error {
  background: #dc2626;
  box-shadow: 0 0 0 3px rgba(220, 38, 38, 0.14);
}

.status-dot--invalid {
  background: #dc2626;
  box-shadow: 0 0 0 3px rgba(220, 38, 38, 0.14);
}

.status-dot--saving {
  background: var(--accent);
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb, 14, 122, 124), 0.16);
}

.save-status-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.save-status-title {
  color: #0f172a;
  font-size: 13.5px;
  font-weight: 700;
  line-height: 1.45;
}

.save-status-hint {
  color: #64748b;
  font-size: 12px;
  line-height: 1.55;
}

.threshold-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.inline-feedback {
  margin-top: 12px;
  padding: 10px 14px;
  font-size: 13px;
  line-height: 1.65;
  border-radius: 14px;
}

.inline-feedback--error {
  color: #b42318;
  background: rgba(239, 68, 68, 0.07);
  border: 1px solid rgba(220, 38, 38, 0.2);
}

.inline-feedback--success {
  color: #0f5661;
  background: var(--accent-soft, #e6f6f4);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.18);
}

.analytics-side {
  display: grid;
  gap: 14px;
  min-width: 0;
}

.explain-card {
  display: flex;
  flex-direction: column;
  gap: 11px;
}

.formula-list {
  display: grid;
  gap: 8px;
}

.formula-row {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 9px 10px;
  background: rgba(248, 250, 252, 0.84);
  border: 1px solid rgba(148, 163, 184, 0.18);
  border-radius: 13px;
}

.formula-badge {
  flex: none;
  display: inline-flex;
  align-items: center;
  min-height: 22px;
  padding: 1px 8px;
  color: var(--accent-ink, #0f5661);
  font-size: 12px;
  font-weight: 700;
  line-height: 1.5;
  white-space: nowrap;
  background: var(--accent-soft, #e6f6f4);
  border-radius: 999px;
}

.formula-badge--bright {
  color: #0f172a;
  background: linear-gradient(
    90deg,
    rgba(var(--accent-rgb, 14, 122, 124), 0.2),
    rgba(var(--accent-rgb, 14, 122, 124), 0.1)
  );
}

.formula-text {
  min-width: 0;
  padding-top: 1px;
  color: #334155;
  font-size: 12.5px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.explain-list {
  display: grid;
  gap: 7px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.explain-list li {
  position: relative;
  padding-left: 14px;
  color: #475569;
  font-size: 12.5px;
  line-height: 1.7;
}

.explain-list li::before {
  content: '';
  position: absolute;
  top: 8px;
  left: 2px;
  width: 5px;
  height: 5px;
  background: var(--accent);
  border-radius: 50%;
}

.explain-list strong {
  color: #0f172a;
  font-weight: 700;
}

.explain-foot {
  margin: 0;
  color: #64748b;
  font-size: 12px;
  line-height: 1.6;
}

/* 纯白简洁（plain）下的面板底色。 */
:global(html[data-surface='plain']) .threshold-control,
:global(html[data-surface='plain']) .summary-item,
:global(html[data-surface='plain']) .formula-row {
  background: #ffffff;
}

:global(html[data-surface='plain']) .summary-item--saved {
  background: var(--accent-soft, #e6f6f4);
}

@media (max-width: 1100px) {
  .analytics-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (max-width: 720px) {
  .threshold-fields,
  .threshold-summary {
    grid-template-columns: minmax(0, 1fr);
  }

  .summary-item--saved {
    grid-column: auto;
  }
}
</style>
