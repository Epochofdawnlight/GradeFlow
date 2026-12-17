import type Database from 'better-sqlite3';

function ensureColumn(
  connection: Database.Database,
  tableName: string,
  columnName: string,
  definition: string,
): void {
  const columns = connection
    .prepare(`PRAGMA table_info(${tableName})`)
    .all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === columnName)) {
    connection.exec(`ALTER TABLE ${tableName} ADD COLUMN ${definition};`);
  }
}

/**
 * 文砚判工作台的增量 schema。只创建缺失的表，不改动 NeuroMark 原有表。
 * 该函数在 `ensureSchema` 中、模型中心 schema 之后调用。
 */
export function ensureWenyanSchema(connection: Database.Database): void {
  connection.exec(`
    CREATE TABLE IF NOT EXISTS wenyan_exam_configs (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      subject TEXT NOT NULL DEFAULT '',
      stage TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      reference_text TEXT NOT NULL DEFAULT '',
      materials_json TEXT NOT NULL DEFAULT '{}',
      questions_json TEXT NOT NULL DEFAULT '[]',
      confidence_threshold REAL NOT NULL DEFAULT 0.75,
      rounding REAL NOT NULL DEFAULT 0.5,
      ignore_red_ink INTEGER NOT NULL DEFAULT 0,
      recognition_engine TEXT NOT NULL DEFAULT 'cloud',
      pass_mode TEXT NOT NULL DEFAULT 'two-pass',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS wenyan_regions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      paper_id TEXT NOT NULL,
      page_index INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL,
      qid TEXT NOT NULL DEFAULT '',
      x REAL NOT NULL,
      y REAL NOT NULL,
      width REAL NOT NULL,
      height REAL NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_wenyan_regions_project
      ON wenyan_regions(project_id);

    CREATE INDEX IF NOT EXISTS idx_wenyan_regions_paper
      ON wenyan_regions(project_id, paper_id);

    CREATE TABLE IF NOT EXISTS wenyan_raw_results (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      paper_id TEXT NOT NULL,
      status TEXT NOT NULL,
      result_json TEXT NOT NULL,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, paper_id)
    );

    CREATE INDEX IF NOT EXISTS idx_wenyan_raw_results_project
      ON wenyan_raw_results(project_id);

    CREATE TABLE IF NOT EXISTS wenyan_grading_jobs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      total INTEGER NOT NULL DEFAULT 0,
      completed INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      progress REAL NOT NULL DEFAULT 0,
      current_paper_id TEXT,
      current_paper_label TEXT,
      summary TEXT NOT NULL DEFAULT '',
      logs_json TEXT NOT NULL DEFAULT '[]',
      slots_json TEXT NOT NULL DEFAULT '[]',
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_wenyan_jobs_project
      ON wenyan_grading_jobs(project_id);

    CREATE INDEX IF NOT EXISTS idx_wenyan_jobs_project_status
      ON wenyan_grading_jobs(project_id, status);

    CREATE TABLE IF NOT EXISTS wenyan_omr_configs (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      enabled INTEGER NOT NULL DEFAULT 0,
      question_count INTEGER NOT NULL DEFAULT 15,
      option_count INTEGER NOT NULL DEFAULT 4,
      scores_json TEXT NOT NULL DEFAULT '[]',
      answer_key TEXT NOT NULL DEFAULT '',
      modes_json TEXT NOT NULL DEFAULT '[]',
      rule_overrides_json TEXT NOT NULL DEFAULT '[]',
      multi_max_select INTEGER NOT NULL DEFAULT 3,
      wrong_point REAL NOT NULL DEFAULT 0,
      default_score REAL NOT NULL DEFAULT 2,
      default_mode TEXT NOT NULL DEFAULT 'single',
      layout_json TEXT NOT NULL DEFAULT '{}',
      region_json TEXT NOT NULL DEFAULT 'null',
      regions_json TEXT NOT NULL DEFAULT '[]',
      located_boxes_json TEXT NOT NULL DEFAULT 'null',
      mode TEXT NOT NULL DEFAULT 'bubble',
      align_enabled INTEGER NOT NULL DEFAULT 0,
      align_min_correlation REAL NOT NULL DEFAULT 0.85,
      align_max_side INTEGER NOT NULL DEFAULT 1600,
      align_motion TEXT NOT NULL DEFAULT 'affine',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS wenyan_omr_results (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      paper_id TEXT NOT NULL,
      status TEXT NOT NULL,
      raw_json TEXT NOT NULL,
      model_result_json TEXT NOT NULL,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, paper_id)
    );

    CREATE INDEX IF NOT EXISTS idx_wenyan_omr_results_project
      ON wenyan_omr_results(project_id);

    CREATE TABLE IF NOT EXISTS wenyan_rosters (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      file_name TEXT NOT NULL DEFAULT '',
      count INTEGER NOT NULL DEFAULT 0,
      students_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS wenyan_roster_project_state (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      roster_id TEXT NOT NULL DEFAULT '',
      auto_adopt INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS wenyan_roster_links (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      paper_id TEXT NOT NULL,
      student_id TEXT NOT NULL,
      student_name TEXT NOT NULL,
      class_name TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, paper_id)
    );

    CREATE INDEX IF NOT EXISTS idx_wenyan_roster_links_project
      ON wenyan_roster_links(project_id);

    CREATE TABLE IF NOT EXISTS wenyan_identity_reads (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      paper_id TEXT NOT NULL,
      page_index INTEGER NOT NULL DEFAULT 0,
      raw_text TEXT NOT NULL DEFAULT '',
      student_id TEXT NOT NULL DEFAULT '',
      student_name TEXT NOT NULL DEFAULT '',
      class_name TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'local',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, paper_id)
    );

    CREATE INDEX IF NOT EXISTS idx_wenyan_identity_reads_project
      ON wenyan_identity_reads(project_id);

    CREATE TABLE IF NOT EXISTS wenyan_rubric_chats (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      messages_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS wenyan_task_items (
      job_id TEXT NOT NULL REFERENCES wenyan_grading_jobs(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      paper_id TEXT NOT NULL,
      paper_code TEXT NOT NULL DEFAULT '',
      stage TEXT NOT NULL DEFAULT 'pending',
      status TEXT NOT NULL DEFAULT 'pending',
      attempt INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (job_id, paper_id)
    );

    CREATE INDEX IF NOT EXISTS idx_wenyan_task_items_project
      ON wenyan_task_items(project_id);

    CREATE INDEX IF NOT EXISTS idx_wenyan_task_items_job_status
      ON wenyan_task_items(job_id, status);
  `);

  // 第十轮：任务暂停/继续/中断恢复与配置快照（旧库增量补列）。
  ensureColumn(
    connection,
    'wenyan_grading_jobs',
    'kind',
    "kind TEXT NOT NULL DEFAULT 'grading'",
  );
  ensureColumn(
    connection,
    'wenyan_grading_jobs',
    'pause_requested',
    'pause_requested INTEGER NOT NULL DEFAULT 0',
  );
  ensureColumn(
    connection,
    'wenyan_grading_jobs',
    'paused_at',
    'paused_at TEXT',
  );
  ensureColumn(
    connection,
    'wenyan_grading_jobs',
    'interrupted_at',
    'interrupted_at TEXT',
  );
  ensureColumn(
    connection,
    'wenyan_grading_jobs',
    'error_code',
    'error_code TEXT',
  );
  ensureColumn(
    connection,
    'wenyan_grading_jobs',
    'snapshot_json',
    "snapshot_json TEXT NOT NULL DEFAULT '{}'",
  );
  ensureColumn(
    connection,
    'wenyan_grading_jobs',
    'options_json',
    "options_json TEXT NOT NULL DEFAULT '{}'",
  );

  // Existing stage-3 databases predate template alignment columns.
  ensureColumn(
    connection,
    'wenyan_omr_configs',
    'align_enabled',
    'align_enabled INTEGER NOT NULL DEFAULT 0',
  );
  ensureColumn(
    connection,
    'wenyan_omr_configs',
    'align_min_correlation',
    'align_min_correlation REAL NOT NULL DEFAULT 0.85',
  );
  ensureColumn(
    connection,
    'wenyan_omr_configs',
    'align_max_side',
    'align_max_side INTEGER NOT NULL DEFAULT 1600',
  );
  ensureColumn(
    connection,
    'wenyan_omr_configs',
    'align_motion',
    "align_motion TEXT NOT NULL DEFAULT 'affine'",
  );
  ensureColumn(
    connection,
    'wenyan_omr_configs',
    'located_boxes_json',
    "located_boxes_json TEXT NOT NULL DEFAULT 'null'",
  );
  ensureColumn(
    connection,
    'wenyan_omr_configs',
    'regions_json',
    "regions_json TEXT NOT NULL DEFAULT '[]'",
  );
  ensureColumn(
    connection,
    'wenyan_omr_configs',
    'rule_overrides_json',
    "rule_overrides_json TEXT NOT NULL DEFAULT '[]'",
  );
  ensureColumn(
    connection,
    'wenyan_omr_configs',
    'default_score',
    'default_score REAL NOT NULL DEFAULT 2',
  );
  ensureColumn(
    connection,
    'wenyan_omr_configs',
    'default_mode',
    "default_mode TEXT NOT NULL DEFAULT 'single'",
  );
}
