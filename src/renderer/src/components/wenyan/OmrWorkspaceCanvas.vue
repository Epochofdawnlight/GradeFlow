<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from 'vue';

interface CanvasSample {
  x: number;
  y: number;
  w: number;
  h: number;
  /** 整卷题号（1 基）。 */
  qid: number;
  /** 选项字母。 */
  option: string;
  kind: 'manual' | 'located';
}

interface CanvasBlock {
  /** 全局块序号（0 基，跨页连续）。 */
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /** 完整标签，如 `填涂区 1 · 第 1–5 题 · 4 选项`；仅用于 title 与屏幕外文本，不在题面上显示。 */
  label: string;
  mode: 'bubble' | 'hand';
  selected: boolean;
  samples: CanvasSample[];
}

const props = withDefaults(
  defineProps<{
    imageSrc: string;
    pageIndex: number;
    pageCount: number;
    blocks: CanvasBlock[];
    addMode?: boolean;
    disabled?: boolean;
    /** 分区标注（细边框 + 序号徽标）开关；关闭时 block 不渲染。 */
    showRegions?: boolean;
    /** 采样框开关；关闭时 sample 不渲染。分区隐藏时采样框也一并隐藏。 */
    showSamples?: boolean;
    /** 画布上方的当前分区完整信息（完整标签不压在题面上）。 */
    selectionInfo?: string;
  }>(),
  {
    addMode: false,
    disabled: false,
    showRegions: true,
    showSamples: true,
    selectionInfo: '',
  },
);

const emit = defineEmits<{
  (event: 'select-block', index: number): void;
  (
    event: 'add-region',
    rect: { x: number; y: number; width: number; height: number },
  ): void;
  (event: 'page-change', index: number): void;
  (
    event: 'zoom-change',
    state: { zoom: number; panX: number; panY: number },
  ): void;
}>();

const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;

/** 序号徽标屏幕尺寸（反缩放后恒定）：16–18px 小圆点/胶囊，位于块外角上。 */
const BADGE_SIZE = 18;
/**
 * 徽标距块外沿的屏幕间距。徽标是块内绝对定位子元素，包含块是块的 padding box：
 * 选中块边框 2px 在 4x 缩放下占 8px 屏幕，间距取 10px 才能保证任意缩放下徽标
 * 的屏幕矩形都严格在块外（1x 时约 8–9px、4x 时约 2px）。
 */
const BADGE_GAP = 10;

const viewportRef = ref<HTMLDivElement | null>(null);
const wrapRef = ref<HTMLDivElement | null>(null);
const stageRef = ref<HTMLDivElement | null>(null);
const imageRef = ref<HTMLImageElement | null>(null);

const imageLoaded = ref(false);
const imageFailed = ref(false);
const zoom = ref(MIN_ZOOM);
const panX = ref(0);
const panY = ref(0);
const panning = ref(false);
const baseSize = ref({ width: 0, height: 0 });
const draftRect = ref<{
  x: number;
  y: number;
  width: number;
  height: number;
} | null>(null);

let viewportObserver: ResizeObserver | null = null;

type Gesture =
  | {
      mode: 'draw';
      pointerId: number;
      start: { x: number; y: number };
    }
  | {
      mode: 'pan';
      pointerId: number;
      startX: number;
      startY: number;
      panX: number;
      panY: number;
      blockIndex: number | null;
      moved: boolean;
    };
let gesture: Gesture | null = null;

const zoomAttr = computed(() => String(Math.round(zoom.value * 100) / 100));

/** 1x 适配尺寸：wrap 与图片同尺寸（外框即图片框），放大时 stage 以中心为原点变换。 */
const wrapStyle = computed<Record<string, string>>(() => {
  const base = baseSize.value;
  if (base.width <= 0 || base.height <= 0) {
    return { width: '100%', height: '100%' };
  }
  return {
    width: `${Math.round(base.width)}px`,
    height: `${Math.round(base.height)}px`,
  };
});

const stageStyle = computed<Record<string, string>>(() => ({
  transform: `translate(${panX.value}px, ${panY.value}px) scale(${zoom.value})`,
}));

function emitZoom(): void {
  emit('zoom-change', {
    zoom: zoom.value,
    panX: panX.value,
    panY: panY.value,
  });
}

