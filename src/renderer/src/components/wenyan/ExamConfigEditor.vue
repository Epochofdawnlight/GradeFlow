<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import {
  NAlert,
  NButton,
  NInput,
  NInputNumber,
  NSelect,
  NSwitch,
  NTag,
  useMessage,
} from 'naive-ui';
import type {
  LocalOcrStatus,
  WenyanExamConfigInput,
  WenyanQuestion,
} from '@preload/contracts';
import ReferenceAnswerGeneratorModal from '@/components/wenyan/ReferenceAnswerGeneratorModal.vue';
import { useModelsStore } from '@/stores/models';
import { useWenyanStore } from '@/stores/wenyan';

const props = defineProps<{
  config: WenyanExamConfigInput;
  disabled?: boolean;
  /**
   * 分区渲染（供评分细则副栏、项目设置的各小项卡片复用）：
   * - all：全部显示（默认，兼容旧用法）
   * - context：考试与学情 + 参考答案原文 + 材料映射（旧「上下文设置」，兼容旧用法）
   * - rubric：只显示题目与评分细则
   * - exam：只显示考试与学情
   * - reference：只显示参考答案原文（含「从题目图片生成参考答案」）
   * - materials：只显示材料映射
   *
   * 每个渲染出的分区根元素都带 `.context-section` 与
   * `data-section="exam|reference|materials|rubric"`，便于父级/测试定位。
   */
  section?: 'all' | 'context' | 'rubric' | 'exam' | 'reference' | 'materials';
  /** 高亮并滚动到指定题号的题目卡（副栏与 chat 联动）。 */
  highlightQid?: string;
  /** 窄栏紧凑模式（副栏传 true）：字段单列、间距与标题更小。 */
  compact?: boolean;
}>();

const emit = defineEmits<{
  /**
   * 材料映射校验状态：父组件据此禁用「保存配置」并在 saveDraft 中拦截，
   * 避免非法 JSON 被静默丢弃（文本框内容仍保留，等待用户修正）。
   */
  (event: 'materials-state', payload: MaterialsState): void;
}>();

interface MaterialsState {
  valid: boolean;
  error: string;
  usingSample: boolean;
}

const router = useRouter();
const message = useMessage();
const modelsStore = useModelsStore();
const wenyanStore = useWenyanStore();
const showReferenceGenerator = ref(false);
const rootRef = ref<HTMLElement | null>(null);
const localOcrStatus = ref<LocalOcrStatus | null>(null);
const expandedOverrideKeys = ref<Record<string, boolean>>({});

const questionPassModeOptions = [
  { label: '跟随全局', value: 'inherit' },
  { label: '仅人工批改（跳过 AI）', value: 'manual' },
  { label: '两步阅卷（先 OCR 再判分）', value: 'two-pass' },
  { label: '单次调用（图片直发判分模型）', value: 'single' },
];

const graderOverrideOptions = computed(() => [
  { label: '跟随全局判分模型', value: '' },
  ...modelsStore.profiles.map((p) => ({
    label: `${p.alias} (${p.modelId})`,
    value: p.id,
  })),
]);

const ocrOverrideOptions = computed(() => [
  { label: '跟随全局识别方式', value: '' },
  { label: '本地 PaddleOCR-VL-1.8', value: '__local__' },
  ...modelsStore.profiles
    .filter((p) => p.supportsVision)
    .map((p) => ({
      label: `${p.alias} (${p.modelId})`,
      value: p.id,
    })),
]);

function questionOverrideKey(question: WenyanQuestion, index: number): string {
  return `${index}:${String(question.id || '')}`;
}

function isOverrideExpanded(question: WenyanQuestion, index: number): boolean {
  return Boolean(expandedOverrideKeys.value[questionOverrideKey(question, index)]);
}

function toggleOverrideExpanded(question: WenyanQuestion, index: number): void {
  const key = questionOverrideKey(question, index);
  expandedOverrideKeys.value = {
    ...expandedOverrideKeys.value,
    [key]: !expandedOverrideKeys.value[key],
  };
}

function questionPassModeValue(
  question: WenyanQuestion,
): 'inherit' | 'manual' | 'two-pass' | 'single' {
  if (question.type === 'manual' || question.passModeOverride === 'manual') {
    return 'manual';
  }
  if (question.passModeOverride === 'single' || question.passModeOverride === 'two-pass') {
    return question.passModeOverride;
  }
  return 'inherit';
}

