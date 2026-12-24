import fs from 'node:fs/promises';
import path from 'node:path';
import { BrowserWindow } from 'electron';
import type { PaperRecord, ResultRecord } from '@preload/contracts';

export interface StudentDiagnosticCard {
  studentName: string;
  className: string;
  studentId: string;
  paperCode: string;
  idUncertain?: boolean;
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

    const rawName = String(data.studentInfo?.name ?? '').trim();
    const studentName = rawName || String(paper.paperCode || paper.id);
    const className = String(data.studentInfo?.className ?? '').trim();
    const studentId = String(data.studentInfo?.studentId ?? '').trim();
    const idUncertain = !studentId;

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
          .map((b) => cleanBriefNote(b.criterion, 22))
          .filter(Boolean);
        const rawNote =
          String(row.teacherNote ?? '').trim() ||
          String(row.reasoning ?? '').trim() ||
          (missed.length ? `欠：${missed.slice(0, 3).join('；')}` : '');
        const isBlank =
          score <= 1e-6 &&
          (!String(row.studentAnswer ?? '').trim() || /未作答|空白/.test(rawNote));
        subjectiveItems.push({
          qid: String(row.questionId),
          score: Math.round(score * 100) / 100,
          maxScore: Math.round(maxScore * 100) / 100,
          note:
            score >= maxScore - 1e-6
              ? '满分'
              : isBlank
                ? '整题未作答'
                : cleanBriefNote(rawNote, 68),
        });
      }
    }

    cards.push({
      studentName,
      className,
      studentId,
      paperCode: paper.paperCode,
      idUncertain,
      totalScore: Math.round((Number(data.totalScore) || 0) * 100) / 100,
      fullScore: Math.round(fullScore * 100) / 100,
      objectiveScore: Math.round(objectiveScore * 100) / 100,
      objectiveFull: Math.round(objectiveFull * 100) / 100,
      objectiveWrongQids,
      subjectiveItems,
    });
  }

  cards.sort((a, b) => {
    const clsCmp = (a.className || '未分班').localeCompare(
      b.className || '未分班',
      'zh-CN',
      { numeric: true },
    );
    if (clsCmp !== 0) return clsCmp;
    return (a.studentId || a.paperCode).localeCompare(
      b.studentId || b.paperCode,
      'zh-CN',
      { numeric: true },
    );
  });

  const classAvgTotal = cards.length
    ? Math.round(
        (cards.reduce((sum, c) => sum + c.totalScore, 0) / cards.length) * 10,
      ) / 10
    : 0;
  const fullTotal = cards.length ? cards[0].fullScore : 0;

  return { cards, classAvgTotal, fullTotal };
}

/**
 * 渲染「横向 A4 班级高密度汇总反馈表」HTML：
 * - 按班级分页，默认仅显示学号（保护隐私），支持通过 `includeStudentName: true` 勾选显示姓名；
 * - 每页约 12 名学生，列含：学号（+可选姓名）、选择总分、各主观大题（得分 + 简明扣分原评摘录）。
 */
