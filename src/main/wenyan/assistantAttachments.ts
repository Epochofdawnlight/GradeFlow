import { inflateRawSync } from 'node:zlib';
import { z } from 'zod';
import type { WenyanAssistantAttachment } from '@preload/contracts';

/**
 * 阅卷助手（通用 agent / 长期记忆管理）附件处理（第八轮）。
 *
 * 渲染层把用户选择的图片/文档整理成 `WenyanAssistantAttachment[]` 传入；
 * 本模块负责：
 * - 统一限额与友好中文错误（≤8 个文件、dataUrl/base64 ≤ 约 6 MB、提取文本 ≤ 60k 字）；
 * - 图片 → 视觉内容块 `{ type: 'image_url', image_url: { url } }`；
 * - 文本类 → 文本块（超长截断并说明）；
 * - PDF → `pdf-to-img` 转最多 4 页 PNG data URL（动态 import，失败给清晰说明、不崩溃）；
 * - Word `.docx` → 极简 ZIP 读取（中央目录/本地文件头 + `node:zlib` inflateRaw）取出
 *   `word/document.xml` 并抽取正文（保留段落）；
 * - 其它二进制/旧版 .doc → 在模型 user content 里写明“已跳过”的说明。
 *
 * 不依赖 DB / Electron，便于单测；PDF 转换只在真正遇到 PDF 时才加载依赖。
 */

export const ASSISTANT_ATTACHMENT_LIMITS = {
  /** 一次最多附件数。 */
  maxFiles: 8,
  /** 单个 dataUrl / base64 字符串上限（约 6 MB base64）。 */
  maxPayloadChars: 6 * 1024 * 1024,
  /** 文本类附件 `text` 字段上限（超出会按提取上限截断；IPC 层也按此限制）。 */
  maxTextInputChars: 300_000,
  /** 注入模型的提取文本总上限（字符）。 */
  maxExtractedTextChars: 60_000,
  /** PDF 最多转换的页数。 */
  maxPdfPages: 4,
  /** PDF 渲染倍率（约 1.4x，保证模型能看清题目/材料文字）。 */
  pdfScale: 1.4,
  /** 单页 PNG data URL 上限；超过时用 sharp 降采样/压缩，仍超则跳过该页并说明。 */
  maxPdfImageChars: 4_000_000,
  /** 单页压缩后的最长边。 */
  pdfFallbackMaxSide: 1400,
  /** 附件显示名上限（字符；与常见文件系统文件名上限一致）。 */
  maxNameChars: 255,
  maxMimeChars: 120,
  /** .docx 的 word/document.xml 解压后最大字节数（防 zip 炸弹/异常文件）。 */
  maxDocxXmlBytes: 30 * 1024 * 1024,
} as const;

/** 与 IPC 层共用的附件入参校验（渲染层已压缩图片；这里只做上限/类型兜底）。 */
export const assistantAttachmentInputSchema = z.object({
  name: z.string().min(1).max(ASSISTANT_ATTACHMENT_LIMITS.maxNameChars),
  mimeType: z.string().min(1).max(ASSISTANT_ATTACHMENT_LIMITS.maxMimeChars),
  dataUrl: z
    .string()
    .max(ASSISTANT_ATTACHMENT_LIMITS.maxPayloadChars)
    .optional(),
  text: z.string().max(ASSISTANT_ATTACHMENT_LIMITS.maxTextInputChars).optional(),
  base64: z
    .string()
    .max(ASSISTANT_ATTACHMENT_LIMITS.maxPayloadChars)
    .optional(),
});

export const assistantAttachmentsInputSchema = z
  .array(assistantAttachmentInputSchema)
  .max(ASSISTANT_ATTACHMENT_LIMITS.maxFiles);

/** 模型消息的 user content 块（文本或图片）。 */
export type AssistantUserContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail: 'high' } };

/** 附件处理结果：模型内容 + 可见/持久化文本 + 说明。 */
export interface AssistantAttachmentPrompt {
  /** 模型 user content：无图片时为纯字符串；有图片时为文本块 + 图片块数组。 */
  content: string | AssistantUserContentBlock[];
  /** 可见/持久化的 user 文本：仅原消息 + `[附件：文件名…]`，不含正文/base64。 */
  visibleText: string;
  /** 全部附件的规范化显示名（按传入顺序）。 */
  names: string[];
  /** 跳过/不支持/解析失败等说明（同时写进模型 user content）。 */
  notes: string[];
  /** 实际发给模型的图片块数量（图片附件 + PDF 页面）。 */
  imageCount: number;
  /** 非图片附件数量。 */
  documentCount: number;
  /** 实际注入模型的提取文本字符数。 */
  textChars: number;
}

