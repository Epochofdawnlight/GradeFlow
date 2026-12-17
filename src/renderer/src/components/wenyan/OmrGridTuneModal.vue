<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { NButton, NInputNumber, NModal } from 'naive-ui';
import type { WenyanOmrBlock, WenyanOmrLayout } from '@preload/contracts';
import {
  computeOmrManualCells,
  countLocatedBoxes,
  locatedCellRects,
  type OmrManualCell,
} from '@/utils/omrGrid';

type RatioKey = 'labelRatio' | 'topSkip' | 'bottomSkip' | 'gapRatio';

const props = defineProps<{
  show: boolean;
  /** 该块所在页的图片地址；无图/加载失败时显示空态，但参数仍可调。 */
  imageSrc: string;
  block: WenyanOmrBlock | null;
  blockIndex: number;
  layout: WenyanOmrLayout;
  /** 本块第一题的整卷题号（1 基）。 */
  questionStart: number;
  optionCount: number;
}>();

const emit = defineEmits<{
  (event: 'update:show', value: boolean): void;
  (
    event: 'save',
    payload: {
      labelRatio?: number;
      topSkip?: number;
      bottomSkip?: number;
      gapRatio?: number;
    },
  ): void;
}>();

const RATIO_DEFAULTS: Record<RatioKey, number> = {
  labelRatio: 0.17,
  topSkip: 0,
  bottomSkip: 0,
  gapRatio: 0.03,
};
const RATIO_LIMITS: Record<RatioKey, number> = {
  labelRatio: 0.6,
  topSkip: 0.4,
  bottomSkip: 0.4,
  gapRatio: 0.25,
};

type DraftRatios = Record<RatioKey, number | null>;

/** 本块覆盖草稿：null 表示回退 layout / 内置默认（0.17 / 0 / 0 / 0.03）。 */
const draft = ref<DraftRatios>({
  labelRatio: null,
  topSkip: null,
  bottomSkip: null,
  gapRatio: null,
});
const viewMode = ref<'manual' | 'located'>('manual');
const imageLoaded = ref(false);
const imageFailed = ref(false);
const restoredHint = ref(false);

// ---- 答题卡放大 / 平移（1x–4x） ----
const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;

const viewportRef = ref<HTMLDivElement | null>(null);
const imageRef = ref<HTMLImageElement | null>(null);
/** 当前缩放倍数（1–4）。 */
const zoom = ref(MIN_ZOOM);
/** 1x 时图片在视口内的适配尺寸（px）；图片与网格叠加共用该基准尺寸。 */
const baseSize = ref({ width: 0, height: 0 });
/** 放大后的平移偏移（视口像素，相对视口中心；仅 zoom>1 时可为非 0）。 */
const panX = ref(0);
const panY = ref(0);
const panning = ref(false);
let panStart: {
  x: number;
  y: number;
  panX: number;
  panY: number;
  pointerId: number;
} | null = null;
let viewportObserver: ResizeObserver | null = null;

/** 供 E2E 读取的稳定缩放值："1" / "1.25" / "2" / "4"。 */
const zoomAttr = computed(() => String(Math.round(zoom.value * 100) / 100));
const zoomLabel = computed(() => `${zoomAttr.value}x`);
/**
 * stage 始终按 1x 适配尺寸布局并居中；放大/平移通过 CSS transform 同步作用于
 * 图片与网格 overlay（overlay 用百分比定位，随 stage 一起变换）。
 */
const stageStyle = computed<Record<string, string>>(() => {
  const base = baseSize.value;
  const transform = `translate(${panX.value}px, ${panY.value}px) scale(${zoom.value})`;
  if (base.width <= 0 || base.height <= 0) {
    // 图片未加载/未测出适配尺寸前先铺满视口（overlay 此时不渲染），避免布局塌陷。
    return { width: '100%', height: '100%', transform };
  }
  return {
    width: `${Math.round(base.width)}px`,
    height: `${Math.round(base.height)}px`,
    transform,
  };
});

