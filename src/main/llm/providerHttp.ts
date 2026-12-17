import type { ProviderView } from '@preload/contracts';

export function buildProviderUrl(baseUrl: string, pathname: string): string {
  const normalizedPath = pathname.startsWith('/') ? pathname : `/${pathname}`;
  return `${baseUrl.replace(/\/+$/, '')}${normalizedPath}`;
}

export function buildProviderHeaders(
  provider: ProviderView,
  apiKey: string,
): Headers {
  const headers = new Headers({ accept: 'application/json' });
  if (provider.authType === 'bearer') {
    headers.set('authorization', `Bearer ${apiKey}`);
  } else if (provider.authType === 'x-api-key') {
    headers.set('x-api-key', apiKey);
  }
  return headers;
}
