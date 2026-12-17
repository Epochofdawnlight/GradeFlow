<script setup lang="ts">
/**
 * 全局设置 → 关于本程序（`/settings?tab=about`）：
 * 品牌与版本、致谢（NeuroMark / 文砚判 + GitHub 链接）、项目与发布链接、
 * 检查更新（GitHub Release + 国内镜像）与提交反馈入口。
 *
 * 渲染层不直接发起网络请求：版本、致谢、更新检查与反馈都经
 * `window.neuromark.app.*` 的 preload / IPC 完成；外部链接统一交给
 * `openExternal`（系统浏览器），并兼容未配置（`configured=false`）的现状。
 */
import { computed, onMounted, ref } from 'vue';
import { NButton } from 'naive-ui';
import logoUrl from '@/assets/logo.png';
import type {
  AppAboutAcknowledgement,
  AppAboutInfo,
  AppFeedbackInfo,
  AppFeedbackOpenResult,
  AppUpdateResult,
} from '@preload/contracts';

const APP_FALLBACK_NAME = '阅流';
const APP_FALLBACK_ENGLISH_NAME = 'GradeFlow';
const APP_FALLBACK_DESCRIPTION = '阅流（GradeFlow）· AI 阅卷桌面端';
const APP_FALLBACK_LICENSE = 'MIT';
const APP_FALLBACK_COPYRIGHT = '© 2026 阅流 GradeFlow';

/** 后端未返回致谢时仍保留对开源基础与早期探索的致谢。 */
const FALLBACK_ACKNOWLEDGEMENTS: AppAboutAcknowledgement[] = [
  {
    name: 'NeuroMark',
    role: '开源阅卷基础与工程框架；阅流沿用其版本序列继续迭代',
    url: 'https://github.com/BobH233/NeuroMark',
  },
  {
    name: '文砚判',
    role: '早期产品形态与阅卷流程设计；阅流在此基础上演进',
    url: null,
  },
];

/** 发布说明默认最多展示的字数，超出后可展开查看全文。 */
const NOTES_PREVIEW_LIMIT = 240;

const info = ref<AppAboutInfo | null>(null);
const loading = ref(true);
const error = ref('');

const feedbackInfo = ref<AppFeedbackInfo | null>(null);
const feedbackInfoLoading = ref(false);
const feedbackInfoError = ref('');

const checkingUpdate = ref(false);
const updateResult = ref<AppUpdateResult | null>(null);
const updateError = ref('');
const notesExpanded = ref(false);

const submittingFeedback = ref(false);
const feedbackResult = ref<AppFeedbackOpenResult | null>(null);
const feedbackError = ref('');

/** 外部链接打开失败（openExternal 返回 false 或抛错）时的行内提示。 */
const linkError = ref('');

const name = computed(() => info.value?.name?.trim() || APP_FALLBACK_NAME);
const englishName = computed(
  () => info.value?.englishName?.trim() || APP_FALLBACK_ENGLISH_NAME,
);
const version = computed(() => info.value?.version?.trim() || '0.0.0');
const description = computed(
  () => info.value?.description?.trim() || APP_FALLBACK_DESCRIPTION,
);
const license = computed(() => info.value?.license?.trim() || APP_FALLBACK_LICENSE);
const copyright = computed(
  () => info.value?.copyright?.trim() || APP_FALLBACK_COPYRIGHT,
);
const acknowledgements = computed<AppAboutAcknowledgement[]>(() => {
  const list = info.value?.acknowledgements ?? [];
  return list.length ? list : FALLBACK_ACKNOWLEDGEMENTS;
});
const projectUrl = computed(() => info.value?.projectUrl ?? null);
const releasesUrl = computed(() => info.value?.releasesUrl ?? null);

const updateConfigured = computed(
  () => updateResult.value?.configured ?? info.value?.updateConfigured ?? false,
);

const updateBadge = computed<{ label: string; cls: string }>(() => {
  const result = updateResult.value;
  if (!result) {
    return { label: '', cls: 'result-badge--warn' };
  }
  if (!result.configured) {
    return { label: '更新源未配置', cls: 'result-badge--warn' };
  }
  if (result.error || !result.latestVersion) {
    return { label: '检查失败', cls: 'result-badge--error' };
  }
  if (result.hasUpdate) {
    return { label: `发现 v${result.latestVersion}`, cls: 'result-badge--new' };
  }
  return { label: '已是最新', cls: 'result-badge--ok' };
});

const updateSourceLabel = computed(() => {
  switch (updateResult.value?.source) {
    case 'github':
      return 'GitHub Release';
    case 'mirror':
      return '国内镜像';
    default:
      return '';
  }
});

const publishedAtLabel = computed(() => formatDate(updateResult.value?.publishedAt ?? null));

const updateNotes = computed(() => (updateResult.value?.notes ?? '').trim());
const updateNotesTruncated = computed(
  () => updateNotes.value.length > NOTES_PREVIEW_LIMIT,
);
const updateNotesText = computed(() => {
  const text = updateNotes.value;
  if (!text || notesExpanded.value || text.length <= NOTES_PREVIEW_LIMIT) {
    return text;
  }
  return `${text.slice(0, NOTES_PREVIEW_LIMIT).trimEnd()}…`;
});

const updateGithubDownload = computed(
  () => updateResult.value?.downloads.github ?? null,
);
const updateMirrorDownload = computed(
  () => updateResult.value?.downloads.mirror ?? null,
);
/** 更新结果里的发布页；缺失但确认有新版时回退到阅流自己的 Releases 地址。 */
const updateReleaseLink = computed(
  () =>
    updateResult.value?.releaseUrl ??
    (updateResult.value?.hasUpdate ? releasesUrl.value : null),
);

