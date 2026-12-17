/**
 * 全局外观（主题色 / 圆角 / 背景氛围 / 动效 / 自定义背景图片）与统计口径的纯函数工具。
 *
 * 约定：
 * - 外观通过 `document.documentElement` 上的 CSS 变量与 data-attr 生效：
 *   `data-accent`、`data-radius`、`data-surface`、`data-motion`、`data-bg-image`；
 * - CSS 变量：`--accent`、`--accent-hover`、`--accent-pressed`、`--accent-soft`、
 *   `--accent-ink`、`--accent-bright`、`--accent-rgb`、`--accent-bright-rgb`，
 *   以及兼容旧代码的 `--accent-deep`（= `--accent-ink`）；
 * - 自定义背景：`--app-bg-image`（`url("data:image/…")`；未设置时移除）与
 *   `--app-bg-dim`（0–0.9 的遮罩强度），只有 `data-bg-image="on"` 时才绘制背景层；
 * - 统计口径只保存 0–1 的整卷得分率（`passLine` / `excellentLine`）。
 *
 * 本文件不依赖 Pinia / Vue，可在渲染层、测试与脚本中直接复用。
 */
import type {
  AppAccentTheme,
  AppAnalyticsSettings,
  AppAppearanceSettings,
  AppMotionStyle,
  AppRadiusStyle,
  AppSettings,
  AppSettingsInput,
  AppSurfaceStyle,
} from '@preload/contracts';

export type {
  AppAccentTheme,
  AppAnalyticsSettings,
  AppAppearanceSettings,
  AppMotionStyle,
  AppRadiusStyle,
  AppSettings,
  AppSettingsInput,
  AppSurfaceStyle,
};

/** 根 App.vue / 设置页共用的外观类型别名。 */
export type Appearance = AppAppearanceSettings;

export const APPEARANCE_CHANGED_EVENT = 'neuromark:appearance-changed';

export const ACCENT_THEME_IDS: AppAccentTheme[] = [
  'teal',
  'ocean',
  'indigo',
  'rose',
  'violet',
];

export const RADIUS_STYLE_IDS: AppRadiusStyle[] = ['standard', 'round'];
export const SURFACE_STYLE_IDS: AppSurfaceStyle[] = ['glass', 'plain'];
export const MOTION_STYLE_IDS: AppMotionStyle[] = ['standard', 'reduced'];

export interface AccentPalette {
  id: AppAccentTheme;
  label: string;
  /** 主色：主按钮、链接、选中态与强调文字（白底对比度 ≥ 4.5:1）。 */
  accent: string;
  /** 主色悬停。 */
  hover: string;
  /** 主色按下。 */
  pressed: string;
  /** 浅色底：标签、选中背景、提示卡。 */
  soft: string;
  /** 深色墨色：浅底上的强调文字与小标题。 */
  ink: string;
  /** 亮色：渐变、进度条、装饰与高亮描边。 */
  bright: string;
  /** `accent` 的 "r, g, b" 三元组，用于 `rgba(var(--accent-rgb), α)`。 */
  rgb: string;
  /** `bright` 的 "r, g, b" 三元组。 */
  brightRgb: string;
  /** 色卡上的小说明。 */
  description: string;
  /** 主色与纯白的 WCAG 对比度（白字在色块上 / 色字在白底上数值相同）。 */
  contrast: number;
  /** 展示文案，例如「白字对比 5.1:1」。 */
  contrastLabel: string;
}

interface AccentSeed {
  id: AppAccentTheme;
  label: string;
  accent: string;
  hover: string;
  pressed: string;
  soft: string;
  ink: string;
  bright: string;
  rgb: string;
  brightRgb: string;
  description: string;
}

const ACCENT_SEEDS: AccentSeed[] = [
  {
    id: 'teal',
    label: '青绿',
    accent: '#0e7a7c',
    hover: '#0c6b6d',
    pressed: '#0a5c5e',
    soft: '#e6f6f4',
    ink: '#0f5661',
    bright: '#0f8b8d',
    rgb: '14, 122, 124',
    brightRgb: '15, 139, 141',
    description: '默认青绿，清爽沉稳',
  },
  {
    id: 'ocean',
    label: '海蓝',
    accent: '#1b5faa',
    hover: '#174f8e',
    pressed: '#123f72',
    soft: '#e8f1fb',
    ink: '#143d6f',
    bright: '#2f78c9',
    rgb: '27, 95, 170',
    brightRgb: '47, 120, 201',
    description: '海蓝，冷静专注',
  },
  {
    id: 'indigo',
    label: '靛青',
    accent: '#4f46e5',
    hover: '#4338ca',
    pressed: '#3730a3',
    soft: '#eef0ff',
    ink: '#312e81',
    bright: '#6d66ee',
    rgb: '79, 70, 229',
    brightRgb: '109, 102, 238',
    description: '靛青，理性克制',
  },
  {
    id: 'rose',
    label: '玫瑰',
    accent: '#b23a62',
    hover: '#992f53',
    pressed: '#7f2644',
    soft: '#fcebf1',
    ink: '#7a2442',
    bright: '#cc577c',
    rgb: '178, 58, 98',
    brightRgb: '204, 87, 124',
    description: '玫瑰，柔和醒目',
  },
  {
    id: 'violet',
    label: '紫藤',
    accent: '#6d3fc0',
    hover: '#5b33a3',
    pressed: '#4a2886',
    soft: '#f1eafb',
    ink: '#472a80',
    bright: '#8a5fd6',
    rgb: '109, 63, 192',
    brightRgb: '138, 95, 214',
    description: '紫藤，典雅灵动',
  },
];

