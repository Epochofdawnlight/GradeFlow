import fs from 'node:fs/promises';
import path from 'node:path';
import { BrowserWindow } from 'electron';
import type { PaperRecord, ResultRecord } from '@preload/contracts';

export interface StudentDiagnosticCard {
  studentName: string;
  className: string;
  studentId: string;
  paperCode: string;
  totalScore: number;
  fullScore: number;
  objectiveScore: number;
  objectiveFull: number;
  objectiveWrongQids: string[];
  subjectiveItems: Array<{
    qid: string;
    score: number;
    maxScore: number;
    note: string;
  }>;
}

function escapeHtml(text: unknown): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isOmrTitle(title: string | undefined): boolean {
  return String(title ?? '').trim().startsWith('机读第 ');
}

function cleanBriefNote(text: unknown, maxLen: number): string {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

export function buildStudentDiagnosticCards(input: {
  papers: PaperRecord[];
  results: ResultRecord[];
}): {
  cards: StudentDiagnosticCard[];
  classAvgTotal: number;
  fullTotal: number;
} {
  const resultByPaper = new Map(input.results.map((r) => [r.paperId, r]));
  const cards: StudentDiagnosticCard[] = [];

  for (const paper of input.papers) {
    const res = resultByPaper.get(paper.id);
    const data = res?.finalResult ?? res?.modelResult;
    if (!data) continue;

    const studentName =
      String(data.studentInfo?.name ?? '').trim() ||
      String(paper.paperCode || paper.id);
    const className = String(data.studentInfo?.className ?? '').trim();
    const studentId = String(data.studentInfo?.studentId ?? '').trim();

    let objectiveScore = 0;
    let objectiveFull = 0;
    const objectiveWrongQids: string[] = [];
    const subjectiveItems: StudentDiagnosticCard['subjectiveItems'] = [];
    let fullScore = 0;

    for (const row of data.questionScores ?? []) {
      const score = Number(row.score) || 0;
      const maxScore = Number(row.maxScore) || 0;
      fullScore += maxScore;
      if (isOmrTitle(row.questionTitle)) {
        objectiveScore += score;
        objectiveFull += maxScore;
        if (score < maxScore - 1e-6) {
          objectiveWrongQids.push(String(row.questionId));
        }
      } else {
        const missed = (row.scoreBreakdown ?? [])
          .filter((b) => Number(b.score) < Number(b.maxScore))
          .map((b) => cleanBriefNote(b.criterion, 16))
          .filter(Boolean);
        const rawNote =
          String(row.teacherNote ?? '').trim() ||
          (missed.length ? `欠:${missed.slice(0, 2).join('、')}` : '') ||
          String(row.reasoning ?? '').trim();
        subjectiveItems.push({
          qid: String(row.questionId),
          score: Math.round(score * 100) / 100,
          maxScore: Math.round(maxScore * 100) / 100,
          note: score >= maxScore - 1e-6 ? '满分' : cleanBriefNote(rawNote, 36),
        });
      }
    }

    cards.push({
      studentName,
      className,
      studentId,
      paperCode: paper.paperCode,
      totalScore: Math.round((Number(data.totalScore) || 0) * 100) / 100,
      fullScore: Math.round(fullScore * 100) / 100,
      objectiveScore: Math.round(objectiveScore * 100) / 100,
      objectiveFull: Math.round(objectiveFull * 100) / 100,
      objectiveWrongQids,
      subjectiveItems,
    });
  }

  const classAvgTotal = cards.length
    ? Math.round(
        (cards.reduce((sum, c) => sum + c.totalScore, 0) / cards.length) * 10,
      ) / 10
    : 0;
  const fullTotal = cards.length ? cards[0].fullScore : 0;

  return { cards, classAvgTotal, fullTotal };
}

/**
 * 生成 10 生一页 A4（2 列 × 5 行，带虚线裁切框）的省纸学生诊断卡 HTML。
 * 每张卡片约 95mm × 54mm，字号 6.5pt–8.5pt，确保一页严控 10 张不溢出。
 */
export function buildDiagnosticCardsHtml(input: {
  projectName: string;
  cards: StudentDiagnosticCard[];
  classAvgTotal: number;
  fullTotal: number;
}): string {
  const CARDS_PER_PAGE = 10;
  const pages: StudentDiagnosticCard[][] = [];
  for (let i = 0; i < input.cards.length; i += CARDS_PER_PAGE) {
    pages.push(input.cards.slice(i, i + CARDS_PER_PAGE));
  }

  const dateStr = new Date().toLocaleDateString('zh-CN');

  const renderCard = (card: StudentDiagnosticCard): string => {
    const omrLine =
      card.objectiveFull > 0
        ? `<div class="card-omr">
            <span class="lbl">客观</span>
            <span class="num">${card.objectiveScore}/${card.objectiveFull}</span>
            <span class="omr-wrong">${
              card.objectiveWrongQids.length
                ? `错题：${escapeHtml(card.objectiveWrongQids.slice(0, 12).join('、'))}${card.objectiveWrongQids.length > 12 ? '…' : ''}`
                : '全对'
            }</span>
          </div>`
        : '';

    const subLines = card.subjectiveItems
      .map(
        (s) => `<div class="sub-row">
          <span class="sub-qid">${escapeHtml(s.qid)}</span>
          <span class="sub-score">${s.score}/${s.maxScore}</span>
          <span class="sub-note">${escapeHtml(s.note)}</span>
        </div>`,
      )
      .join('');

    return `<article class="diag-card">
      <header class="card-head">
        <div class="card-who">
          <span class="card-name">${escapeHtml(card.studentName)}</span>
          ${card.className ? `<span class="card-meta">${escapeHtml(card.className)}</span>` : ''}
          ${card.studentId ? `<span class="card-meta">${escapeHtml(card.studentId)}</span>` : ''}
        </div>
        <div class="card-total">
          <span class="total-val">${card.totalScore}</span><span class="total-full">/${card.fullScore}</span>
          <span class="total-avg">均${input.classAvgTotal}</span>
        </div>
      </header>
      ${omrLine}
      <div class="card-sub">${subLines || '<div class="sub-empty">无主观题明细</div>'}</div>
      <footer class="card-foot">
        <span>${escapeHtml(input.projectName)}</span>
        <span>${escapeHtml(dateStr)}</span>
      </footer>
    </article>`;
  };

  const pageBlocks = pages
    .map((chunk, pageIdx) => {
      const padded = [...chunk];
      while (padded.length < CARDS_PER_PAGE) {
        padded.push(null as unknown as StudentDiagnosticCard);
      }
      const cells = padded
        .map((c) => (c ? renderCard(c) : '<div class="diag-card is-blank"></div>'))
        .join('');
      return `<section class="a4-page${pageIdx < pages.length - 1 ? ' page-break' : ''}">${cells}</section>`;
    })
    .join('');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<title>${escapeHtml(input.projectName)} - 学生诊断卡（10生一页A4）</title>
<style>
  @page {
    size: A4 portrait;
    margin: 0;
  }
  * {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
  }
  body {
    background: #ffffff;
    color: #0f172a;
    font-family: "SimSun", "Songti SC", "Noto Serif CJK SC", serif;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .a4-page {
    width: 210mm;
    height: 297mm;
    padding: 6.5mm 7.5mm;
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    grid-template-rows: repeat(5, 1fr);
    gap: 2.8mm 3.6mm;
    overflow: hidden;
  }
  .page-break {
    page-break-after: always;
    break-after: page;
  }
  .diag-card {
    display: flex;
    flex-direction: column;
    border: 0.6pt dashed #94a3b8;
    border-radius: 1.5mm;
    padding: 2mm 2.6mm 1.5mm;
    overflow: hidden;
    background: #ffffff;
  }
  .diag-card.is-blank {
    border-color: transparent;
  }
  .card-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 2mm;
    padding-bottom: 1mm;
    border-bottom: 0.6pt solid #334155;
    margin-bottom: 1mm;
  }
  .card-who {
    display: flex;
    align-items: baseline;
    gap: 1.5mm;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
  }
  .card-name {
    font-family: "SimHei", "Microsoft YaHei", sans-serif;
    font-size: 8.8pt;
    font-weight: 700;
    color: #0f172a;
  }
  .card-meta {
    font-size: 6.5pt;
    color: #475569;
  }
  .card-total {
    white-space: nowrap;
    font-family: "Times New Roman", "SimSun", serif;
  }
  .total-val {
    font-size: 9.5pt;
    font-weight: 700;
    color: #0f172a;
  }
  .total-full {
    font-size: 6.8pt;
    color: #475569;
  }
  .total-avg {
    margin-left: 1.5mm;
    font-family: "SimSun", serif;
    font-size: 6.3pt;
    color: #64748b;
  }
  .card-omr {
    display: flex;
    align-items: baseline;
    gap: 1.5mm;
    font-size: 6.6pt;
    line-height: 1.3;
    padding-bottom: 0.8mm;
    margin-bottom: 0.8mm;
    border-bottom: 0.4pt dotted #cbd5e1;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .card-omr .lbl {
    font-family: "SimHei", "Microsoft YaHei", sans-serif;
    font-weight: 700;
    color: #334155;
  }
  .card-omr .num {
    font-family: "Times New Roman", serif;
    font-weight: 700;
  }
  .card-omr .omr-wrong {
    color: #b91c1c;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .card-sub {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 0.6mm;
    overflow: hidden;
  }
  .sub-row {
    display: grid;
    grid-template-columns: 11mm 10.5mm minmax(0, 1fr);
    gap: 1mm;
    align-items: baseline;
    font-size: 6.6pt;
    line-height: 1.28;
  }
  .sub-qid {
    font-family: "SimHei", "Microsoft YaHei", sans-serif;
    font-weight: 700;
    color: #1e293b;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .sub-score {
    font-family: "Times New Roman", serif;
    font-weight: 700;
    color: #0f172a;
    white-space: nowrap;
  }
  .sub-note {
    color: #334155;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .sub-empty {
    font-size: 6.5pt;
    color: #94a3b8;
  }
  .card-foot {
    margin-top: auto;
    padding-top: 0.7mm;
    display: flex;
    justify-content: space-between;
    font-size: 5.8pt;
    color: #94a3b8;
    white-space: nowrap;
    overflow: hidden;
  }
</style>
</head>
<body>
${pageBlocks}
</body>
</html>`;
}

export async function exportDiagnosticCardsPdf(input: {
  projectName: string;
  papers: PaperRecord[];
  results: ResultRecord[];
  outputPath: string;
}): Promise<{ outputPath: string; cardCount: number; pageCount: number }> {
  const { cards, classAvgTotal, fullTotal } = buildStudentDiagnosticCards({
    papers: input.papers,
    results: input.results,
  });
  if (!cards.length) {
    throw new Error('当前项目还没有已完成的批阅结果，无法导出学生诊断卡。');
  }

  const html = buildDiagnosticCardsHtml({
    projectName: input.projectName,
    cards,
    classAvgTotal,
    fullTotal,
  });

  const win = new BrowserWindow({
    show: false,
    width: 794,
    height: 1123,
    webPreferences: {
      sandbox: true,
      javascript: false,
    },
  });

  try {
    await win.loadURL(
      `data:text/html;charset=utf-8,${encodeURIComponent(html)}`,
    );
    const pdfBuffer = await win.webContents.printToPDF({
      pageSize: 'A4',
      landscape: false,
      printBackground: true,
      margins: {
        marginType: 'none',
      },
    });
    await fs.mkdir(path.dirname(input.outputPath), { recursive: true });
    await fs.writeFile(input.outputPath, pdfBuffer);
    return {
      outputPath: input.outputPath,
      cardCount: cards.length,
      pageCount: Math.ceil(cards.length / 10),
    };
  } finally {
    if (!win.isDestroyed()) {
      win.destroy();
    }
  }
}
