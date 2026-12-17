<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { NConfigProvider, NDialogProvider, NMessageProvider, zhCN, dateZhCN } from 'naive-ui';
import { RouterView } from 'vue-router';
import AppShell from './layouts/AppShell.vue';
import { useAppSettingsStore } from './stores/app-settings';
import { useModelsStore } from './stores/models';
import { useProjectsStore } from './stores/projects';
import { accentPaletteOf } from './utils/appearance';

const appSettingsStore = useAppSettingsStore();
const modelsStore = useModelsStore();
const projectsStore = useProjectsStore();

const themeOverrides = computed(() => {
  const palette =
    appSettingsStore.accentPalette ??
    accentPaletteOf(appSettingsStore.appearance?.accent ?? 'teal');
  const roundRadius = appSettingsStore.appearance?.radius === 'round';
  return {
    common: {
      primaryColor: palette.accent,
      primaryColorHover: palette.hover,
      primaryColorPressed: palette.pressed,
      primaryColorSuppl: palette.bright,
      borderRadius: roundRadius ? '22px' : '18px',
      fontFamily:
        '"PingFang SC", "Noto Sans SC", "Microsoft YaHei", "Segoe UI", sans-serif',
    },
  };
});

onMounted(async () => {
  await Promise.all([
    appSettingsStore.load().catch(() => undefined),
    modelsStore.bootstrap(),
    projectsStore.bootstrap(),
  ]);
});
</script>

<template>
  <n-config-provider
    :locale="zhCN"
    :date-locale="dateZhCN"
    :theme-overrides="themeOverrides"
  >
    <n-dialog-provider>
      <n-message-provider>
        <AppShell>
          <RouterView />
        </AppShell>
      </n-message-provider>
    </n-dialog-provider>
  </n-config-provider>
</template>
