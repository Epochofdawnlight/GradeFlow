<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from 'vue';
import * as echarts from 'echarts/core';
import { BarChart, LineChart } from 'echarts/charts';
import {
  GridComponent,
  LegendComponent,
  TooltipComponent,
  type GridComponentOption,
  type LegendComponentOption,
  type TooltipComponentOption,
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { ComposeOption, ECharts } from 'echarts/core';
import type { BarSeriesOption, LineSeriesOption } from 'echarts/charts';
import {
  NAlert,
  NButton,
  NCard,
  NEmpty,
  NModal,
  NRadio,
  NRadioGroup,
  NTag,
  useMessage,
} from 'naive-ui';
import type {
  ExportResultsOptions,
  FinalResult,
  ResultExportScope,
  ResultRecord,
  WenyanAnalytics,
} from '@preload/contracts';
import MarkdownRenderer from '@/components/MarkdownRenderer.vue';
import MetricCard from '@/components/MetricCard.vue';
import { useProjectsStore } from '@/stores/projects';

echarts.use([
  CanvasRenderer,
  GridComponent,
  LegendComponent,
  LineChart,
  BarChart,
  TooltipComponent,
]);

type DistributionChartOption = ComposeOption<
  GridComponentOption | TooltipComponentOption | LineSeriesOption
>;
type AnalyticsChartOption = ComposeOption<
  | GridComponentOption
  | LegendComponentOption
  | TooltipComponentOption
  | BarSeriesOption
>;

const props = defineProps<{
  projectId: string;
  projectName?: string;
  /** 工作台顶部「刷新」时递增，用于让学情面板重新拉取统计。 */
  refreshKey?: number;
}>();

const emit = defineEmits<{
  /**
   * 统计口径改为项目级（项目设置 → 统计口径）；由父级（工作台）
   * 切到「项目设置」tab，本面板只读展示并跳转。
   */
  (event: 'open-project-settings'): void;
}>();

const message = useMessage();
const projectsStore = useProjectsStore();

const exportScopeOptions: Array<{
  label: string;
  value: ResultExportScope;
  description: string;
}> = [
  {
    label: '全部已经批改',
    value: 'graded',
    description: '导出所有已生成批阅结果的试卷，无论是否完成核名。',
  },
  {
    label: '全部已经批改且核名',
    value: 'graded-and-verified',
    description: '只导出已批改且核名状态为“已核名”的试卷。',
  },
];

const analytics = ref<WenyanAnalytics | null>(null);
const analyticsLoading = ref(false);
const analyticsError = ref('');
const exportDialogVisible = ref(false);
const exportJsonLoading = ref(false);
const exportExcelLoading = ref(false);
const exportQuestionAccuracyExcelLoading = ref(false);
const exportCardsLoading = ref(false);
const errorReportLoading = ref(false);
const errorReportModalVisible = ref(false);
const errorReportMarkdown = ref('');
const errorReportMeta = ref<{
  studentCount: number;
  subjectiveQuestionCount: number;
  objectiveQuestionCount: number;
} | null>(null);
const exportErrorReportLoading = ref(false);
const exportScope = ref<ResultExportScope>('graded');
const scoreDistributionChartRef = ref<HTMLElement | null>(null);
const classCompareChartRef = ref<HTMLElement | null>(null);
const questionDifficultyChartRef = ref<HTMLElement | null>(null);

let analyticsRequestId = 0;
let scoreDistributionChart: ECharts | null = null;
let classCompareChart: ECharts | null = null;
let questionDifficultyChart: ECharts | null = null;

const detail = computed(() =>
  projectsStore.detail?.project.id === props.projectId
    ? projectsStore.detail
    : null,
);
const project = computed(
  () =>
    detail.value?.project ??
    projectsStore.projects.find((item) => item.id === props.projectId) ??
    null,
);
const projectDisplayName = computed(
  () => props.projectName?.trim() || project.value?.name || '当前项目',
);
const gradedResults = computed(() =>
  (detail.value?.results ?? []).filter(
    (item): item is ResultRecord & { finalResult: FinalResult } =>
      Boolean(item.finalResult),
  ),
);

// Scores mirror the Wenyan analytics inclusion rule: only results with a
// finite total and a positive full score are counted.
const scoreStats = computed(() => {
  const scores: number[] = [];
  for (const item of gradedResults.value) {
    const final = item.finalResult;
    const questionScores = Array.isArray(final.questionScores)
      ? final.questionScores
      : [];
    const full = questionScores.reduce(
      (sum, question) => sum + (Number(question.maxScore) || 0),
      0,
    );
    const total = Number(final.totalScore);
    if (!Number.isFinite(total) || full <= 0) {
      continue;
    }
    scores.push(total);
  }

  if (!scores.length) {
    const summary = analytics.value?.summary;
    return {
      count: summary?.count ?? 0,
      average: summary?.average ?? 0,
      max: summary?.max ?? 0,
      min: summary?.min ?? 0,
      variance: null as number | null,
      standardDeviation: null as number | null,
    };
  }

  const sum = scores.reduce((total, score) => total + score, 0);
  const average = sum / scores.length;
  const variance =
    scores.reduce((total, score) => total + (score - average) ** 2, 0) /
    scores.length;

  return {
    count: scores.length,
    average,
    max: Math.max(...scores),
    min: Math.min(...scores),
    variance,
    standardDeviation: Math.sqrt(variance),
  };
});

const hasGradedResults = computed(
  () =>
    gradedResults.value.length > 0 ||
    (analytics.value?.summary.count ?? 0) > 0,
);

const questionStats = computed(() => {
  const questionMap = new Map<
    string,
    {
      questionId: string;
      questionTitle: string;
      maxScore: number;
      correctCount: number;
      totalCount: number;
    }
  >();

  for (const entry of gradedResults.value) {
    for (const question of entry.finalResult.questionScores) {
      const current = questionMap.get(question.questionId) ?? {
        questionId: question.questionId,
        questionTitle: question.questionTitle,
        maxScore: question.maxScore,
        correctCount: 0,
        totalCount: 0,
      };

      current.totalCount += 1;
      if (question.score >= question.maxScore) {
        current.correctCount += 1;
      }
      questionMap.set(question.questionId, current);
    }
  }

  return [...questionMap.values()]
    .map((item) => ({
      ...item,
      correctRate: item.totalCount
        ? (item.correctCount / item.totalCount) * 100
        : 0,
    }))
    .sort((left, right) =>
      left.questionId.localeCompare(right.questionId, 'zh-CN', {
        numeric: true,
      }),
    );
});

function formatStatNumber(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return '—';
  }
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

function formatAnalyticsPercent(value: number): string {
  if (!Number.isFinite(value)) {
    return '0%';
  }
  return `${(value * 100).toFixed(1).replace(/\.0$/, '')}%`;
}

/** 统计口径只读展示：来自本项目设置（getAnalytics 按 project.settings.analytics 计算返回）。 */
const thresholdDisplay = computed(() => {
  const thresholds = analytics.value?.thresholds;
  const toPercent = (value: unknown, fallback: number): number => {
    const num = Number(value);
    if (!Number.isFinite(num)) {
      return Math.round(fallback * 100);
    }
    return Math.round(num * 1000) / 10;
  };
  return {
    passLine: toPercent(thresholds?.passLine, 0.6),
    excellentLine: toPercent(thresholds?.excellentLine, 0.85),
  };
});

function openProjectSettings(): void {
  emit('open-project-settings');
}

function chartFor(
  instance: ECharts | null,
  host: HTMLElement | null,
): ECharts | null {
  if (!host) {
    instance?.dispose();
    return null;
  }
  if (instance && instance.getDom() !== host) {
    instance.dispose();
    instance = null;
  }
  return instance ?? echarts.init(host);
}

function disposeAllCharts(): void {
  scoreDistributionChart?.dispose();
  scoreDistributionChart = null;
  classCompareChart?.dispose();
  classCompareChart = null;
  questionDifficultyChart?.dispose();
  questionDifficultyChart = null;
}

/** 图表颜色跟随外观主题色（CSS 变量由 utils/appearance 写入根节点）。 */
function accentChartColors(): {
  accent: string;
  bright: string;
  brightRgb: string;
  rgb: string;
} {
  const read = (name: string, fallback: string): string => {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return fallback;
    }
    try {
      return getComputedStyle(document.documentElement)
        .getPropertyValue(name)
        .trim() || fallback;
    } catch {
      return fallback;
    }
  };
  return {
    accent: read('--accent', '#0e7a7c'),
    bright: read('--accent-bright', '#0f8b8d'),
    brightRgb: read('--accent-bright-rgb', '15, 139, 141'),
    rgb: read('--accent-rgb', '14, 122, 124'),
  };
}

