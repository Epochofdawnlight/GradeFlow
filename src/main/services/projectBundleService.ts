import path from 'node:path';
import { createRequire } from 'node:module';
import { app, dialog } from 'electron';
import fs from 'fs-extra';
import { nanoid } from 'nanoid';
import type { ProjectMeta } from '@preload/contracts';
import { getDatabase } from '../database/client';
import type { ProjectService } from './projectService';

const require = createRequire(import.meta.url);

interface ZipModule {
  buildZip: (entries: Array<{ name: string; data: Buffer }>) => Buffer;
  parseZip: (buf: Buffer) => Map<string, Buffer> | Array<{ name: string; data: Buffer }>;
}

function loadZipModule(): ZipModule {
  const candidates = [
    path.resolve(process.cwd(), 'packages/wenyan-core/src/zip.js'),
    process.resourcesPath
      ? path.join(process.resourcesPath, 'wenyan-core', 'src', 'zip.js')
      : '',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return require(candidate) as ZipModule;
    }
  }
  throw new Error('缺少内置 ZIP 模块（wenyan-core/src/zip.js）。');
}

const EXCLUDED_TABLES = new Set([
  'projects',
  'tasks',
  'llm_usage_records',
  'wenyan_grading_jobs',
  'wenyan_task_items',
  'wenyan_rubric_chats',
  'global_agent_sessions',
  'global_agent_messages',
]);

const TEMPLATE_ONLY_TABLES = new Set([
  'wenyan_exam_configs',
  'wenyan_omr_configs',
  'wenyan_roster_project_state',
]);

async function walkFiles(dir: string, prefix = ''): Promise<Array<{ rel: string; abs: string }>> {
  const out: Array<{ rel: string; abs: string }> = [];
  if (!(await fs.pathExists(dir))) return out;
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...(await walkFiles(abs, rel)));
    } else if (entry.isFile()) {
      out.push({ rel, abs });
    }
  }
  return out;
}

function listProjectScopedTables(): string[] {
  const db = getDatabase().$client;
  const tables = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
    )
    .all() as Array<{ name: string }>;
  const result: string[] = [];
  for (const t of tables) {
    if (EXCLUDED_TABLES.has(t.name)) continue;
    const cols = db.prepare(`PRAGMA table_info("${t.name}")`).all() as Array<{
      name: string;
    }>;
    if (cols.some((c) => c.name === 'project_id')) {
      result.push(t.name);
    }
  }
  return result;
}

