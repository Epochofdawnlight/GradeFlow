<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { NButton, NInput, NModal, NSpin } from 'naive-ui';
import { toImageSrc } from '@/utils/file';

interface SelectedImage {
  name: string;
  dataUrl: string;
  size: number;
}

const props = defineProps<{
  show: boolean;
  projectId: string;
  existingText?: string;
}>();

const emit = defineEmits<{
  (event: 'update:show', value: boolean): void;
  (event: 'apply', markdown: string): void;
}>();

const MAX_IMAGES = 12;
const MAX_FILE_BYTES = 30 * 1024 * 1024;

const fileInputRef = ref<HTMLInputElement | null>(null);
const selectedImages = ref<SelectedImage[]>([]);
const promptText = ref('');
const generating = ref(false);
const errorMessage = ref('');
const resultMarkdown = ref('');
const resultSummary = ref('');
const resultAssumptions = ref<string[]>([]);

/* ---- 第十轮：单次模型调用暂停 / 继续（保留已选图片与补充要求） ---- */
const paused = ref(false);
/** 已点击“停止生成”，等待在途请求以中止错误收口（防重复点击）。 */
const stopping = ref(false);
/** 当前在途调用的 operationId（供停止按钮取消）；空串表示没有在途调用。 */
let activeOperationId = '';

const hasExistingText = computed(() => Boolean((props.existingText ?? '').trim()));
const canGenerate = computed(
  () => selectedImages.value.length > 0 && !generating.value,
);

