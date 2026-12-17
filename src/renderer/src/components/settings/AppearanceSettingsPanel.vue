<script setup lang="ts">
/**
 * 全局设置 → 外观：主题色 / 圆角 / 背景氛围 / 动效 / 自定义背景图片。
 * - 选择即通过 store.applyPreview 即时预览（全站生效并同步 Naive 主题色）；
 * - 自定义背景：选图 → FileReader → Image → canvas 压缩（最长边 ≤1920、JPEG 0.82、
 *   透明处填浅色底）→ 校验 data URL 在 CSS 变量安全上限内（≤1,800,000 字符；Chromium 对
 *   单个自定义属性约 200 万字符上限，超限自动降质量/尺寸，仍超限则内联报错）
 *   → 写入草稿并立即预览；「移除背景」清空并立即撤销预览；
 * - 点击「保存外观」调用 store.saveAppearance 持久化；失败保留预览并内联提示；
 * - 「恢复默认外观」重置全部外观项（含清除背景图）并自动保存；
 * - 离开设置页时由 GlobalSettingsView 调用 store.clearPreview() 回滚未保存预览。
 */
import { computed, ref } from 'vue';
import { NButton } from 'naive-ui';
import type {
  AppAccentTheme,
  AppAppearanceSettings,
  AppMotionStyle,
  AppRadiusStyle,
  AppSurfaceStyle,
} from '@preload/contracts';
import { useAppSettingsStore } from '@/stores/app-settings';
import {
  ACCENT_PALETTES,
  APPEARANCE_DEFAULTS,
  BACKGROUND_DIM_MAX,
  MAX_BACKGROUND_IMAGE_CHARS,
  accentPaletteOf,
  sameAppearance,
  type AccentPalette,
} from '@/utils/appearance';

interface RadiusChoice {
  value: AppRadiusStyle;
  label: string;
  description: string;
}

interface SurfaceChoice {
  value: AppSurfaceStyle;
  label: string;
  description: string;
}

interface MotionChoice {
  value: AppMotionStyle;
  label: string;
  description: string;
}

/** 自定义背景图输出参数：首次按 1920 / 0.82 压缩；仍超限时逐步降质量或尺寸。 */
const BG_MAX_SIDE = 1920;
const BG_QUALITY = 0.82;
const BG_FILL = '#f6faf9';
const BG_ATTEMPTS: Array<{ maxSide: number; quality: number }> = [
  { maxSide: BG_MAX_SIDE, quality: BG_QUALITY },
  { maxSide: 1600, quality: 0.72 },
  { maxSide: 1400, quality: 0.66 },
  { maxSide: 1280, quality: 0.64 },
  { maxSide: 1200, quality: 0.6 },
  { maxSide: 1024, quality: 0.55 },
  { maxSide: 800, quality: 0.5 },
];
/**
 * Chromium 对单个 CSS 自定义属性值有约 200 万字符上限，超过会被静默丢弃
 * （`--app-bg-image` 失效 → 背景不显示）。上传压缩以 180 万字符为目标，
 * 留出余量；真实答题卡按 1920/0.82 压缩后约 48 万字符。
 * 规范化 / 持久化仍沿用 3,000,000 字符的契约上限（与主进程一致）。
 */
const CSS_SAFE_BG_CHARS = 1_800_000;
const MAX_BG_DIM_PERCENT = Math.round(BACKGROUND_DIM_MAX * 100);

const store = useAppSettingsStore();

const draft = ref<AppAppearanceSettings>({ ...store.appearance });
const errorMessage = ref('');
const successMessage = ref('');

const bgInputRef = ref<HTMLInputElement | null>(null);
const bgProcessing = ref(false);
const bgError = ref('');

const dirty = computed(
  () => !sameAppearance(draft.value, store.settings.appearance),
);

const currentPalette = computed<AccentPalette>(() =>
  accentPaletteOf(draft.value.accent),
);

/** 背景遮罩滑杆的百分比值（0–90）；draft 存 0–0.9。 */
const backgroundDimPercent = computed(() => {
  const raw = Number(draft.value.backgroundDim);
  if (!Number.isFinite(raw)) {
    return Math.round(APPEARANCE_DEFAULTS.backgroundDim * 100);
  }
  return Math.min(
    MAX_BG_DIM_PERCENT,
    Math.max(0, Math.round(raw * 100)),
  );
});

/** 预览卡用内联背景图；data URL 已在上传时压缩并校验过长度/字符。 */
const bgPreviewStyle = computed<Record<string, string>>(
  (): Record<string, string> => {
    const image = draft.value.backgroundImage;
    if (!image) {
      return {};
    }
    return { backgroundImage: `url("${image}")` };
  },
);

const radiusOptions: RadiusChoice[] = [
  {
    value: 'standard',
    label: '标准',
    description: '沿用现有圆角',
  },
  {
    value: 'round',
    label: '圆润',
    description: '卡片与按钮更圆润',
  },
];

const surfaceOptions: SurfaceChoice[] = [
  {
    value: 'glass',
    label: '柔和渐变',
    description: '柔和底色与层次',
  },
  {
    value: 'plain',
    label: '纯白简洁',
    description: '纯白平面，更干净',
  },
];

