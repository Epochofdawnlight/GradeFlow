import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { ensureModelSchema } from '@main/database/modelSchema';
import { ModelRegistry } from '@main/llm/registry';
import { ModelGatewayError } from '@main/llm/errors';
import { SecretStore } from '@main/llm/secrets';
import {
  FakeSafeStorage,
  createModelTestContext,
  insertLegacySettings,
} from './model-test-helpers';

function createRegistry(options: { safeStorage?: boolean; legacy?: boolean } = {}) {
  const context = createModelTestContext();
  const safeStorage = new FakeSafeStorage();
  if (options.safeStorage === false) {
    safeStorage.available = false;
  }
  let sequence = 0;
  const registry = new ModelRegistry(context.db, new SecretStore(safeStorage), {
    idFactory: () => `id-${++sequence}`,
    now: () => '2026-12-15T12:00:00.000Z',
  });
  if (options.legacy) {
    insertLegacySettings(context.connection, {});
  }
  return { ...context, registry, safeStorage };
}

function saveLocalProvider(registry: ModelRegistry) {
  return registry.saveProvider({
    name: '本机 Strata',
    protocol: 'strata',
    baseUrl: 'http://127.0.0.1:8080/v1/',
    authType: 'bearer',
    apiKey: 'sk-secret-value',
  });
}

function saveProfile(registry: ModelRegistry, providerId: string, alias = '主判分') {
  return registry.saveProfile({
    providerId,
    modelId: 'qwen3.8-flash-next-iq3_s',
    alias,
    contextLimit: 32768,
    defaultConcurrency: 2,
    timeoutMs: 180000,
    supportsVision: false,
    reasoningEffort: 'none',
    extraBody: { temperature: 0.1 },
  });
}