function clampRatio(value: unknown, key: RatioKey): number {
  const fallback = RATIO_DEFAULTS[key];
  const num = Number(value);
  const ratio = Number.isFinite(num) ? num : fallback;
  return Math.min(RATIO_LIMITS[key], Math.max(0, ratio));
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// 打开弹窗（或切换到另一块）时，用块上已有的覆盖值初始化草稿；默认看手动网格。
watch(
  () => [props.show, props.blockIndex] as const,
  ([show, blockIndex], previous) => {
    if (!show) {
      resetView();
      return;
    }
    const block = props.block;
    draft.value = {
      labelRatio: numberOrNull(block?.labelRatio),
      topSkip: numberOrNull(block?.topSkip),
      bottomSkip: numberOrNull(block?.bottomSkip),
      gapRatio: numberOrNull(block?.gapRatio),
    };
    viewMode.value = 'manual';
    restoredHint.value = false;
    // 从关闭到打开时图片节点会重新挂载：重置加载态与缩放，等待新的 load/error 事件。
    if (!previous || !previous[0]) {
      imageFailed.value = false;
      imageLoaded.value = false;
      baseSize.value = { width: 0, height: 0 };
      resetView();
    } else if (previous[1] !== blockIndex) {
      // 同一弹窗内切到另一块：回到 1x 看整页，图片是否更换由 imageSrc watcher 处理。
      resetView();
    }
  },
  { immediate: true },
);

watch(
  () => props.imageSrc,
  () => {
    imageFailed.value = false;
    imageLoaded.value = false;
    baseSize.value = { width: 0, height: 0 };
    resetView();
  },
);

// 视口尺寸变化时重新适配 1x 基准尺寸；放大状态保持当前倍数与平移位置。
watch(viewportRef, (element) => {
  viewportObserver?.disconnect();
  viewportObserver = null;
  if (element && typeof ResizeObserver !== 'undefined') {
    viewportObserver = new ResizeObserver(() => {
      measureBase();
    });
    viewportObserver.observe(element);
  }
});

onBeforeUnmount(() => {
  viewportObserver?.disconnect();
  viewportObserver = null;
});

const isHand = computed(() => props.block?.mode === 'hand');
const hasBlock = computed(() => Boolean(props.block));
const hasImage = computed(() => Boolean(props.imageSrc) && !imageFailed.value);

/** 生效中的四项比例：块覆盖优先，否则回退 layout（新项目即内置 0.17/0/0/0.03），再否则硬编码默认。 */
const effectiveRatios = computed<Record<RatioKey, number>>(() => ({
  labelRatio: clampRatio(
    draft.value.labelRatio ?? props.layout?.labelRatio,
    'labelRatio',
  ),
  topSkip: clampRatio(
    draft.value.topSkip ?? props.layout?.topSkip,
    'topSkip',
  ),
  bottomSkip: clampRatio(
    draft.value.bottomSkip ?? props.layout?.bottomSkip,
    'bottomSkip',
  ),
  gapRatio: clampRatio(
    draft.value.gapRatio ?? props.layout?.gapRatio,
    'gapRatio',
  ),
}));

const effectivePercents = computed<Record<RatioKey, number>>(() => ({
  labelRatio: Math.round(effectiveRatios.value.labelRatio * 100),
  topSkip: Math.round(effectiveRatios.value.topSkip * 100),
  bottomSkip: Math.round(effectiveRatios.value.bottomSkip * 100),
  gapRatio: Math.round(effectiveRatios.value.gapRatio * 100),
}));

/** 把草稿里的块覆盖写进块对象，供计算预览（null 项回退 layout / 内置默认）。 */
const effectiveBlock = computed<WenyanOmrBlock | null>(() => {
  const block = props.block;
  if (!block) {
    return null;
  }
  const next: WenyanOmrBlock = { ...block };
  next.labelRatio = draft.value.labelRatio ?? undefined;
  next.topSkip = draft.value.topSkip ?? undefined;
  next.bottomSkip = draft.value.bottomSkip ?? undefined;
  next.gapRatio = draft.value.gapRatio ?? undefined;
  return next;
});

const manualGrid = computed(() => {
  const block = effectiveBlock.value;
  if (!block) {
    return null;
  }
  return computeOmrManualCells(block, props.layout, props.optionCount);
});

const gridQuestionCount = computed(() => {
  if (manualGrid.value) {
    return manualGrid.value.questionCount;
  }
  const count = Math.round(Number(props.block?.questionCount) || 1);
  return Math.max(1, Math.min(100, count));
});
const questionEnd = computed(
  () => props.questionStart + gridQuestionCount.value - 1,
);

const isHetero = computed(
  () => Boolean(manualGrid.value?.columnCounts?.length),
);

const locatedInfo = computed(() =>
  countLocatedBoxes(props.block, props.optionCount),
);
const hasLocatedPreview = computed(
  () => !isHand.value && locatedInfo.value.valid > 0,
);

const manualCells = computed<OmrManualCell[]>(() =>
  viewMode.value === 'manual' ? (manualGrid.value?.cells ?? []) : [],
);
/** 题号标注：每行首格；题数多时每 5 题标一次，避免拥挤。 */
const labelCells = computed<OmrManualCell[]>(() => {
  const total = gridQuestionCount.value;
  return manualCells.value.filter((cell) => {
    if (cell.option !== 0) {
      return false;
    }
    if (total <= 30) {
      return true;
    }
    return (cell.qid - 1) % 5 === 0 || cell.qid === total;
  });
});
const locatedCells = computed(() =>
  viewMode.value === 'located'
    ? locatedCellRects(props.block, props.optionCount)
    : [],
);

const modalTitle = computed(() => {
  const blockNo = props.blockIndex + 1;
  const range =
    questionEnd.value === props.questionStart
      ? `第 ${props.questionStart} 题`
      : `第 ${props.questionStart}–${questionEnd.value} 题`;
  return `手动网格 · 第 ${blockNo} 块（${range}）`;
});

const hasOverrides = computed(() =>
  (Object.keys(RATIO_LIMITS) as RatioKey[]).some(
    (key) => draft.value[key] !== null,
  ),
);

function setDraftValue(key: RatioKey, value: number | null): void {
  const next: DraftRatios = { ...draft.value };
  next[key] = value;
  draft.value = next;
  restoredHint.value = false;
}

function setPercent(key: RatioKey, value: number | null): void {
  const raw = Number(value);
  const percent = Number.isFinite(raw) ? raw : 0;
  setDraftValue(
    key,
    Math.min(RATIO_LIMITS[key], Math.max(0, percent / 100)),
  );
}

function restoreDefaults(): void {
  draft.value = {
    labelRatio: null,
    topSkip: null,
    bottomSkip: null,
    gapRatio: null,
  };
  viewMode.value = 'manual';
  restoredHint.value = true;
}

function setViewMode(next: 'manual' | 'located'): void {
  if (next === 'located' && !hasLocatedPreview.value) {
    return;
  }
  viewMode.value = next;
}

function clampZoom(value: number): number {
  const next = Math.round(value * 100) / 100;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
}

/** 1x 适配尺寸：按视口与图片原始宽高取 contain，图片与网格叠加共用。 */
function measureBase(): void {
  const viewport = viewportRef.value;
  const image = imageRef.value;
  if (!viewport || !image) {
    return;
  }
  const naturalWidth = image.naturalWidth || 0;
  const naturalHeight = image.naturalHeight || 0;
  if (naturalWidth <= 0 || naturalHeight <= 0) {
    return;
  }
  const boxWidth = viewport.clientWidth;
  const boxHeight = viewport.clientHeight;
  if (boxWidth <= 0 || boxHeight <= 0) {
    return;
  }
  const scale = Math.min(boxWidth / naturalWidth, boxHeight / naturalHeight);
  const next = {
    width: Math.max(1, Math.round(naturalWidth * scale)),
    height: Math.max(1, Math.round(naturalHeight * scale)),
  };
  if (
    next.width === baseSize.value.width &&
    next.height === baseSize.value.height
  ) {
    return;
  }
  baseSize.value = next;
  clampCurrentPan();
}

/** 平移范围：至少保留 50% 视口的拖动余量，保证任一方向都能拖动查看；图更大时按超出量放宽。 */
function panLimits(nextZoom: number): { x: number; y: number } {
  const viewport = viewportRef.value;
  const base = baseSize.value;
  if (
    !viewport ||
    base.width <= 0 ||
    base.height <= 0 ||
    nextZoom <= MIN_ZOOM
  ) {
    return { x: 0, y: 0 };
  }
  const boxWidth = viewport.clientWidth;
  const boxHeight = viewport.clientHeight;
  return {
    x: Math.max((base.width * nextZoom - boxWidth) / 2, boxWidth * 0.5, 0),
    y: Math.max((base.height * nextZoom - boxHeight) / 2, boxHeight * 0.5, 0),
  };
}

function clampPan(
  x: number,
  y: number,
  nextZoom: number,
): { x: number; y: number } {
  const limit = panLimits(nextZoom);
  return {
    x: Math.min(limit.x, Math.max(-limit.x, x)),
    y: Math.min(limit.y, Math.max(-limit.y, y)),
  };
}

function setPan(nextX: number, nextY: number): void {
  panX.value = Math.round(nextX);
  panY.value = Math.round(nextY);
}

function clampCurrentPan(): void {
  const clamped = clampPan(panX.value, panY.value, zoom.value);
  setPan(clamped.x, clamped.y);
}

/** 复位视图：回到 1x、居中、清除平移（“适应窗口”）。 */
function resetView(): void {
  panning.value = false;
  panStart = null;
  zoom.value = MIN_ZOOM;
  panX.value = 0;
  panY.value = 0;
  void nextTick(() => {
    if (imageLoaded.value) {
      measureBase();
    }
  });
}

/**
 * 设置缩放倍数，并让光标（缺省为视口中心）下的图像点在缩放后保持不动。
 * 放大/平移只改 stage 的 transform；图片与网格 overlay 作为同一 stage 同步变换。
 */
function setZoom(
  nextValue: number,
  anchor?: { clientX: number; clientY: number },
): void {
  const next = clampZoom(nextValue);
  const previous = zoom.value;
  if (next === previous) {
    return;
  }
  const viewport = viewportRef.value;
  const base = baseSize.value;
  if (!viewport || base.width <= 0 || base.height <= 0) {
    zoom.value = next;
    if (next <= MIN_ZOOM) {
      panX.value = 0;
      panY.value = 0;
    }
    return;
  }
  const rect = viewport.getBoundingClientRect();
  const boxWidth = viewport.clientWidth;
  const boxHeight = viewport.clientHeight;
  const anchorX = anchor ? anchor.clientX - rect.left : boxWidth / 2;
  const anchorY = anchor ? anchor.clientY - rect.top : boxHeight / 2;
  // 光标相对视口中心；图像坐标相对图像中心（-0.5..0.5）。
  const cursorX = anchorX - boxWidth / 2;
  const cursorY = anchorY - boxHeight / 2;
  const rawU = (cursorX - panX.value) / (base.width * previous);
  const rawV = (cursorY - panY.value) / (base.height * previous);
  // 光标落在图外留白时按最近边缘锚定，避免图像跳走。
  const u = Math.min(0.5, Math.max(-0.5, rawU));
  const v = Math.min(0.5, Math.max(-0.5, rawV));
  const nextPanX = cursorX - u * base.width * next;
  const nextPanY = cursorY - v * base.height * next;
  zoom.value = next;
  if (next <= MIN_ZOOM) {
    setPan(0, 0);
  } else {
    const clamped = clampPan(nextPanX, nextPanY, next);
    setPan(clamped.x, clamped.y);
  }
}

function zoomIn(): void {
  setZoom(zoom.value + ZOOM_STEP);
}

function zoomOut(): void {
  setZoom(zoom.value - ZOOM_STEP);
}

function fitView(): void {
  resetView();
}

function handleWheel(event: WheelEvent): void {
  if (!hasImage.value || baseSize.value.width <= 0 || !event.deltaY) {
    return;
  }
  const direction = event.deltaY < 0 ? 1 : -1;
  const step = event.ctrlKey ? 0.1 : ZOOM_STEP;
  setZoom(zoom.value + direction * step, {
    clientX: event.clientX,
    clientY: event.clientY,
  });
}

function handlePanStart(event: PointerEvent): void {
  if (
    event.button !== 0 ||
    zoom.value <= MIN_ZOOM ||
    baseSize.value.width <= 0
  ) {
    return;
  }
  const viewport = viewportRef.value;
  if (!viewport) {
    return;
  }
  event.preventDefault();
  panning.value = true;
  panStart = {
    x: event.clientX,
    y: event.clientY,
    panX: panX.value,
    panY: panY.value,
    pointerId: event.pointerId,
  };
  viewport.setPointerCapture?.(event.pointerId);
}

function handlePanMove(event: PointerEvent): void {
  if (!panning.value || !panStart || event.pointerId !== panStart.pointerId) {
    return;
  }
  event.preventDefault();
  const clamped = clampPan(
    panStart.panX + (event.clientX - panStart.x),
    panStart.panY + (event.clientY - panStart.y),
    zoom.value,
  );
  setPan(clamped.x, clamped.y);
}

function handlePanEnd(event: PointerEvent): void {
  const viewport = viewportRef.value;
  if (!panStart || event.pointerId !== panStart.pointerId) {
    return;
  }
  panning.value = false;
  panStart = null;
  if (viewport?.hasPointerCapture?.(event.pointerId)) {
    viewport.releasePointerCapture(event.pointerId);
  }
}

function onImageLoad(): void {
  imageFailed.value = false;
  imageLoaded.value = true;
  panning.value = false;
  panStart = null;
  void nextTick(() => {
    measureBase();
    // 弹窗入场动画/布局尚未稳定时视口尺寸可能还是 0：下一帧再兜底量一次。
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (baseSize.value.width <= 0) {
          measureBase();
        }
      });
    }
  });
}

