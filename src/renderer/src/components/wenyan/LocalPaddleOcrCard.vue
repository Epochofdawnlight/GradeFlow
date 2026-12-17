<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  NAlert,
  NButton,
  NInputNumber,
  NProgress,
  NSelect,
  NSpace,
  NTag,
  useMessage,
} from 'naive-ui';
import type {
  LocalOcrDownloadProgress,
  LocalOcrStatus,
} from '@preload/contracts';

const props = defineProps<{
  compact?: boolean;
}>();

const message = useMessage();
const status = ref<LocalOcrStatus | null>(null);
const loading = ref(false);
const busyAction = ref('');
const progress = ref<LocalOcrDownloadProgress | null>(null);
let unsubscribeProgress: (() => void) | null = null;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

const isDownloading = computed(() => Boolean(progress.value?.active));

const statusBadge = computed(() => {
  if (!status.value) return { type: 'default' as const, text: '检测中...' };
  if (isDownloading.value) return { type: 'info' as const, text: '下载中' };
  if (status.value.ready) {
    return status.value.running
      ? { type: 'success' as const, text: `运行中 (${status.value.activeDevice || '本地'})` }
      : { type: 'success' as const, text: '已就绪（按需懒启动）' };
  }
  if (status.value.runtimeInstalled && !status.value.modelInstalled) {
    return { type: 'warning' as const, text: '待下载模型权重' };
  }
  if (!status.value.runtimeInstalled && status.value.modelInstalled) {
    return { type: 'warning' as const, text: '待下载 llama.cpp 引擎' };
  }
  return { type: 'warning' as const, text: '未安装（按需下载）' };
});

const deviceModeOptions = [
  { label: '自动选择（优先独显，显存不足回退 CPU）', value: 'auto' },
  { label: '仅 CPU（0 独显占用，适合与本地大模型并发）', value: 'cpu' },
  { label: '指定 Vulkan 显卡', value: 'vulkan' },
];

const vulkanDeviceOptions = computed(() =>
  (status.value?.devices ?? []).map((d) => ({
    label: `${d.id}: ${d.name}（空闲 ${(d.freeMiB / 1024).toFixed(1)} / ${(d.totalMiB / 1024).toFixed(1)} GB${d.isIntegrated ? ' · 核显' : ''}）`,
    value: d.id,
  })),
);

async function refreshStatus(includeDevices = true): Promise<void> {
  if (!window.neuromark?.wenyan?.getLocalOcrStatus) return;
  loading.value = true;
  try {
    const next = await window.neuromark.wenyan.getLocalOcrStatus(includeDevices);
    status.value = next;
    if (next.download) {
      progress.value = next.download;
    }
  } catch (err: any) {
    message.error(err?.message || '获取本地 PaddleOCR 状态失败');
  } finally {
    loading.value = false;
  }
}

async function startDownload(target: 'all' | 'runtime' | 'model'): Promise<void> {
  if (!window.neuromark?.wenyan?.downloadLocalOcr) return;
  busyAction.value = `download-${target}`;
  try {
    const next = await window.neuromark.wenyan.downloadLocalOcr(target);
    status.value = next;
    progress.value = next.download;
    message.success('本地 PaddleOCR-VL-1.8 组件下载并校验完成。');
  } catch (err: any) {
    const msg = err?.message || '下载失败';
    if (msg.includes('取消')) {
      message.info(msg);
    } else {
      message.error(msg);
    }
    await refreshStatus(false);
  } finally {
    busyAction.value = '';
  }
}

async function cancelDownload(): Promise<void> {
  if (!window.neuromark?.wenyan?.cancelLocalOcrDownload) return;
  try {
    await window.neuromark.wenyan.cancelLocalOcrDownload();
  } catch {
    // ignore
  }
}

async function importRuntime(): Promise<void> {
  if (!window.neuromark?.wenyan?.importLocalOcrRuntime) return;
  busyAction.value = 'import-runtime';
  try {
    const res = await window.neuromark.wenyan.importLocalOcrRuntime();
    status.value = res.status;
    if (!res.canceled) {
      message.success('已导入本地 llama.cpp 推理引擎。');
    }
  } catch (err: any) {
    message.error(err?.message || '导入 llama.cpp 引擎失败');
  } finally {
    busyAction.value = '';
  }
}

