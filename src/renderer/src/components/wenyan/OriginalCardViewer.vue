<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import type {
  PaperPage,
  PaperRecord,
  WenyanOmrBlock,
  WenyanRegion,
} from '@preload/contracts';
import { toImageSrc } from '@/utils/file';

type ViewerScore = {
  questionId: string;
  questionTitle?: string;
  score: number;
  maxScore: number;
  status?: string;
  needsAttention?: boolean;
  edited?: boolean;
};

type OverlayTone = 'correct' | 'wrong' | 'attention' | 'neutral';

interface QuestionOverlay {
  key: string;
  qid: string;
  region: WenyanRegion;
  label: string;
  scoreText: string;
  tone: OverlayTone;
  edited: boolean;
  selected: boolean;
  /** 靠右边缘且题框较窄时，标签改为贴框右侧向左展开，避免分数徽标被视口裁掉。 */
  tagRight: boolean;
  ariaLabel: string;
  style: Record<string, string>;
}

interface OmrOverlay {
  key: string;
  start: number;
  end: number;
  /** 可见标签：大块用 `机读 a–b 题`；真实卷的小块（约 8 块/页）用紧凑题号，避免标签互相遮挡。 */
  label: string;
  /** 完整标签，放 title/data 属性便于排查。 */
  fullLabel: string;
  compact: boolean;
  hand: boolean;
  style: Record<string, string>;
}

const props = withDefaults(
  defineProps<{
    /** 当前答卷；原图优先取 originalPages[].originalPath。 */
    paper?: PaperRecord | null;
    /** 全项目或当前答卷的题目区域；内部按 paperId + kind==='question' 过滤。 */
    regions?: WenyanRegion[];
    /** 机读块；按页叠加，题号按块顺序累计 questionCount。 */
    omrBlocks?: WenyanOmrBlock[];
    /** 与题目区域匹配的当前得分（供分数徽标与状态色）。 */
    scores?: ViewerScore[];
    /** 当前选中的题目 qid；变化时自动切到该题所在页。 */
    selectedQid?: string;
  }>(),
  {
    paper: null,
    regions: () => [],
    omrBlocks: () => [],
    scores: () => [],
    selectedQid: '',
  },
);

const emit = defineEmits<{
  (event: 'select-qid', qid: string): void;
}>();

const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;

const pageIndex = ref(0);
const viewportRef = ref<HTMLDivElement | null>(null);
const imageRef = ref<HTMLImageElement | null>(null);
const imageLoaded = ref(false);
const imageFailed = ref(false);

/** 1x 时图片在视口内的 contain 尺寸（px）；图片与 overlay 共用该基准。 */
const baseSize = ref({ width: 0, height: 0 });
const zoom = ref(MIN_ZOOM);
const panX = ref(0);
const panY = ref(0);
const panning = ref(false);
let panStart: {
  x: number;
  y: number;
  panX: number;
  panY: number;
  pointerId: number;
  /** 起点在题目框上：先不 capture、不 preventDefault，移动超过阈值才转为平移，保证点击可选。 */
  deferred: boolean;
  captured: boolean;
  moved: boolean;
} | null = null;
/** 从题目框上起拖后抑制紧随其后的 click，避免平移结束误选题目。 */
let suppressRegionClick = false;
let viewportObserver: ResizeObserver | null = null;

const paperId = computed(() => String(props.paper?.id ?? ''));
const pages = computed<PaperPage[]>(() => props.paper?.originalPages ?? []);

function pageNoOf(page: PaperPage | null | undefined): number {
  if (!page) {
    return 0;
  }
  const no = Number(page.pageIndex);
  return Number.isFinite(no) ? Math.max(0, Math.round(no)) : 0;
}

const currentPageNo = computed(() => {
  const list = pages.value;
  if (!list.length) {
    return 0;
  }
  const wanted = Number(pageIndex.value) || 0;
  if (list.some((page) => pageNoOf(page) === wanted)) {
    return wanted;
  }
  return pageNoOf(list[0]);
});

const currentPage = computed<PaperPage | null>(() => {
  const list = pages.value;
  if (!list.length) {
    return null;
  }
  return list.find((page) => pageNoOf(page) === currentPageNo.value) ?? null;
});

const imageSrc = computed(() => {
  const page = currentPage.value;
  if (!page) {
    return '';
  }
  const source = String(page.originalPath || page.scannedPath || '').trim();
  if (!source) {
    return '';
  }
  const cacheKey = page.originalPath
    ? page.originalVersion
    : page.scannedVersion;
  return toImageSrc(source, cacheKey);
});

// ---- 题目区域 / 机读块叠加 ----

