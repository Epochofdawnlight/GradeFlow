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
 * Schema for `llm_usage_records`. Kept separate from the Electron-coupled
 * client so unit tests can initialize a real in-memory SQLite database.
 *
 * `provider_id/provider_name/profile_id` were added when cost estimation moved
 * from a global price table to per-provider pricing. Legacy rows keep NULL and
 * are therefore shown without an estimate (cost = 0).
 *
 * `paper_id/paper_label/question_id/question_label` were added in round 7 so
 * usage rows can be attributed to a student paper and question(s). Legacy rows
 * keep NULL (global calls) and are displayed without context.
 *
 * `duration_ms/estimated_energy_kwh` were added in round 8 for electricity
 * billing of local models (duration × average power × price). Legacy rows keep
 * NULL: no duration, so no energy/cost estimate until a new call is recorded.
 */
export function ensureLlmUsageSchema(connection: Database.Database): void {
  connection.exec(`
    CREATE TABLE IF NOT EXISTS llm_usage_records (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      label TEXT NOT NULL,
      model TEXT NOT NULL,
      paper_id TEXT,
      paper_label TEXT,
      question_id TEXT,
      question_label TEXT,
      provider_id TEXT,
      provider_name TEXT,
      profile_id TEXT,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cache_read_tokens INTEGER NOT NULL,
      cache_write_tokens INTEGER NOT NULL,
      reasoning_tokens INTEGER NOT NULL,
      total_tokens INTEGER NOT NULL,
      duration_ms INTEGER,
      estimated_energy_kwh REAL,
      created_at TEXT NOT NULL
    );
  `);

  ensureColumn(connection, 'llm_usage_records', 'provider_id', 'provider_id TEXT');
  ensureColumn(
    connection,
    'llm_usage_records',
    'provider_name',
    'provider_name TEXT',
  );
  ensureColumn(connection, 'llm_usage_records', 'profile_id', 'profile_id TEXT');
  // Round 7: paper/student/question context (nullable; legacy rows stay NULL).
  ensureColumn(connection, 'llm_usage_records', 'paper_id', 'paper_id TEXT');
  ensureColumn(connection, 'llm_usage_records', 'paper_label', 'paper_label TEXT');
  ensureColumn(connection, 'llm_usage_records', 'question_id', 'question_id TEXT');
  ensureColumn(connection, 'llm_usage_records', 'question_label', 'question_label TEXT');
  // Round 8: call duration + electricity energy snapshot (nullable; legacy rows
  // stay NULL and are simply not energy-estimated).
  ensureColumn(connection, 'llm_usage_records', 'duration_ms', 'duration_ms INTEGER');
  ensureColumn(
    connection,
    'llm_usage_records',
    'estimated_energy_kwh',
    'estimated_energy_kwh REAL',
  );

  connection.exec(`
    CREATE INDEX IF NOT EXISTS idx_llm_usage_records_provider
      ON llm_usage_records(provider_id);
    CREATE INDEX IF NOT EXISTS idx_llm_usage_records_created_at
      ON llm_usage_records(created_at);
  `);
}