async function importModel(): Promise<void> {
  if (!window.neuromark?.wenyan?.importLocalOcrModel) return;
  busyAction.value = 'import-model';
  try {
    const res = await window.neuromark.wenyan.importLocalOcrModel();
    status.value = res.status;
    if (!res.canceled) {
      message.success('已导入本地 PaddleOCR-VL-1.8 模型权重。');
    }
  } catch (err: any) {
    message.error(err?.message || '导入模型目录失败');
  } finally {
    busyAction.value = '';
  }
}

async function updateSetting(patch: {
  deviceMode?: 'auto' | 'cpu' | 'vulkan';
  vulkanDevice?: string;
  parallel?: number;
}): Promise<void> {
  if (!window.neuromark?.wenyan?.saveLocalOcrSettings) return;
  busyAction.value = 'save-settings';
  try {
    status.value = await window.neuromark.wenyan.saveLocalOcrSettings(patch);
    message.success('本地 PaddleOCR 设备设置已保存，将在下次识别时生效。');
  } catch (err: any) {
    message.error(err?.message || '保存本地 PaddleOCR 设置失败');
  } finally {
    busyAction.value = '';
  }
}

async function stopEngine(): Promise<void> {
  if (!window.neuromark?.wenyan?.stopLocalOcr) return;
  busyAction.value = 'stop';
  try {
    status.value = await window.neuromark.wenyan.stopLocalOcr();
    message.info('已停止本地 PaddleOCR 后台进程并释放内存/显存。');
  } catch (err: any) {
    message.error(err?.message || '停止引擎失败');
  } finally {
    busyAction.value = '';
  }
}

async function removeAssets(): Promise<void> {
  if (!window.neuromark?.wenyan?.removeLocalOcr) return;
  busyAction.value = 'remove';
  try {
    status.value = await window.neuromark.wenyan.removeLocalOcr('all');
    progress.value = status.value.download;
    message.success('已清理本地 PaddleOCR 引擎与模型文件。');
  } catch (err: any) {
    message.error(err?.message || '清理文件失败');
  } finally {
    busyAction.value = '';
  }
}

onMounted(() => {
  void refreshStatus(true);
  if (window.neuromark?.wenyan?.onLocalOcrProgress) {
    unsubscribeProgress = window.neuromark.wenyan.onLocalOcrProgress((next) => {
      progress.value = next;
    });
  }
});

onBeforeUnmount(() => {
  unsubscribeProgress?.();
  unsubscribeProgress = null;
});
</script>

