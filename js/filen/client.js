/**
 * Minimal Filen client — replaces @filen/sdk.
 * Only what Noten needs: sign-in (auth v2 and v3), account, and path-based
 * file upload/download/delete over the Filen v3 API.
 *
 * Docs: https://github.com/FilenCloudDienste/filen-docs/tree/main/docs/api
 * WebCrypto (PBKDF2-SHA512, AES-256-GCM, HKDF/HMAC-SHA256) plus
 * @noble/hashes for Argon2id. Encryption: metadata "002", file data v2.
 * Auth v3: Argon2id derivation, DEK (single master key), and
 * HMAC-SHA256 file/directory name hashes derived from the RSA private key.
 *
 * Implementation is split by concern: http, crypto, auth, directory, transfer.
 */

import { normalizeMasterKeys } from './utils.js';
import { httpMethods } from './http.js';
import { cryptoMethods } from './crypto.js';
import { authMethods } from './auth.js';
import { directoryMethods } from './directory.js';
import { transferMethods } from './transfer.js';
import { socketMethods } from './socket.js';

export class FilenClient {
  constructor(config = {}) {
    this.config = {
      apiKey: config.apiKey || null,
      masterKeys: normalizeMasterKeys(config.masterKeys),
      publicKey: config.publicKey || null,
      privateKey: config.privateKey || null, // plaintext, in-memory only (v3)
      encryptedPrivateKey: config.encryptedPrivateKey || null, // metadata-encrypted form, safe to persist
      baseFolderUUID: config.baseFolderUUID || null,
      userId: config.userId || null,
      authVersion: config.authVersion || null,
    };
    this._hmacKeyCache = null;
    this._dirCache = new Map(); // uuid -> { files, dirs, fetchedAt }
  }

  get isLoggedIn() { return !!(this.config.apiKey && this.config.masterKeys.length); }
}

Object.assign(FilenClient.prototype, httpMethods, cryptoMethods, authMethods, directoryMethods, transferMethods, socketMethods);