export async function exportProjectBundle(
  projectService: ProjectService,
  projectId: string,
  options: { includePapers: boolean },
): Promise<{ outputPath: string; canceled?: boolean; fileCount: number }> {
  const project = await projectService.getProjectById(projectId);
  const modeLabel = options.includePapers ? '完整项目包' : '模板配置包';
  const defaultName = `${project.name || '阅卷项目'}-${modeLabel}.gfproj`.replace(
    /[\\/:*?"<>|]/g,
    '_',
  );

  const picked = await dialog.showSaveDialog({
    title: `导出${modeLabel}（不含 API 密钥）`,
    defaultPath: defaultName,
    filters: [{ name: '阅流项目包 (*.gfproj)', extensions: ['gfproj', 'zip'] }],
  });
  if (picked.canceled || !picked.filePath) {
    return { outputPath: '', canceled: true, fileCount: 0 };
  }

  const db = getDatabase().$client;
  const projectRow = db
    .prepare('SELECT * FROM projects WHERE id = ?')
    .get(projectId) as Record<string, unknown> | undefined;
  if (!projectRow) {
    throw new Error('找不到要导出的项目。');
  }

  const allTables = listProjectScopedTables();
  const targetTables = options.includePapers
    ? allTables
    : allTables.filter((name) => TEMPLATE_ONLY_TABLES.has(name));

  const tablesData: Record<string, Array<Record<string, unknown>>> = {};
  for (const table of targetTables) {
    tablesData[table] = db
      .prepare(`SELECT * FROM "${table}" WHERE project_id = ?`)
      .all(projectId) as Array<Record<string, unknown>>;
  }

  // wenyan_rosters 为全局表（无 project_id 列），按当前项目绑定的 roster_id 精确附带导出
  const rosterStateRows = tablesData.wenyan_roster_project_state ?? [];
  const boundRosterIds = Array.from(
    new Set(
      rosterStateRows
        .map((r) => String(r.roster_id ?? '').trim())
        .filter(Boolean),
    ),
  );
  if (boundRosterIds.length) {
    const placeholders = boundRosterIds.map(() => '?').join(', ');
    tablesData.wenyan_rosters = db
      .prepare(`SELECT * FROM "wenyan_rosters" WHERE id IN (${placeholders})`)
      .all(...boundRosterIds) as Array<Record<string, unknown>>;
  }

  const manifest = {
    format: 'gradeflow-bundle',
    version: 1,
    projectName: project.name,
    sourceProjectId: projectId,
    sourceRootPath: project.rootPath,
    includePapers: options.includePapers,
    exportedAt: new Date().toISOString(),
  };

  const zipEntries: Array<{ name: string; data: Buffer }> = [
    {
      name: 'manifest.json',
      data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'),
    },
    {
      name: 'bundle-data.json',
      data: Buffer.from(
        JSON.stringify({ project: projectRow, tables: tablesData }),
        'utf8',
      ),
    },
  ];

  if (project.rootPath) {
    const dirsToPack = options.includePapers
      ? ['originals', 'results', 'scanned', 'reference-answer']
      : ['reference-answer'];
    for (const dirName of dirsToPack) {
      const absDir = path.join(project.rootPath, dirName);
      const files = await walkFiles(absDir, dirName);
      for (const f of files) {
        zipEntries.push({
          name: f.rel,
          data: await fs.readFile(f.abs),
        });
      }
    }
  }

  const { buildZip } = loadZipModule();
  const zipBuf = buildZip(zipEntries);
  await fs.ensureDir(path.dirname(picked.filePath));
  await fs.writeFile(picked.filePath, zipBuf);

  return {
    outputPath: picked.filePath,
    fileCount: zipEntries.length,
  };
}

function replacePathPrefix(
  value: unknown,
  oldRoot: string,
  newRoot: string,
): unknown {
  if (typeof value !== 'string' || !oldRoot) return value;
  const oldNormFwd = oldRoot.replace(/\\/g, '/');
  const newNormFwd = newRoot.replace(/\\/g, '/');
  let out = value;
  if (out.includes(oldRoot)) {
    out = out.split(oldRoot).join(newRoot);
  }
  if (out.includes(oldNormFwd)) {
    out = out.split(oldNormFwd).join(newNormFwd);
  }
  const oldJsonEscaped = oldRoot.replace(/\\/g, '\\\\');
  const newJsonEscaped = newRoot.replace(/\\/g, '\\\\');
  if (oldJsonEscaped !== oldRoot && out.includes(oldJsonEscaped)) {
    out = out.split(oldJsonEscaped).join(newJsonEscaped);
  }
  return out;
}

export async function importProjectBundle(
  projectService: ProjectService,
): Promise<{ project: ProjectMeta | null; canceled?: boolean }> {
  const picked = await dialog.showOpenDialog({
    title: '导入阅流项目包（.gfproj）',
    properties: ['openFile'],
    filters: [{ name: '阅流项目包 (*.gfproj, *.zip)', extensions: ['gfproj', 'zip'] }],
  });
  if (picked.canceled || !picked.filePaths.length) {
    return { project: null, canceled: true };
  }

  const zipBuf = await fs.readFile(picked.filePaths[0]);
  const { parseZip } = loadZipModule();
  const parsedZip = parseZip(zipBuf);
  const byName: Map<string, Buffer> =
    parsedZip instanceof Map
      ? parsedZip
      : new Map(
          Array.isArray(parsedZip)
            ? parsedZip.map((e) => [e.name, e.data] as [string, Buffer])
            : [],
        );

  const manifestRaw = byName.get('manifest.json');
  const dataRaw = byName.get('bundle-data.json');
  if (!manifestRaw || !dataRaw) {
    throw new Error('无效的阅流项目包：缺少 manifest.json 或 bundle-data.json。');
  }

  const manifest = JSON.parse(manifestRaw.toString('utf8')) as {
    format?: string;
    projectName?: string;
    sourceProjectId?: string;
    sourceRootPath?: string;
    includePapers?: boolean;
  };
  if (manifest.format !== 'gradeflow-bundle') {
    throw new Error('文件格式不匹配，不是有效的阅流项目包。');
  }

  const bundle = JSON.parse(dataRaw.toString('utf8')) as {
    project: Record<string, unknown>;
    tables: Record<string, Array<Record<string, unknown>>>;
  };

  const baseName = String(manifest.projectName || '导入项目').trim();
  const uniqueName = `${baseName}（导入 ${new Date().toISOString().slice(5, 10)}）`;
  const existingProjects = await projectService.listProjects();
  const basePath =
    existingProjects[0]?.rootPath
      ? path.dirname(existingProjects[0].rootPath)
      : path.join(app.getPath('documents'), 'GradeFlowProjects');
  const created = await projectService.createProject({
    name: uniqueName,
    basePath,
  });
  const newProjectId = created.id;
  const newRootPath = created.rootPath;
  const oldRootPath = String(manifest.sourceRootPath || '');

  // 1) 解压 originals/、results/、scanned/、reference-answer/ 到新项目目录
  const ALLOWED_PREFIXES = ['originals/', 'results/', 'scanned/', 'reference-answer/'];
  for (const [entryName, entryData] of byName.entries()) {
    if (!ALLOWED_PREFIXES.some((prefix) => entryName.startsWith(prefix))) continue;
    const target = path.join(newRootPath, entryName);
    await fs.ensureDir(path.dirname(target));
    if (entryName.startsWith('results/') && entryName.endsWith('.json') && oldRootPath) {
      const text = entryData.toString('utf8');
      const rewritten = String(replacePathPrefix(text, oldRootPath, newRootPath));
      await fs.writeFile(target, rewritten, 'utf8');
    } else {
      await fs.writeFile(target, entryData);
    }
  }

  // 2) 在事务中写入项目关联表（自动替换 project_id、主键冲突保护与路径前缀）
  const db = getDatabase().$client;
  const paperIdMap = new Map<string, string>();
  const rosterIdMap = new Map<string, string>();

  const existingTables = new Set([
    ...listProjectScopedTables(),
    'wenyan_rosters',
  ]);

  // 先为 paper_records / wenyan_rosters 生成新 ID 映射，避免与本机旧项目主键冲突
  for (const row of bundle.tables.paper_records ?? []) {
    if (typeof row.id === 'string' && row.id) {
      paperIdMap.set(row.id, `paper_${nanoid(12)}`);
    }
  }
  for (const row of bundle.tables.wenyan_rosters ?? []) {
    if (typeof row.id === 'string' && row.id) {
      rosterIdMap.set(row.id, `roster_${nanoid(10)}`);
    }
  }

  const tx = db.transaction(() => {
    // 同步 projects.settings_json 与（完整包时的）stats_json
    if (bundle.project?.settings_json) {
      db.prepare('UPDATE projects SET settings_json = ? WHERE id = ?').run(
        bundle.project.settings_json,
        newProjectId,
      );
    }
    if (manifest.includePapers && bundle.project?.stats_json) {
      db.prepare('UPDATE projects SET stats_json = ? WHERE id = ?').run(
        bundle.project.stats_json,
        newProjectId,
      );
    }

    // 先导入全局名册表 wenyan_rosters，再导入依赖它的项目表，避免外键/引用顺序问题
    const orderedEntries = Object.entries(bundle.tables ?? {}).sort(([a], [b]) => {
      if (a === 'wenyan_rosters') return -1;
      if (b === 'wenyan_rosters') return 1;
      return 0;
    });

    for (const [table, rows] of orderedEntries) {
      if (!existingTables.has(table) || !Array.isArray(rows) || !rows.length) {
        continue;
      }
      const colsMeta = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{
        name: string;
        pk: number;
      }>;
      const validCols = new Set(colsMeta.map((c) => c.name));

      for (const rawRow of rows) {
        const nextRow: Record<string, unknown> = {};
        for (const [col, val] of Object.entries(rawRow)) {
          if (!validCols.has(col)) continue;
          let mapped: unknown = replacePathPrefix(val, oldRootPath, newRootPath);
          if (col === 'project_id') {
            mapped = newProjectId;
          } else if (table === 'paper_records' && col === 'id' && typeof val === 'string') {
            mapped = paperIdMap.get(val) ?? `paper_${nanoid(12)}`;
          } else if (table === 'wenyan_rosters' && col === 'id' && typeof val === 'string') {
            mapped = rosterIdMap.get(val) ?? `roster_${nanoid(10)}`;
          } else if (col === 'paper_id' && typeof val === 'string' && paperIdMap.has(val)) {
            mapped = paperIdMap.get(val);
          } else if (col === 'roster_id' && typeof val === 'string' && rosterIdMap.has(val)) {
            mapped = rosterIdMap.get(val);
          } else if (col === 'active_roster_id' && typeof val === 'string' && rosterIdMap.has(val)) {
            mapped = rosterIdMap.get(val);
          } else if (col === 'id' && table !== 'wenyan_exam_configs' && table !== 'wenyan_omr_configs') {
            mapped = `${table.slice(0, 6)}_${nanoid(12)}`;
          }
          nextRow[col] = mapped;
        }
        const keys = Object.keys(nextRow);
        if (!keys.length) continue;
        const placeholders = keys.map(() => '?').join(', ');
        const colSql = keys.map((k) => `"${k}"`).join(', ');
        db.prepare(
          `INSERT OR REPLACE INTO "${table}" (${colSql}) VALUES (${placeholders})`,
        ).run(...keys.map((k) => nextRow[k]));
      }
    }
  });
  tx();

  const refreshed = await projectService.getProjectById(newProjectId);
  return { project: refreshed };
}