function renderScoreDistributionChart(): void {
  const colors = accentChartColors();
  const chartHost = scoreDistributionChartRef.value;
  const distribution = analytics.value?.scoreDistribution ?? [];
  if (!chartHost || !distribution.length) {
    scoreDistributionChart?.dispose();
    scoreDistributionChart = null;
    return;
  }
  scoreDistributionChart = chartFor(scoreDistributionChart, chartHost);
  if (!scoreDistributionChart) {
    return;
  }
  const minScore = Math.min(...distribution.map((item) => item.score));
  const maxScore = Math.max(...distribution.map((item) => item.score));
  const option: DistributionChartOption = {
    color: [colors.bright],
    tooltip: {
      trigger: 'axis',
      formatter: (params) => {
        const item = Array.isArray(params) ? params[0] : params;
        const value = Array.isArray(item.value)
          ? item.value
          : [item.name, item.value];
        return `总分：${value[0]}<br />人数：${value[1]}`;
      },
    },
    grid: {
      left: 40,
      right: 22,
      top: 28,
      bottom: 34,
      containLabel: true,
    },
    xAxis: {
      type: 'value',
      name: '分数',
      min: minScore - 1,
      max: maxScore + 1,
      interval:
        maxScore - minScore <= 10
          ? 1
          : Math.max(Math.ceil((maxScore - minScore) / 10), 1),
      axisLine: { lineStyle: { color: '#b8c4d1' } },
      axisLabel: { color: '#5f7388' },
    },
    yAxis: {
      type: 'value',
      minInterval: 1,
      axisLabel: { color: '#5f7388' },
      splitLine: { lineStyle: { color: 'rgba(148, 163, 184, 0.2)' } },
    },
    series: [
      {
        name: '人数',
        type: 'line',
        smooth: true,
        symbolSize: 8,
        data: distribution.map((item) => [item.score, item.count]),
        areaStyle: {
          color: {
            type: 'linear',
            x: 0,
            y: 0,
            x2: 0,
            y2: 1,
            colorStops: [
              { offset: 0, color: `rgba(${colors.brightRgb}, 0.28)` },
              { offset: 1, color: `rgba(${colors.brightRgb}, 0.02)` },
            ],
          },
        },
        lineStyle: { width: 3 },
      },
    ],
  };

  scoreDistributionChart.setOption(option, true);
}