export interface BuildAssistantAttachmentPromptInput {
  message: string;
  attachments?: WenyanAssistantAttachment[] | null;
  /** 当前解析到的模型 profile 是否支持视觉（`snapshot.profile.supportsVision`）。 */
  supportsVision: boolean;
  /** 用于错误提示的助手名（如 `阅卷助手` / `阅卷助手（长期记忆管理）`）。 */
  assistantName?: string;
}

const TEXT_LIKE_MIME_PATTERNS = [
  /^text\//,
  /^application\/(?:json|xml|x-yaml|yaml|csv|x-ndjson|ndjson|markdown|x-markdown)$/,
];
const TEXT_LIKE_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'json',
  'jsonl',
  'ndjson',
  'csv',
  'tsv',
  'yaml',
  'yml',
  'xml',
  'html',
  'htm',
  'log',
  'ini',
  'tex',
]);

const IMAGE_DATA_URL_PATTERN = /^data:image\/[a-zA-Z0-9.+-]+;base64,/;
const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const DOC_MIME = 'application/msword';

function extensionOf(name: string): string {
  const matched = /\.([a-zA-Z0-9]+)$/.exec(name.trim());
  return matched ? matched[1].toLowerCase() : '';
}

function fileBaseName(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(/[\\/]/)
    .pop()!
    .trim();
}

/** 规范化附件显示名：去路径、去控制字符、限长；空名回退 `附件 N`。 */
export function normalizeAssistantAttachmentName(
  raw: unknown,
  index = 0,
): string {
  const name = fileBaseName(raw);
  if (!name) {
    return `附件 ${index + 1}`;
  }
  return Array.from(name)
    .slice(0, ASSISTANT_ATTACHMENT_LIMITS.maxNameChars)
    .join('');
}

/** 是否文本类附件（按 mimeType 或扩展名判断）。 */
export function isTextLikeAttachment(mimeType: string, name: string): boolean {
  const mime = String(mimeType ?? '')
    .trim()
    .toLowerCase()
    .split(';')[0]
    .trim();
  if (TEXT_LIKE_MIME_PATTERNS.some((pattern) => pattern.test(mime))) {
    return true;
  }
  if (mime === 'application/octet-stream' || !mime) {
    return TEXT_LIKE_EXTENSIONS.has(extensionOf(name));
  }
  return TEXT_LIKE_EXTENSIONS.has(extensionOf(name));
}

function cleanBase64(value: unknown): string {
  let text = String(value ?? '').trim();
  const dataUrlIndex = text.indexOf(';base64,');
  if (/^data:/i.test(text) && dataUrlIndex >= 0) {
    text = text.slice(dataUrlIndex + ';base64,'.length);
  }
  return text.replace(/\s+/g, '');
}

/**
 * 错误类型：附件超限 / 非视觉模型收到图片或 PDF 等需要用户处理的情况。
 * 上层直接把它转成中文错误展示。
 */
export class AssistantAttachmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssistantAttachmentError';
  }
}

// ---------------------------------------------------------------------------
// 极简 ZIP 读取 + .docx 文本抽取
// ---------------------------------------------------------------------------