<template>
  <div class="local-ocr-card" :class="{ 'is-compact': props.compact }">
    <div class="card-header">
      <div>
        <div class="card-title-row">
          <span class="card-title">本地高精度 OCR：PaddleOCR-VL-1.8 (0.9B) + llama.cpp</span>
          <n-tag size="small" :type="statusBadge.type" :bordered="false">
            {{ statusBadge.text }}
          </n-tag>
        </div>
        <p class="card-desc">
          通过 ModelScope 魔搭社区按需拉取模型（~1.73 GB）及配套 llama.cpp 引擎（~30 MB），走原生本地通道，原图不出本机且不占用云端视觉槽位。
        </p>
      </div>
      <n-button
        size="tiny"
        quaternary
        :loading="loading"
        :disabled="isDownloading"
        @click="refreshStatus(true)"
      >
        刷新状态
      </n-button>
    </div>

    <n-alert
      v-if="status && !status.ready && !isDownloading"
      type="warning"
      :bordered="false"
      class="card-alert"
    >
      {{ status.reason }}
      <template v-if="status.system.freeDiskBytes > 0">
        （当前可用磁盘 {{ formatBytes(status.system.freeDiskBytes) }}，系统内存 {{ formatBytes(status.system.totalMemBytes) }}）
      </template>
    </n-alert>

    <div v-if="isDownloading && progress" class="progress-panel">
      <div class="progress-meta">
        <span>
          {{ progress.message || `正在下载 ${progress.currentFile}` }}
          <template v-if="progress.fileCount > 0">
            （{{ progress.fileIndex }}/{{ progress.fileCount }}）
          </template>
        </span>
        <span class="progress-speed">
          <template v-if="progress.totalBytes > 0">
            {{ formatBytes(progress.receivedBytes) }} / {{ formatBytes(progress.totalBytes) }}
          </template>
          <template v-if="progress.speedBytesPerSec > 0">
            · {{ formatBytes(progress.speedBytesPerSec) }}/s
          </template>
        </span>
      </div>
      <n-progress
        type="line"
        :percentage="progress.percent"
        :indicator-placement="'inside'"
        processing
      />
      <div class="progress-actions">
        <span class="progress-source">来源：{{ progress.source || 'ModelScope / 镜像' }}</span>
        <n-button size="tiny" type="error" secondary @click="cancelDownload">
          取消下载
        </n-button>
      </div>
    </div>

    <div class="action-row">
      <n-space wrap size="small">
        <n-button
          v-if="!status?.ready"
          size="small"
          type="primary"
          :loading="busyAction === 'download-all'"
          :disabled="isDownloading"
          @click="startDownload('all')"
        >
          一键下载引擎与模型
        </n-button>
        <n-button
          v-if="status && !status.runtimeInstalled"
          size="small"
          secondary
          :loading="busyAction === 'download-runtime'"
          :disabled="isDownloading"
          @click="startDownload('runtime')"
        >
          仅下载 llama.cpp 引擎
        </n-button>
        <n-button
          v-if="status && !status.modelInstalled"
          size="small"
          secondary
          :loading="busyAction === 'download-model'"
          :disabled="isDownloading"
          @click="startDownload('model')"
        >
          仅下载 PaddleOCR 模型
        </n-button>
        <n-button
          size="small"
          tertiary
          :loading="busyAction === 'import-runtime'"
          :disabled="isDownloading"
          @click="importRuntime"
        >
          本地导入 llama.cpp
        </n-button>
        <n-button
          size="small"
          tertiary
          :loading="busyAction === 'import-model'"
          :disabled="isDownloading"
          @click="importModel"
        >
          本地导入模型目录
        </n-button>
        <n-button
          v-if="status?.running"
          size="small"
          type="warning"
          tertiary
          :loading="busyAction === 'stop'"
          @click="stopEngine"
        >
          停止进程
        </n-button>
        <n-button
          v-if="status && (status.runtimeInstalled || status.modelInstalled)"
          size="small"
          type="error"
          quaternary
          :loading="busyAction === 'remove'"
          :disabled="isDownloading"
          @click="removeAssets"
        >
          清理本地文件
        </n-button>
      </n-space>
    </div>

    <div v-if="status?.ready" class="settings-grid">
      <label class="setting-field">
        <span class="setting-label">推理设备模式</span>
        <n-select
          size="small"
          :value="status.settings.deviceMode"
          :options="deviceModeOptions"
          :disabled="isDownloading"
          @update:value="updateSetting({ deviceMode: $event })"
        />
      </label>
      <label v-if="status.settings.deviceMode === 'vulkan'" class="setting-field">
        <span class="setting-label">指定 Vulkan 显卡</span>
        <n-select
          size="small"
          :value="status.settings.vulkanDevice || null"
          :options="vulkanDeviceOptions"
          placeholder="请选择目标显卡"
          :disabled="isDownloading"
          @update:value="updateSetting({ vulkanDevice: $event || '' })"
        />
      </label>
      <label class="setting-field">
        <span class="setting-label">并发槽位（每槽 16K 上下文）</span>
        <n-input-number
          size="small"
          :value="status.settings.parallel"
          :min="1"
          :max="4"
          :disabled="isDownloading"
          style="width: 100%"
          @update:value="updateSetting({ parallel: $event ?? 2 })"
        />
      </label>
    </div>
  </div>
</template>

<style scoped>
.local-ocr-card {
  margin-top: 10px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid rgba(128, 128, 128, 0.22);
  background: rgba(128, 128, 128, 0.04);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.card-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 8px;
}

.card-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.card-title {
  font-size: 13px;
  font-weight: 600;
}

.card-desc {
  margin: 4px 0 0;
  font-size: 12px;
  opacity: 0.78;
  line-height: 1.5;
}

.card-alert {
  font-size: 12px;
}

.progress-panel {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.progress-meta,
.progress-actions {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}

.progress-speed,
.progress-source {
  opacity: 0.75;
}

.settings-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 10px;
}

.setting-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.setting-label {
  font-size: 12px;
  opacity: 0.85;
}
</style>