function renderClassCompareChart(): void {
  const colors = accentChartColors();
  const data = analytics.value;
  const host = classCompareChartRef.value;
  if (!data || !host || !data.classes.length) {
    classCompareChart?.dispose();
    classCompareChart = null;
    return;
  }
  classCompareChart = chartFor(classCompareChart, host);
  if (!classCompareChart) {
    return;
  }
  const option: AnalyticsChartOption = {
    color: [colors.bright, '#4f46e5', '#f59e0b'],
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    legend: { top: 0, textStyle: { color: '#64748b', fontSize: 11 } },
    grid: { left: 44, right: 20, top: 38, bottom: 28, containLabel: true },
    xAxis: {
      type: 'category',
      data: data.classes.map((item) => item.className),
      axisLine: { lineStyle: { color: '#b8c4d1' } },
      axisLabel: { color: '#5f7388' },
    },
    yAxis: {
      type: 'value',
      name: '分数',
      axisLabel: { color: '#5f7388' },
      splitLine: { lineStyle: { color: 'rgba(148, 163, 184, 0.2)' } },
    },
    series: [
      {
        name: '平均分',
        type: 'bar',
        barMaxWidth: 30,
        itemStyle: { borderRadius: [4, 4, 0, 0] },
        data: data.classes.map((item) => item.average),
      },
      {
        name: '客观均分',
        type: 'bar',
        barMaxWidth: 30,
        itemStyle: { borderRadius: [4, 4, 0, 0] },
        data: data.classes.map((item) => item.objectiveAverage),
      },
      {
        name: '主观均分',
        type: 'bar',
        barMaxWidth: 30,
        itemStyle: { borderRadius: [4, 4, 0, 0] },
        data: data.classes.map((item) => item.subjectiveAverage),
      },
    ],
  };
  classCompareChart.setOption(option, true);
}

function renderQuestionDifficultyChart(): void {
  const colors = accentChartColors();
  const data = analytics.value;
  const host = questionDifficultyChartRef.value;
  if (!data || !host || !data.questions.length) {
    questionDifficultyChart?.dispose();
    questionDifficultyChart = null;
    return;
  }
  questionDifficultyChart = chartFor(questionDifficultyChart, host);
  if (!questionDifficultyChart) {
    return;
  }
  // 统计口径为项目级（本项目设置）；红色低于及格线、橙色低于优秀线。
  const passLine = data.thresholds.passLine;
  const excellentLine = data.thresholds.excellentLine;
  const option: AnalyticsChartOption = {
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    grid: { left: 40, right: 18, top: 24, bottom: 34, containLabel: true },
    xAxis: {
      type: 'category',
      data: data.questions.map((item) => item.qid),
      axisLine: { lineStyle: { color: '#b8c4d1' } },
      axisLabel: {
        color: '#5f7388',
        interval: 0,
        rotate: data.questions.length > 18 ? 45 : 0,
        fontSize: 10,
      },
    },
    yAxis: {
      type: 'value',
      min: 0,
      max: 100,
      axisLabel: { color: '#5f7388', formatter: '{value}%' },
      splitLine: { lineStyle: { color: 'rgba(148, 163, 184, 0.2)' } },
    },
    series: [
      {
        name: '得分率（%）',
        type: 'bar',
        barMaxWidth: 26,
        data: data.questions.map((item) => {
          const percent = Math.round(item.difficulty * 1000) / 10;
          return {
            value: percent,
            itemStyle: {
              borderRadius: [4, 4, 0, 0],
              color:
                item.difficulty < passLine
                  ? '#dc2626'
                  : item.difficulty < excellentLine
                    ? '#f59e0b'
                    : colors.accent,
            },
          };
        }),
        label: {
          show: data.questions.length <= 18,
          position: 'top',
          formatter: '{c}%',
          color: '#475569',
          fontSize: 10,
        },
      },
    ],
  };
  questionDifficultyChart.setOption(option, true);
}

function renderAllCharts(): void {
  renderScoreDistributionChart();
  renderClassCompareChart();
  renderQuestionDifficultyChart();
}

function resizeAllCharts(): void {
  scoreDistributionChart?.resize();
  classCompareChart?.resize();
  questionDifficultyChart?.resize();
}

async function loadAnalytics(): Promise<void> {
  const projectId = props.projectId;
  if (!projectId) {
    return;
  }
  const requestId = ++analyticsRequestId;
  analyticsLoading.value = true;
  analyticsError.value = '';
  try {
    const next = await window.neuromark.wenyan.getAnalytics(projectId);
    if (requestId !== analyticsRequestId || props.projectId !== projectId) {
      return;
    }
    analytics.value = next;
  } catch (error) {
    if (requestId !== analyticsRequestId || props.projectId !== projectId) {
      return;
    }
    analytics.value = null;
    analyticsError.value =
      error instanceof Error ? error.message : '学情分析加载失败。';
  } finally {
    if (requestId === analyticsRequestId && props.projectId === projectId) {
      analyticsLoading.value = false;
      await nextTick();
      if (requestId === analyticsRequestId && props.projectId === projectId) {
        renderAllCharts();
      }
    }
  }
}

