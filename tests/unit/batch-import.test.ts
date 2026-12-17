import { afterEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'fs-extra';
import type {
  ScanImportCommitInput,
  ScanImportCommitResult,
  ScanImportOptions,
  ScanImportOrder,
  ScanImportPreview,
  ScanImportPreviewInput,
  ScanImportScope,
} from '@preload/contracts';
import type { ServiceBundle } from '@main/services/types';
import {
  commitScanImport,
  planScanImport,
  previewScanImport,
  sanitizePaperCode,
  type PlanScanSource,
} from '@main/services/batchImportService';
import { registerProjectIpc } from '@main/ipc/projects';
import * as schema from '@main/database/schema';
import { ensureWenyanSchema } from '@main/database/wenyanSchema';

const { state: dbState, ipcHandlers } = vi.hoisted(() => ({
  state: { db: null as any },
  ipcHandlers: new Map<
    string,
    (event: unknown, ...args: unknown[]) => unknown
  >(),
}));

vi.mock('@main/database/client', () => ({
  getDatabase: () => dbState.db,
}));

// 仅用于 IPC 注册测试：记录 projects:* handler；不调用真实 Electron。
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: unknown, ...args: unknown[]) => unknown,
    ) => {
      ipcHandlers.set(channel, handler);
    },
  },
}));

// ---------------------------------------------------------------------------
// 测试辅助：临时目录、测试 PDF、PNG 尺寸读取
// ---------------------------------------------------------------------------

const PDF_RENDER_SCALE = 2.5;
const PAGE_SIZES = [100, 200, 300, 400, 500, 600];

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'gradeflow-batch-import-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  dbState.db = null;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.remove(dir);
  }
});

function options(
  pagesPerPaper: number,
  order: ScanImportOrder = 'student-major',
  scope: ScanImportScope = 'per-file',
): ScanImportOptions {
  return { pagesPerPaper, order, scope };
}