function clampZoom(value: number): number {
  const next = Math.round(value * 100) / 100;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
}

/** 1x 适配尺寸：按 canvas-body 与图片原始宽高取 contain。 */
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
  emitZoom();
}

function clampCurrentPan(): void {
  const clamped = clampPan(panX.value, panY.value, zoom.value);
  setPan(clamped.x, clamped.y);
}

/** 复位视图：1x、居中、清除平移。 */
function resetView(): void {
  panning.value = false;
  gesture = null;
  draftRect.value = null;
  zoom.value = MIN_ZOOM;
  panX.value = 0;
  panY.value = 0;
  emitZoom();
  void nextTick(() => {
    if (imageLoaded.value) {
      measureBase();
    }
  });
}

/**
 * 缩放（1–4x）：以光标（缺省视口中心）为锚，保持锚点下的图像位置不动。
 * 只改 stage transform；块、序号徽标（反缩放）、采样框、新分区草稿都在 stage 内同步变换。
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
    emitZoom();
    return;
  }
  const rect = viewport.getBoundingClientRect();
  const boxWidth = viewport.clientWidth;
  const boxHeight = viewport.clientHeight;
  const anchorX = anchor ? anchor.clientX - rect.left : boxWidth / 2;
  const anchorY = anchor ? anchor.clientY - rect.top : boxHeight / 2;
  const cursorX = anchorX - boxWidth / 2;
  const cursorY = anchorY - boxHeight / 2;
  const rawU = (cursorX - panX.value) / (base.width * previous);
  const rawV = (cursorY - panY.value) / (base.height * previous);
  const u = Math.min(0.5, Math.max(-0.5, rawU));
  const v = Math.min(0.5, Math.max(-0.5, rawV));
  const nextPanX = cursorX - u * base.width * next;
  const nextPanY = cursorY - v * base.height * next;
  zoom.value = next;
  if (next <= MIN_ZOOM) {
    panX.value = 0;
    panY.value = 0;
  } else {
    const clamped = clampPan(nextPanX, nextPanY, next);
    panX.value = Math.round(clamped.x);
    panY.value = Math.round(clamped.y);
  }
  emitZoom();
}

function zoomIn(): void {
  setZoom(zoom.value + ZOOM_STEP);
}

function zoomOut(): void {
  setZoom(zoom.value - ZOOM_STEP);
}

/** 自适应放大并居中聚焦到指定归一化矩形（用于选择题复核时突出选择题区）。 */
function focusBlock(rect: {
  x: number;
  y: number;
  width: number;
  height: number;
}): void {
  const viewport = viewportRef.value;
  if (!viewport || !imageLoaded.value) {
    return;
  }
  measureBase();
  const base = baseSize.value;
  if (base.width <= 0 || base.height <= 0 || rect.width <= 0 || rect.height <= 0) {
    return;
  }
  const boxWidth = viewport.clientWidth;
  const boxHeight = viewport.clientHeight;
  const scaleX = (boxWidth * 0.84) / Math.max(1, base.width * rect.width);
  const scaleY = (boxHeight * 0.78) / Math.max(1, base.height * rect.height);
  const targetZoom = clampZoom(Math.max(1.25, Math.min(scaleX, scaleY)));
  const u = rect.x + rect.width / 2 - 0.5;
  const v = rect.y + rect.height / 2 - 0.5;
  zoom.value = targetZoom;
  const clamped = clampPan(
    -u * base.width * targetZoom,
    -v * base.height * targetZoom,
    targetZoom,
  );
  panX.value = Math.round(clamped.x);
  panY.value = Math.round(clamped.y);
  emitZoom();
}

function handleWheel(event: WheelEvent): void {
  if (
    props.disabled ||
    !imageLoaded.value ||
    baseSize.value.width <= 0 ||
    !event.deltaY
  ) {
    return;
  }
  // 只有 Ctrl/⌘ + 滚轮才缩放，避免页面滚动时误触。
  if (!event.ctrlKey && !event.metaKey) {
    return;
  }
  const direction = event.deltaY < 0 ? 1 : -1;
  const step = event.shiftKey ? 0.1 : ZOOM_STEP;
  setZoom(zoom.value + direction * step, {
    clientX: event.clientX,
    clientY: event.clientY,
  });
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** 把客户端坐标换算成相对当前图像（stage）的 0~1 页面坐标。 */
function pagePoint(event: PointerEvent): { x: number; y: number } | null {
  const stage = stageRef.value;
  if (!stage) {
    return null;
  }
  const rect = stage.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return null;
  }
  return {
    x: clamp01((event.clientX - rect.left) / rect.width),
    y: clamp01((event.clientY - rect.top) / rect.height),
  };
}

