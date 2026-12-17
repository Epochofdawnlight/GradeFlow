<script setup lang="ts">
/**
 * 模型中心 · 实时调用监控（第七轮；第八轮改为「实时监控」二级页签）。
 *
 * 放在模型中心第三个页签内（`?tab=monitor`；`display-directive="if"` 仅激活时
 * 挂载/轮询，切走即卸载并清理定时器）：
 * - 应用内调用：由主进程追踪，带学生 / 题号 / 任务 / 模型 / 耗时 / 用量；
 * - 网关实测：本机网关 `/metrics` 的 prefill / decode 速度、prompt 进度、
 *   槽位与硬件；gateway 不可用时只显示应用内调用并给出简短说明；
 * - 缓存复用：复用请求 / token 复用率 / 复用与提示 tokens，以及累计请求与输出。
 * 每 ~1.2s 轮询 `window.neuromark.models.getModelMonitor()`；页面隐藏时暂停，
 * 重新可见时立即刷新一次；卸载时清理定时器与监听。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type {
  LocalOcrStatus,
  ModelMonitorCall,
  ModelMonitorGatewayRequest,
  ModelMonitorSnapshot,
  ModelRole,
} from '@preload/contracts';
import { MODEL_ROLE_META } from '@/utils/models';
import {
  DASH,
  describeCall,
  describeGatewayRequest,
  elapsedSecondsOf,
  formatClock,
  formatElapsedSeconds,
  formatInteger,
  formatPercent,
  formatTokPerSecond,
  gatewayActivityLabel,
  reuseRatio,
  slotStateLabel,
} from './modelDisplay';

/** 与需求一致的轮询间隔（~1.2s）。 */
const POLL_INTERVAL_MS = 1200;
/** 进行中调用的已用时刷新间隔（0.1s 精度）。 */
const CLOCK_INTERVAL_MS = 500;

const snapshot = ref<ModelMonitorSnapshot | null>(null);
const loadError = ref('');
const refreshing = ref(false);
const nowMs = ref(Date.now());

/* 第十四轮：本地 PaddleOCR 监控侧栏（已安装/运行/下载中才显示）。 */
const localOcr = ref<LocalOcrStatus | null>(null);
const localOcrError = ref('');
let localOcrInFlight = false;
const localOcrStats = computed(
  () =>
    localOcr.value?.stats ?? {
      requests: 0,
      succeeded: 0,
      failed: 0,
      active: 0,
      totalMs: 0,
      lastMs: 0,
      lastAt: '',
      lastError: '',
    },
);
const showLocalOcrSidebar = computed(() => {
  const status = localOcr.value;
  return Boolean(
    status &&
      (status.running ||
        status.ready ||
        Boolean(status.download && status.download.active)),
  );
});
const localOcrSideState = computed(() => {
  const status = localOcr.value;
  if (!status) return 'idle';
  if (status.download?.active) return 'downloading';
  if (status.running) return 'running';
  return status.ready ? 'ready' : 'idle';
});
const localOcrSideStateText = computed(() => {
  switch (localOcrSideState.value) {
    case 'downloading':
      return '下载中';
    case 'running':
      return '运行中';
    case 'ready':
      return '已就绪';
    default:
      return '未就绪';
  }
});
const localOcrLastMsText = computed(() =>
  localOcrStats.value.lastMs > 0
    ? `${(localOcrStats.value.lastMs / 1000).toFixed(1)}s`
    : DASH,
);
const localOcrAvgMsText = computed(() => {
  const { requests, totalMs } = localOcrStats.value;
  if (!requests || !totalMs) return DASH;
  return `${(totalMs / requests / 1000).toFixed(1)}s`;
});
const localOcrDeviceText = computed(() => {
  const status = localOcr.value;
  if (!status) return DASH;
  if (status.activeDevice) return status.activeDevice;
  const mode = status.settings?.deviceMode;
  return mode === 'cpu'
    ? '仅 CPU'
    : mode === 'vulkan'
      ? '指定 Vulkan'
      : '自动选择';
});
function formatMiB(bytes: number): string {
  const mb = Number(bytes) / (1024 * 1024);
  if (!Number.isFinite(mb) || mb <= 0) return DASH;
  return `${mb >= 1024 ? (mb / 1024).toFixed(2) + ' GB' : mb.toFixed(0) + ' MB'}`;
}

async function fetchLocalOcr(): Promise<void> {
  if (localOcrInFlight || disposed) {
    return;
  }
  const api = window.neuromark?.wenyan?.getLocalOcrStatus;
  if (typeof api !== 'function') {
    return;
  }
  localOcrInFlight = true;
  try {
    const next = await api(false);
    if (disposed) {
      return;
    }
    if (next && typeof next === 'object') {
      localOcr.value = next;
      localOcrError.value = '';
    }
  } catch (error) {
    if (disposed) {
      return;
    }
    localOcrError.value =
      error instanceof Error ? error.message : '读取本地 PaddleOCR 状态失败';
  } finally {
    localOcrInFlight = false;
  }
}

let pollTimer: ReturnType<typeof setInterval> | null = null;
let clockTimer: ReturnType<typeof setInterval> | null = null;
let inFlight = false;
let disposed = false;
let visibilityListening = false;

const gateway = computed(() => snapshot.value?.gateway ?? null);
const gatewayAvailable = computed(() => Boolean(gateway.value?.available));
const activity = computed(() => gateway.value?.activity ?? null);
const cache = computed(() => gateway.value?.cache ?? null);
const totals = computed(() => gateway.value?.totals ?? null);
const hardware = computed(() => gateway.value?.hardware ?? null);

const activeCalls = computed<ModelMonitorCall[]>(
  () => snapshot.value?.activeCalls ?? [],
);
const recentCalls = computed<ModelMonitorCall[]>(
  () => (snapshot.value?.recentCalls ?? []).slice(0, 10),
);
const externalRequests = computed<ModelMonitorGatewayRequest[]>(
  () => snapshot.value?.externalRequests ?? [],
);

const activeRows = computed(() =>
  activeCalls.value.map((call) => ({
    call,
    display: describeCall(call),
    elapsed: formatElapsedSeconds(elapsedSecondsOf(call.startedAt, nowMs.value)),
  })),
);
const recentRows = computed(() =>
  recentCalls.value.map((call) => ({ call, display: describeCall(call) })),
);
const externalRows = computed(() =>
  externalRequests.value.map((request) => ({
    request,
    display: describeGatewayRequest(request),
  })),
);

const sampledAtText = computed(() => formatClock(snapshot.value?.sampledAt ?? ''));

const liveText = computed(() => {
  if (!snapshot.value) {
    return '连接中';
  }
  return gatewayAvailable.value ? '实时' : '离线';
});

const liveTitle = computed(() => {
  if (gatewayAvailable.value) {
    return `本机网关实时数据，每 ${POLL_INTERVAL_MS / 1000} 秒采样一次`;
  }
  return '本机网关不可用，仅显示应用内调用记录';
});

const loadErrorText = computed(() => {
  if (!loadError.value) {
    return '';
  }
  return snapshot.value
    ? '最近一次刷新失败，当前显示上一次采样'
    : '监控数据暂不可用，正在重试';
});

