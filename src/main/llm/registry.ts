import { nanoid } from 'nanoid';
import type {
  ApiKeyStorage,
  LlmPricingSettings,
  ModelAuthType,
  ModelCenterNotice,
  ModelCenterState,
  ModelProfileView,
  ModelProtocol,
  ModelReasoningEffort,
  ModelRole,
  ProviderView,
  RemoteModelItem,
  RoleBindingView,
  SaveModelProfileInput,
  SaveProviderInput,
} from '@preload/contracts';
import { isLocalGatewayProvider } from './localGateway';
import { ModelRepository, type ModelDatabase } from './repository';
import type {
  BindingRecord,
  ProfileRecord,
  ProviderRecord,
} from './repository';
import { ModelGatewayError } from './errors';
import { SecretStore } from './secrets';
import type { ResolvedModelSnapshot } from './types';

export const MODEL_ROLES: readonly ModelRole[] = [
  'grader',
  'vision',
  'omr_qid',
  'rubric_assistant',
];

export const MODEL_PROTOCOLS: readonly ModelProtocol[] = [
  'openai-compatible',
  'strata',
];

export const MODEL_AUTH_TYPES: readonly ModelAuthType[] = [
  'bearer',
  'x-api-key',
  'none',
];

export const MODEL_REASONING_EFFORTS: readonly ModelReasoningEffort[] = [
  'none',
  'low',
  'medium',
  'high',
];

const API_KEY_STORAGES: readonly ApiKeyStorage[] = [
  'safeStorage',
  'plaintext',
  'none',
];

const ROLE_LABELS: Record<ModelRole, string> = {
  grader: '主判分模型',
  vision: '视觉识别 / OCR 模型',
  omr_qid: '机读与题号定位模型',
  rubric_assistant: '阅卷助手模型',
};

const PRICING_CURRENCIES = ['CNY', 'USD'] as const;
export const PRICING_MODES = ['token', 'electricity'] as const;
const PRICING_MAX_PER_MILLION = 1_000_000;
const PRICING_MAX_ELECTRICITY_PER_KWH = 1000;
const PRICING_MAX_AVERAGE_POWER_W = 100_000;

type TokenPricingKey =
  | 'inputPerMillion'
  | 'outputPerMillion'
  | 'cacheReadPerMillion'
  | 'cacheWritePerMillion'
  | 'reasoningPerMillion';

const PRICING_FIELDS: Array<{
  key: TokenPricingKey;
  label: string;
}> = [
  { key: 'inputPerMillion', label: '输入单价' },
  { key: 'outputPerMillion', label: '输出单价' },
  { key: 'cacheReadPerMillion', label: '缓存读取单价' },
  { key: 'cacheWritePerMillion', label: '缓存写入单价' },
  { key: 'reasoningPerMillion', label: '思考单价' },
];

/** `token` is the default (also for legacy rows without `mode`). */
export function getPricingMode(
  pricing: LlmPricingSettings | null | undefined,
): 'token' | 'electricity' {
  return pricing?.mode === 'electricity' ? 'electricity' : 'token';
}

/**
 * Cost estimation is optional plain configuration (never a secret). `null` or
 * `undefined` explicitly disables estimation for the provider; omitting it on
 * an update clears any previously saved price table.
 *
 * Two billing modes (round 8):
 * - `token` (default): per-million-token rates; normalizes to the legacy shape
 *   without `mode`/electricity fields so old consumers/tests stay compatible.
 * - `electricity`: local models estimated from 平均功耗(W) × 调用时长(h) ×
 *   电价(元/度). Token rates are irrelevant and normalized to 0; electricity
 *   price and average power must both be > 0.
 */