const motionOptions: MotionChoice[] = [
  {
    value: 'standard',
    label: '标准',
    description: '保留过渡与动效',
  },
  {
    value: 'reduced',
    label: '减弱',
    description: '缩短动画，减少干扰',
  },
];

type SaveState = 'saving' | 'dirty' | 'error' | 'saved';

const saveState = computed<SaveState>(() => {
  if (store.saving) {
    return 'saving';
  }
  if (dirty.value) {
    return errorMessage.value ? 'error' : 'dirty';
  }
  return 'saved';
});

const saveStateLabel = computed(() => {
  switch (saveState.value) {
    case 'saving':
      return '保存中…';
    case 'dirty':
      return '有未保存更改';
    case 'error':
      return '保存失败';
    default:
      return '已保存';
  }
});

const savedAtLabel = computed(() => {
  const value = store.settings.updatedAt;
  if (!value) {
    return '';
  }
  const date = new Date(value);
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
      return '正在保存…';
    case 'dirty':
      return '当前仅预览；点“保存外观”写入本机。';
    case 'error':
      return '预览已保留，可重试“保存外观”。';
    default:
      return savedAtLabel.value
        ? `已保存 · ${savedAtLabel.value}`
        : '当前为默认外观。';
  }
});

/** 选择后立即预览（不持久化），并清除上一轮反馈。 */
function updateDraft(patch: Partial<AppAppearanceSettings>): void {
  draft.value = { ...draft.value, ...patch };
  errorMessage.value = '';
  successMessage.value = '';
  store.applyPreview(draft.value);
}

function selectAccent(accent: AppAccentTheme): void {
  updateDraft({ accent });
}

function setRadius(radius: AppRadiusStyle): void {
  updateDraft({ radius });
}

function setSurface(surface: AppSurfaceStyle): void {
  updateDraft({ surface });
}

function setMotion(motion: AppMotionStyle): void {
  updateDraft({ motion });
}

/* ----------------------------- 自定义背景图片 ----------------------------- */
function pickBackground(): void {
  if (bgProcessing.value) {
    return;
  }
  bgInputRef.value?.click();
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      resolve(typeof reader.result === 'string' ? reader.result : '');
    };
    reader.onerror = () => reject(new Error('read'));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('decode'));
    image.src = src;
  });
}

/** 把图片按最长边 maxSide 缩放后绘制到 canvas，填浅色底再导出 JPEG。 */
function renderBackgroundDataUrl(
  image: HTMLImageElement,
  maxSide: number,
  quality: number,
): string {
  const sourceWidth = image.naturalWidth || image.width || 0;
  const sourceHeight = image.naturalHeight || image.height || 0;
  if (!sourceWidth || !sourceHeight) {
    throw new Error('decode');
  }
  const scale = Math.min(1, maxSide / Math.max(sourceWidth, sourceHeight));
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) {
    throw new Error('canvas');
  }
  // 透明 PNG 转 JPEG 会发黑：先铺浅色底（与外壳背景一致）。
  context.fillStyle = BG_FILL;
  context.fillRect(0, 0, width, height);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, 0, 0, width, height);
  return canvas.toDataURL('image/jpeg', quality);
}

/**
 * 读取 + 压缩 + 校验；返回可安全写入 CSS 变量（≤1,800,000 字符，保证低于
 * Chromium 的 CSS 变量上限）且不超过契约上限 3,000,000 字符的 data URL。
 */
async function buildBackgroundImage(file: File): Promise<string> {
  // 部分扩展名浏览器给不出 MIME：MIME 为空时仍尝试读取，并以 data URL 前缀复核。
  if (file.type && !file.type.startsWith('image/')) {
    throw new Error('type');
  }
  const source = await readFileAsDataUrl(file);
  if (!source.startsWith('data:image/')) {
    throw new Error('type');
  }
  const image = await loadImageElement(source);
  const safeLimit = Math.min(
    MAX_BACKGROUND_IMAGE_CHARS,
    CSS_SAFE_BG_CHARS,
  );
  for (const attempt of BG_ATTEMPTS) {
    const dataUrl = renderBackgroundDataUrl(
      image,
      attempt.maxSide,
      attempt.quality,
    );
    if (
      dataUrl.startsWith('data:image/') &&
      dataUrl.length <= safeLimit
    ) {
      return dataUrl;
    }
  }
  throw new Error('too-large');
}

async function onBgFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) {
    return;
  }
  bgError.value = '';
  bgProcessing.value = true;
  try {
    const dataUrl = await buildBackgroundImage(file);
    bgError.value = '';
    updateDraft({ backgroundImage: dataUrl });
  } catch (error) {
    const reason = error instanceof Error ? error.message : '';
    if (reason === 'type') {
      bgError.value = '请选择图片文件（PNG / JPG / WebP 等）。';
    } else if (reason === 'too-large') {
      bgError.value =
        '图片过大：压缩后仍超出可嵌入上限，请换一张更小的图片。';
    } else if (reason === 'canvas') {
      bgError.value = '当前环境无法处理图片，请换一张图片重试。';
    } else {
      bgError.value = '读取图片失败，请换一张图片重试。';
    }
  } finally {
    bgProcessing.value = false;
    // 允许再次选择同一文件时也触发 change。
    input.value = '';
  }
}