function normalizeExportFileName(name: string): string {
  const normalized = name
    .trim()
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, '-');

  return normalized || 'gradeflow-project';
}

function buildExportJsonDefaultFileName(
  name: string,
  scope: ResultExportScope,
): string {
  const safeName = normalizeExportFileName(name);
  return scope === 'graded-and-verified'
    ? `${safeName}-verified-results.json`
    : `${safeName}-results.json`;
}

function openExportJsonDialog(): void {
  if (!props.projectId) {
    return;
  }
  exportScope.value = 'graded';
  exportDialogVisible.value = true;
}

async function confirmExportJson(): Promise<void> {
  const projectId = props.projectId;
  if (!projectId || exportJsonLoading.value) {
    return;
  }
  const targetPath = await window.neuromark.app.selectJsonSavePath(
    buildExportJsonDefaultFileName(projectDisplayName.value, exportScope.value),
  );
  if (!targetPath) {
    return;
  }
  exportJsonLoading.value = true;
  try {
    const outputPath = await projectsStore.exportResults(projectId, {
      scope: exportScope.value,
      targetPath,
    } satisfies ExportResultsOptions);
    exportDialogVisible.value = false;
    message.success(`JSON 已导出到 ${outputPath}`);
  } catch (error) {
    message.error(error instanceof Error ? error.message : '导出 JSON 失败。');
  } finally {
    exportJsonLoading.value = false;
  }
}

async function exportResultsExcel(): Promise<void> {
  const projectId = props.projectId;
  if (!projectId || exportExcelLoading.value) {
    return;
  }
  const targetPath = await window.neuromark.app.selectExcelSavePath(
    `${normalizeExportFileName(projectDisplayName.value)}-scores.xlsx`,
  );
  if (!targetPath) {
    return;
  }
  exportExcelLoading.value = true;
  try {
    const outputPath = await projectsStore.exportResultsExcel(projectId, {
      targetPath,
    });
    message.success(`Excel 已导出到 ${outputPath}`);
  } catch (error) {
    message.error(error instanceof Error ? error.message : '导出 Excel 失败。');
  } finally {
    exportExcelLoading.value = false;
  }
}

async function exportQuestionAccuracyExcel(): Promise<void> {
  const projectId = props.projectId;
  if (!projectId || exportQuestionAccuracyExcelLoading.value) {
    return;
  }
  const targetPath = await window.neuromark.app.selectExcelSavePath(
    `${normalizeExportFileName(projectDisplayName.value)}-question-accuracy.xlsx`,
  );
  if (!targetPath) {
    return;
  }
  exportQuestionAccuracyExcelLoading.value = true;
  try {
    const outputPath = await projectsStore.exportQuestionAccuracyExcel(
      projectId,
      { targetPath },
    );
    message.success(`小题正确率 Excel 已导出到 ${outputPath}`);
  } catch (error) {
    message.error(
      error instanceof Error ? error.message : '导出小题正确率 Excel 失败。',
    );
  } finally {
    exportQuestionAccuracyExcelLoading.value = false;
  }
}

watch(
  () => props.projectId,
  async (nextId, previousId) => {
    if (nextId === previousId) {
      return;
    }
    analyticsRequestId += 1;
    disposeAllCharts();
    analytics.value = null;
    analyticsError.value = '';
    analyticsLoading.value = false;
    if (!nextId) {
      return;
    }
    await nextTick();
    if (props.projectId === nextId) {
      void loadAnalytics();
    }
  },
);

watch(
  () => props.refreshKey ?? 0,
  (nextKey, previousKey) => {
    if (nextKey === previousKey || !props.projectId) {
      return;
    }
    void loadAnalytics();
  },
);

// While this tab stays open, a background grading job can finish and update
// the project detail. Reload analytics only when results count changes for the
// same project; project switches are handled by the projectId watcher above.
watch(
  () => [detail.value?.project.id ?? '', detail.value?.results.length ?? 0] as const,
  ([nextProjectId, nextLength], [previousProjectId, previousLength]) => {
    if (!nextProjectId || nextProjectId !== props.projectId) {
      return;
    }
    if (
      nextProjectId === previousProjectId &&
      nextLength !== previousLength
    ) {
      void loadAnalytics();
    }
  },
);

// 项目设置里保存新口径后（loadProjectDetail 更新 detail.project.settings.analytics），
// 若本面板仍挂载则重拉学情，刷新只读口径与及格 / 优秀率；切换项目由 projectId watcher 处理。
watch(
  () => {
    const current = detail.value;
    if (!current || current.project.id !== props.projectId) {
      return '';
    }
    const thresholds = current.project.settings?.analytics;
    return thresholds
      ? `${thresholds.passLine}:${thresholds.excellentLine}`
      : '';
  },
  (next, previous) => {
    if (!next || !previous || next === previous || !props.projectId) {
      return;
    }
    void loadAnalytics();
  },
);

watch(
  () => [analytics.value, questionStats.value.length] as const,
  async () => {
    await nextTick();
    renderAllCharts();
  },
);

function handleAppearanceChanged(): void {
  void nextTick().then(() => {
    if (analytics.value) {
      renderAllCharts();
    }
  });
}