function onImageError(): void {
  imageFailed.value = true;
  imageLoaded.value = false;
  baseSize.value = { width: 0, height: 0 };
  zoom.value = MIN_ZOOM;
  panX.value = 0;
  panY.value = 0;
  panning.value = false;
  panStart = null;
}

function handleShowUpdate(value: boolean): void {
  emit('update:show', value);
}

function close(): void {
  emit('update:show', false);
}

function roundRatio(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function save(): void {
  if (!props.block) {
    return;
  }
  const payload: {
    labelRatio?: number;
    topSkip?: number;
    bottomSkip?: number;
    gapRatio?: number;
  } = {};
  if (draft.value.labelRatio !== null) {
    payload.labelRatio = roundRatio(draft.value.labelRatio);
  }
  if (draft.value.topSkip !== null) {
    payload.topSkip = roundRatio(draft.value.topSkip);
  }
  if (draft.value.bottomSkip !== null) {
    payload.bottomSkip = roundRatio(draft.value.bottomSkip);
  }
  if (draft.value.gapRatio !== null) {
    payload.gapRatio = roundRatio(draft.value.gapRatio);
  }
  emit('save', payload);
  emit('update:show', false);
}

function blockStyle(): Record<string, string> {
  const block = props.block;
  if (!block) {
    return {};
  }
  return {
    left: `${block.x * 100}%`,
    top: `${block.y * 100}%`,
    width: `${block.width * 100}%`,
    height: `${block.height * 100}%`,
  };
}

function cellStyle(cell: {
  x: number;
  y: number;
  w: number;
  h: number;
}): Record<string, string> {
  return {
    left: `${cell.x * 100}%`,
    top: `${cell.y * 100}%`,
    width: `${cell.w * 100}%`,
    height: `${cell.h * 100}%`,
  };
}
</script>

<template>
  <n-modal
    :show="show"
    preset="card"
    :bordered="false"
    :mask-closable="false"
    :title="modalTitle"
    :aria-label="modalTitle"
    :style="{
      width: 'min(960px, calc(100vw - 32px))',
      maxHeight: 'calc(100vh - 32px)',
    }"
    @update:show="handleShowUpdate"
  >
    <div class="omr-tune-modal">
      <p class="omr-tune-intro">
        按题号区宽度、上下留空与选项间距采样；改参数即时预览，保存后写回本块。
      </p>

      <div class="omr-tune-body">
        <section class="omr-tune-preview" aria-label="手动网格预览">
          <div class="omr-tune-view-bar">
            <div
              class="omr-tune-view-toggle"
              role="group"
              aria-label="预览内容"
            >
              <button
                type="button"
                class="omr-tune-view-btn"
                :class="{ 'is-active': viewMode === 'manual' }"
                :aria-pressed="viewMode === 'manual'"
                @click="setViewMode('manual')"
              >
                手动网格
              </button>
              <button
                type="button"
                class="omr-tune-view-btn"
                :class="{ 'is-active': viewMode === 'located' }"
                :aria-pressed="viewMode === 'located'"
                :disabled="!hasLocatedPreview"
                :title="
                  hasLocatedPreview
                    ? '查看该块的定位框（只读）'
                    : '该块还没有定位框；可回「选择题批阅」点“自动定位”'
                "
                @click="setViewMode('located')"
              >
                定位框（只读）
              </button>
            </div>
            <div class="omr-tune-legend" aria-label="图例">
              <span class="omr-tune-legend-item">
                <i class="omr-tune-swatch is-manual" />手动网格
              </span>
              <span class="omr-tune-legend-item">
                <i class="omr-tune-swatch is-located" />定位框
              </span>
              <span class="omr-tune-legend-item">
                <i class="omr-tune-swatch is-block" />块范围
              </span>
            </div>
          </div>

          <div class="omr-tune-zoom-bar" role="group" aria-label="答题卡缩放">
            <button
              type="button"
              class="omr-tune-zoom-btn"
              :class="{ 'is-at-limit': zoom <= 1 }"
              aria-label="缩小答题卡"
              title="缩小答题卡"
              @click="zoomOut"
            >
              −
            </button>
            <span class="omr-tune-zoom-value" aria-live="polite">
              {{ zoomLabel }}
            </span>
            <button
              type="button"
              class="omr-tune-zoom-btn"
              :class="{ 'is-at-limit': zoom >= 4 }"
              aria-label="放大答题卡"
              title="放大答题卡"
              @click="zoomIn"
            >
              +
            </button>
            <button
              type="button"
              class="omr-tune-zoom-btn is-fit"
              aria-label="适应窗口"
              title="适应窗口（复位 1x 并居中）"
              @click="fitView"
            >
              适应窗口
            </button>
            <span class="omr-tune-zoom-hint">
              滚轮缩放 · 放大后拖动平移 · 适应窗口复位
            </span>
          </div>

          <div
            v-if="hasImage"
            ref="viewportRef"
            class="omr-tune-stage-wrap"
            :class="{ 'is-zoomed': zoom > 1, 'is-panning': panning }"
            @wheel.prevent="handleWheel"
            @pointerdown="handlePanStart"
            @pointermove="handlePanMove"
            @pointerup="handlePanEnd"
            @pointercancel="handlePanEnd"
            @lostpointercapture="handlePanEnd"
          >
            <div
              class="omr-tune-stage"
              :data-zoom="zoomAttr"
              :data-pan-x="Math.round(panX)"
              :data-pan-y="Math.round(panY)"
              :style="stageStyle"
            >
              <img
                ref="imageRef"
                class="omr-tune-image"
                :src="imageSrc"
                alt="客观题块所在页"
                draggable="false"
                @load="onImageLoad"
                @error="onImageError"
              />
              <div
                v-if="imageLoaded && baseSize.width > 0"
                class="omr-tune-overlay"
                aria-hidden="true"
              >
                <div
                  v-if="block"
                  class="omr-tune-block-range"
                  :style="blockStyle()"
                />
                <template v-if="viewMode === 'manual'">
                  <div
                    v-for="cell in manualCells"
                    :key="`m-${cell.qid}-${cell.option}`"
                    class="omr-tune-cell is-manual"
                    :style="cellStyle(cell)"
                  />
                  <span
                    v-for="cell in labelCells"
                    :key="`l-${cell.qid}`"
                    class="omr-tune-cell-label"
                    :style="cellStyle(cell)"
                  >
                    {{ questionStart + cell.qid - 1 }}
                  </span>
                </template>
                <template v-else>
                  <div
                    v-for="cell in locatedCells"
                    :key="`d-${cell.qid}-${cell.option}`"
                    class="omr-tune-cell is-located"
                    :style="cellStyle(cell)"
                  />
                </template>
              </div>
            </div>
          </div>
          <div v-else-if="imageFailed" class="omr-tune-empty">
            <strong>页面图片加载失败</strong>
            <span>
              仍可调整右侧参数并保存；回「选择题批阅」检查该页图片或重新导入答卷。
            </span>
          </div>
          <div v-else class="omr-tune-empty">
            <strong>当前没有可用页面图片</strong>
            <span>
              请先在「选择题批阅」选择有该页图片的答卷；仍可调整右侧参数并保存到本块。
            </span>
          </div>

          <div class="omr-tune-preview-note">
            <template v-if="block">
              底图：第 {{ block.pageIndex + 1 }} 页 · 第 {{ blockIndex + 1 }} 块
              · 第 {{ questionStart
              }}{{ questionEnd !== questionStart ? `–${questionEnd}` : '' }} 题
              <template v-if="isHand">
                · 手写答案表块，网格仅作预览，识别时整块交给视觉模型
              </template>
              <template v-else-if="isHetero">
                · 异形分栏块，网格按每列题量定位
              </template>
              <template v-else-if="!hasLocatedPreview">
                · 尚无定位框，采样按手动网格
              </template>
            </template>
            <template v-else>
              当前块不存在，请关闭后到「选择题批阅」重新选择。
            </template>
          </div>
        </section>

        <aside class="omr-tune-panel" aria-label="手动网格参数">
          <div class="omr-tune-panel-head">
            <h4>手动网格参数</h4>
            <p>四项相对本块裁剪图；未覆盖项回退默认值。</p>
          </div>

          <div class="omr-tune-fields">
            <label class="omr-tune-field">
              <span class="omr-tune-field-head">
                <span class="omr-tune-field-label">题号区宽度（%）</span>
                <span class="omr-tune-field-value">
                  {{ effectivePercents.labelRatio }}%
                </span>
              </span>
              <n-input-number
                :value="effectivePercents.labelRatio"
                :min="0"
                :max="60"
                :step="1"
                size="small"
                :disabled="!hasBlock"
                style="width: 100%"
                :input-props="{ 'aria-label': '题号区宽度（%）' }"
                @update:value="setPercent('labelRatio', $event)"
              />
            </label>
            <label class="omr-tune-field">
              <span class="omr-tune-field-head">
                <span class="omr-tune-field-label">顶部留空（%）</span>
                <span class="omr-tune-field-value">
                  {{ effectivePercents.topSkip }}%
                </span>
              </span>
              <n-input-number
                :value="effectivePercents.topSkip"
                :min="0"
                :max="40"
                :step="1"
                size="small"
                :disabled="!hasBlock"
                style="width: 100%"
                :input-props="{ 'aria-label': '顶部留空（%）' }"
                @update:value="setPercent('topSkip', $event)"
              />
            </label>
            <label class="omr-tune-field">
              <span class="omr-tune-field-head">
                <span class="omr-tune-field-label">底部留空（%）</span>
                <span class="omr-tune-field-value">
                  {{ effectivePercents.bottomSkip }}%
                </span>
              </span>
              <n-input-number
                :value="effectivePercents.bottomSkip"
                :min="0"
                :max="40"
                :step="1"
                size="small"
                :disabled="!hasBlock"
                style="width: 100%"
                :input-props="{ 'aria-label': '底部留空（%）' }"
                @update:value="setPercent('bottomSkip', $event)"
              />
            </label>
            <label class="omr-tune-field">
              <span class="omr-tune-field-head">
                <span class="omr-tune-field-label">选项间距（%）</span>
                <span class="omr-tune-field-value">
                  {{ effectivePercents.gapRatio }}%
                </span>
              </span>
              <n-input-number
                :value="effectivePercents.gapRatio"
                :min="0"
                :max="25"
                :step="1"
                size="small"
                :disabled="!hasBlock"
                style="width: 100%"
                :input-props="{ 'aria-label': '选项间距（%）' }"
                @update:value="setPercent('gapRatio', $event)"
              />
            </label>
          </div>

          <div class="omr-tune-derived" aria-live="polite">
            <div class="omr-tune-derived-row">
              <span class="omr-tune-derived-label">推算网格</span>
              <span v-if="manualGrid" class="omr-tune-derived-value">
                {{ manualGrid.columns }} 列 × {{ manualGrid.maxRows }} 行（按每列题量/题数推算）
              </span>
              <span v-else class="omr-tune-derived-value">—</span>
            </div>
            <div
              v-if="isHetero && manualGrid?.columnCounts"
              class="omr-tune-note is-hetero"
            >
              按每列题量 {{ manualGrid.columnCounts.join(',') }}
              定位，行高按最多列 {{ manualGrid.maxRows }} 行。
            </div>
            <div v-if="isHand" class="omr-tune-note is-hand">
              手写答案表按视觉模型整块识别，不需要网格（仍可预览）。
            </div>
            <div
              v-else-if="!hasLocatedPreview"
              class="omr-tune-note"
            >
              尚无定位框；保存后按手动网格采样，可回「选择题批阅」点“自动定位”。
            </div>
            <div v-else class="omr-tune-note is-located">
              定位框 {{ locatedInfo.valid }}/{{ locatedInfo.total }}；采样{{
                locatedInfo.complete ? '用定位框' : '回退手动网格'
              }}。
            </div>
            <div class="omr-tune-note is-inherit">
              {{
                hasOverrides
                  ? '将保存已调整的覆盖值；未覆盖项仍用默认值。'
                  : '当前未覆盖任何项：全部使用默认值。'
              }}
            </div>
            <div v-if="restoredHint" class="omr-tune-note is-restored">
              已恢复默认；点“保存到本块”后清除本块覆盖。
            </div>
          </div>
        </aside>
      </div>
    </div>

    <template #footer>
      <div class="omr-tune-footer">
        <div class="omr-tune-footer-left">
          <n-button
            size="small"
            secondary
            :disabled="!hasBlock"
            @click="restoreDefaults"
          >
            恢复默认
          </n-button>
          <span class="omr-tune-footer-hint">
            保存后自动写回当前分区。
          </span>
        </div>
        <div class="omr-tune-footer-right">
          <n-button size="small" @click="close">取消</n-button>
          <n-button
            size="small"
            type="primary"
            :disabled="!hasBlock"
            @click="save"
          >
            保存到本块
          </n-button>
        </div>
      </div>
    </template>
  </n-modal>
