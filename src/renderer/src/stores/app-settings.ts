import { defineStore } from 'pinia';
import type {
  AppAnalyticsSettings,
  AppAppearanceSettings,
  AppSettings,
  AppSettingsInput,
} from '@preload/contracts';
import {
  APPEARANCE_DEFAULTS,
  DEFAULT_APP_SETTINGS,
  accentPaletteOf,
  applyAppearance,
  cloneAppSettings,
  normalizeAppearance,
  normalizeAppSettings,
  sameAppearance,
  type AccentPalette,
  type Appearance,
} from '@/utils/appearance';

export type {
  AppAnalyticsSettings,
  AppAppearanceSettings,
  AppSettings,
  AppSettingsInput,
  Appearance,
};

/** 把 Electron / IPC 的错误前缀去掉，留下给用户看的中文提示。 */
export function describeAppSettingsError(
  error: unknown,
  fallback: string,
): string {
  let message = '';
  if (error instanceof Error) {
    message = error.message;
  } else if (typeof error === 'string') {
    message = error;
  }
  message = message
    .replace(/^Error invoking remote method '[^']+':\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim();
  return message || fallback;
}

/**
 * 全局设置 store。
 *
 * - `settings` 永远是已持久化的值（saveSettings 返回值合并后的结果）；
 * - `previewAppearance` 是尚未保存的外观预览（选择色卡 / 风格时即时生效）；
 * - `appearance` / `accentPalette` 返回“当前生效”的外观，因此 App.vue 的
 *   Naive themeOverrides 会跟随预览实时变化；`settings.appearance` 仍是已保存基线；
 * - `load()` 不抛错（失败保留默认并记录 `error`）；`save()` 失败会抛给调用方提示。
 */
export const useAppSettingsStore = defineStore('app-settings', {
  state: () => ({
    settings: cloneAppSettings(DEFAULT_APP_SETTINGS),
    /** 仅本地预览、尚未保存的外观；null 表示没有未保存预览。 */
    previewAppearance: null as AppAppearanceSettings | null,
    loaded: false,
    loading: false,
    saving: false,
    error: null as string | null,
  }),
  getters: {
    /** 当前生效的外观（预览优先，否则为已保存值）。 */
    appearance(state): AppAppearanceSettings {
      return state.previewAppearance ?? state.settings.appearance;
    },
    /** 已保存的统计口径。 */
    analytics(state): AppAnalyticsSettings {
      return state.settings.analytics;
    },
    /** 当前生效外观对应的主题色色板（App.vue 用它生成 Naive themeOverrides）。 */
    accentPalette(state): AccentPalette {
      return accentPaletteOf(
        (state.previewAppearance ?? state.settings.appearance).accent,
      );
    },
    /** 已保存的外观基线（设置页判断脏状态用）。 */
    persistedAppearance(state): AppAppearanceSettings {
      return state.settings.appearance;
    },
    /** 是否存在“预览中但尚未保存”的外观更改。 */
    hasUnsavedPreview(state): boolean {
      return (
        state.previewAppearance != null &&
        !sameAppearance(state.previewAppearance, state.settings.appearance)
      );
    },
  },
  actions: {
    applyCurrentAppearance() {
      applyAppearance(this.appearance);
    },

    /**
     * 读取全局设置 → 合并默认值 → 应用到文档。
     * 失败时不抛错：保留当前（首次为默认）设置并记录 `error`，供页面显示重试。
     */
    async load(force = false): Promise<AppSettings> {
      if (this.loaded && !force) {
        this.applyCurrentAppearance();
        return this.settings;
      }
      this.loading = true;
      this.error = null;
      try {
        const remote = await window.neuromark.app.getSettings();
        this.settings = normalizeAppSettings(remote, DEFAULT_APP_SETTINGS);
        this.previewAppearance = null;
        this.loaded = true;
        this.applyCurrentAppearance();
        return this.settings;
      } catch (error) {
        this.error = describeAppSettingsError(
          error,
          '读取全局设置失败，已使用默认外观与口径。',
        );
        if (!this.loaded) {
          this.settings = cloneAppSettings(DEFAULT_APP_SETTINGS);
          this.previewAppearance = null;
        }
        this.applyCurrentAppearance();
        return this.settings;
      } finally {
        this.loading = false;
      }
    },

    /**
     * 保存设置：把返回值合并进 `settings` 并应用到文档。
     * 失败时保留当前预览与已保存设置，记录 `error` 并把可读错误抛给组件。
     */
    async save(input: AppSettingsInput): Promise<AppSettings> {
      this.saving = true;
      this.error = null;
      try {
        const saved = await window.neuromark.app.saveSettings(input);
        this.settings = normalizeAppSettings(saved, this.settings);
        this.loaded = true;
        if (input.appearance) {
          // 外观已持久化，清掉预览；生效值 = 服务端返回的已保存值。
          this.previewAppearance = null;
        }
        this.applyCurrentAppearance();
        return this.settings;
      } catch (error) {
        const message = describeAppSettingsError(
          error,
          '保存全局设置失败，请稍后重试。',
        );
        this.error = message;
        throw new Error(message);
      } finally {
        this.saving = false;
      }
    },

    async saveAppearance(
      appearance: AppAppearanceSettings,
    ): Promise<AppSettings> {
      return this.save({ appearance: { ...appearance } });
    },

    async saveAnalytics(analytics: AppAnalyticsSettings): Promise<AppSettings> {
      return this.save({ analytics: { ...analytics } });
    },

    /**
     * 仅本地即时预览外观（不写入数据库，不改 `settings`）：
     * 写入 CSS 变量 + data-attr，并触发 `neuromark:appearance-changed`。
     */
    applyPreview(appearance: AppAppearanceSettings): AppAppearanceSettings {
      const normalized = normalizeAppearance(
        appearance,
        this.settings.appearance,
      );
      this.previewAppearance = normalized;
      applyAppearance(normalized);
      return normalized;
    },

    /**
     * 恢复默认外观并立即应用预览（不自动保存，由页面决定调用 `saveAppearance`）。
     */
    resetAppearance(): AppAppearanceSettings {
      const defaults: AppAppearanceSettings = { ...APPEARANCE_DEFAULTS };
      this.applyPreview(defaults);
      return defaults;
    },

    /** 放弃未保存的外观预览，把文档恢复为已保存外观（离开设置页时调用）。 */
    clearPreview(): boolean {
      const hadPreview = this.previewAppearance != null;
      this.previewAppearance = null;
      applyAppearance(this.settings.appearance);
      return hadPreview;
    },

    /** 重置内存状态（测试 / 调试用）。 */
    reset() {
      this.settings = cloneAppSettings(DEFAULT_APP_SETTINGS);
      this.previewAppearance = null;
      this.loaded = false;
      this.loading = false;
      this.saving = false;
      this.error = null;
      applyAppearance(this.settings.appearance);
    },
  },
});