function normalizePricingInput(value: unknown): LlmPricingSettings | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (!isRecord(value)) {
    throw validationError('费用估算配置格式无效。');
  }
  const rawCurrency =
    typeof value.currency === 'string' ? value.currency.trim().toUpperCase() : '';
  const currency = (PRICING_CURRENCIES as readonly string[]).includes(rawCurrency)
    ? rawCurrency
    : '';
  if (!currency) {
    throw validationError('费用估算币种仅支持 CNY 或 USD。');
  }
  const rawMode = value.mode;
  let mode: 'token' | 'electricity' = 'token';
  if (rawMode !== undefined && rawMode !== null && rawMode !== '') {
    if (
      typeof rawMode !== 'string' ||
      !(PRICING_MODES as readonly string[]).includes(rawMode)
    ) {
      throw validationError('计费方式仅支持按 Token（token）或按电费（electricity）。');
    }
    mode = rawMode as 'token' | 'electricity';
  }
  const rates = {} as Record<TokenPricingKey, number>;
  for (const field of PRICING_FIELDS) {
    const raw = value[field.key];
    // Electricity mode does not use token rates: omitted/blank rates default
    // to 0, while any supplied value is still range-checked.
    if (
      mode === 'electricity' &&
      (raw === undefined || raw === null || raw === '')
    ) {
      rates[field.key] = 0;
      continue;
    }
    const number = typeof raw === 'number' ? raw : Number(raw);
    if (
      !Number.isFinite(number) ||
      number < 0 ||
      number > PRICING_MAX_PER_MILLION
    ) {
      throw validationError(
        `${field.label}必须是 0 到 ${PRICING_MAX_PER_MILLION} 之间的数字（每百万 Token）。`,
      );
    }
    rates[field.key] = number;
  }
  if (mode === 'electricity') {
    const rawPrice = value.electricityPerKwh;
    const price = typeof rawPrice === 'number' ? rawPrice : Number(rawPrice);
    if (
      !Number.isFinite(price) ||
      price <= 0 ||
      price > PRICING_MAX_ELECTRICITY_PER_KWH
    ) {
      throw validationError(
        `电价必须是大于 0 且不超过 ${PRICING_MAX_ELECTRICITY_PER_KWH} 的数字（元/度）。`,
      );
    }
    const rawPower = value.averagePowerW;
    const power = typeof rawPower === 'number' ? rawPower : Number(rawPower);
    if (
      !Number.isFinite(power) ||
      power <= 0 ||
      power > PRICING_MAX_AVERAGE_POWER_W
    ) {
      throw validationError(
        `平均功耗必须是大于 0 且不超过 ${PRICING_MAX_AVERAGE_POWER_W} 的数字（W）。`,
      );
    }
    return {
      currency,
      mode: 'electricity',
      inputPerMillion: 0,
      outputPerMillion: 0,
      cacheReadPerMillion: 0,
      cacheWritePerMillion: 0,
      reasoningPerMillion: 0,
      electricityPerKwh: price,
      averagePowerW: power,
    };
  }
  return {
    currency,
    // Preserve an explicitly chosen token mode (`mode: 'token'`) so the saved
    // configuration is self-describing; rows saved before round 8 stay without
    // `mode` and read as token billing.
    ...(rawMode === 'token' ? { mode: 'token' as const } : {}),
    inputPerMillion: rates.inputPerMillion,
    outputPerMillion: rates.outputPerMillion,
    cacheReadPerMillion: rates.cacheReadPerMillion,
    cacheWritePerMillion: rates.cacheWritePerMillion,
    reasoningPerMillion: rates.reasoningPerMillion,
  };
}

/**
 * Tolerant read of a persisted `pricing_json`: malformed data means unpriced.
 * A broken electricity config (missing/non-positive price or power) is treated
 * as unpriced instead of producing a misleading 0-cost estimate.
 */
