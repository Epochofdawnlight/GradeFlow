<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { WenyanOmrLayout, WenyanRegion } from '@preload/contracts';
import {
  computeOmrManualCells,
  countLocatedBoxes,
  resolveOmrOptionCount,
} from '@/utils/omrGrid';

const props = withDefaults(
  defineProps<{
    imageSrc: string;
    regions: WenyanRegion[];
    activeTool: 'question' | 'identity' | 'qid' | 'omr';
    activeQid: string;
    questionLabels: Record<string, string>;
    omrBlocks?: Array<{
      x: number;
      y: number;
      width: number;
      height: number;
      label?: string;
      locatedBoxes?: Array<Array<{ x: number; y: number; w: number; h: number } | null>> | null;
      /** 手动网格所需字段（可选；缺省时回退默认布局/4 选项）。 */
      questionCount?: number;
      columns?: number;
      optionCount?: number;
      columnCounts?: number[];
      labelRatio?: number;
      topSkip?: number;
      bottomSkip?: number;
      gapRatio?: number;
      mode?: 'bubble' | 'hand';
      layout?: WenyanOmrLayout;
      /** 是否为当前选中的块（选中块手动网格加深）。 */
      active?: boolean;
      /** 全局块序号（仅用于标记，不参与绘制）。 */
      blockIndex?: number;
    }>;
    /** 是否叠加手动网格（默认开；关闭后仍绘制定位框与块范围）。 */
    showOmrGrid?: boolean;
    /** 当前页已框选、等待批量识别的题号区域（尚未保存、不调用模型）。 */
    qidBoxes?: Array<{
      id: string;
      x: number;
      y: number;
      width: number;
      height: number;
    }>;
    disabled?: boolean;
  }>(),
  { showOmrGrid: true },
);

const emit = defineEmits<{
  (
    event: 'draw',
    payload: {
      kind: 'question' | 'identity' | 'qid' | 'omr';
      qid: string;
      x: number;
      y: number;
      width: number;
      height: number;
    },
  ): void;
}>();

const stageRef = ref<HTMLDivElement | null>(null);
const imageRef = ref<HTMLImageElement | null>(null);
const canvasRef = ref<HTMLCanvasElement | null>(null);
const imageReady = ref(false);
const imageFailed = ref(false);
const imageLoaded = ref(false);
let resizeObserver: ResizeObserver | null = null;

interface NormalizedRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const drawing = ref(false);
const draft = ref<NormalizedRect | null>(null);
let dragStart: { x: number; y: number } | null = null;
let activePointerId: number | null = null;

const toolHint = computed(() => {
  if (props.disabled) {
    return '当前不可框选';
  }
  if (props.activeTool === 'identity') {
    return '拖动框选身份区（姓名 / 学号 / 班级），画完自动读取并与名册匹配。';
  }
  if (props.activeTool === 'qid') {
    return '连续框选题号区域，点“识别题号”批量识别；确认后再写入题目。';
  }
  if (props.activeTool === 'omr') {
    return '客观题分区与识别在「选择题批阅」中维护。';
  }
  if (!props.activeQid) {
    return '请先在工具栏选择要框选的题号，再在页面上拖动框选。';
  }
  const title = props.questionLabels[props.activeQid] || `第 ${props.activeQid} 题`;
  return `正在框选「${title}」；同一题可框选多个区域。`;
});

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function rectFromPoints(start: { x: number; y: number }, end: { x: number; y: number }): NormalizedRect {
  const x1 = clamp01(Math.min(start.x, end.x));
  const x2 = clamp01(Math.max(start.x, end.x));
  const y1 = clamp01(Math.min(start.y, end.y));
  const y2 = clamp01(Math.max(start.y, end.y));
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function positionFromEvent(event: PointerEvent): { x: number; y: number } | null {
  const canvas = canvasRef.value;
  if (!canvas) {
    return null;
  }
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return null;
  }
  return {
    x: clamp01((event.clientX - rect.left) / rect.width),
    y: clamp01((event.clientY - rect.top) / rect.height),
  };
}