const feedbackConfigured = computed(
  () => feedbackResult.value?.opened || feedbackInfo.value?.configured || false,
);
const feedbackUrl = computed(() => feedbackInfo.value?.url ?? null);
const feedbackInfoMessage = computed(() => feedbackInfo.value?.message ?? '');

/** 读取关于信息；失败时进入可重试的错误态。 */
async function loadAboutInfo(): Promise<void> {
  if (loading.value && info.value) {
    return;
  }
  loading.value = true;
  error.value = '';
  try {
    info.value = await window.neuromark.app.getAboutInfo();
  } catch (errorValue) {
    info.value = null;
    error.value = describeError(errorValue, '读取关于信息失败，请稍后重试。');
  } finally {
    loading.value = false;
  }
}

/** 反馈入口状态单独读取：读取失败不影响关于信息与更新检查。 */
async function loadFeedbackInfo(): Promise<void> {
  if (feedbackInfoLoading.value) {
    return;
  }
  feedbackInfoLoading.value = true;
  feedbackInfoError.value = '';
  try {
    feedbackInfo.value = await window.neuromark.app.getFeedbackInfo();
  } catch (errorValue) {
    feedbackInfo.value = null;
    feedbackInfoError.value = describeError(
      errorValue,
      '读取反馈入口状态失败，请稍后重试。',
    );
  } finally {
    feedbackInfoLoading.value = false;
  }
}

async function retryLoad(): Promise<void> {
  await Promise.all([loadAboutInfo(), loadFeedbackInfo()]);
}

async function handleCheckUpdate(): Promise<void> {
  if (checkingUpdate.value) {
    return;
  }
  checkingUpdate.value = true;
  updateError.value = '';
  notesExpanded.value = false;
  try {
    updateResult.value = await window.neuromark.app.checkForUpdates();
  } catch (errorValue) {
    updateResult.value = null;
    updateError.value = describeError(
      errorValue,
      '检查更新失败，请稍后重试或检查网络连接。',
    );
  } finally {
    checkingUpdate.value = false;
  }
}

async function handleOpenFeedback(): Promise<void> {
  if (submittingFeedback.value) {
    return;
  }
  submittingFeedback.value = true;
  feedbackError.value = '';
  try {
    feedbackResult.value = await window.neuromark.app.openFeedback();
  } catch (errorValue) {
    feedbackResult.value = null;
    feedbackError.value = describeError(
      errorValue,
      '打开反馈入口失败，请稍后重试。',
    );
  } finally {
    submittingFeedback.value = false;
  }
}

/** 统一经 main 进程的 openExternal 打开 http(s) 链接；失败时给出可见提示。 */
async function openExternalUrl(
  url: string | null | undefined,
  failureHint: string,
): Promise<boolean> {
  const target = String(url ?? '').trim();
  if (!target) {
    return false;
  }
  linkError.value = '';
  try {
    const opened = await window.neuromark.app.openExternal(target);
    if (!opened) {
      linkError.value = failureHint;
      return false;
    }
    return true;
  } catch (errorValue) {
    linkError.value = describeError(errorValue, failureHint);
    return false;
  }
}

function openGithub(url: string | null): void {
  void openExternalUrl(url, '无法打开 GitHub 链接，请稍后重试。');
}

function openFeedbackUrl(): void {
  void openExternalUrl(feedbackUrl.value, '无法打开反馈链接，请稍后重试。');
}

function describeError(errorValue: unknown, fallback: string): string {
  if (errorValue instanceof Error && errorValue.message.trim()) {
    return errorValue.message.trim();
  }
  if (typeof errorValue === 'string' && errorValue.trim()) {
    return errorValue.trim();
  }
  return fallback;
}

