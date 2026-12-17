import type {
  ModelProfileView,
  ModelProtocol,
  ModelRole,
  ProviderView,
} from '@preload/contracts';

export const MODEL_ROLE_META: Record<
  ModelRole,
  { label: string; description: string }
> = {
  grader: {
    label: '主判分',
    description: '负责主观题、复评与总评的主模型',
  },
  vision: {
    label: '视觉识别 / OCR',
    description: '区域文字识别、身份区识别与图形题视觉',
  },
  omr_qid: {
    label: '机读与题号定位',
    description: '机读分区、手写答案表与题号自动识别',
  },
  rubric_assistant: {
    label: '阅卷助手',
    description: '评分细则、参考答案、阅卷助手对话与长期记忆',
  },
};

export const MODEL_ROLE_ORDER: ModelRole[] = [
  'grader',
  'vision',
  'omr_qid',
  'rubric_assistant',
];

/** 供应商格式只支持 OpenAI 兼容；本地 Strata 网关同样按 OpenAI 格式接入。 */
export const MODEL_PROTOCOL_LABELS: Record<ModelProtocol, string> = {
  'openai-compatible': 'OpenAI 兼容',
  strata: 'OpenAI 兼容',
};

const LOCAL_GATEWAY_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
  '0.0.0.0',
]);

/** 本机地址（localhost / 127.0.0.1 / ::1）自动视为本地网关。 */
export function isLocalGatewayBaseUrl(baseUrl: string): boolean {
  const raw = String(baseUrl ?? '').trim();
  if (!raw) {
    return false;
  }
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return false;
    }
    return LOCAL_GATEWAY_HOSTS.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * 是否按本机网关展示状态：新供应商不再选择协议，靠本机地址自动识别；
 * 旧数据里 protocol === 'strata' 的供应商继续兼容。
 */
export function isLocalGatewayProvider(
  provider: Pick<ProviderView, 'baseUrl' | 'protocol'>,
): boolean {
  return (
    provider.protocol === 'strata' || isLocalGatewayBaseUrl(provider.baseUrl)
  );
}

export const MODEL_AUTH_LABELS = {
  bearer: 'Bearer 鉴权',
  'x-api-key': 'x-api-key 鉴权',
  none: '无需鉴权',
} as const;

export const MODEL_REASONING_OPTIONS = [
  { label: '关闭思考（none）', value: 'none' },
  { label: '低（low）', value: 'low' },
  { label: '中（medium）', value: 'medium' },
  { label: '高（high）', value: 'high' },
];

export const FOLLOW_PRIMARY_VALUE = '__follow_primary__';
export const UNBOUND_VALUE = '__unbound__';

export function roleBindingSelectValue(
  role: ModelRole,
  profileId: string | null,
): string {
  if (profileId) {
    return profileId;
  }
  return role === 'grader' ? UNBOUND_VALUE : FOLLOW_PRIMARY_VALUE;
}

export function roleSelectOptions(
  providers: ProviderView[],
  profiles: ModelProfileView[],
  role: ModelRole,
) {
  const options: any[] = [];
  if (role === 'grader') {
    options.push({ label: '未绑定', value: UNBOUND_VALUE });
  } else {
    options.push({ label: '跟随主判分', value: FOLLOW_PRIMARY_VALUE });
  }
  for (const provider of providers) {
    const children = profiles
      .filter((profile) => profile.providerId === provider.id)
      .map((profile) => ({
        label: `${profile.alias} · ${profile.modelId}`,
        value: profile.id,
      }));
    if (children.length) {
      options.push({
        type: 'group',
        label: provider.name,
        key: provider.id,
        children,
      });
    }
  }
  return options;
}

export function profileBindingRoles(
  profileId: string,
  bindings: Record<ModelRole, { profileId: string | null }> | null,
): ModelRole[] {
  if (!bindings) {
    return [];
  }
  return MODEL_ROLE_ORDER.filter(
    (role) => bindings[role]?.profileId === profileId,
  );
}
