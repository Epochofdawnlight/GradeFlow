import type Database from 'better-sqlite3';

/**
 * 全局设置（外观与统计口径）的增量 schema。
 * 仅创建缺失表，不改动旧表；表内按 key 存 JSON（当前使用 'global'）。
 */
export function ensureAppSettingsSchema(connection: Database.Database): void {
  connection.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}
