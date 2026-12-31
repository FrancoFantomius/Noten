// Auth (v2 PBKDF2 and v3 Argon2id/DEK) and key management.
// Methods are mixed into FilenClient by client.js.

import { argon2idAsync } from '@noble/hashes/argon2.js';
import { normalizeMasterKeys, pbkdf2, sha512Hex, te, toHex, fromHex, b64encode } from './utils.js';

export const authMethods = {
  // Restore a persisted session. For v3, decrypt the stored (encrypted) private
  // key in memory only — the plaintext never goes back to disk.
  async init(config) {
    this.config = { ...this.config, ...config, masterKeys: normalizeMasterKeys(config.masterKeys ?? this.config.masterKeys) };
    this._hmacKeyCache = null;
    this._dirCache.clear();
    if (this.config.authVersion === 3 && this.config.encryptedPrivateKey && this.config.masterKeys.length) {
      try {
        this.config.privateKey = await this.decryptMetadata(this.config.encryptedPrivateKey, this.config.masterKeys.at(-1));
      } catch (e) { console.warn('[Filen] Could not decrypt stored private key; v3 name hashes will fail until re-login', e); }
    }
  },

  async login({ email, password, twoFactorCode }) {
    this._dirCache.clear();
    const info = await this.request('POST', '/v3/auth/info', { email });
    let derivedMasterKey, loginPassword;
    if (info.authVersion === 2) {
      const hex = toHex(await pbkdf2(password, info.salt, 200000, 512));
      derivedMasterKey = hex.slice(0, hex.length / 2);
      loginPassword = await sha512Hex(hex.slice(hex.length / 2));
    } else if (info.authVersion === 3) {
      const derived = toHex(await argon2idAsync(te.encode(password), fromHex(info.salt), { t: 3, m: 65536, p: 4, version: 0x13, dkLen: 64 }));
      derivedMasterKey = derived.slice(0, derived.length / 2);
      loginPassword = derived.slice(derived.length / 2); // not re-hashed for v3
    } else {
      throw new Error(`Auth version ${info.authVersion} not supported`);
    }
    const res = await this.request('POST', '/v3/login', {
      email, password: loginPassword, twoFactorCode: twoFactorCode || 'XXXXXX', authVersion: info.authVersion,
    });
    this.config.apiKey = res.apiKey;
    this.config.authVersion = info.authVersion;
    this.config.userId = info.id ?? null;
    this._hmacKeyCache = null;

    if (info.authVersion === 2) {
      this.config.publicKey = res.publicKey ?? null;
      this.config.privateKey = res.privateKey ?? null; // stored encrypted; unused here
      // Fetch the full master-key list (POST /v3/user/masterKeys, encrypted with the new key).
      const encrypted = await this.encryptMetadata(derivedMasterKey, derivedMasterKey);
      try {
        const { keys } = await this.request('POST', '/v3/user/masterKeys', { masterKeys: encrypted });
        const all = new Set([derivedMasterKey]);
        for (const key of [...this.config.masterKeys, derivedMasterKey]) {
          try {
            for (const k of (await this.decryptMetadata(keys, key)).split('|')) if (k) all.add(k);
            break;
          } catch {}
        }
        this.config.masterKeys = [...all];
      } catch (e) { console.warn('[Filen] Could not fetch master keys, using derived key only', e); this.config.masterKeys = [derivedMasterKey]; }
    } else {
      // v3: the DEK is the single master key; the derived key only unwraps it.
      await this._resolveV3Keys(derivedMasterKey);
    }

    const base = await this.request('GET', '/v3/user/baseFolder');
    this.config.baseFolderUUID = base.uuid;
  },

  // v3: fetch (or create) the DEK, then resolve the RSA keypair needed for HMAC name hashes.
  async _resolveV3Keys(derivedMasterKey) {
    let dek = (await this.request('GET', '/v3/user/dek')).dek;
    if (!dek) {
      const bytes = new Uint8Array(32); crypto.getRandomValues(bytes);
      dek = toHex(bytes);
      await this.request('POST', '/v3/user/dek', { dek: await this.encryptMetadata(dek, derivedMasterKey) });
    } else {
      dek = await this.decryptMetadata(dek, derivedMasterKey);
    }
    this.config.masterKeys = [dek];
    this._hmacKeyCache = null;
    await this._resolveKeyPair(dek, derivedMasterKey);
  },

  // Decrypt the stored private key with the DEK (or generate + store a new keypair).
  async _resolveKeyPair(dek, derivedMasterKey) {
    const info = await this.request('GET', '/v3/user/keyPair/info').catch(() => ({}));
    if (info.publicKey?.length > 16 && info.privateKey?.length > 16) {
      for (const key of [dek, derivedMasterKey]) {
        try {
          const plain = await this.decryptMetadata(info.privateKey, key);
          if (plain.length > 16) {
            this.config.publicKey = info.publicKey;
            this.config.privateKey = plain; // in-memory only
            this.config.encryptedPrivateKey = await this.encryptMetadata(plain, dek);
            await this.request('POST', '/v3/user/keyPair/update', {
              publicKey: info.publicKey, privateKey: this.config.encryptedPrivateKey,
            }).catch(() => {});
            return;
          }
        } catch {}
      }
    }
    const pair = await crypto.subtle.generateKey(
      { name: 'RSA-OAEP', modulusLength: 4096, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-512' },
      true, ['encrypt', 'decrypt']);
    const publicKey = b64encode(new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey)));
    const privateKey = b64encode(new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey)));
    this.config.encryptedPrivateKey = await this.encryptMetadata(privateKey, dek);
    await this.request('POST', '/v3/user/keyPair/set', {
      publicKey, privateKey: this.config.encryptedPrivateKey,
    });
    this.config.publicKey = publicKey;
    this.config.privateKey = privateKey; // in-memory only
  },

  async account() { return this.request('GET', '/v3/user/account'); },
};
