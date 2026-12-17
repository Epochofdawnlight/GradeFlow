import type Database from 'better-sqlite3';

function ensureColumn(
  connection: Database.Database,
  tableName: string,
  columnName: string,
  definition: string,
): boolean {
  const table = connection
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name: string } | undefined;
  if (!table) {
    return false;
  }
  const columns = connection
    .prepare(`PRAGMA table_info(${tableName})`)
    .all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === columnName)) {
    connection.exec(`ALTER TABLE ${tableName} ADD COLUMN ${definition};`);
    return true;
  }
  return false;
}

/**
 * DDL for the three model-center tables. Kept separate from the Electron-coupled
 * client so unit tests can initialize a real in-memory SQLite database.
 */
export function ensureModelSchema(connection: Database.Database): void {
  connection.exec(`
    CREATE TABLE IF NOT EXISTS model_providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      protocol TEXT NOT NULL,
      base_url TEXT NOT NULL,
      auth_type TEXT NOT NULL,
      api_key_ciphertext TEXT NOT NULL DEFAULT '',
      api_key_storage TEXT NOT NULL DEFAULT 'none',
      available_models_json TEXT NOT NULL DEFAULT '[]',
      models_fetched_at TEXT,
      pricing_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS uq_model_providers_name
      ON model_providers(name);

    CREATE TABLE IF NOT EXISTS model_profiles (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      alias TEXT NOT NULL,
      context_limit INTEGER NOT NULL,
      default_concurrency INTEGER NOT NULL,
      timeout_ms INTEGER NOT NULL,
      supports_vision INTEGER NOT NULL DEFAULT 0,
      reasoning_effort TEXT NOT NULL,
      reasoning_budget_tokens INTEGER NOT NULL DEFAULT 0,
      extra_body_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (provider_id, alias),
      FOREIGN KEY (provider_id) REFERENCES model_providers(id) ON DELETE RESTRICT
    );

    CREATE INDEX IF NOT EXISTS idx_model_profiles_provider
      ON model_profiles(provider_id);

    CREATE UNIQUE INDEX IF NOT EXISTS uq_model_profiles_provider_alias
      ON model_profiles(provider_id, alias);

    CREATE TABLE IF NOT EXISTS model_role_bindings (
      role TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (profile_id) REFERENCES model_profiles(id) ON DELETE RESTRICT
    );

    CREATE INDEX IF NOT EXISTS idx_model_role_bindings_profile
      ON model_role_bindings(profile_id);
  `);

  ensureColumn(
    connection,
    'settings',
    'model_migrated_at',
    'model_migrated_at TEXT',
  );
  // Per-provider cost estimation is optional. Old databases get the nullable
  // column added in place; existing providers stay unset (no estimate).
  ensureColumn(
    connection,
    'model_providers',
    'pricing_json',
    'pricing_json TEXT',
  );
  // 第十四轮：最大思考预算（0 = 不限制）。旧库原地加列；首次升级时给当前
  // 20K 判分预设 qwen4-20k 一个 6000 token 的硬预算（遏制 10k+ 思考长尾），
  // 之后用户在模型中心改成 0 或其它值都不会被再次覆盖；新建库/新预设默认 0。
  const budgetColumnAdded = ensureColumn(
    connection,
    'model_profiles',
    'reasoning_budget_tokens',
    'reasoning_budget_tokens INTEGER NOT NULL DEFAULT 0',
  );
  if (budgetColumnAdded) {
    connection
      .prepare(
        "UPDATE model_profiles SET reasoning_budget_tokens = 6000 WHERE model_id = 'qwen4-35b-a3b-20k' AND reasoning_budget_tokens = 0",
      )
      .run();
  }
}