function rectFromPoints(
  start: { x: number; y: number },
  end: { x: number; y: number },
): { x: number; y: number; width: number; height: number } {
  const x1 = clamp01(Math.min(start.x, end.x));
  const x2 = clamp01(Math.max(start.x, end.x));
  const y1 = clamp01(Math.min(start.y, end.y));
  const y2 = clamp01(Math.max(start.y, end.y));
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

function handlePointerDown(event: PointerEvent): void {
  if (props.disabled || event.button !== 0) {
    return;
  }
  const wrap = wrapRef.value;
  if (!wrap || !stageRef.value) {
    return;
  }
  const target = event.target as Element | null;
  const blockEl = target?.closest?.('.omr-zone-block') as HTMLElement | null;
  const rawIndex = blockEl?.dataset.blockIndex;
  const blockIndex =
    rawIndex !== undefined && rawIndex !== null && rawIndex !== ''
      ? Number(rawIndex)
      : null;

  if (props.addMode) {
    if (!imageLoaded.value || baseSize.value.width <= 0) {
      return;
    }
    const point = pagePoint(event);
    if (!point) {
      return;
    }
    event.preventDefault();
    draftRect.value = { x: point.x, y: point.y, width: 0, height: 0 };
    gesture = {
      mode: 'draw',
      pointerId: event.pointerId,
      start: point,
    };
    wrap.setPointerCapture?.(event.pointerId);
    return;
  }

  event.preventDefault();
  const canPan = zoom.value > MIN_ZOOM;
  if (canPan) {
    panning.value = true;
  }
  gesture = {
    mode: 'pan',
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    panX: panX.value,
    panY: panY.value,
    blockIndex: Number.isFinite(blockIndex) ? blockIndex : null,
    moved: false,
  };
  wrap.setPointerCapture?.(event.pointerId);
}

function handlePointerMove(event: PointerEvent): void {
  const active = gesture;
  if (!active || event.pointerId !== active.pointerId) {
    return;
  }
  if (active.mode === 'draw') {
    const point = pagePoint(event);
    if (point) {
      draftRect.value = rectFromPoints(active.start, point);
    }
    event.preventDefault();
    return;
  }
  const dx = event.clientX - active.startX;
  const dy = event.clientY - active.startY;
  if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
    active.moved = true;
  }
  if (!active.moved) {
    return;
  }
  event.preventDefault();
  if (zoom.value > MIN_ZOOM) {
    const clamped = clampPan(active.panX + dx, active.panY + dy, zoom.value);
    setPan(clamped.x, clamped.y);
  }
}

function finishGesture(event: PointerEvent, commit: boolean): void {
  const active = gesture;
  if (!active || event.pointerId !== active.pointerId) {
    return;
  }
  gesture = null;
  panning.value = false;
  const wrap = wrapRef.value;
  if (wrap?.hasPointerCapture?.(event.pointerId)) {
    wrap.releasePointerCapture(event.pointerId);
  }
  if (active.mode === 'draw') {
    const rect = draftRect.value;
    draftRect.value = null;
    if (commit && rect && rect.width >= 0.008 && rect.height >= 0.008) {
      emit('add-region', {
        x: round6(rect.x),
        y: round6(rect.y),
        width: round6(rect.width),
        height: round6(rect.height),
      });
    }
    return;
  }
  if (commit && !active.moved && active.blockIndex !== null) {
    emit('select-block', active.blockIndex);
  }
}

function handlePointerUp(event: PointerEvent): void {
  finishGesture(event, true);
}

function handlePointerCancel(event: PointerEvent): void {
  finishGesture(event, false);
}