async function handleExportDiagnosticCards(): Promise<void> {
  if (!props.projectId || exportCardsLoading.value) return;
  exportCardsLoading.value = true;
  try {
    const res = await window.neuromark.wenyan.exportDiagnosticCardsPdf(props.projectId);
    if (res.canceled || !res.outputPath) return;
    message.success(
      `已导出 ${res.cardCount} 张学生诊断卡（10生一页，共 ${res.pageCount} 页 A4）。`,
    );
    await window.neuromark.app.openPath(res.outputPath);
  } catch (error) {
    message.error(
      error instanceof Error ? error.message : '导出学生诊断卡失败。',
    );
  } finally {
    exportCardsLoading.value = false;
  }
}

async function handleGenerateErrorReport(): Promise<void> {
  if (!props.projectId || errorReportLoading.value) return;
  errorReportLoading.value = true;
  errorReportModalVisible.value = true;
  try {
    const res = await window.neuromark.wenyan.generateErrorReport(props.projectId);
    errorReportMarkdown.value = res.markdown;
    errorReportMeta.value = {
      studentCount: res.studentCount,
      subjectiveQuestionCount: res.subjectiveQuestionCount,
      objectiveQuestionCount: res.objectiveQuestionCount,
    };
  } catch (error) {
    errorReportModalVisible.value = false;
    message.error(
      error instanceof Error ? error.message : '生成讲评课错因报告失败。',
    );
  } finally {
    errorReportLoading.value = false;
  }
}

async function handleExportErrorReportMd(): Promise<void> {
  if (!props.projectId || !errorReportMarkdown.value || exportErrorReportLoading.value) {
    return;
  }
  exportErrorReportLoading.value = true;
  try {
    const res = await window.neuromark.wenyan.exportErrorReportMarkdown(
      props.projectId,
      errorReportMarkdown.value,
    );
    if (res.canceled || !res.outputPath) return;
    message.success('讲评课错因报告已导出。');
    await window.neuromark.app.openPath(res.outputPath);
  } catch (error) {
    message.error(error instanceof Error ? error.message : '导出报告失败。');
  } finally {
    exportErrorReportLoading.value = false;
  }
}

async function handleCopyErrorReport(): Promise<void> {
  if (!errorReportMarkdown.value) return;
  try {
    await navigator.clipboard.writeText(errorReportMarkdown.value);
    message.success('已复制 Markdown 报告到剪贴板。');
  } catch {
    message.error('复制失败，请手动选中复制。');
  }
}

onMounted(async () => {
  window.addEventListener('resize', resizeAllCharts);
  window.addEventListener('neuromark:appearance-changed', handleAppearanceChanged);
  await nextTick();
  void loadAnalytics();
});

onBeforeUnmount(() => {
  analyticsRequestId += 1;
  window.removeEventListener('resize', resizeAllCharts);
  window.removeEventListener(
    'neuromark:appearance-changed',
    handleAppearanceChanged,
  );
  disposeAllCharts();
});
</script>