function formatDate(value: string | null): string {
  if (!value) {
    return '';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

onMounted(() => {
  void loadAboutInfo();
  void loadFeedbackInfo();
});
</script>

<template>
  <div class="about-panel">
    <!-- 加载态：与面板同构的骨架，避免内容跳动 ------------------------------ -->
    <div
      v-if="loading"
      class="about-loading"
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <div class="glass-panel about-skeleton-hero">
        <span class="skeleton-logo" aria-hidden="true" />
        <div class="skeleton-copy" aria-hidden="true">
          <span class="skeleton-bar skeleton-bar--lg" />
          <span class="skeleton-bar skeleton-bar--md" />
          <span class="skeleton-bar skeleton-bar--sm" />
        </div>
      </div>
      <div class="about-skeleton-grid" aria-hidden="true">
        <span class="skeleton-card" />
        <span class="skeleton-card" />
        <span class="skeleton-card" />
        <span class="skeleton-card" />
      </div>
      <span class="sr-only">正在读取版本与关于信息…</span>
    </div>

    <!-- 错误态：可重试 ------------------------------------------------------ -->
    <section
      v-else-if="error"
      class="glass-panel about-error"
      role="alert"
    >
      <div class="error-icon" aria-hidden="true">!</div>
      <div class="error-copy">
        <h3 class="error-title">读取关于信息失败</h3>
        <p class="error-desc">{{ error }}</p>
        <div class="error-actions">
          <n-button
            type="primary"
            size="small"
            :loading="loading"
            @click="retryLoad"
          >
            重试
          </n-button>
        </div>
      </div>
    </section>

    <template v-else>
      <!-- 品牌头 ------------------------------------------------------------ -->
      <section class="glass-panel about-hero" aria-labelledby="about-brand-title">
        <div class="about-logo-wrap">
          <img
            class="about-logo"
            :src="logoUrl"
            alt="阅流 GradeFlow 标志"
            width="76"
            height="76"
          />
        </div>
        <div class="about-hero-copy">
          <div class="about-identity">
            <div class="about-brand">
              <h2 id="about-brand-title" class="about-name">{{ name }}</h2>
              <span class="about-en">{{ englishName }}</span>
            </div>
            <span class="about-version-wrap">
              <span class="about-version-label">当前版本</span>
              <span class="about-version" :title="`当前版本 ${version}`">
                v{{ version }}
              </span>
            </span>
          </div>
          <p class="about-desc">{{ description }}</p>
          <p class="about-tagline">
            AI 阅卷桌面端 · 本地优先 · 数据与设置保存在本机
          </p>
          <div class="about-badges" aria-label="产品标签">
            <span class="about-badge">AI 阅卷</span>
            <span class="about-badge">本地优先</span>
            <span class="about-badge">{{ license }} 开源许可</span>
          </div>
        </div>
      </section>

      <p v-if="linkError" class="about-link-error" role="alert">
        {{ linkError }}
      </p>

      <div class="about-grid">
        <div class="about-col">
          <!-- 致谢：NeuroMark / 文砚判 与 GitHub 链接 ---------------------- -->
          <section
            class="glass-panel about-card about-ack"
            aria-labelledby="about-ack-title"
          >
            <div class="card-head">
              <div>
                <h3 id="about-ack-title" class="card-title">致谢</h3>
                <p class="card-copy">阅流站在开源阅卷基础与早期流程探索之上。</p>
              </div>
              <span class="card-chip">致谢</span>
            </div>

            <ul class="ack-list">
              <li
                v-for="item in acknowledgements"
                :key="item.name"
                class="ack-row"
              >
                <div class="ack-main">
                  <div class="ack-heading">
                    <span class="ack-name">{{ item.name }}</span>
                    <span v-if="item.url" class="ack-tag">开源项目</span>
                  </div>
                  <p class="ack-role">{{ item.role }}</p>
                  <a
                    v-if="item.url"
                    class="about-github-link"
                    :href="item.url"
                    target="_blank"
                    rel="noopener noreferrer"
                    :title="`在系统浏览器中打开 ${item.url}`"
                    @click.prevent="openGithub(item.url)"
                  >
                    <svg
                      class="about-link-icon"
                      viewBox="0 0 16 16"
                      width="13"
                      height="13"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.6"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M6.5 3.5H3.5v9h9v-3" />
                      <path d="M8.5 3.5h4v4" />
                      <path d="M12.5 3.5 6.8 9.2" />
                    </svg>
                    <span class="about-github-label">
                      在 GitHub 查看 {{ item.name }}
                    </span>
                    <span class="about-github-url">{{ item.url }}</span>
                  </a>
                </div>
              </li>
            </ul>

            <p class="about-ack-note">
              阅流沿用 NeuroMark 版本序列继续迭代，当前版本 {{ version }}。
            </p>
          </section>

          <!-- 项目与发布链接（尚未公开时提示） ---------------------------- -->
          <section
            class="glass-panel about-card about-project"
            aria-labelledby="about-project-title"
          >
            <div class="card-head">
              <div>
                <h3 id="about-project-title" class="card-title">项目与发布</h3>
                <p class="card-copy">
                  阅流自己的 GitHub 仓库与安装包发布页；尚未公开时先在这里提示。
                </p>
              </div>
            </div>

            <ul class="project-link-list">
              <li class="project-link-row">
                <div class="project-link-copy">
                  <span class="project-link-label">GitHub 仓库</span>
                  <span v-if="projectUrl" class="project-link-url">
                    {{ projectUrl }}
                  </span>
                  <span v-else class="about-pending">GitHub 仓库尚未公开</span>
                </div>
                <a
                  v-if="projectUrl"
                  class="about-project-link"
                  :href="projectUrl"
                  target="_blank"
                  rel="noopener noreferrer"
                  :title="`在系统浏览器中打开 ${projectUrl}`"
                  @click.prevent="
                    openExternalUrl(
                      projectUrl,
                      '无法打开 GitHub 仓库，请稍后重试。',
                    )
                  "
                >
                  打开仓库
                </a>
              </li>
              <li class="project-link-row">
                <div class="project-link-copy">
                  <span class="project-link-label">Releases</span>
                  <span v-if="releasesUrl" class="project-link-url">
                    {{ releasesUrl }}
                  </span>
                  <span v-else class="about-pending">Releases 待发布</span>
                </div>
                <a
                  v-if="releasesUrl"
                  class="about-project-link"
                  :href="releasesUrl"
                  target="_blank"
                  rel="noopener noreferrer"
                  :title="`在系统浏览器中打开 ${releasesUrl}`"
                  @click.prevent="
                    openExternalUrl(
                      releasesUrl,
                      '无法打开 Releases 页面，请稍后重试。',
                    )
                  "
                >
                  打开 Releases
                </a>
              </li>
            </ul>

            <p class="project-note">
              发布后链接会自动出现在这里；安装包与更新说明也会同步到 Releases。
            </p>
          </section>
        </div>

        <div class="about-col">
          <!-- 检查更新：GitHub Release + 国内镜像 -------------------------- -->
          <section
            class="glass-panel about-card about-update"
            aria-labelledby="about-update-title"
          >
            <div class="card-head">
              <div>
                <h3 id="about-update-title" class="card-title">检查更新</h3>
                <p class="card-copy">
                  从 GitHub Release 与国内镜像获取最新版本；检查由桌面端后端完成。
                </p>
              </div>
              <span class="card-chip card-chip--version">
                当前版本 v{{ version }}
              </span>
            </div>

            <div class="update-current">
              <div class="update-current-copy">
                <span class="update-current-label">当前版本</span>
                <span class="update-current-value">v{{ version }}</span>
              </div>
              <n-button
                class="about-check-update"
                type="primary"
                size="small"
                :loading="checkingUpdate"
                :disabled="checkingUpdate"
                @click="handleCheckUpdate"
              >
                检查更新
              </n-button>
            </div>

            <p
              v-if="!updateResult && !updateError && !updateConfigured"
              class="update-hint"
            >
              更新源尚未配置，发布后启用：届时会从 GitHub Release 与国内镜像检查最新版本，并在这里提供下载入口。
            </p>

            <div
              v-if="updateResult || updateError"
              class="about-update-result"
              :class="{
                'is-error': Boolean(updateError || updateResult?.error),
              }"
              role="status"
              aria-live="polite"
            >
              <template v-if="updateError">
                <div class="result-head">
                  <span class="result-badge result-badge--error">检查失败</span>
                  <span class="result-message">{{ updateError }}</span>
                </div>
              </template>

              <template v-else-if="updateResult">
                <div class="result-head">
                  <span class="result-badge" :class="updateBadge.cls">
                    {{ updateBadge.label }}
                  </span>
                  <span class="result-message">{{ updateResult.message }}</span>
                </div>

                <template v-if="!updateResult.configured">
                  <p class="result-explanation">
                    更新源尚未配置，发布后启用。当前版本
                    <strong>v{{ updateResult.currentVersion || version }}</strong>；发布到
                    GitHub Release 与国内镜像后，这里会显示最新版本、发布说明与下载按钮。
                  </p>
                </template>

                <template v-else>
                  <p v-if="updateResult.error" class="result-error" role="alert">
                    错误详情：{{ updateResult.error }}
                  </p>

                  <dl v-if="updateResult.latestVersion" class="update-meta">
                    <div class="update-meta-item">
                      <dt>当前版本</dt>
                      <dd>v{{ updateResult.currentVersion || version }}</dd>
                    </div>
                    <div class="update-meta-item">
                      <dt>最新版本</dt>
                      <dd>v{{ updateResult.latestVersion }}</dd>
                    </div>
                    <div v-if="updateSourceLabel" class="update-meta-item">
                      <dt>来源</dt>
                      <dd>{{ updateSourceLabel }}</dd>
                    </div>
                    <div v-if="publishedAtLabel" class="update-meta-item">
                      <dt>发布时间</dt>
                      <dd>{{ publishedAtLabel }}</dd>
                    </div>
                  </dl>

                  <div v-if="updateNotes" class="update-notes">
                    <div class="update-notes-head">
                      <span class="update-notes-title">发布说明</span>
                      <button
                        v-if="updateNotesTruncated"
                        type="button"
                        class="about-notes-toggle"
                        @click="notesExpanded = !notesExpanded"
                      >
                        {{ notesExpanded ? '收起' : '展开全部' }}
                      </button>
                    </div>
                    <p class="update-notes-body">{{ updateNotesText }}</p>
                  </div>

                  <div
                    v-if="
                      updateGithubDownload ||
                      updateMirrorDownload ||
                      updateReleaseLink
                    "
                    class="update-actions"
                  >
                    <a
                      v-if="updateGithubDownload"
                      class="about-download-github"
                      :href="updateGithubDownload"
                      target="_blank"
                      rel="noopener noreferrer"
                      @click.prevent="
                        openExternalUrl(
                          updateGithubDownload,
                          '无法打开 GitHub 下载链接，请稍后重试。',
                        )
                      "
                    >
                      GitHub 下载
                    </a>
                    <a
                      v-if="updateMirrorDownload"
                      class="about-download-mirror"
                      :href="updateMirrorDownload"
                      target="_blank"
                      rel="noopener noreferrer"
                      @click.prevent="
                        openExternalUrl(
                          updateMirrorDownload,
                          '无法打开国内镜像下载链接，请稍后重试。',
                        )
                      "
                    >
                      国内镜像下载
                    </a>
                    <a
                      v-if="updateReleaseLink"
                      class="about-release-link"
                      :href="updateReleaseLink"
                      target="_blank"
                      rel="noopener noreferrer"
                      @click.prevent="
                        openExternalUrl(
                          updateReleaseLink,
                          '无法打开发布页，请稍后重试。',
                        )
                      "
                    >
                      查看发布页
                    </a>
                  </div>
                  <p
                    v-else-if="updateResult.hasUpdate"
                    class="result-explanation"
                  >
                    该版本暂未提供下载地址，可稍后重试或前往 Releases 页面查看。
                  </p>
                </template>
              </template>
            </div>
          </section>

          <!-- 提交反馈：未配置时给说明，配置后打开链接 -------------------- -->
          <section
            class="glass-panel about-card about-feedback"
            aria-labelledby="about-feedback-title"
          >
            <div class="card-head">
              <div>
                <h3 id="about-feedback-title" class="card-title">提交反馈</h3>
                <p class="card-copy">
                  问题与建议可直接反馈；入口尚未开放时先查看说明。
                </p>
              </div>
              <span
                class="card-chip"
                :class="
                  feedbackConfigured
                    ? 'card-chip--ok'
                    : 'card-chip--pending'
                "
              >
                {{ feedbackConfigured ? '已开放' : '尚未开放' }}
              </span>
            </div>

            <p class="feedback-copy">
              反馈入口由桌面端后端统一打开；开放后点击即可前往反馈页面。
            </p>

            <div
              v-if="feedbackUrl"
              class="feedback-url-row"
            >
              <a
                class="about-feedback-url"
                :href="feedbackUrl"
                target="_blank"
                rel="noopener noreferrer"
                :title="`在系统浏览器中打开 ${feedbackUrl}`"
                @click.prevent="openFeedbackUrl"
              >
                打开反馈链接
              </a>
              <span class="about-link-url">{{ feedbackUrl }}</span>
            </div>

            <div class="about-action-row">
              <n-button
                class="about-feedback-btn"
                type="primary"
                size="small"
                :loading="submittingFeedback"
                :disabled="submittingFeedback"
                @click="handleOpenFeedback"
              >
                提交反馈
              </n-button>
              <n-button
                v-if="feedbackInfoError"
                size="small"
                secondary
                :loading="feedbackInfoLoading"
                @click="loadFeedbackInfo"
              >
                重试读取状态
              </n-button>
            </div>

            <div
              v-if="
                feedbackError ||
                feedbackInfoError ||
                feedbackResult ||
                feedbackInfoMessage
              "
              class="about-feedback-result"
              :class="{ 'is-error': Boolean(feedbackError || feedbackInfoError) }"
              role="status"
              aria-live="polite"
            >
              <template v-if="feedbackError">
                <span class="result-badge result-badge--error">打开失败</span>
                <span class="result-message">{{ feedbackError }}</span>
              </template>
              <template v-else-if="feedbackResult">
                <span
                  class="result-badge"
                  :class="
                    feedbackResult.opened
                      ? 'result-badge--ok'
                      : 'result-badge--warn'
                  "
                >
                  {{ feedbackResult.opened ? '已打开' : '尚未开放' }}
                </span>
                <span class="result-message">{{ feedbackResult.message }}</span>
              </template>
              <template v-else-if="feedbackInfoError">
                <span class="result-badge result-badge--error">读取失败</span>
                <span class="result-message">{{ feedbackInfoError }}</span>
              </template>
              <template v-else>
                <span
                  class="result-badge"
                  :class="
                    feedbackConfigured
                      ? 'result-badge--ok'
                      : 'result-badge--warn'
                  "
                >
                  {{ feedbackConfigured ? '已开放' : '尚未开放' }}
                </span>
                <span class="result-message">{{ feedbackInfoMessage }}</span>
              </template>
            </div>
          </section>
        </div>
      </div>

      <!-- 许可与版权 --------------------------------------------------------- -->
      <footer class="glass-panel about-footer">
        <div class="about-footer-main">
          <span class="about-license-badge">{{ license }}</span>
          <span class="about-copyright">{{ copyright }}</span>
        </div>
        <p class="about-footer-note">
          阅流（GradeFlow）· 本地优先的 AI 阅卷桌面端；版本、致谢与外部链接均由桌面端统一提供。
        </p>
      </footer>
    </template>
  </div>
</template>

<style scoped>
.about-panel {
  display: grid;
  gap: 12px;
  min-width: 0;
}

.about-card,
.about-hero,
.about-footer {
  min-width: 0;
}

.about-card {
  padding: 16px 18px;
}

.card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
}