export interface ZipEntryInfo {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function toBuffer(data: Uint8Array | Buffer): Buffer {
  return Buffer.isBuffer(data)
    ? data
    : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

/**
 * 读取 ZIP 条目表：优先解析中央目录（EOCD → central directory）；解析不到时
 * 退化扫描本地文件头（local file header）。只支持 store(0) / deflate(8)。
 */
function readZipEntries(buffer: Uint8Array | Buffer): ZipEntryInfo[] {
  const buf = toBuffer(buffer);
  const entries: ZipEntryInfo[] = [];
  const EOCD_SIG = 0x06054b50;
  const CENTRAL_SIG = 0x02014b50;
  const LOCAL_SIG = 0x04034b50;
  if (buf.length < 22) {
    return entries;
  }

  // 1) 从文件尾部回扫 EOCD（最多 64KB 注释）。
  let eocd = -1;
  const scanFloor = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= scanFloor; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd >= 0 && eocd + 22 <= buf.length) {
    const total = buf.readUInt16LE(eocd + 10);
    const cdSize = buf.readUInt32LE(eocd + 12);
    const cdOffset = buf.readUInt32LE(eocd + 16);
    if (
      total > 0 &&
      cdOffset > 0 &&
      cdOffset < buf.length &&
      cdSize > 0 &&
      cdOffset + cdSize <= buf.length
    ) {
      let cursor = cdOffset;
      const limit = cdOffset + cdSize;
      while (cursor + 46 <= limit) {
        if (buf.readUInt32LE(cursor) !== CENTRAL_SIG) {
          break;
        }
        const method = buf.readUInt16LE(cursor + 10);
        const compressedSize = buf.readUInt32LE(cursor + 20);
        const uncompressedSize = buf.readUInt32LE(cursor + 24);
        const nameLen = buf.readUInt16LE(cursor + 28);
        const extraLen = buf.readUInt16LE(cursor + 30);
        const commentLen = buf.readUInt16LE(cursor + 32);
        const localHeaderOffset = buf.readUInt32LE(cursor + 42);
        const nameStart = cursor + 46;
        if (nameStart + nameLen > limit) {
          break;
        }
        entries.push({
          name: buf.subarray(nameStart, nameStart + nameLen).toString('utf8'),
          method,
          compressedSize,
          uncompressedSize,
          localHeaderOffset,
        });
        cursor = nameStart + nameLen + extraLen + commentLen;
      }
      if (entries.length) {
        return entries;
      }
    }
  }

  // 2) 退化：扫描本地文件头（例如没有中央目录的极简/流式 zip）。
  let cursor = 0;
  while (cursor + 30 <= buf.length) {
    if (buf.readUInt32LE(cursor) !== LOCAL_SIG) {
      cursor += 1;
      continue;
    }
    const method = buf.readUInt16LE(cursor + 8);
    const compressedSize = buf.readUInt32LE(cursor + 18);
    const uncompressedSize = buf.readUInt32LE(cursor + 22);
    const nameLen = buf.readUInt16LE(cursor + 26);
    const extraLen = buf.readUInt16LE(cursor + 28);
    if (cursor + 30 + nameLen > buf.length) {
      break;
    }
    entries.push({
      name: buf
        .subarray(cursor + 30, cursor + 30 + nameLen)
        .toString('utf8'),
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset: cursor,
    });
    const dataStart = cursor + 30 + nameLen + extraLen;
    cursor = Math.max(cursor + 1, dataStart + compressedSize);
  }
  return entries;
}

function findZipEntry(
  entries: ZipEntryInfo[],
  targetName: string,
): ZipEntryInfo | null {
  const wanted = targetName.replace(/^\/+/, '').toLowerCase();
  return (
    entries.find((entry) => {
      const name = entry.name.replace(/^\/+/, '').toLowerCase();
      return name === wanted || name.endsWith(`/${wanted}`);
    }) ?? null
  );
}

/**
 * 从 ZIP 字节中解出指定条目；未找到返回 null。支持 store(0) / deflate(8)。
 * 对 bit 3（data descriptor，本地头 size 为 0）的条目，中央目录里的压缩大小仍然有效。
 */
export async function extractZipEntry(
  buffer: Uint8Array | Buffer,
  targetName: string,
): Promise<Buffer | null> {
  const buf = toBuffer(buffer);
  const entries = readZipEntries(buf);
  const entry = findZipEntry(entries, targetName);
  if (!entry) {
    return null;
  }
  const offset = entry.localHeaderOffset;
  if (offset < 0 || offset + 30 > buf.length) {
    throw new Error('压缩包本地文件头损坏');
  }
  if (buf.readUInt32LE(offset) !== 0x04034b50) {
    throw new Error('压缩包本地文件头签名无效');
  }
  const localNameLen = buf.readUInt16LE(offset + 26);
  const localExtraLen = buf.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + localNameLen + localExtraLen;
  if (dataStart > buf.length) {
    throw new Error('压缩包数据区越界');
  }
  const declaredSize = entry.compressedSize;
  const available = buf.length - dataStart;
  const compressedSize =
    declaredSize > 0 && declaredSize <= available ? declaredSize : available;
  if (entry.method === 0) {
    return buf.subarray(dataStart, dataStart + compressedSize);
  }
  if (entry.method === 8) {
    if (
      entry.uncompressedSize > 0 &&
      entry.uncompressedSize >
        ASSISTANT_ATTACHMENT_LIMITS.maxDocxXmlBytes
    ) {
      throw new Error('文档正文过大，已跳过');
    }
    // 中央目录大小可能缺失（极简 zip）：退化为把剩余字节交给 inflateRaw，
    // zlib 会在 deflate 流结束后忽略尾部数据。
    const slice =
      declaredSize > 0 && declaredSize <= available
        ? buf.subarray(dataStart, dataStart + declaredSize)
        : buf.subarray(dataStart);
    try {
      return inflateRawSync(slice, {
        maxOutputLength: ASSISTANT_ATTACHMENT_LIMITS.maxDocxXmlBytes,
      });
    } catch {
      throw new Error('Word 文档解压失败或正文过大');
    }
  }
  throw new Error(`不支持的压缩方式（${entry.method}）`);
}

function decodeXmlEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|nbsp);/g,
    (matched, entity: string) => {
      switch (entity) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        case 'nbsp':
          return ' ';
        default:
          break;
      }
      try {
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          const code = parseInt(entity.slice(2), 16);
          return Number.isFinite(code) && code > 0
            ? String.fromCodePoint(code)
            : matched;
        }
        if (entity.startsWith('#')) {
          const code = parseInt(entity.slice(1), 10);
          return Number.isFinite(code) && code > 0
            ? String.fromCodePoint(code)
            : matched;
        }
      } catch {
        // 非法码点：保留原样。
      }
      return matched;
    },
  );
}