function drawLabel(
  context: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  color: string,
): void {
  const paddingX = 5;
  const height = 18;
  context.font = '600 12px "Microsoft YaHei", "PingFang SC", sans-serif';
  const width = Math.max(22, context.measureText(text).width + paddingX * 2);
  const labelX = Math.min(Math.max(0, x), Math.max(0, context.canvas.clientWidth - width));
  const labelY = y < height + 2 ? y + 2 : y - height - 2;
  context.fillStyle = color;
  context.fillRect(labelX, labelY, width, height);
  context.fillStyle = '#ffffff';
  context.textBaseline = 'middle';
  context.fillText(text, labelX + paddingX, labelY + height / 2 + 0.5);
}

function drawRect(
  context: CanvasRenderingContext2D,
  rect: NormalizedRect,
  color: string,
  label: string,
  dashed = false,
  lineWidth = 2,
  alpha = 1,
): void {
  const width = context.canvas.clientWidth;
  const height = context.canvas.clientHeight;
  const x = rect.x * width;
  const y = rect.y * height;
  const w = rect.width * width;
  const h = rect.height * height;

  context.save();
  context.globalAlpha = alpha;
  context.lineWidth = lineWidth;
  context.strokeStyle = color;
  context.fillStyle = `${color}1f`;
  if (dashed) {
    context.setLineDash([6, 4]);
  }
  context.fillRect(x, y, w, h);
  context.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
  context.restore();
  if (label) {
    drawLabel(context, label, x + 4, y + 4, color);
  }
}

/** 手动网格选项格：只描细线不填充，避免盖住题目文字。 */
function drawCellOutline(
  context: CanvasRenderingContext2D,
  rect: NormalizedRect,
  color: string,
  alpha: number,
  lineWidth: number,
): void {
  const width = context.canvas.clientWidth;
  const height = context.canvas.clientHeight;
  const x = rect.x * width;
  const y = rect.y * height;
  const w = rect.width * width;
  const h = rect.height * height;
  if (w <= 0 || h <= 0) {
    return;
  }
  context.save();
  context.globalAlpha = alpha;
  context.lineWidth = lineWidth;
  context.strokeStyle = color;
  context.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
  context.restore();
}