</template>

<style scoped>
.omr-tune-modal {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-height: calc(100vh - 190px);
  overflow-y: auto;
  padding-right: 2px;
  font-size: 12px;
  color: #334155;
}

.omr-tune-intro {
  margin: 0;
  padding: 8px 11px;
  border: 1px solid rgba(var(--accent-bright-rgb), 0.16);
  border-radius: 10px;
  background: rgba(var(--accent-bright-rgb), 0.06);
  color: #475569;
  font-size: 12px;
  line-height: 1.65;
}

.omr-tune-body {
  display: grid;
  grid-template-columns: minmax(0, 1.55fr) minmax(248px, 0.85fr);
  gap: 14px;
  align-items: start;
  min-width: 0;
}

.omr-tune-preview {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.omr-tune-view-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.omr-tune-view-toggle {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 999px;
  background: #f1f5f9;
}

.omr-tune-view-btn {
  padding: 4px 10px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: #64748b;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  cursor: pointer;
}

.omr-tune-view-btn:hover:not(:disabled) {
  color: var(--accent-ink);
}

.omr-tune-view-btn:focus-visible {
  outline: 2px solid var(--accent-bright);
  outline-offset: 2px;
}

.omr-tune-view-btn.is-active {
  background: var(--accent-bright);
  color: #ffffff;
}

.omr-tune-view-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.omr-tune-legend {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  color: #64748b;
  font-size: 11px;
  line-height: 1.5;
}

.omr-tune-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}