describe('ModelRegistry', () => {
  it('normalizes provider URLs, encrypts keys and never exposes the key in state', () => {
    const { registry, connection } = createRegistry();
    const state = saveLocalProvider(registry);

    expect(state.providers).toHaveLength(1);
    expect(state.providers[0]).toMatchObject({
      name: '本机 Strata',
      protocol: 'strata',
      baseUrl: 'http://127.0.0.1:8080/v1',
      authType: 'bearer',
      hasApiKey: true,
      apiKeyStorage: 'safeStorage',
    });
    expect(JSON.stringify(state)).not.toContain('sk-secret-value');

    const row = connection
      .prepare('SELECT api_key_ciphertext, api_key_storage FROM model_providers')
      .get() as { api_key_ciphertext: string; api_key_storage: string };
    expect(row.api_key_storage).toBe('safeStorage');
    expect(row.api_key_ciphertext).not.toContain('sk-secret-value');
  });

  it('rejects full chat endpoint suffixes and non-http URLs', () => {
    const { registry } = createRegistry();
    const base = {
      name: 'bad',
      protocol: 'openai-compatible' as const,
      authType: 'bearer' as const,
    };

    for (const baseUrl of [
      'http://127.0.0.1:8080/v1/chat/completions',
      'http://127.0.0.1:8080/v1/messages',
      'http://127.0.0.1:8080/v1/responses',
      'http://127.0.0.1:8080/v1/models',
      'http://127.0.0.1:8080/v1/status',
      'ftp://127.0.0.1/v1',
      'http://127.0.0.1:8080/v1?x=1',
      'http://127.0.0.1:8080/v1#x',
    ]) {
      try {
        registry.saveProvider({ ...base, baseUrl });
        throw new Error(`should reject ${baseUrl}`);
      } catch (error) {
        expect(error).toBeInstanceOf(ModelGatewayError);
        expect((error as ModelGatewayError).code).toBe('VALIDATION_FAILED');
      }
    }
  });

  it('saves multiple profile cards for the same model and stores extraBody as an object', () => {
    const { registry, connection } = createRegistry();
    const providerId = saveLocalProvider(registry).providers[0].id;
    let state = saveProfile(registry, providerId, '快速判分');
    state = saveProfile(registry, providerId, '严谨判分');

    expect(state.profiles).toHaveLength(2);
    expect(state.profiles[0].extraBody).toEqual({ temperature: 0.1 });
    const row = connection
      .prepare('SELECT extra_body_json, reasoning_effort FROM model_profiles LIMIT 1')
      .get() as any;
    expect(JSON.parse(row.extra_body_json)).toEqual({ temperature: 0.1 });
    expect(row.reasoning_effort).toBe('none');
  });

  it('persists reasoning_budget_tokens, preserves it on partial update and rejects negatives', () => {
    const { registry, connection } = createRegistry();
    const providerId = saveLocalProvider(registry).providers[0].id;
    const state = registry.saveProfile({
      providerId,
      modelId: 'qwen4-35b-a3b-20k',
      alias: 'qwen4-20k',
      contextLimit: 20480,
      defaultConcurrency: 2,
      timeoutMs: 600000,
      supportsVision: true,
      reasoningEffort: 'low',
      reasoningBudgetTokens: 6000,
      extraBody: {},
    });
    expect(state.profiles[0].reasoningBudgetTokens).toBe(6000);
    const row = connection
      .prepare('SELECT reasoning_budget_tokens FROM model_profiles LIMIT 1')
      .get() as any;
    expect(row.reasoning_budget_tokens).toBe(6000);

    // 旧前端/旧测试不传该字段时保留旧值，不清零
    const updated = registry.saveProfile({
      id: state.profiles[0].id,
      providerId,
      modelId: 'qwen4-35b-a3b-20k',
      alias: 'qwen4-20k',
      contextLimit: 20480,
      defaultConcurrency: 2,
      timeoutMs: 600000,
      supportsVision: true,
      reasoningEffort: 'low',
      extraBody: {},
    });
    expect(updated.profiles[0].reasoningBudgetTokens).toBe(6000);

    try {
      registry.saveProfile({
        providerId,
        modelId: 'qwen4-35b-a3b-20k',
        alias: '非法预算',
        contextLimit: 20480,
        defaultConcurrency: 2,
        timeoutMs: 600000,
        supportsVision: true,
        reasoningEffort: 'low',
        reasoningBudgetTokens: -1,
        extraBody: {},
      });
      throw new Error('expected validation failure');
    } catch (error) {
      expect(error).toBeInstanceOf(ModelGatewayError);
      expect((error as ModelGatewayError).code).toBe('VALIDATION_FAILED');
    }
  });

  it('旧库升级：加 reasoning_budget_tokens 列时只给 qwen4-20k 预设一次 6000 默认；用户改 0 后重启不覆盖', () => {
    const connection = new Database(':memory:');
    connection.exec(`
      CREATE TABLE model_profiles (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        alias TEXT NOT NULL,
        context_limit INTEGER NOT NULL,
        default_concurrency INTEGER NOT NULL,
        timeout_ms INTEGER NOT NULL,
        supports_vision INTEGER NOT NULL DEFAULT 0,
        reasoning_effort TEXT NOT NULL,
        extra_body_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    const insert = connection.prepare(
      `INSERT INTO model_profiles (id, provider_id, model_id, alias, context_limit, default_concurrency, timeout_ms, supports_vision, reasoning_effort, extra_body_json, created_at, updated_at)
       VALUES (?, 'p', ?, ?, 20480, 4, 600000, 1, 'low', '{}', 't', 't')`,
    );
    insert.run('qwen20', 'qwen4-35b-a3b-20k', 'qwen4-20k');
    insert.run('cloud', 'qwen3.8-max-0902', 'qwen3.8-max');
    insert.run('qwen4big', 'qwen4-35b-a3b', 'qwen4-35b');

    ensureModelSchema(connection);
    const rows = connection
      .prepare('SELECT id, reasoning_budget_tokens FROM model_profiles ORDER BY id')
      .all() as Array<{ id: string; reasoning_budget_tokens: number }>;
    expect(rows.find((r) => r.id === 'qwen20')?.reasoning_budget_tokens).toBe(6000);
    expect(rows.find((r) => r.id === 'cloud')?.reasoning_budget_tokens).toBe(0);
    expect(rows.find((r) => r.id === 'qwen4big')?.reasoning_budget_tokens).toBe(0);

    // 用户主动改成 0 后，后续启动（列已存在）不得再覆盖。
    connection.prepare("UPDATE model_profiles SET reasoning_budget_tokens = 0 WHERE id = 'qwen20'").run();
    ensureModelSchema(connection);
    const after = connection
      .prepare("SELECT reasoning_budget_tokens FROM model_profiles WHERE id = 'qwen20'")
      .get() as { reasoning_budget_tokens: number };
    expect(after.reasoning_budget_tokens).toBe(0);
  });

  it('rejects duplicate profile aliases and non-object extraBody', () => {
    const { registry } = createRegistry();
    const providerId = saveLocalProvider(registry).providers[0].id;
    saveProfile(registry, providerId, '同名');

    expect(() => saveProfile(registry, providerId, '同名')).toThrowError(ModelGatewayError);
    try {
      saveProfile(registry, providerId, '同名2');
    } catch (error) {
      expect((error as ModelGatewayError).code).toBe('PROFILE_ALIAS_TAKEN');
    }

    try {
      registry.saveProfile({
        providerId,
        modelId: 'model',
        alias: '非法附加体',
        contextLimit: 32768,
        defaultConcurrency: 2,
        timeoutMs: 180000,
        supportsVision: false,
        reasoningEffort: 'low',
        extraBody: [] as unknown as Record<string, unknown>,
      });
    } catch (error) {
      expect((error as ModelGatewayError).code).toBe('VALIDATION_FAILED');
    }
  });

  it('resolves explicit roles and falls back unbound slots to grader', () => {
    const { registry } = createRegistry();
    const providerId = saveLocalProvider(registry).providers[0].id;
    const graderProfile = saveProfile(registry, providerId, '主判分').profiles[0];
    const visionProfile = saveProfile(registry, providerId, '视觉').profiles[1];

    expect(() => registry.resolveRole('grader')).toThrowError(ModelGatewayError);
    registry.setRoleBinding('grader', graderProfile.id);
    expect(registry.resolveRole('vision')).toMatchObject({
      role: 'vision',
      effectiveRole: 'grader',
      profile: { id: graderProfile.id },
    });

    registry.setRoleBinding('vision', visionProfile.id);
    expect(registry.resolveRole('vision')).toMatchObject({
      role: 'vision',
      effectiveRole: 'vision',
      profile: { id: visionProfile.id },
    });

    const state = registry.setRoleBinding('vision', null);
    expect(state.bindings.vision).toMatchObject({
      profileId: null,
      effectiveProfileId: graderProfile.id,
    });
    expect(registry.resolveRole('vision').effectiveRole).toBe('grader');
  });

  it('freezes a resolved snapshot so later role switching cannot change an in-flight job', () => {
    const { registry } = createRegistry();
    const providerId = saveLocalProvider(registry).providers[0].id;
    const first = saveProfile(registry, providerId, '第一版').profiles[0];
    const second = saveProfile(registry, providerId, '第二版').profiles[1];
    registry.setRoleBinding('grader', first.id);
    const snapshot = registry.resolveRole('grader');

    registry.setRoleBinding('grader', second.id);

    expect(snapshot.profile.id).toBe(first.id);
    expect(snapshot.profile.alias).toBe('第一版');
    expect(registry.resolveRole('grader').profile.id).toBe(second.id);
  });

  it('requires a key before resolving a provider that needs authentication', () => {
    const { registry } = createRegistry();
    const state = registry.saveProvider({
      name: '无密钥',
      protocol: 'strata',
      baseUrl: 'http://127.0.0.1:8080/v1',
      authType: 'bearer',
    });
    const providerId = state.providers[0].id;
    const profile = saveProfile(registry, providerId).profiles[0];
    registry.setRoleBinding('grader', profile.id);

    expect(() => registry.resolveRole('grader')).toThrowError(ModelGatewayError);
    try {
      registry.resolveRole('grader');
    } catch (error) {
      expect((error as ModelGatewayError).code).toBe('MODEL_KEY_MISSING');
    }
  });

  it('blocks deleting a provider with profiles and a profile bound to a role', () => {
    const { registry } = createRegistry();
    const providerId = saveLocalProvider(registry).providers[0].id;
    const profile = saveProfile(registry, providerId).profiles[0];
    registry.setRoleBinding('grader', profile.id);

    expect(() => registry.deleteProvider(providerId)).toThrowError(ModelGatewayError);
    try {
      registry.deleteProvider(providerId);
    } catch (error) {
      expect((error as ModelGatewayError).code).toBe('PROVIDER_IN_USE');
    }
    try {
      registry.deleteProfile(profile.id);
    } catch (error) {
      expect((error as ModelGatewayError).code).toBe('PROFILE_BOUND');
    }

    const unusedProfile = saveProfile(registry, providerId, '未绑定').profiles[1];
    const afterProfileDelete = registry.deleteProfile(unusedProfile.id);
    expect(afterProfileDelete.profiles).toHaveLength(1);
  });

  it('migrates legacy settings once and binds all four roles', () => {
    const { registry, connection } = createRegistry({ legacy: true });
    const result = registry.migrateLegacySettings();
    const state = registry.getState();

    expect(result.migrated).toBe(true);
    expect(state.providers).toHaveLength(1);
    expect(state.providers[0]).toMatchObject({
      name: '旧设置迁移',
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:8080/v1',
      hasApiKey: true,
    });
    expect(state.profiles).toHaveLength(1);
    expect(state.profiles[0]).toMatchObject({
      modelId: 'legacy-model',
      alias: 'legacy-model',
      defaultConcurrency: 2,
      timeoutMs: 180000,
      reasoningEffort: 'medium',
    });
    expect(state.bindings.grader.profileId).toBe(state.profiles[0].id);
    for (const role of ['vision', 'omr_qid', 'rubric_assistant'] as const) {
      expect(state.bindings[role].effectiveProfileId).toBe(state.profiles[0].id);
    }
    expect(state.migration.migrated).toBe(true);

    const legacySecret = connection
      .prepare('SELECT api_key_encrypted FROM settings WHERE id = 1')
      .get() as { api_key_encrypted: string };
    expect(legacySecret.api_key_encrypted).toBe('');

    const second = registry.migrateLegacySettings();
    expect(second.migrated).toBe(false);
    expect(registry.getState().providers).toHaveLength(1);
  });

  it('does not migrate an empty legacy config and marks it attempted', () => {
    const { registry, connection } = createRegistry();
    insertLegacySettings(connection, { baseUrl: '', model: '', apiKey: '' });

    const result = registry.migrateLegacySettings();
    const state = registry.getState();

    expect(result.migrated).toBe(true);
    expect(state.providers).toHaveLength(0);
    expect(state.migration.migrated).toBe(true);
  });

  it('migrates without writing plaintext when safeStorage is unavailable', () => {
    const { registry, connection } = createRegistry({
      safeStorage: false,
      legacy: true,
    });
    const result = registry.migrateLegacySettings();
    const state = registry.getState();

    expect(result.migrated).toBe(true);
    expect(state.providers).toHaveLength(1);
    expect(state.providers[0].hasApiKey).toBe(false);
    expect(state.providers[0].apiKeyStorage).toBe('none');
    expect(state.notices.some((notice) => notice.code === 'SECRET_STORAGE_UNAVAILABLE')).toBe(true);
    const row = connection.prepare('SELECT api_key_ciphertext FROM model_providers').get() as any;
    expect(row.api_key_ciphertext).toBe('');
  });
});