.card-title {
  margin: 0;
  color: #0f172a;
  font-size: 15.5px;
  font-weight: 700;
  letter-spacing: -0.01em;
  line-height: 1.4;
}

.card-copy {
  margin: 4px 0 0;
  color: #64748b;
  font-size: 12.5px;
  line-height: 1.6;
}

.card-chip {
  flex: none;
  max-width: 46%;
  padding: 3px 9px;
  color: #475569;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  white-space: nowrap;
  background: rgba(148, 163, 184, 0.14);
  border: 1px solid rgba(148, 163, 184, 0.2);
  border-radius: 999px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.card-chip--version {
  color: var(--accent-ink, #0f5661);
  background: var(--accent-soft, #e6f6f4);
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.16);
  font-variant-numeric: tabular-nums;
}

.card-chip--ok {
  color: #166534;
  background: rgba(22, 163, 74, 0.12);
  border-color: rgba(22, 163, 74, 0.22);
}

.card-chip--pending {
  color: #92400e;
  background: rgba(245, 158, 11, 0.14);
  border-color: rgba(217, 119, 6, 0.22);
}

/* 品牌头 ------------------------------------------------------------------ */
.about-hero {
  position: relative;
  display: flex;
  align-items: center;
  gap: 18px;
  padding: 22px 24px;
  overflow: hidden;
  background:
    radial-gradient(
      120% 150% at 0% 0%,
      rgba(var(--accent-rgb, 14, 122, 124), 0.16),
      transparent 56%
    ),
    linear-gradient(135deg, rgba(255, 255, 255, 0.92), rgba(255, 255, 255, 0.78));
}

.about-hero::after {
  position: absolute;
  top: -52px;
  right: -44px;
  width: 168px;
  height: 168px;
  content: '';
  background: radial-gradient(
    circle,
    rgba(var(--accent-bright-rgb, 15, 139, 141), 0.14),
    transparent 68%
  );
  border-radius: 50%;
  pointer-events: none;
}

.about-logo-wrap,
.about-hero-copy {
  position: relative;
  z-index: 1;
}

.about-logo-wrap {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 96px;
  height: 96px;
  background: #ffffff;
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.16);
  border-radius: 26px;
  box-shadow: 0 10px 24px rgba(20, 56, 76, 0.1);
}

.about-logo {
  display: block;
  width: 76px;
  height: 76px;
  object-fit: contain;
  border-radius: 18px;
}

.about-hero-copy {
  min-width: 0;
}

.about-identity {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
}

.about-brand {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 9px;
  min-width: 0;
}

.about-name {
  margin: 0;
  color: #0f172a;
  font-size: 27px;
  font-weight: 800;
  letter-spacing: -0.02em;
  line-height: 1.15;
}

.about-en {
  color: var(--accent-ink, #0f5661);
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.06em;
  line-height: 1.5;
  text-transform: uppercase;
}

.about-version-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  background: rgba(255, 255, 255, 0.82);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.2);
  border-radius: 999px;
}