function onImageLoad(): void {
  imageFailed.value = false;
  imageLoaded.value = true;
  void nextTick(() => {
    measureBase();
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
  draftRect.value = null;
  gesture = null;
  panning.value = false;
  zoom.value = MIN_ZOOM;
  panX.value = 0;
  panY.value = 0;
  emitZoom();
}

function boxStyle(rect: {
  x: number;
  y: number;
  width: number;
  height: number;
}): Record<string, string> {
  const inv = Math.round((1 / zoom.value) * 10_000) / 10_000;
  return {
    left: `${rect.x * 100}%`,
    top: `${rect.y * 100}%`,
    width: `${rect.width * 100}%`,
    height: `${rect.height * 100}%`,
    '--omr-inv': String(inv),
    '--omr-badge-gap': `${(BADGE_GAP / zoom.value).toFixed(3)}px`,
  };
}

function sampleStyle(sample: {
  x: number;
  y: number;
  w: number;
  h: number;
}): Record<string, string> {
  return {
    left: `${sample.x * 100}%`,
    top: `${sample.y * 100}%`,
    width: `${sample.w * 100}%`,
    height: `${sample.h * 100}%`,
  };
}

interface ScreenRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/**
 * 序号徽标放块外上方还是下方。
 *
 * 真实卡 8 块是紧凑 4×2 网格（上下排间隙仅约 3–4px 屏幕），下排块上方放任何文字都会
 * 压住上排块的第 5 题。因此：
 *  - 把 1x 适配后的整页坐标当屏幕坐标，估算 18px 徽标占位（块外左上/左下）；
 *  - 优先放块外上方（不越出图片顶、且不与任何其他块相交）；
 *  - 上方放不下（越界或会压到别的块）则翻转块外下方；下方也不满足时按顶部空间回退。
 * 徽标和隐藏标签均在块外/屏幕外，可见标注不进入任何块内部，2x 缩放时块间距变大、只会更宽松。
 */
function badgeBelow(block: CanvasBlock): boolean {
  const w = baseSize.value.width;
  const h = baseSize.value.height;
  if (w <= 0 || h <= 0) {
    return false;
  }
  const left = block.x * w;
  const topPx = block.y * h;
  const bottomPx = (block.y + block.height) * h;
  const others = props.blocks.filter((item) => item.index !== block.index);
  const collides = (rect: ScreenRect): boolean =>
    others.some((item) => {
      const oLeft = item.x * w;
      const oRight = (item.x + item.width) * w;
      const oTop = item.y * h;
      const oBottom = (item.y + item.height) * h;
      return (
        rect.left < oRight &&
        rect.right > oLeft &&
        rect.top < oBottom &&
        rect.bottom > oTop
      );
    });
  const above: ScreenRect = {
    left,
    right: left + BADGE_SIZE,
    top: topPx - BADGE_GAP - BADGE_SIZE,
    bottom: topPx - BADGE_GAP,
  };
  if (above.top >= 0 && !collides(above)) {
    return false;
  }
  const below: ScreenRect = {
    left,
    right: left + BADGE_SIZE,
    top: bottomPx + BADGE_GAP,
    bottom: bottomPx + BADGE_GAP + BADGE_SIZE,
  };
  if (below.bottom <= h && !collides(below)) {
    return true;
  }
  // 上下都无干净空间：顶部不足则翻到下方，否则保留上方（真实卡不会走到这里）。
  return topPx < BADGE_SIZE + BADGE_GAP;
}

watch(
  () => props.imageSrc,
  () => {
    imageFailed.value = false;
    imageLoaded.value = false;
    baseSize.value = { width: 0, height: 0 };
    resetView();
  },
);

watch(
  () => props.pageIndex,
  () => {
    resetView();
  },
);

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

onMounted(() => {
  emitZoom();
});

onBeforeUnmount(() => {
  viewportObserver?.disconnect();
  viewportObserver = null;
});

defineExpose({ zoomIn, zoomOut, resetView, focusBlock });
</script>

<template>
  <div class="omr-zone-canvas">
    <div class="omr-zone-canvas-bar">
      <div class="omr-zone-page-tabs" role="tablist" aria-label="答题卡页面">
        <button
          v-for="n in Math.max(1, pageCount)"
          :key="n"
          type="button"
          class="omr-zone-page-tab"
          :class="{ 'is-active': n - 1 === pageIndex }"
          :data-page-index="n - 1"
          role="tab"
          :aria-selected="n - 1 === pageIndex"
          @click="emit('page-change', n - 1)"
        >
          第 {{ n }} 页
        </button>
      </div>
      <div
        v-if="selectionInfo"
        class="omr-zone-selection-info"
        role="status"
      >
        {{ selectionInfo }}
      </div>
      <div class="omr-zone-canvas-hint" :class="{ 'is-add': addMode }">
        <template v-if="addMode">
          在答题卡上拖动框选新分区，松开后填写题数/栏数；再点「+ 新增分区」或按 Esc 取消
        </template>
        <template v-else>
          Ctrl + 滚轮缩放 · 放大后拖动平移 · 点分区/左栏选中 · H 隐藏/恢复标注
        </template>
      </div>
    </div>

    <div
      ref="viewportRef"
      class="omr-zone-canvas-body"
      @wheel.prevent="handleWheel"
    >
      <div v-if="!imageSrc" class="omr-zone-canvas-empty">
        当前答卷没有可用页面图片。
      </div>
      <div v-else-if="imageFailed" class="omr-zone-canvas-empty is-error">
        页面图片加载失败，请检查原图或重新导入答卷。
      </div>
      <div
        v-else
        ref="wrapRef"
        class="omr-zone-stage-wrap"
        :class="{
          'is-zoomed': zoom > 1,
          'is-panning': panning,
          'is-add-mode': addMode,
          'is-ready': imageLoaded && baseSize.width > 0,
        }"
        :data-image-loaded="imageLoaded && baseSize.width > 0 ? 'true' : 'false'"
        :style="wrapStyle"
        @pointerdown="handlePointerDown"
        @pointermove="handlePointerMove"
        @pointerup="handlePointerUp"
        @pointercancel="handlePointerCancel"
        @lostpointercapture="handlePointerCancel"
      >
        <div
          ref="stageRef"
          class="omr-zone-stage"
          :data-zoom="zoomAttr"
          :data-pan-x="Math.round(panX)"
          :data-pan-y="Math.round(panY)"
          :style="stageStyle"
        >
          <img
            ref="imageRef"
            class="omr-zone-image"
            :src="imageSrc"
            alt="答题卡原卡"
            draggable="false"
            @load="onImageLoad"
            @error="onImageError"
          />

          <div
            v-if="imageLoaded && baseSize.width > 0"
            class="omr-zone-overlay"
            aria-hidden="true"
          >
            <!-- 分区：细边框 + 块外序号徽标；完整标签只作屏幕外文本/title，不压题面 -->
            <template v-if="showRegions">
              <div
                v-for="block in blocks"
                :key="`block-${block.index}`"
                class="omr-zone-block"
                :class="{
                  'is-selected': block.selected,
                  'is-hand': block.mode === 'hand',
                  'is-below': badgeBelow(block),
                }"
                :data-block-index="block.index"
                :data-mode="block.mode"
                :data-badge-pos="badgeBelow(block) ? 'below' : 'above'"
                :title="block.label"
                :style="boxStyle(block)"
              >
                <span class="omr-zone-block-badge omr-zone-block-index">
                  {{ block.index + 1 }}
                </span>
                <span class="omr-zone-block-label">{{ block.label }}</span>
              </div>
            </template>

            <!-- 采样框：分区隐藏时一并隐藏；采样框开关可单独关闭 -->
            <template v-if="showRegions && showSamples">
              <template v-for="block in blocks" :key="`samples-${block.index}`">
                <template v-if="block.mode === 'bubble'">
                  <div
                    v-for="sample in block.samples"
                    :key="`sample-${block.index}-${sample.qid}-${sample.option}`"
                    class="omr-zone-sample"
                    :class="[
                      { 'is-selected': block.selected },
                      `is-${sample.kind}`,
                    ]"
                    :data-block-index="block.index"
                    :data-qid="sample.qid"
                    :data-option="sample.option"
                    :data-sample-kind="sample.kind"
                    :style="sampleStyle(sample)"
                  />
                </template>
              </template>
            </template>

            <div
              v-if="draftRect"
              class="omr-zone-add-rect"
              :style="boxStyle(draftRect)"
            >
              <span class="omr-zone-add-rect-label">新分区</span>
            </div>
          </div>
        </div>
      </div>

      <div
        v-if="imageSrc && !imageFailed && !(imageLoaded && baseSize.width > 0)"
        class="omr-zone-canvas-loading"
      >
        正在加载答题卡…
      </div>
    </div>
  </div>