<template>
  <div class="analytics-panel">
    <n-card class="surface-card analytics-card">
      <div class="analytics-hero-body">
        <div class="analytics-hero-copy">
          <div class="eyebrow">统计与导出</div>
          <div class="analytics-section-title">
            {{ projectDisplayName }} · 学情统计与导出
          </div>
        </div>
        <div class="analytics-hero-actions">
          <n-button
            type="primary"
            secondary
            :loading="errorReportLoading"
            :disabled="!projectId || !hasGradedResults"
            @click="handleGenerateErrorReport"
          >
            讲评课错因报告
          </n-button>
          <n-button
            type="primary"
            secondary
            :loading="exportCardsLoading"
            :disabled="!projectId || !hasGradedResults"
            @click="handleExportDiagnosticCards"
          >
            学生诊断卡 (10生/A4)
          </n-button>
          <n-button
            type="primary"
            secondary
            :loading="exportJsonLoading"
            :disabled="!projectId"
            @click="openExportJsonDialog"
          >
            导出 JSON
          </n-button>
          <n-button
            type="primary"
            secondary
            :loading="exportExcelLoading"
            :disabled="!projectId"
            @click="exportResultsExcel"
          >
            导出成绩 Excel
          </n-button>
        </div>
      </div>
    </n-card>

    <template v-if="hasGradedResults || Boolean(analyticsError)">
      <div class="analytics-main">
        <div class="metrics-grid analytics-metrics-grid">
          <MetricCard
            label="已批改"
            :value="scoreStats.count"
            value-mode="text"
          />
          <MetricCard
            label="平均分"
            :value="formatStatNumber(scoreStats.average)"
            value-mode="text"
          />
          <MetricCard
            label="最高分"
            :value="formatStatNumber(scoreStats.max)"
            value-mode="text"
          />
          <MetricCard
            label="最低分"
            :value="formatStatNumber(scoreStats.min)"
            value-mode="text"
          />
          <MetricCard
            label="方差"
            :value="formatStatNumber(scoreStats.variance)"
            value-mode="text"
          />
          <MetricCard
            label="标准差"
            :value="formatStatNumber(scoreStats.standardDeviation)"
            value-mode="text"
          />
        </div>

        <n-card class="surface-card analytics-card">
          <div class="analytics-card-body">
            <div class="analytics-section-head">
              <div>
                <div class="analytics-section-title">统计口径</div>
                <div class="analytics-section-copy">
                  本项目单独设置；按整卷得分率判定，不改成绩。
                </div>
              </div>
              <div class="analytics-threshold-actions">
                <n-button
                  size="small"
                  secondary
                  :loading="analyticsLoading"
                  @click="loadAnalytics()"
                >
                  刷新学情
                </n-button>
                <n-button
                  class="analytics-open-project-settings"
                  size="small"
                  type="primary"
                  secondary
                  @click="openProjectSettings"
                >
                  去项目设置调整
                </n-button>
              </div>
            </div>

            <div
              v-if="analytics"
              class="analytics-summary-row"
              aria-label="学情概览"
            >
              <div class="analytics-summary-item">
                <span class="analytics-summary-label">参与统计</span>
                <strong class="analytics-summary-value">
                  {{ analytics.summary.count }} 份
                </strong>
              </div>
              <div class="analytics-summary-item">
                <span class="analytics-summary-label">及格率</span>
                <strong class="analytics-summary-value">
                  {{ formatAnalyticsPercent(analytics.summary.passRate) }}
                </strong>
              </div>
              <div class="analytics-summary-item">
                <span class="analytics-summary-label">优秀率</span>
                <strong class="analytics-summary-value">
                  {{ formatAnalyticsPercent(analytics.summary.excellentRate) }}
                </strong>
              </div>
              <div class="analytics-summary-item">
                <span class="analytics-summary-label">缺考</span>
                <strong class="analytics-summary-value">
                  {{ analytics.summary.absent }} 人
                </strong>
              </div>
              <div class="analytics-summary-item">
                <span class="analytics-summary-label">未参与统计</span>
                <strong class="analytics-summary-value">
                  {{ analytics.summary.excluded }} 份
                </strong>
              </div>
            </div>

            <div
              v-if="analytics"
              class="analytics-threshold-readonly"
              aria-label="统计口径"
            >
              <span class="analytics-threshold-readonly-text">
                统计口径：及格线 {{ thresholdDisplay.passLine }}% · 优秀线
                {{ thresholdDisplay.excellentLine }}%
              </span>
              <span class="analytics-threshold-readonly-hint">
                本项目单独设置；去「项目设置」调整。
              </span>
            </div>

            <n-alert
              v-if="analyticsError"
              type="error"
              :show-icon="false"
              class="analytics-error-alert"
            >
              学情分析加载失败：{{ analyticsError }}
            </n-alert>
            <div
              v-if="analyticsLoading && !analytics"
              class="analytics-loading"
            >
              正在计算学情分析…
            </div>
          </div>
        </n-card>

        <n-card
          v-if="analytics && analytics.scoreDistribution.length"
          class="surface-card analytics-card"
        >
          <div class="analytics-card-body">
            <div class="analytics-section-head">
              <div class="analytics-section-title">总分分布</div>
              <div class="analytics-section-copy">四舍五入到整数</div>
            </div>
            <div
              ref="scoreDistributionChartRef"
              class="analytics-score-chart"
            />
          </div>
        </n-card>

        <n-card
          v-if="analytics && analytics.classes.length"
          class="surface-card analytics-card"
        >
          <div class="analytics-card-body">
            <div class="analytics-section-head">
              <div>
                <div class="analytics-section-title">班级对比</div>
                <div class="analytics-section-copy">
                  按班级对比平均分、客观题均分与主观题均分。
                </div>
              </div>
            </div>
            <div ref="classCompareChartRef" class="analytics-chart" />
          </div>
        </n-card>

        <n-card
          v-if="analytics && analytics.questions.length"
          class="surface-card analytics-card"
        >
          <div class="analytics-card-body">
            <div class="analytics-section-head">
              <div>
                <div class="analytics-section-title">
                  各题得分率与区分度
                </div>
                <div class="analytics-section-copy">
                  红色低于及格线，橙色低于优秀线；区分度取总分前/后 27%。
                </div>
              </div>
            </div>
            <div ref="questionDifficultyChartRef" class="analytics-chart" />
            <div
              v-if="
                analytics.questions.some(
                  (item) => item.discrimination !== null,
                )
              "
              class="analytics-discrimination-note"
            >
              区分度：
              <span
                v-for="item in analytics.questions.filter(
                  (question) => question.discrimination !== null,
                )"
                :key="item.qid"
                class="analytics-discrimination-chip"
              >
                {{ item.qid }}：{{ item.discrimination?.toFixed(2) }}
              </span>
            </div>
          </div>
        </n-card>

        <n-card
          v-if="questionStats.length"
          class="surface-card analytics-card"
        >
          <div class="analytics-card-body">
            <div class="analytics-section-head analytics-question-card-head">
              <div>
                <div class="analytics-section-title">小题正确率</div>
                <div class="analytics-section-copy">
                  满分记为正确，非满分记为错误。
                </div>
              </div>
              <n-button
                secondary
                :loading="exportQuestionAccuracyExcelLoading"
                @click="exportQuestionAccuracyExcel"
              >
                导出正确率 Excel
              </n-button>
            </div>
            <div class="analytics-question-list">
              <div
                v-for="question in questionStats"
                :key="question.questionId"
                class="analytics-question-row"
              >
                <div class="analytics-question-row-head">
                  <div class="analytics-question-main">
                    <n-tag size="small" round :bordered="false" type="info">
                      {{ question.questionId }}
                    </n-tag>
                    <div>
                      <div class="analytics-question-title">
                        <MarkdownRenderer
                          class="question-card-title-content"
                          :source="question.questionTitle || question.questionId"
                        />
                      </div>
                      <div class="analytics-question-meta">
                        满分 {{ question.maxScore }} 分 ·
                        {{ question.correctCount }}/{{ question.totalCount }}
                        人满分
                      </div>
                    </div>
                  </div>
                  <strong class="analytics-question-rate">
                    {{ formatStatNumber(question.correctRate) }}%
                  </strong>
                </div>
                <div class="analytics-rate-track">
                  <div
                    class="analytics-rate-bar"
                    :style="{ width: `${question.correctRate}%` }"
                  />
                </div>
              </div>
            </div>
          </div>
        </n-card>
      </div>
    </template>

    <n-card v-else-if="analyticsLoading" class="surface-card analytics-card">
      <div class="analytics-loading analytics-loading--center">
        正在计算学情分析…
      </div>
    </n-card>

    <n-card v-else class="surface-card analytics-card">
      <div class="analytics-empty-state">
        <div class="analytics-threshold-readonly" aria-label="统计口径">
          <span class="analytics-threshold-readonly-text">
            统计口径：及格线 {{ thresholdDisplay.passLine }}% · 优秀线
            {{ thresholdDisplay.excellentLine }}%
          </span>
          <span class="analytics-threshold-readonly-hint">
            本项目单独设置；去「项目设置」调整；按整卷得分率判定，不改成绩。
          </span>
          <n-button
            class="analytics-open-project-settings"
            size="small"
            type="primary"
            secondary
            @click="openProjectSettings"
          >
            去项目设置调整
          </n-button>
        </div>
        <n-empty
          description="完成批阅后，这里会显示分数统计、学情分析与导出入口。"
        />
      </div>
    </n-card>

    <n-modal
      :show="exportDialogVisible"
      preset="card"
      title="导出 JSON"
      style="width: min(720px, calc(100vw - 40px))"
      @close="exportDialogVisible = false"
    >
      <div class="analytics-export-form">
        <div class="analytics-section-copy">
          请选择本次导出的试卷范围。导出的 JSON
          会包含每份答卷的批阅结果、学生信息与逐题明细。
        </div>
        <n-radio-group v-model:value="exportScope" class="analytics-export-group">
          <div
            v-for="option in exportScopeOptions"
            :key="option.value"
            class="analytics-export-option"
          >
            <div class="analytics-export-copy">
              <div class="analytics-export-label">{{ option.label }}</div>
              <div class="analytics-export-hint">{{ option.description }}</div>
            </div>
            <n-radio :value="option.value" />
          </div>
        </n-radio-group>
      </div>
      <template #footer>
        <div class="analytics-modal-footer">
          <n-button
            :disabled="exportJsonLoading"
            @click="exportDialogVisible = false"
          >
            取消
          </n-button>
          <n-button
            type="primary"
            :loading="exportJsonLoading"
            @click="confirmExportJson"
          >
            选择保存位置并导出
          </n-button>
        </div>
      </template>
    </n-modal>

    <n-modal
      v-model:show="errorReportModalVisible"
      preset="card"
      title="讲评课错因聚类报告"
      :bordered="false"
      style="width: min(860px, 92vw)"
    >
      <div v-if="errorReportLoading" class="analytics-report-loading">
        正在汇总全班得分点与匿名作答样本，生成讲评课错因分析报告…
      </div>
      <div v-else-if="errorReportMarkdown" class="analytics-report-body">
        <div v-if="errorReportMeta" class="analytics-report-meta">
          <n-tag size="small" :bordered="false" type="info">
            样本 {{ errorReportMeta.studentCount }} 份
          </n-tag>
          <n-tag size="small" :bordered="false">
            主观题 {{ errorReportMeta.subjectiveQuestionCount }} 道
          </n-tag>
          <n-tag
            v-if="errorReportMeta.objectiveQuestionCount > 0"
            size="small"
            :bordered="false"
          >
            客观题 {{ errorReportMeta.objectiveQuestionCount }} 道
          </n-tag>
        </div>
        <div class="analytics-report-md">
          <MarkdownRenderer :source="errorReportMarkdown" />
        </div>
      </div>
      <template #footer>
        <div class="analytics-modal-footer">
          <n-button @click="errorReportModalVisible = false">关闭</n-button>
          <n-button
            secondary
            :disabled="errorReportLoading || !errorReportMarkdown"
            @click="handleCopyErrorReport"
          >
            复制全文
          </n-button>
          <n-button
            type="primary"
            :loading="exportErrorReportLoading"
            :disabled="errorReportLoading || !errorReportMarkdown"
            @click="handleExportErrorReportMd"
          >
            导出 Markdown
          </n-button>
        </div>
      </template>
    </n-modal>
  </div>
