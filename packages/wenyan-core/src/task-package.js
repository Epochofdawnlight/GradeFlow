'use strict';
/**
 * 任务包格式与校验（1.2.3）：导出/导入共用的纯逻辑，零 IO、零第三方依赖。
 *
 * 包结构（ZIP）：
 *   _package.json             包元信息（版本、taskId、考试名、类型、导出时间）
 *   manifest.json             归档快照（原样）
 *   originals/...             仅完整包：全部原图（lite 包无此目录）
 */

const META_FILE = '_package.json';
const MANIFEST_FILE = 'manifest.json';
const KINDS = ['lite', 'full'];

/** 语义版本比较：a>b 返回 1，a<b 返回 -1，相等 0。非数字段按字符串比较。 */
function compareVersions(a, b) {
  const pa = String(a || '0').split('.');
  const pb = String(b || '0').split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const na = Number(pa[i] || 0), nb = Number(pb[i] || 0);
    if (Number.isFinite(na) && Number.isFinite(nb)) {
      if (na > nb) return 1;
      if (na < nb) return -1;
    } else {
      const sa = String(pa[i] || ''), sb = String(pb[i] || '');
      if (sa > sb) return 1;
      if (sa < sb) return -1;
    }
  }
  return 0;
}

/** 构造包元信息。 */
function makePackageMeta({ version, taskId, examName, kind, createdAt }) {
  return {
    format: 'wenyan-task-package',
    version: String(version || '0'),
    taskId: String(taskId || ''),
    examName: String(examName || ''),
    kind: KINDS.indexOf(kind) >= 0 ? kind : 'lite',
    createdAt: Number(createdAt) || Date.now()
  };
}

/**
 * 校验解包后的文件 Map 是否合法。
 * @returns {{ok:boolean, reason?:string, meta?:Object}}
 */
function validatePackage(entries, currentVersion) {
  if (!(entries instanceof Map)) return { ok: false, reason: '包内容无法读取' };
  const metaBuf = entries.get(META_FILE);
  if (!metaBuf) return { ok: false, reason: '缺少包信息文件（' + META_FILE + '），可能不是文砚判任务包' };
  let meta;
  try { meta = JSON.parse(metaBuf.toString('utf8')); }
  catch (_) { return { ok: false, reason: '包信息文件不是合法 JSON' }; }
  if (!meta || meta.format !== 'wenyan-task-package') {
    return { ok: false, reason: '不是文砚判任务包（格式标识不匹配）' };
  }
  if (KINDS.indexOf(meta.kind) < 0) return { ok: false, reason: '未知的包类型：' + String(meta.kind) };
  if (!meta.version) return { ok: false, reason: '包内缺少版本号' };
  if (compareVersions(meta.version, currentVersion) > 0) {
    return { ok: false, reason: 'PACKAGE_NEWER', version: meta.version, current: currentVersion };
  }
  if (!entries.has(MANIFEST_FILE)) return { ok: false, reason: '缺少任务快照（' + MANIFEST_FILE + '）' };
  let manifest;
  try { manifest = JSON.parse(entries.get(MANIFEST_FILE).toString('utf8')); }
  catch (_) { return { ok: false, reason: '任务快照不是合法 JSON' }; }
  if (!manifest || !manifest.id) return { ok: false, reason: '任务快照缺少任务 ID' };
  return { ok: true, meta, manifest };
}

module.exports = { META_FILE, MANIFEST_FILE, KINDS, makePackageMeta, validatePackage, compareVersions };