function qidKey(value: unknown): string {
  return String(value ?? '')
    .trim()
    .replace(/\s+/g, '')
    .replace(/[０-９]/g, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
    )
    .replace(/^第/, '')
    .replace(/题$/, '');
}

function qidMatches(left: unknown, right: unknown): boolean {
  const a = String(left ?? '').trim();
  const b = String(right ?? '').trim();
  if (!a || !b) {
    return false;
  }
  if (a === b) {
    return true;
  }
  return qidKey(a) === qidKey(b);
}

const selectedKey = computed(() => String(props.selectedQid ?? '').trim());

const questionRegions = computed<WenyanRegion[]>(() =>
  (props.regions ?? []).filter(
    (region) =>
      Boolean(region) &&
      region.kind === 'question' &&
      String(region.paperId ?? '') === paperId.value &&
      String(region.qid ?? '').trim() !== '',
  ),
);

const scoresByKey = computed(() => {
  const exact = new Map<string, ViewerScore>();
  const loose = new Map<string, ViewerScore>();
  for (const item of props.scores ?? []) {
    if (!item) {
      continue;
    }
    const id = String(item.questionId ?? '').trim();
    if (!id) {
      continue;
    }
    exact.set(id, item);
    const key = qidKey(id);
    if (key && !loose.has(key)) {
      loose.set(key, item);
    }
  }
  return { exact, loose };
});

function scoreOfQid(qid: string): ViewerScore | null {
  const raw = String(qid ?? '').trim();
  if (!raw) {
    return null;
  }
  return (
    scoresByKey.value.exact.get(raw) ??
    scoresByKey.value.loose.get(qidKey(raw)) ??
    null
  );
}

function formatScore(value: unknown): string {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return '0';
  }
  return String(Math.round(num * 100) / 100);
}

function toneOf(score: ViewerScore | null): OverlayTone {
  if (!score) {
    return 'neutral';
  }
  if (score.needsAttention) {
    return 'attention';
  }
  const status = String(score.status ?? '')
    .trim()
    .toLowerCase();
  if (status === 'wrong') {
    return 'wrong';
  }
  if (status === 'correct' || status === 'manual') {
    return 'correct';
  }
  const got = Number(score.score);
  const max = Number(score.maxScore);
  if (Number.isFinite(got) && Number.isFinite(max) && max > 0 && got >= max - 1e-9) {
    return 'correct';
  }
  return 'wrong';
}

function questionLabel(qid: string): string {
  const raw = String(qid ?? '').trim();
  if (!raw) {
    return '题目';
  }
  if (raw.startsWith('第') && raw.includes('题')) {
    return raw;
  }
  return `第 ${raw} 题`;
}

function clamp01(value: unknown, fallback = 0): number {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return fallback;
  }
  return Math.min(1, Math.max(0, num));
}

/** 归一化坐标 → 百分比定位；夹紧到页面内，避免越界造成横向溢出。 */
function rectStyle(rect: {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}): Record<string, string> {
  const x = clamp01(rect.x);
  const y = clamp01(rect.y);
  const width = Math.min(1 - x, clamp01(rect.width));
  const height = Math.min(1 - y, clamp01(rect.height));
  return {
    left: `${x * 100}%`,
    top: `${y * 100}%`,
    width: `${width * 100}%`,
    height: `${height * 100}%`,
  };
}

const pageQuestionOverlays = computed<QuestionOverlay[]>(() => {
  const pageNo = currentPageNo.value;
  return questionRegions.value
    .filter(
      (region) =>
        Math.max(0, Math.round(Number(region.pageIndex) || 0)) === pageNo,
    )
    .slice()
    .sort((left, right) => {
      const order =
        (Number(left.sortOrder) || 0) - (Number(right.sortOrder) || 0);
      if (order !== 0) {
        return order;
      }
      return (
        (Number(left.y) || 0) - (Number(right.y) || 0) ||
        (Number(left.x) || 0) - (Number(right.x) || 0)
      );
    })
    .map((region) => {
      const qid = String(region.qid ?? '').trim();
      const score = scoreOfQid(qid);
      const label = questionLabel(qid);
      const scoreText = score
        ? `${formatScore(score.score)}/${formatScore(score.maxScore)}`
        : '—';
      const tone = toneOf(score);
      const edited = Boolean(score?.edited);
      const selected = qidMatches(qid, selectedKey.value);
      const ariaBits = [
        label,
        score ? `得分 ${scoreText}` : '暂无评分',
      ];
      if (tone === 'attention') {
        ariaBits.push('需复核');
      }
      if (edited) {
        ariaBits.push('已人工校正');
      }
      const boxX = clamp01(region.x);
      const boxY = clamp01(region.y);
      const boxW = Math.min(1 - boxX, clamp01(region.width));
      // 真实卷右缘题框（如 38（1））在窄屏（1052 下题框约 98px）时，12px 的“第 38（1） 题 + 6/10”
      // 会超出题框并被视口裁掉；此时标签贴框右侧向左展开。宽屏（题框 ≥150px）仍贴左上。
      const stageW = baseSize.value.width;
      const tagRight =
        boxX + boxW > 0.84 && stageW > 0 && stageW * boxW < 150;
      return {
        key: String(
          region.id || `${region.paperId}:${region.pageIndex}:${region.qid}`,
        ),
        qid,
        region,
        label,
        scoreText,
        tone,
        edited,
        selected,
        tagRight,
        ariaLabel: ariaBits.join('，'),
        style: rectStyle(region),
      };
    });
});

