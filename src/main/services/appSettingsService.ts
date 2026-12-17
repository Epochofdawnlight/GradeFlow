import { eq } from 'drizzle-orm';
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
import { getDatabase } from '@main/database/client';
import { appSettingsTable } from '@main/database/schema';

const GLOBAL_KEY = 'global';

export const ACCENT_THEMES: AppAccentTheme[] = [
  'teal',
  'ocean',
  'indigo',
  'rose',
  'violet',
];
const RADIUS_STYLES: AppRadiusStyle[] = ['standard', 'round'];
const SURFACE_STYLES: AppSurfaceStyle[] = ['glass', 'plain'];
const MOTION_STYLES: AppMotionStyle[] = ['standard', 'reduced'];

export const DEFAULT_APP_APPEARANCE: AppAppearanceSettings = {
  accent: 'teal',
  radius: 'standard',
  surface: 'glass',
  motion: 'standard',
  backgroundImage: '',
  backgroundDim: 0.35,
};

const MAX_BACKGROUND_IMAGE_CHARS = 3_000_000;

function backgroundImageValue(value: unknown): string {
  if (typeof value !== 'string') {
    return '';
  }
  const trimmed = value.trim();
  if (!trimmed.startsWith('data:image/')) {
    return '';
  }
  return trimmed.length <= MAX_BACKGROUND_IMAGE_CHARS ? trimmed : '';
}

function backgroundDimValue(value: unknown, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return fallback;
  }
  return Math.min(0.9, Math.max(0, Math.round(num * 100) / 100));
}

export const DEFAULT_APP_ANALYTICS: AppAnalyticsSettings = {
  passLine: 0.6,
  excellentLine: 0.85,
};

interface StoredAppSettings {
  appearance?: Partial<AppAppearanceSettings>;
  analytics?: Partial<AppAnalyticsSettings>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function ratio(value: unknown, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(1, Math.max(0, Math.round(num * 1000) / 1000));
}

function normalizeAppearance(
  input: Partial<AppAppearanceSettings> | undefined,
  base: AppAppearanceSettings = DEFAULT_APP_APPEARANCE,
): AppAppearanceSettings {
  const raw = asRecord(input);
  return {
    accent: ACCENT_THEMES.includes(raw.accent as AppAccentTheme)
      ? (raw.accent as AppAccentTheme)
      : base.accent,
    radius: RADIUS_STYLES.includes(raw.radius as AppRadiusStyle)
      ? (raw.radius as AppRadiusStyle)
      : base.radius,
    surface: SURFACE_STYLES.includes(raw.surface as AppSurfaceStyle)
      ? (raw.surface as AppSurfaceStyle)
      : base.surface,
    motion: MOTION_STYLES.includes(raw.motion as AppMotionStyle)
      ? (raw.motion as AppMotionStyle)
      : base.motion,
    backgroundImage:
      raw.backgroundImage === undefined
        ? base.backgroundImage
        : backgroundImageValue(raw.backgroundImage),
    backgroundDim: backgroundDimValue(raw.backgroundDim, base.backgroundDim),
  };
}

function normalizeAnalytics(
  input: Partial<AppAnalyticsSettings> | undefined,
  base: AppAnalyticsSettings = DEFAULT_APP_ANALYTICS,
): AppAnalyticsSettings {
  const raw = asRecord(input);
  const passLine = ratio(raw.passLine, base.passLine);
  const excellentLine = ratio(raw.excellentLine, base.excellentLine);
  return { passLine, excellentLine };
}

/** 保存时的显式校验：及格线必须低于优秀线。 */
function validateAnalytics(next: AppAnalyticsSettings): AppAnalyticsSettings {
  if (!(next.passLine >= 0 && next.passLine <= 1)) {
    throw new Error('及格线需在 0%–100% 之间。');
  }
  if (!(next.excellentLine >= 0 && next.excellentLine <= 1)) {
    throw new Error('优秀线需在 0%–100% 之间。');
  }
  if (next.passLine >= next.excellentLine) {
    throw new Error('优秀线必须高于及格线。');
  }
  return next;
}

export function defaultAppSettings(): AppSettings {
  return {
    appearance: { ...DEFAULT_APP_APPEARANCE },
    analytics: { ...DEFAULT_APP_ANALYTICS },
    updatedAt: null,
  };
}

export function getAppSettings(): AppSettings {
  try {
    const row = getDatabase()
      .select()
      .from(appSettingsTable)
      .where(eq(appSettingsTable.key, GLOBAL_KEY))
      .get();
    if (!row) {
      return defaultAppSettings();
    }
    const stored = asRecord(JSON.parse(row.valueJson) as unknown);
    const appearance = normalizeAppearance(
      asRecord(stored.appearance) as Partial<AppAppearanceSettings>,
    );
    let analytics = normalizeAnalytics(
      asRecord(stored.analytics) as Partial<AppAnalyticsSettings>,
    );
    if (analytics.excellentLine <= analytics.passLine) {
      analytics = { ...DEFAULT_APP_ANALYTICS };
    }
    return {
      appearance,
      analytics,
      updatedAt: row.updatedAt,
    };
  } catch {
    return defaultAppSettings();
  }
}

export function saveAppSettings(input: AppSettingsInput): AppSettings {
  const current = getAppSettings();
  const raw = asRecord(input);
  const appearance = normalizeAppearance(
    asRecord(raw.appearance) as Partial<AppAppearanceSettings>,
    current.appearance,
  );
  const analytics = validateAnalytics(
    normalizeAnalytics(
      asRecord(raw.analytics) as Partial<AppAnalyticsSettings>,
      current.analytics,
    ),
  );
  const db = getDatabase();
  const now = new Date().toISOString();
  const valueJson = JSON.stringify({ appearance, analytics });
  const existing = db
    .select()
    .from(appSettingsTable)
    .where(eq(appSettingsTable.key, GLOBAL_KEY))
    .get();
  if (existing) {
    db.update(appSettingsTable)
      .set({ valueJson, updatedAt: now })
      .where(eq(appSettingsTable.key, GLOBAL_KEY))
      .run();
  } else {
    db.insert(appSettingsTable)
      .values({ key: GLOBAL_KEY, valueJson, updatedAt: now })
      .run();
  }
  return {
    appearance,
    analytics,
    updatedAt: now,
  };
}

/**
 * 统计口径（全局，兼容保留）：Round 9 起学情分析改读项目级
 * `project.settings.analytics`（项目设置 → 统计口径），本函数仅保留读写兼容；
 * 不再影响任何项目的学情统计。
 */
export function getGlobalAnalyticsThresholds(): AppAnalyticsSettings {
  return getAppSettings().analytics;
}
