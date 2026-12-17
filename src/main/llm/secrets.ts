import { ModelGatewayError } from './errors';
import type { ApiKeyStorage } from '@preload/contracts';

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}

export interface EncryptedSecret {
  ciphertext: string;
  storage: ApiKeyStorage;
}

const PLAINTEXT_STORAGE = 'plaintext';

/**
 * Stores API keys encrypted with Electron safeStorage when available.
 * A plaintext fallback is only allowed with an explicit acknowledgement from
 * the caller; migrations never take that path silently.
 */
export class SecretStore {
  constructor(private readonly safeStorage: SafeStorageLike | null) {}

  isAvailable(): boolean {
    return Boolean(this.safeStorage?.isEncryptionAvailable());
  }

  encrypt(value: string, allowPlaintext = false): EncryptedSecret {
    if (!value) {
      return { ciphertext: '', storage: 'none' };
    }

    if (this.safeStorage?.isEncryptionAvailable()) {
      try {
        const encrypted = this.safeStorage.encryptString(value);
        return {
          ciphertext: encrypted.toString('base64'),
          storage: 'safeStorage',
        };
      } catch {
        throw new ModelGatewayError(
          'SECRET_STORAGE_UNAVAILABLE',
          '系统安全存储不可用，无法加密保存 API Key。',
        );
      }
    }

    if (!allowPlaintext) {
      throw new ModelGatewayError(
        'SECRET_STORAGE_UNAVAILABLE',
        '系统安全存储不可用。请先启用系统安全存储，或明确确认后使用明文保存。',
      );
    }

    return {
      ciphertext: Buffer.from(value, 'utf8').toString('base64'),
      storage: PLAINTEXT_STORAGE,
    };
  }

  decrypt(ciphertext: string, storage: ApiKeyStorage): string {
    if (!ciphertext || storage === 'none') {
      return '';
    }

    if (storage === 'plaintext') {
      return Buffer.from(ciphertext, 'base64').toString('utf8');
    }

    if (storage === 'safeStorage') {
      if (!this.safeStorage?.isEncryptionAvailable()) {
        throw new ModelGatewayError(
          'SECRET_STORAGE_UNAVAILABLE',
          '系统安全存储当前不可用，无法解密已保存的 API Key。',
        );
      }
      try {
        return this.safeStorage.decryptString(Buffer.from(ciphertext, 'base64'));
      } catch {
        throw new ModelGatewayError(
          'SECRET_DECRYPT_FAILED',
          '已保存的 API Key 无法解密，请重新填写。',
        );
      }
    }

    throw new ModelGatewayError(
      'SECRET_DECRYPT_FAILED',
      'API Key 的存储方式无效，请重新填写。',
    );
  }
}