/** 机读块题号按块顺序累计（与后端 buildOmrBlockRanges 一致），仅渲染当前页。 */
const pageOmrOverlays = computed<OmrOverlay[]>(() => {
  const pageNo = currentPageNo.value;
  const out: OmrOverlay[] = [];
  let used = 0;
  (props.omrBlocks ?? []).forEach((block, index) => {
    if (!block) {
      return;
    }
    const count = Math.max(
      1,
      Math.min(100, Math.round(Number(block.questionCount) || 1)),
    );
    const start = used + 1;
    const end = used + count;
    used += count;
    const blockPage = Math.max(0, Math.round(Number(block.pageIndex) || 0));
    if (blockPage !== pageNo) {
      return;
    }
    const fullLabel =
      start === end ? `机读 ${start} 题` : `机读 ${start}–${end} 题`;
    // 真实 8 块卷每块只占页面约 6% 宽；12px 的完整标签会互相遮挡题面，小块改用 `1–5` 紧凑题号。
    const boxX = clamp01(block.x);
    const boxY = clamp01(block.y);
    const boxW = Math.min(1 - boxX, clamp01(block.width));
    const boxH = Math.min(1 - boxY, clamp01(block.height));
    const compact = boxW < 0.13 || boxH < 0.085;
    out.push({
      key: String(block.id || `omr-${index}`),
      start,
      end,
      label: compact
        ? start === end
          ? String(start)
          : `${start}–${end}`
        : fullLabel,
      fullLabel,
      compact,
      hand: block.mode === 'hand',
      style: rectStyle(block),
    });
  });
  return out;
});

// ---- 选中联动：selectedQid 所在页自动切换；机读题（无区域）保持当前页 ----

function syncPageToSelected(): void {
  const target = selectedKey.value;
  if (!target) {
    return;
  }
  const region = questionRegions.value.find((item) =>
    qidMatches(item.qid, target),
  );
  if (!region) {
    return;
  }
  const targetPage = Math.max(0, Math.round(Number(region.pageIndex) || 0));
  if (!pages.value.some((page) => pageNoOf(page) === targetPage)) {
    return;
  }
  if (targetPage !== currentPageNo.value) {
    pageIndex.value = targetPage;
  }
}

/** 供父组件在“再次点击同一题卡”时强制回到该题所在页。 */
function revealQid(qid: string): void {
  const target = String(qid ?? '').trim();
  if (!target) {
    return;
  }
  const region = questionRegions.value.find((item) =>
    qidMatches(item.qid, target),
  );
  if (!region) {
    return;
  }
  const targetPage = Math.max(0, Math.round(Number(region.pageIndex) || 0));
  if (!pages.value.some((page) => pageNoOf(page) === targetPage)) {
    return;
  }
  if (targetPage !== currentPageNo.value) {
    pageIndex.value = targetPage;
  }
}

watch(
  [selectedKey, questionRegions],
  () => {
    syncPageToSelected();
  },
  { immediate: true },
);

watch(
  () => pages.value.map((page) => pageNoOf(page)).join(','),
  () => {
    const first = pages.value[0];
    if (!pages.value.some((page) => pageNoOf(page) === Number(pageIndex.value))) {
      pageIndex.value = first ? pageNoOf(first) : 0;
    }
  },
  { immediate: true },
);

watch(paperId, () => {
  const first = pages.value[0];
  pageIndex.value = first ? pageNoOf(first) : 0;
  resetView();
});

// ---- 缩放 / 平移（1x–4x；Ctrl+滚轮以光标为锚；放大后拖动；适应复位） ----

const zoomAttr = computed(() => String(Math.round(zoom.value * 100) / 100));
const zoomPercent = computed(() => `${Math.round(zoom.value * 100)}%`);

/**
 * stage 始终按 1x 适配尺寸布局并居中；放大/平移只改 transform，
 * 图片与 overlay（百分比定位）作为同一 stage 同步变换。
 */