</template>

<style scoped>
.analytics-panel {
  display: grid;
  gap: 18px;
  min-width: 0;
}

.analytics-card {
  min-width: 0;
}

.analytics-hero-body {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 22px;
  flex-wrap: wrap;
}

.analytics-hero-copy {
  display: grid;
  gap: 10px;
  max-width: 760px;
  min-width: 0;
}

.analytics-hero-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.analytics-report-loading {
  padding: 36px 12px;
  text-align: center;
  font-size: 13.5px;
  color: #475569;
}

.analytics-report-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.analytics-report-meta {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.analytics-report-md {
  max-height: 62vh;
  overflow: auto;
  padding: 12px 14px;
  border-radius: 10px;
  background: rgba(248, 250, 252, 0.9);
  border: 1px solid rgba(15, 23, 42, 0.08);
}

.analytics-main {
  display: grid;
  gap: 18px;
  min-width: 0;
}

.analytics-metrics-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 140px), 1fr));
  gap: 14px;
}

.analytics-card-body {
  display: grid;
  gap: 14px;
  min-width: 0;
}

.analytics-section-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.analytics-section-head > div:first-child {
  min-width: 0;
}

.analytics-section-title {
  font-size: 20px;
  font-weight: 800;
  color: #0f172a;
  line-height: 1.35;
}