const gatewayNoteText = computed(() => {
  if (!gateway.value) {
    if (loadError.value) {
      const reason =
        loadError.value.length > 90
          ? `${loadError.value.slice(0, 90)}…`
          : loadError.value;
      return `监控数据暂不可用（${reason}），仍在重试；恢复后自动显示本机网关与应用内调用。`;
    }
    return '正在读取实时监控数据…';
  }
  return `本机网关暂不可用${
    gateway.value.error ? `（${gateway.value.error}）` : ''
  }；仍显示应用内调用、用量与缓存记录；网关恢复后自动继续采样。`;
});

const gatewayProviderName = computed(() => gateway.value?.providerName ?? '');
const gatewayModel = computed(() => gateway.value?.model ?? '');
const gatewayError = computed(() => gateway.value?.error ?? '');
const gatewayStateText = computed(() =>
  gatewayAvailable.value ? gatewayActivityLabel(activity.value) : '未连接',
);
const gatewayTitle = computed(() => {
  const parts: string[] = [];
  if (gateway.value?.baseUrl) {
    parts.push(gateway.value.baseUrl);
  }
  if (gatewayModel.value) {
    parts.push(gatewayModel.value);
  }
  return parts.join(' · ') || '本机网关';
});

function roleLabel(role: ModelRole | null): string {
  return role ? MODEL_ROLE_META[role]?.label ?? role : '';
}

/* ---------------- 网关实时指标 ---------------- */

interface SlotIndicator {
  slot: number;
  stateClass: string;
  title: string;
}

const slotIndicators = computed<SlotIndicator[]>(() => {
  const online = gatewayAvailable.value;
  const raw = online ? activity.value?.slots ?? [] : [];
  const count = Math.max(4, raw.length);
  const items: SlotIndicator[] = [];
  for (let index = 0; index < count; index += 1) {
    const entry = raw[index];
    const slotNo = entry?.slot ?? index + 1;
    if (!online) {
      items.push({
        slot: slotNo,
        stateClass: 'offline',
        title: `槽位 ${slotNo} · 网关未连接`,
      });
      continue;
    }
    const stateRaw = (entry?.state ?? 'idle').trim() || 'idle';
    const stateKey =
      stateRaw.toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'idle';
    const held = entry?.heldTokens;
    items.push({
      slot: slotNo,
      stateClass: stateKey,
      title: `槽位 ${slotNo} · ${slotStateLabel(stateRaw)}${
        held != null ? ` · 占用 ${formatInteger(held)} tokens` : ''
      }`,
    });
  }
  return items;
});

const slotsTitle = computed(() => {
  if (!gatewayAvailable.value) {
    return '网关未连接，暂无活动槽位';
  }
  const slots = activity.value?.slots ?? [];
  if (!slots.length) {
    return '网关未返回槽位详情（按 4 个空闲槽位显示）';
  }
  return slots
    .map((slot) => `#${slot.slot} ${slotStateLabel(slot.state)}`)
    .join(' · ');
});

const prefillValue = computed(() =>
  gatewayAvailable.value
    ? formatTokPerSecond(activity.value?.prefillTokPerSecond)
    : DASH,
);
const prefillSub = computed(() => {
  if (!gatewayAvailable.value) {
    return '网关未连接';
  }
  const read = activity.value?.promptRead ?? null;
  const total = activity.value?.promptTotal ?? activity.value?.promptTokens ?? null;
  return `读取 ${formatInteger(read)} / ${formatInteger(total)} tokens`;
});

const decodeValue = computed(() =>
  gatewayAvailable.value
    ? formatTokPerSecond(activity.value?.decodeTokPerSecond)
    : DASH,
);
const decodeSub = computed(() => {
  if (!gatewayAvailable.value) {
    return '网关未连接';
  }
  return `均值 ${formatTokPerSecond(activity.value?.decodeTokPerSecondMean)}`;
});

const reuseFraction = computed<number | null>(() => {
  const currentCache = cache.value;
  if (currentCache) {
    return reuseRatio(
      currentCache.reusedTokens,
      currentCache.promptTokens,
      currentCache.reuseRate,
    );
  }
  const live = activity.value;
  if (live) {
    return reuseRatio(live.reusedTokens, live.promptTotal ?? live.promptTokens, null);
  }
  return null;
});
const reuseValue = computed(() =>
  gatewayAvailable.value ? formatPercent(reuseFraction.value) : DASH,
);
const reuseSub = computed(() => {
  if (!gatewayAvailable.value) {
    return '网关未连接';
  }
  const currentCache = cache.value;
  if (!currentCache) {
    return '尚无缓存统计';
  }
  return `复用 ${formatInteger(currentCache.reusedTokens)} / 提示 ${formatInteger(currentCache.promptTokens)} tokens`;
});

const promptValue = computed(() => {
  if (!gatewayAvailable.value) {
    return DASH;
  }
  const read = activity.value?.promptRead ?? null;
  const total = activity.value?.promptTotal ?? activity.value?.promptTokens ?? null;
  if (read == null && total == null) {
    return DASH;
  }
  return `${formatInteger(read)} / ${formatInteger(total)}`;
});
const promptSub = computed(() => {
  if (!gatewayAvailable.value) {
    return '网关未连接';
  }
  return `已生成 ${formatInteger(activity.value?.generated)} / ${formatInteger(activity.value?.maxTokens)}`;
});

const gatewayMetaItems = computed(() => {
  if (!gatewayAvailable.value) {
    return [];
  }
  const live = activity.value;
  return [
    { label: '运行', value: formatInteger(live?.running) },
    { label: '排队', value: formatInteger(live?.queued) },
    { label: '等待', value: formatInteger(live?.waiting) },
    { label: '并行', value: formatInteger(live?.parallel) },
    { label: '本请求复用', value: `${formatInteger(live?.reusedTokens)} tokens` },
    { label: '已用', value: formatElapsedSeconds(live?.elapsedSeconds) },
  ];
});

const hardwareItems = computed<string[]>(() => {
  if (!gatewayAvailable.value) {
    return [];
  }
  const hw = hardware.value;
  if (!hw) {
    return [];
  }
  const items: string[] = [];
  if (hw.gpuUtil != null && Number.isFinite(hw.gpuUtil)) {
    items.push(`GPU 利用率 ${Math.round(hw.gpuUtil)}%`);
  }
  if (hw.gpuTemp != null && Number.isFinite(hw.gpuTemp)) {
    items.push(`温度 ${Math.round(hw.gpuTemp)}°C`);
  }
  if (hw.gpuPower != null && Number.isFinite(hw.gpuPower)) {
    items.push(`功耗 ${Math.round(hw.gpuPower)} W`);
  }
  if (hw.ramUsedGb != null || hw.ramTotalGb != null) {
    const used =
      hw.ramUsedGb != null && Number.isFinite(hw.ramUsedGb)
        ? hw.ramUsedGb.toFixed(1)
        : DASH;
    const total =
      hw.ramTotalGb != null && Number.isFinite(hw.ramTotalGb)
        ? hw.ramTotalGb.toFixed(1)
        : DASH;
    items.push(`内存 ${used} / ${total} GB`);
  }
  return items;
});

const cacheStats = computed(() => ({
  requests: cache.value?.requests ?? null,
  requestsReused: cache.value?.requestsReused ?? null,
  reusedTokens: cache.value?.reusedTokens ?? null,
  promptTokens: cache.value?.promptTokens ?? null,
  totalRequests: totals.value?.requests ?? null,
  totalOutputTokens: totals.value?.outputTokens ?? null,
}));

