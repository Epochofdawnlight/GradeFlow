import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '@main/database/schema';
import { ensureModelSchema } from '@main/database/modelSchema';

export const LEGACY_SETTINGS_DDL = `
CREATE TABLE settings (
  id INTEGER PRIMARY KEY,
  base_url TEXT NOT NULL,
  model TEXT NOT NULL,
  api_key_encrypted TEXT NOT NULL,
  timeout_ms INTEGER NOT NULL,
  reasoning_effort TEXT NOT NULL,
  answer_generation_temperature REAL NOT NULL DEFAULT 0.2,
  grading_temperature REAL NOT NULL DEFAULT 0,
  pricing_input_per_million REAL NOT NULL DEFAULT 2,
  pricing_output_per_million REAL NOT NULL DEFAULT 12,
  pricing_cache_read_per_million REAL NOT NULL DEFAULT 0.2,
  pricing_cache_write_per_million REAL NOT NULL DEFAULT 0,
  pricing_reasoning_per_million REAL NOT NULL DEFAULT 0,
  pricing_currency TEXT NOT NULL DEFAULT 'USD',
  storage_mode TEXT NOT NULL
);
`;

export class FakeSafeStorage {
  available = true;
  encryptString(value: string): Buffer {
    if (!this.available) {
      throw new Error('encryption unavailable');
    }
    return Buffer.from(`safe:${value}`, 'utf8');
  }

  decryptString(value: Buffer): string {
    const text = value.toString('utf8');
    if (!text.startsWith('safe:')) {
      throw new Error('bad ciphertext');
    }
    return text.slice(5);
  }

  isEncryptionAvailable(): boolean {
    return this.available;
  }
}

export function createModelTestContext(options: { legacySettings?: boolean } = {}) {
  const connection = new Database(':memory:');
  connection.pragma('foreign_keys = ON');
  connection.exec(LEGACY_SETTINGS_DDL);
  ensureModelSchema(connection);
  const db = drizzle(connection, { schema });
  return { connection, db, schema };
}

export function insertLegacySettings(
  connection: Database.Database,
  values: Partial<{
    baseUrl: string;
    model: string;
    apiKey: string;
    timeoutMs: number;
    reasoningEffort: string;
  }>,
): void {
  connection
    .prepare(
      `INSERT INTO settings (id, base_url, model, api_key_encrypted, timeout_ms, reasoning_effort, storage_mode)
       VALUES (1, ?, ?, ?, ?, ?, 'plainText')`,
    )
    .run(
      values.baseUrl ?? 'http://127.0.0.1:8080/v1',
      values.model ?? 'legacy-model',
      values.apiKey ?? 'legacy-secret',
      values.timeoutMs ?? 180000,
      values.reasoningEffort ?? 'medium',
    );
}