export function parseProviderPricing(
  value: string | null | undefined,
): LlmPricingSettings | null {
  if (!value) {
    return null;
  }
  try {
    const parsed = JSON.parse(value);
    if (!isRecord(parsed)) {
      return null;
    }
    const currency =
      typeof parsed.currency === 'string' && parsed.currency.trim()
        ? parsed.currency.trim().toUpperCase()
        : 'CNY';
    const rate = (key: string): number => {
      const number = Number(parsed[key]);
      return Number.isFinite(number) && number >= 0 ? number : 0;
    };
    const mode = parsed.mode;
    if (mode === 'electricity') {
      const price = Number(parsed.electricityPerKwh);
      const power = Number(parsed.averagePowerW);
      if (
        !Number.isFinite(price) ||
        price <= 0 ||
        price > PRICING_MAX_ELECTRICITY_PER_KWH
      ) {
        return null;
      }
      if (
        !Number.isFinite(power) ||
        power <= 0 ||
        power > PRICING_MAX_AVERAGE_POWER_W
      ) {
        return null;
      }
      return {
        currency,
        mode: 'electricity',
        inputPerMillion: 0,
        outputPerMillion: 0,
        cacheReadPerMillion: 0,
        cacheWritePerMillion: 0,
        reasoningPerMillion: 0,
        electricityPerKwh: price,
        averagePowerW: power,
      };
    }
    if (mode !== undefined && mode !== null && mode !== '' && mode !== 'token') {
      return null;
    }
    return {
      currency,
      ...(mode === 'token' ? { mode: 'token' as const } : {}),
      inputPerMillion: rate('inputPerMillion'),
      outputPerMillion: rate('outputPerMillion'),
      cacheReadPerMillion: rate('cacheReadPerMillion'),
      cacheWritePerMillion: rate('cacheWritePerMillion'),
      reasoningPerMillion: rate('reasoningPerMillion'),
    };
  } catch {
    return null;
  }
}

export interface ModelRegistryOptions {
  idFactory?: () => string;
  now?: () => string;
}

export interface LegacyMigrationResult {
  migrated: boolean;
  warning: string | null;
}