function updateQuestionPassMode(
  question: WenyanQuestion,
  value: 'inherit' | 'manual' | 'two-pass' | 'single',
): void {
  if (value === 'manual') {
    question.passModeOverride = 'manual';
    question.type = 'manual';
    return;
  }
  question.passModeOverride = value === 'inherit' ? undefined : value;
  if (question.type === 'manual') {
    question.type = 'ai';
  }
}

function questionModeShortLabel(question: WenyanQuestion): string {
  const mode = questionPassModeValue(question);
  if (mode === 'manual') return '仅人工';
  if (mode === 'single') return '单次调用';
  if (mode === 'two-pass') return '两步阅卷';
  return props.config.passMode === 'single' ? '跟随(单次)' : '跟随(两步)';
}

function isQuestionTwoPassEffective(question: WenyanQuestion): boolean {
  const mode = questionPassModeValue(question);
  if (mode === 'manual' || mode === 'single') {
    return false;
  }
  if (mode === 'two-pass') {
    return true;
  }
  return props.config.passMode !== 'single';
}

function questionOverrideBadges(question: WenyanQuestion): string[] {
  const badges: string[] = [];
  const mode = questionPassModeValue(question);
  if (mode === 'manual') {
    badges.push('仅人工');
    return badges;
  }
  if (mode === 'single') {
    badges.push('单次调用');
  } else if (mode === 'two-pass') {
    badges.push('两步阅卷');
  }
  if (question.graderProfileId) {
    const p = modelsStore.profiles.find((x) => x.id === question.graderProfileId);
    badges.push(`判分: ${p?.alias || '指定模型'}`);
  }
  if (question.ocrProfileId && isQuestionTwoPassEffective(question)) {
    if (question.ocrProfileId === '__local__') {
      badges.push('识别: 本地OCR');
    } else {
      const p = modelsStore.profiles.find((x) => x.id === question.ocrProfileId);
      badges.push(`识别: ${p?.alias || '指定模型'}`);
    }
  }
  return badges;
}

onMounted(() => {
  if (!modelsStore.profiles.length) {
    void modelsStore.bootstrap().catch(() => undefined);
  }
});

async function refreshLocalOcrBrief(): Promise<void> {
  if (!window.neuromark?.wenyan?.getLocalOcrStatus) return;
  try {
    localOcrStatus.value = await window.neuromark.wenyan.getLocalOcrStatus(false);
  } catch {
    // ignore brief status error
  }
}

function goLocalOcrCenter(): void {
  void router.push({ path: '/models', query: { tab: 'local-ocr' } });
}

watch(
  () => props.config.recognitionEngine,
  (engine) => {
    if (engine === 'local') {
      void refreshLocalOcrBrief();
    }
  },
  { immediate: true },
);

const activeSection = computed(() => props.section ?? 'all');
const showExamSection = computed(() =>
  ['all', 'context', 'exam'].includes(activeSection.value),
);
const showReferenceSection = computed(() =>
  ['all', 'context', 'reference'].includes(activeSection.value),
);
const showMaterialsSection = computed(() =>
  ['all', 'context', 'materials'].includes(activeSection.value),
);
const showRubricSection = computed(() =>
  ['all', 'rubric'].includes(activeSection.value),
);

function isHighlighted(question: WenyanQuestion): boolean {
  const target = String(props.highlightQid ?? '').trim();
  return Boolean(target) && String(question.id) === target;
}

/** 在副栏滚动容器内把高亮题目卡滚到可视区域顶部（尊重减少动效偏好）。 */
function scrollToHighlightedQuestion(qid: string): void {
  const cards = Array.from(
    rootRef.value?.querySelectorAll<HTMLElement>('.question-card') ?? [],
  );
  const target = cards.find((card) => (card.dataset.qid ?? '') === qid);
  if (!target) {
    return;
  }
  const reduceMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  target.scrollIntoView({
    block: 'start',
    behavior: reduceMotion ? 'auto' : 'smooth',
  });
}

watch(
  () => [props.highlightQid, props.section] as const,
  async ([qid]) => {
    const target = String(qid ?? '').trim();
    if (!target) {
      return;
    }
    await nextTick();
    scrollToHighlightedQuestion(target);
  },
  { immediate: true, flush: 'post' },
);

function handleReferenceApplied(markdown: string): void {
  props.config.referenceText = markdown;
  message.success('已填入参考答案原文，请检查后保存或生成评分细则。');
}

