/**
 * 阅卷助手附件（第八轮）：把用户选择的图片 / 文档在渲染层读成 `WenyanAssistantAttachment`。
 *
 * - 图片：canvas 等比缩放（最长边 ≤1600）后转 JPEG 0.82 data URL；
 * - 文本类（txt/md/json/csv/jsonl/yaml/yml/html/xml/log）：读取纯文本 `text`；
 * - PDF / Word(.docx) 及其它二进制：读取 base64（不含 `data:` 前缀），交给主进程解析；
 * - 限额：单次最多 8 个、单文件 ≤10MB、编码后 ≤6M 字符、文本 ≤30 万字符（与主进程校验对齐），
 *   超限文件不加入并在结果里返回中文错误，由组件内联展示。
 */
import type { WenyanAssistantAttachment } from '@preload/contracts';

export const ASSISTANT_ATTACHMENT_ACCEPT =
  'image/*,.pdf,.docx,.txt,.md,.json,.csv,.jsonl,.yaml,.yml,.html,.xml,.log';

export const MAX_ASSISTANT_ATTACHMENTS = 8;
export const MAX_ASSISTANT_ATTACHMENT_BYTES = 10 * 1024 * 1024;
/** 与主进程校验对齐：dataUrl / base64 字符串长度上限（约 4.5MB 原始二进制）。 */
export const MAX_ASSISTANT_ATTACHMENT_ENCODED_CHARS = 6 * 1024 * 1024;
/** 与主进程校验对齐：文本附件字符上限。 */
export const MAX_ASSISTANT_ATTACHMENT_TEXT_CHARS = 300000;

const IMAGE_MAX_EDGE = 1600;
const IMAGE_JPEG_QUALITY = 0.82;

const IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'bmp',
  'svg',
  'avif',
]);
const TEXT_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'json',
  'csv',
  'jsonl',
  'yaml',
  'yml',
  'html',
  'htm',
  'xml',
  'log',
]);
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
};
const TEXT_MIME_BY_EXT: Record<string, string> = {
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  json: 'application/json',
  csv: 'text/csv',
  jsonl: 'application/x-ndjson',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  html: 'text/html',
  htm: 'text/html',
  xml: 'application/xml',
  log: 'text/plain',
};

export type AssistantAttachmentKind = 'image' | 'text' | 'file';

/** 组件内展示用的附件项（含 `kind` 供 chip 分类；发送给主进程前用 `toAssistantAttachment` 去掉多余字段）。 */
export interface AssistantAttachmentItem {
  key: string;
  kind: AssistantAttachmentKind;
  name: string;
  mimeType: string;
  dataUrl?: string;
  text?: string;
  base64?: string;
}

export interface AssistantAttachmentReadResult {
  items: AssistantAttachmentItem[];
  errors: string[];
}

export const ATTACHMENT_KIND_LABELS: Record<AssistantAttachmentKind, string> = {
  image: '图片',
  text: '文本',
  file: '文件',
};

/** 只保留契约字段，避免把 `kind` / `key` 透传给主进程（严格校验的 IPC schema 会拒绝）。 */
export function toAssistantAttachment(
  item: AssistantAttachmentItem,
): WenyanAssistantAttachment {
  return {
    name: item.name,
    mimeType: item.mimeType,
    ...(item.dataUrl != null ? { dataUrl: item.dataUrl } : {}),
    ...(item.text != null ? { text: item.text } : {}),
    ...(item.base64 != null ? { base64: item.base64 } : {}),
  };
}

function extensionOf(name: string): string {
  const index = name.lastIndexOf('.');
  return index >= 0 ? name.slice(index + 1).toLowerCase() : '';
}

export function classifyAssistantAttachment(file: File): AssistantAttachmentKind {
  const ext = extensionOf(file.name);
  const mime = (file.type || '').toLowerCase();
  if (mime.startsWith('image/') || IMAGE_EXTENSIONS.has(ext)) {
    return 'image';
  }
  if (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'application/x-yaml' ||
    mime === 'application/yaml' ||
    mime === 'application/x-ndjson' ||
    TEXT_EXTENSIONS.has(ext)
  ) {
    return 'text';
  }
  return 'file';
}

function resolveMime(file: File, kind: AssistantAttachmentKind): string {
  if (file.type) {
    return file.type;
  }
  const ext = extensionOf(file.name);
  if (kind === 'image') {
    return IMAGE_MIME_BY_EXT[ext] ?? 'image/png';
  }
  if (kind === 'text') {
    return TEXT_MIME_BY_EXT[ext] ?? 'text/plain';
  }
  if (ext === 'pdf') {
    return 'application/pdf';
  }
  if (ext === 'docx') {
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }
  return 'application/octet-stream';
}

function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('read failed'));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      if (result) {
        resolve(result);
      } else {
        reject(new Error('empty file'));
      }
    };
    reader.readAsDataURL(file);
  });
}

function loadImageElement(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('image decode failed'));
    image.src = dataUrl;
  });
}

