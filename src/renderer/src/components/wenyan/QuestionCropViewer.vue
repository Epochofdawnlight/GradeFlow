<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { NButton, NTag } from 'naive-ui';
import type { PaperRecord, WenyanRegion } from '@preload/contracts';
import { toImageSrc } from '@/utils/file';

const SAFE_MARGIN = 0.04;

const props = withDefaults(
  defineProps<{
    paper: PaperRecord | null;
    regions: WenyanRegion[];
    preloadPapers?: PaperRecord[];
    fullPage?: boolean;
  }>(),
  {
    preloadPapers: () => [],
    fullPage: false,
  },
);

const emit = defineEmits<{
  (e: 'update:fullPage', value: boolean): void;
}>();

const zoom = ref(1);
const activeFullPageIndex = ref(0);
const loading = ref(false);
const loadError = ref('');
const cropDataUrls = ref<Array<{ key: string; pageIndex: number; src: string; region: WenyanRegion }>>([]);

// 模块级内存图片缓存（同场复核最多几十页，避免来回翻页重复解码）
const imageCache = new Map<string, Promise<HTMLImageElement>>();

function loadImage(src: string): Promise<HTMLImageElement> {
  const existing = imageCache.get(src);
  if (existing) {
    return existing;
  }
  const promise = new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => {
      imageCache.delete(src);
      reject(new Error('图片加载失败'));
    };
    img.src = src;
  });
  // 限制缓存上限，避免超大考试占用过多内存
  if (imageCache.size > 160) {
    const firstKey = imageCache.keys().next().value;
    if (firstKey) {
      imageCache.delete(firstKey);
    }
  }
  imageCache.set(src, promise);
  return promise;
}

function pageSrcOf(paper: PaperRecord | null, pageIndex: number): string {
  if (!paper) return '';
  const page =
    paper.originalPages.find((p) => p.pageIndex === pageIndex) ??
    paper.originalPages[pageIndex] ??
    paper.originalPages[0];
  const filePath = page?.originalPath || page?.scannedPath || '';
  return filePath ? toImageSrc(filePath) : '';
}

const sortedRegions = computed(() =>
  [...props.regions].sort(
    (a, b) => a.pageIndex - b.pageIndex || a.sortOrder - b.sortOrder || a.y - b.y,
  ),
);

const hasRegions = computed(() => sortedRegions.value.length > 0);
const showFullPage = computed(() => props.fullPage || !hasRegions.value);

const fullPageSrc = computed(() =>
  pageSrcOf(props.paper, activeFullPageIndex.value),
);

const fullPageCount = computed(() => props.paper?.originalPages.length ?? 0);

const fullPageOverlays = computed(() =>
  sortedRegions.value
    .filter((r) => r.pageIndex === activeFullPageIndex.value)
    .map((r) => ({
      key: r.id,
      style: {
        left: `${r.x * 100}%`,
        top: `${r.y * 100}%`,
        width: `${r.width * 100}%`,
        height: `${r.height * 100}%`,
      },
    })),
);

let renderToken = 0;

async function renderCrops(): Promise<void> {
  const token = ++renderToken;
  loadError.value = '';
  if (!props.paper || !sortedRegions.value.length) {
    cropDataUrls.value = [];
    loading.value = false;
    return;
  }

  activeFullPageIndex.value = sortedRegions.value[0].pageIndex;
  loading.value = true;
  try {
    const out: Array<{ key: string; pageIndex: number; src: string; region: WenyanRegion }> = [];
    for (const region of sortedRegions.value) {
      const src = pageSrcOf(props.paper, region.pageIndex);
      if (!src) continue;
      const img = await loadImage(src);
      if (token !== renderToken) return;

      const x0 = Math.max(0, region.x - SAFE_MARGIN);
      const y0 = Math.max(0, region.y - SAFE_MARGIN);
      const x1 = Math.min(1, region.x + region.width + SAFE_MARGIN);
      const y1 = Math.min(1, region.y + region.height + SAFE_MARGIN);
      const sx = Math.floor(x0 * img.naturalWidth);
      const sy = Math.floor(y0 * img.naturalHeight);
      const sw = Math.max(1, Math.ceil((x1 - x0) * img.naturalWidth));
      const sh = Math.max(1, Math.ceil((y1 - y0) * img.naturalHeight));

      const canvas = document.createElement('canvas');
      canvas.width = sw;
      canvas.height = sh;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
        // 绘制淡色原框边界参考线，帮助老师区分安全留白与原框
        const rx = Math.round((region.x - x0) * img.naturalWidth);
        const ry = Math.round((region.y - y0) * img.naturalHeight);
        const rw = Math.round(region.width * img.naturalWidth);
        const rh = Math.round(region.height * img.naturalHeight);
        ctx.strokeStyle = 'rgba(14, 122, 124, 0.35)';
        ctx.lineWidth = Math.max(2, Math.round(img.naturalWidth / 900));
        ctx.setLineDash([8, 6]);
        ctx.strokeRect(rx, ry, rw, rh);
        out.push({
          key: `${props.paper.id}:${region.id}`,
          pageIndex: region.pageIndex,
          src: canvas.toDataURL('image/jpeg', 0.92),
          region,
        });
      }
    }
    if (token !== renderToken) return;
    cropDataUrls.value = out;
  } catch (err) {
    if (token !== renderToken) return;
    loadError.value = err instanceof Error ? err.message : '裁切图片失败';
    cropDataUrls.value = [];
  } finally {
    if (token === renderToken) {
      loading.value = false;
    }
  }
}