/* --------------------------------------------------------------------------
 * 材料映射（第八轮修复）
 *
 * - 为空时预填示例 JSON（未编辑示例直接保存不会落库，仍按 `{}` 保存）；
 * - 非法输入保留文本 + 行内 `.materials-warning` 并 emit `materials-state`，父组件禁用/拦截保存；
 * - 合法输入即时写入 `props.config.materials` 并持久化；空文本 / `{}` 视为清空（合法）；
 * - 外部 config 变化（保存后回读、阅卷助手应用、切项目）只在「与当前有效文本不等价」时重写文本；
 *   非法文本不会被外部变化覆盖（避免输入消失）。
 * ------------------------------------------------------------------------ */
const MATERIALS_SAMPLE_JSON =
  '{\n  "16": "（示例）阅读材料原文：……",\n  "17": "（示例）另一段材料……"\n}';
const MATERIALS_FORMAT_HINT = 'JSON 对象：{"题号": "材料内容"}';

const materialsText = ref(MATERIALS_SAMPLE_JSON);
const materialsError = ref('');
/** 用户是否编辑过材料文本；false 且文本仍为示例时，保存按空映射 `{}` 处理（示例不落库）。 */
const materialsTouched = ref(false);
/** 当前有效文本对应的规范化 JSON（用于判断外部 config 变化是否等价，避免覆盖用户排版）。 */
let lastValidMaterialsKey = '{}';