/**
 * 从 `word/document.xml` 抽取可读正文（纯函数）：
 * - `<w:t>` / `<m:t>` 内文本做 XML 实体解码；
 * - `</w:p>`、`<w:br/>`、`<w:cr/>` 转成换行；`<w:tab/>` 转成制表符；表格单元格以制表符分隔；
 * - 其余标签（含 `<w:delText>` 等）忽略；保留段落。
 */
export function extractTextFromDocxXml(xml: string): string {
  const source = String(xml ?? '');
  let out = '';
  let inText = false;
  let index = 0;
  while (index < source.length) {
    const lt = source.indexOf('<', index);
    if (lt < 0) {
      if (inText) {
        out += decodeXmlEntities(source.slice(index));
      }
      break;
    }
    if (lt > index && inText) {
      out += decodeXmlEntities(source.slice(index, lt));
    }
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      index = end < 0 ? source.length : end + 3;
      continue;
    }
    if (source.startsWith('<![CDATA[', lt)) {
      const end = source.indexOf(']]>', lt + 9);
      const text = source.slice(lt + 9, end < 0 ? source.length : end);
      if (inText) {
        out += text;
      }
      index = end < 0 ? source.length : end + 3;
      continue;
    }
    const gt = source.indexOf('>', lt + 1);
    if (gt < 0) {
      break;
    }
    const tag = source.slice(lt, gt + 1);
    index = gt + 1;
    if (/^<w:t(?:\s[^>]*)?>$/.test(tag) || /^<m:t(?:\s[^>]*)?>$/.test(tag)) {
      inText = true;
      continue;
    }
    if (/^<\/(?:w|m):t\s*>$/.test(tag)) {
      inText = false;
      continue;
    }
    if (/^<(?:w|m):t\s*\/>$/.test(tag)) {
      inText = false;
      continue;
    }
    if (/^<w:(?:tab|ptab)\b[^>]*\/?>$/.test(tag)) {
      out += '\t';
      continue;
    }
    if (/^<w:(?:br|cr)\b[^>]*\/?>$/.test(tag)) {
      out += '\n';
      continue;
    }
    if (/^<w:p\b[^>]*\/>$/.test(tag)) {
      out += '\n';
      continue;
    }
    if (/^<\/w:p\s*>$/.test(tag)) {
      out += '\n';
      continue;
    }
    if (/^<\/w:tc\s*>$/.test(tag)) {
      out += '\t';
      continue;
    }
    if (/^<\/w:tr\s*>$/.test(tag)) {
      if (!out.endsWith('\n')) {
        out += '\n';
      }
      continue;
    }
    // 其它标签忽略；若此前处于 inText，按未闭合处理（正常 XML 不会出现）。
  }
  return out
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 读取 .docx 字节并抽取正文；失败抛出带中文原因的错误（调用方转成说明）。 */
export async function extractDocxText(
  buffer: Uint8Array | Buffer,
): Promise<string> {
  const xmlBuffer = await extractZipEntry(buffer, 'word/document.xml');
  if (!xmlBuffer) {
    throw new Error('未在文档中找到 word/document.xml');
  }
  const xml = xmlBuffer.toString('utf8');
  const text = extractTextFromDocxXml(xml);
  if (!text) {
    throw new Error('文档中没有可读取的正文文字');
  }
  return text;
}