/* ---- 答题卡缩放条（− / 缩放比例 / + / 适应窗口） ---- */
.omr-tune-zoom-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 5px 8px;
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.72);
  font-size: 11px;
  color: #64748b;
}

.omr-tune-zoom-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 26px;
  height: 26px;
  padding: 0 8px;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 8px;
  background: #ffffff;
  color: #334155;
  font-size: 14px;
  font-weight: 700;
  line-height: 1;
  cursor: pointer;
}

.omr-tune-zoom-btn:hover {
  border-color: rgba(var(--accent-bright-rgb), 0.55);
  color: var(--accent-ink);
}

.omr-tune-zoom-btn:focus-visible {
  outline: 2px solid var(--accent-bright);
  outline-offset: 2px;
}

.omr-tune-zoom-btn.is-at-limit {
  opacity: 0.45;
}

.omr-tune-zoom-btn.is-fit {
  padding: 0 9px;
  font-size: 11px;
  font-weight: 600;
}

.omr-tune-zoom-value {
  min-width: 44px;
  padding: 0 2px;
  text-align: center;
  color: var(--accent-ink);
  font-size: 12px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.omr-tune-zoom-hint {
  margin-left: auto;
  color: #94a3b8;
  font-size: 11px;
  line-height: 1.5;
  white-space: nowrap;
}

.omr-tune-swatch {
  display: inline-block;
  width: 15px;
  height: 9px;
  border-radius: 2px;
}

.omr-tune-swatch.is-manual {
  border: 1.5px solid var(--accent-bright);
  background: rgba(var(--accent-bright-rgb), 0.12);
}

.omr-tune-swatch.is-located {
  border: 1.5px dashed #2563eb;
  background: rgba(37, 99, 235, 0.1);
}

.omr-tune-swatch.is-block {
  border: 2px solid #c2410c;
  background: rgba(194, 65, 12, 0.08);
}

.omr-tune-stage-wrap {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: clamp(220px, 52vh, 520px);
  min-height: 220px;
  overflow: hidden;
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 14px;
  background: linear-gradient(
    160deg,
    rgba(240, 253, 250, 0.9),
    rgba(248, 250, 252, 0.95)
  );
  user-select: none;
}

.omr-tune-stage-wrap.is-zoomed {
  cursor: grab;
  touch-action: none;
}

.omr-tune-stage-wrap.is-panning {
  cursor: grabbing;
}

/* 1x 适配尺寸由 JS 测出后写到 stage 的 width/height；放大/平移只改 transform，
   图片与网格 overlay（百分比定位）因此天然同步变换。 */
.omr-tune-stage {
  position: relative;
  flex: 0 0 auto;
  line-height: 0;
  border-radius: 8px;
  overflow: hidden;
  box-shadow: 0 8px 20px rgba(15, 23, 42, 0.1);
  transform-origin: center center;
  will-change: transform;
}

.omr-tune-image {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  user-select: none;
  -webkit-user-drag: none;
}

.omr-tune-overlay {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.omr-tune-block-range {
  position: absolute;
  box-sizing: border-box;
  border: 2px solid #c2410c;
  border-radius: 3px;
  background: rgba(194, 65, 12, 0.05);
}

.omr-tune-cell {
  position: absolute;
  box-sizing: border-box;
  border-radius: 2px;
}

.omr-tune-cell.is-manual {
  border: 1px solid rgba(var(--accent-bright-rgb), 0.92);
  background: rgba(var(--accent-bright-rgb), 0.1);
}

.omr-tune-cell.is-located {
  border: 1.2px dashed #2563eb;
  background: rgba(37, 99, 235, 0.1);
}

.omr-tune-cell-label {
  position: absolute;
  padding: 0 1px;
  border-radius: 2px;
  background: rgba(255, 255, 255, 0.8);
  color: var(--accent-ink);
  font-size: 8px;
  font-weight: 700;
  line-height: 1.15;
  pointer-events: none;
}

.omr-tune-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  min-height: 220px;
  padding: 22px 18px;
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.72);
  color: #64748b;
  font-size: 12px;
  line-height: 1.65;
  text-align: center;
}

