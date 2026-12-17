/**
 * 可拖拽侧栏宽度的共用工具（第八轮）。
 *
 * 宽度保存在 localStorage（按 storageKey 区分），刷新/重载后沿用；
 * 非法/越界值会回落到默认宽度并夹在 [min, max] 内。
 */
export interface ResizableWidthOptions {
  storageKey: string;
  defaultWidth: number;
  min: number;
  max: number;
}

export function clampPanelWidth(
  value: number,
  min: number,
  max: number,
  fallback: number,
): number {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return Math.min(max, Math.max(min, fallback));
  }
  return Math.min(max, Math.max(min, Math.round(num)));
}

export function readStoredWidth(options: ResizableWidthOptions): number {
  const { storageKey, defaultWidth, min, max } = options;
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (raw == null || raw === '') {
      return clampPanelWidth(defaultWidth, min, max, defaultWidth);
    }
    return clampPanelWidth(Number(raw), min, max, defaultWidth);
  } catch {
    return clampPanelWidth(defaultWidth, min, max, defaultWidth);
  }
}

export function writeStoredWidth(storageKey: string, width: number): void {
  try {
    window.localStorage.setItem(storageKey, String(Math.round(width)));
  } catch {
    // localStorage 不可用时仅当前会话生效。
  }
}