function clearBackground(): void {
  bgError.value = '';
  if (!draft.value.backgroundImage) {
    return;
  }
  updateDraft({ backgroundImage: '' });
  if (bgInputRef.value) {
    bgInputRef.value.value = '';
  }
}

function onBackgroundDimInput(event: Event): void {
  const raw = Number((event.target as HTMLInputElement).value);
  if (!Number.isFinite(raw)) {
    return;
  }
  const percent = Math.min(
    MAX_BG_DIM_PERCENT,
    Math.max(0, Math.round(raw)),
  );
  updateDraft({ backgroundDim: percent / 100 });
}

async function persistAppearance(successCopy: string): Promise<boolean> {
  errorMessage.value = '';
  successMessage.value = '';
  bgError.value = '';
  try {
    await store.saveAppearance(draft.value);
    // save() 会用服务端返回值更新 settings 并清除预览；以持久化值为准同步草稿。
    draft.value = { ...store.settings.appearance };
    successMessage.value = successCopy;
    return true;
  } catch (error) {
    errorMessage.value =
      error instanceof Error && error.message.trim()
        ? error.message
        : '保存外观失败，请稍后重试。';
    return false;
  }
}

function saveAppearance(): void {
  void persistAppearance('外观已保存；下次启动继续生效。');
}

async function restoreDefaults(): Promise<void> {
  errorMessage.value = '';
  successMessage.value = '';
  bgError.value = '';
  const defaults: AppAppearanceSettings = { ...APPEARANCE_DEFAULTS };
  draft.value = defaults;
  store.resetAppearance();
  if (sameAppearance(defaults, store.settings.appearance)) {
    store.clearPreview();
    successMessage.value = '当前已是默认外观。';
    return;
  }
  await persistAppearance('已恢复默认外观并保存。');
}
</script>