/** 把 #rgb / #rrggbb 解析为 0–255 的 RGB 通道；非法输入返回 null。 */
function parseHexColor(hex: string): [number, number, number] | null {
  const raw = hex.trim().replace(/^#/, '');
  if (raw.length === 3) {
    const expanded = raw
      .split('')
      .map((char) => char + char)
      .join('');
    return parseHexColor(expanded);
  }
  if (raw.length !== 6 || /[^0-9a-f]/i.test(raw)) {
    return null;
  }
  return [
    Number.parseInt(raw.slice(0, 2), 16),
    Number.parseInt(raw.slice(2, 4), 16),
    Number.parseInt(raw.slice(4, 6), 16),
  ];
}

function channelLuminance(value: number): number {
  const normalized = value / 255;
  return normalized <= 0.03928
    ? normalized / 12.92
    : ((normalized + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2.x 相对亮度（0–1）。 */
export function relativeLuminance(color: string): number {
  const rgb = parseHexColor(color);
  if (!rgb) {
    return 0;
  }
  return (
    0.2126 * channelLuminance(rgb[0]) +
    0.7152 * channelLuminance(rgb[1]) +
    0.0722 * channelLuminance(rgb[2])
  );
}

/** WCAG 2.x 对比度，返回 1–21。 */
export function contrastRatio(foreground: string, background: string): number {
  const fg = relativeLuminance(foreground);
  const bg = relativeLuminance(background);
  const lighter = Math.max(fg, bg);
  const darker = Math.min(fg, bg);
  return (lighter + 0.05) / (darker + 0.05);
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function buildPalette(seed: AccentSeed): AccentPalette {
  const contrast = roundTo(contrastRatio(seed.accent, '#ffffff'), 2);
  return {
    ...seed,
    contrast,
    contrastLabel: `白字对比 ${contrast.toFixed(1)}:1`,
  };
}

/** 5 套主题色（顺序即设置页展示顺序，默认第一套 teal）。 */
export const ACCENT_PALETTES: AccentPalette[] = ACCENT_SEEDS.map(buildPalette);

const ACCENT_PALETTE_MAP = new Map<AppAccentTheme, AccentPalette>(
  ACCENT_PALETTES.map((palette) => [palette.id, palette]),
);

/** 自定义背景图片：data URL 最大长度（与主进程 appSettingsService 保持一致）。 */
export const MAX_BACKGROUND_IMAGE_CHARS = 3_000_000;
/** 背景遮罩强度范围（0 = 原图，0.9 = 近乎纯色柔光）。 */
export const BACKGROUND_DIM_MIN = 0;
export const BACKGROUND_DIM_MAX = 0.9;
export const DEFAULT_BACKGROUND_DIM = 0.35;

export const APPEARANCE_DEFAULTS: AppAppearanceSettings = {
  accent: 'teal',
  radius: 'standard',
  surface: 'glass',
  motion: 'standard',
  backgroundImage: '',
  backgroundDim: DEFAULT_BACKGROUND_DIM,
};

export const ANALYTICS_DEFAULTS: AppAnalyticsSettings = {
  passLine: 0.6,
  excellentLine: 0.85,
};

export const DEFAULT_APP_SETTINGS: AppSettings = {
  appearance: { ...APPEARANCE_DEFAULTS },
  analytics: { ...ANALYTICS_DEFAULTS },
  updatedAt: null,
};

export function cloneAppSettings(settings: AppSettings): AppSettings {
  return {
    appearance: { ...settings.appearance },
    analytics: { ...settings.analytics },
    updatedAt: settings.updatedAt ?? null,
  };
}

export function isAccentTheme(value: unknown): value is AppAccentTheme {
  return (
    typeof value === 'string' &&
    (ACCENT_THEME_IDS as string[]).includes(value)
  );
}

export function isRadiusStyle(value: unknown): value is AppRadiusStyle {
  return (
    typeof value === 'string' && (RADIUS_STYLE_IDS as string[]).includes(value)
  );
}

export function isSurfaceStyle(value: unknown): value is AppSurfaceStyle {
  return (
    typeof value === 'string' &&
    (SURFACE_STYLE_IDS as string[]).includes(value)
  );
}

export function isMotionStyle(value: unknown): value is AppMotionStyle {
  return (
    typeof value === 'string' && (MOTION_STYLE_IDS as string[]).includes(value)
  );
}

/** 取主题色色板；未知 / 空值回退到默认青绿。 */
export function accentPaletteOf(
  accent: AppAccentTheme | string | null | undefined,
): AccentPalette {
  const id = isAccentTheme(accent) ? accent : APPEARANCE_DEFAULTS.accent;
  return ACCENT_PALETTE_MAP.get(id) ?? ACCENT_PALETTES[0];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function clampRatio(value: unknown, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return fallback;
  }
  return roundTo(Math.min(1, Math.max(0, num)), 3);
}

/**
 * 规范化自定义背景图片：只接受 `data:image/` 开头的 data URL，且长度不超过
 * 3,000,000 字符（与主进程一致）；非法 / 超限一律视为未设置（空串）。
 * 该值会被写入 `url("…")`：额外拒绝引号、括号、反斜杠与空白，避免样式注入。
 */
function backgroundImageValue(value: unknown): string {
  if (typeof value !== 'string') {
    return '';
  }
  const trimmed = value.trim();
  if (!trimmed.startsWith('data:image/')) {
    return '';
  }
  if (trimmed.length > MAX_BACKGROUND_IMAGE_CHARS) {
    return '';
  }
  if (/["'()\\\s]/.test(trimmed)) {
    return '';
  }
  return trimmed;
}

/** 背景遮罩强度：夹在 0–0.9，保留两位小数；非法值回退到 fallback。 */
function backgroundDimValue(value: unknown, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return fallback;
  }
  return roundTo(
    Math.min(BACKGROUND_DIM_MAX, Math.max(BACKGROUND_DIM_MIN, num)),
    2,
  );
}

/** 合并并校验外观设置；未知字段 / 非法值回退到 base。 */
export function normalizeAppearance(
  input: unknown,
  base: AppAppearanceSettings = APPEARANCE_DEFAULTS,
): AppAppearanceSettings {
  const raw = asRecord(input);
  return {
    accent: isAccentTheme(raw.accent) ? raw.accent : base.accent,
    radius: isRadiusStyle(raw.radius) ? raw.radius : base.radius,
    surface: isSurfaceStyle(raw.surface) ? raw.surface : base.surface,
    motion: isMotionStyle(raw.motion) ? raw.motion : base.motion,
    // 与主进程一致：显式传空串 = 清除背景；字段缺失才沿用 base。
    backgroundImage:
      raw.backgroundImage === undefined
        ? base.backgroundImage
        : backgroundImageValue(raw.backgroundImage),
    backgroundDim: backgroundDimValue(raw.backgroundDim, base.backgroundDim),
  };
}

/**
 * 合并统计口径；非法值 / 及格线不低于优秀线时保留 base，
 * 避免把坏口径应用到学情分析。
 */
export function normalizeAnalytics(
  input: unknown,
  base: AppAnalyticsSettings = ANALYTICS_DEFAULTS,
): AppAnalyticsSettings {
  const raw = asRecord(input);
  const passLine = clampRatio(raw.passLine, base.passLine);
  const excellentLine = clampRatio(raw.excellentLine, base.excellentLine);
  if (!(passLine < excellentLine)) {
    return { passLine: base.passLine, excellentLine: base.excellentLine };
  }
  return { passLine, excellentLine };
}

/** 合并服务端返回的 AppSettings 与默认值 / 旧值；永不抛错。 */
export function normalizeAppSettings(
  input: unknown,
  base: AppSettings = DEFAULT_APP_SETTINGS,
): AppSettings {
  const raw = asRecord(input);
  const updatedAt =
    typeof raw.updatedAt === 'string' && raw.updatedAt.trim()
      ? raw.updatedAt
      : null;
  return {
    appearance: normalizeAppearance(raw.appearance, base.appearance),
    analytics: normalizeAnalytics(raw.analytics, base.analytics),
    updatedAt,
  };
}

export function isValidAppearance(value: unknown): value is AppAppearanceSettings {
  const raw = asRecord(value);
  return (
    isAccentTheme(raw.accent) &&
    isRadiusStyle(raw.radius) &&
    isSurfaceStyle(raw.surface) &&
    isMotionStyle(raw.motion) &&
    typeof raw.backgroundImage === 'string' &&
    backgroundImageValue(raw.backgroundImage) === raw.backgroundImage.trim() &&
    typeof raw.backgroundDim === 'number' &&
    Number.isFinite(raw.backgroundDim) &&
    raw.backgroundDim >= BACKGROUND_DIM_MIN &&
    raw.backgroundDim <= BACKGROUND_DIM_MAX
  );
}

/** 0 ≤ passLine < excellentLine ≤ 1。 */
export function isValidAnalytics(value: unknown): value is AppAnalyticsSettings {
  const raw = asRecord(value);
  const passLine = raw.passLine;
  const excellentLine = raw.excellentLine;
  if (
    typeof passLine !== 'number' ||
    typeof excellentLine !== 'number' ||
    !Number.isFinite(passLine) ||
    !Number.isFinite(excellentLine)
  ) {
    return false;
  }
  return passLine >= 0 && excellentLine <= 1 && passLine < excellentLine;
}

export function sameAppearance(
  a: AppAppearanceSettings | null | undefined,
  b: AppAppearanceSettings | null | undefined,
): boolean {
  if (!a || !b) {
    return false;
  }
  return (
    a.accent === b.accent &&
    a.radius === b.radius &&
    a.surface === b.surface &&
    a.motion === b.motion &&
    a.backgroundImage === b.backgroundImage &&
    Math.abs(a.backgroundDim - b.backgroundDim) < 1e-9
  );
}

export function sameAnalytics(
  a: AppAnalyticsSettings | null | undefined,
  b: AppAnalyticsSettings | null | undefined,
): boolean {
  if (!a || !b) {
    return false;
  }
  return (
    Math.abs(a.passLine - b.passLine) < 1e-9 &&
    Math.abs(a.excellentLine - b.excellentLine) < 1e-9
  );
}

/** 0–1 的得分率 → 展示百分比，例如 0.6 → "60%"，0.605 → "60.5%"。 */
export function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio)) {
    return '—';
  }
  const percent = Math.round(ratio * 1000) / 10;
  return `${percent}%`;
}

/**
 * 把外观写到根元素：CSS 变量 + data-attr + dataset。
 * 仅在浏览器环境执行；返回实际应用到的色板。
 */
export function applyAppearanceToDocument(
  appearance: AppAppearanceSettings,
): AccentPalette {
  const normalized = normalizeAppearance(appearance);
  const palette = accentPaletteOf(normalized.accent);
  if (typeof document === 'undefined' || !document.documentElement) {
    return palette;
  }
  const root = document.documentElement;
  const style = root.style;
  style.setProperty('--accent', palette.accent);
  style.setProperty('--accent-hover', palette.hover);
  style.setProperty('--accent-pressed', palette.pressed);
  style.setProperty('--accent-soft', palette.soft);
  style.setProperty('--accent-ink', palette.ink);
  style.setProperty('--accent-bright', palette.bright);
  style.setProperty('--accent-rgb', palette.rgb);
  style.setProperty('--accent-bright-rgb', palette.brightRgb);
  // 兼容旧代码里对 --accent-deep 的引用（原 #0f5661）。
  style.setProperty('--accent-deep', palette.ink);
  root.dataset.accent = palette.id;
  root.dataset.radius = normalized.radius;
  root.dataset.surface = normalized.surface;
  root.dataset.motion = normalized.motion;
  // 自定义背景图片：data URL 很大，直接作为 CSS 变量值写入（url("…")）；无图时移除变量。
  if (normalized.backgroundImage) {
    style.setProperty(
      '--app-bg-image',
      `url("${normalized.backgroundImage}")`,
    );
  } else {
    style.removeProperty('--app-bg-image');
  }
  style.setProperty('--app-bg-dim', String(normalized.backgroundDim));
  root.dataset.bgImage = normalized.backgroundImage ? 'on' : 'off';
  return palette;
}

/**
 * 通知已挂载的图表等订阅者：外观已变化，需要按新 CSS 变量重绘。
 * 监听方示例：
 * `window.addEventListener('neuromark:appearance-changed', () => chart.resize())`。
 */
export function notifyAppearanceChanged(appearance: AppAppearanceSettings): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') {
    return;
  }
  try {
    window.dispatchEvent(
      new CustomEvent(APPEARANCE_CHANGED_EVENT, {
        detail: { ...appearance },
      }),
    );
  } catch {
    // 非浏览器 / 受限环境下忽略事件派发失败。
  }
}

/** 同时应用 CSS 变量并通知订阅者；供 store 与页面复用。 */
export function applyAppearance(
  appearance: AppAppearanceSettings,
): AccentPalette {
  const normalized = normalizeAppearance(appearance);
  const palette = applyAppearanceToDocument(normalized);
  notifyAppearanceChanged(normalized);
  return palette;
}

/** 只读校验 + 归一化提示：给设置页的表单草稿用。 */
export function normalizeDraftAppearance(
  input: unknown,
): AppAppearanceSettings {
  return normalizeAppearance(input, APPEARANCE_DEFAULTS);
}