function redraw(): void {
  const canvas = canvasRef.value;
  if (!canvas) {
    return;
  }
  const cssWidth = canvas.clientWidth;
  const cssHeight = canvas.clientHeight;
  if (cssWidth <= 0 || cssHeight <= 0) {
    return;
  }
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const pixelWidth = Math.round(cssWidth * dpr);
  const pixelHeight = Math.round(cssHeight * dpr);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const context = canvas.getContext('2d');
  if (!context) {
    return;
  }
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.clearRect(0, 0, cssWidth, cssHeight);
  if (!imageLoaded.value) {
    return;
  }

  for (const region of props.regions) {
    const isIdentity = region.kind === 'identity';
    const color = isIdentity ? '#0f766e' : '#4f46e5';
    const label = isIdentity
      ? '身份区'
      : props.questionLabels[region.qid] || `第 ${region.qid} 题`;
    drawRect(context, region, color, label);
  }
  // 手动网格颜色跟随全局主题色；canvas 不支持 CSS 变量，绘制前读取实际颜色。
  let manualGridColor = '#0f8b8d';
  try {
    manualGridColor =
      getComputedStyle(document.documentElement)
        .getPropertyValue('--accent-bright')
        .trim() || manualGridColor;
  } catch {
    // Fallback color is fine outside a document (tests).
  }
  for (const block of props.omrBlocks ?? []) {
    const isActive = Boolean(block.active);
    const blockMode = block.mode ?? 'bubble';
    // 块范围：橙色实线；选中块加深。
    drawRect(
      context,
      block,
      '#c2410c',
      block.label || '客观题区',
      false,
      isActive ? 2.8 : 1.8,
    );

    const optionCount = resolveOmrOptionCount(block, undefined);
    const locatedCount = countLocatedBoxes(block, optionCount);

    // 定位框：蓝色虚线；选中块更清晰。
    if (Array.isArray(block.locatedBoxes)) {
      for (const row of block.locatedBoxes) {
        for (const box of row ?? []) {
          if (!box) {
            continue;
          }
          drawRect(
            context,
            {
              x: block.x + box.x * block.width,
              y: block.y + box.y * block.height,
              width: box.w * block.width,
              height: box.h * block.height,
            },
            '#2563eb',
            '',
            true,
            isActive ? 1.5 : 1.05,
            isActive ? 0.95 : 0.55,
          );
        }
      }
    }

    // 手动网格（青色细线）：选中块必画；未完整定位的块也画（采样会回退手动网格）；
    // 非选中且定位完整的块只显示定位框，避免两套框互相干扰。
    if (props.showOmrGrid !== false && blockMode === 'bubble') {
      const shouldDrawManual =
        isActive || locatedCount.total === 0 || !locatedCount.complete;
      if (shouldDrawManual) {
        const grid = computeOmrManualCells(
          block,
          block.layout ?? {
            columns: block.columns ?? 1,
            rowsPerColumn: 1,
            labelRatio: 0.17,
            topSkip: 0,
            bottomSkip: 0,
            gapRatio: 0.03,
          },
          optionCount,
        );
        for (const cell of grid.cells) {
          drawCellOutline(
            context,
            { x: cell.x, y: cell.y, width: cell.w, height: cell.h },
            manualGridColor,
            isActive ? 0.9 : 0.42,
            isActive ? 1.1 : 0.75,
          );
        }
      }
    }
  }
  (props.qidBoxes ?? []).forEach((box, index) => {
    drawRect(
      context,
      box,
      '#b45309',
      `题号区 ${index + 1}`,
      true,
      1.8,
    );
  });
  if (draft.value) {
    const draftColor =
      props.activeTool === 'identity'
        ? '#0f766e'
        : props.activeTool === 'qid'
          ? '#b45309'
          : props.activeTool === 'omr'
            ? '#c2410c'
            : '#4f46e5';
    const draftLabel =
      props.activeTool === 'identity'
        ? '身份区'
        : props.activeTool === 'qid'
          ? `题号区 ${(props.qidBoxes?.length ?? 0) + 1}`
          : props.activeTool === 'omr'
            ? '客观题区'
            : `第 ${props.activeQid} 题`;
    drawRect(context, draft.value, draftColor, draftLabel, true);
  }
}

function onImageLoad(): void {
  imageFailed.value = false;
  imageReady.value = true;
  imageLoaded.value = true;
  void nextTick(redraw);
}

function onImageError(): void {
  imageFailed.value = true;
  imageReady.value = false;
  imageLoaded.value = false;
  redraw();
}

function onPointerDown(event: PointerEvent): void {
  if (props.disabled || !imageLoaded.value) {
    return;
  }
  if (props.activeTool === 'question' && !props.activeQid) {
    return;
  }
  if (event.button !== 0) {
    return;
  }
  const point = positionFromEvent(event);
  if (!point) {
    return;
  }
  event.preventDefault();
  drawing.value = true;
  dragStart = point;
  draft.value = { x: point.x, y: point.y, width: 0, height: 0 };
  activePointerId = event.pointerId;
  canvasRef.value?.setPointerCapture?.(event.pointerId);
  redraw();
}

function onPointerMove(event: PointerEvent): void {
  if (!drawing.value || !dragStart || event.pointerId !== activePointerId) {
    return;
  }
  const point = positionFromEvent(event);
  if (!point) {
    return;
  }
  draft.value = rectFromPoints(dragStart, point);
  redraw();
}

function finishDrawing(event: PointerEvent, commit: boolean): void {
  if (!drawing.value || event.pointerId !== activePointerId) {
    return;
  }
  const point = commit ? positionFromEvent(event) : null;
  if (commit && dragStart && point) {
    const rect = rectFromPoints(dragStart, point);
    if (rect.width >= 0.004 && rect.height >= 0.004) {
      emit('draw', {
        kind: props.activeTool,
        qid: props.activeTool === 'question' ? props.activeQid : '',
        x: round6(rect.x),
        y: round6(rect.y),
        width: round6(rect.width),
        height: round6(rect.height),
      });
    }
  }
  drawing.value = false;
  dragStart = null;
  draft.value = null;
  activePointerId = null;
  if (canvasRef.value?.hasPointerCapture?.(event.pointerId)) {
    canvasRef.value.releasePointerCapture(event.pointerId);
  }
  redraw();
}

