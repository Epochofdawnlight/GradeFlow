<script setup lang="ts">
/**
 * 侧栏宽度拖拽手柄（第八轮）。
 *
 * 用法：
 *   <ResizeHandle v-model="width" :min="220" :max="420" :default-value="260"
 *     storage-key="neuromark.omr.sideWidth" panel-side="left" handle-key="omr-side" />
 * - `panel-side="left"`：被调整的侧栏在手柄左侧（向右拖变宽）；
 * - `panel-side="right"`：被调整的侧栏在手柄右侧（向左拖变宽）；
 * - 支持鼠标/触屏拖拽、←/→ 键盘微调（每次 16px）、双击恢复默认宽度；
 * - 指针抬起后写入 localStorage（storageKey），刷新后保持。
 */
import { onBeforeUnmount, ref } from 'vue';
import {
  clampPanelWidth,
  writeStoredWidth,
} from '@/utils/resizable';

const props = withDefaults(
  defineProps<{
    modelValue: number;
    min: number;
    max: number;
    defaultValue: number;
    storageKey: string;
    /** 被调整的侧栏位于手柄左侧还是右侧。 */
    panelSide?: 'left' | 'right';
    /** E2E / 多个手柄时的稳定标识。 */
    handleKey?: string;
    label?: string;
    /** 步长（键盘 ←/→）。 */
    step?: number;
  }>(),
  {
    panelSide: 'left',
    handleKey: 'side',
    label: '调整侧栏宽度',
    step: 16,
  },
);

const emit = defineEmits<{
  (event: 'update:modelValue', value: number): void;
  (event: 'reset'): void;
}>();

const dragging = ref(false);
let startX = 0;
let startWidth = 0;
let activePointerId: number | null = null;

function applyWidth(next: number, persist = false): void {
  const clamped = clampPanelWidth(next, props.min, props.max, props.defaultValue);
  emit('update:modelValue', clamped);
  if (persist) {
    writeStoredWidth(props.storageKey, clamped);
  }
}

function handlePointerDown(event: PointerEvent): void {
  if (event.button !== 0 && event.pointerType === 'mouse') {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  dragging.value = true;
  startX = event.clientX;
  startWidth = props.modelValue;
  activePointerId = event.pointerId;
  document.body.classList.add('is-resizing-panel');
  (event.currentTarget as HTMLElement | null)?.setPointerCapture?.(event.pointerId);
  window.addEventListener('pointermove', handlePointerMove);
  window.addEventListener('pointerup', handlePointerUp);
  window.addEventListener('pointercancel', handlePointerUp);
}

function handlePointerMove(event: PointerEvent): void {
  if (!dragging.value) {
    return;
  }
  const dx = event.clientX - startX;
  const delta = props.panelSide === 'left' ? dx : -dx;
  applyWidth(startWidth + delta);
}

function handlePointerUp(event: PointerEvent): void {
  if (!dragging.value) {
    return;
  }
  dragging.value = false;
  document.body.classList.remove('is-resizing-panel');
  try {
    if (activePointerId != null) {
      (event.currentTarget as HTMLElement | null)?.releasePointerCapture?.(
        activePointerId,
      );
    }
  } catch {
    // ignore
  }
  activePointerId = null;
  window.removeEventListener('pointermove', handlePointerMove);
  window.removeEventListener('pointerup', handlePointerUp);
  window.removeEventListener('pointercancel', handlePointerUp);
  writeStoredWidth(props.storageKey, props.modelValue);
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') {
    return;
  }
  event.preventDefault();
  const direction = event.key === 'ArrowRight' ? 1 : -1;
  const next = clampPanelWidth(
    props.modelValue + direction * props.step,
    props.min,
    props.max,
    props.defaultValue,
  );
  applyWidth(next, true);
}

function reset(): void {
  emit('update:modelValue', props.defaultValue);
  emit('reset');
  writeStoredWidth(props.storageKey, props.defaultValue);
}

function handleDoubleClick(): void {
  reset();
}

onBeforeUnmount(() => {
  window.removeEventListener('pointermove', handlePointerMove);
  window.removeEventListener('pointerup', handlePointerUp);
  window.removeEventListener('pointercancel', handlePointerUp);
  if (dragging.value) {
    document.body.classList.remove('is-resizing-panel');
  }
});
</script>

<template>
  <div
    class="resize-handle"
    :class="{ 'is-dragging': dragging }"
    :data-resize="handleKey"
    :data-panel-side="panelSide"
    role="separator"
    aria-orientation="vertical"
    :aria-label="label"
    :aria-valuenow="modelValue"
    :aria-valuemin="min"
    :aria-valuemax="max"
    :title="`${label}（拖动调整，双击恢复默认 ${defaultValue}px）`"
    tabindex="0"
    @pointerdown="handlePointerDown"
    @keydown="handleKeydown"
    @dblclick="handleDoubleClick"
  >
    <span class="resize-grip" aria-hidden="true" />
  </div>
</template>

<style scoped>
.resize-handle {
  position: relative;
  z-index: 40;
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 12px;
  min-width: 12px;
  cursor: col-resize;
  touch-action: none;
  user-select: none;
  outline: none;
}

.resize-handle::before {
  position: absolute;
  top: 6px;
  bottom: 6px;
  left: 50%;
  width: 2px;
  content: '';
  background: transparent;
  border-radius: 2px;
  transform: translateX(-50%);
  transition: background 0.14s ease;
}

.resize-grip {
  position: relative;
  display: block;
  width: 3px;
  height: 36px;
  background: rgba(15, 118, 110, 0.18);
  border-radius: 999px;
  transition: background 0.14s ease, height 0.14s ease, box-shadow 0.14s ease;
}

.resize-handle:hover .resize-grip,
.resize-handle.is-dragging .resize-grip {
  height: 48px;
  background: var(--accent, #0e7a7c);
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb, 14, 122, 124), 0.12);
}

.resize-handle:focus-visible .resize-grip {
  background: var(--accent, #0e7a7c);
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb, 14, 122, 124), 0.2);
}

.resize-handle.is-dragging::before {
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.25);
}
</style>