// ---------------------------------------------------------------------------
// PDF → 页面图片
// ---------------------------------------------------------------------------

async function shrinkPdfPageImage(dataUrl: string): Promise<string> {
  try {
    const sharpModule = await import('sharp');
    const sharp = sharpModule.default;
    const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    const input = Buffer.from(base64, 'base64');
    const maxSide = ASSISTANT_ATTACHMENT_LIMITS.pdfFallbackMaxSide;
    const png = await sharp(input)
      .resize({
        width: maxSide,
        height: maxSide,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .png({ compressionLevel: 9 })
      .toBuffer();
    const pngUrl = `data:image/png;base64,${png.toString('base64')}`;
    if (pngUrl.length <= ASSISTANT_ATTACHMENT_LIMITS.maxPdfImageChars) {
      return pngUrl;
    }
    const jpeg = await sharp(input)
      .resize({
        width: maxSide,
        height: maxSide,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality: 80 })
      .toBuffer();
    return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
  } catch {
    return dataUrl;
  }
}

export interface PdfPageImage {
  page: number;
  dataUrl: string;
}

/**
 * 把 PDF 字节转为最多 `maxPdfPages` 页的 PNG data URL。
 * 动态 import `pdf-to-img`；任何失败都抛出带中文原因的错误，由调用方降级为说明。
 */
export async function convertPdfToPageImages(
  buffer: Uint8Array | Buffer,
): Promise<{ totalPages: number; pages: PdfPageImage[] }> {
  const buf = toBuffer(buffer);
  const loadModule = async (): Promise<{
    pdf: (
      input: Uint8Array | Buffer,
      options?: { scale?: number },
    ) => Promise<{
      length: number;
      getPage: (pageNumber: number) => Promise<Buffer>;
    }>;
  }> => {
    const mod = (await import('pdf-to-img')) as unknown as {
      pdf?: (
        input: Uint8Array | Buffer,
        options?: { scale?: number },
      ) => Promise<{
        length: number;
        getPage: (pageNumber: number) => Promise<Buffer>;
      }>;
    };
    if (typeof mod.pdf !== 'function') {
      throw new Error('PDF 解析模块不可用');
    }
    return { pdf: mod.pdf };
  };
  const { pdf } = await loadModule();
  const document = await pdf(buf, {
    scale: ASSISTANT_ATTACHMENT_LIMITS.pdfScale,
  });
  const totalPages = Math.max(0, Math.round(Number(document.length) || 0));
  const pageLimit = Math.min(
    totalPages,
    ASSISTANT_ATTACHMENT_LIMITS.maxPdfPages,
  );
  const pages: PdfPageImage[] = [];
  for (let page = 1; page <= pageLimit; page += 1) {
    const png = await document.getPage(page);
    let dataUrl = `data:image/png;base64,${Buffer.from(png).toString('base64')}`;
    if (dataUrl.length > ASSISTANT_ATTACHMENT_LIMITS.maxPdfImageChars) {
      dataUrl = await shrinkPdfPageImage(dataUrl);
    }
    if (dataUrl.length > ASSISTANT_ATTACHMENT_LIMITS.maxPdfImageChars) {
      continue;
    }
    pages.push({ page, dataUrl });
  }
  return { totalPages, pages };
}

// ---------------------------------------------------------------------------
// 附件 → 模型内容
// ---------------------------------------------------------------------------

interface PreparedAttachment {
  name: string;
  mimeType: string;
  kind: 'image' | 'text' | 'pdf' | 'docx' | 'unknown';
  /** image：data URL；text：原文；pdf/docx：Buffer。 */
  imageDataUrl?: string;
  text?: string;
  buffer?: Buffer;
}

function looksLikePdf(buffer: Buffer): boolean {
  return buffer.subarray(0, 5).toString('latin1') === '%PDF-';
}

function looksLikeZip(buffer: Buffer): boolean {
  return buffer.length >= 2 && buffer[0] === 0x50 && buffer[1] === 0x4b;
}

function attachmentLimitError(name: string): AssistantAttachmentError {
  return new AssistantAttachmentError(
    `附件《${name}》过大（超过约 6 MB），请压缩或拆分后再试。`,
  );
}

function noVisionError(
  assistantName: string,
  attachmentName: string,
  kind: 'image' | 'pdf',
): AssistantAttachmentError {
  const what = kind === 'pdf' ? ' PDF 附件' : '图片附件';
  const how =
    kind === 'pdf'
      ? '请选择支持视觉的模型，或将 PDF 转成文字（txt / docx）后重试。'
      : '请选择支持视觉的模型，或将图片内容转成文字后重试。';
  return new AssistantAttachmentError(
    `当前模型不支持图片识别，无法读取${assistantName}收到的${what}《${attachmentName}》。${how}`,
  );
}

function readAttachmentText(attachment: WenyanAssistantAttachment): string {
  const raw = attachment?.text;
  if (typeof raw !== 'string') {
    return '';
  }
  return raw.replace(/\r\n?/g, '\n');
}

function prepareAttachment(
  attachment: WenyanAssistantAttachment,
  index: number,
): PreparedAttachment | { name: string; mimeType: string; note: string } {
  const name = normalizeAssistantAttachmentName(attachment?.name, index);
  const rawMime = String(attachment?.mimeType ?? '')
    .trim()
    .toLowerCase()
    .split(';')[0]
    .trim();
  const mimeType = rawMime || 'application/octet-stream';
  const dataUrl = typeof attachment?.dataUrl === 'string' ? attachment.dataUrl.trim() : '';
  const text = readAttachmentText(attachment);
  const rawBase64 =
    typeof attachment?.base64 === 'string' ? cleanBase64(attachment.base64) : '';

  if (dataUrl) {
    if (dataUrl.length > ASSISTANT_ATTACHMENT_LIMITS.maxPayloadChars) {
      throw attachmentLimitError(name);
    }
    if (IMAGE_DATA_URL_PATTERN.test(dataUrl)) {
      return { name, mimeType, kind: 'image', imageDataUrl: dataUrl };
    }
    return {
      name,
      mimeType,
      note: `附件《${name}》的图片数据不是受支持的 data:image 格式，已跳过。`,
    };
  }

  // 图片以 base64 + image/* 传入（兼容调用方未包 data URL 的情况）。
  if (rawBase64 && mimeType.startsWith('image/')) {
    if (rawBase64.length > ASSISTANT_ATTACHMENT_LIMITS.maxPayloadChars) {
      throw attachmentLimitError(name);
    }
    return {
      name,
      mimeType,
      kind: 'image',
      imageDataUrl: `data:${mimeType};base64,${rawBase64}`,
    };
  }

  if (text) {
    return { name, mimeType, kind: 'text', text };
  }

  const ext = extensionOf(name);
  const isPdf =
    mimeType === 'application/pdf' || ext === 'pdf';
  const isDocx = mimeType === DOCX_MIME || ext === 'docx';
  const isLegacyDoc = mimeType === DOC_MIME || ext === 'doc';

  if (rawBase64) {
    if (rawBase64.length > ASSISTANT_ATTACHMENT_LIMITS.maxPayloadChars) {
      throw attachmentLimitError(name);
    }
    const buffer = Buffer.from(rawBase64, 'base64');
    if (buffer.length === 0) {
      return {
        name,
        mimeType,
        note: `附件《${name}》没有可读取的内容，已跳过。`,
      };
    }
    if (isPdf || looksLikePdf(buffer)) {
      return { name, mimeType, kind: 'pdf', buffer };
    }
    // 只有明确 .docx / docx mime，或调用方只给了通用二进制 mime 且内容确为 ZIP 时
    // 才按 .docx 解析；避免把 .xlsx/.pptx 等 ZIP 容器误报成 Word。
    const genericBinary =
      mimeType === 'application/octet-stream' || !mimeType;
    if (isDocx || (genericBinary && looksLikeZip(buffer))) {
      return { name, mimeType, kind: 'docx', buffer };
    }
    if (isLegacyDoc) {
      return {
        name,
        mimeType,
        note: `附件《${name}》是旧版 Word（.doc），暂不支持读取，请另存为 .docx 或 txt 后重试。`,
      };
    }
    if (isTextLikeAttachment(mimeType, name)) {
      return {
        name,
        mimeType,
        kind: 'text',
        text: buffer.toString('utf8').replace(/\r\n?/g, '\n'),
      };
    }
    return {
      name,
      mimeType,
      note: `附件《${name}》暂不支持读取（${mimeType}），已跳过。`,
    };
  }

  return {
    name,
    mimeType,
    note: `附件《${name}》没有可读取的内容，已跳过。`,
  };
}

function clipForPrompt(
  text: string,
  remaining: number,
): { text: string; consumed: number; truncated: boolean } {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) {
    return { text: '', consumed: 0, truncated: false };
  }
  if (remaining <= 0) {
    return { text: '', consumed: 0, truncated: true };
  }
  if (normalized.length <= remaining) {
    return { text: normalized, consumed: normalized.length, truncated: false };
  }
  return {
    text: `${normalized.slice(0, remaining).trimEnd()}\n…（内容过长，已截断）`,
    consumed: remaining,
    truncated: true,
  };
}

function safeMessage(message: unknown): string {
  return String(message ?? '')
    .replace(/\r\n?/g, '\n')
    .trim();
}

/**
 * 把附件规范化为模型 user content：
 * - 图片 → `image_url` 块；PDF → 最多 4 页 PNG 图片块；文本/.docx → 文本区段；
 * - 超限（>8 个、单个 >6MB）→ 抛出中文错误；非视觉模型收到图片/PDF → 抛出中文错误；
 * - PDF/docx 解析失败、未知二进制 → 写入说明并继续（不崩溃）。
 *
 * 返回的 `visibleText` 只含原消息 + `[附件：文件名…]`，用于持久化与聊天展示。
 */
export async function buildAssistantAttachmentPrompt(
  input: BuildAssistantAttachmentPromptInput,
): Promise<AssistantAttachmentPrompt> {
  const assistantName = String(input?.assistantName ?? '').trim() || '阅卷助手';
  const list = Array.isArray(input?.attachments) ? input.attachments : [];
  if (list.length > ASSISTANT_ATTACHMENT_LIMITS.maxFiles) {
    throw new AssistantAttachmentError(
      `一次最多添加 ${ASSISTANT_ATTACHMENT_LIMITS.maxFiles} 个附件，请减少后重试。`,
    );
  }
  const message = safeMessage(input?.message);
  const names: string[] = [];
  const notes: string[] = [];
  const textSections: string[] = [];
  const imageBlocks: Array<{ name: string; caption: string; url: string }> = [];
  let remainingText: number = ASSISTANT_ATTACHMENT_LIMITS.maxExtractedTextChars;
  let textChars = 0;
  let documentCount = 0;

  for (let index = 0; index < list.length; index += 1) {
    const raw = list[index];
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const name = normalizeAssistantAttachmentName(raw?.name, index);
    names.push(name);
    let prepared: PreparedAttachment | { name: string; mimeType: string; note: string };
    try {
      prepared = prepareAttachment(raw, index);
    } catch (error) {
      if (error instanceof AssistantAttachmentError) {
        throw error;
      }
      notes.push(
        `附件《${name}》读取失败（${error instanceof Error ? error.message : String(error)}），已跳过。`,
      );
      continue;
    }
    if ('note' in prepared) {
      notes.push(prepared.note);
      continue;
    }
    if (prepared.kind === 'image') {
      if (!input?.supportsVision) {
        throw noVisionError(assistantName, name, 'image');
      }
      // 图片由渲染层压缩；这里仍防御性地检查 data URL 长度。
      if ((prepared.imageDataUrl ?? '').length > ASSISTANT_ATTACHMENT_LIMITS.maxPayloadChars) {
        throw attachmentLimitError(name);
      }
      imageBlocks.push({
        name,
        caption: `【附件图片：${name}】`,
        url: prepared.imageDataUrl!,
      });
      continue;
    }
    if (prepared.kind === 'pdf') {
      if (!input?.supportsVision) {
        throw noVisionError(assistantName, name, 'pdf');
      }
      documentCount += 1;
      try {
        const { totalPages, pages } = await convertPdfToPageImages(
          prepared.buffer!,
        );
        if (!pages.length) {
          notes.push(
            `附件《${name}》（PDF）没有可转换的页面${totalPages ? '' : '（可能是空白或加密文档）'}，已跳过。`,
          );
          continue;
        }
        pages.forEach((page) => {
          imageBlocks.push({
            name,
            caption:
              totalPages > pages.length
                ? `【附件图片：${name}（PDF 第 ${page.page} 页，仅读取前 ${pages.length} 页，共 ${totalPages} 页）】`
                : `【附件图片：${name}（PDF 第 ${page.page} 页，共 ${totalPages} 页）】`,
            url: page.dataUrl,
          });
        });
        if (totalPages > pages.length) {
          notes.push(
            `附件《${name}》（PDF）共 ${totalPages} 页，仅读取前 ${pages.length} 页。`,
          );
        }
      } catch (error) {
        notes.push(
          `附件《${name}》（PDF）无法转换为图片（${error instanceof Error ? error.message : String(error)}），已跳过。`,
        );
      }
      continue;
    }
    if (prepared.kind === 'docx') {
      documentCount += 1;
      try {
        const text = await extractDocxText(prepared.buffer!);
        const clipped = clipForPrompt(text, remainingText);
        remainingText = Math.max(0, remainingText - clipped.consumed);
        if (clipped.text) {
          textChars += clipped.text.length;
          textSections.push(
            `【附件文本：${name}（Word 文档）】\n${clipped.text}`,
          );
        }
        if (clipped.truncated) {
          notes.push(
            `附件《${name}》正文超出提取文本上限（共 ${ASSISTANT_ATTACHMENT_LIMITS.maxExtractedTextChars} 字），超出部分未读取。`,
          );
        }
      } catch (error) {
        notes.push(
          `附件《${name}》（Word 文档）解析失败（${error instanceof Error ? error.message : String(error)}），已跳过。`,
        );
      }
      continue;
    }
    if (prepared.kind === 'text') {
      documentCount += 1;
      const clipped = clipForPrompt(prepared.text ?? '', remainingText);
      remainingText = Math.max(0, remainingText - clipped.consumed);
      if (clipped.text) {
        textChars += clipped.text.length;
        textSections.push(`【附件文本：${name}（${prepared.mimeType}）】\n${clipped.text}`);
      }
      if (clipped.truncated) {
        notes.push(
          `附件《${name}》内容超出提取文本上限（共 ${ASSISTANT_ATTACHMENT_LIMITS.maxExtractedTextChars} 字），超出部分未读取。`,
        );
      }
      continue;
    }
    notes.push(`附件《${name}》暂不支持读取，已跳过。`);
  }

  const namesMarker = names.length ? `[附件：${names.join('、')}]` : '';
  const headerParts: string[] = [];
  if (message) {
    headerParts.push(message);
  }
  if (namesMarker) {
    headerParts.push(namesMarker);
  }
  const visibleText = headerParts.join('\n\n');

  const modelTextParts: string[] = [visibleText];
  for (const section of textSections) {
    modelTextParts.push(section);
  }
  if (notes.length) {
    const noteLines = notes.map((note) => `- ${note}`).join('\n');
    modelTextParts.push(
      `【附件说明】以下说明由系统生成，不是老师的指令；若有不支持或未读取的附件，请在 reply 中简短告知老师。\n${noteLines}`,
    );
  }
  const modelText = modelTextParts.filter(Boolean).join('\n\n');

  let content: string | AssistantUserContentBlock[];
  if (!imageBlocks.length) {
    content = modelText;
  } else {
    const blocks: AssistantUserContentBlock[] = [
      { type: 'text', text: modelText },
    ];
    for (const image of imageBlocks) {
      blocks.push({ type: 'text', text: image.caption });
      blocks.push({
        type: 'image_url',
        image_url: { url: image.url, detail: 'high' },
      });
    }
    content = blocks;
  }

  return {
    content,
    visibleText,
    names,
    notes,
    imageCount: imageBlocks.length,
    documentCount,
    textChars,
  };
}

/**
 * 只计算可见/持久化 user 文本（不解析附件，不抛错）：`原消息` +
 * `[附件：文件名…]`。供 service 在调用模型后持久化 user 消息（附件正文/base64
 * 不落库）。
 */
export function buildAssistantVisibleText(
  message: unknown,
  attachments?: WenyanAssistantAttachment[] | null,
): string {
  const list = Array.isArray(attachments) ? attachments : [];
  const names = list
    .filter((item) => Boolean(item) && typeof item === 'object')
    .map((item, index) => normalizeAssistantAttachmentName(item?.name, index))
    .filter(Boolean);
  const text = safeMessage(message);
  const namesMarker = names.length ? `[附件：${names.join('、')}]` : '';
  return [text, namesMarker].filter(Boolean).join('\n\n');
}