function onPointerUp(event: PointerEvent): void {
  finishDrawing(event, true);
}

function onPointerCancel(event: PointerEvent): void {
  finishDrawing(event, false);
}

watch(
  () => props.imageSrc,
  () => {
    imageReady.value = false;
    imageFailed.value = false;
    imageLoaded.value = false;
    draft.value = null;
    drawing.value = false;
    void nextTick(redraw);
  },
);

watch(
  () => props.regions,
  () => {
    void nextTick(redraw);
  },
  { deep: true },
);

watch(
  () => [props.activeTool, props.activeQid] as const,
  () => {
    draft.value = null;
    drawing.value = false;
    void nextTick(redraw);
  },
);

watch(
  () => props.omrBlocks,
  () => {
    void nextTick(redraw);
  },
  { deep: true },
);

watch(
  () => props.showOmrGrid,
  () => {
    void nextTick(redraw);
  },
);

watch(
  () => props.qidBoxes,
  () => {
    void nextTick(redraw);
  },
  { deep: true },
);

onMounted(() => {
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      void nextTick(redraw);
    });
    if (stageRef.value) {
      resizeObserver.observe(stageRef.value);
    }
  }
  void nextTick(redraw);
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
});
</script>

<template>
  <div class="region-canvas-shell">
    <div ref="stageRef" class="region-canvas-stage">
      <img
        v-if="imageSrc"
        ref="imageRef"
        class="region-canvas-image"
        :src="imageSrc"
        alt="答卷页面"
        draggable="false"
        @load="onImageLoad"
        @error="onImageError"
      />
      <div v-else class="region-canvas-empty">当前答卷还没有可用页面图片。</div>
      <canvas
        v-show="imageSrc && !imageFailed"
        ref="canvasRef"
        class="region-canvas-overlay"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerCancel"
      />
      <div v-if="imageFailed" class="region-canvas-error">
        页面图片加载失败，请检查原图或重新导入。
      </div>
      <div v-if="imageSrc && !imageLoaded && !imageFailed" class="region-canvas-loading">
        正在加载页面…
      </div>
    </div>
    <div class="region-canvas-hint">
      <span
        class="hint-dot"
        :class="{
          'hint-dot-identity': activeTool === 'identity',
          'hint-dot-qid': activeTool === 'qid',
          'hint-dot-omr': activeTool === 'omr',
        }"
      />
      {{ toolHint }}
    </div>
  </div>
</template>

<style scoped>
.region-canvas-shell {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-width: 0;
}

.region-canvas-stage {
  position: relative;
  display: inline-block;
  max-width: 100%;
  line-height: 0;
  border-radius: 16px;
  overflow: hidden;
  background: #eef2f6;
  box-shadow: 0 12px 30px rgba(15, 23, 42, 0.1);
}

.region-canvas-image {
  display: block;
  max-width: 100%;
  max-height: 68vh;
  width: auto;
  height: auto;
  user-select: none;
  -webkit-user-drag: none;
}

.region-canvas-overlay {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  cursor: crosshair;
  touch-action: none;
}

.region-canvas-empty,
.region-canvas-error,
.region-canvas-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 360px;
  min-height: 240px;
  padding: 24px;
  color: #64748b;
  font-size: 13px;
  line-height: 1.6;
  text-align: center;
}

.region-canvas-error {
  position: absolute;
  inset: 0;
  background: rgba(255, 255, 255, 0.88);
  color: #b91c1c;
}

.region-canvas-loading {
  position: absolute;
  inset: 0;
  background: rgba(255, 255, 255, 0.68);
}

.region-canvas-hint {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  max-width: 720px;
  color: #64748b;
  font-size: 12px;
  line-height: 1.6;
}

.hint-dot {
  flex: 0 0 auto;
  width: 8px;
  height: 8px;
  margin-top: 5px;
  border-radius: 999px;
  background: #4f46e5;
}

.hint-dot-identity {
  background: #0f766e;
}

.hint-dot-qid {
  background: #b45309;
}

.hint-dot-omr {
  background: #c2410c;
}
</style>