<template>
  <div class="appearance-panel">
    <section
      class="glass-panel settings-card accent-card"
      aria-labelledby="appearance-accent-title"
    >
      <div class="card-head">
        <div>
          <h3 id="appearance-accent-title" class="card-title">主题色</h3>
          <p class="card-copy">选色即预览；五套主色对比度均 ≥ 4.5:1。</p>
        </div>
        <span class="current-chip">
          <span
            class="current-chip-dot"
            :style="{ background: currentPalette.accent }"
            aria-hidden="true"
          />
          当前：{{ currentPalette.label }}
        </span>
      </div>

      <div class="accent-grid" role="group" aria-label="主题色">
        <button
          v-for="palette in ACCENT_PALETTES"
          :key="palette.id"
          type="button"
          class="appearance-accent-option"
          :class="{ 'is-selected': draft.accent === palette.id }"
          :data-accent="palette.id"
          :aria-pressed="draft.accent === palette.id"
          :aria-label="`${palette.label}主题色：${palette.description}，${palette.contrastLabel}`"
          :style="{
            '--swatch': palette.accent,
            '--swatch-rgb': palette.rgb,
            '--swatch-soft': palette.soft,
            '--swatch-ink': palette.ink,
          }"
          @click="selectAccent(palette.id)"
        >
          <span class="accent-swatch" aria-hidden="true">
            <span class="accent-swatch-letter">Aa</span>
          </span>
          <span class="accent-info">
            <span class="accent-name-row">
              <span class="accent-name">{{ palette.label }}</span>
              <span
                v-if="draft.accent === palette.id"
                class="accent-check"
                aria-hidden="true"
              >
                ✓
              </span>
            </span>
            <span class="accent-desc">{{ palette.description }}</span>
            <span
              class="accent-contrast"
              :title="`白字/白底对比度 ${palette.contrast.toFixed(2)}:1，满足 WCAG AA（≥4.5:1）`"
            >
              {{ palette.contrastLabel }}
            </span>
          </span>
        </button>
      </div>
    </section>

    <div class="style-grid">
      <section
        class="glass-panel settings-card style-card"
        aria-labelledby="appearance-radius-title"
      >
        <div class="card-head">
          <div>
            <h3 id="appearance-radius-title" class="card-title">圆角风格</h3>
            <p class="card-copy">卡片、面板与按钮</p>
          </div>
        </div>
        <div
          class="choice-list"
          role="radiogroup"
          aria-labelledby="appearance-radius-title"
        >
          <button
            v-for="option in radiusOptions"
            :key="option.value"
            type="button"
            class="appearance-choice"
            :class="{ 'is-selected': draft.radius === option.value }"
            role="radio"
            :aria-checked="draft.radius === option.value"
            :data-option="option.value"
            data-group="radius"
            @click="setRadius(option.value)"
          >
            <span
              class="choice-glyph"
              :class="`choice-glyph--radius-${option.value}`"
              aria-hidden="true"
            />
            <span class="choice-copy">
              <span class="choice-label">{{ option.label }}</span>
              <span class="choice-desc">{{ option.description }}</span>
            </span>
            <span class="choice-radio" aria-hidden="true" />
          </button>
        </div>
      </section>

      <section
        class="glass-panel settings-card style-card"
        aria-labelledby="appearance-surface-title"
      >
        <div class="card-head">
          <div>
            <h3 id="appearance-surface-title" class="card-title">背景氛围</h3>
            <p class="card-copy">底色与层次</p>
          </div>
        </div>
        <div
          class="choice-list"
          role="radiogroup"
          aria-labelledby="appearance-surface-title"
        >
          <button
            v-for="option in surfaceOptions"
            :key="option.value"
            type="button"
            class="appearance-choice"
            :class="{ 'is-selected': draft.surface === option.value }"
            role="radio"
            :aria-checked="draft.surface === option.value"
            :data-option="option.value"
            data-group="surface"
            @click="setSurface(option.value)"
          >
            <span
              class="choice-glyph"
              :class="`choice-glyph--surface-${option.value}`"
              aria-hidden="true"
            />
            <span class="choice-copy">
              <span class="choice-label">{{ option.label }}</span>
              <span class="choice-desc">{{ option.description }}</span>
            </span>
            <span class="choice-radio" aria-hidden="true" />
          </button>
        </div>
      </section>

      <section
        class="glass-panel settings-card style-card"
        aria-labelledby="appearance-motion-title"
      >
        <div class="card-head">
          <div>
            <h3 id="appearance-motion-title" class="card-title">动效</h3>
            <p class="card-copy">过渡与动画</p>
          </div>
        </div>
        <div
          class="choice-list"
          role="radiogroup"
          aria-labelledby="appearance-motion-title"
        >
          <button
            v-for="option in motionOptions"
            :key="option.value"
            type="button"
            class="appearance-choice"
            :class="{ 'is-selected': draft.motion === option.value }"
            role="radio"
            :aria-checked="draft.motion === option.value"
            :data-option="option.value"
            data-group="motion"
            @click="setMotion(option.value)"
          >
            <span
              class="choice-glyph"
              :class="`choice-glyph--motion-${option.value}`"
              aria-hidden="true"
            />
            <span class="choice-copy">
              <span class="choice-label">{{ option.label }}</span>
              <span class="choice-desc">{{ option.description }}</span>
            </span>
            <span class="choice-radio" aria-hidden="true" />
          </button>
        </div>
      </section>
    </div>

    <section
      class="glass-panel settings-card background-card"
      aria-labelledby="appearance-bg-title"
    >
      <div class="card-head">
        <div>
          <h3 id="appearance-bg-title" class="card-title">自定义背景图片</h3>
          <p class="card-copy">选一张图片作为应用背景，仅保存在本机。</p>
        </div>
        <span
          class="current-chip current-chip--bg"
          :class="{ 'is-off': !draft.backgroundImage }"
        >
          <span
            class="current-chip-dot"
            :style="{
              background: draft.backgroundImage
                ? 'var(--accent, #0e7a7c)'
                : '#cbd5e1',
            }"
            aria-hidden="true"
          />
          {{ draft.backgroundImage ? '已设置背景' : '未设置背景' }}
        </span>
      </div>

      <div class="appearance-bg-body">
        <div
          class="appearance-bg-preview"
          :class="{ 'is-empty': !draft.backgroundImage }"
          :style="bgPreviewStyle"
          role="img"
          :aria-label="
            draft.backgroundImage ? '自定义背景预览' : '尚未设置背景图片'
          "
        >
          <img
            v-if="draft.backgroundImage"
            class="appearance-bg-preview-img"
            :src="draft.backgroundImage"
            alt="自定义背景预览"
          />
          <span v-else class="appearance-bg-empty">未设置背景图</span>
        </div>

        <div class="appearance-bg-controls">
          <input
            ref="bgInputRef"
            class="appearance-bg-input"
            type="file"
            accept="image/*"
            aria-label="选择背景图片"
            @change="onBgFileChange"
          />
          <div class="appearance-bg-actions">
            <n-button
              class="appearance-bg-pick"
              size="small"
              type="primary"
              secondary
              :loading="bgProcessing"
              :disabled="bgProcessing"
              @click="pickBackground"
            >
              {{ bgProcessing ? '处理中…' : '选择图片' }}
            </n-button>
            <n-button
              class="appearance-bg-clear"
              size="small"
              quaternary
              :disabled="!draft.backgroundImage || bgProcessing"
              @click="clearBackground"
            >
              移除背景
            </n-button>
          </div>

          <div class="appearance-bg-dim-row">
            <label class="appearance-bg-dim-label" for="appearance-bg-dim">
              背景遮罩
            </label>
            <input
              id="appearance-bg-dim"
              class="appearance-bg-dim"
              type="range"
              min="0"
              :max="MAX_BG_DIM_PERCENT"
              step="1"
              :value="backgroundDimPercent"
              aria-label="背景遮罩"
              :aria-valuetext="`${backgroundDimPercent}%`"
              @input="onBackgroundDimInput"
            />
            <span class="appearance-bg-dim-value">
              {{ backgroundDimPercent }}%
            </span>
          </div>

          <p class="appearance-bg-hint">
            建议横向图片，自动压缩（最长边 1920px）；遮罩越大文字越清晰。
          </p>
          <p v-if="bgError" class="appearance-bg-error" role="alert">
            {{ bgError }}
          </p>
        </div>
      </div>
    </section>

    <section
      class="glass-panel settings-card preview-card"
      aria-labelledby="appearance-preview-title"
    >
      <div class="card-head">
        <div>
          <h3 id="appearance-preview-title" class="card-title">实时预览</h3>
          <p class="card-copy">选色即生效；保存后保留。</p>
        </div>
        <span class="preview-badge" :class="{ 'is-dirty': dirty }">
          {{ dirty ? '预览中 · 未保存' : '与已保存一致' }}
        </span>
      </div>

      <div class="preview-stage" aria-label="外观效果示意">
        <div class="preview-window">
          <div class="preview-window-head">
            <span class="preview-window-dots" aria-hidden="true">
              <span class="preview-dot preview-dot--red" />
              <span class="preview-dot preview-dot--amber" />
              <span class="preview-dot preview-dot--green" />
            </span>
            <span class="preview-window-title">阅流 · 样卷预览</span>
            <span class="preview-pill">已批阅</span>
          </div>

          <div class="preview-chat">
            <div class="preview-bubble preview-bubble--user">
              第 18 题能再细一点吗？
            </div>
            <div class="preview-bubble preview-bubble--assistant">
              <span class="preview-bubble-name">阅卷助手</span>
              可以，拆成“公式 2 分 + 结论 1 分 + 单位 1 分”。
            </div>
          </div>

          <div class="preview-advice">
            <div class="preview-advice-head">
              <span class="preview-tag">评分建议 · 第 18 题</span>
              <span class="preview-score">8 / 10</span>
            </div>
            <p class="preview-advice-copy">
              要点齐全，步骤 2 略写；补上单位换算。
            </p>
            <div class="preview-progress" aria-hidden="true">
              <span class="preview-progress-bar" />
            </div>
          </div>

          <div class="preview-actions">
            <span class="preview-button preview-button--primary">应用建议</span>
            <span class="preview-button preview-button--secondary">忽略</span>
            <span class="preview-switch-row">
              <span class="preview-switch" aria-hidden="true">
                <span class="preview-switch-knob" />
              </span>
              自动套用区域
            </span>
          </div>
        </div>

        <ul class="preview-legend" aria-label="预览元素说明">
          <li>
            <span class="legend-dot legend-dot--accent" aria-hidden="true" />
            按钮
          </li>
          <li>
            <span class="legend-dot legend-dot--soft" aria-hidden="true" />
            标签 · 气泡
          </li>
          <li>
            <span class="legend-dot legend-dot--bright" aria-hidden="true" />
            进度 · 建议
          </li>
          <li>
            <span class="legend-dot legend-dot--ink" aria-hidden="true" />
            强调文字
          </li>
        </ul>
      </div>
    </section>

    <section class="glass-panel save-bar" aria-label="保存外观">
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
      <div class="save-actions">
        <n-button
          size="small"
          secondary
          :disabled="store.saving"
          title="恢复青绿 · 标准圆角 · 柔和渐变 · 标准动效 · 清除自定义背景"
          @click="restoreDefaults"
        >
          恢复默认外观
        </n-button>
        <n-button
          size="small"
          type="primary"
          :loading="store.saving"
          :disabled="!dirty || store.saving"
          @click="saveAppearance"
        >
          保存外观
        </n-button>
      </div>
    </section>

    <div
      v-if="errorMessage"
      class="inline-feedback inline-feedback--error"
      role="alert"
    >
      保存失败：{{ errorMessage }} 预览已保留，可重试。
    </div>
    <div
      v-else-if="successMessage"
      class="inline-feedback inline-feedback--success"
      role="status"
      aria-live="polite"
    >
      {{ successMessage }}
    </div>
  </div>