const stageStyle = computed<Record<string, string>>(() => {
  const base = baseSize.value;
  const transform = `translate(${panX.value}px, ${panY.value}px) scale(${zoom.value})`;
  if (base.width <= 0 || base.height <= 0) {
    // 图片未加载/未测出适配尺寸前先铺满视口，避免布局塌陷；overlay 此时不渲染。
    return { width: '100%', height: '100%', transform };
  }
  return {
    width: `${Math.round(base.width)}px`,
    height: `${Math.round(base.height)}px`,
    transform,
  };
});

/** 放大时反缩放标签，保证 12px 文字在任何倍数下都清晰可读、不遮住题框。 */
const labelStyle = computed<Record<string, string>>(() => {
  const factor = Math.round((1 / Math.max(MIN_ZOOM, zoom.value)) * 1000) / 1000;
  return { transform: `scale(${factor})` };
});

/** 题目框标签：反缩放；靠右缘的窄框以右上角为原点向左展开。 */
function tagStyleFor(overlay: QuestionOverlay): Record<string, string> {
  const factor = Math.round((1 / Math.max(MIN_ZOOM, zoom.value)) * 1000) / 1000;
  return {
    transform: `scale(${factor})`,
    transformOrigin: overlay.tagRight ? 'top right' : 'top left',
  };
}

watch(imageSrc, () => {
  imageLoaded.value = false;
  imageFailed.value = false;
  baseSize.value = { width: 0, height: 0 };
  resetView();
});

watch(currentPageNo, () => {
  if (imageSrc.value && !imageFailed.value) {
    resetView();
  }
});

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

function clampZoom(value: number): number {
  const next = Math.round(value * 100) / 100;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
}

/** 1x 适配尺寸：按视口与图片原始宽高取 contain，图片与 overlay 共用。 */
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
  suppressRegionClick = false;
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
 * 放大/平移只改 stage 的 transform；图片与 overlay 作为同一 stage 同步变换。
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

/** 仅 Ctrl+滚轮缩放（不干扰页面滚动）；以光标为锚。 */
function handleWheel(event: WheelEvent): void {
  if (
    !event.ctrlKey ||
    !imageLoaded.value ||
    baseSize.value.width <= 0 ||
    !event.deltaY
  ) {
    return;
  }
  event.preventDefault();
  const direction = event.deltaY < 0 ? 1 : -1;
  // 鼠标滚轮一格约 100 → 0.25；触控板/捏合小 delta 用更细步长。
  const step = Math.min(
    ZOOM_STEP,
    Math.max(0.05, Math.abs(event.deltaY) / 400),
  );
  setZoom(zoom.value + direction * step, {
    clientX: event.clientX,
    clientY: event.clientY,
  });
}

function handlePanStart(event: PointerEvent): void {
  suppressRegionClick = false;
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
  const target = event.target instanceof Element ? event.target : null;
  // 题目框上的按下先留给 click：移动超过阈值后再转为平移，避免放大后无法在题框上点选。
  const deferred = Boolean(target?.closest('.q-region'));
  panStart = {
    x: event.clientX,
    y: event.clientY,
    panX: panX.value,
    panY: panY.value,
    pointerId: event.pointerId,
    deferred,
    captured: false,
    moved: false,
  };
  if (!deferred) {
    event.preventDefault();
    panning.value = true;
    panStart.captured = true;
    viewport.setPointerCapture?.(event.pointerId);
  }
}

function handlePanMove(event: PointerEvent): void {
  if (!panStart || event.pointerId !== panStart.pointerId) {
    return;
  }
  const dx = event.clientX - panStart.x;
  const dy = event.clientY - panStart.y;
  if (!panStart.moved) {
    if (panStart.deferred) {
      if (Math.abs(dx) < 4 && Math.abs(dy) < 4) {
        return;
      }
      suppressRegionClick = true;
      panning.value = true;
      const viewport = viewportRef.value;
      if (viewport && !panStart.captured) {
        panStart.captured = true;
        viewport.setPointerCapture?.(event.pointerId);
      }
    }
    panStart.moved = true;
  }
  event.preventDefault();
  const clamped = clampPan(panStart.panX + dx, panStart.panY + dy, zoom.value);
  setPan(clamped.x, clamped.y);
}

function handlePanEnd(event: PointerEvent): void {
  if (!panStart || event.pointerId !== panStart.pointerId) {
    return;
  }
  const viewport = viewportRef.value;
  const wasRegionDrag = panStart.deferred && panStart.moved;
  const captured = panStart.captured;
  panning.value = false;
  panStart = null;
  if (captured && viewport?.hasPointerCapture?.(event.pointerId)) {
    viewport.releasePointerCapture(event.pointerId);
  }
  if (wasRegionDrag) {
    // capture 生效时 click 不会落到题框；若未生效则由 onRegionClick 消费该标记。
    window.setTimeout(() => {
      suppressRegionClick = false;
    }, 80);
  }
}