function plainMaterials(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function canonicalMaterials(value: unknown): string {
  try {
    return JSON.stringify(plainMaterials(value));
  } catch {
    return '{}';
  }
}

function materialsPayload(): MaterialsState {
  return {
    valid: !materialsError.value,
    error: materialsError.value,
    usingSample: !materialsTouched.value && materialsText.value === MATERIALS_SAMPLE_JSON,
  };
}

function emitMaterialsState(): void {
  // 只有真正渲染材料映射的实例才上报校验状态：项目设置会把 exam / reference /
  // materials 拆成三个实例，exam/reference 若也上报 valid=true 会覆盖 materials
  // 实例的非法状态。旧用法（all / context / materials）行为不变。
  if (!showMaterialsSection.value) {
    return;
  }
  emit('materials-state', materialsPayload());
}

function applyMaterialsFromExternal(value: unknown): void {
  const external = plainMaterials(value);
  const externalKey = canonicalMaterials(external);
  // 与当前有效文本等价：保留用户输入内容/排版（含刚保存后的回读）。
  if (externalKey === lastValidMaterialsKey) {
    return;
  }
  // 当前文本非法：保留用户输入与错误提示，不覆盖（保存已被父组件拦截）。
  if (materialsError.value) {
    return;
  }
  materialsTouched.value = false;
  materialsError.value = '';
  if (Object.keys(external).length) {
    materialsText.value = JSON.stringify(external, null, 2);
  } else {
    materialsText.value = MATERIALS_SAMPLE_JSON;
  }
  lastValidMaterialsKey = externalKey;
  emitMaterialsState();
}

function initMaterials(value: unknown): void {
  const external = plainMaterials(value);
  materialsError.value = '';
  materialsTouched.value = false;
  if (Object.keys(external).length) {
    materialsText.value = JSON.stringify(external, null, 2);
  } else {
    materialsText.value = MATERIALS_SAMPLE_JSON;
  }
  lastValidMaterialsKey = canonicalMaterials(external);
}

function parseMaterialsText(
  text: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed) {
    return { ok: true, value: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      error: '材料映射 JSON 有误：请检查括号、引号和逗号。',
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      error: `${MATERIALS_FORMAT_HINT}，例如 {"16": "阅读材料原文…"}。`,
    };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

initMaterials(props.config.materials);

watch(
  () => props.config.materials,
  (value) => {
    applyMaterialsFromExternal(value);
  },
  { deep: true, flush: 'sync' },
);

onMounted(() => {
  emitMaterialsState();
});

const typeOptions = [
  { label: '主观题（AI 判分）', value: 'ai' },
  { label: '精确匹配（填空/简答）', value: 'exact' },
  { label: '数值题', value: 'numeric' },
  { label: '多空题', value: 'multi' },
  { label: '关键词题', value: 'keyword' },
  { label: '正则题', value: 'regex' },
  { label: '仅人工判分', value: 'manual' },
  { label: '选择题（机读/人工）', value: 'choice' },
];

const recognitionOptions = [
  { label: '云端视觉模型', value: 'cloud' },
  { label: '本地 PaddleOCR-VL-1.8', value: 'local' },
];

const passModeOptions = [
  { label: '两步阅卷（先 OCR 再判分，重批自动复用抄录）', value: 'two-pass' },
  { label: '单次调用（图片直发判分模型）', value: 'single' },
];

function addQuestion(): void {
  const numericIds = props.config.questions
    .map((question) => Number(question.id))
    .filter((value) => Number.isFinite(value));
  let next = numericIds.length ? Math.max(...numericIds) + 1 : 1;
  const existing = new Set(props.config.questions.map((q) => String(q.id)));
  while (existing.has(String(next))) {
    next += 1;
  }
  props.config.questions.push({
    id: String(next),
    label: '',
    type: 'ai',
    points: 10,
    standard: '',
    rubric: { text: '' },
  });
}

function removeQuestion(index: number): void {
  props.config.questions.splice(index, 1);
}

function updateMaterials(text: string): void {
  materialsText.value = text;
  materialsTouched.value = true;
  // 原样回到示例：仍视为「未编辑示例」，保存不落库，避免示例数据污染项目。
  if (text === MATERIALS_SAMPLE_JSON) {
    materialsTouched.value = false;
    materialsError.value = '';
    lastValidMaterialsKey = '{}';
    if (Object.keys(plainMaterials(props.config.materials)).length) {
      props.config.materials = {};
    }
    emitMaterialsState();
    return;
  }
  const parsed = parseMaterialsText(text);
  if (!parsed.ok) {
    materialsError.value = parsed.error;
    emitMaterialsState();
    return;
  }
  materialsError.value = '';
  lastValidMaterialsKey = canonicalMaterials(parsed.value);
  props.config.materials = parsed.value;
  emitMaterialsState();
}

function onMaterialsInput(event: Event): void {
  updateMaterials((event.target as HTMLTextAreaElement).value);
}

function fillSample(): void {
  if (props.disabled) {
    return;
  }
  materialsText.value = MATERIALS_SAMPLE_JSON;
  materialsTouched.value = false;
  materialsError.value = '';
  lastValidMaterialsKey = '{}';
  // 「填入示例」= 回到未编辑示例：清空草稿中的材料映射，保存时不会把示例写进项目。
  if (Object.keys(plainMaterials(props.config.materials)).length) {
    props.config.materials = {};
  }
  emitMaterialsState();
}

function keywordsText(question: WenyanQuestion): string {
  if (Array.isArray(question.keywords)) {
    return question.keywords.join('，');
  }
  return String(question.keywords ?? '');
}

function setKeywords(question: WenyanQuestion, value: string): void {
  question.keywords = value;
}
</script>

<template>
  <div
    ref="rootRef"
    class="exam-config"
    :class="{ 'is-compact': compact }"
  >
    <template v-if="showExamSection">
    <section class="config-section context-section" data-section="exam">
      <div class="section-heading">
        <div>
          <h3>考试与学情</h3>
        </div>
      </div>
      <div class="field-grid">
        <label class="field">
          <span class="field-label">学科</span>
          <n-input
            :value="config.subject"
            :disabled="disabled"
            placeholder="例如：数学、语文、英语"
            @update:value="config.subject = $event"
          />
        </label>
        <label class="field">
          <span class="field-label">学段</span>
          <n-input
            :value="config.stage"
            :disabled="disabled"
            placeholder="例如：高一、初三"
            @update:value="config.stage = $event"
          />
        </label>
        <label class="field">
          <span class="field-label">批阅模式</span>
          <n-select
            :value="config.passMode"
            :disabled="disabled"
            :options="passModeOptions"
            @update:value="config.passMode = $event"
          />
        </label>
        <label class="field">
          <span class="field-label">识别方式</span>
          <n-select
            :value="config.recognitionEngine"
            :disabled="disabled"
            :options="recognitionOptions"
            @update:value="config.recognitionEngine = $event"
          />
        </label>
      </div>
      <div
        v-if="config.recognitionEngine === 'local'"
        class="local-ocr-brief"
      >
        <div class="local-ocr-brief-info">
          <n-tag
            size="small"
            round
            :type="localOcrStatus?.ready ? 'success' : 'warning'"
          >
            {{ localOcrStatus?.ready ? '本地 PaddleOCR 已就绪' : '本地 PaddleOCR 未安装' }}
          </n-tag>
          <span class="local-ocr-brief-text">
            {{
              localOcrStatus?.ready
                ? '原图不出本机，识别时自动按需启动'
                : '请先在模型中心下载或导入引擎与权重'
            }}
          </span>
        </div>
        <n-button size="tiny" secondary type="primary" @click="goLocalOcrCenter">
          去模型中心配置
        </n-button>
      </div>
      <div class="field-grid">
        <label class="field field-wide">
          <span class="field-label">全局评分要求 / 注意事项</span>
          <n-input
            :value="config.notes"
            type="textarea"
            :autosize="{ minRows: 2, maxRows: 5 }"
            :disabled="disabled"
            placeholder="例如：写错题号不给分；计算题需写出关键步骤才给过程分。"
            @update:value="config.notes = $event"
          />
        </label>
      </div>
      <div class="field-grid">
        <label class="field">
          <span class="field-label">识别把握阈值（低于此值提示人工留意）</span>
          <n-input-number
            :value="config.confidenceThreshold"
            :disabled="disabled"
            :min="0"
            :max="1"
            :step="0.05"
            style="width: 100%"
            @update:value="config.confidenceThreshold = $event ?? 0.75"
          />
        </label>
        <label class="field">
          <span class="field-label">分值取整粒度</span>
          <n-input-number
            :value="config.rounding"
            :disabled="disabled"
            :min="0.01"
            :max="10"
            :step="0.1"
            style="width: 100%"
            @update:value="config.rounding = $event ?? 0.5"
          />
        </label>
        <label class="field field-inline">
          <span class="field-label">忽略老师红笔批改</span>
          <n-switch
            :value="config.ignoreRedInk"
            :disabled="disabled"
            @update:value="config.ignoreRedInk = $event"
          />
        </label>
      </div>
    </section>
    </template>

    <template v-if="showReferenceSection">
    <section class="config-section context-section" data-section="reference">
      <div class="section-heading">
        <div>
          <h3>参考答案原文</h3>
          <p>
            用于“AI 生成评分细则”；也可直接用各题标准答案拼装。
          </p>
        </div>
        <n-button
          size="small"
          secondary
          type="primary"
          :disabled="disabled || !wenyanStore.projectId"
          @click="showReferenceGenerator = true"
        >
          从题目图片生成参考答案…
        </n-button>
      </div>
      <n-input
        :value="config.referenceText"
        type="textarea"
        :autosize="{ minRows: 5, maxRows: 14 }"
        :disabled="disabled"
        placeholder="粘贴完整的参考答案原文。若这里留空，生成细则时会使用各题的标准答案拼成参考答案。"
        @update:value="config.referenceText = $event"
      />
    </section>
    </template>

    <template v-if="showRubricSection">
    <section class="config-section context-section" data-section="rubric">
      <div class="section-heading">
        <div>
          <h3>题目与评分细则</h3>
        </div>
        <n-button
          size="small"
          dashed
          type="primary"
          :disabled="disabled"
          @click="addQuestion"
        >
          + 添加题目
        </n-button>
      </div>

      <div v-if="!config.questions.length" class="questions-empty">
        还没有题目。先添加题目，再为每道题填写标准答案和评分细则。
      </div>

      <div class="question-list">
        <article
          v-for="(question, index) in config.questions"
          :key="`${index}-${question.id}`"
          class="question-card"
          :class="{ 'is-highlighted': isHighlighted(question) }"
          :data-qid="String(question.id)"
        >
          <header class="question-head">
            <div class="question-head-main">
              <div class="question-index">第 {{ index + 1 }} 题</div>
              <n-tag
                v-for="badge in questionOverrideBadges(question)"
                :key="badge"
                size="tiny"
                round
                :type="badge === '仅人工' ? 'warning' : 'info'"
                :bordered="false"
              >
                {{ badge }}
              </n-tag>
            </div>
            <div class="question-head-actions">
              <n-button
                size="tiny"
                secondary
                type="primary"
                class="question-mode-trigger"
                :disabled="disabled"
                @click="toggleOverrideExpanded(question, index)"
              >
                {{
                  isOverrideExpanded(question, index)
                    ? '收起模型/模式 ▴'
                    : `模型/模式 · ${questionModeShortLabel(question)} ▾`
                }}
              </n-button>
              <n-button
                size="tiny"
                quaternary
                type="error"
                :disabled="disabled"
                @click="removeQuestion(index)"
              >
                删除
              </n-button>
            </div>
          </header>

          <div
            v-if="isOverrideExpanded(question, index)"
            class="question-override-box"
          >
            <div class="override-science-tip">
              💡 理科卷子（数理化生等）或含画图、几何、受力分析、复杂公式的题目，建议设为<strong>「单次调用」</strong>并选用较强的多模态视觉模型，避免两步文字抄录丢失图形与公式。
            </div>
            <label class="field">
              <span class="field-label">本题批阅方式</span>
              <n-select
                size="small"
                :value="questionPassModeValue(question)"
                :disabled="disabled"
                :options="questionPassModeOptions"
                @update:value="updateQuestionPassMode(question, $event)"
              />
            </label>
            <label
              v-if="questionPassModeValue(question) !== 'manual'"
              class="field"
            >
              <span class="field-label">本题判分模型</span>
              <n-select
                size="small"
                :value="String(question.graderProfileId || '')"
                :disabled="disabled"
                :options="graderOverrideOptions"
                @update:value="question.graderProfileId = $event || undefined"
              />
            </label>
            <label
              v-if="isQuestionTwoPassEffective(question)"
              class="field"
            >
              <span class="field-label">本题识别模型</span>
              <n-select
                size="small"
                :value="String(question.ocrProfileId || '')"
                :disabled="disabled"
                :options="ocrOverrideOptions"
                @update:value="question.ocrProfileId = $event || undefined"
              />
            </label>
          </div>

          <div class="question-fields">
            <label class="field">
              <span class="field-label">题号</span>
              <n-input
                :value="question.id"
                :disabled="disabled"
                placeholder="例如 16 或 16(1)"
                @update:value="question.id = $event"
              />
            </label>
            <label class="field">
              <span class="field-label">标题 / 备注</span>
              <n-input
                :value="question.label"
                :disabled="disabled"
                placeholder="例如：函数单调性证明"
                @update:value="question.label = $event"
              />
            </label>
            <label class="field">
              <span class="field-label">题型</span>
              <n-select
                :value="question.type"
                :disabled="disabled"
                :options="typeOptions"
                @update:value="question.type = $event"
              />
            </label>
            <label class="field">
              <span class="field-label">满分</span>
              <n-input-number
                :value="question.points"
                :disabled="disabled"
                :min="0"
                :max="1000"
                :step="0.5"
                style="width: 100%"
                @update:value="question.points = $event ?? 0"
              />
            </label>
          </div>

          <div class="question-fields single">
            <label class="field field-wide">
              <span class="field-label">标准答案</span>
              <n-input
                :value="question.standard"
                type="textarea"
                :autosize="{ minRows: 2, maxRows: 6 }"
                :disabled="disabled"
                placeholder="客观题填标准答案；主观题可填写参考答案要点。"
                @update:value="question.standard = $event"
              />
            </label>
          </div>

          <div class="question-fields single">
            <label class="field field-wide">
              <span class="field-label">
                评分细则
                <span class="field-hint">AI 按这里的得分点给分；可“AI 生成细则”补全。</span>
              </span>
              <n-input
                :value="question.rubric?.text ?? ''"
                type="textarea"
                :autosize="{ minRows: 3, maxRows: 10 }"
                :disabled="disabled"
                placeholder="例如：写出定义得 2 分；正确求导得 3 分；结论正确得 1 分；未写定义扣 2 分。"
                @update:value="question.rubric = { text: $event }"
              />
            </label>
          </div>

          <div
            v-if="
              ['numeric', 'keyword', 'regex', 'exact', 'multi'].includes(
                String(question.type),
              )
            "
            class="question-fields"
          >
            <template v-if="question.type === 'numeric'">
              <label class="field">
                <span class="field-label">允许误差</span>
                <n-input-number
                  :value="Number(question.tolerance ?? 0)"
                  :disabled="disabled"
                  :min="0"
                  :step="0.01"
                  style="width: 100%"
                  @update:value="question.tolerance = $event ?? 0"
                />
              </label>
              <label class="field">
                <span class="field-label">单位（可选）</span>
                <n-input
                  :value="String(question.unit ?? '')"
                  :disabled="disabled"
                  @update:value="question.unit = $event"
                />
              </label>
            </template>
            <template v-if="question.type === 'keyword'">
              <label class="field field-wide">
                <span class="field-label">关键词（用逗号分隔）</span>
                <n-input
                  :value="keywordsText(question)"
                  :disabled="disabled"
                  placeholder="例如：单调递增，导数大于零，定义域"
                  @update:value="setKeywords(question, $event)"
                />
              </label>
              <label class="field field-inline">
                <span class="field-label">全部命中才得分</span>
                <n-switch
                  :value="Boolean(question.allOrNothing)"
                  :disabled="disabled"
                  @update:value="question.allOrNothing = $event"
                />
              </label>
            </template>
            <template v-if="question.type === 'regex'">
              <label class="field field-wide">
                <span class="field-label">正则表达式</span>
                <n-input
                  :value="String(question.regex ?? '')"
                  :disabled="disabled"
                  placeholder="例如：^\\s*答案\\s*$"
                  @update:value="question.regex = $event"
                />
              </label>
            </template>
            <template v-if="question.type === 'exact'">
              <label class="field field-inline">
                <span class="field-label">区分大小写</span>
                <n-switch
                  :value="Boolean(question.caseSensitive)"
                  :disabled="disabled"
                  @update:value="question.caseSensitive = $event"
                />
              </label>
              <label class="field field-inline">
                <span class="field-label">学生答案包含标准答案也给分</span>
                <n-switch
                  :value="Boolean(question.allowContains)"
                  :disabled="disabled"
                  @update:value="question.allowContains = $event"
                />
              </label>
            </template>
            <template v-if="question.type === 'multi'">
              <label class="field">
                <span class="field-label">多空分隔符</span>
                <n-input
                  :value="String(question.separator ?? '')"
                  :disabled="disabled"
                  placeholder="默认 |"
                  @update:value="question.separator = $event || undefined"
                />
              </label>
              <label class="field field-inline">
                <span class="field-label">多空顺序无关</span>
                <n-switch
                  :value="Boolean(question.ignoreOrder)"
                  :disabled="disabled"
                  @update:value="question.ignoreOrder = $event"
                />
              </label>
            </template>
          </div>
        </article>
      </div>
    </section>
    </template>

    <template v-if="showMaterialsSection">
    <section class="config-section context-section" data-section="materials">
      <div class="section-heading">
        <div>
          <h3>材料映射</h3>
          <p>{{ MATERIALS_FORMAT_HINT }}；无材料可留空或填 <code>{}</code>。</p>
        </div>
        <n-button
          class="materials-sample-btn"
          size="small"
          secondary
          :disabled="disabled"
          @click="fillSample"
        >
          填入示例
        </n-button>
      </div>
      <textarea
        class="materials-input"
        :value="materialsText"
        rows="5"
        spellcheck="false"
        :disabled="disabled"
        :aria-invalid="materialsError ? 'true' : undefined"
        aria-label="材料映射 JSON"
        placeholder='{"16": "阅读材料原文…"}'
        @input="onMaterialsInput"
      ></textarea>
      <n-alert
        v-if="materialsError"
        type="warning"
        :show-icon="false"
        class="materials-warning"
        role="alert"
      >
        {{ materialsError }}
      </n-alert>
      <p v-else class="materials-hint">
        每项为“题号 → 材料内容”；未修改示例时不会写入材料。
      </p>
    </section>
    </template>

    <ReferenceAnswerGeneratorModal
      :show="showReferenceGenerator"
      :project-id="wenyanStore.projectId || ''"
      :existing-text="config.referenceText"
      @update:show="showReferenceGenerator = $event"
      @apply="handleReferenceApplied"
    />
  </div>
</template>

<style scoped>
.exam-config {
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.config-section {
  padding: 20px 22px;
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 18px;
  background: rgba(255, 255, 255, 0.86);
  box-shadow: 0 6px 18px rgba(15, 23, 42, 0.04);
}

.section-heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 16px;
}

.section-heading h3 {
  margin: 0 0 4px;
  font-size: 15px;
  font-weight: 700;
  color: #0f172a;
}

.section-heading p {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: #64748b;
}

.section-heading code {
  padding: 0 4px;
  font-family: 'SF Mono', 'JetBrains Mono', 'Consolas', monospace;
  font-size: 11.5px;
  color: #334155;
  background: rgba(15, 23, 42, 0.05);
  border-radius: 4px;
}

.field-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 14px;
  margin-bottom: 14px;
}

.field-grid:last-child {
  margin-bottom: 0;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.field-wide {
  grid-column: span 2;
}

.field-inline {
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-top: 22px;
}

.field-label {
  font-size: 12px;
  font-weight: 600;
  color: #475569;
}

.field-hint {
  margin-left: 6px;
  font-weight: 400;
  color: #94a3b8;
}

.questions-empty {
  padding: 28px 18px;
  border: 1px dashed rgba(99, 102, 241, 0.28);
  border-radius: 14px;
  background: rgba(99, 102, 241, 0.04);
  color: #64748b;
  font-size: 13px;
  text-align: center;
}

.question-list {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.question-card {
  padding: 16px;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 14px;
  background: #fbfdff;
  scroll-margin-top: 12px;
  transition:
    border-color 0.18s ease,
    box-shadow 0.18s ease,
    background 0.18s ease;
}

.question-card.is-highlighted {
  border-color: rgba(var(--accent-bright-rgb), 0.55);
  background: #f6fdfc;
  box-shadow:
    0 0 0 2px rgba(var(--accent-bright-rgb), 0.16),
    0 8px 20px rgba(var(--accent-bright-rgb), 0.08);
}

.question-card.is-highlighted .question-index {
  color: var(--accent-ink);
}

.question-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
}

.question-index {
  font-size: 13px;
  font-weight: 700;
  color: #334155;
}

.question-fields {
  display: grid;
  grid-template-columns: 1fr 1.4fr 1.1fr 0.8fr;
  gap: 12px;
  margin-bottom: 12px;
}

.question-fields.single {
  grid-template-columns: 1fr;
}

.question-fields:last-child {
  margin-bottom: 0;
}

.materials-input {
  display: block;
  width: 100%;
  min-height: 96px;
  max-height: 240px;
  padding: 10px 12px;
  overflow-y: auto;
  font-family: 'SF Mono', 'JetBrains Mono', 'Consolas', monospace;
  font-size: 12.5px;
  line-height: 1.7;
  color: #0f172a;
  resize: vertical;
  background: #ffffff;
  border: 1px solid rgba(15, 23, 42, 0.12);
  border-radius: 12px;
  outline: none;
  transition:
    border-color 0.15s ease,
    box-shadow 0.15s ease;
}

.materials-input::placeholder {
  color: #94a3b8;
}

.materials-input:focus {
  border-color: rgba(var(--accent-rgb), 0.55);
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb), 0.14);
}