export function renderDiagnosticCardsHtml(input: {
  projectName: string;
  cards: StudentDiagnosticCard[];
  classAvgTotal: number;
  fullTotal: number;
  includeStudentName?: boolean;
  absentByClass?: Record<string, string[]>;
}): string {
  const showName = Boolean(input.includeStudentName);
  const generatedAt = new Date().toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  // 收集全部主观题列头
  const subjMap = new Map<string, number>();
  let hasObjective = false;
  for (const card of input.cards) {
    if (card.objectiveFull > 0) hasObjective = true;
    for (const s of card.subjectiveItems) {
      if (!subjMap.has(s.qid)) {
        subjMap.set(s.qid, s.maxScore);
      }
    }
  }
  const subjCols = Array.from(subjMap.entries()).map(([qid, maxScore]) => ({
    qid,
    maxScore,
  }));

  // 按班级分组
  const groups = new Map<string, StudentDiagnosticCard[]>();
  for (const card of input.cards) {
    const key = card.className || '未分班';
    const arr = groups.get(key) ?? [];
    arr.push(card);
    groups.set(key, arr);
  }

  const denseCols = subjCols.length >= 6;
  const ROWS_PER_PAGE = denseCols ? 9 : 12;
  const pagesHtml: string[] = [];
  let classIdx = 0;

  for (const [clsName, clsCards] of groups.entries()) {
    const classGroupId = `cls-${classIdx++}`;
    const totalClsPages = Math.max(1, Math.ceil(clsCards.length / ROWS_PER_PAGE));
    const absentIds = input.absentByClass?.[clsName] ?? [];
    const uncertainCount = clsCards.filter((c) => c.idUncertain).length;

    for (let p = 0; p < totalClsPages; p += 1) {
      const slice = clsCards.slice(p * ROWS_PER_PAGE, (p + 1) * ROWS_PER_PAGE);
      const rowsHtml = slice
        .map((card) => {
          const itemByQid = new Map(card.subjectiveItems.map((s) => [s.qid, s]));
          const idDisplay = card.studentId
            ? escapeHtml(card.studentId)
            : `${escapeHtml(card.paperCode)}*`;

          const subjTds = subjCols
            .map((col) => {
              const item = itemByQid.get(col.qid);
              if (!item) return `<td class="cell-subj">—</td>`;
              if (item.score >= item.maxScore - 1e-6) {
                return `<td class="cell-subj cell-full"><strong>${item.score}分</strong>（满分）</td>`;
              }
              const trimmedNote = denseCols ? cleanBriefNote(item.note, 52) : item.note;
              const notePart = trimmedNote ? `；${escapeHtml(trimmedNote)}` : '';
              return `<td class="cell-subj"><strong>${item.score}分</strong>${notePart}</td>`;
            })
            .join('');

          return `<tr>
            <td class="cell-id">${idDisplay}</td>
            ${showName ? `<td class="cell-name">${escapeHtml(card.studentName)}</td>` : ''}
            ${hasObjective ? `<td class="cell-num">${card.objectiveScore}</td>` : ''}
            <td class="cell-num cell-total">${card.totalScore}</td>
            ${subjTds}
          </tr>`;
        })
        .join('\n');

      const headerSubjThs = subjCols
        .map(
          (col) =>
            `<th class="th-subj">第 ${escapeHtml(col.qid)} 题 / ${col.maxScore}</th>`,
        )
        .join('');

      const footerNotes: string[] = [
        `生成：${generatedAt} | 范围：${escapeHtml(input.projectName)} · ${escapeHtml(clsName)}`,
        `本班实考 ${clsCards.length} 人${absentIds.length ? `；缺考/未匹配 ${absentIds.length} 人` : ''}${uncertainCount ? `；待核对学号 ${uncertainCount} 人` : ''}`,
      ];
      if (absentIds.length) {
        footerNotes.push(`缺考学号：${escapeHtml(absentIds.slice(0, 24).join('、'))}`);
      }
      footerNotes.push('大题为原评摘录，完整评价见后台。 * 学号待核对');

      pagesHtml.push(`<section class="sheet-page${denseCols ? ' is-dense' : ''}" data-class-group="${classGroupId}">
        <header class="sheet-header">
          <div>
            <div class="sheet-title">${escapeHtml(input.projectName)} · ${escapeHtml(clsName)}</div>
            <div class="sheet-sub">${escapeHtml(clsName)} | ${clsCards.length} 人</div>
          </div>
          <div class="sheet-page-no">第 ${p + 1} / ${totalClsPages} 页</div>
        </header>
        <table class="feedback-table">
          <thead>
            <tr>
              <th class="th-id">学号</th>
              ${showName ? '<th class="th-name">姓名</th>' : ''}
              ${hasObjective ? '<th class="th-num">选择<br/>总分</th>' : ''}
              <th class="th-num">总分</th>
              ${headerSubjThs}
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>
        <footer class="sheet-footer">
          ${footerNotes.map((line) => `<div>${line}</div>`).join('')}
        </footer>
      </section>`);
    }
  }

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<title>${escapeHtml(input.projectName)} - 班级成绩与失分反馈表</title>
<style>
  @page { size: A4 landscape; margin: 7mm 8mm; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: #ffffff;
    color: #111827;
    font-family: "SimSun", "Songti SC", "Microsoft YaHei", "PingFang SC", sans-serif;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .sheet-page {
    width: 281mm;
    height: 194mm;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    page-break-after: always;
    break-after: page;
  }
  .sheet-page:last-child {
    page-break-after: auto;
    break-after: auto;
  }
  .sheet-page.is-dense .feedback-table {
    font-size: 7pt;
    line-height: 1.32;
  }
  .sheet-page.is-dense .feedback-table th,
  .sheet-page.is-dense .feedback-table td {
    padding: 1.15mm 1.5mm;
  }
  .feedback-table thead {
    display: table-header-group;
  }
  .feedback-table tr {
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .sheet-header {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    margin-bottom: 3mm;
    padding-bottom: 1.5mm;
    border-bottom: 1.2pt solid #111827;
  }
  .sheet-title {
    font-family: "SimHei", "Microsoft YaHei", sans-serif;
    font-size: 13pt;
    font-weight: 800;
    color: #0f172a;
  }
  .sheet-sub {
    font-size: 8.5pt;
    color: #374151;
    margin-top: 0.8mm;
  }
  .sheet-page-no {
    font-size: 8.5pt;
    color: #374151;
  }
  .feedback-table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
    font-size: 7.6pt;
    line-height: 1.38;
  }
  .feedback-table th,
  .feedback-table td {
    border: 0.6pt solid #374151;
    padding: 1.6mm 2mm;
    vertical-align: top;
    word-break: break-word;
  }
  .feedback-table th {
    background: #f3f4f6;
    font-family: "SimHei", "Microsoft YaHei", sans-serif;
    font-weight: 700;
    text-align: left;
    color: #111827;
  }
  .th-id { width: 17mm; }
  .th-name { width: 18mm; }
  .th-num { width: 13mm; text-align: center !important; }
  .cell-id {
    font-family: "Times New Roman", "SimSun", serif;
    font-weight: 700;
    white-space: nowrap;
  }
  .cell-name {
    white-space: nowrap;
    font-weight: 600;
  }
  .cell-num {
    font-family: "Times New Roman", "SimSun", serif;
    text-align: center;
    font-weight: 600;
  }
  .cell-total {
    font-weight: 800;
  }
  .cell-full {
    color: #065f46;
  }
  .sheet-footer {
    margin-top: auto;
    padding-top: 2.5mm;
    font-size: 7pt;
    line-height: 1.45;
    color: #4b5563;
  }
</style>
</head>
<body>
${pagesHtml.join('\n')}
</body>
</html>`;
}

export const buildDiagnosticCardsHtml = renderDiagnosticCardsHtml;

export async function exportDiagnosticCardsPdf(input: {
  projectName: string;
  papers: PaperRecord[];
  results: ResultRecord[];
  outputPath: string;
  includeStudentName?: boolean;
}): Promise<{ outputPath: string; cardCount: number; pageCount: number }> {
  const { cards, classAvgTotal, fullTotal } = buildStudentDiagnosticCards({
    papers: input.papers,
    results: input.results,
  });
  if (!cards.length) {
    throw new Error('当前项目还没有已批阅的答卷结果，无法导出班级反馈表。');
  }

  const html = renderDiagnosticCardsHtml({
    projectName: input.projectName,
    cards,
    classAvgTotal,
    fullTotal,
    includeStudentName: input.includeStudentName,
  });

  const win = new BrowserWindow({
    show: false,
    width: 1123,
    height: 794,
    webPreferences: {
      sandbox: true,
      javascript: true,
    },
  });

  try {
    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
    await win.loadURL(dataUrl);

    // 在 Chromium 真实排版环境中按实测行高重新分页，彻底杜绝单行跨页截断或产生多余空白溢出页
    const actualPageCount: number = await win.webContents.executeJavaScript(`(() => {
      const mmToPx = 96 / 25.4;
      // A4 横向高 210mm，减去上下边距各 0.25in (6.35mm) = 197.3mm；留足安全余量，目标内容区 190mm
      const maxPagePx = Math.floor(190 * mmToPx);
      const body = document.body;
      const sections = Array.from(body.querySelectorAll('section.sheet-page'));
      if (!sections.length) return 0;

      // 按班级分组收集所有原始行
      const groups = new Map();
      for (const sec of sections) {
        const key = sec.getAttribute('data-class-group') || 'default';
        if (!groups.has(key)) {
          groups.set(key, {
            template: sec,
            rows: [],
          });
        }
        const rows = Array.from(sec.querySelectorAll('tbody > tr'));
        groups.get(key).rows.push(...rows);
      }

      const newPages = [];
      for (const { template, rows } of groups.values()) {
        // 先测量该班的页眉、表头、页脚以及每一行的真实高度
        const headerH = template.querySelector('.sheet-header')?.getBoundingClientRect().height || 44;
        const theadH = template.querySelector('thead')?.getBoundingClientRect().height || 30;
        const footerH = template.querySelector('.sheet-footer')?.getBoundingClientRect().height || 46;
        const rowHeights = rows.map((tr) => Math.ceil(tr.getBoundingClientRect().height || 24));
        const budgetPx = Math.max(120, maxPagePx - Math.ceil(headerH + theadH + footerH + 14));

        const chunks = [];
        let cur = [];
        let curH = 0;
        for (let i = 0; i < rows.length; i += 1) {
          const rh = rowHeights[i];
          if (cur.length > 0 && curH + rh > budgetPx) {
            chunks.push(cur);
            cur = [];
            curH = 0;
          }
          cur.push(rows[i]);
          curH += rh;
        }
        if (cur.length > 0) {
          chunks.push(cur);
        }
        if (chunks.length === 0) {
          chunks.push([]);
        }

        const totalClsPages = chunks.length;
        chunks.forEach((chunk, idx) => {
          const clone = template.cloneNode(true);
          const tbody = clone.querySelector('tbody');
          if (tbody) {
            tbody.innerHTML = '';
            for (const tr of chunk) {
              tbody.appendChild(tr.cloneNode(true));
            }
          }
          const pageNoEl = clone.querySelector('.sheet-page-no');
          if (pageNoEl) {
            pageNoEl.textContent = '第 ' + (idx + 1) + ' / ' + totalClsPages + ' 页';
          }
          newPages.push(clone);
        });
      }

      body.innerHTML = '';
      for (const page of newPages) {
        body.appendChild(page);
      }
      return newPages.length;
    })()`);

    const pdfBuffer = await win.webContents.printToPDF({
      pageSize: 'A4',
      landscape: true,
      printBackground: true,
      margins: { top: 0.25, bottom: 0.25, left: 0.25, right: 0.25 },
    });
    await fs.mkdir(path.dirname(input.outputPath), { recursive: true });
    await fs.writeFile(input.outputPath, pdfBuffer);
    return {
      outputPath: input.outputPath,
      cardCount: cards.length,
      pageCount: actualPageCount || 1,
    };
  } finally {
    if (!win.isDestroyed()) {
      win.destroy();
    }
  }
}