function onRegionClick(region: WenyanRegion): void {
  if (suppressRegionClick) {
    suppressRegionClick = false;
    return;
  }
  const qid = String(region.qid ?? '').trim();
  if (!qid) {
    return;
  }
  emit('select-qid', qid);
}

function onImageLoad(): void {
  imageFailed.value = false;
  imageLoaded.value = true;
  panning.value = false;
  panStart = null;
  void nextTick(() => {
    measureBase();
    // 视口尺寸在首帧可能还没稳定：下一帧再兜底量一次。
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

function selectPage(page: PaperPage): void {
  const no = pageNoOf(page);
  if (no === currentPageNo.value) {
    return;
  }
  pageIndex.value = no;
}

defineExpose({ revealQid });
</script>

<template>
  <section
    class="review-original"
    :data-zoom="zoomAttr"
    :data-pan-x="Math.round(panX)"
    :data-pan-y="Math.round(panY)"
    :data-page-index="currentPageNo"
    :data-paper-id="paperId"
    aria-label="原卷答题卡"
  >
    <div class="original-head">
      <div class="original-head-left">
        <div class="original-heading">
          <span class="original-title">原卷</span>
          <span v-if="pages.length > 1" class="original-page-count">
            共 {{ pages.length }} 页
          </span>
        </div>
        <div
          v-if="pages.length"
          class="original-page-tabs"
          role="tablist"
          aria-label="原卷分页"
        >
          <button
            v-for="(page, index) in pages"
            :key="`${pageNoOf(page)}-${index}`"
            type="button"
            role="tab"
            class="original-page-tab"
            :class="{ active: pageNoOf(page) === currentPageNo }"
            :aria-selected="pageNoOf(page) === currentPageNo"
            :data-page-index="pageNoOf(page)"
            @click="selectPage(page)"
          >
            第 {{ index + 1 }} 页
          </button>
        </div>
      </div>

      <div class="original-zoom-bar" role="group" aria-label="原卷缩放">
        <button
          type="button"
          class="original-zoom-btn"
          :class="{ 'is-at-limit': zoom <= MIN_ZOOM }"
          aria-label="缩小原卷"
          title="缩小原卷"
          @click="zoomOut"
        >
          −
        </button>
        <span class="original-zoom-value" aria-live="polite">
          {{ zoomPercent }}
        </span>
        <button
          type="button"
          class="original-zoom-btn"
          :class="{ 'is-at-limit': zoom >= MAX_ZOOM }"
          aria-label="放大原卷"
          title="放大原卷"
          @click="zoomIn"
        >
          +
        </button>
        <button
          type="button"
          class="original-zoom-btn is-fit"
          aria-label="适应窗口"
          title="适应窗口（复位 1x 并居中）"
          @click="fitView"
        >
          适应
        </button>
      </div>
    </div>

    <div
      v-if="imageSrc && !imageFailed"
      ref="viewportRef"
      class="original-viewport"
      :class="{
        'is-zoomed': zoom > 1,
        'is-panning': panning,
        'is-loading': !imageLoaded,
      }"
      @wheel="handleWheel"
      @pointerdown="handlePanStart"
      @pointermove="handlePanMove"
      @pointerup="handlePanEnd"
      @pointercancel="handlePanEnd"
      @lostpointercapture="handlePanEnd"
    >
      <div
        class="original-stage"
        :data-zoom="zoomAttr"
        :data-pan-x="Math.round(panX)"
        :data-pan-y="Math.round(panY)"
        :style="stageStyle"
      >
        <img
          ref="imageRef"
          class="original-image"
          :src="imageSrc"
          :alt="`${paper?.paperCode || '答卷'} 第 ${currentPageNo + 1} 页原卷`"
          :data-loaded="imageLoaded ? 'true' : 'false'"
          :data-page-index="currentPageNo"
          draggable="false"
          @load="onImageLoad"
          @error="onImageError"
        />
        <div
          v-if="imageLoaded && baseSize.width > 0"
          class="original-overlay"
        >
          <div
            v-for="block in pageOmrOverlays"
            :key="block.key"
            class="omr-block"
            :class="{ 'is-hand': block.hand, 'is-compact': block.compact }"
            :style="block.style"
            :title="block.fullLabel"
            :data-range="block.fullLabel"
            aria-hidden="true"
          >
            <span class="omr-block-label" :style="labelStyle">
              {{ block.label }}
            </span>
          </div>

          <button
            v-for="overlay in pageQuestionOverlays"
            :key="overlay.key"
            type="button"
            class="q-region"
            :class="[
              `is-${overlay.tone}`,
              {
                'is-selected': overlay.selected,
                'is-edited': overlay.edited,
                'is-tag-right': overlay.tagRight,
              },
            ]"
            :style="overlay.style"
            :data-qid="overlay.qid"
            :data-page-index="currentPageNo"
            :data-tone="overlay.tone"
            :aria-label="overlay.ariaLabel"
            :aria-pressed="overlay.selected"
            @click.stop="onRegionClick(overlay.region)"
          >
            <span class="q-region-tags" :style="tagStyleFor(overlay)">
              <span class="q-region-label">{{ overlay.label }}</span>
              <span class="q-region-score">{{ overlay.scoreText }}</span>
              <span v-if="overlay.edited" class="q-region-edit">改</span>
            </span>
          </button>
        </div>
      </div>

      <div v-if="!imageLoaded" class="original-loading" aria-live="polite">
        <span class="original-spinner" aria-hidden="true" />
        <span>原卷加载中…</span>
      </div>
    </div>

    <div v-else class="review-original-empty">
      <div class="original-empty-icon" aria-hidden="true">▤</div>
      <strong>{{ imageFailed ? '原卷图片加载失败' : '当前答卷没有可查看的原卷图片' }}</strong>
      <span v-if="imageFailed">
        请确认该页原卷图片仍在项目目录中；可切换其他页或重新导入答卷。
      </span>
      <span v-else-if="!pages.length">这份答卷还没有导入原卷页面。</span>
      <span v-else>该页缺少原图路径，可切换其他页查看。</span>
    </div>

    <div class="original-foot">
      <span class="original-hint">
        Ctrl+滚轮缩放 · 放大后拖动平移 · 点击题目框定位右侧题卡
      </span>
      <div
        v-if="pageQuestionOverlays.length || pageOmrOverlays.length"
        class="original-legend"
        aria-label="图例"
      >
        <span class="original-legend-item">
          <i class="original-swatch is-correct" />正确
        </span>
        <span class="original-legend-item">
          <i class="original-swatch is-wrong" />错误
        </span>
        <span class="original-legend-item">
          <i class="original-swatch is-attention" />需复核
        </span>
        <span class="original-legend-item">
          <i class="original-swatch is-edited" />已改
        </span>
        <span class="original-legend-item">
          <i class="original-swatch is-omr" />机读块
        </span>
      </div>
    </div>
  </section>
</template>

<style scoped>
.review-original {
  position: relative;
  flex: 1 1 0;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  min-width: 0;
  max-width: 100%;
  padding: 10px 12px;
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.9);
  box-shadow: 0 6px 18px rgba(15, 23, 42, 0.04);
  overflow: hidden;
}