.materials-input[aria-invalid='true'] {
  border-color: rgba(217, 119, 6, 0.55);
  background: #fffdf7;
}

.materials-input:disabled {
  color: #475569;
  cursor: not-allowed;
  background: #f8fafc;
}

.materials-sample-btn {
  flex: none;
}

.materials-hint {
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: #64748b;
}

.materials-warning {
  margin-top: 8px;
}

/* 副栏紧凑模式：字段单列、间距/标题略小，窄宽度不横向溢出。 */
.exam-config.is-compact {
  gap: 12px;
}

.exam-config.is-compact .config-section {
  padding: 12px 13px;
  border-radius: 14px;
}

.exam-config.is-compact .section-heading {
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 10px;
}

.exam-config.is-compact .section-heading h3 {
  font-size: 13px;
}

.exam-config.is-compact .section-heading p {
  font-size: 11.5px;
  line-height: 1.55;
}

.exam-config.is-compact .field-grid,
.exam-config.is-compact .question-fields {
  grid-template-columns: minmax(0, 1fr);
  gap: 9px;
  margin-bottom: 10px;
}

.exam-config.is-compact .field-wide {
  grid-column: auto;
}

.exam-config.is-compact .field-inline {
  padding-top: 0;
  gap: 8px;
}

.exam-config.is-compact .question-list {
  gap: 10px;
}

