import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import sharp from 'sharp';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const coreEntry = path.join(repoRoot, 'packages', 'wenyan-core', 'index.cjs');
const alignExe = path.join(repoRoot, 'vendor', 'align', 'align_engine.exe');
const isWindows = process.platform === 'win32';

function makeCardSvg(): string {
  const width = 900;
  const height = 1200;
  const lines: string[] = [];
  for (let x = 120; x < width - 80; x += 90) {
    lines.push(`<line x1="${x}" y1="160" x2="${x}" y2="${height - 160}"/>`);
  }
  for (let y = 200; y < height - 200; y += 110) {
    lines.push(`<line x1="100" y1="${y}" x2="${width - 100}" y2="${y}"/>`);
  }
  const blocks: string[] = [];
  for (let i = 0; i < 12; i += 1) {
    const cx = 200 + (i % 3) * 220;
    const cy = 260 + Math.floor(i / 3) * 180;
    blocks.push(`<rect x="${cx}" y="${cy}" width="48" height="48"/>`);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="100%" height="100%" fill="#f5f5f5"/>
    <g stroke="#3c3c3c" stroke-width="6">${lines.join('')}</g>
    <g stroke="#5a5a5a" stroke-width="5">${lines.join('')}</g>
    <g fill="#282828">${blocks.join('')}</g>
    <g fill="#000">
      <rect x="30" y="30" width="60" height="60"/>
      <rect x="810" y="30" width="60" height="60"/>
      <rect x="810" y="1110" width="60" height="60"/>
      <rect x="30" y="1110" width="60" height="60"/>
    </g>
    <circle cx="60" cy="60" r="11" fill="#fff"/>
  </svg>`;
}

describe('wenyan-core 原生 sidecar（含按需下载 PaddleOCR-VL-1.8 通道）', () => {
  let core: any;
  let emptyOcrDir: string;

  beforeAll(() => {
    const cleanTemp = path.join(repoRoot, '.tmp', 'wenyan-native');
    mkdirSync(cleanTemp, { recursive: true });
    emptyOcrDir = path.join(cleanTemp, 'empty-local-ocr');
    mkdirSync(emptyOcrDir, { recursive: true });
    process.env.TEMP = cleanTemp;
    process.env.TMP = cleanTemp;
    process.env.WENYAN_ALIGN_EXE = alignExe;
    process.env.WENYAN_LOCAL_OCR_DIR = emptyOcrDir;
    process.env.WENYAN_TEMPLATE_DIR = path.join(cleanTemp, 'templates');
    mkdirSync(process.env.WENYAN_TEMPLATE_DIR, { recursive: true });
    core = require(coreEntry);
  });

  afterAll(() => {
    core?.shutdown?.();
  });

  it.runIf(isWindows)('对齐引擎已打包到仓库，RapidOCR 不再作为内置强依赖', () => {
    expect(existsSync(alignExe), alignExe).toBe(true);
    const avail = core.ocrLocal.localOcrAvailable(emptyOcrDir);
    expect(avail.available).toBe(false);
    expect(avail.reason).toContain('PaddleOCR-VL-1.8');
  });

  it('PaddleOCR-VL-1.8 硬件选择与设置持久化逻辑正确', () => {
    const devices = [
      { id: 'Vulkan0', name: 'AMD Radeon RX 9060 XT', totalMiB: 16304, freeMiB: 1200, isIntegrated: false },
      { id: 'Vulkan1', name: 'AMD Radeon(TM) Graphics', totalMiB: 48235, freeMiB: 45000, isIntegrated: true },
      { id: 'Vulkan2', name: 'AMD Radeon RX 9070 XT', totalMiB: 16304, freeMiB: 15000, isIntegrated: false },
    ];

    const autoPick = core.ocrLocal.selectLaunchHardware(
      { deviceMode: 'auto', vulkanDevice: '', parallel: 2, threads: 8 },
      devices,
    );
    expect(autoPick.mode).toBe('vulkan');
    expect(autoPick.deviceId).toBe('Vulkan2');

    const cpuPick = core.ocrLocal.selectLaunchHardware(
      { deviceMode: 'cpu', vulkanDevice: '', parallel: 2, threads: 8 },
      devices,
    );
    expect(cpuPick.mode).toBe('cpu');
    expect(cpuPick.args).toContain('--no-mmproj-offload');

    const fallbackCpu = core.ocrLocal.selectLaunchHardware(
      { deviceMode: 'auto', vulkanDevice: '', parallel: 2, threads: 8 },
      [devices[0], devices[1]],
    );
    expect(fallbackCpu.mode).toBe('cpu');

    const saved = core.ocrLocal.saveLocalOcrSettings(
      { deviceMode: 'cpu', parallel: 4, threads: 8 },
      emptyOcrDir,
    );
    expect(saved.deviceMode).toBe('cpu');
    expect(saved.parallel).toBe(4);
    expect(core.ocrLocal.loadLocalOcrSettings(emptyOcrDir).deviceMode).toBe('cpu');

    const norm = core.ocrLocal.normalizeOcrResult('第一行\n第二行');
    expect(norm.code).toBe(100);
    expect(norm.items).toHaveLength(2);
    expect(norm.items[0].text).toBe('第一行');
  });

  it('本地 OCR 监控统计：每次逻辑调用累加 requests/失败/耗时，active 归零', async () => {
    const before = core.ocrLocal.getLocalOcrStatus(emptyOcrDir).stats;
    expect(before).toMatchObject({ requests: 0, active: 0 });
    const out = await core.ocrLocal.ocrDataUrl('data:image/png;base64,AAAA');
    expect(out.ok).toBe(false);
    const after = core.ocrLocal.getLocalOcrStatus(emptyOcrDir).stats;
    expect(after.requests).toBe(before.requests + 1);
    expect(after.failed).toBe(before.failed + 1);
    expect(after.succeeded).toBe(before.succeeded);
    expect(after.active).toBe(0);
    expect(after.lastMs).toBeGreaterThanOrEqual(0);
    expect(after.lastAt).toBeTruthy();
    expect(String(after.lastError)).toContain('PaddleOCR-VL-1.8');
    expect(typeof core.ocrLocal.getLocalOcrStatus(emptyOcrDir).logPath).toBe('string');
  });

  it.runIf(isWindows)(
    '真实调用 align.js 完成同图对齐',
    async () => {
      const image = (await sharp(Buffer.from(makeCardSvg())).jpeg({ quality: 95 }).toBuffer())
        .toString('base64');
      const imageUrl = `data:image/jpeg;base64,${image}`;
      expect(core.align.saveTemplate(imageUrl).ok).toBe(true);
      const result = await core.align.alignDataUrls(
        [imageUrl],
        { minCorrelation: 0.85, maxSide: 1400 },
      );
      core.align.deleteTemplate();

      expect(result.items).toHaveLength(1);
      expect(result.ok).toBe(true);
      expect(['ok', 'fallback']).toContain(result.items[0].status);
      if (result.items[0].status === 'fallback') {
        expect(result.error || result.items[0].reason).toBeTruthy();
      }
      expect(result.items[0].image?.startsWith('data:image/jpeg;base64,')).toBe(true);
    },
    150000,
  );
});