</template>

<style scoped>
.appearance-panel {
  display: grid;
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

.current-chip {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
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

.current-chip-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
}

/* 主题色色卡 ------------------------------------------------------------- */
.accent-grid {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 10px;
  margin-top: 14px;
}

.appearance-accent-option {
  display: flex;
  flex-direction: column;
  gap: 9px;
  min-width: 0;
  padding: 10px;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  background: rgba(255, 255, 255, 0.72);
  border: 1px solid rgba(148, 163, 184, 0.28);
  border-radius: 16px;
  transition:
    border-color 0.18s ease,
    box-shadow 0.18s ease,
    background-color 0.18s ease,
    transform 0.18s ease;
}

.appearance-accent-option:hover {
  border-color: rgba(var(--swatch-rgb), 0.5);
  transform: translateY(-1px);
}

.appearance-accent-option.is-selected {
  background: #ffffff;
  border-color: var(--swatch);
  box-shadow:
    0 0 0 2px var(--swatch),
    0 10px 22px rgba(var(--swatch-rgb), 0.16);
}

.appearance-accent-option:focus-visible {
  outline: 2px solid var(--swatch);
  outline-offset: 3px;
}

.accent-swatch {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 42px;
  color: #ffffff;
  background:
    radial-gradient(
      circle at 22% 20%,
      rgba(255, 255, 255, 0.28),
      transparent 46%
    ),
    linear-gradient(135deg, var(--swatch), var(--swatch));
  border-radius: 11px;
}

.accent-swatch-letter {
  font-size: 15px;
  font-weight: 800;
  letter-spacing: 0.02em;
  line-height: 1;
}

.accent-info {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.accent-name-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.accent-name {
  color: #0f172a;
  font-size: 13.5px;
  font-weight: 700;
  line-height: 1.45;
}

.accent-check {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 17px;
  height: 17px;
  color: #ffffff;
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
  background: var(--swatch);
  border-radius: 50%;
}

.accent-desc {
  color: #64748b;
  font-size: 12px;
  line-height: 1.5;
}

.accent-contrast {
  color: #475569;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
}

/* 圆角 / 氛围 / 动效 ------------------------------------------------------ */
.style-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 14px;
  align-items: start;
}

.style-card {
  display: flex;
  flex-direction: column;
  height: 100%;
}

.choice-list {
  display: grid;
  gap: 8px;
  margin-top: 13px;
}

.appearance-choice {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-width: 0;
  padding: 9px 11px;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  background: rgba(255, 255, 255, 0.72);
  border: 1px solid rgba(148, 163, 184, 0.28);
  border-radius: 14px;
  transition:
    border-color 0.18s ease,
    box-shadow 0.18s ease,
    background-color 0.18s ease;
}

.appearance-choice:hover {
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.42);
}