.exam-config.is-compact .question-card {
  padding: 10px 11px;
  border-radius: 12px;
}

.exam-config.is-compact .question-head {
  margin-bottom: 8px;
}

.exam-config.is-compact .question-fields:last-child {
  margin-bottom: 0;
}

.exam-config.is-compact .materials-input {
  min-height: 84px;
  padding: 8px 10px;
  font-size: 12px;
  border-radius: 10px;
}

.exam-config.is-compact .materials-hint {
  margin-top: 6px;
  font-size: 11.5px;
}

.question-head-main {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.question-override-box {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  margin-bottom: 12px;
  padding: 10px 12px;
  border-radius: 10px;
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.05);
  border: 1px dashed rgba(var(--accent-rgb, 14, 122, 124), 0.25);
}

.override-science-tip {
  grid-column: 1 / -1;
  padding: 6px 9px;
  border-radius: 8px;
  background: rgba(245, 158, 11, 0.1);
  border: 1px solid rgba(245, 158, 11, 0.25);
  color: #92400e;
  font-size: 11.5px;
  line-height: 1.55;
}

.question-mode-trigger {
  font-weight: 700;
}

.exam-config.is-compact .question-override-box {
  grid-template-columns: 1fr;
}

.local-ocr-brief {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 12px;
  padding: 9px 12px;
  border-radius: 10px;
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.06);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.16);
}

.local-ocr-brief-info {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.local-ocr-brief-text {
  font-size: 12px;
  color: #475569;
}

@media (max-width: 1180px) {
  .field-grid,
  .question-fields {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .field-wide {
    grid-column: span 2;
  }
}
</style>