.about-version-label {
  color: #64748b;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.5;
}

.about-version {
  color: var(--accent-ink, #0f5661);
  font-family: 'SF Mono', 'JetBrains Mono', 'Consolas', monospace;
  font-size: 12.5px;
  font-weight: 700;
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
}

.about-desc {
  margin: 9px 0 0;
  color: #334155;
  font-size: 13.5px;
  font-weight: 600;
  line-height: 1.6;
}

.about-tagline {
  margin: 3px 0 0;
  color: #64748b;
  font-size: 12.5px;
  line-height: 1.65;
}

.about-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 10px;
}

.about-badge {
  display: inline-flex;
  align-items: center;
  min-height: 22px;
  padding: 1px 9px;
  color: #475569;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  background: rgba(255, 255, 255, 0.78);
  border: 1px solid rgba(148, 163, 184, 0.24);
  border-radius: 999px;
}

.about-link-error {
  margin: 0;
  padding: 9px 13px;
  color: #b42318;
  font-size: 12.5px;
  line-height: 1.6;
  background: rgba(239, 68, 68, 0.07);
  border: 1px solid rgba(220, 38, 38, 0.2);
  border-radius: 13px;
}

/* 主栅格 ------------------------------------------------------------------ */
.about-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: start;
  gap: 12px;
  min-width: 0;
}