.appearance-choice.is-selected {
  background: var(--accent-soft, #e6f6f4);
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb, 14, 122, 124), 0.12);
}

.appearance-choice:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.choice-glyph {
  position: relative;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 46px;
  height: 36px;
  overflow: hidden;
  background: rgba(255, 255, 255, 0.9);
  border: 1px solid rgba(148, 163, 184, 0.24);
  border-radius: 11px;
}

.choice-glyph::before {
  content: '';
  display: block;
}

/* 圆角：标准方块 vs 圆润方块 */
.choice-glyph--radius-standard::before,
.choice-glyph--radius-round::before {
  width: 22px;
  height: 18px;
  background: var(--accent-soft, #e6f6f4);
  border: 1.5px solid var(--accent);
}

.choice-glyph--radius-standard::before {
  border-radius: 4px;
}

.choice-glyph--radius-round::before {
  border-radius: 11px;
}

/* 背景氛围：柔和渐变 vs 纯白 */
.choice-glyph--surface-glass {
  background:
    radial-gradient(
      circle at 24% 22%,
      rgba(var(--accent-rgb, 14, 122, 124), 0.34),
      transparent 58%
    ),
    linear-gradient(
      135deg,
      rgba(var(--accent-rgb, 14, 122, 124), 0.16),
      #ffffff 72%
    );
}

.choice-glyph--surface-glass::before {
  width: 20px;
  height: 14px;
  background: linear-gradient(
    135deg,
    var(--accent, #0e7a7c),
    var(--accent-bright, #0f8b8d)
  );
  border-radius: 6px;
  opacity: 0.9;
}

.choice-glyph--surface-plain {
  background: #ffffff;
}

.choice-glyph--surface-plain::before {
  width: 20px;
  height: 14px;
  background: #ffffff;
  border: 1.5px solid #cbd5e1;
  border-radius: 5px;
}

/* 动效：三条过渡 vs 单条静态 */
.choice-glyph--motion-standard::before {
  width: 24px;
  height: 4px;
  background: var(--accent);
  border-radius: 999px;
  box-shadow:
    0 -8px 0 -1px rgba(var(--accent-rgb, 14, 122, 124), 0.5),
    0 8px 0 -1px rgba(var(--accent-rgb, 14, 122, 124), 0.5);
}

.choice-glyph--motion-reduced::before {
  width: 24px;
  height: 4px;
  background: var(--accent);
  border-radius: 999px;
}

.choice-radio {
  position: relative;
  flex: none;
  width: 18px;
  height: 18px;
  margin-left: auto;
  background: #ffffff;
  border: 1.5px solid #cbd5e1;
  border-radius: 50%;
  transition:
    border-color 0.18s ease,
    background-color 0.18s ease;
}

.appearance-choice.is-selected .choice-radio {
  background: var(--accent);
  border-color: var(--accent);
}

.appearance-choice.is-selected .choice-radio::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: 6px;
  height: 6px;
  background: #ffffff;
  border-radius: 50%;
  transform: translate(-50%, -50%);
}

.choice-copy {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.choice-label {
  color: #0f172a;
  font-size: 13.5px;
  font-weight: 700;
  line-height: 1.45;
}

.choice-desc {
  color: #64748b;
  font-size: 12px;
  line-height: 1.6;
}

/* 自定义背景图片 ---------------------------------------------------------- */
.current-chip--bg.is-off {
  color: #64748b;
  background: rgba(148, 163, 184, 0.14);
  border-color: rgba(148, 163, 184, 0.24);
}

.appearance-bg-body {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(220px, 280px);
  align-items: stretch;
  gap: 14px;
  margin-top: 13px;
  min-width: 0;
}

.appearance-bg-preview {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
  min-height: 168px;
  overflow: hidden;
  background-color: rgba(248, 250, 252, 0.9);
  background-position: center;
  background-repeat: no-repeat;
  background-size: cover;
  border: 1px solid rgba(148, 163, 184, 0.26);
  border-radius: 16px;
}

.appearance-bg-preview.is-empty {
  background-image: linear-gradient(
    135deg,
    rgba(var(--accent-rgb, 14, 122, 124), 0.08),
    rgba(248, 250, 252, 0.92)
  );
  border-style: dashed;
}

.appearance-bg-preview-img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.appearance-bg-empty {
  position: relative;
  color: #64748b;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.5;
}

.appearance-bg-controls {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 10px;
  min-width: 0;
}

.appearance-bg-input {
  display: none;
}

.appearance-bg-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.appearance-bg-dim-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.appearance-bg-dim-label {
  flex: none;
  color: #334155;
  font-size: 12.5px;
  font-weight: 700;
  line-height: 1.5;
}

.appearance-bg-dim {
  flex: 1 1 auto;
  min-width: 70px;
  height: 22px;
  margin: 0;
  cursor: pointer;
  accent-color: var(--accent, #0e7a7c);
}

.appearance-bg-dim:focus-visible {
  outline: 2px solid var(--accent, #0e7a7c);
  outline-offset: 2px;
  border-radius: 6px;
}

.appearance-bg-dim-value {
  flex: none;
  min-width: 38px;
  color: var(--accent-ink, #0f5661);
  font-size: 12.5px;
  font-weight: 700;
  line-height: 1.5;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.appearance-bg-hint {
  margin: 0;
  color: #64748b;
  font-size: 12px;
  line-height: 1.6;
}

.appearance-bg-error {
  margin: 0;
  padding: 7px 10px;
  color: #b42318;
  font-size: 12.5px;
  line-height: 1.55;
  overflow-wrap: anywhere;
  background: rgba(239, 68, 68, 0.07);
  border: 1px solid rgba(220, 38, 38, 0.2);
  border-radius: 10px;
}

/* 实时预览 ---------------------------------------------------------------- */
.preview-badge {
  flex: none;
  display: inline-flex;
  align-items: center;
  padding: 4px 10px;
  color: #475569;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  white-space: nowrap;
  background: rgba(148, 163, 184, 0.14);
  border-radius: 999px;
}

.preview-badge.is-dirty {
  color: #92400e;
  background: rgba(245, 158, 11, 0.16);
}

.preview-stage {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 220px;
  gap: 16px;
  align-items: center;
  margin-top: 14px;
}

.preview-window {
  display: grid;
  gap: 11px;
  min-width: 0;
  padding: 13px 14px 14px;
  background:
    radial-gradient(
      circle at top left,
      rgba(var(--accent-rgb, 14, 122, 124), 0.12),
      transparent 44%
    ),
    linear-gradient(160deg, rgba(255, 255, 255, 0.98), rgba(248, 250, 252, 0.94));
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.16);
  border-radius: 20px;
  box-shadow: 0 10px 26px rgba(24, 54, 73, 0.06);
}

.preview-window-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.preview-window-dots {
  display: inline-flex;
  gap: 4px;
  margin-right: 2px;
}

.preview-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
}

.preview-dot--red {
  background: #fca5a5;
}

.preview-dot--amber {
  background: #fcd34d;
}

.preview-dot--green {
  background: #86efac;
}

.preview-window-title {
  color: #334155;
  font-size: 12.5px;
  font-weight: 700;
  line-height: 1.5;
}

.preview-pill {
  margin-left: auto;
  padding: 2px 9px;
  color: var(--accent-ink, #0f5661);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.55;
  white-space: nowrap;
  background: var(--accent-soft, #e6f6f4);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.14);
  border-radius: 999px;
}

.preview-chat {
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
}

.preview-bubble {
  max-width: 92%;
  padding: 8px 11px;
  font-size: 12.5px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.preview-bubble--user {
  align-self: flex-end;
  color: var(--accent-ink, #0f5661);
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.1);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.18);
  border-radius: 14px 14px 4px 14px;
}

.preview-bubble--assistant {
  align-self: flex-start;
  color: #334155;
  background: #ffffff;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 14px 14px 14px 4px;
}

.preview-bubble-name {
  display: block;
  margin-bottom: 1px;
  color: var(--accent, #0e7a7c);
  font-size: 12px;
  font-weight: 700;
}

.preview-advice {
  padding: 9px 11px 10px;
  background: var(--accent-soft, #e6f6f4);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.16);
  border-left: 3px solid var(--accent);
  border-radius: 13px;
}

.preview-advice-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.preview-tag {
  color: var(--accent-ink, #0f5661);
  font-size: 12px;
  font-weight: 700;
  line-height: 1.5;
}

.preview-score {
  color: var(--accent-ink, #0f5661);
  font-size: 16px;
  font-weight: 800;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
}

.preview-advice-copy {
  margin: 4px 0 8px;
  color: #475569;
  font-size: 12.5px;
  line-height: 1.6;
}

.preview-progress {
  height: 7px;
  overflow: hidden;
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.14);
  border-radius: 999px;
}

.preview-progress-bar {
  display: block;
  width: 80%;
  height: 100%;
  background: linear-gradient(
    90deg,
    var(--accent, #0e7a7c),
    var(--accent-bright, #0f8b8d)
  );
  border-radius: inherit;
  box-shadow: 0 4px 12px rgba(var(--accent-rgb, 14, 122, 124), 0.28);
}

.preview-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.preview-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 30px;
  padding: 5px 13px;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.5;
  border-radius: 10px;
}

.preview-button--primary {
  color: #ffffff;
  background: var(--accent, #0e7a7c);
  box-shadow: 0 8px 18px rgba(var(--accent-rgb, 14, 122, 124), 0.24);
}

.preview-button--secondary {
  color: var(--accent-ink, #0f5661);
  background: #ffffff;
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.24);
}

.preview-switch-row {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  margin-left: auto;
  color: #475569;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
}

.preview-switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 34px;
  height: 20px;
  padding: 2px;
  background: var(--accent, #0e7a7c);
  border-radius: 999px;
}

.preview-switch-knob {
  width: 16px;
  height: 16px;
  margin-left: auto;
  background: #ffffff;
  border-radius: 50%;
  box-shadow: 0 2px 5px rgba(15, 23, 42, 0.18);
}

.preview-legend {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.preview-legend li {
  display: flex;
  align-items: center;
  gap: 8px;
  color: #475569;
  font-size: 12px;
  line-height: 1.55;
}

.legend-dot {
  flex: none;
  width: 10px;
  height: 10px;
  border-radius: 50%;
}

.legend-dot--accent {
  background: var(--accent);
}

.legend-dot--soft {
  background: var(--accent-soft, #e6f6f4);
  box-shadow: inset 0 0 0 1px rgba(var(--accent-rgb, 14, 122, 124), 0.4);
}

.legend-dot--bright {
  background: var(--accent-bright);
}

.legend-dot--ink {
  background: var(--accent-ink, #0f5661);
}

/* 保存栏与反馈 ------------------------------------------------------------ */
.save-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
}

.save-status {
  display: flex;
  align-items: flex-start;
  gap: 10px;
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

.save-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.inline-feedback {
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

/* 圆角风格（round）在预览与色卡上的体现；其余由 global.css 的 data-attr 规则负责。 */
:global(html[data-radius='round']) .appearance-accent-option {
  border-radius: 24px;
}

:global(html[data-radius='round']) .accent-swatch {
  border-radius: 18px;
}

:global(html[data-radius='round']) .appearance-choice {
  border-radius: 20px;
}

:global(html[data-radius='round']) .choice-glyph {
  border-radius: 18px;
}

:global(html[data-radius='round']) .preview-window {
  border-radius: 28px;
}

:global(html[data-radius='round']) .preview-button {
  border-radius: 999px;
}

:global(html[data-radius='round']) .preview-bubble--user {
  border-radius: 22px 22px 8px 22px;
}

:global(html[data-radius='round']) .preview-bubble--assistant {
  border-radius: 22px 22px 22px 8px;
}

:global(html[data-radius='round']) .preview-advice {
  border-radius: 20px;
}

:global(html[data-radius='round']) .appearance-bg-preview {
  border-radius: 26px;
}

:global(html[data-surface='plain']) .appearance-bg-preview {
  background-color: #ffffff;
}

:global(html[data-surface='plain']) .appearance-bg-preview.is-empty {
  background-image: linear-gradient(
    135deg,
    rgba(var(--accent-rgb, 14, 122, 124), 0.06),
    #ffffff
  );
}

/* 纯白简洁（plain）在预览上的体现。 */
:global(html[data-surface='plain']) .preview-window {
  background: #ffffff;
  box-shadow: 0 6px 18px rgba(24, 54, 73, 0.05);
}

:global(html[data-surface='plain']) .preview-bubble--assistant {
  background: #f8fafc;
}

:global(html[data-surface='plain']) .appearance-accent-option,
:global(html[data-surface='plain']) .appearance-choice {
  background: #ffffff;
}

:global(html[data-surface='plain']) .appearance-choice.is-selected {
  background: var(--accent-soft, #e6f6f4);
}

@media (max-width: 1280px) {
  .accent-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}

@media (max-width: 1100px) {
  .style-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .appearance-bg-body {
    grid-template-columns: minmax(0, 1fr);
  }

  .appearance-bg-preview {
    min-height: 150px;
  }

  .preview-stage {
    grid-template-columns: minmax(0, 1fr);
  }

  .preview-legend {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 820px) {
  .accent-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 560px) {
  .accent-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .preview-legend {
    grid-template-columns: minmax(0, 1fr);
  }

  .preview-switch-row {
    margin-left: 0;
  }

  .save-actions {
    width: 100%;
  }
}
</style>
