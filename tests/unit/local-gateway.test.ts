import { describe, expect, it } from 'vitest';
import {
  isLocalGatewayBaseUrl,
  isLocalGatewayProvider,
} from '@main/llm/localGateway';

describe('local gateway detection (OpenAI-compatible, no protocol choice)', () => {
  it('recognises localhost / loopback base URLs', () => {
    expect(isLocalGatewayBaseUrl('http://127.0.0.1:8080/v1')).toBe(true);
    expect(isLocalGatewayBaseUrl('http://localhost:11434/v1')).toBe(true);
    expect(isLocalGatewayBaseUrl('https://localhost:8443/v1')).toBe(true);
    expect(isLocalGatewayBaseUrl('http://[::1]:8080/v1')).toBe(true);
    expect(isLocalGatewayBaseUrl('http://0.0.0.0:8080/v1')).toBe(true);
  });

  it('does not treat remote or malformed URLs as local gateways', () => {
    expect(isLocalGatewayBaseUrl('https://api.deepseek.com/v1')).toBe(false);
    expect(isLocalGatewayBaseUrl('https://example.com/127.0.0.1/v1')).toBe(false);
    expect(isLocalGatewayBaseUrl('http://192.168.1.20:8080/v1')).toBe(false);
    expect(isLocalGatewayBaseUrl('ftp://127.0.0.1/v1')).toBe(false);
    expect(isLocalGatewayBaseUrl('not a url')).toBe(false);
    expect(isLocalGatewayBaseUrl('')).toBe(false);
  });

  it('treats new openai-compatible providers on a local address as local gateways', () => {
    expect(
      isLocalGatewayProvider({
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:8080/v1',
      }),
    ).toBe(true);
    expect(
      isLocalGatewayProvider({
        protocol: 'openai-compatible',
        baseUrl: 'https://api.deepseek.com/v1',
      }),
    ).toBe(false);
  });

  it('keeps legacy strata providers compatible even when their URL is remote', () => {
    expect(
      isLocalGatewayProvider({
        protocol: 'strata',
        baseUrl: 'https://gateway.example.com/v1',
      }),
    ).toBe(true);
  });
});