/** 生成最小可渲染 PDF：每页 MediaBox 为 size×size（不同 size → 渲染出的 PNG 尺寸不同，便于验证页序）。 */
function buildTestPdf(pageSizes: number[]): Buffer {
  const objects: string[] = [];
  const addObject = (body: string): number => {
    objects.push(body);
    return objects.length;
  };
  const catalogId = addObject('');
  const pagesId = addObject('');
  const pageIds: number[] = [];
  for (const size of pageSizes) {
    const contentId = addObject('<< /Length 0 >>\nstream\n\nendstream');
    pageIds.push(
      addObject(
        `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${size} ${size}] /Contents ${contentId} 0 R /Resources << >> >>`,
      ),
    );
  }
  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds
    .map((id) => `${id} 0 R`)
    .join(' ')}] /Count ${pageIds.length} >>`;

  let output = '%PDF-1.4\n';
  const offsets: number[] = [0];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(output, 'utf8'));
    output += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(output, 'utf8');
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 1; index <= objects.length; index += 1) {
    output += `${String(offsets[index]).padStart(10, '0')} 00000 n \n`;
  }
  output += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(output, 'utf8');
}

/** 图片在提交阶段按字节原样复制（不解码），用带标记的字节验证复制与页序。 */
function imageBytes(tag: string): Buffer {
  return Buffer.from(`fake-image-bytes:${tag}`, 'utf8');
}

async function readPngSize(
  filePath: string,
): Promise<{ width: number; height: number }> {
  const buffer = await fs.readFile(filePath);
  expect(buffer.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

/** 渲染后 PNG 的宽度（按 2.5x / MediaBox 尺寸精确值）。 */
function renderedWidth(size: number): number {
  return Math.round(size * PDF_RENDER_SCALE);
}

function pdfSource(name: string, pageCount: number): PlanScanSource {
  return { name, kind: 'pdf', pageCount };
}

function imageSource(name: string, pageCount = 1): PlanScanSource {
  return { name, kind: 'image', pageCount };
}

function pageRefs(group: {
  pages: Array<{ sourceIndex: number; pageInSource: number }>;
}): Array<[number, number]> {
  return group.pages.map((page) => [page.sourceIndex, page.pageInSource]);
}

function groupRefs(preview: ScanImportPreview): Array<Array<[number, number]>> {
  return preview.groups.map((group) => pageRefs(group));
}

function commitPayload(
  filePaths: string[],
  preview: Pick<
    ScanImportPreview,
    'pagesPerPaper' | 'order' | 'scope' | 'groups'
  >,
): ScanImportCommitInput {
  return {
    filePaths,
    groups: preview.groups.map((group) => ({
      paperCode: group.paperCode,
      pages: group.pages.map((page) => ({
        sourceIndex: page.sourceIndex,
        pageInSource: page.pageInSource,
      })),
    })),
    options: {
      pagesPerPaper: preview.pagesPerPaper,
      order: preview.order,
      scope: preview.scope,
    },
  };
}

// ---------------------------------------------------------------------------
// 1) sanitizePaperCode
// ---------------------------------------------------------------------------

describe('sanitizePaperCode', () => {
  it('替换 Windows 非法字符、合并空白/连字符并去掉首尾点号', () => {
    expect(sanitizePaperCode(' 1班:期中*考试? ')).toBe('1班-期中-考试');
    expect(sanitizePaperCode('a/b\\c|d<e>f"g')).toBe('a-b-c-d-e-f-g');
    expect(sanitizePaperCode('a  -  b')).toBe('a-b');
    expect(sanitizePaperCode('...---')).toBe('');
    expect(sanitizePaperCode('')).toBe('');
  });

  it('阻止路径穿越与保留设备名', () => {
    expect(sanitizePaperCode('..\\..\\evil')).toBe('evil');
    expect(sanitizePaperCode('../evil/卷一')).toBe('evil-卷一');
    expect(sanitizePaperCode('CON')).toBe('_CON');
    expect(sanitizePaperCode('nul.txt')).toBe('_nul.txt');
    expect(sanitizePaperCode('com1')).toBe('_com1');
  });

  it('限制长度到 60 字符并保留中文', () => {
    const long = '很'.repeat(80);
    expect(sanitizePaperCode(long)).toHaveLength(60);
    expect(sanitizePaperCode('1班-001')).toBe('1班-001');
    expect(sanitizePaperCode('张三_01')).toBe('张三_01');
  });
});

// ---------------------------------------------------------------------------
// 2) 纯规划：参数校验
// ---------------------------------------------------------------------------

describe('planScanImport · 参数校验', () => {
  it('每份页数必须是 1..20 的整数，否则抛中文错误', () => {
    const valid = [pdfSource('1班.pdf', 4)];
    for (const bad of [0, 21, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        planScanImport(valid, {
          pagesPerPaper: bad,
          order: 'student-major',
          scope: 'per-file',
        }),
      ).toThrow('每份页数必须为 1–20 的整数。');
    }
    expect(() =>
      planScanImport(valid, {
        pagesPerPaper: '2' as unknown as number,
        order: 'student-major',
        scope: 'per-file',
      }),
    ).toThrow('每份页数必须为 1–20 的整数。');
  });

  it('页序与分卷范围非法时抛中文错误', () => {
    const valid = [pdfSource('1班.pdf', 4)];
    expect(() =>
      planScanImport(valid, {
        pagesPerPaper: 2,
        order: 'random' as ScanImportOrder,
        scope: 'per-file',
      }),
    ).toThrow('扫描页序无效');
    expect(() =>
      planScanImport(valid, {
        pagesPerPaper: 2,
        order: 'student-major',
        scope: 'all' as ScanImportScope,
      }),
    ).toThrow('分卷范围无效');
  });

  it('空来源与非法来源类型抛中文错误', () => {
    expect(() =>
      planScanImport([], options(2)),
    ).toThrow('请至少选择一个要导入的文件。');
    expect(() =>
      planScanImport(
        [{ name: 'x.pdf', kind: 'docx' as unknown as 'pdf', pageCount: 1 }],
        options(2),
      ),
    ).toThrow('类型无效');
  });

  it('每份 20 页为合法上界', () => {
    const preview = planScanImport(
      [pdfSource('1班.pdf', 20)],
      options(20, 'student-major', 'per-file'),
    );
    expect(preview.canCommit).toBe(true);
    expect(preview.groups).toHaveLength(1);
    expect(preview.groups[0].pages).toHaveLength(20);
  });
});

// ---------------------------------------------------------------------------
// 3) 纯规划：student-major
// ---------------------------------------------------------------------------

describe('planScanImport · student-major（学生连续）', () => {
  it('单 PDF 4 页、每份 2 页 → 2 组，组内连续 [0,1] / [2,3]', () => {
    const preview = planScanImport(
      [pdfSource('1班.pdf', 4)],
      options(2, 'student-major', 'per-file'),
    );
    expect(preview.sources).toEqual([
      { index: 0, name: '1班.pdf', kind: 'pdf', pageCount: 4 },
    ]);
    expect(preview.totalPages).toBe(4);
    expect(preview.pages.map((page) => page.label)).toEqual([
      '1班.pdf · 第 1 页',
      '1班.pdf · 第 2 页',
      '1班.pdf · 第 3 页',
      '1班.pdf · 第 4 页',
    ]);
    expect(preview.groups.map((group) => group.paperCode)).toEqual([
      '1班-001',
      '1班-002',
    ]);
    expect(groupRefs(preview)).toEqual([
      [
        [0, 0],
        [0, 1],
      ],
      [
        [0, 2],
        [0, 3],
      ],
    ]);
    expect(preview.groups.map((group) => group.index)).toEqual([0, 1]);
    expect(preview.canCommit).toBe(true);
    expect(preview.warnings).toEqual([]);
    expect(preview.pagesPerPaper).toBe(2);
    expect(preview.order).toBe('student-major');
    expect(preview.scope).toBe('per-file');
    expect(preview.summary).toBe(
      '每个文件独立分卷 · 学生连续 · 每份 2 页 · 1 个文件 / 4 页 → 2 份答卷',
    );
  });

  it('每份 1 页 → 每页一份答卷', () => {
    const preview = planScanImport(
      [pdfSource('1班.pdf', 3)],
      options(1, 'student-major', 'per-file'),
    );
    expect(preview.groups.map((group) => group.paperCode)).toEqual([
      '1班-001',
      '1班-002',
      '1班-003',
    ]);
    expect(groupRefs(preview)).toEqual([[[0, 0]], [[0, 1]], [[0, 2]]]);
    expect(preview.canCommit).toBe(true);
  });

  it('每份 3 页、6 页 → 2 组', () => {
    const preview = planScanImport(
      [pdfSource('1班.pdf', 6)],
      options(3, 'student-major', 'per-file'),
    );
    expect(groupRefs(preview)).toEqual([
      [
        [0, 0],
        [0, 1],
        [0, 2],
      ],
      [
        [0, 3],
        [0, 4],
        [0, 5],
      ],
    ]);
    expect(preview.canCommit).toBe(true);
  });

  it('不能整除：保留最后短组 + 警告 + canCommit=false', () => {
    const preview = planScanImport(
      [pdfSource('1班.pdf', 5)],
      options(3, 'student-major', 'per-file'),
    );
    expect(preview.canCommit).toBe(false);
    expect(preview.warnings).toHaveLength(1);
    expect(preview.warnings[0]).toContain(
      '《1班.pdf》总页数 5 不能被每份 3 页整除',
    );
    expect(preview.warnings[0]).toContain('最后一份仅 2 页');
    // 预览仍展示分组：完整组 + 最后的短组（2 页）。
    expect(groupRefs(preview)).toEqual([
      [
        [0, 0],
        [0, 1],
        [0, 2],
      ],
      [
        [0, 3],
        [0, 4],
      ],
    ]);
    expect(preview.groups.map((group) => group.paperCode)).toEqual([
      '1班-001',
      '1班-002',
    ]);
    expect(preview.totalPages).toBe(5);
  });

  it('per-file 多 PDF：各自独立分卷，编码按来源前缀', () => {
    const preview = planScanImport(
      [pdfSource('1班.pdf', 4), pdfSource('2班.pdf', 4)],
      options(2, 'student-major', 'per-file'),
    );
    expect(preview.groups.map((group) => group.paperCode)).toEqual([
      '1班-001',
      '1班-002',
      '2班-001',
      '2班-002',
    ]);
    expect(groupRefs(preview)).toEqual([
      [
        [0, 0],
        [0, 1],
      ],
      [
        [0, 2],
        [0, 3],
      ],
      [
        [1, 0],
        [1, 1],
      ],
      [
        [1, 2],
        [1, 3],
      ],
    ]);
    expect(preview.canCommit).toBe(true);
    expect(preview.summary).toBe(
      '每个文件独立分卷 · 学生连续 · 每份 2 页 · 2 个文件 / 8 页 → 4 份答卷',
    );
  });

  it('per-file 多 PDF 不整除：每个文件各自警告，短组仍展示', () => {
    const preview = planScanImport(
      [pdfSource('part1.pdf', 3), pdfSource('part2.pdf', 3)],
      options(2, 'student-major', 'per-file'),
    );
    expect(preview.canCommit).toBe(false);
    expect(preview.warnings).toHaveLength(2);
    expect(preview.warnings[0]).toContain(
      '《part1.pdf》总页数 3 不能被每份 2 页整除',
    );
    expect(preview.warnings[1]).toContain(
      '《part2.pdf》总页数 3 不能被每份 2 页整除',
    );
    expect(groupRefs(preview)).toEqual([
      [
        [0, 0],
        [0, 1],
      ],
      [[0, 2]],
      [
        [1, 0],
        [1, 1],
      ],
      [[1, 2]],
    ]);
    expect(preview.groups.map((group) => group.paperCode)).toEqual([
      'part1-001',
      'part1-002',
      'part2-001',
      'part2-002',
    ]);
  });

  it('combined：按文件名排序拼接后再分卷（part1 3 页 + part2 3 页，每份 2 页）', () => {
    const preview = planScanImport(
      [pdfSource('part1.pdf', 3), pdfSource('part2.pdf', 3)],
      options(2, 'student-major', 'combined'),
    );
    expect(preview.scope).toBe('combined');
    expect(preview.canCommit).toBe(true);
    expect(preview.pages.map((page) => page.label)).toEqual([
      'part1.pdf · 第 1 页',
      'part1.pdf · 第 2 页',
      'part1.pdf · 第 3 页',
      'part2.pdf · 第 1 页',
      'part2.pdf · 第 2 页',
      'part2.pdf · 第 3 页',
    ]);
    // 与 lead 的 E2E 约定一致：[[0,0],[0,1]]、[[0,2],[1,0]]、[[1,1],[1,2]]。
    expect(groupRefs(preview)).toEqual([
      [
        [0, 0],
        [0, 1],
      ],
      [
        [0, 2],
        [1, 0],
      ],
      [
        [1, 1],
        [1, 2],
      ],
    ]);
    expect(preview.groups.map((group) => group.paperCode)).toEqual([
      '批次-001',
      '批次-002',
      '批次-003',
    ]);
    expect(preview.summary).toBe(
      '合并所有文件后分卷 · 学生连续 · 每份 2 页 · 2 个文件 / 6 页 → 3 份答卷',
    );
  });

  it('combined：输入顺序与文件名顺序不同时，页流按文件名排序、refs 仍用输入下标', () => {
    // 输入顺序 [part2, part1]：part1 的 sourceIndex=1，part2 的 sourceIndex=0。
    const preview = planScanImport(
      [pdfSource('part2.pdf', 3), pdfSource('part1.pdf', 3)],
      options(2, 'student-major', 'combined'),
    );
    expect(preview.sources.map((source) => [source.index, source.name])).toEqual([
      [0, 'part2.pdf'],
      [1, 'part1.pdf'],
    ]);
    expect(preview.pages.map((page) => page.label.slice(0, 6))).toEqual([
      'part1.',
      'part1.',
      'part1.',
      'part2.',
      'part2.',
      'part2.',
    ]);
    expect(groupRefs(preview)).toEqual([
      [
        [1, 0],
        [1, 1],
      ],
      [
        [1, 2],
        [0, 0],
      ],
      [
        [0, 1],
        [0, 2],
      ],
    ]);
    expect(preview.groups.map((group) => group.paperCode)).toEqual([
      '批次-001',
      '批次-002',
      '批次-003',
    ]);
  });

  it('combined：按文件名数字自然排序（1班 → 2班 → 10班）', () => {
    const preview = planScanImport(
      [pdfSource('2班.pdf', 1), pdfSource('10班.pdf', 1), pdfSource('1班.pdf', 1)],
      options(1, 'student-major', 'combined'),
    );
    // 输入下标：2班=0、10班=1、1班=2；页流顺序：1班(2) → 2班(0) → 10班(1)。
    expect(preview.pages.map((page) => page.label)).toEqual([
      '1班.pdf · 第 1 页',
      '2班.pdf · 第 1 页',
      '10班.pdf · 第 1 页',
    ]);
    expect(groupRefs(preview)).toEqual([[[2, 0]], [[0, 0]], [[1, 0]]]);
  });

  it('combined 不能整除：整体警告（student-major 仍展示短组）', () => {
    const preview = planScanImport(
      [pdfSource('part1.pdf', 3), pdfSource('part2.pdf', 3)],
      options(4, 'student-major', 'combined'),
    );
    expect(preview.canCommit).toBe(false);
    expect(preview.warnings).toHaveLength(1);
    expect(preview.warnings[0]).toContain(
      '合并后的页流总页数 6 不能被每份 4 页整除',
    );
    expect(groupRefs(preview)).toEqual([
      [
        [0, 0],
        [0, 1],
        [0, 2],
        [1, 0],
      ],
      [
        [1, 1],
        [1, 2],
      ],
    ]);
  });
});

// ---------------------------------------------------------------------------
// 4) 纯规划：page-major
// ---------------------------------------------------------------------------

describe('planScanImport · page-major（按页先扫）', () => {
  it('单 PDF 4 页、每份 2 页 → 2 组，学生 i = [i, M+i]：refs [0,2] / [1,3]', () => {
    const preview = planScanImport(
      [pdfSource('1班.pdf', 4)],
      options(2, 'page-major', 'per-file'),
    );
    expect(preview.pages.map((page) => page.label)).toEqual([
      '1班.pdf · 第 1 页',
      '1班.pdf · 第 2 页',
      '1班.pdf · 第 3 页',
      '1班.pdf · 第 4 页',
    ]);
    expect(groupRefs(preview)).toEqual([
      [
        [0, 0],
        [0, 2],
      ],
      [
        [0, 1],
        [0, 3],
      ],
    ]);
    expect(preview.groups.map((group) => group.paperCode)).toEqual([
      '1班-001',
      '1班-002',
    ]);
    expect(preview.canCommit).toBe(true);
    expect(preview.warnings).toEqual([]);
    expect(preview.summary).toContain('按页先扫');
  });

  it('6 页、每份 3 页 → M=2，学生 i = [i, 2+i, 4+i]：refs [0,2,4] / [1,3,5]', () => {
    const preview = planScanImport(
      [pdfSource('1班.pdf', 6)],
      options(3, 'page-major', 'per-file'),
    );
    expect(groupRefs(preview)).toEqual([
      [
        [0, 0],
        [0, 2],
        [0, 4],
      ],
      [
        [0, 1],
        [0, 3],
        [0, 5],
      ],
    ]);
    expect(preview.canCommit).toBe(true);
  });

  it('每份 1 页时与 student-major 等价：每页一份', () => {
    const preview = planScanImport(
      [pdfSource('1班.pdf', 3)],
      options(1, 'page-major', 'per-file'),
    );
    expect(groupRefs(preview)).toEqual([[[0, 0]], [[0, 1]], [[0, 2]]]);
    expect(preview.canCommit).toBe(true);
  });

  it('per-file 多 PDF：每个文件独立按页先扫', () => {
    const preview = planScanImport(
      [pdfSource('1班.pdf', 4), pdfSource('2班.pdf', 4)],
      options(2, 'page-major', 'per-file'),
    );
    expect(groupRefs(preview)).toEqual([
      [
        [0, 0],
        [0, 2],
      ],
      [
        [0, 1],
        [0, 3],
      ],
      [
        [1, 0],
        [1, 2],
      ],
      [
        [1, 1],
        [1, 3],
      ],
    ]);
    expect(preview.groups.map((group) => group.paperCode)).toEqual([
      '1班-001',
      '1班-002',
      '2班-001',
      '2班-002',
    ]);
  });

  it('combined：part1 3 页 + part2 3 页、每份 2 页 → M=3，refs [0,3]/[1,4]/[2,5] 对应学生', () => {
    const preview = planScanImport(
      [pdfSource('part1.pdf', 3), pdfSource('part2.pdf', 3)],
      options(2, 'page-major', 'combined'),
    );
    // 页流：part1 p1..p3, part2 p1..p3；学生1=第1、4页(part1p1,part2p1)…
    expect(groupRefs(preview)).toEqual([
      [
        [0, 0],
        [1, 0],
      ],
      [
        [0, 1],
        [1, 1],
      ],
      [
        [0, 2],
        [1, 2],
      ],
    ]);
    expect(preview.groups.map((group) => group.paperCode)).toEqual([
      '批次-001',
      '批次-002',
      '批次-003',
    ]);
    expect(preview.canCommit).toBe(true);
  });

  it('P 不能被 N 整除：警告 + 无分组 + canCommit=false', () => {
    const preview = planScanImport(
      [pdfSource('1班.pdf', 5)],
      options(3, 'page-major', 'per-file'),
    );
    expect(preview.canCommit).toBe(false);
    expect(preview.groups).toEqual([]);
    expect(preview.totalPages).toBe(5);
    expect(preview.warnings).toHaveLength(1);
    expect(preview.warnings[0]).toContain(
      '《1班.pdf》总页数 5 不能被每份 3 页整除',
    );
    expect(preview.warnings[0]).toContain('按页先扫');
    expect(preview.summary).toContain('0 份答卷');
  });

  it('P < N：警告 + 无分组 + canCommit=false', () => {
    const preview = planScanImport(
      [pdfSource('1班.pdf', 2)],
      options(3, 'page-major', 'per-file'),
    );
    expect(preview.canCommit).toBe(false);
    expect(preview.groups).toEqual([]);
    expect(preview.warnings).toHaveLength(1);
    expect(preview.warnings[0]).toContain('《1班.pdf》总页数 2 少于每份 3 页');
    expect(preview.warnings[0]).toContain('无法按页先扫分卷');
  });

  it('combined 不能整除：合并页流整体警告，无分组', () => {
    const preview = planScanImport(
      [pdfSource('part1.pdf', 3), pdfSource('part2.pdf', 3)],
      options(4, 'page-major', 'combined'),
    );
    expect(preview.canCommit).toBe(false);
    expect(preview.groups).toEqual([]);
    expect(preview.warnings).toHaveLength(1);
    expect(preview.warnings[0]).toContain(
      '合并后的页流总页数 6 不能被每份 4 页整除',
    );
  });

  it('combined 输入乱序：按文件名确定学生顺序', () => {
    // 输入 [part2(index0), part1(index1)]；页流 = part1(1) p0..p2、part2(0) p0..p2。
    const preview = planScanImport(
      [pdfSource('part2.pdf', 3), pdfSource('part1.pdf', 3)],
      options(2, 'page-major', 'combined'),
    );
    expect(groupRefs(preview)).toEqual([
      [
        [1, 0],
        [0, 0],
      ],
      [
        [1, 1],
        [0, 1],
      ],
      [
        [1, 2],
        [0, 2],
      ],
    ]);
  });
});

// ---------------------------------------------------------------------------
// 5) 纯规划：图片 / 混合来源 / 异常来源
// ---------------------------------------------------------------------------

describe('planScanImport · 图片与混合来源', () => {
  it('per-file、每份 1 页：每张图片一份答卷，编码用图片名', () => {
    const preview = planScanImport(
      [imageSource('张三.png'), imageSource('李四.jpg'), imageSource('王五.webp')],
      options(1, 'student-major', 'per-file'),
    );
    expect(preview.canCommit).toBe(true);
    expect(preview.groups.map((group) => group.paperCode)).toEqual([
      '张三-001',
      '李四-001',
      '王五-001',
    ]);
    expect(preview.groups.map((group) => group.pages[0].label)).toEqual([
      '张三.png · 第 1 页',
      '李四.jpg · 第 1 页',
      '王五.webp · 第 1 页',
    ]);
    expect(preview.totalPages).toBe(3);
  });

  it('per-file、每份 >1 页：每张图片是 1 页独立批次 → 警告（需 combined 才能按页分组）', () => {
    const preview = planScanImport(
      [imageSource('张三.png'), imageSource('李四.png')],
      options(2, 'student-major', 'per-file'),
    );
    expect(preview.canCommit).toBe(false);
    expect(preview.warnings).toHaveLength(2);
    expect(preview.warnings[0]).toContain(
      '《张三.png》总页数 1 不能被每份 2 页整除',
    );
    // student-major 仍展示短组（每张图片一组）。
    expect(groupRefs(preview)).toEqual([[[0, 0]], [[1, 0]]]);
  });

  it('combined、6 张图片、每份 2 页：student-major 按相邻两张分组', () => {
    const sources = Array.from({ length: 6 }, (_, index) =>
      imageSource(`p${index + 1}.png`),
    );
    const preview = planScanImport(
      sources,
      options(2, 'student-major', 'combined'),
    );
    expect(preview.canCommit).toBe(true);
    expect(groupRefs(preview)).toEqual([
      [
        [0, 0],
        [1, 0],
      ],
      [
        [2, 0],
        [3, 0],
      ],
      [
        [4, 0],
        [5, 0],
      ],
    ]);
    expect(preview.groups.map((group) => group.paperCode)).toEqual([
      '批次-001',
      '批次-002',
      '批次-003',
    ]);
  });

  it('combined、6 张图片、每份 2 页：page-major 学生 i = [i, 3+i]', () => {
    const sources = Array.from({ length: 6 }, (_, index) =>
      imageSource(`p${index + 1}.png`),
    );
    const preview = planScanImport(
      sources,
      options(2, 'page-major', 'combined'),
    );
    expect(groupRefs(preview)).toEqual([
      [
        [0, 0],
        [3, 0],
      ],
      [
        [1, 0],
        [4, 0],
      ],
      [
        [2, 0],
        [5, 0],
      ],
    ]);
  });

  it('图片固定按 1 页处理（传入 pageCount 也会归一为 1）', () => {
    const preview = planScanImport(
      [imageSource('a.png', 7)],
      options(1, 'student-major', 'per-file'),
    );
    expect(preview.sources[0].pageCount).toBe(1);
    expect(preview.totalPages).toBe(1);
    expect(preview.pages.map((page) => page.label)).toEqual([
      'a.png · 第 1 页',
    ]);
  });

  it('图片 + PDF 混合：combined 下都作为页流的一页', () => {
    const preview = planScanImport(
      [pdfSource('part1.pdf', 2), imageSource('z1.png'), imageSource('z2.png')],
      options(2, 'student-major', 'combined'),
    );
    // 页流：part1 p1, part1 p2, z1, z2 → 学生1 = part1 p1+p2；学生2 = z1+z2。
    expect(groupRefs(preview)).toEqual([
      [
        [0, 0],
        [0, 1],
      ],
      [
        [1, 0],
        [2, 0],
      ],
    ]);
    expect(preview.groups.map((group) => group.paperCode)).toEqual([
      '批次-001',
      '批次-002',
    ]);
    expect(preview.canCommit).toBe(true);
  });

  it('PDF 0 页 / 读取失败 / 页数非法：警告 + 跳过 + 不参与分组 + canCommit=false', () => {
    const emptyPreview = planScanImport(
      [pdfSource('空.pdf', 0)],
      options(1, 'student-major', 'per-file'),
    );
    expect(emptyPreview.canCommit).toBe(false);
    expect(emptyPreview.sources[0].pageCount).toBe(0);
    expect(emptyPreview.warnings).toEqual([
      '《空.pdf》没有可导入的页面，已跳过。',
    ]);
    expect(emptyPreview.groups).toEqual([]);

    const failedPreview = planScanImport(
      [
        {
          name: '坏.pdf',
          kind: 'pdf',
          pageCount: 0,
          readError: 'Invalid PDF structure.',
        },
      ],
      options(2, 'student-major', 'per-file'),
    );
    expect(failedPreview.canCommit).toBe(false);
    expect(failedPreview.warnings).toEqual([
      '《坏.pdf》读取失败，已跳过：Invalid PDF structure.',
    ]);

    const invalidPreview = planScanImport(
      [pdfSource('怪.pdf', 2.5), pdfSource('负.pdf', -1)],
      options(2, 'student-major', 'per-file'),
    );
    expect(invalidPreview.canCommit).toBe(false);
    expect(invalidPreview.warnings).toEqual([
      '《怪.pdf》页数无效，已跳过。',
      '《负.pdf》页数无效，已跳过。',
    ]);
    expect(invalidPreview.groups).toEqual([]);
  });

  it('combined 中混入坏来源：跳过坏来源但整体 canCommit=false', () => {
    const preview = planScanImport(
      [
        pdfSource('part1.pdf', 2),
        {
          name: '坏.pdf',
          kind: 'pdf',
          pageCount: 0,
          readError: 'Invalid PDF structure.',
        },
        pdfSource('part2.pdf', 2),
      ],
      options(2, 'student-major', 'combined'),
    );
    expect(preview.canCommit).toBe(false);
    expect(preview.warnings).toEqual([
      '《坏.pdf》读取失败，已跳过：Invalid PDF structure.',
    ]);
    // 页流只包含 part1(0) 与 part2(2)：2 + 2 页 → 2 组。
    expect(groupRefs(preview)).toEqual([
      [
        [0, 0],
        [0, 1],
      ],
      [
        [2, 0],
        [2, 1],
      ],
    ]);
  });
});

// ---------------------------------------------------------------------------
// 6) 纯规划：paperCode 唯一性 / sanitize / 已有编码
// ---------------------------------------------------------------------------

describe('planScanImport · paperCode 规则', () => {
  it('per-file 同一来源内序号递增；两个同名来源继续顺延', () => {
    const preview = planScanImport(
      [pdfSource('1班.pdf', 4), pdfSource('1班.pdf', 4)],
      options(2, 'student-major', 'per-file'),
    );
    expect(preview.groups.map((group) => group.paperCode)).toEqual([
      '1班-001',
      '1班-002',
      '1班-003',
      '1班-004',
    ]);
  });

  it('避开项目已有编码（per-file 按来源继续递增、combined 跳号）', () => {
    const perFile = planScanImport(
      [pdfSource('1班.pdf', 4), pdfSource('2班.pdf', 4)],
      options(2, 'student-major', 'per-file'),
      { existingPaperCodes: ['1班-001', '2班-001'] },
    );
    expect(perFile.groups.map((group) => group.paperCode)).toEqual([
      '1班-002',
      '1班-003',
      '2班-002',
      '2班-003',
    ]);

    const combined = planScanImport(
      [pdfSource('part1.pdf', 4)],
      options(2, 'student-major', 'combined'),
      { existingPaperCodes: ['批次-001', '批次-003'] },
    );
    expect(combined.groups.map((group) => group.paperCode)).toEqual([
      '批次-002',
      '批次-004',
    ]);
  });

  it('重复探测时跳过已有编码（先占 001、003 → 新批次从 002 开始）', () => {
    const preview = planScanImport(
      [pdfSource('1班.pdf', 6)],
      options(2, 'student-major', 'per-file'),
      { existingPaperCodes: ['1班-001', '1班-003'] },
    );
    expect(preview.groups.map((group) => group.paperCode)).toEqual([
      '1班-002',
      '1班-004',
      '1班-005',
    ]);
  });

  it('已有编码大小写不敏感（Windows 目录大小写不敏感）', () => {
    const preview = planScanImport(
      [pdfSource('Batch.pdf', 4)],
      options(2, 'student-major', 'per-file'),
      { existingPaperCodes: ['batch-001'] },
    );
    expect(preview.groups.map((group) => group.paperCode)).toEqual([
      'Batch-002',
      'Batch-003',
    ]);
  });

  it('来源名 sanitize：非法字符替换、超长截断、保留中文', () => {
    const preview = planScanImport(
      [
        pdfSource('1班:期中*考试?.pdf', 1),
        pdfSource('CON.pdf', 1),
        pdfSource(`${'很'.repeat(60)}.pdf`, 1),
        pdfSource('---.pdf', 1),
      ],
      options(1, 'student-major', 'per-file'),
    );
    const codes = preview.groups.map((group) => group.paperCode);
    expect(codes).toEqual([
      '1班-期中-考试-001',
      '_CON-001',
      `${'很'.repeat(40)}-001`,
      // 纯非法字符的文件名回退到「批次」。
      '批次-001',
    ]);
    expect(codes[2].length).toBeLessThanOrEqual(60);
  });
});

// ---------------------------------------------------------------------------
// 7) previewScanImport：真实文件读取（页数/错误/不落盘）
// ---------------------------------------------------------------------------

describe('previewScanImport · 文件读取', () => {
  it('读取真实 PDF 页数与图片页数，标签/分组正确且不落盘', async () => {
    const dir = await makeTempDir();
    const pdfPath = path.join(dir, '1班.pdf');
    const imagePath = path.join(dir, '张三.png');
    await fs.writeFile(pdfPath, buildTestPdf([100, 200, 300, 400]));
    await fs.writeFile(imagePath, imageBytes('zhangsan'));

    const preview = await previewScanImport(
      {
        filePaths: [pdfPath, imagePath],
        options: options(1, 'student-major', 'per-file'),
      },
      { existingPaperCodes: [] },
    );

    expect(preview.sources).toEqual([
      { index: 0, name: '1班.pdf', kind: 'pdf', pageCount: 4 },
      { index: 1, name: '张三.png', kind: 'image', pageCount: 1 },
    ]);
    expect(preview.pages).toHaveLength(5);
    expect(preview.pages[0].label).toBe('1班.pdf · 第 1 页');
    expect(preview.pages[4].label).toBe('张三.png · 第 1 页');
    expect(preview.canCommit).toBe(true);
    // 每份 1 页：PDF 4 页 + 图片 1 张 → 5 份答卷（图片自成一份）。
    expect(preview.groups.map((group) => group.paperCode)).toEqual([
      '1班-001',
      '1班-002',
      '1班-003',
      '1班-004',
      '张三-001',
    ]);
    // 预览不产生 originals 或暂存目录。
    expect(await fs.pathExists(path.join(dir, 'originals'))).toBe(false);
    expect(await fs.pathExists(path.join(dir, '.batch-import-tmp'))).toBe(false);
  });

  it('文件路径校验：空、缺失、不支持类型、文件夹', async () => {
    const dir = await makeTempDir();
    const txtPath = path.join(dir, '说明.txt');
    const missingPath = path.join(dir, '不存在.pdf');
    await fs.writeFile(txtPath, 'hello');

    await expect(
      previewScanImport({ filePaths: [], options: options(2) }),
    ).rejects.toThrow('请至少选择一个要导入的文件。');
    await expect(
      previewScanImport({
        filePaths: ['   '],
        options: options(2),
      }),
    ).rejects.toThrow('文件路径无效');
    await expect(
      previewScanImport({ filePaths: [txtPath], options: options(2) }),
    ).rejects.toThrow('不支持的文件类型：「说明.txt」');
    await expect(
      previewScanImport({ filePaths: [missingPath], options: options(2) }),
    ).rejects.toThrow('文件不存在或无法读取');
    await expect(
      previewScanImport({ filePaths: [dir], options: options(2) }),
    ).rejects.toThrow('不支持的文件类型');
  });

  it('文件夹路径（以图片扩展名命名的目录）给出中文错误', async () => {
    const dir = await makeTempDir();
    const fakeDir = path.join(dir, '伪装.png');
    await fs.ensureDir(fakeDir);
    await expect(
      previewScanImport({ filePaths: [fakeDir], options: options(1) }),
    ).rejects.toThrow('请选择文件，而不是文件夹');
  });

  it('损坏 PDF：预览不抛错，返回警告 + 0 页 + canCommit=false', async () => {
    const dir = await makeTempDir();
    const badPath = path.join(dir, '坏.pdf');
    await fs.writeFile(badPath, 'not a pdf at all');
    const preview = await previewScanImport({
      filePaths: [badPath],
      options: options(2),
    });
    expect(preview.sources).toEqual([
      { index: 0, name: '坏.pdf', kind: 'pdf', pageCount: 0 },
    ]);
    expect(preview.canCommit).toBe(false);
    expect(preview.groups).toEqual([]);
    expect(preview.warnings).toHaveLength(1);
    expect(preview.warnings[0]).toContain('《坏.pdf》读取失败，已跳过：');
    expect(preview.totalPages).toBe(0);
  });

  it('预览会避开已有 paperCode（传入 existingPaperCodes）', async () => {
    const dir = await makeTempDir();
    const pdfPath = path.join(dir, '1班.pdf');
    await fs.writeFile(pdfPath, buildTestPdf([100, 200]));
    const preview = await previewScanImport(
      { filePaths: [pdfPath], options: options(2, 'student-major', 'per-file') },
      { existingPaperCodes: ['1班-001'] },
    );
    expect(preview.groups.map((group) => group.paperCode)).toEqual(['1班-002']);
  });
});

// ---------------------------------------------------------------------------
// 8) commitScanImport：PDF 渲染写入 + 页序
// ---------------------------------------------------------------------------

describe('commitScanImport · PDF 分卷写入', () => {
  it('per-file + student-major：写出的页序严格按组内页序（_01、_02…）', async () => {
    const dir = await makeTempDir();
    const originalsDir = path.join(dir, 'project', 'originals');
    const pdfPath = path.join(dir, 'sources', '1班.pdf');
    await fs.ensureDir(path.dirname(pdfPath));
    await fs.writeFile(pdfPath, buildTestPdf(PAGE_SIZES.slice(0, 4)));

    const preview = await previewScanImport({
      filePaths: [pdfPath],
      options: options(2, 'student-major', 'per-file'),
    });
    const result = await commitScanImport(
      { projectId: 'proj-1', originalsDir, existingPaperCodes: [] },
      commitPayload([pdfPath], preview),
    );

    expect(result).toMatchObject({
      projectId: 'proj-1',
      addedPaperCount: 2,
      addedPageCount: 4,
      paperCodes: ['1班-001', '1班-002'],
      warnings: [],
    });
    expect(
      (await fs.readdir(path.join(originalsDir, '1班-001'))).sort(),
    ).toEqual(['1班-001_01.png', '1班-001_02.png']);
    expect(
      (await fs.readdir(path.join(originalsDir, '1班-002'))).sort(),
    ).toEqual(['1班-002_01.png', '1班-002_02.png']);

    // 学生连续：第一份 = 第 1、2 页（宽度 250、500）；第二份 = 第 3、4 页（750、1000）。
    expect(
      await readPngSize(path.join(originalsDir, '1班-001', '1班-001_01.png')),
    ).toEqual({ width: renderedWidth(100), height: renderedWidth(100) });
    expect(
      await readPngSize(path.join(originalsDir, '1班-001', '1班-001_02.png')),
    ).toEqual({ width: renderedWidth(200), height: renderedWidth(200) });
    expect(
      await readPngSize(path.join(originalsDir, '1班-002', '1班-002_01.png')),
    ).toEqual({ width: renderedWidth(300), height: renderedWidth(300) });
    expect(
      await readPngSize(path.join(originalsDir, '1班-002', '1班-002_02.png')),
    ).toEqual({ width: renderedWidth(400), height: renderedWidth(400) });

    // 暂存目录清理干净，不在 originals 内留下临时目录。
    expect(await fs.pathExists(path.join(dir, 'project', '.batch-import-tmp'))).toBe(
      false,
    );
    expect(await fs.readdir(originalsDir)).toEqual(['1班-001', '1班-002']);
  });

  it('per-file + page-major：每份答卷页序 = [i, M+i]（第 1、3 页 → 第 2、4 页）', async () => {
    const dir = await makeTempDir();
    const originalsDir = path.join(dir, 'project', 'originals');
    const pdfPath = path.join(dir, 'sources', '1班.pdf');
    await fs.ensureDir(path.dirname(pdfPath));
    await fs.writeFile(pdfPath, buildTestPdf(PAGE_SIZES.slice(0, 4)));

    const preview = await previewScanImport({
      filePaths: [pdfPath],
      options: options(2, 'page-major', 'per-file'),
    });
    expect(groupRefs(preview)).toEqual([
      [
        [0, 0],
        [0, 2],
      ],
      [
        [0, 1],
        [0, 3],
      ],
    ]);
    const result = await commitScanImport(
      { projectId: 'proj-1', originalsDir, existingPaperCodes: [] },
      commitPayload([pdfPath], preview),
    );
    expect(result.paperCodes).toEqual(['1班-001', '1班-002']);

    // 1班-001 = 第 1、3 页（250、750）；1班-002 = 第 2、4 页（500、1000）。
    expect(
      await readPngSize(path.join(originalsDir, '1班-001', '1班-001_01.png')),
    ).toEqual({ width: renderedWidth(100), height: renderedWidth(100) });
    expect(
      await readPngSize(path.join(originalsDir, '1班-001', '1班-001_02.png')),
    ).toEqual({ width: renderedWidth(300), height: renderedWidth(300) });
    expect(
      await readPngSize(path.join(originalsDir, '1班-002', '1班-002_01.png')),
    ).toEqual({ width: renderedWidth(200), height: renderedWidth(200) });
    expect(
      await readPngSize(path.join(originalsDir, '1班-002', '1班-002_02.png')),
    ).toEqual({ width: renderedWidth(400), height: renderedWidth(400) });
  });

  it('combined + student-major：part1(3) + part2(3)、每份 2 页 → 跨文件组正确拼接', async () => {
    const dir = await makeTempDir();
    const originalsDir = path.join(dir, 'project', 'originals');
    const part1 = path.join(dir, 'sources', 'part1.pdf');
    const part2 = path.join(dir, 'sources', 'part2.pdf');
    await fs.ensureDir(path.dirname(part1));
    await fs.writeFile(part1, buildTestPdf([100, 200, 300]));
    await fs.writeFile(part2, buildTestPdf([400, 500, 600]));

    const preview = await previewScanImport({
      filePaths: [part1, part2],
      options: options(2, 'student-major', 'combined'),
    });
    expect(preview.canCommit).toBe(true);
    const result = await commitScanImport(
      { projectId: 'proj-1', originalsDir, existingPaperCodes: [] },
      commitPayload([part1, part2], preview),
    );
    expect(result.paperCodes).toEqual(['批次-001', '批次-002', '批次-003']);
    expect(result.addedPageCount).toBe(6);

    // 批次-001 = part1 第 1、2 页（250、500）；批次-002 = part1 第 3 页 + part2 第 1 页（750、1000）；
    // 批次-003 = part2 第 2、3 页（1250、1500）。
    const widths = async (paperCode: string): Promise<number[]> => {
      const files = (await fs.readdir(path.join(originalsDir, paperCode))).sort();
      const result: number[] = [];
      for (const file of files) {
        result.push(
          (await readPngSize(path.join(originalsDir, paperCode, file))).width,
        );
      }
      return result;
    };
    expect(await widths('批次-001')).toEqual([
      renderedWidth(100),
      renderedWidth(200),
    ]);
    expect(await widths('批次-002')).toEqual([
      renderedWidth(300),
      renderedWidth(400),
    ]);
    expect(await widths('批次-003')).toEqual([
      renderedWidth(500),
      renderedWidth(600),
    ]);
    expect(
      (await fs.readdir(path.join(originalsDir, '批次-002'))).sort(),
    ).toEqual(['批次-002_01.png', '批次-002_02.png']);
  });

  it('combined + page-major：学生 i = [i, M+i]，跨文件取页且页序为第 1..N 页', async () => {
    const dir = await makeTempDir();
    const originalsDir = path.join(dir, 'project', 'originals');
    const part1 = path.join(dir, 'sources', 'part1.pdf');
    const part2 = path.join(dir, 'sources', 'part2.pdf');
    await fs.ensureDir(path.dirname(part1));
    await fs.writeFile(part1, buildTestPdf([100, 200, 300]));
    await fs.writeFile(part2, buildTestPdf([400, 500, 600]));

    const preview = await previewScanImport({
      filePaths: [part1, part2],
      options: options(2, 'page-major', 'combined'),
    });
    expect(groupRefs(preview)).toEqual([
      [
        [0, 0],
        [1, 0],
      ],
      [
        [0, 1],
        [1, 1],
      ],
      [
        [0, 2],
        [1, 2],
      ],
    ]);
    const result = await commitScanImport(
      { projectId: 'proj-1', originalsDir, existingPaperCodes: [] },
      commitPayload([part1, part2], preview),
    );
    expect(result.paperCodes).toEqual(['批次-001', '批次-002', '批次-003']);

    // 批次-001 = part1 第 1 页 + part2 第 1 页（250、1000）
    // 批次-002 = part1 第 2 页 + part2 第 2 页（500、1250）
    // 批次-003 = part1 第 3 页 + part2 第 3 页（750、1500）
    expect(
      (
        await readPngSize(path.join(originalsDir, '批次-001', '批次-001_01.png'))
      ).width,
    ).toBe(renderedWidth(100));
    expect(
      (
        await readPngSize(path.join(originalsDir, '批次-001', '批次-001_02.png'))
      ).width,
    ).toBe(renderedWidth(400));
    expect(
      (
        await readPngSize(path.join(originalsDir, '批次-002', '批次-002_01.png'))
      ).width,
    ).toBe(renderedWidth(200));
    expect(
      (
        await readPngSize(path.join(originalsDir, '批次-002', '批次-002_02.png'))
      ).width,
    ).toBe(renderedWidth(500));
    expect(
      (
        await readPngSize(path.join(originalsDir, '批次-003', '批次-003_01.png'))
      ).width,
    ).toBe(renderedWidth(300));
    expect(
      (
        await readPngSize(path.join(originalsDir, '批次-003', '批次-003_02.png'))
      ).width,
    ).toBe(renderedWidth(600));
  });

  it('再次导入时避开已有编码，不覆盖/不混入旧答卷', async () => {
    const dir = await makeTempDir();
    const originalsDir = path.join(dir, 'project', 'originals');
    const pdfPath = path.join(dir, 'sources', '1班.pdf');
    await fs.ensureDir(path.dirname(pdfPath));
    await fs.writeFile(pdfPath, buildTestPdf([100, 200, 300, 400]));

    const firstPreview = await previewScanImport({
      filePaths: [pdfPath],
      options: options(2, 'student-major', 'per-file'),
    });
    const first = await commitScanImport(
      { projectId: 'proj-1', originalsDir, existingPaperCodes: [] },
      commitPayload([pdfPath], firstPreview),
    );
    expect(first.paperCodes).toEqual(['1班-001', '1班-002']);

    const secondPreview = await previewScanImport(
      {
        filePaths: [pdfPath],
        options: options(2, 'student-major', 'per-file'),
      },
      { existingPaperCodes: first.paperCodes },
    );
    expect(secondPreview.groups.map((group) => group.paperCode)).toEqual([
      '1班-003',
      '1班-004',
    ]);
    const second = await commitScanImport(
      {
        projectId: 'proj-1',
        originalsDir,
        existingPaperCodes: first.paperCodes,
      },
      commitPayload([pdfPath], secondPreview),
    );
    expect(second.paperCodes).toEqual(['1班-003', '1班-004']);
    expect((await fs.readdir(originalsDir)).sort()).toEqual([
      '1班-001',
      '1班-002',
      '1班-003',
      '1班-004',
    ]);
    // 旧答卷内容不变。
    expect(
      (await fs.readdir(path.join(originalsDir, '1班-001'))).sort(),
    ).toEqual(['1班-001_01.png', '1班-001_02.png']);
  });
});

// ---------------------------------------------------------------------------
// 9) commitScanImport：图片 / 混合来源
// ---------------------------------------------------------------------------

describe('commitScanImport · 图片与混合来源', () => {
  it('per-file、每份 1 页：每张图片一份答卷，按原扩展名复制且字节不变', async () => {
    const dir = await makeTempDir();
    const originalsDir = path.join(dir, 'project', 'originals');
    const sourcesDir = path.join(dir, 'sources');
    await fs.ensureDir(sourcesDir);
    const files = [
      ['张三.png', imageBytes('zhangsan')],
      ['李四.jpg', imageBytes('lisi')],
      ['王五.webp', imageBytes('wangwu')],
    ] as const;
    const filePaths: string[] = [];
    for (const [name, bytes] of files) {
      const target = path.join(sourcesDir, name);
      await fs.writeFile(target, bytes);
      filePaths.push(target);
    }

    const preview = await previewScanImport({
      filePaths,
      options: options(1, 'student-major', 'per-file'),
    });
    expect(preview.groups.map((group) => group.paperCode)).toEqual([
      '张三-001',
      '李四-001',
      '王五-001',
    ]);
    const result = await commitScanImport(
      { projectId: 'proj-1', originalsDir, existingPaperCodes: [] },
      commitPayload(filePaths, preview),
    );
    expect(result).toMatchObject({
      addedPaperCount: 3,
      addedPageCount: 3,
      paperCodes: ['张三-001', '李四-001', '王五-001'],
      warnings: [],
    });
    expect(await fs.readFile(path.join(originalsDir, '张三-001', '张三-001_01.png'))).toEqual(
      files[0][1],
    );
    expect(await fs.readFile(path.join(originalsDir, '李四-001', '李四-001_01.jpg'))).toEqual(
      files[1][1],
    );
    expect(await fs.readFile(path.join(originalsDir, '王五-001', '王五-001_01.webp'))).toEqual(
      files[2][1],
    );
    expect(await fs.pathExists(path.join(dir, 'project', '.batch-import-tmp'))).toBe(
      false,
    );
  });

  it('combined + page-major 图片：学生 i = [i, 3+i]，复制顺序与分组一致', async () => {
    const dir = await makeTempDir();
    const originalsDir = path.join(dir, 'project', 'originals');
    const sourcesDir = path.join(dir, 'sources');
    await fs.ensureDir(sourcesDir);
    const filePaths: string[] = [];
    for (let index = 1; index <= 6; index += 1) {
      const target = path.join(sourcesDir, `p${index}.png`);
      await fs.writeFile(target, imageBytes(`p${index}`));
      filePaths.push(target);
    }

    const preview = await previewScanImport({
      filePaths,
      options: options(2, 'page-major', 'combined'),
    });
    expect(groupRefs(preview)).toEqual([
      [
        [0, 0],
        [3, 0],
      ],
      [
        [1, 0],
        [4, 0],
      ],
      [
        [2, 0],
        [5, 0],
      ],
    ]);
    const result = await commitScanImport(
      { projectId: 'proj-1', originalsDir, existingPaperCodes: [] },
      commitPayload(filePaths, preview),
    );
    expect(result.paperCodes).toEqual(['批次-001', '批次-002', '批次-003']);

    // 批次-001 = p1 + p4；批次-002 = p2 + p5；批次-003 = p3 + p6。
    expect(
      await fs.readFile(path.join(originalsDir, '批次-001', '批次-001_01.png')),
    ).toEqual(imageBytes('p1'));
    expect(
      await fs.readFile(path.join(originalsDir, '批次-001', '批次-001_02.png')),
    ).toEqual(imageBytes('p4'));
    expect(
      await fs.readFile(path.join(originalsDir, '批次-002', '批次-002_01.png')),
    ).toEqual(imageBytes('p2'));
    expect(
      await fs.readFile(path.join(originalsDir, '批次-002', '批次-002_02.png')),
    ).toEqual(imageBytes('p5'));
    expect(
      await fs.readFile(path.join(originalsDir, '批次-003', '批次-003_01.png')),
    ).toEqual(imageBytes('p3'));
    expect(
      await fs.readFile(path.join(originalsDir, '批次-003', '批次-003_02.png')),
    ).toEqual(imageBytes('p6'));
  });

  it('combined + page-major 混合来源：同一答卷内 PDF 渲染页与图片复制页按组内页序排列', async () => {
    const dir = await makeTempDir();
    const originalsDir = path.join(dir, 'project', 'originals');
    const sourcesDir = path.join(dir, 'sources');
    await fs.ensureDir(sourcesDir);
    const pdfPath = path.join(sourcesDir, 'part1.pdf');
    await fs.writeFile(pdfPath, buildTestPdf([100, 200]));
    const z1 = path.join(sourcesDir, 'z1.png');
    const z2 = path.join(sourcesDir, 'z2.png');
    await fs.writeFile(z1, imageBytes('z1'));
    await fs.writeFile(z2, imageBytes('z2'));

    // 页流（按文件名）：part1 p1, part1 p2, z1, z2 → M=2。
    // 学生1 = part1 p1 + z1；学生2 = part1 p2 + z2。
    const filePaths = [pdfPath, z1, z2];
    const preview = await previewScanImport({
      filePaths,
      options: options(2, 'page-major', 'combined'),
    });
    expect(groupRefs(preview)).toEqual([
      [
        [0, 0],
        [1, 0],
      ],
      [
        [0, 1],
        [2, 0],
      ],
    ]);
    const result = await commitScanImport(
      { projectId: 'proj-1', originalsDir, existingPaperCodes: [] },
      commitPayload(filePaths, preview),
    );
    expect(result.paperCodes).toEqual(['批次-001', '批次-002']);

    expect(
      (await fs.readdir(path.join(originalsDir, '批次-001'))).sort(),
    ).toEqual(['批次-001_01.png', '批次-001_02.png']);
    expect(
      (await fs.readdir(path.join(originalsDir, '批次-002'))).sort(),
    ).toEqual(['批次-002_01.png', '批次-002_02.png']);
    expect(
      (
        await readPngSize(path.join(originalsDir, '批次-001', '批次-001_01.png'))
      ).width,
    ).toBe(renderedWidth(100));
    expect(
      await fs.readFile(path.join(originalsDir, '批次-001', '批次-001_02.png')),
    ).toEqual(imageBytes('z1'));
    expect(
      (
        await readPngSize(path.join(originalsDir, '批次-002', '批次-002_01.png'))
      ).width,
    ).toBe(renderedWidth(200));
    expect(
      await fs.readFile(path.join(originalsDir, '批次-002', '批次-002_02.png')),
    ).toEqual(imageBytes('z2'));
  });
});

// ---------------------------------------------------------------------------
// 10) commitScanImport：校验、错误与回滚/清理
// ---------------------------------------------------------------------------

describe('commitScanImport · 校验与错误处理', () => {
  async function setupPdf(
    pageSizes: number[],
  ): Promise<{ dir: string; originalsDir: string; pdfPath: string }> {
    const dir = await makeTempDir();
    const originalsDir = path.join(dir, 'project', 'originals');
    const pdfPath = path.join(dir, 'sources', '1班.pdf');
    await fs.ensureDir(path.dirname(pdfPath));
    await fs.writeFile(pdfPath, buildTestPdf(pageSizes));
    return { dir, originalsDir, pdfPath };
  }

  it('空分组 / 空页面 / 无文件 / 非法参数 → 中文错误', async () => {
    const { originalsDir, pdfPath } = await setupPdf([100, 200]);
    const ctx = { projectId: 'proj-1', originalsDir, existingPaperCodes: [] };

    await expect(
      commitScanImport(ctx, { filePaths: [pdfPath], groups: [] }),
    ).rejects.toThrow('没有可导入的分卷');
    await expect(
      commitScanImport(ctx, {
        filePaths: [pdfPath],
        groups: [{ paperCode: '1班-001', pages: [] }],
      }),
    ).rejects.toThrow('第 1 个分组没有页面');
    await expect(
      commitScanImport(ctx, { filePaths: [], groups: [{ pages: [{ sourceIndex: 0, pageInSource: 0 }] }] }),
    ).rejects.toThrow('请至少选择一个要导入的文件。');
    await expect(
      commitScanImport(ctx, { filePaths: [pdfPath], groups: [{ pages: [{ sourceIndex: 0, pageInSource: 0 }] }], options: options(0) }),
    ).rejects.toThrow('每份页数必须为 1–20 的整数。');
    await expect(
      commitScanImport({ projectId: '', originalsDir }, { filePaths: [pdfPath], groups: [{ pages: [{ sourceIndex: 0, pageInSource: 0 }] }] }),
    ).rejects.toThrow('项目不存在或已删除。');
    expect(await fs.pathExists(originalsDir)).toBe(false);
  });

  it('带 options 且不能整除（student-major 短组）→ 后端拒绝写入，不留下目录/暂存', async () => {
    const { dir, originalsDir, pdfPath } = await setupPdf([100, 200, 300, 400, 500]);
    const preview = await previewScanImport({
      filePaths: [pdfPath],
      options: options(3, 'student-major', 'per-file'),
    });
    expect(preview.canCommit).toBe(false);
    expect(preview.groups).toHaveLength(2);

    await expect(
      commitScanImport(
        { projectId: 'proj-1', originalsDir, existingPaperCodes: [] },
        commitPayload([pdfPath], preview),
      ),
    ).rejects.toThrow('当前文件无法按所选规则自动分卷');
    expect(await fs.pathExists(originalsDir)).toBe(false);
    expect(await fs.pathExists(path.join(dir, 'project', '.batch-import-tmp'))).toBe(
      false,
    );
  });

  it('带 options 且 page-major 不能整除：预览无分组，commit 直接拒绝', async () => {
    const { originalsDir, pdfPath } = await setupPdf([100, 200, 300, 400, 500]);
    const preview = await previewScanImport({
      filePaths: [pdfPath],
      options: options(3, 'page-major', 'per-file'),
    });
    expect(preview.canCommit).toBe(false);
    expect(preview.groups).toEqual([]);
    await expect(
      commitScanImport(
        { projectId: 'proj-1', originalsDir, existingPaperCodes: [] },
        commitPayload([pdfPath], preview),
      ),
    ).rejects.toThrow('没有可导入的分卷');
    expect(await fs.pathExists(originalsDir)).toBe(false);
  });

  it('带 options 但分组被篡改（页序/组数/页数）→ 拒绝写入', async () => {
    const { dir, originalsDir, pdfPath } = await setupPdf([100, 200, 300, 400]);
    const preview = await previewScanImport({
      filePaths: [pdfPath],
      options: options(2, 'student-major', 'per-file'),
    });
    const ctx = { projectId: 'proj-1', originalsDir, existingPaperCodes: [] };

    // 组内页序调换（student-major 应为 [0,1]，改成 [1,0]）。
    const swapped = commitPayload([pdfPath], preview);
    swapped.groups[0].pages = [
      { sourceIndex: 0, pageInSource: 1 },
      { sourceIndex: 0, pageInSource: 0 },
    ];
    await expect(commitScanImport(ctx, swapped)).rejects.toThrow(
      '分卷结果与当前文件和分卷规则不一致',
    );

    // 组数不一致。
    const fewer = commitPayload([pdfPath], preview);
    fewer.groups = fewer.groups.slice(0, 1);
    await expect(commitScanImport(ctx, fewer)).rejects.toThrow(
      '分卷结果与当前文件不一致',
    );

    // 某组页数不一致。
    const short = commitPayload([pdfPath], preview);
    short.groups[0].pages = [{ sourceIndex: 0, pageInSource: 0 }];
    await expect(commitScanImport(ctx, short)).rejects.toThrow(
      '分卷结果与当前文件和分卷规则不一致',
    );

    expect(await fs.pathExists(originalsDir)).toBe(false);
    expect(await fs.pathExists(path.join(dir, 'project', '.batch-import-tmp'))).toBe(
      false,
    );
  });

  it('不带 options：允许自定义分组，校验引用/重复/覆盖；自定义编码 sanitize + 去重 + 回退', async () => {
    const { dir, originalsDir, pdfPath } = await setupPdf([100, 200, 300, 400]);
    const ctx = { projectId: 'proj-1', originalsDir, existingPaperCodes: [] };

    // 引用越界。
    await expect(
      commitScanImport(ctx, {
        filePaths: [pdfPath],
        groups: [
          { pages: [{ sourceIndex: 0, pageInSource: 0 }, { sourceIndex: 0, pageInSource: 4 }] },
        ],
      }),
    ).rejects.toThrow('超出《1班.pdf》的页数');
    // sourceIndex 越界。
    await expect(
      commitScanImport(ctx, {
        filePaths: [pdfPath],
        groups: [
          { pages: [{ sourceIndex: 1, pageInSource: 0 }] },
        ],
      }),
    ).rejects.toThrow('引用了不存在的来源');
    // 重复引用。
    await expect(
      commitScanImport(ctx, {
        filePaths: [pdfPath],
        groups: [
          { pages: [{ sourceIndex: 0, pageInSource: 0 }] },
          { pages: [{ sourceIndex: 0, pageInSource: 0 }] },
        ],
      }),
    ).rejects.toThrow('被多个分组重复引用');
    // 未覆盖全部页面。
    await expect(
      commitScanImport(ctx, {
        filePaths: [pdfPath],
        groups: [
          { pages: [{ sourceIndex: 0, pageInSource: 0 }, { sourceIndex: 0, pageInSource: 1 }] },
        ],
      }),
    ).rejects.toThrow('未覆盖全部页面');
    expect(await fs.pathExists(originalsDir)).toBe(false);

    // 合法自定义分组：page-major 顺序 + 自定义编码（含路径穿越字符 / 重复）。
    const result = await commitScanImport(ctx, {
      filePaths: [pdfPath],
      groups: [
        {
          paperCode: '../evil/卷一',
          pages: [
            { sourceIndex: 0, pageInSource: 0 },
            { sourceIndex: 0, pageInSource: 2 },
          ],
        },
        {
          paperCode: '重复',
          pages: [
            { sourceIndex: 0, pageInSource: 1 },
            { sourceIndex: 0, pageInSource: 3 },
          ],
        },
      ],
    });
    expect(result.paperCodes).toEqual(['evil-卷一', '重复']);
    expect(result.warnings).toEqual([
      '答卷编码「../evil/卷一」包含不支持的字符，已调整为「evil-卷一」。',
    ]);
    // 第一份页序 = 第 1、3 页（100、300）。
    expect(
      (
        await readPngSize(
          path.join(originalsDir, 'evil-卷一', 'evil-卷一_01.png'),
        )
      ).width,
    ).toBe(renderedWidth(100));
    expect(
      (
        await readPngSize(
          path.join(originalsDir, 'evil-卷一', 'evil-卷一_02.png'),
        )
      ).width,
    ).toBe(renderedWidth(300));
    // 目录只在 originals 下（无路径穿越），暂存目录已清理。
    expect((await fs.readdir(path.join(originalsDir, '..'))).sort()).toEqual([
      'originals',
    ]);
    expect((await fs.readdir(originalsDir)).sort()).toEqual([
      'evil-卷一',
      '重复',
    ]);
  });

  it('不带 options：重复的自定义编码自动追加 -2；缺省编码回退「批次-001」', async () => {
    const { originalsDir, pdfPath } = await setupPdf([100, 200]);
    const result = await commitScanImport(
      { projectId: 'proj-1', originalsDir, existingPaperCodes: [] },
      {
        filePaths: [pdfPath],
        groups: [
          { paperCode: '重复', pages: [{ sourceIndex: 0, pageInSource: 0 }] },
          { paperCode: '重复', pages: [{ sourceIndex: 0, pageInSource: 1 }] },
        ],
      },
    );
    expect(result.paperCodes).toEqual(['重复', '重复-2']);
    expect(result.warnings).toEqual([
      '答卷编码「重复」已调整为「重复-2」（已避开重复编码）。',
    ]);
    expect((await fs.readdir(originalsDir)).sort()).toEqual(['重复', '重复-2']);

    const secondDir = await makeTempDir();
    const secondOriginals = path.join(secondDir, 'project', 'originals');
    const secondPdf = path.join(secondDir, '1班.pdf');
    await fs.writeFile(secondPdf, buildTestPdf([100, 200]));
    const fallbackResult = await commitScanImport(
      { projectId: 'proj-2', originalsDir: secondOriginals, existingPaperCodes: [] },
      {
        filePaths: [secondPdf],
        groups: [
          { pages: [{ sourceIndex: 0, pageInSource: 0 }] },
          { pages: [{ sourceIndex: 0, pageInSource: 1 }] },
        ],
      },
    );
    expect(fallbackResult.paperCodes).toEqual(['批次-001', '批次-002']);
    expect(fallbackResult.warnings).toEqual([]);
  });

  it('已有目录（含空目录）不会被复用；冲突编码追加 -2 且不影响已有内容', async () => {
    const dir = await makeTempDir();
    const originalsDir = path.join(dir, 'project', 'originals');
    const pdfPath = path.join(dir, 'sources', '1班.pdf');
    await fs.ensureDir(path.dirname(pdfPath));
    await fs.writeFile(pdfPath, buildTestPdf([100, 200]));
    // 预先存在同名空目录 1班-001（不在 existingPaperCodes 里）。
    await fs.ensureDir(path.join(originalsDir, '1班-001'));
    await fs.writeFile(path.join(originalsDir, '1班-001', 'keep.txt'), 'keep');

    const preview = await previewScanImport(
      { filePaths: [pdfPath], options: options(1, 'student-major', 'per-file') },
      { existingPaperCodes: [] },
    );
    // 预览不知道空目录存在 → 仍规划 1班-001/1班-002；提交时避开已有目录。
    expect(preview.groups.map((group) => group.paperCode)).toEqual([
      '1班-001',
      '1班-002',
    ]);
    const result = await commitScanImport(
      { projectId: 'proj-1', originalsDir, existingPaperCodes: [] },
      commitPayload([pdfPath], preview),
    );
    expect(result.paperCodes).toEqual(['1班-001-2', '1班-002']);
    expect(result.warnings[0]).toContain('已避开重复编码');
    // 空目录原有内容未被破坏，新答卷写到独立目录。
    expect(await fs.readFile(path.join(originalsDir, '1班-001', 'keep.txt'), 'utf8')).toBe(
      'keep',
    );
    expect((await fs.readdir(path.join(originalsDir, '1班-001-2'))).sort()).toEqual([
      '1班-001-2_01.png',
    ]);
  });

  it('写入中途失败：回滚本次已创建的答卷目录并清理暂存', async () => {
    const dir = await makeTempDir();
    const originalsDir = path.join(dir, 'project', 'originals');
    const pdfPath = path.join(dir, 'sources', '1班.pdf');
    await fs.ensureDir(path.dirname(pdfPath));
    await fs.writeFile(pdfPath, buildTestPdf([100, 200, 300, 400]));
    // 预置一个同名文件 1班-002（不是目录）：第 1 组写入成功后第 2 组会失败。
    await fs.ensureDir(originalsDir);
    await fs.writeFile(path.join(originalsDir, '1班-002'), 'blocking-file');

    const preview = await previewScanImport({
      filePaths: [pdfPath],
      options: options(2, 'student-major', 'per-file'),
    });
    await expect(
      commitScanImport(
        { projectId: 'proj-1', originalsDir, existingPaperCodes: [] },
        commitPayload([pdfPath], preview),
      ),
    ).rejects.toThrow('答卷目录「1班-002」已存在');

    // 回滚：1班-001 被删除；阻塞文件保持原样；暂存目录清理。
    expect(await fs.pathExists(path.join(originalsDir, '1班-001'))).toBe(false);
    expect(await fs.readFile(path.join(originalsDir, '1班-002'), 'utf8')).toBe(
      'blocking-file',
    );
    expect(await fs.pathExists(path.join(dir, 'project', '.batch-import-tmp'))).toBe(
      false,
    );
  });

  it('损坏 PDF：带 options 提交被拒绝并说明读取失败；不带 options 直接报读取失败', async () => {
    const dir = await makeTempDir();
    const originalsDir = path.join(dir, 'project', 'originals');
    const badPath = path.join(dir, '坏.pdf');
    await fs.writeFile(badPath, 'not a pdf at all');
    await expect(
      commitScanImport(
        { projectId: 'proj-1', originalsDir, existingPaperCodes: [] },
        {
          filePaths: [badPath],
          groups: [{ paperCode: '坏-001', pages: [{ sourceIndex: 0, pageInSource: 0 }] }],
          options: options(1, 'student-major', 'per-file'),
        },
      ),
    ).rejects.toThrow('当前文件无法按所选规则自动分卷');
    await expect(
      commitScanImport(
        { projectId: 'proj-1', originalsDir, existingPaperCodes: [] },
        {
          filePaths: [badPath],
          groups: [{ paperCode: '坏-001', pages: [{ sourceIndex: 0, pageInSource: 0 }] }],
        },
      ),
    ).rejects.toThrow('《坏.pdf》读取失败，无法导入');
    expect(await fs.pathExists(originalsDir)).toBe(false);
  });

  it('提交时来源页数变化（预览后 PDF 被替换）→ 拒绝并提示重新预览', async () => {
    const dir = await makeTempDir();
    const originalsDir = path.join(dir, 'project', 'originals');
    const pdfPath = path.join(dir, 'sources', '1班.pdf');
    await fs.ensureDir(path.dirname(pdfPath));
    await fs.writeFile(pdfPath, buildTestPdf([100, 200, 300, 400]));
    const preview = await previewScanImport({
      filePaths: [pdfPath],
      options: options(2, 'student-major', 'per-file'),
    });
    // 预览后把 4 页 PDF 换成 3 页 → 按每份 2 页不能整除，被后端拒绝。
    await fs.writeFile(pdfPath, buildTestPdf([100, 200, 300]));
    await expect(
      commitScanImport(
        { projectId: 'proj-1', originalsDir, existingPaperCodes: [] },
        commitPayload([pdfPath], preview),
      ),
    ).rejects.toThrow('当前文件无法按所选规则自动分卷');
    expect(await fs.pathExists(originalsDir)).toBe(false);
    expect(await fs.pathExists(path.join(dir, 'project', '.batch-import-tmp'))).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// 10.5) IPC：projects:preview-import / projects:commit-import 注册与 zod 校验
// ---------------------------------------------------------------------------

describe('IPC · projects:preview-import / projects:commit-import', () => {
  const previewCalls: Array<{ projectId: string; input: ScanImportPreviewInput }> =
    [];
  const commitCalls: Array<{ projectId: string; input: ScanImportCommitInput }> = [];
  const fakePreview: ScanImportPreview = {
    sources: [{ index: 0, name: '1班.pdf', kind: 'pdf', pageCount: 2 }],
    pages: [
      { sourceIndex: 0, pageInSource: 0, label: '1班.pdf · 第 1 页' },
      { sourceIndex: 0, pageInSource: 1, label: '1班.pdf · 第 2 页' },
    ],
    groups: [
      {
        index: 0,
        paperCode: '1班-001',
        pages: [
          { sourceIndex: 0, pageInSource: 0, label: '1班.pdf · 第 1 页' },
          { sourceIndex: 0, pageInSource: 1, label: '1班.pdf · 第 2 页' },
        ],
      },
    ],
    totalPages: 2,
    pagesPerPaper: 2,
    order: 'student-major',
    scope: 'per-file',
    warnings: [],
    canCommit: true,
    summary: 'summary',
  };
  const fakeCommit: ScanImportCommitResult = {
    projectId: 'proj-1',
    addedPaperCount: 1,
    addedPageCount: 2,
    paperCodes: ['1班-001'],
    warnings: [],
  };

  const fakeServices = {
    projects: {
      onUpdated: () => () => undefined,
      previewImport: async (projectId: string, input: ScanImportPreviewInput) => {
        previewCalls.push({ projectId, input });
        return fakePreview;
      },
      commitImport: async (projectId: string, input: ScanImportCommitInput) => {
        commitCalls.push({ projectId, input });
        return fakeCommit;
      },
    },
  } as unknown as ServiceBundle;

  registerProjectIpc(fakeServices);

  function getHandler(
    channel: string,
  ): (event: unknown, ...args: unknown[]) => unknown {
    const handler = ipcHandlers.get(channel);
    if (!handler) {
      throw new Error(`缺少 IPC handler：${channel}`);
    }
    return handler;
  }

  /** 模拟 Electron `ipcRenderer.invoke`：同步抛错也转换为 rejected Promise。 */
  async function invoke(
    channel: string,
    projectId: string,
    payload: unknown,
  ): Promise<unknown> {
    return getHandler(channel)({}, projectId, payload);
  }

  it('注册了与 preload 对齐的两个通道（且不影响既有项目通道）', () => {
    expect(ipcHandlers.has('projects:preview-import')).toBe(true);
    expect(ipcHandlers.has('projects:commit-import')).toBe(true);
    expect(ipcHandlers.has('projects:import-original-images')).toBe(true);
    expect(ipcHandlers.has('projects:update-settings')).toBe(true);
  });

  it('preview-import 校验并转发 { filePaths, options }', async () => {
    previewCalls.length = 0;
    const input: ScanImportPreviewInput = {
      filePaths: ['C:\\scans\\1班.pdf'],
      options: options(2, 'student-major', 'per-file'),
    };
    const result = await invoke('projects:preview-import', 'proj-1', input);
    expect(previewCalls).toEqual([{ projectId: 'proj-1', input }]);
    expect(result).toEqual(fakePreview);
  });

  it('preview-import 拒绝非法参数（每份页数越界 / 页序非法 / 空文件列表）', async () => {
    previewCalls.length = 0;
    await expect(
      invoke('projects:preview-import', 'proj-1', {
        filePaths: ['a.pdf'],
        options: { pagesPerPaper: 0, order: 'student-major', scope: 'per-file' },
      }),
    ).rejects.toThrow();
    await expect(
      invoke('projects:preview-import', 'proj-1', {
        filePaths: ['a.pdf'],
        options: { pagesPerPaper: 2, order: 'random', scope: 'per-file' },
      }),
    ).rejects.toThrow();
    await expect(
      invoke('projects:preview-import', 'proj-1', {
        filePaths: [],
        options: options(2, 'student-major', 'per-file'),
      }),
    ).rejects.toThrow('请至少选择一个要导入的文件。');
    expect(previewCalls).toEqual([]);
  });

  it('commit-import 校验并转发 { filePaths, groups, options }', async () => {
    commitCalls.length = 0;
    const input: ScanImportCommitInput = {
      filePaths: ['C:\\scans\\1班.pdf'],
      groups: [
        {
          paperCode: '1班-001',
          pages: [
            { sourceIndex: 0, pageInSource: 0 },
            { sourceIndex: 0, pageInSource: 1 },
          ],
        },
      ],
      options: options(2, 'student-major', 'per-file'),
    };
    const result = await invoke('projects:commit-import', 'proj-1', input);
    expect(commitCalls).toEqual([{ projectId: 'proj-1', input }]);
    expect(result).toEqual(fakeCommit);
  });

  it('commit-import 允许省略 options（自定义分组由服务层校验），拒绝负数页引用', async () => {
    commitCalls.length = 0;
    await invoke('projects:commit-import', 'proj-1', {
      filePaths: ['a.pdf'],
      groups: [{ pages: [{ sourceIndex: 0, pageInSource: 0 }] }],
    });
    expect(commitCalls).toHaveLength(1);
    expect(commitCalls[0].input.options).toBeUndefined();

    await expect(
      invoke('projects:commit-import', 'proj-1', {
        filePaths: ['a.pdf'],
        groups: [{ pages: [{ sourceIndex: -1, pageInSource: 0 }] }],
      }),
    ).rejects.toThrow();
    // 空分组/空页面由服务层给出中文错误 → 这里应原样转发而非被 zod 拦截。
    await invoke('projects:commit-import', 'proj-1', {
      filePaths: ['a.pdf'],
      groups: [],
    });
    expect(commitCalls).toHaveLength(2);
    expect(commitCalls[1].input.groups).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 11) ProjectService 集成（真实 SQLite 内存库 + 临时项目目录）
//
// 需要 better-sqlite3 的 Node ABI（node-v137）。若当前绑定为 Electron ABI（electron-v145），
// 本用例会自动跳过（不失败）；按仓库约定替换 ABI 后即可完整执行。
// ---------------------------------------------------------------------------

const BASE_SCHEMA_SQL = `
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL UNIQUE,
  reference_answer_version INTEGER NOT NULL DEFAULT 1,
  stats_json TEXT NOT NULL,
  settings_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE paper_records (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  paper_code TEXT NOT NULL,
  page_count INTEGER NOT NULL,
  original_pages_json TEXT NOT NULL,
  scan_status TEXT NOT NULL,
  grading_status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE result_records (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  paper_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  model_result_json TEXT NOT NULL,
  final_result_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  project_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  reference_answer_version INTEGER,
  status TEXT NOT NULL,
  progress REAL NOT NULL,
  speed REAL NOT NULL,
  eta TEXT,
  started_at TEXT,
  finished_at TEXT,
  archived_at TEXT,
  abortable INTEGER NOT NULL,
  current_paper_label TEXT,
  summary TEXT NOT NULL,
  runtime_logs_json TEXT NOT NULL DEFAULT '[]',
  stream_preview_text TEXT NOT NULL DEFAULT '',
  stream_reasoning_text TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

describe('ProjectService 集成：previewImport / commitImport / removePaper', () => {
  it('完整链路：创建项目 → 预览 → 提交 → 列表/统计 → 再导入 → 删除答卷及文砚判残留清理', async () => {
    let connection: any;
    try {
      const module = await import('better-sqlite3');
      const Database = module.default;
      // 实例化时才会真正加载原生绑定；Electron ABI 下会在这里抛错 → 跳过。
      connection = new Database(':memory:');
    } catch (error) {
      console.warn(
        `[batch-import] 跳过 ProjectService DB 集成测试（better-sqlite3 需 Node ABI node-v137）：${String(
          (error as Error)?.message ?? error,
        ).slice(0, 120)}`,
      );
      return;
    }

    connection.pragma('foreign_keys = ON');
    connection.exec(BASE_SCHEMA_SQL);
    ensureWenyanSchema(connection);
    const { drizzle } = await import('drizzle-orm/better-sqlite3');
    dbState.db = drizzle(connection, { schema });

    const dir = await makeTempDir('gradeflow-batch-service-');
    const baseDir = path.join(dir, 'projects');
    const sourcesDir = path.join(dir, 'sources');
    await fs.ensureDir(baseDir);
    await fs.ensureDir(sourcesDir);

    const pdf1 = path.join(sourcesDir, '1班.pdf');
    const pdf2 = path.join(sourcesDir, '2班.pdf');
    await fs.writeFile(pdf1, buildTestPdf([100, 200, 300, 400]));
    await fs.writeFile(pdf2, buildTestPdf([500, 600, 100, 200]));

    const { ProjectService } = await import('@main/services/projectService');
    const service = new ProjectService();

    try {
      // 未找到项目 → 中文错误。
      await expect(
        service.previewImport('missing-project', {
          filePaths: [pdf1],
          options: options(2),
        }),
      ).rejects.toThrow('未找到项目。');

      const project = await service.createProject({
        name: '批量导入测试',
        basePath: baseDir,
      });
      const projectId = project.id;
      const originalsDir = path.join(project.rootPath, 'originals');
      const resultsDir = path.join(project.rootPath, 'results');

      // 1) 预览：两个 PDF 各自独立分卷（每份 2 页，学生连续）。
      const preview = await service.previewImport(projectId, {
        filePaths: [pdf1, pdf2],
        options: options(2, 'student-major', 'per-file'),
      });
      expect(preview.canCommit).toBe(true);
      expect(preview.groups.map((group) => group.paperCode)).toEqual([
        '1班-001',
        '1班-002',
        '2班-001',
        '2班-002',
      ]);
      expect(await fs.readdir(originalsDir)).toEqual([]);

      // 2) 提交：写出 4 份答卷、8 页；originalPages 顺序与组内页序一致。
      const result = await service.commitImport(projectId, {
        filePaths: [pdf1, pdf2],
        groups: preview.groups.map((group) => ({
          paperCode: group.paperCode,
          pages: group.pages.map((page) => ({
            sourceIndex: page.sourceIndex,
            pageInSource: page.pageInSource,
          })),
        })),
        options: options(2, 'student-major', 'per-file'),
      });
      expect(result).toMatchObject({
        projectId,
        addedPaperCount: 4,
        addedPageCount: 8,
        paperCodes: ['1班-001', '1班-002', '2班-001', '2班-002'],
        warnings: [],
      });

      const papers = await service.listProjectPapers(projectId);
      expect(papers.map((paper) => paper.paperCode)).toEqual([
        '1班-001',
        '1班-002',
        '2班-001',
        '2班-002',
      ]);
      for (const paper of papers) {
        expect(paper.pageCount).toBe(2);
        expect(paper.scanStatus).toBe('pending');
        expect(paper.gradingStatus).toBe('pending');
        expect(
          paper.originalPages.map((page) => path.basename(page.originalPath)),
        ).toEqual([`${paper.paperCode}_01.png`, `${paper.paperCode}_02.png`]);
        expect(paper.originalPages.map((page) => page.pageIndex)).toEqual([0, 1]);
      }
      // 页序正确：1班-001 = 原 PDF 第 1、2 页；2班-001 = 原 PDF 第 1、2 页（500、600）。
      expect(
        (
          await readPngSize(
            path.join(originalsDir, '1班-001', '1班-001_01.png'),
          )
        ).width,
      ).toBe(renderedWidth(100));
      expect(
        (
          await readPngSize(
            path.join(originalsDir, '2班-001', '2班-001_01.png'),
          )
        ).width,
      ).toBe(renderedWidth(500));

      // 统计已重算。
      const projectAfter = await service.getProjectById(projectId);
      expect(projectAfter.stats.importedPaperCount).toBe(4);
      expect(projectAfter.stats.pageCount).toBe(8);
      const detail = await service.getProjectDetail(projectId);
      expect(detail.originals).toHaveLength(4);
      expect(detail.originals.map((paper) => paper.paperCode)).toEqual([
        '1班-001',
        '1班-002',
        '2班-001',
        '2班-002',
      ]);

      // 3) 再导入：已有编码自动避开为 1班-003/004、2班-003/004。
      const secondPreview = await service.previewImport(projectId, {
        filePaths: [pdf1, pdf2],
        options: options(2, 'student-major', 'per-file'),
      });
      expect(secondPreview.groups.map((group) => group.paperCode)).toEqual([
        '1班-003',
        '1班-004',
        '2班-003',
        '2班-004',
      ]);
      const secondResult = await service.commitImport(projectId, {
        filePaths: [pdf1, pdf2],
        groups: secondPreview.groups.map((group) => ({
          paperCode: group.paperCode,
          pages: group.pages.map((page) => ({
            sourceIndex: page.sourceIndex,
            pageInSource: page.pageInSource,
          })),
        })),
        options: options(2, 'student-major', 'per-file'),
      });
      expect(secondResult.paperCodes).toEqual([
        '1班-003',
        '1班-004',
        '2班-003',
        '2班-004',
      ]);
      expect((await service.getProjectById(projectId)).stats).toMatchObject({
        importedPaperCount: 8,
        pageCount: 16,
      });

      // 4) 删除答卷：文件、结果、paper/result 记录与文砚判按答卷数据全部清理，其他答卷不受影响。
      const now = new Date().toISOString();
      for (const paperCode of ['1班-001', '1班-002']) {
        connection
          .prepare(
            `INSERT INTO wenyan_regions (id, project_id, paper_id, page_index, kind, qid, x, y, width, height, sort_order, created_at, updated_at)
             VALUES (?, ?, ?, 0, 'question', 'q1', 0.1, 0.1, 0.2, 0.2, 0, ?, ?)`,
          )
          .run(`region-${paperCode}`, projectId, paperCode, now, now);
        connection
          .prepare(
            `INSERT INTO wenyan_raw_results (project_id, paper_id, status, result_json, error_message, created_at, updated_at)
             VALUES (?, ?, 'completed', '{"sheetId":"x"}', NULL, ?, ?)`,
          )
          .run(projectId, paperCode, now, now);
        connection
          .prepare(
            `INSERT INTO wenyan_omr_results (project_id, paper_id, status, raw_json, model_result_json, error_message, created_at, updated_at)
             VALUES (?, ?, 'completed', '{"sheetId":"x"}', '{}', NULL, ?, ?)`,
          )
          .run(projectId, paperCode, now, now);
        connection
          .prepare(
            `INSERT INTO wenyan_roster_links (project_id, paper_id, student_id, student_name, class_name, created_at, updated_at)
             VALUES (?, ?, 's1', '张三', '1班', ?, ?)`,
          )
          .run(projectId, paperCode, now, now);
        connection
          .prepare(
            `INSERT INTO wenyan_identity_reads (project_id, paper_id, page_index, raw_text, student_id, student_name, class_name, source, updated_at)
             VALUES (?, ?, 0, '张三', 's1', '张三', '1班', 'local', ?)`,
          )
          .run(projectId, paperCode, now);
        connection
          .prepare(
            `INSERT INTO paper_records (id, project_id, paper_code, page_count, original_pages_json, scan_status, grading_status, created_at, updated_at)
             VALUES (?, ?, ?, 2, '[]', 'pending', 'pending', ?, ?)`,
          )
          .run(`paper-${paperCode}`, projectId, paperCode, now, now);
        connection
          .prepare(
            `INSERT INTO result_records (id, project_id, paper_id, file_path, model_result_json, final_result_json, updated_at)
             VALUES (?, ?, ?, ?, '{}', '{}', ?)`,
          )
          .run(`result-${paperCode}`, projectId, paperCode, path.join(resultsDir, `${paperCode}.json`), now);
      }
      // 给 1班-001 准备结果文件（删除时也应一并移除）。
      await fs.writeJson(path.join(resultsDir, '1班-001.json'), {
        status: 'completed',
      });

      const detailAfterRemove = await service.removePaper(projectId, '1班-001');
      expect(detailAfterRemove.originals.map((paper) => paper.paperCode)).not.toContain(
        '1班-001',
      );
      expect(detailAfterRemove.originals.map((paper) => paper.paperCode)).toContain(
        '1班-002',
      );
      expect(await fs.pathExists(path.join(originalsDir, '1班-001'))).toBe(false);
      expect(await fs.pathExists(path.join(resultsDir, '1班-001.json'))).toBe(false);
      expect(await fs.pathExists(path.join(originalsDir, '1班-002'))).toBe(true);
      expect(detailAfterRemove.project.stats.importedPaperCount).toBe(7);
      expect(detailAfterRemove.project.stats.pageCount).toBe(14);

      const countRows = (table: string, paperCode: string): number =>
        (
          connection
            .prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE paper_id = ?`)
            .get(paperCode) as { c: number }
        ).c;
      // 被删答卷的按答卷记录全部清理。
      for (const table of [
        'wenyan_regions',
        'wenyan_raw_results',
        'wenyan_omr_results',
        'wenyan_roster_links',
        'wenyan_identity_reads',
      ]) {
        expect(countRows(table, '1班-001')).toBe(0);
        expect(countRows(table, '1班-002')).toBe(1);
      }
      expect(
        (
          connection
            .prepare('SELECT COUNT(*) AS c FROM paper_records WHERE paper_code = ?')
            .get('1班-001') as { c: number }
        ).c,
      ).toBe(0);
      expect(
        (
          connection
            .prepare('SELECT COUNT(*) AS c FROM result_records WHERE paper_id = ?')
            .get('1班-001') as { c: number }
        ).c,
      ).toBe(0);
      // 其他答卷的记录保留。
      expect(
        (
          connection
            .prepare('SELECT COUNT(*) AS c FROM paper_records WHERE paper_code = ?')
            .get('1班-002') as { c: number }
        ).c,
      ).toBe(1);

      // 再删除不存在的答卷 → 中文错误。
      await expect(service.removePaper(projectId, '不存在')).rejects.toThrow(
        '未找到要移除的试卷。',
      );
    } finally {
      connection.close();
      dbState.db = null;
    }
  });
});
