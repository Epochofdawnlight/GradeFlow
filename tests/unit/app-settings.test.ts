import { beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '@main/database/schema';
import { ensureAppSettingsSchema } from '@main/database/appSettingsSchema';

const { state } = vi.hoisted(() => ({
  state: { db: null as any },
}));

vi.mock('@main/database/client', () => ({
  getDatabase: () => state.db,
}));

import {
  DEFAULT_APP_ANALYTICS,
  DEFAULT_APP_APPEARANCE,
  getAppSettings,
  getGlobalAnalyticsThresholds,
  saveAppSettings,
} from '@main/services/appSettingsService';

function createContext() {
  const connection = new Database(':memory:');
  ensureAppSettingsSchema(connection);
  const db = drizzle(connection, { schema });
  state.db = db;
  return { connection, db };
}

describe('global app settings', () => {
  beforeEach(() => {
    createContext();
  });

  it('returns defaults before anything is saved', () => {
    const settings = getAppSettings();
    expect(settings.appearance).toEqual(DEFAULT_APP_APPEARANCE);
    expect(settings.analytics).toEqual(DEFAULT_APP_ANALYTICS);
    expect(settings.updatedAt).toBeNull();
  });

  it('persists appearance changes and keeps untouched fields', () => {
    const saved = saveAppSettings({
      appearance: { accent: 'ocean', radius: 'round' },
    });
    expect(saved.appearance).toEqual({
      accent: 'ocean',
      radius: 'round',
      surface: 'glass',
      motion: 'standard',
      backgroundImage: '',
      backgroundDim: 0.35,
    });
    expect(saved.analytics).toEqual(DEFAULT_APP_ANALYTICS);
    expect(saved.updatedAt).toBeTruthy();

    const next = saveAppSettings({ appearance: { surface: 'plain' } });
    expect(next.appearance.accent).toBe('ocean');
    expect(next.appearance.radius).toBe('round');
    expect(next.appearance.surface).toBe('plain');
  });

  it('falls back to the previous value for unknown appearance options', () => {
    saveAppSettings({ appearance: { accent: 'violet', motion: 'reduced' } });
    const next = saveAppSettings({
      appearance: { accent: 'neon' as never, motion: 'warp' as never },
    });
    expect(next.appearance.accent).toBe('violet');
    expect(next.appearance.motion).toBe('reduced');
  });

  // Round 9：统计口径已改为项目级（project.settings.analytics，见
  // tests/unit/wenyan-analytics-thresholds.test.ts）。全局 analytics 仅保留
  // 读写兼容（旧数据 / 旧设置项不丢），不再影响学情分析。
  it('keeps saving global analytics thresholds for backwards compatibility', () => {
    const saved = saveAppSettings({
      analytics: { passLine: 0.7, excellentLine: 0.9 },
    });
    expect(saved.analytics).toEqual({ passLine: 0.7, excellentLine: 0.9 });
    expect(getGlobalAnalyticsThresholds()).toEqual({
      passLine: 0.7,
      excellentLine: 0.9,
    });
    // Saving appearance alone must not reset the thresholds.
    saveAppSettings({ appearance: { accent: 'rose' } });
    expect(getGlobalAnalyticsThresholds()).toEqual({
      passLine: 0.7,
      excellentLine: 0.9,
    });
  });

  it('rejects an excellent line that is not above the pass line', () => {
    expect(() =>
      saveAppSettings({ analytics: { passLine: 0.8, excellentLine: 0.8 } }),
    ).toThrow(/优秀线/);
    expect(() =>
      saveAppSettings({ analytics: { passLine: 0.9, excellentLine: 0.75 } }),
    ).toThrow(/优秀线/);
    expect(getAppSettings().analytics).toEqual(DEFAULT_APP_ANALYTICS);
  });

  it('clamps fractional percentages into 0..1', () => {
    const saved = saveAppSettings({
      analytics: { passLine: 0.5004, excellentLine: 0.8996 },
    });
    expect(saved.analytics).toEqual({ passLine: 0.5, excellentLine: 0.9 });
  });

  it('returns defaults when the stored row is corrupt', () => {
    state.db.$client
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at) VALUES ('global', ?, ?)`,
      )
      .run('{not json', new Date().toISOString());
    const settings = getAppSettings();
    expect(settings.appearance).toEqual(DEFAULT_APP_APPEARANCE);
    expect(settings.analytics).toEqual(DEFAULT_APP_ANALYTICS);
  });

  it('persists a custom background image and clamps its dim', () => {
    const image = 'data:image/jpeg;base64,AAAA';
    const saved = saveAppSettings({
      appearance: { backgroundImage: image, backgroundDim: 0.62 },
    });
    expect(saved.appearance.backgroundImage).toBe(image);
    expect(saved.appearance.backgroundDim).toBe(0.62);
    expect(getAppSettings().appearance.backgroundImage).toBe(image);

    const clamped = saveAppSettings({
      appearance: { backgroundDim: 9 },
    });
    expect(clamped.appearance.backgroundDim).toBe(0.9);
    // Saving without backgroundImage keeps the saved image.
    expect(clamped.appearance.backgroundImage).toBe(image);
  });

  it('rejects non-image / oversized background values and clears with empty string', () => {
    const saved = saveAppSettings({
      appearance: { backgroundImage: 'https://example.com/bg.png' },
    });
    expect(saved.appearance.backgroundImage).toBe('');
    const huge = `data:image/png;base64,${'A'.repeat(3_000_010)}`;
    expect(
      saveAppSettings({ appearance: { backgroundImage: huge } }).appearance
        .backgroundImage,
    ).toBe('');
    const image = 'data:image/png;base64,AAAA';
    saveAppSettings({ appearance: { backgroundImage: image } });
    expect(
      saveAppSettings({ appearance: { backgroundImage: '' } }).appearance
        .backgroundImage,
    ).toBe('');
  });

  it('fills background defaults for legacy stored appearance rows', () => {
    state.db.$client
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at) VALUES ('global', ?, ?)`,
      )
      .run(
        JSON.stringify({ appearance: { accent: 'rose' }, analytics: {} }),
        new Date().toISOString(),
      );
    const settings = getAppSettings();
    expect(settings.appearance.accent).toBe('rose');
    expect(settings.appearance.backgroundImage).toBe('');
    expect(settings.appearance.backgroundDim).toBe(0.35);
  });

  it('resets invalid stored analytics so analytics never divide by a bad line', () => {
    state.db.$client
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at) VALUES ('global', ?, ?)`,
      )
      .run(
        JSON.stringify({
          appearance: { accent: 'indigo' },
          analytics: { passLine: 0.9, excellentLine: 0.8 },
        }),
        new Date().toISOString(),
      );
    const settings = getAppSettings();
    expect(settings.appearance.accent).toBe('indigo');
    expect(settings.analytics).toEqual(DEFAULT_APP_ANALYTICS);
  });
});