.analytics-section-copy {
  margin-top: 4px;
  font-size: 13px;
  line-height: 1.7;
  color: #64748b;
  min-width: 0;
}

.analytics-threshold-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.analytics-summary-row {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 120px), 1fr));
  gap: 10px;
}

.analytics-summary-item {
  display: grid;
  gap: 4px;
  padding: 10px 12px;
  border: 1px solid rgba(148, 163, 184, 0.16);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.78);
  min-width: 0;
}

.analytics-summary-label {
  font-size: 11px;
  font-weight: 600;
  color: #64748b;
}

.analytics-summary-value {
  font-size: 18px;
  font-weight: 800;
  color: #0f172a;
  line-height: 1.3;
}

.analytics-threshold-readonly {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 14px;
  padding: 10px 14px;
  border: 1px solid rgba(var(--accent-bright-rgb), 0.18);
  border-radius: 14px;
  background:
    radial-gradient(
      circle at top left,
      rgba(var(--accent-bright-rgb), 0.1),
      transparent 46%
    ),
    rgba(248, 253, 252, 0.9);
}

.analytics-threshold-readonly-text {
  color: var(--accent-ink);
  font-size: 13px;
  font-weight: 700;
  line-height: 1.5;
}

.analytics-threshold-readonly-hint {
  color: #64748b;
  font-size: 11.5px;
  line-height: 1.55;
}

.analytics-empty-state {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.analytics-error-alert {
  border-radius: 12px;
}

.analytics-loading {
  padding: 8px 0;
  font-size: 12px;
  color: #94a3b8;
}

.analytics-loading--center {
  padding: 28px 0;
  text-align: center;
  font-size: 13px;
}

.analytics-score-chart {
  width: 100%;
  height: 320px;
  min-width: 0;
  border-radius: 22px;
  background:
    radial-gradient(
      circle at top left,
      rgba(var(--accent-bright-rgb), 0.12),
      transparent 34%
    ),
    linear-gradient(
      135deg,
      rgba(255, 255, 255, 0.94),
      rgba(244, 249, 250, 0.84)
    );
  border: 1px solid rgba(148, 163, 184, 0.16);
}

.analytics-chart {
  width: 100%;
  height: 300px;
  min-width: 0;
  border-radius: 18px;
  background:
    radial-gradient(
      circle at top left,
      rgba(var(--accent-bright-rgb), 0.1),
      transparent 36%
    ),
    linear-gradient(
      135deg,
      rgba(255, 255, 255, 0.94),
      rgba(244, 249, 250, 0.84)
    );
  border: 1px solid rgba(148, 163, 184, 0.16);
}

.analytics-discrimination-note {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: #64748b;
}

.analytics-discrimination-chip {
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(79, 70, 229, 0.08);
  color: #4338ca;
}

.analytics-question-card-head {
  align-items: flex-start;
}

.analytics-question-list {
  display: grid;
  gap: 14px;
  max-height: 520px;
  overflow: auto;
  padding-right: 4px;
}

.analytics-question-row {
  display: grid;
  gap: 10px;
  padding: 14px;
  border-radius: 18px;
  border: 1px solid rgba(148, 163, 184, 0.16);
  background: rgba(255, 255, 255, 0.78);
}

.analytics-question-row-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
}

.analytics-question-main {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 12px;
  align-items: flex-start;
  min-width: 0;
}

.analytics-question-title {
  font-weight: 800;
  color: var(--text);
  line-height: 1.35;
  min-width: 0;
  font-size: 14px;
}

.analytics-question-meta {
  margin-top: 4px;
  color: var(--muted);
  font-size: 12px;
}

.analytics-question-rate {
  color: var(--accent);
  font-size: 18px;
  font-weight: 800;
  white-space: nowrap;
}

.analytics-rate-track {
  height: 9px;
  border-radius: 999px;
  overflow: hidden;
  background: rgba(148, 163, 184, 0.16);
}

.analytics-rate-bar {
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, var(--accent-bright), #62c3a5);
}

.analytics-export-form {
  display: grid;
  gap: 14px;
}

.analytics-export-group {
  display: grid;
  gap: 12px;
}

.analytics-export-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 16px;
  border-radius: 18px;
  border: 1px solid var(--line);
  background: rgba(255, 255, 255, 0.7);
  cursor: pointer;
}

.analytics-export-copy {
  display: grid;
  gap: 4px;
  min-width: 0;
}

.analytics-export-label {
  font-weight: 700;
  color: #0f172a;
}

.analytics-export-hint {
  font-size: 13px;
  color: var(--muted);
  line-height: 1.6;
}

.analytics-modal-footer {
  display: flex;
  align-items: center;
  gap: 12px;
}

@media (max-width: 720px) {
  .analytics-score-chart {
    height: 260px;
  }

  .analytics-chart {
    height: 260px;
  }
}
</style>