function validationError(message: string): ModelGatewayError {
  return new ModelGatewayError('VALIDATION_FAILED', message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isModelRole(value: unknown): value is ModelRole {
  return typeof value === 'string' && (MODEL_ROLES as readonly string[]).includes(value);
}

function isModelProtocol(value: unknown): value is ModelProtocol {
  return (
    typeof value === 'string' && (MODEL_PROTOCOLS as readonly string[]).includes(value)
  );
}

function isAuthType(value: unknown): value is ModelAuthType {
  return (
    typeof value === 'string' && (MODEL_AUTH_TYPES as readonly string[]).includes(value)
  );
}

function isReasoningEffort(value: unknown): value is ModelReasoningEffort {
  return (
    typeof value === 'string' &&
    (MODEL_REASONING_EFFORTS as readonly string[]).includes(value)
  );
}

function isApiKeyStorage(value: unknown): value is ApiKeyStorage {
  return (
    typeof value === 'string' &&
    (API_KEY_STORAGES as readonly string[]).includes(value)
  );
}

export function normalizeBaseUrl(value: string): string {
  const raw = String(value ?? '').trim();
  if (!raw) {
    throw validationError('请填写模型接口 Base URL。');
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw validationError('Base URL 不是合法的地址。');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw validationError('Base URL 仅支持 http:// 或 https:// 地址。');
  }
  if (url.username || url.password) {
    throw validationError('请勿把账号或密钥写进 Base URL，应单独填写 API Key。');
  }
  if (url.search || url.hash) {
    throw validationError('Base URL 不能包含查询参数或 # 片段。');
  }

  let pathname = url.pathname.replace(/\/+$/, '');
  if (
    /(\/chat\/completions|\/messages|\/responses|\/models|\/status)$/i.test(
      pathname,
    )
  ) {
    throw validationError(
      'Base URL 只需填写到 /v1 这一级，不要填写完整接口地址（例如 /chat/completions、/models 或 /status）。',
    );
  }
  if (pathname === '/') {
    pathname = '';
  }

  return `${url.protocol}//${url.host}${pathname}`;
}

function normalizeModelsJson(value: string): RemoteModelItem[] {
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .filter(
        (item): item is Record<string, unknown> =>
          isRecord(item) && typeof item.id === 'string' && item.id.trim().length > 0,
      )
      .map((item) => ({
        id: item.id as string,
        ...(typeof item.ownedBy === 'string' ? { ownedBy: item.ownedBy } : {}),
        ...(typeof item.label === 'string' ? { label: item.label } : {}),
      }));
  } catch {
    return [];
  }
}

function normalizeExtraBodyJson(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function providerView(record: ProviderRecord): ProviderView {
  return {
    id: record.id,
    name: record.name,
    protocol: record.protocol as ModelProtocol,
    baseUrl: record.baseUrl,
    authType: record.authType as ModelAuthType,
    hasApiKey: Boolean(record.apiKeyCiphertext),
    apiKeyStorage: isApiKeyStorage(record.apiKeyStorage)
      ? record.apiKeyStorage
      : 'none',
    models: normalizeModelsJson(record.availableModelsJson),
    modelsFetchedAt: record.modelsFetchedAt,
    pricing: parseProviderPricing(record.pricingJson),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function profileView(record: ProfileRecord): ModelProfileView {
  return {
    id: record.id,
    providerId: record.providerId,
    modelId: record.modelId,
    alias: record.alias,
    contextLimit: record.contextLimit,
    defaultConcurrency: record.defaultConcurrency,
    timeoutMs: record.timeoutMs,
    supportsVision: Boolean(record.supportsVision),
    reasoningEffort: isReasoningEffort(record.reasoningEffort)
      ? record.reasoningEffort
      : 'medium',
    reasoningBudgetTokens:
      Number.isInteger(Number(record.reasoningBudgetTokens)) &&
      Number(record.reasoningBudgetTokens) >= 0
        ? Number(record.reasoningBudgetTokens)
        : 0,
    extraBody: normalizeExtraBodyJson(record.extraBodyJson),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function requireTrimmed(
  value: unknown,
  label: string,
  min = 1,
  max = 200,
): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length < min) {
    throw validationError(`${label}不能为空。`);
  }
  if (text.length > max) {
    throw validationError(`${label}不能超过 ${max} 个字符。`);
  }
  return text;
}

function requireInteger(
  value: unknown,
  label: string,
  min: number,
  max: number,
): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw validationError(`${label}必须是 ${min} 到 ${max} 之间的整数。`);
  }
  return number;
}

export class ModelRegistry {
  private readonly repository: ModelRepository;
  private readonly idFactory: () => string;
  private readonly now: () => string;
  private readonly notices: ModelCenterNotice[] = [];

  constructor(
    db: ModelDatabase,
    private readonly secrets: SecretStore,
    options: ModelRegistryOptions = {},
  ) {
    this.repository = new ModelRepository(db);
    this.idFactory = options.idFactory ?? (() => nanoid(12));
    this.now = options.now ?? (() => new Date().toISOString());
  }

  getState(): ModelCenterState {
    const providerRecords = this.repository.listProviders();
    const profileRecords = this.repository.listProfiles();
    const bindingRecords = this.repository.listBindings();
    const providers = providerRecords.map(providerView);
    const profiles = profileRecords.map(profileView);
    const explicit = new Map<string, BindingRecord>();
    for (const binding of bindingRecords) {
      explicit.set(binding.role, binding);
    }
    const graderBinding = explicit.get('grader') ?? null;
    const legacy = this.repository.getLegacySettings();

    const bindings = {} as Record<ModelRole, RoleBindingView>;
    for (const role of MODEL_ROLES) {
      const own = explicit.get(role) ?? null;
      const effectiveProfileId =
        own?.profileId ??
        (role !== 'grader' ? graderBinding?.profileId ?? null : null);
      bindings[role] = {
        role,
        profileId: own?.profileId ?? null,
        effectiveProfileId,
        updatedAt: own?.updatedAt ?? null,
      };
    }

    return {
      providers,
      profiles,
      bindings,
      secretStorageAvailable: this.secrets.isAvailable(),
      notices: [...this.notices],
      migration: {
        migrated: Boolean(legacy?.modelMigratedAt),
        migratedAt: legacy?.modelMigratedAt ?? null,
      },
    };
  }

  saveProvider(input: SaveProviderInput): ModelCenterState {
    if (!isModelProtocol(input.protocol)) {
      throw validationError('不支持的供应商协议。');
    }
    if (!isAuthType(input.authType)) {
      throw validationError('不支持的鉴权方式。');
    }
    const name = requireTrimmed(input.name, '供应商名称', 1, 80);
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    const existing = input.id ? this.repository.getProvider(input.id) : null;
    if (input.id && !existing) {
      throw new ModelGatewayError('PROVIDER_NOT_FOUND', '要修改的供应商不存在。');
    }
    if (
      this.repository
        .listProviders()
        .some((provider) => provider.name === name && provider.id !== input.id)
    ) {
      throw new ModelGatewayError(
        'PROVIDER_NAME_TAKEN',
        `已存在名为“${name}”的供应商。`,
      );
    }

    let ciphertext = existing?.apiKeyCiphertext ?? '';
    let storage: ApiKeyStorage = existing
      ? isApiKeyStorage(existing.apiKeyStorage)
        ? existing.apiKeyStorage
        : 'none'
      : 'none';
    const trimmedKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';

    if (input.clearApiKey || input.authType === 'none') {
      ciphertext = '';
      storage = 'none';
    } else if (trimmedKey) {
      const encrypted = this.secrets.encrypt(
        trimmedKey,
        Boolean(input.allowPlaintextSecret),
      );
      ciphertext = encrypted.ciphertext;
      storage = encrypted.storage;
    }

    const timestamp = this.now();
    const pricing = normalizePricingInput(input.pricing);
    const record = {
      id: existing?.id ?? this.idFactory(),
      name,
      protocol: input.protocol,
      baseUrl,
      authType: input.authType,
      apiKeyCiphertext: ciphertext,
      apiKeyStorage: storage,
      availableModelsJson: existing?.availableModelsJson ?? '[]',
      modelsFetchedAt: existing?.modelsFetchedAt ?? null,
      pricingJson: pricing ? JSON.stringify(pricing) : null,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };

    if (existing) {
      this.repository.updateProvider(existing.id, record);
    } else {
      this.repository.insertProvider(record);
    }
    return this.getState();
  }

  deleteProvider(providerId: string): ModelCenterState {
    if (!this.repository.getProvider(providerId)) {
      throw new ModelGatewayError('PROVIDER_NOT_FOUND', '要删除的供应商不存在。');
    }
    if (this.repository.listProfiles().some((profile) => profile.providerId === providerId)) {
      throw new ModelGatewayError(
        'PROVIDER_IN_USE',
        '该供应商下还有模型预设。请先删除或迁移这些预设，再删除供应商。',
      );
    }
    this.repository.deleteProvider(providerId);
    return this.getState();
  }

  saveProfile(input: SaveModelProfileInput): ModelCenterState {
    if (!this.repository.getProvider(input.providerId)) {
      throw new ModelGatewayError('PROVIDER_NOT_FOUND', '所选供应商不存在。');
    }
    if (!isReasoningEffort(input.reasoningEffort)) {
      throw validationError('思考强度只能是 none / low / medium / high。');
    }

    const alias = requireTrimmed(input.alias, '模型显示名', 1, 80);
    const modelId = requireTrimmed(input.modelId, '模型 ID', 1, 200);
    const contextLimit = requireInteger(input.contextLimit, '上下文上限', 1024, 10_000_000);
    const defaultConcurrency = requireInteger(
      input.defaultConcurrency,
      '默认并发数',
      1,
      64,
    );
    const timeoutMs = requireInteger(input.timeoutMs, '单次超时', 5000, 3_600_000);
    // 最大思考预算：0 = 不限制；未传时更新保留旧值、新建默认 0。
    const hasBudgetInput = input.reasoningBudgetTokens !== undefined;
    const parsedBudget = hasBudgetInput
      ? requireInteger(input.reasoningBudgetTokens, '最大思考预算', 0, 1_000_000)
      : 0;
    if (typeof input.supportsVision !== 'boolean') {
      throw validationError('视觉支持必须是布尔值。');
    }
    if (!isRecord(input.extraBody)) {
      throw validationError('附加请求体必须是 JSON 对象（不能是数组或 null）。');
    }

    let extraBodyJson: string;
    try {
      extraBodyJson = JSON.stringify(input.extraBody);
    } catch {
      throw validationError('附加请求体无法序列化为 JSON。');
    }
    if (extraBodyJson.length > 32_768) {
      throw validationError('附加请求体 JSON 不能超过 32KB。');
    }

    const existing = input.id ? this.repository.getProfile(input.id) : null;
    if (input.id && !existing) {
      throw new ModelGatewayError('PROFILE_NOT_FOUND', '要修改的模型预设不存在。');
    }
    if (
      this.repository
        .listProfiles()
        .some(
          (profile) =>
            profile.providerId === input.providerId &&
            profile.alias === alias &&
            profile.id !== input.id,
        )
    ) {
      throw new ModelGatewayError(
        'PROFILE_ALIAS_TAKEN',
        `该供应商下已存在显示名为“${alias}”的模型预设。`,
      );
    }

    const timestamp = this.now();
    const record = {
      id: existing?.id ?? this.idFactory(),
      providerId: input.providerId,
      modelId,
      alias,
      contextLimit,
      defaultConcurrency,
      timeoutMs,
      supportsVision: input.supportsVision,
      reasoningEffort: input.reasoningEffort,
      reasoningBudgetTokens: hasBudgetInput
        ? parsedBudget
        : (existing?.reasoningBudgetTokens ?? 0),
      extraBodyJson,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };

    if (existing) {
      this.repository.updateProfile(existing.id, record);
    } else {
      this.repository.insertProfile(record);
    }
    return this.getState();
  }

  deleteProfile(profileId: string): ModelCenterState {
    if (!this.repository.getProfile(profileId)) {
      throw new ModelGatewayError('PROFILE_NOT_FOUND', '要删除的模型预设不存在。');
    }
    const boundRole = this.repository
      .listBindings()
      .find((binding) => binding.profileId === profileId);
    if (boundRole) {
      const label =
        (MODEL_ROLES as readonly string[]).includes(boundRole.role)
          ? ROLE_LABELS[boundRole.role as ModelRole]
          : boundRole.role;
      throw new ModelGatewayError(
        'PROFILE_BOUND',
        `该预设正被“${label}”角色使用。请先解除绑定或改绑其他模型预设。`,
      );
    }
    this.repository.deleteProfile(profileId);
    return this.getState();
  }

  setRoleBinding(role: ModelRole, profileId: string | null): ModelCenterState {
    if (!isModelRole(role)) {
      throw validationError('模型角色无效。');
    }
    if (profileId === null) {
      this.repository.deleteBinding(role);
      return this.getState();
    }
    if (!this.repository.getProfile(profileId)) {
      throw new ModelGatewayError('PROFILE_NOT_FOUND', '所选模型预设不存在。');
    }
    this.repository.setBinding(role, profileId, this.now());
    return this.getState();
  }

  resolveRole(role: ModelRole): ResolvedModelSnapshot {
    if (!isModelRole(role)) {
      throw validationError('模型角色无效。');
    }

    const own = this.repository.getBinding(role);
    let effectiveRole = role;
    let binding = own;
    if (!binding && role !== 'grader') {
      binding = this.repository.getBinding('grader');
      effectiveRole = 'grader';
    }
    // 智能兜底：用户已在任一功能旁选过模型（或模型中心已有可用预设）时自动回退，
    // 不再因为旧版“主判分”未单独绑定而卡住身份识别/手写表等独立流程。
    if (!binding) {
      const fallbackRoles: ModelRole[] =
        role === 'vision' || role === 'omr_qid'
          ? ['vision', 'omr_qid', 'grader', 'rubric_assistant']
          : ['grader', 'rubric_assistant', 'vision', 'omr_qid'];
      for (const candidateRole of fallbackRoles) {
        if (candidateRole === role) continue;
        const candidateBinding = this.repository.getBinding(candidateRole);
        if (candidateBinding) {
          binding = candidateBinding;
          effectiveRole = candidateRole;
          break;
        }
      }
    }
    if (!binding) {
      const profiles = this.repository.listProfiles();
      const needsVision = role === 'vision' || role === 'omr_qid';
      const picked =
        (needsVision ? profiles.find((p) => p.supportsVision) : null) ??
        profiles[0] ??
        null;
      if (picked) {
        const provider = this.repository.getProvider(picked.providerId);
        if (provider) {
          return this.buildSnapshot(role, role, picked, provider);
        }
      }
      throw new ModelGatewayError(
        'MODEL_ROLE_UNBOUND',
        `尚未配置“${ROLE_LABELS[role]}”。请先在「模型中心 → 模型与预设」添加供应商与模型预设，并在当前功能旁直接选用。`,
      );
    }
    return this.resolveSnapshotForBinding(role, effectiveRole, binding);
  }

  resolveProfile(profileId: string): ResolvedModelSnapshot {
    const profile = this.repository.getProfile(profileId);
    if (!profile) {
      throw new ModelGatewayError('PROFILE_NOT_FOUND', '模型预设不存在。');
    }
    const provider = this.repository.getProvider(profile.providerId);
    if (!provider) {
      throw new ModelGatewayError('PROVIDER_NOT_FOUND', '模型预设对应的供应商不存在。');
    }
    return this.buildSnapshot('grader', 'grader', profile, provider);
  }

  resolveProvider(
    providerId: string,
  ): { provider: ProviderView; apiKey: string } {
    const record = this.repository.getProvider(providerId);
    if (!record) {
      throw new ModelGatewayError('PROVIDER_NOT_FOUND', '供应商不存在。');
    }
    return {
      provider: providerView(record),
      apiKey: this.decryptProviderKey(record),
    };
  }

  listStrataProviderConfigs(): Array<{ provider: ProviderView; apiKey: string }> {
    return this.repository
      .listProviders()
      .filter((record) => isLocalGatewayProvider(record))
      .map((record) => ({
        provider: providerView(record),
        apiKey: this.decryptProviderKey(record),
      }));
  }

  cacheProviderModels(
    providerId: string,
    models: RemoteModelItem[],
    fetchedAt: string,
  ): ModelCenterState {
    const provider = this.repository.getProvider(providerId);
    if (!provider) {
      throw new ModelGatewayError('PROVIDER_NOT_FOUND', '供应商不存在。');
    }
    const normalized = models
      .filter((item) => item && typeof item.id === 'string' && item.id.trim())
      .map((item) => ({
        id: item.id.trim(),
        ...(item.ownedBy ? { ownedBy: item.ownedBy } : {}),
        ...(item.label ? { label: item.label } : {}),
      }));
    this.repository.updateProvider(providerId, {
      availableModelsJson: JSON.stringify(normalized),
      modelsFetchedAt: fetchedAt,
      updatedAt: this.now(),
    });
    return this.getState();
  }

  migrateLegacySettings(): LegacyMigrationResult {
    const legacy = this.repository.getLegacySettings();
    if (!legacy || legacy.modelMigratedAt) {
      // A completed migration no longer needs the old plaintext key. Clean up
      // rows migrated by earlier builds as well.
      if (legacy?.apiKey) {
        this.repository.clearLegacySecret();
      }
      return { migrated: false, warning: null };
    }

    const timestamp = this.now();
    try {
      if (this.repository.listProviders().length > 0) {
        this.repository.markLegacyMigrationAttempted(timestamp);
        this.repository.clearLegacySecret();
        return { migrated: true, warning: null };
      }

      const baseUrl = String(legacy.baseUrl ?? '').trim();
      const model = String(legacy.model ?? '').trim();
      if (!baseUrl || !model) {
        this.repository.markLegacyMigrationAttempted(timestamp);
        this.repository.clearLegacySecret();
        return { migrated: true, warning: null };
      }

      let warning: string | null = null;
      const providerInput: SaveProviderInput = {
        name: '旧设置迁移',
        protocol: 'openai-compatible',
        baseUrl,
        authType: 'bearer',
      };
      const legacyKey = String(legacy.apiKey ?? '').trim();
      if (legacyKey) {
        try {
          this.saveProvider({ ...providerInput, apiKey: legacyKey });
        } catch (error) {
          if (
            error instanceof ModelGatewayError &&
            error.code === 'SECRET_STORAGE_UNAVAILABLE'
          ) {
            warning =
              '旧设置中的 API Key 未能迁移：系统安全存储不可用。请在模型中心重新填写。';
            this.notices.push({
              code: 'SECRET_STORAGE_UNAVAILABLE',
              message: warning,
            });
            this.saveProvider(providerInput);
          } else {
            throw error;
          }
        }
      } else {
        this.saveProvider(providerInput);
      }

      const stateAfterProvider = this.getState();
      const provider = stateAfterProvider.providers.find(
        (item) => item.name === '旧设置迁移',
      );
      if (!provider) {
        throw validationError('旧设置迁移未能创建供应商。');
      }

      const timeoutMs =
        Number.isFinite(Number(legacy.timeoutMs)) &&
        Number(legacy.timeoutMs) >= 5000 &&
        Number(legacy.timeoutMs) <= 3_600_000
          ? Math.floor(Number(legacy.timeoutMs))
          : 180000;
      const reasoningEffort: ModelReasoningEffort = isReasoningEffort(
        legacy.reasoningEffort,
      )
        ? legacy.reasoningEffort
        : 'medium';

      this.saveProfile({
        providerId: provider.id,
        modelId: model,
        alias: model.slice(0, 80),
        contextLimit: 131072,
        defaultConcurrency: 2,
        timeoutMs,
        supportsVision: false,
        reasoningEffort,
        extraBody: {},
      });
      const profile = this.getState().profiles.find(
        (item) => item.providerId === provider.id,
      );
      if (!profile) {
        throw validationError('旧设置迁移未能创建模型预设。');
      }
      for (const role of MODEL_ROLES) {
        this.setRoleBinding(role, profile.id);
      }
      this.repository.markLegacyMigrationAttempted(timestamp);
      this.repository.clearLegacySecret();
      return { migrated: true, warning };
    } catch (error) {
      this.repository.markLegacyMigrationAttempted(timestamp);
      const message =
        error instanceof Error ? error.message : '旧设置迁移失败，请手动配置模型。';
      this.notices.push({ code: 'LEGACY_MIGRATION_FAILED', message });
      return { migrated: false, warning: message };
    }
  }

  private resolveSnapshotForBinding(
    role: ModelRole,
    effectiveRole: ModelRole,
    binding: BindingRecord,
  ): ResolvedModelSnapshot {
    const profile = this.repository.getProfile(binding.profileId);
    if (!profile) {
      throw new ModelGatewayError('PROFILE_NOT_FOUND', '绑定角色引用的模型预设不存在。');
    }
    const provider = this.repository.getProvider(profile.providerId);
    if (!provider) {
      throw new ModelGatewayError('PROVIDER_NOT_FOUND', '模型预设对应的供应商不存在。');
    }
    return this.buildSnapshot(role, effectiveRole, profile, provider);
  }

  private buildSnapshot(
    role: ModelRole,
    effectiveRole: ModelRole,
    profileRecord: ProfileRecord,
    providerRecord: ProviderRecord,
  ): ResolvedModelSnapshot {
    const provider = providerView(providerRecord);
    const profile = profileView(profileRecord);
    const apiKey = this.decryptProviderKey(providerRecord);

    Object.freeze(profile.extraBody);
    Object.freeze(profile);
    Object.freeze(provider.models);
    Object.freeze(provider);
    return Object.freeze({
      role,
      effectiveRole,
      profile,
      provider,
      apiKey,
    });
  }

  private decryptProviderKey(provider: ProviderRecord): string {
    if (provider.authType === 'none') {
      return '';
    }
    const storage = isApiKeyStorage(provider.apiKeyStorage)
      ? provider.apiKeyStorage
      : 'none';
    const key = this.secrets.decrypt(provider.apiKeyCiphertext, storage);
    if (!key) {
      throw new ModelGatewayError(
        'MODEL_KEY_MISSING',
        `供应商“${provider.name}”还没有可用的 API Key，请到模型中心补全。`,
      );
    }
    return key;
  }
}
