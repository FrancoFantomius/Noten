// Metadata encryption ("002"/"003") and v3 name hashing.
// Methods are mixed into FilenClient by client.js.

import { randomString } from './constants.js';
import { b64decode, b64encode, fromHex, hmacSha256Hex, isHex, pbkdf2, importAesKey, sha1Hex, sha512Hex, te } from './utils.js';

export const cryptoMethods = {
  // HMAC-SHA256 key for v3 name hashes: HKDF-SHA256(private key DER, info="hmac-sha256-key", 32 bytes).
  async _hmacKey() {
    if (this._hmacKeyCache) return this._hmacKeyCache;
    if (!this.config.privateKey) throw new Error('No private key available for v3 name hashing');
    const ikm = b64decode(this.config.privateKey);
    const hkdfKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    this._hmacKeyCache = new Uint8Array(await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: te.encode('hmac-sha256-key') }, hkdfKey, 256));
    return this._hmacKeyCache;
  },

  // nameHashed: v1/v2 = SHA-1(hex(SHA-512(lowercased name))); v3 = HMAC-SHA256(hmacKey, lowercased name).
  async hashFileName(name) {
    if (this.config.authVersion === 3) return hmacSha256Hex(await this._hmacKey(), name.toLowerCase());
    return sha1Hex(await sha512Hex(name.toLowerCase()));
  },

  async encryptMetadata(plaintext, key) {
    const k = key || this.config.masterKeys.at(-1);
    if (!k) throw new Error('No master key to encrypt metadata');
    // Always encrypt as "002" (SDK default), even for 64-char hex keys.
    const iv = te.encode(randomString(12));
    const derived = await pbkdf2(k, k, 1, 256);
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await importAesKey(derived, ['encrypt']), te.encode(plaintext));
    return `002${new TextDecoder().decode(iv)}${b64encode(new Uint8Array(ct))}`;
  },

  async decryptMetadata(metadata, key) {
    if (metadata.startsWith('U2FsdGVk')) throw new Error('Legacy CryptoJS metadata not supported');
    const version = metadata.slice(0, 3);
    if (version === '002') {
      const iv = te.encode(metadata.slice(3, 15));
      const derived = await pbkdf2(key, key, 1, 256);
      return new TextDecoder().decode(await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv }, await importAesKey(derived, ['decrypt']), b64decode(metadata.slice(15))));
    }
    if (version === '003') {
      if (key.length !== 64 || !isHex(key)) throw new Error('v3 metadata requires 64-char hex key');
      const iv = fromHex(metadata.slice(3, 27));
      return new TextDecoder().decode(await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv }, await importAesKey(fromHex(key), ['decrypt']), b64decode(metadata.slice(27))));
    }
    throw new Error(`Invalid metadata version ${version}`);
  },

  /** Try every master key (newest first) — mirrors SDK fileMetadata/folderMetadata. */
  async tryDecryptMetadata(metadata) {
    for (const key of [...this.config.masterKeys].reverse()) {
      try { return await this.decryptMetadata(metadata, key); } catch {}
    }
    throw new Error('Could not decrypt metadata with any master key');
  },

  async decryptFileMetadata(metadata) {
    try { return JSON.parse(await this.tryDecryptMetadata(metadata)); }
    catch { return { name: '', size: 1, mime: 'application/octet-stream', key: '', lastModified: Date.now() }; }
  },
  async decryptFolderName(metadata) {
    if (metadata === 'default') return 'Default';
    try { return JSON.parse(await this.tryDecryptMetadata(metadata)).name || ''; } catch { return ''; }
  },
};