/* ---------------- 轮询 / 刷新 / 可见性 ---------------- */

async function fetchSnapshot(manual = false): Promise<void> {
  if (inFlight || disposed) {
    return;
  }
  void fetchLocalOcr();
  const api = window.neuromark?.models?.getModelMonitor;
  if (typeof api !== 'function') {
    loadError.value = '当前版本未提供实时监控接口';
    return;
  }
  inFlight = true;
  if (manual) {
    refreshing.value = true;
  }
  try {
    const next = await api();
    if (disposed) {
      return;
    }
    if (next && typeof next === 'object') {
      snapshot.value = next;
      loadError.value = '';
    } else {
      loadError.value = '监控接口返回为空';
    }
  } catch (error) {
    if (disposed) {
      return;
    }
    loadError.value =
      error instanceof Error ? error.message : '读取实时监控数据失败';
  } finally {
    inFlight = false;
    if (manual) {
      refreshing.value = false;
    }
  }
}

function stopPolling(): void {
  if (pollTimer != null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function startPolling(): void {
  stopPolling();
  if (disposed || document.hidden) {
    return;
  }
  pollTimer = setInterval(() => {
    void fetchSnapshot();
  }, POLL_INTERVAL_MS);
}

function stopClock(): void {
  if (clockTimer != null) {
    clearInterval(clockTimer);
    clockTimer = null;
  }
}

function startClock(): void {
  stopClock();
  if (disposed || document.hidden) {
    return;
  }
  clockTimer = setInterval(() => {
    nowMs.value = Date.now();
  }, CLOCK_INTERVAL_MS);
}

function handleVisibilityChange(): void {
  if (document.hidden) {
    // 页面隐藏时暂停轮询与计时，避免后台空转。
    stopPolling();
    stopClock();
    return;
  }
  nowMs.value = Date.now();
  void fetchSnapshot();
  startPolling();
  startClock();
}

function refresh(manual = false): void {
  nowMs.value = Date.now();
  void fetchSnapshot(manual);
}

onMounted(() => {
  void fetchSnapshot();
  if (!document.hidden) {
    startPolling();
    startClock();
  }
  if (!visibilityListening) {
    document.addEventListener('visibilitychange', handleVisibilityChange);
    visibilityListening = true;
  }
});

onBeforeUnmount(() => {
  disposed = true;
  stopPolling();
  stopClock();
  if (visibilityListening) {
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    visibilityListening = false;
  }
});
</script>

<template>
  <section
    class="model-monitor surface-card"
    :class="{ 'has-local-ocr': showLocalOcrSidebar }"
    aria-label="实时调用监控"
  >
    <div class="monitor-main">
    <header class="model-monitor-head">
      <div class="monitor-head-main">
        <div class="monitor-title-row">
          <span class="monitor-title">实时调用监控</span>
          <span
            class="model-monitor-live"
            :class="gatewayAvailable ? 'is-on' : 'is-off'"
            :data-available="gatewayAvailable ? 'true' : 'false'"
            :title="liveTitle"
          >
            <span class="monitor-live-dot" aria-hidden="true" />
            {{ liveText }}
          </span>
          <span v-if="sampledAtText" class="monitor-sampled">
            采样 {{ sampledAtText }}
          </span>
          <span
            v-if="loadErrorText"
            class="monitor-load-error"
            :title="loadError"
          >
            {{ loadErrorText }}
          </span>
        </div>

        <div class="monitor-gateway-line" :title="gatewayTitle">
          <template v-if="gatewayAvailable">
            <span class="monitor-gateway-badge">本机网关</span>
            <span class="monitor-gateway-name">
              {{ gatewayProviderName || '本机网关' }}
            </span>
            <span v-if="gatewayModel" class="monitor-gateway-model">
              {{ gatewayModel }}
            </span>
            <span
              class="monitor-gateway-state"
              :data-state="activity?.state || 'idle'"
            >
              <span class="monitor-state-dot" aria-hidden="true" />
              {{ gatewayStateText }}
            </span>
          </template>
          <template v-else>
            <span class="monitor-gateway-badge is-off">本机网关</span>
            <span class="monitor-gateway-name">未连接</span>
            <span v-if="gatewayError" class="monitor-gateway-error">
              {{ gatewayError }}
            </span>
            <span class="monitor-gateway-tip">
              仅显示应用内调用；prefill / decode / 缓存实测暂不可用
            </span>
          </template>
        </div>
      </div>

      <div class="monitor-head-tools">
        <div class="monitor-slots" role="group" aria-label="网关活动槽位" :title="slotsTitle">
          <span class="monitor-slots-label">槽位</span>
          <span
            v-for="slot in slotIndicators"
            :key="slot.slot"
            class="monitor-slot"
            :class="`is-${slot.stateClass}`"
            :title="slot.title"
            :aria-label="slot.title"
          />
        </div>
        <button
          type="button"
          class="monitor-refresh"
          :disabled="refreshing"
          :aria-busy="refreshing ? 'true' : 'false'"
          aria-label="刷新实时监控"
          title="立即刷新实时监控"
          @click="refresh(true)"
        >
          <svg
            class="monitor-refresh-icon"
            :class="{ 'is-spinning': refreshing }"
            viewBox="0 0 24 24"
            width="13"
            height="13"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M20 11a8 8 0 1 0-2.3 5.7" />
            <path d="M20 4.5V11h-6.2" />
          </svg>
          刷新
        </button>
      </div>
    </header>

    <!-- 四个关键指标：prefill / decode / token 复用率 / prompt 进度 -->
    <div class="monitor-stats">
      <article class="monitor-stat" data-metric="prefill">
        <div class="monitor-stat-label">
          Prefill 预填充
          <span class="monitor-stat-tag">prefill</span>
        </div>
        <div class="monitor-stat-value">{{ prefillValue }}</div>
        <div class="monitor-stat-sub">{{ prefillSub }}</div>
      </article>
      <article class="monitor-stat" data-metric="decode">
        <div class="monitor-stat-label">
          Decode 生成
          <span class="monitor-stat-tag">decode</span>
        </div>
        <div class="monitor-stat-value">{{ decodeValue }}</div>
        <div class="monitor-stat-sub">{{ decodeSub }}</div>
      </article>
      <article class="monitor-stat" data-metric="reuse">
        <div class="monitor-stat-label">
          Token 复用率
          <span class="monitor-stat-tag">cache</span>
        </div>
        <div class="monitor-stat-value">{{ reuseValue }}</div>
        <div class="monitor-stat-sub">{{ reuseSub }}</div>
      </article>
      <article class="monitor-stat" data-metric="prompt">
        <div class="monitor-stat-label">
          Prompt 进度
          <span class="monitor-stat-tag">prompt</span>
        </div>
        <div class="monitor-stat-value">{{ promptValue }}</div>
        <div class="monitor-stat-sub">{{ promptSub }}</div>
      </article>
    </div>

    <!-- 网关实时明细：运行/排队/槽位/本请求复用/硬件 -->
    <div v-if="gatewayAvailable" class="monitor-gateway-meta">
      <span
        v-for="item in gatewayMetaItems"
        :key="item.label"
        class="monitor-meta-item"
      >
        <span class="monitor-meta-label">{{ item.label }}</span>
        <strong class="monitor-meta-value">{{ item.value }}</strong>
      </span>
      <span
        v-for="item in hardwareItems"
        :key="item"
        class="monitor-meta-item monitor-meta-item--hw"
      >
        {{ item }}
      </span>
    </div>
    <div v-else class="monitor-gateway-note">
      {{ gatewayNoteText }}
    </div>

    <!-- 缓存与累计 -->
    <div class="monitor-cache">
      <div class="monitor-cache-head">
        <span class="monitor-cache-title">缓存复用与累计</span>
        <span class="monitor-cache-hint">
          复用前缀 / 对话续写命中时，prefill 只读新 token；缺失显示 —
        </span>
      </div>
      <div class="monitor-cache-items">
        <span class="monitor-cache-item">
          复用请求
          <strong>
            {{ formatInteger(cacheStats.requestsReused) }} /
            {{ formatInteger(cacheStats.requests) }}
          </strong>
        </span>
        <span class="monitor-cache-item">
          Token 复用率 <strong>{{ reuseValue }}</strong>
        </span>
        <span class="monitor-cache-item">
          复用 / 提示 tokens
          <strong>
            {{ formatInteger(cacheStats.reusedTokens) }} /
            {{ formatInteger(cacheStats.promptTokens) }}
          </strong>
        </span>
        <span class="monitor-cache-item">
          累计请求 <strong>{{ formatInteger(cacheStats.totalRequests) }}</strong>
        </span>
        <span class="monitor-cache-item">
          累计输出
          <strong>{{ formatInteger(cacheStats.totalOutputTokens) }} tokens</strong>
        </span>
      </div>
    </div>

    <!-- 进行中的调用 -->
    <section class="monitor-section monitor-active-section" aria-label="进行中的模型调用">
      <div class="monitor-section-head">
        <div class="monitor-section-title">
          进行中的调用
          <span class="monitor-count">{{ activeRows.length }}</span>
        </div>
        <span class="monitor-section-hint">
          学生 / 题号 · 任务 · 模型 · 已用时
        </span>
      </div>
      <div v-if="activeRows.length" class="monitor-active-list">
        <article
          v-for="row in activeRows"
          :key="row.call.id"
          class="monitor-active-call"
          :data-call-id="row.call.id"
          :data-status="row.call.status"
        >
          <div class="monitor-active-main">
            <div class="monitor-active-line">
              <span class="monitor-active-context">{{ row.display.context }}</span>
              <span class="monitor-active-task">
                <span class="monitor-task-label">
                  {{ row.display.taskLabel || DASH }}
                </span>
                <span
                  v-if="
                    row.display.taskSource &&
                    row.display.taskSource !== row.display.taskLabel
                  "
                  class="monitor-task-source"
                >
                  {{ row.display.taskSource }}
                </span>
              </span>
            </div>
            <div class="monitor-active-sub">
              <span class="monitor-active-model" :title="row.display.model">
                {{ row.display.model || DASH }}
              </span>
              <span
                v-if="row.display.providerName"
                class="monitor-active-provider"
              >
                {{ row.display.providerName }}
              </span>
              <span v-if="row.call.role" class="monitor-role-tag">
                {{ roleLabel(row.call.role) }}
              </span>
            </div>
          </div>
          <div class="monitor-active-side">
            <span
              class="monitor-active-elapsed"
              :title="`开始于 ${formatClock(row.call.startedAt)}`"
            >
              {{ row.elapsed }}
            </span>
            <span class="monitor-state-pill is-running">
              <span class="monitor-pill-dot" aria-hidden="true" />
              {{ row.display.statusText }}
            </span>
          </div>
        </article>
      </div>
      <div v-else class="monitor-empty" data-empty="active">
        当前没有进行中的模型调用
      </div>
    </section>

    <!-- 最近调用（最近 10 次，含引擎实测 prefill / decode / 缓存） -->
    <section class="monitor-section monitor-recent-section" aria-label="最近模型调用">
      <div class="monitor-section-head">
        <div class="monitor-section-title">
          最近调用
          <span class="monitor-count">{{ recentRows.length }}</span>
        </div>
        <span class="monitor-section-hint">
          最近 10 次 · prefill / decode / 缓存为网关实测，缺失显示 —
        </span>
      </div>
      <div v-if="recentRows.length" class="monitor-recent-table" role="table" aria-label="最近模型调用">
        <div class="monitor-recent-row monitor-recent-row--head" role="row">
          <span role="columnheader">学生 / 题号</span>
          <span role="columnheader">任务</span>
          <span role="columnheader">模型</span>
          <span role="columnheader">耗时</span>
          <span role="columnheader">输入 / 输出</span>
          <span role="columnheader">Prefill</span>
          <span role="columnheader">Decode</span>
          <span role="columnheader">缓存复用</span>
          <span role="columnheader">状态</span>
        </div>
        <div
          v-for="row in recentRows"
          :key="row.call.id"
          class="monitor-recent-call monitor-recent-row"
          role="row"
          :data-call-id="row.call.id"
          :data-status="row.call.status"
        >
          <span
            class="monitor-recent-context"
            role="cell"
            data-label="学生 / 题号"
            :title="row.display.context"
          >
            {{ row.display.context }}
          </span>
          <span class="monitor-recent-task" role="cell" data-label="任务">
            <span class="monitor-cell-main" :title="row.display.taskLabel">
              {{ row.display.taskLabel || DASH }}
            </span>
            <span
              v-if="
                row.display.taskSource &&
                row.display.taskSource !== row.display.taskLabel
              "
              class="monitor-cell-sub"
            >
              {{ row.display.taskSource }}
            </span>
          </span>
          <span
            class="monitor-recent-model"
            role="cell"
            data-label="模型"
            :title="row.display.model"
          >
            {{ row.display.model || DASH }}
          </span>
          <span class="monitor-recent-duration" role="cell" data-label="耗时">
            {{ row.display.durationText }}
          </span>
          <span
            class="monitor-recent-tokens"
            role="cell"
            data-label="输入 / 输出"
            :title="`输入 ${row.display.inputText} / 输出 ${row.display.outputText}`"
          >
            {{ row.display.tokensText }}
          </span>
          <span class="monitor-recent-metric" role="cell" data-label="Prefill">
            <span class="monitor-cell-main">{{ row.display.prefillText }}</span>
            <span
              v-if="row.display.prefillSub && row.display.prefillSub !== DASH"
              class="monitor-cell-sub"
            >
              {{ row.display.prefillSub }}
            </span>
          </span>
          <span class="monitor-recent-metric" role="cell" data-label="Decode">
            <span class="monitor-cell-main">{{ row.display.decodeText }}</span>
            <span v-if="row.display.decodeSub" class="monitor-cell-sub">
              {{ row.display.decodeSub }}
            </span>
          </span>
          <span class="monitor-recent-metric" role="cell" data-label="缓存复用">
            <span class="monitor-cell-main">{{ row.display.reuseText }}</span>
            <span
              v-if="row.display.reuseSub && row.display.reuseSub !== DASH"
              class="monitor-cell-sub"
            >
              {{ row.display.reuseSub }}
            </span>
          </span>
          <span class="monitor-recent-status" role="cell" data-label="状态">
            <span class="monitor-state-pill" :class="`is-${row.call.status}`">
              <span class="monitor-pill-dot" aria-hidden="true" />
              {{ row.display.statusText }}
            </span>
          </span>
        </div>
      </div>
      <!-- 最近调用空态用独立类名：`.monitor-empty` 只留给“进行中调用”的空态，避免严格定位歧义。 -->
      <div v-else class="monitor-recent-empty" data-empty="recent">
        暂无最近调用记录
      </div>

      <!-- 网关最近请求中未匹配到应用调用的部分：即使没有应用匹配，也能看到 prefill / decode -->
      <div v-if="externalRows.length" class="monitor-external">
        <div class="monitor-external-head">
          <div class="monitor-section-title">
            外部 / 未归属请求
            <span class="monitor-count">{{ externalRows.length }}</span>
          </div>
          <span class="monitor-section-hint">
            网关最近请求中未匹配到应用调用（外部客户端 / 未知来源）
          </span>
        </div>
        <div class="monitor-recent-table monitor-external-table" role="table" aria-label="外部未归属请求">
          <div class="monitor-recent-row monitor-recent-row--head" role="row">
            <span role="columnheader">来源</span>
            <span role="columnheader">时间 / 说明</span>
            <span role="columnheader">模型</span>
            <span role="columnheader">耗时</span>
            <span role="columnheader">输入 / 输出</span>
            <span role="columnheader">Prefill</span>
            <span role="columnheader">Decode</span>
            <span role="columnheader">缓存复用</span>
            <span role="columnheader">状态</span>
          </div>
          <div
            v-for="row in externalRows"
            :key="row.request.id"
            class="monitor-external-request monitor-recent-row"
            role="row"
            :data-request-id="row.request.id"
            :data-finish="row.request.finish || ''"
          >
            <span
              class="monitor-external-context"
              role="cell"
              data-label="来源"
            >
              外部/未归属
            </span>
            <span class="monitor-recent-task" role="cell" data-label="时间 / 说明">
              <span class="monitor-cell-main">{{ row.display.whenText || DASH }}</span>
              <span class="monitor-cell-sub">{{ row.display.taskLabel }}</span>
            </span>
            <span class="monitor-recent-model" role="cell" data-label="模型">
              {{ DASH }}
            </span>
            <span class="monitor-recent-duration" role="cell" data-label="耗时">
              {{ row.display.durationText }}
            </span>
            <span class="monitor-recent-tokens" role="cell" data-label="输入 / 输出">
              {{ row.display.tokensText }}
            </span>
            <span class="monitor-recent-metric" role="cell" data-label="Prefill">
              <span class="monitor-cell-main">{{ row.display.prefillText }}</span>
              <span
                v-if="row.display.prefillSub && row.display.prefillSub !== DASH"
                class="monitor-cell-sub"
              >
                {{ row.display.prefillSub }}
              </span>
            </span>
            <span class="monitor-recent-metric" role="cell" data-label="Decode">
              <span class="monitor-cell-main">{{ row.display.decodeText }}</span>
              <span
                v-if="row.display.decodeSub && row.display.decodeSub !== DASH"
                class="monitor-cell-sub"
              >
                {{ row.display.decodeSub }}
              </span>
            </span>
            <span class="monitor-recent-metric" role="cell" data-label="缓存复用">
              <span class="monitor-cell-main">{{ row.display.reuseText }}</span>
              <span
                v-if="row.display.reuseSub && row.display.reuseSub !== DASH"
                class="monitor-cell-sub"
              >
                {{ row.display.reuseSub }}
              </span>
            </span>
            <span class="monitor-recent-status" role="cell" data-label="状态">
              <span class="monitor-state-pill is-external">
                <span class="monitor-pill-dot" aria-hidden="true" />
                {{ row.display.statusText }}
              </span>
            </span>
          </div>
        </div>
      </div>
    </section>
    </div>

    <!-- 第十四轮：本地 PaddleOCR-VL-1.8 监控侧栏（仅在本地 OCR 已安装/运行/下载时出现） -->
    <aside
      v-if="showLocalOcrSidebar && localOcr"
      class="monitor-local-ocr"
      aria-label="本地 PaddleOCR 监控"
    >
      <div class="ocr-side-head">
        <div class="ocr-side-title-row">
          <span class="ocr-side-title">本地 PaddleOCR</span>
          <span
            class="ocr-side-state"
            :class="{
              'is-running': localOcr.running,
              'is-downloading': localOcr.download?.active,
            }"
            :data-state="localOcrSideState"
          >
            <span class="ocr-side-dot" aria-hidden="true" />
            {{ localOcrSideStateText }}
          </span>
        </div>
        <div class="ocr-side-sub">PaddleOCR-VL-1.8 · llama.cpp · 原图不出本机</div>
      </div>

      <div class="ocr-side-metrics">
        <div class="ocr-metric">
          <span class="ocr-metric-label">当前并发</span>
          <strong class="ocr-metric-value">
            {{ localOcrStats.active }} / {{ localOcr.settings.parallel }}
          </strong>
        </div>
        <div class="ocr-metric">
          <span class="ocr-metric-label">累计请求</span>
          <strong class="ocr-metric-value">{{ formatInteger(localOcrStats.requests) }}</strong>
        </div>
        <div class="ocr-metric">
          <span class="ocr-metric-label">成功 / 失败</span>
          <strong class="ocr-metric-value">
            {{ formatInteger(localOcrStats.succeeded) }} /
            {{ formatInteger(localOcrStats.failed) }}
          </strong>
        </div>
        <div class="ocr-metric">
          <span class="ocr-metric-label">最近耗时</span>
          <strong class="ocr-metric-value">{{ localOcrLastMsText }}</strong>
        </div>
        <div class="ocr-metric">
          <span class="ocr-metric-label">平均耗时</span>
          <strong class="ocr-metric-value">{{ localOcrAvgMsText }}</strong>
        </div>
        <div class="ocr-metric">
          <span class="ocr-metric-label">运行设备</span>
          <strong class="ocr-metric-value" :title="localOcr.activeDevice || localOcr.settings.deviceMode">
            {{ localOcrDeviceText }}
          </strong>
        </div>
        <div class="ocr-metric">
          <span class="ocr-metric-label">并行槽位</span>
          <strong class="ocr-metric-value">{{ localOcr.settings.parallel }} 路</strong>
        </div>
        <div class="ocr-metric">
          <span class="ocr-metric-label">本地端口</span>
          <strong class="ocr-metric-value">
            {{ localOcr.port ? `127.0.0.1:${localOcr.port}` : '待启动' }}
          </strong>
        </div>
      </div>

      <div v-if="localOcr.download?.active" class="ocr-side-download" role="status">
        <div class="ocr-side-download-head">
          <span>下载中 {{ Math.round(localOcr.download.percent || 0) }}%</span>
          <span>{{ localOcr.download.currentFile || '' }}</span>
        </div>
        <div class="ocr-side-download-bar">
          <span :style="{ width: `${Math.max(0, Math.min(100, localOcr.download.percent || 0))}%` }" />
        </div>
      </div>
      <div v-if="localOcrStats.lastError" class="ocr-side-error" role="alert">
        最近错误：{{ localOcrStats.lastError }}
      </div>
      <div class="ocr-side-foot">
        <span>
          模型合计
          {{ formatMiB(localOcr.sizes.model + localOcr.sizes.mmproj) }} · 引擎
          {{ formatMiB(localOcr.sizes.exe) }}
        </span>
        <span v-if="localOcr.logPath" class="ocr-side-log" :title="localOcr.logPath">
          日志：{{ localOcr.logPath }}
        </span>
      </div>
      <div class="ocr-side-note">
        统计为当前进程内本地 OCR 调用；云端识别模型调用见左侧实时监控。
      </div>
    </aside>
  </section>
</template>

<style scoped>
.model-monitor {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
  padding: 16px 18px 18px;
  border-radius: 22px;
  container-type: inline-size;
  container-name: model-monitor;
}

/* 第十四轮：本地 PaddleOCR 监控侧栏（有本地 OCR 时主监控与侧栏并排）。 */
.model-monitor.has-local-ocr {
  flex-direction: row;
  align-items: flex-start;
  gap: 16px;
}

.monitor-main {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
  width: 100%;
}

.monitor-local-ocr {
  position: sticky;
  top: 12px;
  display: flex;
  flex: 0 0 252px;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding: 12px 13px 11px;
  background: linear-gradient(180deg, rgba(240, 253, 250, 0.92), rgba(255, 255, 255, 0.94));
  border: 1px solid rgba(15, 139, 141, 0.2);
  border-radius: 16px;
}

.ocr-side-head {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.ocr-side-title-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  justify-content: space-between;
}

.ocr-side-title {
  color: #0f172a;
  font-size: 13.5px;
  font-weight: 750;
  letter-spacing: -0.01em;
}

.ocr-side-state {
  display: inline-flex;
  gap: 5px;
  align-items: center;
  padding: 1px 7px;
  font-size: 11px;
  font-weight: 650;
  color: #64748b;
  background: rgba(148, 163, 184, 0.14);
  border-radius: 999px;
}

.ocr-side-state.is-running {
  color: #0f766e;
  background: rgba(20, 184, 166, 0.14);
}

.ocr-side-state.is-downloading {
  color: #92400e;
  background: rgba(245, 158, 11, 0.16);
}

.ocr-side-dot {
  width: 6px;
  height: 6px;
  background: currentColor;
  border-radius: 50%;
}

.ocr-side-sub {
  font-size: 11px;
  line-height: 1.45;
  color: #64748b;
}

.ocr-side-metrics {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}

.ocr-metric {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  padding: 6px 7px;
  background: rgba(255, 255, 255, 0.78);
  border: 1px solid rgba(15, 23, 42, 0.05);
  border-radius: 9px;
}

.ocr-metric-label {
  font-size: 10.5px;
  line-height: 1.35;
  color: #64748b;
}

.ocr-metric-value {
  overflow: hidden;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  font-weight: 700;
  line-height: 1.4;
  color: #0f172a;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ocr-side-download {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 7px 8px;
  font-size: 11px;
  color: #92400e;
  background: rgba(254, 243, 199, 0.7);
  border-radius: 9px;
}

.ocr-side-download-head {
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: space-between;
}

.ocr-side-download-bar {
  height: 5px;
  overflow: hidden;
  background: rgba(146, 64, 14, 0.14);
  border-radius: 999px;
}

.ocr-side-download-bar span {
  display: block;
  height: 100%;
  background: #f59e0b;
  border-radius: 999px;
  transition: width 0.2s ease;
}

.ocr-side-error {
  padding: 6px 8px;
  font-size: 11px;
  line-height: 1.45;
  color: #b91c1c;
  overflow-wrap: anywhere;
  background: rgba(254, 226, 226, 0.7);
  border-radius: 9px;
}

.ocr-side-foot {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 10.5px;
  line-height: 1.45;
  color: #64748b;
  overflow-wrap: anywhere;
}

.ocr-side-log {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ocr-side-note {
  padding-top: 6px;
  font-size: 10.5px;
  line-height: 1.45;
  color: #94a3b8;
  border-top: 1px dashed rgba(15, 23, 42, 0.08);
}

@media (max-width: 1180px) {
  .model-monitor.has-local-ocr {
    flex-direction: column;
  }

  .monitor-local-ocr {
    position: static;
    flex: none;
    width: 100%;
  }

  .ocr-side-metrics {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
}

@media (max-width: 760px) {
  .ocr-side-metrics {
    grid-template-columns: 1fr 1fr;
  }
}

/* ---- 头部 ---- */
.model-monitor-head {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 16px;
  align-items: flex-start;
  justify-content: space-between;
  min-width: 0;
}

.monitor-head-main {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.monitor-title-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  min-width: 0;
}

.monitor-title {
  color: #0f172a;
  font-size: 16px;
  font-weight: 750;
  letter-spacing: -0.01em;
}

.model-monitor-live {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  height: 22px;
  padding: 0 9px;
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
  white-space: nowrap;
  border-radius: 999px;
  transition: background-color 0.2s ease, color 0.2s ease, border-color 0.2s ease;
}

.model-monitor-live.is-on {
  color: #0f766e;
  background: rgba(16, 185, 129, 0.1);
  border: 1px solid rgba(16, 185, 129, 0.22);
}

.model-monitor-live.is-off {
  color: #64748b;
  background: rgba(148, 163, 184, 0.12);
  border: 1px solid rgba(148, 163, 184, 0.24);
}

.monitor-live-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
}

.model-monitor-live.is-on .monitor-live-dot {
  background: #10b981;
  box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.16);
  animation: monitor-pulse 1.6s ease-in-out infinite;
}

.model-monitor-live.is-off .monitor-live-dot {
  background: #94a3b8;
}

@keyframes monitor-pulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.45;
    transform: scale(0.82);
  }
}