.about-col {
  display: grid;
  gap: 12px;
  min-width: 0;
}

/* 致谢 -------------------------------------------------------------------- */
.ack-list {
  display: grid;
  gap: 9px;
  margin: 12px 0 0;
  padding: 0;
  list-style: none;
}

.ack-row {
  min-width: 0;
  padding: 11px 12px;
  background: rgba(248, 250, 252, 0.82);
  border: 1px solid rgba(148, 163, 184, 0.18);
  border-radius: 15px;
}

.ack-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.ack-name {
  color: #0f172a;
  font-size: 14px;
  font-weight: 700;
  line-height: 1.45;
}

.ack-tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  color: var(--accent-ink, #0f5661);
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.55;
  background: var(--accent-soft, #e6f6f4);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.14);
  border-radius: 999px;
}

.ack-role {
  margin: 4px 0 0;
  color: #475569;
  font-size: 12.5px;
  line-height: 1.65;
}

.about-github-link {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px 6px;
  max-width: 100%;
  margin-top: 8px;
  padding: 5px 9px;
  color: var(--accent-ink, #0f5661);
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.5;
  text-decoration: none;
  background: #ffffff;
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.22);
  border-radius: 10px;
  transition:
    background-color 0.16s ease,
    border-color 0.16s ease;
}

.about-github-link:hover {
  background: var(--accent-soft, #e6f6f4);
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.42);
}

.about-github-link:focus-visible,
.about-project-link:focus-visible,
.about-feedback-url:focus-visible,
.about-download-github:focus-visible,
.about-download-mirror:focus-visible,
.about-release-link:focus-visible,
.about-notes-toggle:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.about-link-icon {
  flex: none;
  color: var(--accent);
}

.about-github-label {
  min-width: 0;
}

.about-github-url {
  flex-basis: 100%;
  padding-left: 19px;
  color: #64748b;
  font-family: 'SF Mono', 'JetBrains Mono', 'Consolas', monospace;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1.6;
  overflow-wrap: anywhere;
  word-break: break-all;
}

.about-ack-note {
  margin: 11px 0 0;
  padding-top: 9px;
  color: #64748b;
  font-size: 12px;
  line-height: 1.65;
  border-top: 1px dashed rgba(148, 163, 184, 0.28);
}

/* 项目与发布 -------------------------------------------------------------- */
.project-link-list {
  display: grid;
  gap: 8px;
  margin: 12px 0 0;
  padding: 0;
  list-style: none;
}

.project-link-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  padding: 10px 12px;
  background: rgba(248, 250, 252, 0.82);
  border: 1px solid rgba(148, 163, 184, 0.18);
  border-radius: 14px;
}

.project-link-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 190px;
}

.project-link-label {
  color: #0f172a;
  font-size: 12.5px;
  font-weight: 700;
  line-height: 1.5;
}

.project-link-url {
  color: #64748b;
  font-family: 'SF Mono', 'JetBrains Mono', 'Consolas', monospace;
  font-size: 11.5px;
  line-height: 1.6;
  overflow-wrap: anywhere;
  word-break: break-all;
}

.about-pending {
  color: #92400e;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.6;
}

.about-project-link,
.about-feedback-url {
  flex: none;
  display: inline-flex;
  align-items: center;
  min-height: 28px;
  padding: 4px 12px;
  color: var(--accent-ink, #0f5661);
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.5;
  text-decoration: none;
  background: #ffffff;
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.25);
  border-radius: 999px;
  transition:
    background-color 0.16s ease,
    border-color 0.16s ease;
}

