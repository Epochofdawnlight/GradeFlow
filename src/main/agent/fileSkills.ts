import fs from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import ExcelJS from 'exceljs';
import sharp from 'sharp';

export interface FileInspectResult {
  filePath: string;
  fileName: string;
  ext: string;
  kind: 'docx' | 'xlsx' | 'csv' | 'pdf' | 'text' | 'image' | 'unknown';
  sizeBytes: number;
  text?: string;
  truncated?: boolean;
  pageCount?: number;
  renderedPages?: Array<{ page: number; dataUrl: string }>;
  sheets?: Array<{ name: string; rowCount: number; previewRows: string[][] }>;
  imageDataUrl?: string;
  imageMeta?: { width?: number; height?: number };
  note?: string;
}

const MAX_TEXT_CHARS = 30_000;
const MAX_DOCX_XML_BYTES = 30 * 1024 * 1024;

function decodeXmlEntities(xml: string): string {
  return xml
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    });
}

function extractZipEntry(buf: Buffer, targetName: string): Buffer | null {
  // Locate End of Central Directory (EOCD)
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return null;

  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const cdEntries = buf.readUInt16LE(eocdOffset + 10);
  let pos = cdOffset;

  for (let i = 0; i < cdEntries && pos + 46 <= buf.length; i += 1) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const compression = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (name !== targetName) continue;
    if (uncompSize > MAX_DOCX_XML_BYTES) {
      throw new Error(`DOCX 内容过大（超过 30MB），已跳过。`);
    }
    if (localHeaderOffset + 30 > buf.length) return null;
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const slice = buf.subarray(dataStart, dataStart + compSize);
    if (compression === 0) return slice;
    if (compression === 8) return inflateRawSync(slice);
    return null;
  }
  return null;
}

/**
 * 解析 .docx 的 word/document.xml，同时保留普通段落与表格行（单元格用 ` | ` 分隔）。
 */
export function extractDocxTextWithTables(buffer: Buffer): string {
  const xmlBuf = extractZipEntry(buffer, 'word/document.xml');
  if (!xmlBuf) {
    throw new Error('未能从 .docx 中找到 word/document.xml，文件可能已损坏。');
  }
  const xml = xmlBuf.toString('utf8');
  // 表格单元格边界转为制表/竖线，表格行与段落转为换行
  const normalized = xml
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<\/w:tc>\s*<w:tc\b[^>]*>/g, ' | ')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '');

  return decodeXmlEntities(normalized)
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

