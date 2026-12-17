import { describe, expect, it } from 'vitest';
import {
  checkForUpdates,
  compareVersions,
  getAboutInfo,
  getFeedbackInfo,
  normalizeVersion,
  pickWindowsAsset,
  type GradeFlowLinks,
} from '../../src/main/services/aboutService';

const baseLinks: GradeFlowLinks = {
  projectUrl: '',
  releasesUrl: '',
  githubUpdateApi: '',
  mirrorUpdateUrl: '',
  feedbackUrl: '',
};

function githubRelease(version: string, extra: Record<string, unknown> = {}) {
  return {
    tag_name: `v${version}`,
    html_url: `https://github.com/example/GradeFlow/releases/tag/v${version}`,
    body: `更新说明 ${version}`,
    published_at: '2026-12-16T10:00:00Z',
    assets: [
      {
        name: `阅流-${version}-windows-x64-setup.exe`,
        browser_download_url: `https://github.com/example/GradeFlow/releases/download/v${version}/setup.exe`,
      },
    ],
    ...extra,
  };
}

const jsonResponse = (data: unknown, ok = true, status = 200) =>
  ({
    ok,
    status,
    json: async () => data,
  }) as unknown as Response;

describe('aboutService', () => {
  it('品牌信息：阅流/GradeFlow、致谢 NeuroMark 与文砚判、版本沿用传入版本', () => {
    const info = getAboutInfo('0.3.7', baseLinks);
    expect(info.name).toBe('阅流');
    expect(info.englishName).toBe('GradeFlow');
    expect(info.version).toBe('0.3.7');
    expect(info.acknowledgements.map((a) => a.name)).toEqual([
      'NeuroMark',
      '文砚判',
    ]);
    expect(info.acknowledgements[0].url).toContain('github.com/BobH233/NeuroMark');
    expect(info.projectUrl).toBeNull();
    expect(info.releasesUrl).toBeNull();
    expect(info.updateConfigured).toBe(false);
    expect(info.feedbackConfigured).toBe(false);
    expect(info.license).toBe('MIT');
    expect(info.description).toContain('阅流');
  });

  it('配置链接后 about/feedback 标记为可用', () => {
    const info = getAboutInfo('0.3.7', {
      ...baseLinks,
      projectUrl: 'https://github.com/example/GradeFlow',
      releasesUrl: 'https://github.com/example/GradeFlow/releases',
      githubUpdateApi: 'https://api.github.com/repos/example/GradeFlow/releases/latest',
      feedbackUrl: 'https://github.com/example/GradeFlow/issues/new',
    });
    expect(info.projectUrl).toBe('https://github.com/example/GradeFlow');
    expect(info.releasesUrl).toBe('https://github.com/example/GradeFlow/releases');
    expect(info.updateConfigured).toBe(true);
    expect(info.feedbackConfigured).toBe(true);
    const feedback = getFeedbackInfo({
      ...baseLinks,
      feedbackUrl: 'https://github.com/example/GradeFlow/issues/new',
    });
    expect(feedback.configured).toBe(true);
    expect(feedback.url).toBe('https://github.com/example/GradeFlow/issues/new');
  });

  it('未配置反馈链接时给出说明而不是报错', () => {
    const feedback = getFeedbackInfo(baseLinks);
    expect(feedback.configured).toBe(false);
    expect(feedback.url).toBeNull();
    expect(feedback.message).toContain('尚未开放');
  });

  it('版本归一化与比较', () => {
    expect(normalizeVersion('v0.3.7')).toBe('0.3.7');
    expect(normalizeVersion(' 1.2.3-beta.1 ')).toBe('1.2.3-beta.1');
    expect(normalizeVersion('not-a-version')).toBe('');
    expect(compareVersions('0.3.7', '0.3.6')).toBe(1);
    expect(compareVersions('0.3.6', '0.3.7')).toBe(-1);
    expect(compareVersions('v0.3.7', '0.3.7')).toBe(0);
    expect(compareVersions('0.10.0', '0.9.9')).toBe(1);
    expect(compareVersions('1.0.0', '1.0.0-beta.1')).toBe(1);
    expect(compareVersions('1.0.0-beta.2', '1.0.0-beta.1')).toBe(1);
  });

  it('挑选 Windows 安装包（优先 setup.exe，其次 exe/msi/zip）', () => {
    expect(
      pickWindowsAsset([
        { name: 'notes.txt', browser_download_url: 'https://x/notes.txt' },
        { name: '阅流-0.3.7-windows-x64-setup.exe', browser_download_url: 'https://x/setup.exe' },
        { name: 'other.exe', browser_download_url: 'https://x/other.exe' },
      ]),
    ).toBe('https://x/setup.exe');
    expect(
      pickWindowsAsset([{ name: 'foo.zip', browser_download_url: 'https://x/foo.zip' }]),
    ).toBe('https://x/foo.zip');
    expect(pickWindowsAsset([])).toBeNull();
  });

  it('未配置更新源时返回 configured=false，不发起请求', async () => {
    let called = 0;
    const fetchImpl = (async () => {
      called += 1;
      return jsonResponse({});
    }) as unknown as typeof fetch;
    const result = await checkForUpdates({
      currentVersion: '0.3.7',
      links: baseLinks,
      fetchImpl,
    });
    expect(called).toBe(0);
    expect(result.configured).toBe(false);
    expect(result.hasUpdate).toBe(false);
    expect(result.source).toBe('none');
    expect(result.message).toContain('更新源尚未配置');
  });

  it('GitHub Release 有更高版本：返回版本、下载地址与说明', async () => {
    const result = await checkForUpdates({
      currentVersion: '0.3.7',
      links: {
        ...baseLinks,
        githubUpdateApi: 'https://api.github.com/repos/example/GradeFlow/releases/latest',
      },
      fetchImpl: (async (url: string) => {
        expect(String(url)).toContain('api.github.com');
        return jsonResponse(githubRelease('0.4.0'));
      }) as unknown as typeof fetch,
    });
    expect(result.configured).toBe(true);
    expect(result.hasUpdate).toBe(true);
    expect(result.latestVersion).toBe('0.4.0');
    expect(result.source).toBe('github');
    expect(result.downloads.github).toContain('setup.exe');
    expect(result.downloads.mirror).toBeNull();
    expect(result.releaseUrl).toContain('github.com/example/GradeFlow/releases');
    expect(result.notes).toContain('更新说明');
    expect(result.message).toContain('发现新版本 0.4.0');
  });

  it('已是最高版本时 hasUpdate=false', async () => {
    const result = await checkForUpdates({
      currentVersion: '0.4.0',
      links: { ...baseLinks, githubUpdateApi: 'https://api.github.com/latest' },
      fetchImpl: (async () => jsonResponse(githubRelease('0.4.0'))) as unknown as typeof fetch,
    });
    expect(result.hasUpdate).toBe(false);
    expect(result.message).toContain('已是最新版本');
  });

  it('GitHub 失败时回退国内镜像', async () => {
    const result = await checkForUpdates({
      currentVersion: '0.3.7',
      links: {
        ...baseLinks,
        githubUpdateApi: 'https://api.github.com/latest',
        mirrorUpdateUrl: 'https://mirror.example.com/gradeflow/latest.json',
      },
      fetchImpl: (async (url: string) => {
        if (String(url).includes('api.github.com')) {
          throw new Error('network down');
        }
        return jsonResponse({
          version: '0.4.0',
          releaseUrl: 'https://mirror.example.com/gradeflow/0.4.0',
          notes: '镜像说明',
          publishedAt: '2026-12-16T10:00:00Z',
          assets: [
            { name: '阅流-0.4.0-windows-x64-setup.exe', downloadUrl: 'https://mirror.example.com/0.4.0/setup.exe' },
          ],
        });
      }) as unknown as typeof fetch,
    });
    expect(result.hasUpdate).toBe(true);
    expect(result.latestVersion).toBe('0.4.0');
    expect(result.source).toBe('mirror');
    expect(result.downloads.mirror).toBe('https://mirror.example.com/0.4.0/setup.exe');
    expect(result.error).toBeNull();
    expect(result.message).toContain('国内镜像');
  });

  it('两个来源同版本时互补下载地址', async () => {
    const result = await checkForUpdates({
      currentVersion: '0.3.7',
      links: {
        ...baseLinks,
        githubUpdateApi: 'https://api.github.com/latest',
        mirrorUpdateUrl: 'https://mirror.example.com/gradeflow/latest.json',
      },
      fetchImpl: (async (url: string) => {
        if (String(url).includes('api.github.com')) {
          return jsonResponse(githubRelease('0.4.0'));
        }
        return jsonResponse({
          tag_name: 'v0.4.0',
          assets: [{ name: '阅流-0.4.0-windows-x64-setup.exe', browser_download_url: 'https://mirror.example.com/setup.exe' }],
        });
      }) as unknown as typeof fetch,
    });
    expect(result.latestVersion).toBe('0.4.0');
    expect(result.downloads.github).toContain('setup.exe');
    expect(result.downloads.mirror).toBe('https://mirror.example.com/setup.exe');
    expect(result.message).toContain('GitHub');
    expect(result.message).toContain('国内镜像');
  });

  it('所有更新源都失败时返回 error 与说明，不抛异常', async () => {
    const result = await checkForUpdates({
      currentVersion: '0.3.7',
      links: {
        ...baseLinks,
        githubUpdateApi: 'https://api.github.com/latest',
        mirrorUpdateUrl: 'https://mirror.example.com/latest.json',
      },
      fetchImpl: (async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
    });
    expect(result.configured).toBe(true);
    expect(result.source).toBe('none');
    expect(result.hasUpdate).toBe(false);
    expect(result.error).toContain('offline');
    expect(result.message).toContain('检查更新失败');
  });

  it('HTTP 非 2xx 视为失败', async () => {
    const result = await checkForUpdates({
      currentVersion: '0.3.7',
      links: { ...baseLinks, githubUpdateApi: 'https://api.github.com/latest' },
      fetchImpl: (async () => jsonResponse({}, false, 403)) as unknown as typeof fetch,
    });
    expect(result.error).toContain('HTTP 403');
    expect(result.source).toBe('none');
  });
});
