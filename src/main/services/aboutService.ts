/**
 * 第九轮：关于本程序 / 检查更新 / 提交反馈。
 *
 * 品牌：阅流（GradeFlow）；版本号继续沿用 NeuroMark 的版本序列。
 *
 * 更新源与反馈链接尚未发布，默认留空：
 * - 发布后只需在 `GRADE_FLOW_LINKS`（或环境变量）里填入链接即可启用；
 * - GitHub Release：填入 latest release API（如
 *   `https://api.github.com/repos/<owner>/<repo>/releases/latest`）；
 * - 国内镜像：填入返回同结构 JSON 的地址（`tag_name/version`、`assets` 或
 *   `downloadUrl`、`html_url/releaseUrl`、`body/notes`、`published_at/publishedAt`）；
 * - 反馈：填入反馈表单/Issue 链接。
 */
import type {
  AppAboutInfo,
  AppFeedbackInfo,
  AppUpdateResult,
} from '@preload/contracts';

export const GRADE_FLOW_BRAND = {
  name: '阅流',
  englishName: 'GradeFlow',
  description: '阅流（GradeFlow）· AI 阅卷桌面端',
  license: 'MIT',
  copyright: '© 2026 阅流 GradeFlow',
} as const;

export const NEUROMARK_GITHUB_URL = 'https://github.com/BobH233/NeuroMark';
export const NEUROMARK_RELEASES_URL =
  'https://github.com/BobH233/NeuroMark/releases';

export interface GradeFlowLinks {
  /** 阅流自己的 GitHub 仓库（尚未发布时留空）。 */
  projectUrl: string;
  /** 阅流 Releases 页面（尚未发布时留空）。 */
  releasesUrl: string;
  /** GitHub latest release API；留空则跳过 GitHub 源。 */
  githubUpdateApi: string;
  /** 国内镜像更新源地址；留空则跳过镜像源。 */
  mirrorUpdateUrl: string;
  /** 提交反馈链接；留空时反馈接口返回 configured=false。 */
  feedbackUrl: string;
}

function readEnv(name: string): string {
  return String(process.env[name] ?? '').trim();
}

export function getGradeFlowLinks(): GradeFlowLinks {
  return {
    projectUrl: readEnv('GRADEFLOW_PROJECT_URL'),
    releasesUrl: readEnv('GRADEFLOW_RELEASES_URL'),
    githubUpdateApi: readEnv('GRADEFLOW_UPDATE_GITHUB_API'),
    mirrorUpdateUrl: readEnv('GRADEFLOW_UPDATE_MIRROR_URL'),
    feedbackUrl: readEnv('GRADEFLOW_FEEDBACK_URL'),
  };
}

function safeUrl(value: unknown): string | null {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function getAboutInfo(
  version: string,
  links: GradeFlowLinks = getGradeFlowLinks(),
): AppAboutInfo {
  const updateConfigured = Boolean(
    links.githubUpdateApi || links.mirrorUpdateUrl,
  );
  return {
    name: GRADE_FLOW_BRAND.name,
    englishName: GRADE_FLOW_BRAND.englishName,
    version: String(version || '').trim() || '0.0.0',
    description: GRADE_FLOW_BRAND.description,
    acknowledgements: [
      {
        name: 'NeuroMark',
        role: '开源阅卷基础与工程框架；阅流沿用其版本序列继续迭代',
        url: NEUROMARK_GITHUB_URL,
      },
      {
        name: '文砚判',
        role: '早期产品形态与阅卷流程设计；阅流在此基础上演进',
        url: null,
      },
    ],
    projectUrl: safeUrl(links.projectUrl),
    releasesUrl: safeUrl(links.releasesUrl),
    updateConfigured,
    feedbackConfigured: Boolean(safeUrl(links.feedbackUrl)),
    license: GRADE_FLOW_BRAND.license,
    copyright: GRADE_FLOW_BRAND.copyright,
  };
}

export function getFeedbackInfo(
  links: GradeFlowLinks = getGradeFlowLinks(),
): AppFeedbackInfo {
  const url = safeUrl(links.feedbackUrl);
  if (!url) {
    return {
      configured: false,
      url: null,
      message: '反馈入口尚未开放；后续版本会在这里提供提交反馈的链接。',
    };
  }
  return {
    configured: true,
    url,
    message: '可通过反馈入口提交问题与建议。',
  };
}

// ---------------------------------------------------------------------------
// 检查更新
// ---------------------------------------------------------------------------

export interface ReleaseAsset {
  name: string;
  url: string;
}

export interface NormalizedRelease {
  version: string;
  releaseUrl: string | null;
  notes: string | null;
  publishedAt: string | null;
  downloads: {
    github: string | null;
    mirror: string | null;
  };
}

/** 归一化版本号：去 v/空白，限制为可比较的字符；支持 `1.2.3` 与 `1.2.3-beta.1`。 */
export function normalizeVersion(raw: unknown): string {
  const text = String(raw ?? '').trim().replace(/^v/i, '');
  const match = text.match(/^(\d+(?:\.\d+)*)(?:[-+]([0-9A-Za-z.-]+))?/);
  if (!match) {
    return '';
  }
  return match[1] + (match[2] ? `-${match[2]}` : '');
}

function versionParts(version: string): {
  nums: number[];
  pre: string | null;
} {
  const [core, pre] = version.split('-', 2);
  const nums = core.split('.').map((part) => {
    const value = Number(part);
    return Number.isFinite(value) ? value : 0;
  });
  while (nums.length < 3) {
    nums.push(0);
  }
  return { nums, pre: pre || null };
}

function comparePre(a: string | null, b: string | null): number {
  if (a === b) {
    return 0;
  }
  // 正式版高于预发布版。
  if (!a) {
    return 1;
  }
  if (!b) {
    return -1;
  }
  const left = a.split('.');
  const right = b.split('.');
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const l = left[i];
    const r = right[i];
    if (l === r) {
      continue;
    }
    if (l === undefined) {
      return -1;
    }
    if (r === undefined) {
      return 1;
    }
    const ln = /^\d+$/.test(l) ? Number(l) : null;
    const rn = /^\d+$/.test(r) ? Number(r) : null;
    if (ln != null && rn != null) {
      return ln === rn ? 0 : ln > rn ? 1 : -1;
    }
    return l > r ? 1 : -1;
  }
  return 0;
}

