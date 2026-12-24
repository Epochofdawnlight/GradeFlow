/**
 * 统一的答卷显示名称格式化工具：
 * 1) 未绑定学生时：把历史扫描仪超长编号（如 `SKM_266i26122407430_0001-031`）归一化为 `批次-031`；
 * 2) 一旦绑定到学生：直接优先显示学生姓名（最多附带学号，如 `唐嘉文 · 0429`），不再展示冗长的原始文件名。
 */

export function shortPaperCode(rawCode?: string | null): string {
  const code = String(rawCode ?? '').trim();
  if (!code) return '未命名答卷';
  if (/^批次-\d+$/.test(code)) return code;
  // 匹配扫描仪长前缀 + 末尾序号，如 SKM_266i26122407430_0001-031 -> 批次-031
  const tailMatch = code.match(/^.{10,}[-_](\d{1,4})$/);
  if (tailMatch) {
    return `批次-${tailMatch[1].padStart(3, '0')}`;
  }
  if (code.length > 18) {
    return `${code.slice(0, 8)}…${code.slice(-6)}`;
  }
  return code;
}

export function formatPaperDisplay(
  paperCode?: string | null,
  student?: {
    studentName?: string | null;
    name?: string | null;
    studentId?: string | null;
  } | null,
): string {
  const name = String(student?.studentName ?? student?.name ?? '').trim();
  const sid = String(student?.studentId ?? '').trim();
  if (name) {
    return sid ? `${name} · ${sid}` : name;
  }
  return shortPaperCode(paperCode);
}