.original-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 10px;
  min-width: 0;
}

.original-head-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  min-width: 0;
  flex: 1 1 auto;
}

.original-heading {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  white-space: nowrap;
}

.original-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 14px;
  font-weight: 800;
  letter-spacing: 0.01em;
  color: #0f172a;
}

.original-title::before {
  content: '';
  display: inline-block;
  width: 3px;
  height: 13px;
  border-radius: 2px;
  background: var(--accent-bright, #0f8b8d);
}

.original-page-count {
  font-size: 12px;
  font-weight: 600;
  color: #94a3b8;
  white-space: nowrap;
}

.original-page-tabs {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  max-width: 100%;
  padding: 2px;
  overflow-x: auto;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 999px;
  background: #f1f5f9;
  scrollbar-width: none;
}

.original-page-tabs::-webkit-scrollbar {
  height: 0;
}

.original-page-tab {
  flex: 0 0 auto;
  padding: 4px 10px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: #64748b;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.45;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background-color 0.14s ease,
    color 0.14s ease;
}

.original-page-tab:hover:not(.active) {
  color: var(--accent-ink, #0f5661);
}

.original-page-tab:focus-visible {
  outline: 2px solid var(--accent-bright, #0f8b8d);
  outline-offset: 2px;
}

.original-page-tab.active {
  background: var(--accent-bright, #0f8b8d);
  color: #ffffff;
  box-shadow: 0 2px 6px rgba(var(--accent-bright-rgb, 15, 139, 141), 0.28);
}

.original-zoom-bar {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
}

.original-zoom-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 28px;
  height: 28px;
  padding: 0 8px;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 8px;
  background: #ffffff;
  color: #334155;
  font-family: inherit;
  font-size: 15px;
  font-weight: 700;
  line-height: 1;
  cursor: pointer;
  transition:
    border-color 0.14s ease,
    color 0.14s ease,
    background-color 0.14s ease;
}

.original-zoom-btn:hover {
  border-color: rgba(var(--accent-bright-rgb, 15, 139, 141), 0.55);
  background: rgba(var(--accent-bright-rgb, 15, 139, 141), 0.06);
  color: var(--accent-ink, #0f5661);
}

.original-zoom-btn:focus-visible {
  outline: 2px solid var(--accent-bright, #0f8b8d);
  outline-offset: 2px;
}

.original-zoom-btn.is-at-limit {
  opacity: 0.45;
}

.original-zoom-btn.is-fit {
  padding: 0 9px;
  font-size: 12px;
  font-weight: 600;
}

.original-zoom-value {
  min-width: 44px;
  padding: 0 2px;
  text-align: center;
  color: var(--accent-ink, #0f5661);
  font-size: 12px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.original-viewport {
  position: relative;
  flex: 1 1 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  min-height: 220px;
  overflow: hidden;
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 14px;
  background: linear-gradient(
    160deg,
    rgba(240, 253, 250, 0.95),
    rgba(248, 250, 252, 0.98)
  );
  user-select: none;
}

.original-viewport.is-zoomed {
  cursor: grab;
  touch-action: none;
}

.original-viewport.is-panning {
  cursor: grabbing;
}

/* 1x 适配尺寸由 JS 测出后写到 stage 的 width/height；放大/平移只改 transform，
   图片与 overlay（百分比定位）因此天然同步变换。 */
.original-stage {
  position: relative;
  flex: 0 0 auto;
  line-height: 0;
  border-radius: 6px;
  box-shadow: 0 8px 22px rgba(15, 23, 42, 0.14);
  transform-origin: center center;
  will-change: transform;
}

.original-image {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: 6px;
  background: #ffffff;
  object-fit: contain;
  user-select: none;
  -webkit-user-drag: none;
}

.original-overlay {
  position: absolute;
  inset: 0;
  overflow: visible;
  pointer-events: none;
}

/* ---- 机读块：淡青/灰虚线框 + `机读 a–b 题`，不参与点击，可被题目框覆盖 ---- */
.omr-block {
  position: absolute;
  z-index: 1;
  box-sizing: border-box;
  border: 1.5px dashed rgba(14, 116, 144, 0.72);
  border-radius: 6px;
  background: rgba(14, 165, 183, 0.08);
  pointer-events: none;
}

.omr-block.is-hand {
  border-color: rgba(100, 116, 139, 0.72);
  background: rgba(100, 116, 139, 0.08);
}

.omr-block-label {
  position: absolute;
  top: 3px;
  left: 3px;
  display: inline-block;
  padding: 1px 6px;
  border: 1px solid rgba(14, 116, 144, 0.26);
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.9);
  color: #0e5661;
  font-size: 12px;
  font-weight: 700;
  line-height: 1.45;
  white-space: nowrap;
  pointer-events: none;
  transform-origin: top left;
}

/* 真实 8 块卷的小机读块：紧凑题号（1–5 等）+ 更紧的内边距，标签落在各自块内不互相遮挡。 */
.omr-block.is-compact .omr-block-label {
  top: 2px;
  left: 2px;
  padding: 1px 3px;
  font-size: 11px;
  line-height: 1.35;
}

/* ---- 题目区域框：点击选中，状态色 / 选中加粗外发光 / 已改蓝紫角标 ---- */
.q-region {
  position: absolute;
  z-index: 2;
  box-sizing: border-box;
  display: block;
  margin: 0;
  padding: 0;
  overflow: visible;
  border: 2px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  pointer-events: auto;
  appearance: none;
  -webkit-appearance: none;
  transition:
    border-color 0.12s ease,
    background-color 0.12s ease,
    box-shadow 0.12s ease;
}

.q-region.is-correct {
  border-color: #16a34a;
  background: rgba(22, 163, 74, 0.13);
}

.q-region.is-wrong {
  border-color: #dc2626;
  background: rgba(220, 38, 38, 0.13);
}

.q-region.is-attention {
  border-color: #e08a00;
  background: rgba(245, 158, 11, 0.18);
}

.q-region.is-neutral {
  border-color: #64748b;
  background: rgba(100, 116, 139, 0.12);
}

.q-region.is-edited {
  outline: 2px solid rgba(79, 70, 229, 0.9);
  outline-offset: 1px;
}

.q-region:hover:not(.is-selected) {
  box-shadow:
    0 0 0 2px rgba(255, 255, 255, 0.85),
    0 3px 10px rgba(15, 23, 42, 0.28);
}

.q-region.is-selected {
  z-index: 6;
  border-width: 3px;
  box-shadow:
    0 0 0 2px rgba(255, 255, 255, 0.95),
    0 0 0 5px rgba(var(--accent-bright-rgb, 15, 139, 141), 0.95),
    0 0 20px rgba(var(--accent-bright-rgb, 15, 139, 141), 0.68);
}

.q-region:focus-visible {
  outline: 3px solid var(--accent-bright, #0f8b8d);
  outline-offset: 3px;
  z-index: 7;
}

.q-region-tags {
  position: absolute;
  top: 4px;
  left: 4px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
  transform-origin: top left;
}

/* 右缘窄框：标签贴框右侧向左展开（配合 tagStyleFor 的 top right 原点），避免分数徽标被裁。 */
.q-region.is-tag-right .q-region-tags {
  right: 4px;
  left: auto;
}

.q-region-label {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 6px;
  background: rgba(15, 23, 42, 0.84);
  color: #ffffff;
  font-size: 12px;
  font-weight: 700;
  line-height: 1.45;
  letter-spacing: 0.01em;
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.3);
}

.q-region-score {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 6px;
  background: #475569;
  color: #ffffff;
  font-size: 12px;
  font-weight: 700;
  line-height: 1.45;
  font-variant-numeric: tabular-nums;
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.3);
}

.q-region.is-correct .q-region-score {
  background: #15803d;
}

.q-region.is-wrong .q-region-score {
  background: #b91c1c;
}

.q-region.is-attention .q-region-score {
  background: #b45309;
}

.q-region.is-neutral .q-region-score {
  background: #475569;
}

.q-region.is-selected .q-region-label {
  background: var(--accent, #0e7a7c);
  box-shadow:
    0 0 0 1px rgba(255, 255, 255, 0.72),
    0 2px 8px rgba(15, 23, 42, 0.32);
}

.q-region-edit {
  display: inline-flex;
  align-items: center;
  padding: 1px 5px;
  border-radius: 6px;
  background: #4f46e5;
  color: #ffffff;
  font-size: 12px;
  font-weight: 700;
  line-height: 1.45;
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.3);
}

.original-loading {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  background: rgba(248, 250, 252, 0.72);
  color: #64748b;
  font-size: 13px;
  line-height: 1.5;
  pointer-events: none;
}

.original-spinner {
  width: 16px;
  height: 16px;
  border: 2px solid rgba(15, 139, 141, 0.22);
  border-top-color: var(--accent-bright, #0f8b8d);
  border-radius: 50%;
  animation: original-spin 0.8s linear infinite;
}

@keyframes original-spin {
  to {
    transform: rotate(360deg);
  }
}

.review-original-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  height: clamp(420px, 58vh, 620px);
  min-height: 420px;
  padding: 22px 18px;
  border: 1px dashed rgba(15, 23, 42, 0.14);
  border-radius: 14px;
  background: rgba(248, 250, 252, 0.82);
  color: #64748b;
  font-size: 13px;
  line-height: 1.65;
  text-align: center;
}

.original-empty-icon {
  font-size: 26px;
  line-height: 1;
  color: #94a3b8;
}

.review-original-empty strong {
  color: #334155;
  font-size: 14px;
  font-weight: 700;
}

.original-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px 12px;
  min-width: 0;
  font-size: 12px;
  line-height: 1.5;
}

.original-hint {
  color: #94a3b8;
}

.original-legend {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  color: #64748b;
  font-size: 12px;
}

.original-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}

.original-swatch {
  display: inline-block;
  width: 14px;
  height: 9px;
  border-radius: 3px;
}

.original-swatch.is-correct {
  border: 1.5px solid #16a34a;
  background: rgba(22, 163, 74, 0.16);
}

.original-swatch.is-wrong {
  border: 1.5px solid #dc2626;
  background: rgba(220, 38, 38, 0.16);
}

.original-swatch.is-attention {
  border: 1.5px solid #e08a00;
  background: rgba(245, 158, 11, 0.2);
}

.original-swatch.is-edited {
  border: 1.5px solid #4f46e5;
  background: rgba(79, 70, 229, 0.16);
}

.original-swatch.is-omr {
  border: 1.5px dashed #0e7490;
  background: rgba(14, 165, 183, 0.12);
}

@media (max-width: 720px) {
  .review-original {
    padding: 10px;
  }

  .original-viewport,
  .review-original-empty {
    height: clamp(320px, 46vh, 440px);
    min-height: 320px;
  }

  .original-zoom-bar {
    flex-wrap: wrap;
  }
}

/* 矮窗口（如 200% 缩放的 1052×595 CSS）：压低原卡高度，保证两栏时原卡/原图仍落在视口内。
   放最后以覆盖上面的窄屏高度规则。 */
@media (max-height: 700px) {
  .original-viewport,
  .review-original-empty {
    height: clamp(200px, 38vh, 300px);
    min-height: 200px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .original-spinner {
    animation: none;
  }

  .q-region,
  .original-page-tab,
  .original-zoom-btn {
    transition: none;
  }
}
</style>