/** 比较两个版本：a > b 返回 1，a < b 返回 -1，相等返回 0；无法解析时按字符串比较。 */
export function compareVersions(a: string, b: string): number {
  const left = normalizeVersion(a);
  const right = normalizeVersion(b);
  if (!left || !right) {
    return String(a).localeCompare(String(b));
  }
  const lp = versionParts(left);
  const rp = versionParts(right);
  const length = Math.max(lp.nums.length, rp.nums.length, 3);
  for (let i = 0; i < length; i += 1) {
    const l = lp.nums[i] ?? 0;
    const r = rp.nums[i] ?? 0;
    if (l !== r) {
      return l > r ? 1 : -1;
    }
  }
  return comparePre(lp.pre, rp.pre);
}

/** 从 release 的 assets 里选一个适合 Windows 的安装包；没有则返回 null。 */
export function pickWindowsAsset(assets: unknown): string | null {
  if (!Array.isArray(assets)) {
    return null;
  }
  const list: ReleaseAsset[] = [];
  for (const item of assets) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const record = item as Record<string, unknown>;
    const name = String(record.name ?? '').trim();
    const url = safeUrl(
      record.browser_download_url ?? record.downloadUrl ?? record.url,
    );
    if (url) {
      list.push({ name, url });
    }
  }
  if (!list.length) {
    return null;
  }
  const patterns = [
    /(?:setup|installer)[^/]*\.exe$/i,
    /\.exe$/i,
    /\.msi$/i,
    /\.zip$/i,
    /\.7z$/i,
  ];
  for (const pattern of patterns) {
    const hit = list.find((asset) => pattern.test(asset.name));
    if (hit) {
      return hit.url;
    }
  }
  return list[0]?.url ?? null;
}

function normalizeRelease(
  raw: unknown,
  source: 'github' | 'mirror',
): NormalizedRelease | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const version = normalizeVersion(
    record.tag_name ?? record.version ?? record.name,
  );
  if (!version) {
    return null;
  }
  const assets = Array.isArray(record.assets) ? record.assets : [];
  let assetUrl = pickWindowsAsset(assets);
  if (!assetUrl) {
    assetUrl = safeUrl(
      record.downloadUrl ??
        record.download_url ??
        (record.downloads && typeof record.downloads === 'object'
          ? (record.downloads as Record<string, unknown>)[source]
          : null),
    );
  }
  const releaseUrl = safeUrl(
    record.html_url ?? record.releaseUrl ?? record.release_url,
  );
  const notes =
    typeof record.body === 'string'
      ? record.body
      : typeof record.notes === 'string'
        ? record.notes
        : typeof record.changelog === 'string'
          ? record.changelog
          : null;
  const publishedAtRaw = record.published_at ?? record.publishedAt;
  const publishedAt =
    typeof publishedAtRaw === 'string' && publishedAtRaw.trim()
      ? publishedAtRaw.trim()
      : null;
  return {
    version,
    releaseUrl,
    notes,
    publishedAt,
    downloads: {
      github: source === 'github' ? assetUrl : null,
      mirror: source === 'mirror' ? assetUrl : null,
    },
  };
}