.omr-tune-empty strong {
  color: #334155;
  font-size: 13px;
}

.omr-tune-preview-note {
  color: #64748b;
  font-size: 11px;
  line-height: 1.55;
  word-break: break-word;
}

.omr-tune-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding: 10px 11px;
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.86);
}

.omr-tune-panel-head h4 {
  margin: 0 0 2px;
  color: #0f172a;
  font-size: 13px;
  font-weight: 700;
}

.omr-tune-panel-head p {
  margin: 0;
  color: #64748b;
  font-size: 11px;
  line-height: 1.55;
}

.omr-tune-fields {
  display: grid;
  gap: 8px;
}

.omr-tune-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.omr-tune-field-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.omr-tune-field-label {
  color: #475569;
  font-size: 12px;
  font-weight: 600;
}

.omr-tune-field-value {
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(var(--accent-bright-rgb), 0.08);
  color: var(--accent);
  font-size: 11px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.omr-tune-derived {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding-top: 8px;
  border-top: 1px dashed rgba(15, 23, 42, 0.08);
  font-size: 11px;
  line-height: 1.55;
}

.omr-tune-derived-row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 6px;
}

.omr-tune-derived-label {
  color: #475569;
  font-weight: 600;
  white-space: nowrap;
}

.omr-tune-derived-value {
  color: var(--accent-ink);
  font-weight: 700;
}