.about-project-link:hover,
.about-feedback-url:hover {
  background: var(--accent-soft, #e6f6f4);
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.44);
}

.project-note {
  margin: 10px 0 0;
  color: #64748b;
  font-size: 12px;
  line-height: 1.6;
}

/* 检查更新 ---------------------------------------------------------------- */
.update-current {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 12px;
  padding: 11px 12px;
  background: rgba(248, 250, 252, 0.82);
  border: 1px solid rgba(148, 163, 184, 0.18);
  border-radius: 15px;
}

.update-current-copy {
  display: flex;
  align-items: baseline;
  gap: 7px;
  min-width: 0;
}

.update-current-label {
  color: #64748b;
  font-size: 12px;
  line-height: 1.5;
}

.update-current-value {
  color: #0f172a;
  font-family: 'SF Mono', 'JetBrains Mono', 'Consolas', monospace;
  font-size: 16px;
  font-weight: 700;
  line-height: 1.3;
  font-variant-numeric: tabular-nums;
}

.update-hint {
  margin: 10px 0 0;
  padding: 8px 11px;
  color: #92400e;
  font-size: 12px;
  line-height: 1.65;
  background: rgba(245, 158, 11, 0.09);
  border: 1px solid rgba(217, 119, 6, 0.18);
  border-radius: 12px;
}

.about-update-result {
  display: grid;
  gap: 9px;
  margin-top: 10px;
  padding: 11px 12px;
  background: rgba(248, 250, 252, 0.88);
  border: 1px solid rgba(148, 163, 184, 0.2);
  border-radius: 15px;
}

.about-update-result.is-error {
  background: rgba(254, 242, 242, 0.75);
  border-color: rgba(220, 38, 38, 0.2);
}

.result-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 6px 8px;
  min-width: 0;
}

.result-badge {
  flex: none;
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  font-size: 12px;
  font-weight: 700;
  line-height: 1.6;
  border-radius: 999px;
  white-space: nowrap;
}

.result-badge--warn {
  color: #92400e;
  background: rgba(245, 158, 11, 0.16);
}

.result-badge--ok {
  color: #166534;
  background: rgba(22, 163, 74, 0.14);
}

