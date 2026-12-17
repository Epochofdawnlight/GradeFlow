import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { WenyanAssistantAttachment } from '@preload/contracts';
import {
  ASSISTANT_ATTACHMENT_LIMITS,
  AssistantAttachmentError,
  assistantAttachmentInputSchema,
  assistantAttachmentsInputSchema,
  buildAssistantAttachmentPrompt,
  buildAssistantVisibleText,
  convertPdfToPageImages,
  extractDocxText,
  extractTextFromDocxXml,
  extractZipEntry,
  isTextLikeAttachment,
  normalizeAssistantAttachmentName,
} from '@main/wenyan/assistantAttachments';

// ---------------------------------------------------------------------------
// 测试夹具：极简 ZIP / DOCX、极简 PDF
// ---------------------------------------------------------------------------

interface ZipFixtureEntry {
  name: string;
  data: Buffer;
  store?: boolean;
}

/** 构造一个最小 ZIP（本地文件头 + 中央目录 + EOCD）；CRC 填 0（读取器不校验 CRC）。 */
function buildZip(
  entries: ZipFixtureEntry[],
  options: { centralDirectory?: boolean } = {},
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const method = entry.store ? 0 : 8;
    const payload = entry.store ? entry.data : deflateRawSync(entry.data);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    localParts.push(local, payload);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);
    offset += local.length + payload.length;
  }
  if (options.centralDirectory === false) {
    return Buffer.concat(localParts);
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

const DOCX_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <w:body>
    <w:p><w:r><w:t>第一段：</w:t></w:r><w:r><w:t xml:space="preserve"> 评分标准 &amp; 要点</w:t></w:r></w:p>
    <w:p><w:r><w:t>第二段</w:t><w:tab/><w:t>制表</w:t><w:br/><w:t>换行后</w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>单元格A</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>单元格B</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p><w:r><w:delText>删除的文字</w:delText><w:t>保留</w:t></w:r><w:r><m:oMath><m:r><m:t>x^2</m:t></m:r></m:oMath></w:r></w:p>
  </w:body>
</w:document>`;

function makeDocxBuffer(xml: string = DOCX_XML): Buffer {
  return buildZip([
    { name: '[Content_Types].xml', data: Buffer.from('<Types/>', 'utf8') },
    { name: 'word/document.xml', data: Buffer.from(xml, 'utf8') },
    { name: 'word/styles.xml', data: Buffer.from('<w:styles/>', 'utf8') },
  ]);
}

function escapePdfText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/** 构造一个最小多页 PDF（每页一行 Helvetica 文本）。 */
function makeTestPdf(pageTexts: string[]): Buffer {
  const count = pageTexts.length;
  const pageIds = pageTexts.map((_, index) => 4 + index * 2);
  const contentIds = pageTexts.map((_, index) => 5 + index * 2);
  const objects: string[] = [];
  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Kids [${pageIds
    .map((id) => `${id} 0 R`)
    .join(' ')}] /Count ${count} >>`;
  objects[2] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  for (let index = 0; index < count; index += 1) {
    const content = `BT /F1 24 Tf 72 720 Td (${escapePdfText(
      pageTexts[index],
    )}) Tj ET`;
    objects[pageIds[index] - 1] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentIds[index]} 0 R >>`;
    objects[contentIds[index] - 1] =
      `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`;
  }
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let index = 0; index < objects.length; index += 1) {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 0; index < objects.length; index += 1) {
    out += `${String(offsets[index]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const PNG_1X1_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const VISION = { supportsVision: true } as const;
const NO_VISION = { supportsVision: false } as const;

function textAttachment(
  name: string,
  text: string,
  mimeType = 'text/markdown',
): WenyanAssistantAttachment {
  return { name, mimeType, text };
}

function binaryAttachment(
  name: string,
  mimeType: string,
  buffer: Buffer,
): WenyanAssistantAttachment {
  return { name, mimeType, base64: buffer.toString('base64') };
}

// ---------------------------------------------------------------------------
// 纯函数 / ZIP / DOCX
// ---------------------------------------------------------------------------

describe('附件名与文本类判断', () => {
  it('normalizeAssistantAttachmentName：去路径/控制字符、限长、空名回退', () => {
    expect(normalizeAssistantAttachmentName('  C:\\tmp\\评卷 要求.md  ', 0)).toBe(
      '评卷 要求.md',
    );
    expect(normalizeAssistantAttachmentName('/home/a/b/材料.pdf', 1)).toBe(
      '材料.pdf',
    );
    expect(normalizeAssistantAttachmentName('', 2)).toBe('附件 3');
    expect(normalizeAssistantAttachmentName('   ', 0)).toBe('附件 1');
    const long = '名'.repeat(300);
    expect(
      Array.from(normalizeAssistantAttachmentName(long, 0)).length,
    ).toBe(ASSISTANT_ATTACHMENT_LIMITS.maxNameChars);
  });

  it('isTextLikeAttachment：text/*、常见文本 mime 与扩展名；图片/二进制不算', () => {
    expect(isTextLikeAttachment('text/plain', 'a.txt')).toBe(true);
    expect(isTextLikeAttachment('text/markdown', 'a.md')).toBe(true);
    expect(isTextLikeAttachment('application/json', 'a.json')).toBe(true);
    expect(isTextLikeAttachment('application/x-yaml', 'a.yaml')).toBe(true);
    expect(isTextLikeAttachment('application/octet-stream', '说明.md')).toBe(
      true,
    );
    expect(isTextLikeAttachment('application/octet-stream', 'a.TXT')).toBe(
      true,
    );
    expect(isTextLikeAttachment('image/png', 'a.png')).toBe(false);
    expect(isTextLikeAttachment('application/pdf', 'a.pdf')).toBe(false);
    expect(
      isTextLikeAttachment(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'a.docx',
      ),
    ).toBe(false);
    expect(isTextLikeAttachment('application/octet-stream', 'a.xlsx')).toBe(
      false,
    );
  });
});

describe('ZIP 读取与 .docx 文本抽取', () => {
  it('extractTextFromDocxXml：段落/制表/换行/表格/实体/数学文本；删除文本不读', () => {
    const text = extractTextFromDocxXml(DOCX_XML);
    expect(text).toContain('第一段： 评分标准 & 要点');
    expect(text).toContain('第二段\t制表\n换行后');
    expect(text).toContain('单元格A');
    expect(text).toContain('单元格B');
    expect(text).toContain('保留');
    expect(text).toContain('x^2');
    expect(text).not.toContain('删除的文字');
    // 段落保留换行；不会把 XML 标签当正文。
    expect(text.split('\n').length).toBeGreaterThanOrEqual(4);
    expect(text).not.toContain('<w:t>');
  });

  it('extractTextFromDocxXml：数字实体/中文引号/空文档', () => {
    expect(
      extractTextFromDocxXml(
        '<w:p><w:r><w:t>&#31532;&#x4E00; &quot;引号&quot;</w:t></w:r></w:p>',
      ),
    ).toBe('第一 "引号"');
    expect(extractTextFromDocxXml('<w:document/>')).toBe('');
    expect(extractTextFromDocxXml('')).toBe('');
  });

  it('extractZipEntry：中央目录定位 word/document.xml（deflate 与 store 均可）', async () => {
    const deflated = buildZip([
      { name: 'word/document.xml', data: Buffer.from(DOCX_XML, 'utf8') },
    ]);
    const xml = await extractZipEntry(deflated, 'word/document.xml');
    expect(xml?.toString('utf8')).toBe(DOCX_XML);

    const stored = buildZip(
      [{ name: 'word/document.xml', data: Buffer.from(DOCX_XML, 'utf8'), store: true }],
      { centralDirectory: false },
    );
    const xml2 = await extractZipEntry(stored, 'word/document.xml');
    expect(xml2?.toString('utf8')).toBe(DOCX_XML);
    expect(await extractZipEntry(deflated, 'word/missing.xml')).toBeNull();
  });

  it('extractDocxText：从 .docx 字节提取正文；缺 document.xml 给中文错误', async () => {
    const text = await extractDocxText(makeDocxBuffer());
    expect(text).toContain('第一段： 评分标准 & 要点');
    expect(text).toContain('保留');
    const bad = buildZip([
      { name: 'word/other.xml', data: Buffer.from('<x/>', 'utf8') },
    ]);
    await expect(extractDocxText(bad)).rejects.toThrow(
      '未在文档中找到 word/document.xml',
    );
    const emptyDoc = buildZip([
      { name: 'word/document.xml', data: Buffer.from('<w:document/>', 'utf8') },
    ]);
    await expect(extractDocxText(emptyDoc)).rejects.toThrow(
      '文档中没有可读取的正文文字',
    );
    await expect(
      extractDocxText(Buffer.from('not a zip')),
    ).rejects.toThrow('未在文档中找到 word/document.xml');
  });
});

describe('PDF → 页面图片（pdf-to-img）', () => {
  it('convertPdfToPageImages：PNG data URL、页码与总页数', async () => {
    const { totalPages, pages } = await convertPdfToPageImages(
      makeTestPdf(['第一页', '第二页']),
    );
    expect(totalPages).toBe(2);
    expect(pages).toHaveLength(2);
    expect(pages[0].page).toBe(1);
    expect(pages[1].page).toBe(2);
    for (const page of pages) {
      expect(page.dataUrl.startsWith('data:image/png;base64,')).toBe(true);
      expect(page.dataUrl.length).toBeGreaterThan(100);
    }
  });

  it('最多转换 4 页；损坏 PDF 抛错（由上层降级为说明）', async () => {
    const { totalPages, pages } = await convertPdfToPageImages(
      makeTestPdf(['1', '2', '3', '4', '5']),
    );
    expect(totalPages).toBe(5);
    expect(pages).toHaveLength(ASSISTANT_ATTACHMENT_LIMITS.maxPdfPages);
    expect(pages.map((page) => page.page)).toEqual([1, 2, 3, 4]);
    await expect(
      convertPdfToPageImages(Buffer.from('%PDF-1.4 not really a pdf')),
    ).rejects.toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// buildAssistantAttachmentPrompt
// ---------------------------------------------------------------------------

describe('buildAssistantAttachmentPrompt：文本与可见消息', () => {
  it('文本附件 → 模型内容含文本区段；可见文本仅原消息 + [附件：名]', async () => {
    const prompt = await buildAssistantAttachmentPrompt({
      message: '请按附件改材料映射',
      attachments: [
        textAttachment('要求.md', '# 要求\n把材料映射改成 {"16":"附件材料A"}'),
      ],
      ...VISION,
    });
    expect(prompt.names).toEqual(['要求.md']);
    expect(prompt.imageCount).toBe(0);
    expect(prompt.documentCount).toBe(1);
    expect(prompt.notes).toEqual([]);
    expect(prompt.visibleText).toBe(
      '请按附件改材料映射\n\n[附件：要求.md]',
    );
    expect(typeof prompt.content).toBe('string');
    const content = prompt.content as string;
    expect(content).toContain('请按附件改材料映射');
    expect(content).toContain('[附件：要求.md]');
    expect(content).toContain('【附件文本：要求.md（text/markdown）】');
    expect(content).toContain('把材料映射改成 {"16":"附件材料A"}');
    // 不把附件正文混进可见/持久化文本。
    expect(prompt.visibleText).not.toContain('附件材料A');
  });

  it('仅附件（空消息）：可见文本为 [附件：…]；文本类附件不需要视觉模型', async () => {
    const prompt = await buildAssistantAttachmentPrompt({
      message: '',
      attachments: [textAttachment('a.txt', '纯文本内容', 'text/plain')],
      ...NO_VISION,
    });
    expect(prompt.visibleText).toBe('[附件：a.txt]');
    expect(prompt.content).toContain('纯文本内容');
    expect(prompt.notes).toEqual([]);
  });

  it('多个附件按顺序列入 names；文本总长 ≤ 60k 并说明截断', async () => {
    const big = '字'.repeat(70_000);
    const prompt = await buildAssistantAttachmentPrompt({
      message: '长文档',
      attachments: [
        textAttachment('a.txt', big, 'text/plain'),
        textAttachment('b.txt', '第二份内容', 'text/plain'),
      ],
      ...VISION,
    });
    expect(prompt.names).toEqual(['a.txt', 'b.txt']);
    expect(prompt.textChars).toBeLessThanOrEqual(
      ASSISTANT_ATTACHMENT_LIMITS.maxExtractedTextChars + 20,
    );
    expect(prompt.notes.join('\n')).toContain('超出提取文本上限');
    const content = prompt.content as string;
    // 第二份附件在额度用尽后不再注入正文，但有说明。
    expect(content).not.toContain('第二份内容');
    expect(content).toContain('【附件说明】');
    expect(prompt.visibleText).toBe('长文档\n\n[附件：a.txt、b.txt]');
  });

  it('text 以 base64 传入的文本类附件也可解码读取', async () => {
    const prompt = await buildAssistantAttachmentPrompt({
      message: '',
      attachments: [
        {
          name: 'data.json',
          mimeType: 'application/json',
          base64: Buffer.from('{"a":1}', 'utf8').toString('base64'),
        },
      ],
      ...VISION,
    });
    expect(prompt.content).toContain('{"a":1}');
    expect(prompt.visibleText).toBe('[附件：data.json]');
  });
});

describe('buildAssistantAttachmentPrompt：图片与 PDF', () => {
  it('图片 → vision 内容块（text + 图片说明 + image_url），不落 base64 到可见文本', async () => {
    const prompt = await buildAssistantAttachmentPrompt({
      message: '看图',
      attachments: [
        {
          name: '题目.png',
          mimeType: 'image/png',
          dataUrl: PNG_1X1_DATA_URL,
        },
      ],
      ...VISION,
    });
    expect(prompt.imageCount).toBe(1);
    expect(prompt.documentCount).toBe(0);
    expect(prompt.visibleText).toBe('看图\n\n[附件：题目.png]');
    expect(Array.isArray(prompt.content)).toBe(true);
    const blocks = prompt.content as Array<Record<string, any>>;
    expect(blocks[0].type).toBe('text');
    expect(String(blocks[0].text)).toContain('看图');
    expect(blocks[0].text).toContain('[附件：题目.png]');
    expect(blocks[1]).toEqual({
      type: 'text',
      text: '【附件图片：题目.png】',
    });
    expect(blocks[2]).toEqual({
      type: 'image_url',
      image_url: { url: PNG_1X1_DATA_URL, detail: 'high' },
    });
    expect(prompt.visibleText).not.toContain('data:image');
  });

  it('图片以 base64 + image mime 传入时自动包 data URL', async () => {
    const raw = PNG_1X1_DATA_URL.slice(PNG_1X1_DATA_URL.indexOf(',') + 1);
    const prompt = await buildAssistantAttachmentPrompt({
      message: '',
      attachments: [{ name: 'p.png', mimeType: 'image/png', base64: raw }],
      ...VISION,
    });
    const blocks = prompt.content as Array<Record<string, any>>;
    expect(blocks[1]).toEqual({ type: 'text', text: '【附件图片：p.png】' });
    expect(blocks[2]).toEqual({
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${raw}`, detail: 'high' },
    });
  });

  it('非视觉模型 + 图片 → 清晰中文错误（带助手名与附件名），不返回内容', async () => {
    await expect(
      buildAssistantAttachmentPrompt({
        message: '看图',
        attachments: [
          { name: '题目.png', mimeType: 'image/png', dataUrl: PNG_1X1_DATA_URL },
        ],
        supportsVision: false,
        assistantName: '阅卷助手',
      }),
    ).rejects.toThrow(AssistantAttachmentError);
    await expect(
      buildAssistantAttachmentPrompt({
        message: '看图',
        attachments: [
          { name: '题目.png', mimeType: 'image/png', dataUrl: PNG_1X1_DATA_URL },
        ],
        supportsVision: false,
        assistantName: '阅卷助手（长期记忆管理）',
      }),
    ).rejects.toThrow(
      '当前模型不支持图片识别，无法读取阅卷助手（长期记忆管理）收到的图片附件《题目.png》',
    );
  });

  it('PDF：视觉模型 → 页面图片块并说明页数；非视觉 → 中文错误', async () => {
    const pdf = makeTestPdf(['PDF 第一页', 'PDF 第二页']);
    const prompt = await buildAssistantAttachmentPrompt({
      message: '读 PDF',
      attachments: [binaryAttachment('材料.pdf', 'application/pdf', pdf)],
      ...VISION,
    });
    expect(prompt.imageCount).toBe(2);
    expect(prompt.documentCount).toBe(1);
    const blocks = prompt.content as Array<Record<string, any>>;
    expect(blocks[0].type).toBe('text');
    expect(String(blocks[0].text)).toContain('[附件：材料.pdf]');
    const captions = blocks
      .filter((block) => block.type === 'text')
      .map((block) => String(block.text));
    expect(captions.join('\n')).toContain('PDF 第 1 页，共 2 页');
    expect(captions.join('\n')).toContain('PDF 第 2 页，共 2 页');
    expect(
      blocks.filter((block) => block.type === 'image_url'),
    ).toHaveLength(2);
    expect(prompt.visibleText).toBe('读 PDF\n\n[附件：材料.pdf]');

    await expect(
      buildAssistantAttachmentPrompt({
        message: '读 PDF',
        attachments: [binaryAttachment('材料.pdf', 'application/pdf', pdf)],
        ...NO_VISION,
      }),
    ).rejects.toThrow('当前模型不支持图片识别，无法读取阅卷助手收到的 PDF 附件《材料.pdf》');
  });

  it('PDF 超过 4 页：只转前 4 页并在说明里注明', async () => {
    const pdf = makeTestPdf(['1', '2', '3', '4', '5']);
    const prompt = await buildAssistantAttachmentPrompt({
      message: '',
      attachments: [binaryAttachment('长材料.pdf', 'application/pdf', pdf)],
      ...VISION,
    });
    expect(prompt.imageCount).toBe(4);
    expect(prompt.notes.join('\n')).toContain('共 5 页，仅读取前 4 页');
    const blocks = prompt.content as Array<Record<string, any>>;
    expect(String(blocks[0].text)).toContain('共 5 页，仅读取前 4 页');
  });

  it('损坏 PDF：不崩溃，写入说明并继续', async () => {
    const prompt = await buildAssistantAttachmentPrompt({
      message: '看这个 PDF',
      attachments: [
        {
          name: '坏文件.pdf',
          mimeType: 'application/pdf',
          base64: Buffer.from('%PDF-1.4 broken').toString('base64'),
        },
      ],
      ...VISION,
    });
    expect(prompt.imageCount).toBe(0);
    expect(prompt.notes.join('\n')).toContain('无法转换为图片');
    const content = prompt.content as string;
    expect(content).toContain('【附件说明】');
    expect(prompt.visibleText).toBe('看这个 PDF\n\n[附件：坏文件.pdf]');
  });
});

describe('buildAssistantAttachmentPrompt：docx / 未知二进制 / 限额', () => {
  it('docx → 提取正文文本块；可见文本只含文件名', async () => {
    const docx = makeDocxBuffer();
    const prompt = await buildAssistantAttachmentPrompt({
      message: '按 Word 要求改',
      attachments: [
        binaryAttachment(
          '评分要求.docx',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          docx,
        ),
      ],
      ...NO_VISION,
    });
    expect(prompt.documentCount).toBe(1);
    expect(prompt.imageCount).toBe(0);
    expect(prompt.notes).toEqual([]);
    const content = prompt.content as string;
    expect(content).toContain('【附件文本：评分要求.docx（Word 文档）】');
    expect(content).toContain('第一段： 评分标准 & 要点');
    expect(content).toContain('保留');
    expect(prompt.visibleText).toBe('按 Word 要求改\n\n[附件：评分要求.docx]');
    expect(prompt.visibleText).not.toContain('第一段');
  });

  it('损坏 docx：不崩溃，写入说明并继续', async () => {
    const prompt = await buildAssistantAttachmentPrompt({
      message: '',
      attachments: [
        binaryAttachment(
          '坏.docx',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          Buffer.from('not a zip at all'),
        ),
      ],
      ...VISION,
    });
    expect(prompt.notes.join('\n')).toContain('解析失败');
    expect(prompt.content).toContain('【附件说明】');
    expect(prompt.visibleText).toBe('[附件：坏.docx]');
  });

  it('旧版 .doc / 未知二进制 → 清晰说明并跳过，不抛错', async () => {
    const prompt = await buildAssistantAttachmentPrompt({
      message: '看看这些文件',
      attachments: [
        {
          name: '旧文档.doc',
          mimeType: 'application/msword',
          base64: Buffer.from('legacy doc bytes').toString('base64'),
        },
        {
          name: '表格.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          base64: Buffer.from('PK fake xlsx').toString('base64'),
        },
      ],
      ...VISION,
    });
    const content = prompt.content as string;
    expect(content).toContain('旧版 Word（.doc）');
    expect(content).toContain('暂不支持读取');
    expect(content).toContain('表格.xlsx');
    expect(prompt.notes).toHaveLength(2);
    expect(prompt.visibleText).toBe('看看这些文件\n\n[附件：旧文档.doc、表格.xlsx]');
  });

  it('空内容 / 非法 dataUrl / 非对象条目 → 说明跳过，不崩溃', async () => {
    const prompt = await buildAssistantAttachmentPrompt({
      message: 'm',
      attachments: [
        { name: '空.txt', mimeType: 'text/plain' },
        { name: '怪图.png', mimeType: 'image/png', dataUrl: 'data:text/plain;base64,abc' },
        null as unknown as WenyanAssistantAttachment,
      ],
      ...VISION,
    });
    expect(prompt.names).toEqual(['空.txt', '怪图.png']);
    expect(prompt.notes.join('\n')).toContain('没有可读取的内容');
    expect(prompt.notes.join('\n')).toContain('不是受支持的 data:image 格式');
  });

  it('超过 8 个附件 → 中文错误', async () => {
    const attachments = Array.from({ length: 9 }, (_, index) =>
      textAttachment(`f${index}.txt`, 'x', 'text/plain'),
    );
    await expect(
      buildAssistantAttachmentPrompt({ message: 'm', attachments, ...VISION }),
    ).rejects.toThrow('一次最多添加 8 个附件，请减少后重试。');
  });

  it('单个附件超过约 6 MB → 中文错误（含附件名）', async () => {
    const huge = 'A'.repeat(
      ASSISTANT_ATTACHMENT_LIMITS.maxPayloadChars + 1,
    );
    await expect(
      buildAssistantAttachmentPrompt({
        message: 'm',
        attachments: [
          {
            name: '超大.png',
            mimeType: 'image/png',
            dataUrl: `data:image/png;base64,${huge}`,
          },
        ],
        ...VISION,
      }),
    ).rejects.toThrow('附件《超大.png》过大（超过约 6 MB）');
    await expect(
      buildAssistantAttachmentPrompt({
        message: 'm',
        attachments: [
          {
            name: '超大.bin',
            mimeType: 'application/octet-stream',
            base64: huge,
          },
        ],
        ...VISION,
      }),
    ).rejects.toThrow('附件《超大.bin》过大（超过约 6 MB）');
  });
});

describe('buildAssistantVisibleText 与 IPC zod schema', () => {
  it('可见文本只含原消息 + 附件名；空消息只有附件名', () => {
    expect(buildAssistantVisibleText(' 你好 ', [])).toBe('你好');
    expect(
      buildAssistantVisibleText('你好', [
        textAttachment('a.md', '正文'),
        textAttachment('b.txt', '正文', 'text/plain'),
      ]),
    ).toBe('你好\n\n[附件：a.md、b.txt]');
    expect(
      buildAssistantVisibleText('', [textAttachment('a.md', '正文')]),
    ).toBe('[附件：a.md]');
    expect(buildAssistantVisibleText('   ', [])).toBe('');
  });

  it('schema 接受契约字段并限制数量/长度', () => {
    expect(
      assistantAttachmentInputSchema.safeParse({
        name: 'a.png',
        mimeType: 'image/png',
        dataUrl: PNG_1X1_DATA_URL,
        text: 'x',
        base64: 'eA==',
      }).success,
    ).toBe(true);
    expect(
      assistantAttachmentInputSchema.safeParse({
        name: '',
        mimeType: 'image/png',
      }).success,
    ).toBe(false);
    expect(
      assistantAttachmentsInputSchema.safeParse(
        Array.from({ length: 8 }, (_, index) => ({
          name: `f${index}.txt`,
          mimeType: 'text/plain',
          text: 'x',
        })),
      ).success,
    ).toBe(true);
    expect(
      assistantAttachmentsInputSchema.safeParse(
        Array.from({ length: 9 }, (_, index) => ({
          name: `f${index}.txt`,
          mimeType: 'text/plain',
          text: 'x',
        })),
      ).success,
    ).toBe(false);
  });
});