function warmPreload(): void {
  const targetPages = new Set(
    sortedRegions.value.length
      ? sortedRegions.value.map((r) => r.pageIndex)
      : [0],
  );
  for (const nextPaper of props.preloadPapers ?? []) {
    for (const pageIndex of targetPages) {
      const src = pageSrcOf(nextPaper, pageIndex);
      if (src) {
        void loadImage(src).catch(() => undefined);
      }
    }
  }
}

watch(
  () => [props.paper?.id, sortedRegions.value.map((r) => `${r.id}:${r.x}:${r.y}:${r.width}:${r.height}`).join('|')],
  () => {
    zoom.value = 1;
    void renderCrops();
    void nextTick(() => warmPreload());
  },
  { immediate: true },
);

function zoomIn(): void {
  zoom.value = Math.min(3, Math.round((zoom.value + 0.25) * 100) / 100);
}

function zoomOut(): void {
  zoom.value = Math.max(0.5, Math.round((zoom.value - 0.25) * 100) / 100);
}

function resetZoom(): void {
  zoom.value = 1;
}

function toggleFullPage(): void {
  emit('update:fullPage', !props.fullPage);
}
</script>

<template>
  <div class="crop-viewer">
    <div class="crop-viewer-bar">
      <div class="crop-viewer-bar-left">
        <n-tag size="small" :bordered="false" type="info">
          {{ showFullPage ? '整页原卷' : `本题裁切（${cropDataUrls.length} 块）` }}
        </n-tag>
        <span v-if="showFullPage && fullPageCount > 1" class="crop-page-nav">
          <n-button
            size="tiny"
            quaternary
            :disabled="activeFullPageIndex <= 0"
            @click="activeFullPageIndex -= 1"
          >
            上一页
          </n-button>
          <span>{{ activeFullPageIndex + 1 }} / {{ fullPageCount }}</span>
          <n-button
            size="tiny"
            quaternary
            :disabled="activeFullPageIndex >= fullPageCount - 1"
            @click="activeFullPageIndex += 1"
          >
            下一页
          </n-button>
        </span>
      </div>
      <div class="crop-viewer-bar-right">
        <n-button size="tiny" quaternary @click="zoomOut">−</n-button>
        <button type="button" class="crop-zoom-readout" @click="resetZoom">
          {{ Math.round(zoom * 100) }}%
        </button>
        <n-button size="tiny" quaternary @click="zoomIn">+</n-button>
        <n-button
          v-if="hasRegions"
          size="tiny"
          secondary
          @click="toggleFullPage"
        >
          {{ fullPage ? '回到本题裁切 (Space)' : '展开整页 (Space)' }}
        </n-button>
      </div>
    </div>

    <div class="crop-viewer-stage">
      <div v-if="loading && !showFullPage" class="crop-viewer-empty">
        正在加载本题原图…
      </div>
      <div v-else-if="loadError" class="crop-viewer-empty is-error">
        {{ loadError }}
      </div>
      <div
        v-else-if="showFullPage"
        class="crop-fullpage-wrap"
        :style="{ width: `${zoom * 100}%` }"
      >
        <div v-if="fullPageSrc" class="crop-fullpage-frame">
          <img :src="fullPageSrc" alt="原卷整页" class="crop-img" />
          <div
            v-for="ov in fullPageOverlays"
            :key="ov.key"
            class="crop-fullpage-box"
            :style="ov.style"
          />
        </div>
        <div v-else class="crop-viewer-empty">未找到原卷图片</div>
      </div>
      <div v-else class="crop-stack" :style="{ width: `${zoom * 100}%` }">
        <div
          v-for="(item, idx) in cropDataUrls"
          :key="item.key"
          class="crop-card"
        >
          <div v-if="cropDataUrls.length > 1" class="crop-card-badge">
            第 {{ idx + 1 }} 块 · 第 {{ item.pageIndex + 1 }} 页
          </div>
          <img :src="item.src" alt="本题作答区" class="crop-img" />
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.crop-viewer {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 460px;
  border-radius: 14px;
  background: rgba(248, 250, 252, 0.92);
  border: 1px solid rgba(15, 23, 42, 0.08);
  overflow: hidden;
}

.crop-viewer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  background: rgba(255, 255, 255, 0.9);
  border-bottom: 1px solid rgba(15, 23, 42, 0.08);
}

.crop-viewer-bar-left,
.crop-viewer-bar-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.crop-page-nav {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: #475569;
}

.crop-zoom-readout {
  min-width: 44px;
  padding: 2px 6px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #334155;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.crop-zoom-readout:hover {
  background: rgba(15, 23, 42, 0.06);
}

.crop-viewer-stage {
  flex: 1;
  overflow: auto;
  padding: 14px;
  display: flex;
  flex-direction: column;
  align-items: center;
}

.crop-stack {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-width: 100%;
}

.crop-card {
  position: relative;
  border-radius: 10px;
  overflow: hidden;
  background: #ffffff;
  box-shadow: 0 2px 10px rgba(15, 23, 42, 0.06);
}

.crop-card-badge {
  position: absolute;
  top: 8px;
  left: 8px;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.72);
  color: #ffffff;
  font-size: 11px;
  font-weight: 600;
}

.crop-img {
  display: block;
  width: 100%;
  height: auto;
  user-select: none;
}

.crop-fullpage-wrap {
  max-width: 100%;
}

.crop-fullpage-frame {
  position: relative;
  border-radius: 10px;
  overflow: hidden;
  background: #ffffff;
  box-shadow: 0 2px 10px rgba(15, 23, 42, 0.06);
}

.crop-fullpage-box {
  position: absolute;
  border: 2px solid var(--accent-bright, #0e7a7c);
  background: rgba(14, 122, 124, 0.08);
  pointer-events: none;
}

.crop-viewer-empty {
  margin: auto;
  color: #64748b;
  font-size: 13px;
}

.crop-viewer-empty.is-error {
  color: #dc2626;
}
</style>