function newRefgenOperationId(): string {
  try {
    if (
      typeof crypto !== 'undefined' &&
      typeof crypto.randomUUID === 'function'
    ) {
      return `refgen-${crypto.randomUUID()}`;
    }
  } catch {
    // 忽略：退回时间戳 + 随机数。
  }
  return `refgen-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 中止/暂停错误识别：服务端抛 OperationCancelledError；经 Electron IPC 包装后
 * message 常为 `Error invoking remote method ...: Error: 已暂停本次生成`，按子串/code 判定。
 */
function isRefgenAbortError(errorValue: unknown): boolean {
  if (typeof errorValue === 'string') {
    return /已暂停|已停止|已取消/.test(errorValue);
  }
  if (!errorValue || typeof errorValue !== 'object') {
    return false;
  }
  const candidate = errorValue as {
    code?: unknown;
    name?: unknown;
    message?: unknown;
  };
  if (
    candidate.code === 'OPERATION_CANCELLED' ||
    candidate.name === 'OperationCancelledError'
  ) {
    return true;
  }
  return /已暂停|已停止|已取消/.test(String(candidate.message ?? ''));
}

/**
 * 暂停当前在途生成：中止服务端单次调用；请求以中止错误收口后进入暂停态。
 * 主进程先读取项目再 `operationRegistry.begin`；极快点击“停止生成”可能早于登记，
 * `cancel` 返回 false 时短暂重试，避免停止落空。
 */
function stopGenerating(): void {
  const operationId = activeOperationId;
  if (!generating.value || !operationId || stopping.value) {
    return;
  }
  stopping.value = true;
  const startedAt = Date.now();
  const attempt = (): void => {
    if (activeOperationId !== operationId || !generating.value) {
      if (activeOperationId === operationId) {
        stopping.value = false;
      }
      return;
    }
    try {
      void window.neuromark.operations
        .cancel(operationId)
        .catch(() => false)
        .then((cancelled) => {
          if (activeOperationId !== operationId || !generating.value) {
            return;
          }
          if (cancelled) {
            return;
          }
          if (Date.now() - startedAt < 2500) {
            window.setTimeout(attempt, 120);
          } else {
            stopping.value = false;
          }
        });
    } catch {
      stopping.value = false;
    }
  };
  attempt();
}

function close() {
  if (generating.value) {
    return;
  }
  emit('update:show', false);
}

function reset() {
  selectedImages.value = [];
  promptText.value = '';
  generating.value = false;
  errorMessage.value = '';
  resultMarkdown.value = '';
  resultSummary.value = '';
  resultAssumptions.value = [];
  paused.value = false;
  stopping.value = false;
  activeOperationId = '';
  if (fileInputRef.value) {
    fileInputRef.value.value = '';
  }
}

watch(
  () => props.show,
  (visible) => {
    if (visible) {
      reset();
    }
  },
);

// 暂停后若老师改了图片或补充要求，旧的暂停态不再对应“同一输入”，隐藏继续提示；
// 重新点击“生成参考答案”即可按新输入生成。
watch(promptText, () => {
  if (!generating.value && paused.value) {
    paused.value = false;
  }
});
watch(selectedImages, () => {
  if (!generating.value && paused.value) {
    paused.value = false;
  }
});

function pickImages() {
  if (generating.value) {
    return;
  }
  fileInputRef.value?.click();
}

async function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

async function onFilesPicked(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = '';
  if (!files.length) {
    return;
  }

  errorMessage.value = '';
  const remaining = MAX_IMAGES - selectedImages.value.length;
  if (remaining <= 0) {
    errorMessage.value = `一次最多使用 ${MAX_IMAGES} 张题目图片。`;
    return;
  }

  const accepted: SelectedImage[] = [];
  for (const file of files.slice(0, remaining)) {
    if (!file.type.startsWith('image/')) {
      errorMessage.value = `“${file.name}”不是图片文件，已跳过。`;
      continue;
    }
    if (file.size > MAX_FILE_BYTES) {
      errorMessage.value = `“${file.name}”超过 30 MB，已跳过。`;
      continue;
    }
    try {
      const dataUrl = await readFileAsDataUrl(file);
      accepted.push({ name: file.name, dataUrl, size: file.size });
    } catch {
      errorMessage.value = `“${file.name}”读取失败，已跳过。`;
    }
  }

  selectedImages.value = [...selectedImages.value, ...accepted];
  if (files.length > remaining && !errorMessage.value) {
    errorMessage.value = `一次最多使用 ${MAX_IMAGES} 张题目图片，多余的已忽略。`;
  }
}

function removeImage(index: number) {
  selectedImages.value = selectedImages.value.filter((_, idx) => idx !== index);
}

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function generate() {
  if (!canGenerate.value || !props.projectId) {
    return;
  }
  generating.value = true;
  paused.value = false;
  stopping.value = false;
  errorMessage.value = '';
  resultMarkdown.value = '';
  resultSummary.value = '';
  resultAssumptions.value = [];
  // 第十轮：每次生成/继续都生成新的 operationId，供“停止生成”取消本次调用。
  const operationId = newRefgenOperationId();
  activeOperationId = operationId;
  try {
    // 继续生成 = 用当前保留的同一批图片与补充要求重新发送（单次调用不做 token 级续传）。
    const result = await window.neuromark.wenyan.generateReferenceAnswer(
      props.projectId,
      {
        images: selectedImages.value.map((item) => item.dataUrl),
        prompt: promptText.value.trim(),
        operationId,
      },
    );
    resultMarkdown.value = String(result?.markdown ?? '').trim();
    resultSummary.value = String(result?.summary ?? '').trim();
    resultAssumptions.value = Array.isArray(result?.assumptions)
      ? result.assumptions.map((item) => String(item)).filter(Boolean)
      : [];
    if (!resultMarkdown.value) {
      throw new Error('模型没有返回可用的参考答案。');
    }
  } catch (error) {
    if (isRefgenAbortError(error)) {
      // 暂停：不显示红色错误；保留已选图片/补充要求，显示“继续生成”。
      paused.value = true;
      errorMessage.value = '';
    } else {
      errorMessage.value =
        error instanceof Error ? error.message : '生成参考答案失败，请重试。';
    }
  } finally {
    generating.value = false;
    activeOperationId = '';
    stopping.value = false;
  }
}

function applyResult() {
  if (!resultMarkdown.value) {
    return;
  }
  emit('apply', resultMarkdown.value);
  emit('update:show', false);
}
</script>

<template>
  <n-modal
    :show="show"
    preset="card"
    :style="{ width: '760px', maxWidth: 'calc(100vw - 48px)' }"
    :title="'从题目图片生成参考答案'"
    :mask-closable="!generating"
    :close-on-esc="!generating"
    @update:show="(value: boolean) => emit('update:show', value)"
  >
    <div class="refgen-body">
      <p class="refgen-intro">
        选择题目图片（可多张），由“阅卷助手”模型生成参考答案与评分要点。
        生成结果会先显示在这里，确认后再填入“参考答案原文”，不会自动覆盖已有内容。
      </p>

      <div class="refgen-upload">
        <input
          ref="fileInputRef"
          class="refgen-file-input"
          type="file"
          accept="image/*"
          multiple
          aria-label="选择题目图片"
          @change="onFilesPicked"
        />
        <div class="refgen-upload-head">
          <div>
            <div class="refgen-upload-title">题目图片</div>
            <div class="refgen-upload-hint">
              PNG / JPG / WebP，最多 {{ MAX_IMAGES }} 张，单张 ≤ 30 MB。
            </div>
          </div>
          <n-button
            size="small"
            tertiary
            type="primary"
            :disabled="generating || selectedImages.length >= MAX_IMAGES"
            @click="pickImages"
          >
            {{ selectedImages.length ? '继续添加图片' : '选择题目图片' }}
          </n-button>
        </div>

        <div v-if="selectedImages.length" class="refgen-thumb-grid">
          <div
            v-for="(image, index) in selectedImages"
            :key="`${image.name}-${index}`"
            class="refgen-thumb"
          >
            <img
              class="refgen-thumb-image"
              :src="toImageSrc(image.dataUrl)"
              :alt="image.name"
            />
            <div class="refgen-thumb-meta">
              <span class="refgen-thumb-name" :title="image.name">{{ image.name }}</span>
              <span class="refgen-thumb-size">{{ formatSize(image.size) }}</span>
            </div>
            <button
              type="button"
              class="refgen-thumb-remove"
              :disabled="generating"
              :aria-label="`移除 ${image.name}`"
              @click="removeImage(index)"
            >
              ×
            </button>
          </div>
        </div>
        <div v-else class="refgen-empty">
          选择题目图片后，模型会结合题干、分值和要求生成参考答案。
        </div>
      </div>

      <label class="refgen-field">
        <span class="refgen-label">补充要求（可选）</span>
        <n-input
          v-model:value="promptText"
          type="textarea"
          :autosize="{ minRows: 3, maxRows: 6 }"
          :disabled="generating"
          placeholder="例如：按题号顺序给出答案和评分点；保留公式与单位；第 2 问分步给分。"
        />
      </label>

      <div v-if="errorMessage" class="refgen-error" role="alert">
        {{ errorMessage }}
      </div>

      <div v-if="paused && !generating" class="refgen-paused" role="status">
        <div class="refgen-paused-main">
          <span class="refgen-paused-icon" aria-hidden="true">⏸</span>
          <div class="refgen-paused-copy">
            <span class="refgen-paused-text">
              已暂停本次生成；已选图片与补充要求已保留
            </span>
            <span class="refgen-paused-hint">
              点“继续生成”将按相同图片与要求重新生成；也可以先修改再重新生成。
            </span>
          </div>
        </div>
        <button
          type="button"
          class="refgen-resume-btn"
          :disabled="!canGenerate"
          @click="generate"
        >
          继续生成
        </button>
      </div>

      <div v-if="generating" class="refgen-generating" role="status">
        <n-spin size="small" />
        <span>正在生成参考答案，请稍候…</span>
      </div>

      <div v-if="resultMarkdown" class="refgen-result">
        <div class="refgen-result-head">
          <div>
            <div class="refgen-result-title">生成结果</div>
            <div class="refgen-result-hint">
              应用后仍可编辑，再保存或生成评分细则。
            </div>
          </div>
        </div>
        <div v-if="resultSummary" class="refgen-result-summary">{{ resultSummary }}</div>
        <div v-if="resultAssumptions.length" class="refgen-assumptions">
          <div class="refgen-assumptions-title">需要确认</div>
          <ul>
            <li v-for="(item, index) in resultAssumptions" :key="index">{{ item }}</li>
          </ul>
        </div>
        <pre class="refgen-result-markdown">{{ resultMarkdown }}</pre>
      </div>

      <div v-if="hasExistingText && resultMarkdown" class="refgen-warning">
        当前“参考答案原文”已有内容；应用生成结果会替换它（替换后仍可编辑并保存）。
      </div>
    </div>

    <template #footer>
      <div class="refgen-footer">
        <n-button tertiary :disabled="generating" @click="close">取消</n-button>
        <div class="refgen-footer-right">
          <n-button
            tertiary
            :disabled="!canGenerate"
            :loading="generating"
            @click="generate"
          >
            {{ resultMarkdown ? '重新生成' : '生成参考答案' }}
          </n-button>
          <button
            v-if="generating"
            type="button"
            class="refgen-stop-btn"
            :disabled="stopping"
            aria-label="停止生成"
            title="暂停本次生成（保留已选图片与补充要求）"
            @click="stopGenerating"
          >
            停止生成
          </button>
          <n-button
            type="primary"
            :disabled="!resultMarkdown || generating"
            @click="applyResult"
          >
            应用到参考答案原文
          </n-button>
        </div>
      </div>
    </template>
  </n-modal>
</template>

<style scoped>
.refgen-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.refgen-intro {
  margin: 0;
  color: #475569;
  font-size: 13px;
  line-height: 1.65;
}

.refgen-upload {
  padding: 12px 14px;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  border-radius: 14px;
}

.refgen-file-input {
  display: none;
}

.refgen-upload-head {
  display: flex;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
}

.refgen-upload-title {
  color: #0f172a;
  font-size: 13px;
  font-weight: 600;
}

.refgen-upload-hint {
  margin-top: 2px;
  color: #64748b;
  font-size: 12px;
  line-height: 1.5;
}

.refgen-thumb-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 10px;
  margin-top: 12px;
}

.refgen-thumb {
  position: relative;
  overflow: hidden;
  background: #ffffff;
  border: 1px solid #e2e8f0;
  border-radius: 12px;
}

.refgen-thumb-image {
  display: block;
  width: 100%;
  height: 96px;
  object-fit: cover;
  background: #f1f5f9;
}

.refgen-thumb-meta {
  display: flex;
  gap: 6px;
  align-items: baseline;
  justify-content: space-between;
  padding: 6px 8px;
}

.refgen-thumb-name {
  min-width: 0;
  overflow: hidden;
  color: #334155;
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.refgen-thumb-size {
  flex: none;
  color: #64748b;
  font-size: 11px;
}

.refgen-thumb-remove {
  position: absolute;
  top: 6px;
  right: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  color: #334155;
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  background: rgba(255, 255, 255, 0.92);
  border: 1px solid rgba(15, 23, 42, 0.12);
  border-radius: 999px;
}

.refgen-thumb-remove:hover {
  color: #b91c1c;
  border-color: rgba(185, 28, 28, 0.35);
}

.refgen-thumb-remove:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.refgen-empty {
  padding: 14px 0 4px;
  color: #64748b;
  font-size: 12px;
  line-height: 1.6;
}

.refgen-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.refgen-label {
  color: #334155;
  font-size: 12px;
  font-weight: 600;
}

.refgen-error {
  padding: 9px 12px;
  color: #b91c1c;
  font-size: 12px;
  line-height: 1.55;
  background: #fef2f2;
  border: 1px solid #fecaca;
  border-radius: 10px;
  word-break: break-word;
}

.refgen-generating {
  display: flex;
  gap: 10px;
  align-items: center;
  padding: 10px 12px;
  color: #475569;
  font-size: 12px;
  line-height: 1.5;
  background: #f0fdfa;
  border: 1px solid #99f6e4;
  border-radius: 10px;
}

/* 暂停 / 继续生成 + 停止按钮（Round 10） ----------------------------------- */
.refgen-paused {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 12px;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  color: #92400e;
  font-size: 12px;
  line-height: 1.55;
  background: #fffbeb;
  border: 1px solid rgba(180, 83, 9, 0.24);
  border-radius: 10px;
}

.refgen-paused-main {
  display: flex;
  gap: 7px;
  align-items: flex-start;
  min-width: 0;
}

.refgen-paused-icon {
  flex: none;
  font-size: 13px;
  line-height: 1.45;
}

.refgen-paused-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.refgen-paused-text {
  font-weight: 600;
  overflow-wrap: anywhere;
}

.refgen-paused-hint {
  color: #b45309;
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.refgen-resume-btn,
.refgen-stop-btn {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.4;
  cursor: pointer;
  border-radius: 9px;
  transition:
    background-color 0.15s ease,
    border-color 0.15s ease;
}

.refgen-resume-btn {
  min-height: 28px;
  padding: 3px 11px;
  color: #ffffff;
  background: var(--accent, #0e7a7c);
  border: 1px solid transparent;
  border-radius: 999px;
}

.refgen-resume-btn:hover:not(:disabled) {
  filter: brightness(1.06);
}

.refgen-stop-btn {
  min-height: 32px;
  padding: 0 11px;
  color: #b45309;
  background: #fffbeb;
  border: 1px solid rgba(180, 83, 9, 0.32);
}

.refgen-stop-btn:hover:not(:disabled) {
  background: #fef3c7;
  border-color: rgba(180, 83, 9, 0.5);
}

.refgen-resume-btn:focus-visible,
.refgen-stop-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.refgen-resume-btn:disabled,
.refgen-stop-btn:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.refgen-result {
  padding: 12px 14px;
  background: #ffffff;
  border: 1px solid #e2e8f0;
  border-radius: 14px;
}

.refgen-result-title {
  color: #0f172a;
  font-size: 13px;
  font-weight: 600;
}

.refgen-result-hint {
  margin-top: 2px;
  color: #64748b;
  font-size: 12px;
  line-height: 1.5;
}

.refgen-result-summary {
  padding: 8px 10px;
  margin-top: 8px;
  color: #334155;
  font-size: 12px;
  line-height: 1.55;
  background: #f8fafc;
  border-radius: 8px;
}

.refgen-assumptions {
  padding: 8px 10px;
  margin-top: 8px;
  color: #92400e;
  font-size: 12px;
  line-height: 1.55;
  background: #fffbeb;
  border-radius: 8px;
}

.refgen-assumptions-title {
  font-weight: 600;
}

.refgen-assumptions ul {
  padding-left: 18px;
  margin: 4px 0 0;
}

.refgen-result-markdown {
  max-height: 260px;
  padding: 10px 12px;
  margin: 10px 0 0;
  overflow: auto;
  color: #0f172a;
  font-family: 'PingFang SC', 'Noto Sans SC', 'Microsoft YaHei', sans-serif;
  font-size: 13px;
  line-height: 1.7;
  white-space: pre-wrap;
  word-break: break-word;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
}

.refgen-warning {
  padding: 8px 12px;
  color: #92400e;
  font-size: 12px;
  line-height: 1.55;
  background: #fffbeb;
  border: 1px solid rgba(180, 83, 9, 0.2);
  border-radius: 10px;
}

.refgen-footer {
  display: flex;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
}

.refgen-footer-right {
  display: flex;
  gap: 8px;
  align-items: center;
}
</style>