.result-badge--new {
  color: var(--accent-ink, #0f5661);
  background: var(--accent-soft, #e6f6f4);
}

.result-badge--error {
  color: #b42318;
  background: rgba(239, 68, 68, 0.12);
}

.result-message {
  flex: 1 1 180px;
  min-width: 0;
  color: #334155;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.65;
  overflow-wrap: anywhere;
}

.result-explanation {
  margin: 0;
  color: #64748b;
  font-size: 12px;
  line-height: 1.7;
}

.result-explanation strong {
  color: #334155;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.result-error {
  margin: 0;
  color: #b42318;
  font-size: 12px;
  line-height: 1.65;
  overflow-wrap: anywhere;
}

.update-meta {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 7px 10px;
  margin: 0;
}

.update-meta-item {
  min-width: 0;
  padding: 7px 9px;
  background: #ffffff;
  border: 1px solid rgba(148, 163, 184, 0.16);
  border-radius: 11px;
}

.update-meta-item dt {
  color: #94a3b8;
  font-size: 11.5px;
  line-height: 1.5;
}

.update-meta-item dd {
  margin: 1px 0 0;
  color: #0f172a;
  font-size: 12.5px;
  font-weight: 700;
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}

.update-notes {
  padding: 9px 10px;
  background: #ffffff;
  border: 1px solid rgba(148, 163, 184, 0.16);
  border-radius: 11px;
}

.update-notes-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
}

.update-notes-title {
  color: #334155;
  font-size: 12px;
  font-weight: 700;
  line-height: 1.5;
}

.about-notes-toggle {
  padding: 1px 6px;
  color: var(--accent-ink, #0f5661);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  cursor: pointer;
  background: transparent;
  border: 0;
  border-radius: 6px;
}

.about-notes-toggle:hover {
  background: var(--accent-soft, #e6f6f4);
}

.update-notes-body {
  margin: 0;
  color: #475569;
  font-size: 12px;
  line-height: 1.7;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.update-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}

.about-download-github,
.about-download-mirror,
.about-release-link {
  display: inline-flex;
  align-items: center;
  min-height: 30px;
  padding: 5px 12px;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.5;
  text-decoration: none;
  border-radius: 999px;
  transition:
    background-color 0.16s ease,
    border-color 0.16s ease,
    color 0.16s ease;
}

.about-download-github {
  color: #ffffff;
  background: var(--accent, #0e7a7c);
  border: 1px solid var(--accent, #0e7a7c);
}

.about-download-github:hover {
  background: var(--accent-ink, #0f5661);
  border-color: var(--accent-ink, #0f5661);
}

.about-download-mirror {
  color: var(--accent-ink, #0f5661);
  background: #ffffff;
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.3);
}

.about-download-mirror:hover {
  background: var(--accent-soft, #e6f6f4);
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.46);
}

.about-release-link {
  color: #475569;
  background: #ffffff;
  border: 1px solid rgba(148, 163, 184, 0.28);
}

.about-release-link:hover {
  color: #0f172a;
  background: rgba(148, 163, 184, 0.12);
  border-color: rgba(148, 163, 184, 0.42);
}

/* 提交反馈 ---------------------------------------------------------------- */
.feedback-copy {
  margin: 11px 0 0;
  color: #475569;
  font-size: 12.5px;
  line-height: 1.65;
}

.feedback-url-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 9px;
  margin-top: 9px;
  padding: 9px 11px;
  background: rgba(248, 250, 252, 0.82);
  border: 1px solid rgba(148, 163, 184, 0.18);
  border-radius: 13px;
}

.about-link-url {
  min-width: 0;
  color: #64748b;
  font-family: 'SF Mono', 'JetBrains Mono', 'Consolas', monospace;
  font-size: 11.5px;
  line-height: 1.6;
  overflow-wrap: anywhere;
  word-break: break-all;
}

.about-action-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 11px;
}

.about-feedback-result {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 6px 8px;
  margin-top: 10px;
  padding: 9px 11px;
  background: rgba(248, 250, 252, 0.88);
  border: 1px solid rgba(148, 163, 184, 0.2);
  border-radius: 13px;
}

.about-feedback-result.is-error {
  background: rgba(254, 242, 242, 0.75);
  border-color: rgba(220, 38, 38, 0.2);
}

/* 许可与版权 -------------------------------------------------------------- */
.about-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  padding: 13px 18px;
}

.about-footer-main {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.about-license-badge {
  display: inline-flex;
  align-items: center;
  min-height: 22px;
  padding: 1px 9px;
  color: var(--accent-ink, #0f5661);
  font-size: 12px;
  font-weight: 700;
  line-height: 1.5;
  letter-spacing: 0.02em;
  background: var(--accent-soft, #e6f6f4);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.16);
  border-radius: 999px;
}

.about-copyright {
  color: #334155;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.6;
}

.about-footer-note {
  margin: 0;
  color: #64748b;
  font-size: 12px;
  line-height: 1.6;
}

/* 骨架 -------------------------------------------------------------------- */
.about-loading {
  display: grid;
  gap: 12px;
  min-width: 0;
}

.about-skeleton-hero {
  display: flex;
  align-items: center;
  gap: 18px;
  padding: 22px 24px;
}

.skeleton-logo {
  flex: none;
  width: 96px;
  height: 96px;
  background: rgba(148, 163, 184, 0.18);
  border-radius: 26px;
  animation: about-shimmer 1.4s ease-in-out infinite;
}

.skeleton-copy {
  flex: 1;
  display: grid;
  gap: 9px;
  min-width: 0;
}

.skeleton-bar {
  display: block;
  height: 13px;
  background: rgba(148, 163, 184, 0.22);
  border-radius: 999px;
  animation: about-shimmer 1.4s ease-in-out infinite;
}

.skeleton-bar--lg {
  width: min(240px, 48%);
  height: 24px;
}

.skeleton-bar--md {
  width: min(420px, 78%);
}

.skeleton-bar--sm {
  width: min(300px, 58%);
}

.about-skeleton-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.skeleton-card {
  display: block;
  height: 172px;
  background: rgba(148, 163, 184, 0.13);
  border: 1px solid rgba(148, 163, 184, 0.12);
  border-radius: 24px;
  animation: about-shimmer 1.4s ease-in-out infinite;
}

@keyframes about-shimmer {
  0%,
  100% {
    opacity: 0.55;
  }

  50% {
    opacity: 1;
  }
}

/* 错误态 ------------------------------------------------------------------ */
.about-error {
  display: flex;
  align-items: flex-start;
  gap: 16px;
  padding: 24px 26px;
}

.error-icon {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  color: #b42318;
  font-size: 20px;
  font-weight: 800;
  line-height: 1;
  background: rgba(239, 68, 68, 0.1);
  border-radius: 14px;
}

.error-copy {
  min-width: 0;
}

.error-title {
  margin: 2px 0 6px;
  color: #0f172a;
  font-size: 17px;
  font-weight: 700;
  line-height: 1.4;
}

.error-desc {
  margin: 0;
  max-width: 680px;
  color: #475569;
  font-size: 13px;
  line-height: 1.75;
  overflow-wrap: anywhere;
}

.error-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 14px;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

/* 圆角 / 纯白主题适配 ------------------------------------------------------ */
:global(html[data-radius='round']) .ack-row,
:global(html[data-radius='round']) .project-link-row,
:global(html[data-radius='round']) .update-current,
:global(html[data-radius='round']) .about-update-result,
:global(html[data-radius='round']) .about-feedback-result,
:global(html[data-radius='round']) .about-hero,
:global(html[data-radius='round']) .about-card,
:global(html[data-radius='round']) .about-footer {
  border-radius: 22px;
}

:global(html[data-surface='plain']) .ack-row,
:global(html[data-surface='plain']) .project-link-row,
:global(html[data-surface='plain']) .update-current,
:global(html[data-surface='plain']) .about-update-result,
:global(html[data-surface='plain']) .about-feedback-result,
:global(html[data-surface='plain']) .feedback-url-row,
:global(html[data-surface='plain']) .about-hero {
  background: #ffffff;
}

@media (max-width: 1020px) {
  .about-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .about-skeleton-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (max-width: 720px) {
  .about-hero {
    align-items: flex-start;
    padding: 18px;
  }

  .about-logo-wrap {
    width: 72px;
    height: 72px;
    border-radius: 20px;
  }

  .about-logo {
    width: 56px;
    height: 56px;
    border-radius: 14px;
  }

  .about-name {
    font-size: 23px;
  }

  .about-error {
    padding: 20px;
  }

  .skeleton-logo {
    width: 72px;
    height: 72px;
    border-radius: 20px;
  }
}

@media (max-width: 520px) {
  .about-hero {
    flex-direction: column;
    gap: 12px;
  }

  .update-meta {
    grid-template-columns: minmax(0, 1fr);
  }

  .card-head {
    flex-wrap: wrap;
  }

  .card-chip {
    max-width: 100%;
  }
}
</style>
