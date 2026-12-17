import type {
  WenyanGradingJob,
  WenyanJobItem,
  WenyanJobStatus,
} from '@preload/contracts';

/**
 * 第十轮：逐份答卷的“本轮任务标记”。
 * - completed：本轮已完成（绿 ✓），继续时跳过；
 * - failed：本轮失败，待重试（红 ↻）；
 * - paused：待续（琥珀 ⏸）——暂停/中断后未完成；
 * - running：正在处理；
 * - pending：尚未开始（仅运行中任务；可继续任务里的未开始项归为 paused）。
 */
export type TaskMark =
  | 'completed'
  | 'failed'
  | 'paused'
  | 'running'
  | 'pending';

export interface TaskMarkInfo {
  paperId: string;
  mark: TaskMark;
  label: string;
  /** 已完成的检查点阶段（用于“已识别·待判分”等提示）。 */
  stage: WenyanJobItem['stage'];
  error: string | null;
}

const ACTIVE: Set<WenyanJobStatus> = new Set([
  'queued',
  'running',
  'pausing',
  'resuming',
  'cancelling',
]);

function stageHint(stage: WenyanJobItem['stage']): string {
  switch (stage) {
    case 'identity':
      return '已识别';
    case 'omr':
      return '已机读';
    case 'recognize':
      return '已抄录';
    case 'grade':
      return '已判分';
    default:
      return '';
  }
}

/**
 * 构建 paperId → 标记映射。
 * @param items 当前任务项（state.taskItems）
 * @param job 当前 activeJob 或 resumableJob；null 时返回空映射
 */
export function buildTaskMarkMap(
  items: WenyanJobItem[] | null | undefined,
  job: WenyanGradingJob | null | undefined,
): Record<string, TaskMarkInfo> {
  const map: Record<string, TaskMarkInfo> = {};
  if (!job || !items?.length) {
    return map;
  }
  const active = ACTIVE.has(job.status);
  const interrupted = job.status === 'interrupted';
  const pausedOrResumable =
    job.status === 'paused' ||
    job.status === 'interrupted' ||
    job.status === 'partial' ||
    job.status === 'failed';
  for (const item of items) {
    let mark: TaskMark;
    let label: string;
    switch (item.status) {
      case 'completed':
        mark = 'completed';
        label = '本轮已完成';
        break;
      case 'failed':
        mark = 'failed';
        label = '失败·待重试';
        break;
      case 'running':
        mark = 'running';
        label = stageHint(item.stage)
          ? `${stageHint(item.stage)}·处理中`
          : '处理中';
        break;
      default: {
        const hint = stageHint(item.stage);
        if (pausedOrResumable) {
          mark = 'paused';
          if (interrupted) {
            label = hint ? `${hint}·已中断待续` : '已中断·待续';
          } else {
            label = hint ? `${hint}·待续` : '待续';
          }
        } else if (active) {
          mark = 'pending';
          label = hint ? `${hint}·待处理` : '待处理';
        } else {
          mark = 'paused';
          label = hint ? `${hint}·待续` : '待续';
        }
        break;
      }
    }
    map[item.paperId] = {
      paperId: item.paperId,
      mark,
      label,
      stage: item.stage,
      error: item.error ?? null,
    };
  }
  return map;
}

export function taskMarkTagType(
  mark: TaskMark | undefined,
): 'success' | 'error' | 'warning' | 'info' | 'default' {
  switch (mark) {
    case 'completed':
      return 'success';
    case 'failed':
      return 'error';
    case 'paused':
      return 'warning';
    case 'running':
      return 'info';
    default:
      return 'default';
  }
}
