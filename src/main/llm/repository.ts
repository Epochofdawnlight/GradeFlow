import { eq } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import {
  modelProfilesTable,
  modelProvidersTable,
  modelRoleBindingsTable,
  settingsTable,
} from '@main/database/schema';
import type * as schema from '@main/database/schema';
import type { LegacySettingsRecord } from './types';

export type ModelDatabase = BetterSQLite3Database<typeof schema>;
export type ProviderRecord = typeof modelProvidersTable.$inferSelect;
export type ProfileRecord = typeof modelProfilesTable.$inferSelect;
export type BindingRecord = typeof modelRoleBindingsTable.$inferSelect;

export type ProviderInsert = typeof modelProvidersTable.$inferInsert;
export type ProfileInsert = typeof modelProfilesTable.$inferInsert;

export class ModelRepository {
  constructor(private readonly db: ModelDatabase) {}

  listProviders(): ProviderRecord[] {
    return this.db.select().from(modelProvidersTable).all();
  }

  getProvider(id: string): ProviderRecord | null {
    return (
      this.db
        .select()
        .from(modelProvidersTable)
        .where(eq(modelProvidersTable.id, id))
        .get() ?? null
    );
  }

  insertProvider(values: ProviderInsert): void {
    this.db.insert(modelProvidersTable).values(values).run();
  }

  updateProvider(id: string, patch: Partial<ProviderInsert>): void {
    const { id: _ignored, ...rest } = patch;
    this.db
      .update(modelProvidersTable)
      .set(rest)
      .where(eq(modelProvidersTable.id, id))
      .run();
  }

  deleteProvider(id: string): void {
    this.db
      .delete(modelProvidersTable)
      .where(eq(modelProvidersTable.id, id))
      .run();
  }

  listProfiles(): ProfileRecord[] {
    return this.db.select().from(modelProfilesTable).all();
  }

  getProfile(id: string): ProfileRecord | null {
    return (
      this.db
        .select()
        .from(modelProfilesTable)
        .where(eq(modelProfilesTable.id, id))
        .get() ?? null
    );
  }

  insertProfile(values: ProfileInsert): void {
    this.db.insert(modelProfilesTable).values(values).run();
  }

  updateProfile(id: string, patch: Partial<ProfileInsert>): void {
    const { id: _ignored, ...rest } = patch;
    this.db
      .update(modelProfilesTable)
      .set(rest)
      .where(eq(modelProfilesTable.id, id))
      .run();
  }

  deleteProfile(id: string): void {
    this.db
      .delete(modelProfilesTable)
      .where(eq(modelProfilesTable.id, id))
      .run();
  }

  listBindings(): BindingRecord[] {
    return this.db.select().from(modelRoleBindingsTable).all();
  }

  getBinding(role: string): BindingRecord | null {
    return (
      this.db
        .select()
        .from(modelRoleBindingsTable)
        .where(eq(modelRoleBindingsTable.role, role))
        .get() ?? null
    );
  }

  setBinding(role: string, profileId: string, updatedAt: string): void {
    this.db
      .insert(modelRoleBindingsTable)
      .values({ role, profileId, updatedAt })
      .onConflictDoUpdate({
        target: modelRoleBindingsTable.role,
        set: { profileId, updatedAt },
      })
      .run();
  }

  deleteBinding(role: string): void {
    this.db
      .delete(modelRoleBindingsTable)
      .where(eq(modelRoleBindingsTable.role, role))
      .run();
  }

  getLegacySettings(): LegacySettingsRecord | null {
    const row = this.db
      .select({
        baseUrl: settingsTable.baseUrl,
        model: settingsTable.model,
        apiKey: settingsTable.apiKeyEncrypted,
        timeoutMs: settingsTable.timeoutMs,
        reasoningEffort: settingsTable.reasoningEffort,
        modelMigratedAt: settingsTable.modelMigratedAt,
      })
      .from(settingsTable)
      .where(eq(settingsTable.id, 1))
      .get();

    if (!row) {
      return null;
    }

    return {
      baseUrl: row.baseUrl,
      model: row.model,
      apiKey: row.apiKey,
      timeoutMs: row.timeoutMs,
      reasoningEffort: row.reasoningEffort,
      modelMigratedAt: row.modelMigratedAt ?? null,
    };
  }

  markLegacyMigrationAttempted(at: string): void {
    this.db
      .update(settingsTable)
      .set({ modelMigratedAt: at })
      .where(eq(settingsTable.id, 1))
      .run();
  }

  /** Remove the old plaintext API key once the legacy config is no longer used. */
  clearLegacySecret(): void {
    this.db
      .update(settingsTable)
      .set({ apiKeyEncrypted: '' })
      .where(eq(settingsTable.id, 1))
      .run();
  }
}