</template>

<style scoped>
.omr-zone-canvas {
  display: flex;
  flex-direction: column;
  gap: 6px;
  height: 100%;
  min-width: 0;
  min-height: 0;
}

.omr-zone-canvas-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  min-height: 26px;
}

.omr-zone-page-tabs {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
}

.omr-zone-page-tab {
  padding: 3px 9px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.82);
  color: var(--muted);
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.4;
  cursor: pointer;
}

.omr-zone-page-tab:hover {
  border-color: rgba(var(--accent-bright-rgb), 0.45);
  color: var(--accent-ink);
}

.omr-zone-page-tab:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.omr-zone-page-tab.is-active {
  border-color: var(--accent-bright);
  background: var(--accent-bright);
  color: #ffffff;
}

/* 当前分区完整信息：放在画布上方工具条，不压在题面上 */
.omr-zone-selection-info {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
  padding: 2px 8px;
  border: 1px solid rgba(var(--accent-bright-rgb), 0.24);
  border-radius: 999px;
  background: rgba(var(--accent-bright-rgb), 0.08);
  color: var(--accent-ink);
  font-size: 11.5px;
  font-weight: 700;
  line-height: 1.5;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.omr-zone-canvas-hint {
  flex: 1 1 150px;
  min-width: 0;
  color: var(--muted);
  font-size: 11px;
  line-height: 1.5;
  text-align: right;
}

.omr-zone-canvas-hint.is-add {
  color: var(--accent-ink);
  font-weight: 600;
}

.omr-zone-canvas-body {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  /* 原卡视口高度：clamp(420px, 100vh - 340px, 680px)；图片在视口内 contain 适配 */
  flex: 1 1 0;
  height: 100%;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 14px;
  background:
    radial-gradient(
      circle at 20% 12%,
      rgba(var(--accent-bright-rgb), 0.1),
      transparent 42%
    ),
    linear-gradient(160deg, #eef7f6, #f8fafc 58%, #eef2f6);
  overscroll-behavior: contain;
}

.omr-zone-stage-wrap {
  position: relative;
  flex: 0 0 auto;
  border-radius: 8px;
  box-shadow: 0 10px 26px rgba(15, 23, 42, 0.14);
  user-select: none;
  touch-action: none;
  /* 图片加载并完成 1x 适配前不可见：避免按归一化坐标拖拽时读到尚未适配的框。 */
  visibility: hidden;
}

.omr-zone-stage-wrap.is-ready {
  visibility: visible;
}

.omr-zone-stage-wrap.is-zoomed {
  cursor: grab;
}

.omr-zone-stage-wrap.is-panning {
  cursor: grabbing;
}

.omr-zone-stage-wrap.is-add-mode {
  cursor: crosshair;
}

.omr-zone-stage {
  position: absolute;
  inset: 0;
  transform-origin: center center;
  will-change: transform;
}

.omr-zone-image {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  border-radius: 8px;
  background: #ffffff;
  user-select: none;
  -webkit-user-drag: none;
}

.omr-zone-overlay {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

/* 分区框：未选中细/半透明；选中加粗高亮；不在块内放任何长文字 */
.omr-zone-block {
  position: absolute;
  z-index: 3;
  box-sizing: border-box;
  border: 1px solid rgba(194, 65, 12, 0.56);
  border-radius: 4px;
  background: rgba(194, 65, 12, 0.015);
  pointer-events: auto;
  cursor: pointer;
}

.omr-zone-stage-wrap.is-zoomed .omr-zone-block {
  cursor: grab;
}

.omr-zone-stage-wrap.is-add-mode .omr-zone-block {
  cursor: crosshair;
}

.omr-zone-block.is-hand {
  border-color: rgba(79, 70, 229, 0.52);
  background: rgba(79, 70, 229, 0.015);
}

.omr-zone-block:hover {
  z-index: 6;
  border-color: #c2410c;
  background: rgba(194, 65, 12, 0.05);
}

.omr-zone-block.is-hand:hover {
  border-color: #4f46e5;
  background: rgba(79, 70, 229, 0.055);
}

.omr-zone-block.is-selected {
  z-index: 5;
  border-width: 2px;
  border-color: #c2410c;
  background: rgba(194, 65, 12, 0.075);
  box-shadow:
    0 0 0 1px rgba(255, 255, 255, 0.8),
    0 0 0 3px rgba(194, 65, 12, 0.24);
}

.omr-zone-block.is-hand.is-selected {
  border-color: #4f46e5;
  background: rgba(79, 70, 229, 0.08);
  box-shadow:
    0 0 0 1px rgba(255, 255, 255, 0.8),
    0 0 0 3px rgba(79, 70, 229, 0.22);
}

/* 完整标签：仅屏幕外文本（供读屏/E2E 读取），不在题面上渲染可见文字 */
.omr-zone-block-label {
  position: absolute;
  left: -9999px;
  top: -9999px;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: 0;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
}

/* 序号徽标：块外角上、反缩放恒定 18px 小胶囊；不进入块内部/采样框区域 */
.omr-zone-block-badge {
  position: absolute;
  left: 0;
  bottom: calc(100% + var(--omr-badge-gap, 3px));
  z-index: 8;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  min-width: 18px;
  height: 18px;
  padding: 0 4px;
  border-radius: 999px;
  background: rgba(194, 65, 12, 0.94);
  color: #ffffff;
  font-size: 10.5px;
  font-weight: 800;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.22);
  transform: scale(var(--omr-inv, 1));
  transform-origin: left bottom;
  pointer-events: none;
}

.omr-zone-block.is-hand .omr-zone-block-badge {
  background: rgba(79, 70, 229, 0.94);
}

.omr-zone-block.is-below .omr-zone-block-badge {
  bottom: auto;
  top: calc(100% + var(--omr-badge-gap, 3px));
  transform-origin: left top;
}

.omr-zone-block.is-selected .omr-zone-block-badge {
  background: #9a3412;
  box-shadow:
    0 0 0 2px rgba(255, 255, 255, 0.9),
    0 0 0 4px rgba(194, 65, 12, 0.3);
}

.omr-zone-block.is-hand.is-selected .omr-zone-block-badge {
  background: #3730a3;
  box-shadow:
    0 0 0 2px rgba(255, 255, 255, 0.9),
    0 0 0 4px rgba(79, 70, 229, 0.28);
}

.omr-zone-sample {
  position: absolute;
  z-index: 1;
  box-sizing: border-box;
  border: 1px solid rgba(15, 139, 141, 0.5);
  border-radius: 2px;
  background: rgba(15, 139, 141, 0.04);
  opacity: 0.5;
  pointer-events: none;
}

.omr-zone-sample.is-manual {
  border-color: rgba(15, 139, 141, 0.62);
  background: rgba(15, 139, 141, 0.05);
}

.omr-zone-sample.is-located {
  border-color: rgba(37, 99, 235, 0.68);
  background: rgba(37, 99, 235, 0.08);
  border-style: dashed;
}

.omr-zone-sample.is-selected {
  z-index: 2;
  opacity: 1;
  border-width: 1.4px;
  border-color: rgba(15, 139, 141, 0.96);
  background: rgba(15, 139, 141, 0.12);
}

.omr-zone-sample.is-located.is-selected {
  border-color: rgba(37, 99, 235, 0.96);
  background: rgba(37, 99, 235, 0.14);
}

.omr-zone-add-rect {
  position: absolute;
  z-index: 7;
  box-sizing: border-box;
  border: 2px dashed var(--accent-bright);
  border-radius: 4px;
  background: rgba(var(--accent-bright-rgb), 0.14);
  pointer-events: none;
}

.omr-zone-add-rect-label {
  position: absolute;
  top: 0;
  left: 0;
  padding: 1px 5px;
  border-radius: 0 0 5px 0;
  background: var(--accent-bright);
  color: #ffffff;
  font-size: 10px;
  font-weight: 700;
  line-height: 1.5;
}

.omr-zone-canvas-empty,
.omr-zone-canvas-loading {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  color: var(--muted);
  font-size: 12.5px;
  line-height: 1.6;
  text-align: center;
  pointer-events: none;
}

.omr-zone-canvas-empty.is-error {
  color: #b91c1c;
}

.omr-zone-canvas-loading {
  background: rgba(255, 255, 255, 0.72);
}

@media (max-width: 980px) {
  .omr-zone-canvas-hint {
    text-align: left;
    flex-basis: 100%;
  }
}
</style>