/** 图片 → 最长边 1600 的 JPEG data URL（透明区域铺白底，避免转 JPEG 后变黑）。 */
async function compressImage(file: File): Promise<{ dataUrl: string; mimeType: string }> {
  const original = await readAsDataUrl(file);
  try {
    const image = await loadImageElement(original);
    const width = image.naturalWidth || image.width || 800;
    const height = image.naturalHeight || image.height || 600;
    const scale = Math.min(1, IMAGE_MAX_EDGE / Math.max(width, height));
    const outWidth = Math.max(1, Math.round(width * scale));
    const outHeight = Math.max(1, Math.round(height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = outWidth;
    canvas.height = outHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('canvas unavailable');
    }
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, outWidth, outHeight);
    ctx.drawImage(image, 0, 0, outWidth, outHeight);
    const compressed = canvas.toDataURL('image/jpeg', IMAGE_JPEG_QUALITY);
    if (!compressed.startsWith('data:image/')) {
      throw new Error('encode failed');
    }
    return { dataUrl: compressed, mimeType: 'image/jpeg' };
  } catch {
    // 极端格式（无法解码/无 canvas）时退回原图；过期或非图片 data URL 直接报错，
    // 避免把非图片/超大 payload 传给主进程（主进程按 data:image/ 识别图片）。
    if (
      original.length > MAX_ASSISTANT_ATTACHMENT_ENCODED_CHARS ||
      !/^data:image\/[a-zA-Z0-9.+-]+;base64,/.test(original)
    ) {
      if (original.length > MAX_ASSISTANT_ATTACHMENT_ENCODED_CHARS) {
        throw new Error('too-large-encoded');
      }
      throw new Error('image decode failed');
    }
    const mimeMatch = original.match(/^data:([^;,]+)/);
    return {
      dataUrl: original,
      mimeType: mimeMatch?.[1] || resolveMime(file, 'image'),
    };
  }
}

async function readTextAttachment(file: File): Promise<string> {
  const text = await file.text();
  if (text.length > MAX_ASSISTANT_ATTACHMENT_TEXT_CHARS) {
    throw new Error('text-too-long');
  }
  return text;
}

async function readBinaryAttachment(file: File): Promise<string> {
  const dataUrl = await readAsDataUrl(file);
  const comma = dataUrl.indexOf(',');
  const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  if (!base64) {
    throw new Error('empty file');
  }
  if (base64.length > MAX_ASSISTANT_ATTACHMENT_ENCODED_CHARS) {
    throw new Error('too-large-encoded');
  }
  return base64;
}

function makeKey(index: number): string {
  return `att-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}`;
}

async function readOne(
  file: File,
  index: number,
): Promise<{ item?: AssistantAttachmentItem; error?: string }> {
  const rawName = file.name || `附件${index + 1}`;
  // 与主进程入参校验对齐：显示名最多 255 字符（超长文件名截断，避免整次请求被拒）。
  const name = rawName.length > 255 ? rawName.slice(0, 255) : rawName;
  if (file.size > MAX_ASSISTANT_ATTACHMENT_BYTES) {
    return { error: `附件“${name}”超过 10MB，未添加。` };
  }
  const kind = classifyAssistantAttachment(file);
  const mimeType = resolveMime(file, kind);
  try {
    if (kind === 'image') {
      const { dataUrl, mimeType: imageMime } = await compressImage(file);
      return {
        item: {
          key: makeKey(index),
          kind,
          name,
          mimeType: imageMime,
          dataUrl,
        },
      };
    }
    if (kind === 'text') {
      const text = await readTextAttachment(file);
      return {
        item: { key: makeKey(index), kind, name, mimeType, text },
      };
    }
    const base64 = await readBinaryAttachment(file);
    return {
      item: { key: makeKey(index), kind, name, mimeType, base64 },
    };
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    if (code === 'text-too-long') {
      return {
        error: `文本附件“${name}”超过 30 万字符，请拆分后重试。`,
      };
    }
    if (code === 'too-large-encoded') {
      return {
        error: `附件“${name}”过大（编码后超过 6MB 限制），请压缩后重试。`,
      };
    }
    if (kind === 'image') {
      return { error: `图片“${name}”读取失败，请换一张图片重试。` };
    }
    return { error: `读取附件“${name}”失败，请重试。` };
  }
}

/**
 * 读取用户选择的文件（`existingCount` 为当前已添加的附件数）。
 * 超出数量上限的文件不读取；单个文件失败不影响其它文件；顺序与选择顺序一致。
 */
export async function readAssistantAttachmentFiles(
  files: File[],
  existingCount: number,
): Promise<AssistantAttachmentReadResult> {
  const errors: string[] = [];
  const list = Array.from(files);
  if (!list.length) {
    return { items: [], errors };
  }
  const remaining = Math.max(0, MAX_ASSISTANT_ATTACHMENTS - existingCount);
  if (remaining === 0) {
    errors.push(`最多添加 ${MAX_ASSISTANT_ATTACHMENTS} 个附件。`);
    return { items: [], errors };
  }
  if (list.length > remaining) {
    errors.push(
      `最多添加 ${MAX_ASSISTANT_ATTACHMENTS} 个附件，超出的 ${list.length - remaining} 个文件未添加。`,
    );
  }
  const selected = list.slice(0, remaining);
  const results = await Promise.all(
    selected.map((file, index) => readOne(file, index)),
  );
  const items: AssistantAttachmentItem[] = [];
  for (const result of results) {
    if (result.item) {
      items.push(result.item);
    }
    if (result.error) {
      errors.push(result.error);
    }
  }
  return { items, errors };
}