.monitor-sampled {
  color: #94a3b8;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.monitor-load-error {
  max-width: 260px;
  overflow: hidden;
  color: #b45309;
  font-size: 11.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.monitor-gateway-line {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 8px;
  align-items: center;
  min-width: 0;
  color: #475569;
  font-size: 12px;
  line-height: 1.45;
}

.monitor-gateway-badge {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  color: var(--accent-ink, #0f5661);
  font-size: 10.5px;
  font-weight: 700;
  background: var(--accent-soft, #e6f6f4);
  border-radius: 6px;
}

.monitor-gateway-badge.is-off {
  color: #64748b;
  background: rgba(148, 163, 184, 0.14);
}

.monitor-gateway-name {
  color: #1e293b;
  font-weight: 650;
}

.monitor-gateway-model {
  max-width: 260px;
  padding: 1px 7px;
  overflow: hidden;
  color: #334155;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
  background: #f1f5f9;
  border-radius: 6px;
}

.monitor-gateway-state {
  display: inline-flex;
  gap: 5px;
  align-items: center;
  color: #334155;
  font-weight: 600;
}

.monitor-state-dot {
  flex: none;
  width: 6px;
  height: 6px;
  background: #94a3b8;
  border-radius: 50%;
}

.monitor-gateway-state[data-state='generating'] .monitor-state-dot,
.monitor-gateway-state[data-state='decode'] .monitor-state-dot,
.monitor-gateway-state[data-state='running'] .monitor-state-dot {
  background: #0f8b8d;
  box-shadow: 0 0 0 3px rgba(15, 139, 141, 0.14);
}

.monitor-gateway-state[data-state='reading'] .monitor-state-dot,
.monitor-gateway-state[data-state='prefill'] .monitor-state-dot,
.monitor-gateway-state[data-state='loading'] .monitor-state-dot {
  background: #d97706;
}

.monitor-gateway-state[data-state='idle'] .monitor-state-dot {
  background: #10b981;
}

.monitor-gateway-error {
  padding: 1px 6px;
  color: #92400e;
  font-size: 11px;
  background: #fffbeb;
  border: 1px solid rgba(180, 83, 9, 0.16);
  border-radius: 6px;
}

.monitor-gateway-tip {
  color: #64748b;
}

.monitor-head-tools {
  display: flex;
  flex: none;
  gap: 10px;
  align-items: center;
}

.monitor-slots {
  display: inline-flex;
  gap: 4px;
  align-items: center;
  height: 30px;
  padding: 0 9px;
  background: #f8fafc;
  border: 1px solid #eef2f6;
  border-radius: 999px;
}

.monitor-slots-label {
  margin-right: 2px;
  color: #94a3b8;
  font-size: 10.5px;
  font-weight: 600;
  white-space: nowrap;
}

.monitor-slot {
  width: 9px;
  height: 9px;
  background: #e2e8f0;
  border-radius: 3px;
  transition: background-color 0.2s ease, box-shadow 0.2s ease;
}

.monitor-slot.is-idle {
  background: #dbe4ea;
}

.monitor-slot.is-reading,
.monitor-slot.is-prefill,
.monitor-slot.is-prompt {
  background: #f59e0b;
  box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.16);
}

.monitor-slot.is-generating,
.monitor-slot.is-decode,
.monitor-slot.is-decoding,
.monitor-slot.is-running {
  background: var(--accent-bright, #0f8b8d);
  box-shadow: 0 0 0 2px rgba(var(--accent-bright-rgb, 15, 139, 141), 0.18);
}

.monitor-slot.is-offline {
  background: #e2e8f0;
  opacity: 0.55;
}

.monitor-refresh {
  display: inline-flex;
  gap: 5px;
  align-items: center;
  height: 30px;
  padding: 0 11px;
  color: #0f5661;
  font-family: inherit;
  font-size: 12px;
  font-weight: 650;
  cursor: pointer;
  background: #ffffff;
  border: 1px solid rgba(15, 139, 141, 0.24);
  border-radius: 999px;
  transition: border-color 0.16s ease, background-color 0.16s ease, box-shadow 0.16s ease;
}

.monitor-refresh:hover:not(:disabled) {
  background: #f0fbfa;
  border-color: rgba(15, 139, 141, 0.48);
}

.monitor-refresh:focus-visible {
  outline: 2px solid var(--accent, #0e7a7c);
  outline-offset: 2px;
}

.monitor-refresh:disabled {
  cursor: progress;
  opacity: 0.68;
}

.monitor-refresh-icon.is-spinning {
  animation: monitor-spin 0.9s linear infinite;
}

@keyframes monitor-spin {
  to {
    transform: rotate(360deg);
  }
}

/* ---- 四个指标 ---- */
.monitor-stats {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
}

.monitor-stat {
  min-width: 0;
  padding: 11px 13px 12px;
  background: linear-gradient(180deg, #f7fbfb 0%, #ffffff 100%);
  border: 1px solid rgba(15, 139, 141, 0.12);
  border-radius: 14px;
}

.monitor-stat-label {
  display: flex;
  gap: 6px;
  align-items: center;
  justify-content: space-between;
  color: #475569;
  font-size: 11.5px;
  font-weight: 650;
}

.monitor-stat-tag {
  padding: 1px 6px;
  color: #7c8b9a;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 9.5px;
  font-weight: 500;
  background: rgba(148, 163, 184, 0.12);
  border-radius: 5px;
}

.monitor-stat-value {
  margin-top: 6px;
  overflow: hidden;
  color: var(--accent-ink, #0f5661);
  font-size: 22px;
  font-variant-numeric: tabular-nums;
  font-weight: 750;
  letter-spacing: -0.015em;
  line-height: 1.15;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.monitor-stat-sub {
  margin-top: 5px;
  overflow: hidden;
  color: #64748b;
  font-size: 10.5px;
  line-height: 1.4;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ---- 网关明细 / 硬件 ---- */
.monitor-gateway-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 8px;
  align-items: center;
  min-width: 0;
}

.monitor-meta-item {
  display: inline-flex;
  gap: 5px;
  align-items: baseline;
  height: 26px;
  padding: 0 9px;
  color: #475569;
  font-size: 11px;
  line-height: 26px;
  white-space: nowrap;
  background: #f8fafc;
  border: 1px solid #eef2f6;
  border-radius: 999px;
}

.monitor-meta-label {
  color: #7c8b9a;
  font-size: 10.5px;
}

.monitor-meta-value {
  color: #1e293b;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.monitor-meta-item--hw {
  color: #475569;
  font-variant-numeric: tabular-nums;
  background: #f5f9fb;
  border-color: #e7eef3;
}

.monitor-gateway-note {
  padding: 8px 11px;
  color: #64748b;
  font-size: 11.5px;
  line-height: 1.55;
  background: #f8fafc;
  border: 1px dashed #dbe4ea;
  border-radius: 11px;
}

/* ---- 缓存与累计 ---- */
.monitor-cache {
  padding: 10px 12px;
  background: #fbfcfd;
  border: 1px solid #eef2f6;
  border-radius: 13px;
}

.monitor-cache-head {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  align-items: baseline;
  margin-bottom: 7px;
}

.monitor-cache-title {
  color: #334155;
  font-size: 12px;
  font-weight: 700;
}

.monitor-cache-hint {
  color: #94a3b8;
  font-size: 10.5px;
  line-height: 1.4;
}

.monitor-cache-items {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 8px;
  align-items: center;
}

.monitor-cache-item {
  display: inline-flex;
  gap: 4px;
  align-items: baseline;
  color: #64748b;
  font-size: 11px;
  white-space: nowrap;
}

.monitor-cache-item strong {
  color: #1e293b;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

/* ---- 区域标题 ---- */
.monitor-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding-top: 10px;
  border-top: 1px solid #f1f5f9;
}

.monitor-section-head,
.monitor-external-head {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  align-items: baseline;
  justify-content: space-between;
  min-width: 0;
}

.monitor-section-title {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  color: #0f172a;
  font-size: 13px;
  font-weight: 700;
}

.monitor-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 19px;
  height: 19px;
  padding: 0 6px;
  color: var(--accent-ink, #0f5661);
  font-size: 10.5px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  background: var(--accent-soft, #e6f6f4);
  border-radius: 999px;
}

.monitor-section-hint {
  color: #94a3b8;
  font-size: 10.5px;
  line-height: 1.4;
}

/* ---- 进行中调用 ---- */
.monitor-active-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.monitor-active-call {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 14px;
  align-items: center;
  justify-content: space-between;
  min-width: 0;
  padding: 9px 12px;
  background: linear-gradient(180deg, rgba(230, 246, 244, 0.72) 0%, #ffffff 100%);
  border: 1px solid rgba(15, 139, 141, 0.2);
  border-left: 3px solid var(--accent-bright, #0f8b8d);
  border-radius: 12px;
}

.monitor-active-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1 1 260px;
}

.monitor-active-line {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 9px;
  align-items: baseline;
  min-width: 0;
}

.monitor-active-context {
  color: #0f172a;
  font-size: 12.5px;
  font-weight: 700;
  overflow-wrap: anywhere;
}

.monitor-active-task {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 2px 7px;
  align-items: baseline;
  min-width: 0;
  font-size: 11px;
}

.monitor-task-label {
  color: #0f5661;
  font-weight: 650;
}

.monitor-task-source {
  color: #7c8b9a;
  font-size: 10.5px;
}

.monitor-active-sub {
  display: flex;
  flex-wrap: wrap;
  gap: 3px 8px;
  align-items: baseline;
  min-width: 0;
  color: #64748b;
  font-size: 11px;
}

.monitor-active-model {
  overflow: hidden;
  color: #334155;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.monitor-active-provider {
  color: #7c8b9a;
  font-size: 10.5px;
}

.monitor-role-tag {
  padding: 0 6px;
  color: #475569;
  font-size: 10px;
  background: #f1f5f9;
  border-radius: 5px;
}

.monitor-active-side {
  display: inline-flex;
  flex: none;
  gap: 8px;
  align-items: center;
}

.monitor-active-elapsed {
  color: #0f5661;
  font-size: 12px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

/* ---- 状态胶囊 ---- */
.monitor-state-pill {
  display: inline-flex;
  gap: 5px;
  align-items: center;
  height: 21px;
  padding: 0 8px;
  font-size: 10.5px;
  font-weight: 650;
  line-height: 1;
  white-space: nowrap;
  border-radius: 999px;
}

.monitor-pill-dot {
  flex: none;
  width: 5px;
  height: 5px;
  border-radius: 50%;
}

.monitor-state-pill.is-running {
  color: #0f766e;
  background: rgba(15, 139, 141, 0.12);
}

.monitor-state-pill.is-running .monitor-pill-dot {
  background: #0f8b8d;
  animation: monitor-pulse 1.6s ease-in-out infinite;
}

.monitor-state-pill.is-completed {
  color: #15803d;
  background: rgba(22, 163, 74, 0.1);
}

.monitor-state-pill.is-completed .monitor-pill-dot {
  background: #16a34a;
}

.monitor-state-pill.is-failed {
  color: #b91c1c;
  background: rgba(220, 38, 38, 0.09);
}

.monitor-state-pill.is-failed .monitor-pill-dot {
  background: #dc2626;
}

.monitor-state-pill.is-external {
  color: #64748b;
  background: rgba(148, 163, 184, 0.14);
}

.monitor-state-pill.is-external .monitor-pill-dot {
  background: #94a3b8;
}

/* ---- 空态 ---- */
.monitor-empty,
.monitor-recent-empty {
  padding: 13px 12px;
  color: #8a94a6;
  font-size: 11.5px;
  line-height: 1.5;
  text-align: center;
  background: #fbfcfd;
  border: 1px dashed #e2e8f0;
  border-radius: 11px;
}

/* ---- 最近调用表 ---- */
.monitor-recent-table {
  display: flex;
  flex-direction: column;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: thin;
}

.monitor-recent-row {
  display: grid;
  grid-template-columns:
    minmax(180px, 2.1fr)
    minmax(92px, 1.1fr)
    minmax(70px, 0.9fr)
    54px
    92px
    102px
    106px
    82px
    50px;
  gap: 8px;
  align-items: center;
  min-width: 0;
  padding: 7px 8px;
  border-bottom: 1px solid #f4f6f8;
}

.monitor-recent-row--head {
  padding-top: 2px;
  padding-bottom: 6px;
  color: #94a3b8;
  font-size: 10px;
  font-weight: 650;
  letter-spacing: 0.02em;
  white-space: nowrap;
  border-bottom: 1px solid #eef2f6;
}

.monitor-recent-call {
  border-radius: 9px;
  transition: background-color 0.14s ease;
}

.monitor-recent-call:hover {
  background: #fafcfd;
}

.monitor-recent-call > *,
.monitor-recent-row--head > * {
  min-width: 0;
}

/* 学生/题号允许折成两行：单题（如 `某学生(65分)1面 · 第 37（1） 题`）一行显示，
   多题（`第37（1）、…、39题`）换行显示而不是省略，避免隐藏题号。 */
.monitor-recent-context {
  color: #0f172a;
  font-size: 11.5px;
  font-weight: 650;
  line-height: 1.35;
  overflow-wrap: anywhere;
}

.monitor-recent-task {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.monitor-cell-main {
  display: block;
  overflow: hidden;
  color: #1e293b;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  line-height: 1.35;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.monitor-cell-sub {
  display: block;
  overflow: hidden;
  color: #8a94a6;
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  line-height: 1.35;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.monitor-recent-task .monitor-cell-main {
  color: #0f5661;
  font-weight: 650;
}

.monitor-recent-model {
  overflow: hidden;
  color: #475569;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.monitor-recent-duration {
  color: #334155;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.monitor-recent-tokens {
  overflow: hidden;
  color: #334155;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.monitor-recent-status {
  display: flex;
  justify-content: flex-start;
}

/* ---- 外部 / 未归属 ---- */
.monitor-external {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  margin-top: 8px;
  padding: 9px 10px 10px;
  background: #fbfcfd;
  border: 1px solid #eef2f6;
  border-radius: 12px;
}

.monitor-external-context {
  overflow: hidden;
  color: #64748b;
  font-size: 11.5px;
  font-weight: 650;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.monitor-external-request {
  border-bottom-color: #f1f5f9;
}

.monitor-external-request:last-child {
  border-bottom: 0;
}

/* ---- 容器自适应：1467 宽铺满；1052 内容宽（≈689）改卡片式，不横向溢出 ---- */
@container model-monitor (max-width: 980px) {
  .monitor-recent-table {
    gap: 8px;
    overflow: visible;
  }

  .monitor-recent-row--head {
    display: none;
  }

  .monitor-recent-call,
  .monitor-external-request {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 7px 12px;
    align-items: start;
    padding: 10px 11px;
    background: #ffffff;
    border: 1px solid #eef2f6;
    border-radius: 12px;
  }

  .monitor-recent-call:hover {
    background: #fbfdfd;
  }

  .monitor-recent-call > [role='cell'],
  .monitor-external-request > [role='cell'] {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
  }

  .monitor-recent-call > [role='cell']::before,
  .monitor-external-request > [role='cell']::before {
    display: block;
    margin-bottom: 1px;
    color: #94a3b8;
    font-size: 9.5px;
    font-weight: 650;
    letter-spacing: 0.02em;
    content: attr(data-label);
  }

  .monitor-recent-context,
  .monitor-external-context {
    grid-column: 1 / -1;
    font-size: 12.5px;
    white-space: normal;
    overflow-wrap: anywhere;
  }

  .monitor-recent-call > .monitor-recent-context::before,
  .monitor-external-request > .monitor-external-context::before {
    color: #94a3b8;
  }

  .monitor-recent-task,
  .monitor-recent-metric {
    display: flex;
    flex-direction: column;
    gap: 0;
  }

  .monitor-recent-model {
    white-space: normal;
    overflow-wrap: anywhere;
  }

  .monitor-recent-status {
    align-items: flex-start;
  }
}

@container model-monitor (max-width: 760px) {
  .model-monitor-head {
    flex-direction: column;
  }

  .monitor-head-tools {
    width: 100%;
    justify-content: space-between;
  }

  .monitor-stats {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .monitor-stat-value {
    font-size: 20px;
  }
}

@container model-monitor (max-width: 520px) {
  .monitor-stats {
    grid-template-columns: minmax(0, 1fr);
  }

  .monitor-recent-call,
  .monitor-external-request {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (prefers-reduced-motion: reduce) {
  .monitor-live-dot,
  .monitor-state-pill.is-running .monitor-pill-dot,
  .monitor-refresh-icon.is-spinning {
    animation: none;
  }
}
</style>