.omr-tune-note {
  padding: 5px 7px;
  border-radius: 8px;
  background: rgba(148, 163, 184, 0.08);
  color: #64748b;
  font-size: 11px;
  line-height: 1.55;
  word-break: break-word;
}

.omr-tune-note.is-hetero {
  background: rgba(194, 65, 12, 0.07);
  color: #9a3412;
}

.omr-tune-note.is-hand {
  background: rgba(79, 70, 229, 0.07);
  color: #4338ca;
}

.omr-tune-note.is-located {
  background: rgba(37, 99, 235, 0.07);
  color: #1d4ed8;
}

.omr-tune-note.is-restored {
  background: rgba(var(--accent-bright-rgb), 0.08);
  color: var(--accent-ink);
}

.omr-tune-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
}

.omr-tune-footer-left,
.omr-tune-footer-right {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.omr-tune-footer-hint {
  color: #94a3b8;
  font-size: 11px;
  line-height: 1.5;
}

@media (max-width: 820px) {
  .omr-tune-body {
    grid-template-columns: minmax(0, 1fr);
  }

  .omr-tune-stage-wrap {
    height: clamp(180px, 40vh, 360px);
    min-height: 180px;
  }

  .omr-tune-empty {
    min-height: 180px;
  }
}

@media (max-width: 560px) {
  .omr-tune-footer {
    align-items: flex-start;
  }

  .omr-tune-footer-right {
    width: 100%;
    justify-content: flex-end;
  }

  .omr-tune-zoom-hint {
    width: 100%;
    margin-left: 0;
    white-space: normal;
  }
}
</style>