export interface CheckUpdateOptions {
  currentVersion: string;
  links?: GradeFlowLinks;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

async function fetchJson(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'GradeFlow-UpdateChecker',
      },
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 检查更新：并行请求 GitHub Release 与国内镜像源，取版本更高者；
 * 下载地址分别保留 GitHub 资产与镜像资产（两者版本一致时互补）。
 * 未配置任何更新源时返回 `configured=false`；全部源失败时返回 error，不抛异常。
 */
export async function checkForUpdates(
  options: CheckUpdateOptions,
): Promise<AppUpdateResult> {
  const links = options.links ?? getGradeFlowLinks();
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 9000;
  const currentVersion = normalizeVersion(options.currentVersion) || '0.0.0';
  const checkedAt = new Date().toISOString();
  const githubUrl = safeUrl(links.githubUpdateApi);
  const mirrorUrl = safeUrl(links.mirrorUpdateUrl);

  if (!githubUrl && !mirrorUrl) {
    return {
      checkedAt,
      configured: false,
      currentVersion,
      latestVersion: null,
      hasUpdate: false,
      source: 'none',
      releaseUrl: null,
      notes: null,
      publishedAt: null,
      downloads: { github: null, mirror: null },
      message: '更新源尚未配置；发布到 GitHub Release / 国内镜像后，在这里即可检查并下载新版本。',
      error: null,
    };
  }

  const errors: string[] = [];
  const releases: NormalizedRelease[] = [];
  const tasks: Array<Promise<void>> = [];
  if (githubUrl) {
    tasks.push(
      fetchJson(githubUrl, fetchImpl, timeoutMs)
        .then((data) => {
          const normalized = normalizeRelease(data, 'github');
          if (normalized) {
            releases.push(normalized);
          } else {
            errors.push('GitHub Release 返回内容无法识别');
          }
        })
        .catch((error) => {
          errors.push(
            `GitHub Release 读取失败：${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }),
    );
  }
  if (mirrorUrl) {
    tasks.push(
      fetchJson(mirrorUrl, fetchImpl, timeoutMs)
        .then((data) => {
          const normalized = normalizeRelease(data, 'mirror');
          if (normalized) {
            releases.push(normalized);
          } else {
            errors.push('国内镜像返回内容无法识别');
          }
        })
        .catch((error) => {
          errors.push(
            `国内镜像读取失败：${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }),
    );
  }
  await Promise.all(tasks);

  if (!releases.length) {
    return {
      checkedAt,
      configured: true,
      currentVersion,
      latestVersion: null,
      hasUpdate: false,
      source: 'none',
      releaseUrl: null,
      notes: null,
      publishedAt: null,
      downloads: { github: null, mirror: null },
      message: '检查更新失败，请稍后重试或检查网络与更新源配置。',
      error: errors.join('；') || '未知错误',
    };
  }

  releases.sort((a, b) => compareVersions(b.version, a.version));
  const best = releases[0];
  // 另一来源若提供同一版本，补齐另一个下载通道。
  for (const other of releases.slice(1)) {
    if (compareVersions(other.version, best.version) !== 0) {
      continue;
    }
    best.releaseUrl = best.releaseUrl ?? other.releaseUrl;
    best.notes = best.notes ?? other.notes;
    best.publishedAt = best.publishedAt ?? other.publishedAt;
    best.downloads.github = best.downloads.github ?? other.downloads.github;
    best.downloads.mirror = best.downloads.mirror ?? other.downloads.mirror;
  }
  // 若同一版本只在一个来源出现，但另一个来源的 release 也声明了该版本（通常不会），
  // 保持缺失即可，由界面提示“该来源暂无下载”。
  const source: 'github' | 'mirror' =
    githubUrl &&
    releases.some(
      (item) =>
        item.downloads.github &&
        compareVersions(item.version, best.version) === 0,
    )
      ? 'github'
      : 'mirror';
  const hasUpdate = compareVersions(best.version, currentVersion) > 0;
  const downloadParts: string[] = [];
  if (best.downloads.github) {
    downloadParts.push('GitHub');
  }
  if (best.downloads.mirror) {
    downloadParts.push('国内镜像');
  }
  return {
    checkedAt,
    configured: true,
    currentVersion,
    latestVersion: best.version,
    hasUpdate,
    source,
    releaseUrl: best.releaseUrl,
    notes: best.notes,
    publishedAt: best.publishedAt,
    downloads: best.downloads,
    message: hasUpdate
      ? `发现新版本 ${best.version}（当前 ${currentVersion}），可从${
          downloadParts.length ? downloadParts.join(' / ') : '发布页'
        }下载。`
      : `当前已是最新版本 ${currentVersion}。`,
    error: null,
  };
}
