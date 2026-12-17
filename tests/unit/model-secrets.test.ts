import { describe, expect, it } from 'vitest';
import { SecretStore } from '@main/llm/secrets';
import { ModelGatewayError } from '@main/llm/errors';
import { FakeSafeStorage } from './model-test-helpers';

describe('SecretStore', () => {
  it('uses safeStorage when available and never stores the plaintext', () => {
    const store = new SecretStore(new FakeSafeStorage());
    const encrypted = store.encrypt('sk-secret-value');

    expect(encrypted.storage).toBe('safeStorage');
    expect(encrypted.ciphertext).not.toContain('sk-secret-value');
    expect(store.decrypt(encrypted.ciphertext, encrypted.storage)).toBe('sk-secret-value');
  });

  it('keeps empty keys as none without calling safeStorage', () => {
    const store = new SecretStore(new FakeSafeStorage());
    expect(store.encrypt('')).toEqual({ ciphertext: '', storage: 'none' });
    expect(store.decrypt('', 'none')).toBe('');
  });

  it('refuses a plaintext fallback unless the caller explicitly allows it', () => {
    const safeStorage = new FakeSafeStorage();
    safeStorage.available = false;
    const store = new SecretStore(safeStorage);

    expect(() => store.encrypt('sk-secret')).toThrowError(ModelGatewayError);
    try {
      store.encrypt('sk-secret');
    } catch (error) {
      expect((error as ModelGatewayError).code).toBe('SECRET_STORAGE_UNAVAILABLE');
    }

    const fallback = store.encrypt('sk-secret', true);
    expect(fallback.storage).toBe('plaintext');
    expect(store.decrypt(fallback.ciphertext, fallback.storage)).toBe('sk-secret');
  });

  it('reports corrupt or undecryptable secrets as SECRET_DECRYPT_FAILED', () => {
    const store = new SecretStore(new FakeSafeStorage());
    expect(() => store.decrypt(Buffer.from('bad').toString('base64'), 'safeStorage')).toThrowError(
      ModelGatewayError,
    );
    try {
      store.decrypt(Buffer.from('bad').toString('base64'), 'safeStorage');
    } catch (error) {
      expect((error as ModelGatewayError).code).toBe('SECRET_DECRYPT_FAILED');
    }
  });
});
