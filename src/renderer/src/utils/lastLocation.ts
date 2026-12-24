/**
 * 顶级导航「上一次停留位置」记忆（第九轮）。
 *
 * 场景：在 阅卷项目 → 抽样试阅 复核时，切到 模型中心 看实时监控，再点 阅卷项目，
 * 应回到上次的阅卷项目工作台（含项目与页签，如 `?tab=trial`），而不是回到项目列表。
 *
 * 做法：
 * - router.afterEach 把每个顶级区域的最近 fullPath 写入 localStorage；
 * - 顶级导航链接取对应区域的最近 fullPath（没有则用默认入口）；
 * - 工作台/模型中心/全局设置的子页签通过 route.query.tab 表达，因此 fullPath 本身
 *   就携带了子页签；工作台选中答卷等更细的状态由各自组件另行持久化。
 */
export type TopSection = 'projects' | 'models' | 'settings' | 'workflow' | 'assistant';

const STORAGE_KEY = 'gradeflow.lastLocation.v1';

type StoredLocations = Partial<Record<TopSection, string>>;

function readAll(): StoredLocations {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return {};
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const out: StoredLocations = {};
    for (const section of ['projects', 'models', 'settings', 'workflow', 'assistant'] as const) {
      const value = (parsed as Record<string, unknown>)[section];
      if (typeof value === 'string' && value.startsWith('/')) {
        out[section] = value;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeAll(value: StoredLocations): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  } catch {
    // localStorage 不可用时仅当前会话不记忆。
  }
}

/** 根据路由 path 判断所属顶级区域；非顶级区域（如 /debug、/settings/workflow 重定向前）返回 null。 */
export function sectionForPath(path: string): TopSection | null {
  const clean = String(path ?? '').split('?')[0] || '/';
  if (clean === '/workbench' || clean.startsWith('/workbench/')) {
    return 'projects';
  }
  if (clean === '/projects' || clean.startsWith('/projects/')) {
    return 'projects';
  }
  if (clean === '/models' || clean.startsWith('/models/')) {
    return 'models';
  }
  if (clean === '/settings' || clean.startsWith('/settings/')) {
    return 'settings';
  }
  if (clean === '/workflow' || clean.startsWith('/workflow/')) {
    return 'workflow';
  }
  if (clean === '/assistant' || clean.startsWith('/assistant/')) {
    return 'assistant';
  }
  return null;
}

/** 记录某个顶级区域的最近位置（router.afterEach 调用）。 */
export function rememberLocation(fullPath: string): void {
  const section = sectionForPath(fullPath);
  if (!section) {
    return;
  }
  const all = readAll();
  // 避免把 /settings?tab=workflow 之类的旧深链记成设置页位置；仅记录真实区域。
  all[section] = fullPath;
  writeAll(all);
}

/** 取某个区域的最近位置；没有记录/不合法时回退。 */
export function lastLocationFor(section: TopSection, fallback: string): string {
  const stored = readAll()[section];
  if (!stored) {
    return fallback;
  }
  return stored;
}

/** 判断是否已有过任何访问记录（新用户首次打开软件返回 false，用于引导进入「流程说明」）。 */
export function hasVisitedBefore(): boolean {
  return Object.keys(readAll()).length > 0;
}

/** 清空记忆（测试/调试用）。 */
export function clearLastLocations(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}
