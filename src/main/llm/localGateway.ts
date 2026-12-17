const LOCAL_GATEWAY_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
  '0.0.0.0',
]);

/**
 * 是否本机网关地址。
 * 本地 Strata 网关本质上就是 OpenAI 兼容接口：不再要求用户选择协议，
 * 只要 Base URL 指向本机（localhost / 127.0.0.1 / ::1），就自动探测 /status。
 */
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

/** 兼容旧数据：protocol === 'strata' 的供应商仍按本机网关处理。 */
export function isLocalGatewayProvider(provider: {
  baseUrl: string;
  protocol: string;
}): boolean {
  return (
    provider.protocol === 'strata' || isLocalGatewayBaseUrl(provider.baseUrl)
  );
}