export async function inspectLocalFile(
  filePath: string,
  options: { pageStart?: number; pageEnd?: number; maxChars?: number } = {},
): Promise<FileInspectResult> {
  const resolved = path.resolve(filePath);
  const stat = await fs.stat(resolved);
  const fileName = path.basename(resolved);
  const ext = path.extname(resolved).toLowerCase();
  const maxChars = Math.min(
    MAX_TEXT_CHARS,
    Math.max(1000, Number(options.maxChars) || MAX_TEXT_CHARS),
  );

  if (ext === '.docx') {
    const buf = await fs.readFile(resolved);
    const full = extractDocxTextWithTables(buf);
    const truncated = full.length > maxChars;
    return {
      filePath: resolved,
      fileName,
      ext,
      kind: 'docx',
      sizeBytes: stat.size,
      text: truncated ? `${full.slice(0, maxChars)}\n…（内容过长，已截断）` : full,
      truncated,
    };
  }

  if (ext === '.xlsx' || ext === '.xls') {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(resolved);
    const sheets: Array<{ name: string; rowCount: number; previewRows: string[][] }> = [];
    for (const sheet of workbook.worksheets.slice(0, 6)) {
      const previewRows: string[][] = [];
      sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
        if (rowNumber > 25) return;
        const vals = Array.isArray(row.values) ? row.values.slice(1) : [];
        previewRows.push(vals.map((v) => String(v ?? '').trim()));
      });
      sheets.push({
        name: sheet.name,
        rowCount: sheet.rowCount,
        previewRows,
      });
    }
    return {
      filePath: resolved,
      fileName,
      ext,
      kind: 'xlsx',
      sizeBytes: stat.size,
      sheets,
      note: `共 ${workbook.worksheets.length} 个工作表，每个表预览前 25 行。`,
    };
  }

  if (ext === '.csv') {
    const raw = await fs.readFile(resolved, 'utf8');
    const lines = raw.split(/\r?\n/).filter((l) => l.trim());
    const preview = lines.slice(0, 30).join('\n');
    return {
      filePath: resolved,
      fileName,
      ext,
      kind: 'csv',
      sizeBytes: stat.size,
      text: preview.slice(0, maxChars),
      truncated: lines.length > 30,
      note: `CSV 共 ${lines.length} 行，已预览前 ${Math.min(30, lines.length)} 行。`,
    };
  }

  if (ext === '.pdf') {
    const { pdf } = await import('pdf-to-img');
    const document = await pdf(resolved, { scale: 1.4 });
    const pageStart = Math.max(1, Number(options.pageStart) || 1);
    const pageEnd = Math.min(pageStart + 3, Number(options.pageEnd) || pageStart + 3);
    const renderedPages: Array<{ page: number; dataUrl: string }> = [];
    let pageCount = 0;
    for await (const pageBuffer of document) {
      pageCount += 1;
      if (pageCount >= pageStart && pageCount <= pageEnd) {
        const jpeg = await sharp(pageBuffer)
          .resize({ width: 1400, height: 1400, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 82 })
          .toBuffer();
        renderedPages.push({
          page: pageCount,
          dataUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}`,
        });
      }
    }
    return {
      filePath: resolved,
      fileName,
      ext,
      kind: 'pdf',
      sizeBytes: stat.size,
      pageCount,
      renderedPages,
      note: `PDF 共 ${pageCount} 页，本次已渲染第 ${pageStart}–${Math.min(pageEnd, pageCount)} 页供视觉模型阅读。`,
    };
  }

  if (['.png', '.jpg', '.jpeg', '.webp', '.bmp'].includes(ext)) {
    const meta = await sharp(resolved).metadata();
    const jpeg = await sharp(resolved)
      .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer();
    return {
      filePath: resolved,
      fileName,
      ext,
      kind: 'image',
      sizeBytes: stat.size,
      imageMeta: { width: meta.width, height: meta.height },
      imageDataUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}`,
    };
  }

  if (['.txt', '.md', '.markdown', '.json', '.yaml', '.yml', '.csv'].includes(ext)) {
    const full = await fs.readFile(resolved, 'utf8');
    const truncated = full.length > maxChars;
    return {
      filePath: resolved,
      fileName,
      ext,
      kind: 'text',
      sizeBytes: stat.size,
      text: truncated ? `${full.slice(0, maxChars)}\n…（内容过长，已截断）` : full,
      truncated,
    };
  }

  // 任意其他文件：若是小型纯文本文件则自动提取预览，否则返回文件元信息供 Agent 后续调用工具处理
  if (stat.size <= 2 * 1024 * 1024) {
    try {
      const sampleBuf = await fs.readFile(resolved);
      const isBinary = sampleBuf.subarray(0, 4096).includes(0);
      if (!isBinary) {
        const full = sampleBuf.toString('utf8');
        const truncated = full.length > maxChars;
        return {
          filePath: resolved,
          fileName,
          ext,
          kind: 'text',
          sizeBytes: stat.size,
          text: truncated ? `${full.slice(0, maxChars)}\n…（内容过长，已截断）` : full,
          truncated,
        };
      }
    } catch {
      // fall through to metadata response
    }
  }

  return {
    filePath: resolved,
    fileName,
    ext,
    kind: 'unknown',
    sizeBytes: stat.size,
    note: `已收到 ${ext || '未知格式'} 二进制文件（${(stat.size / 1024).toFixed(1)} KB），暂不支持直接展开正文；若是旧版 .doc 建议另存为 .docx。`,
  };
}

export async function exportMarkdownToFile(
  outputPath: string,
  markdown: string,
): Promise<{ outputPath: string; bytes: number }> {
  const resolved = path.resolve(outputPath);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await fs.writeFile(resolved, markdown, 'utf8');
  return { outputPath: resolved, bytes: Buffer.byteLength(markdown, 'utf8') };
}
