// File upload / download over the Filen v3 ingest/egest gateways.
// Methods are mixed into FilenClient by client.js.

import { CHUNK_SIZE, EGEST_URLS, INGEST_URLS, pick, randomString } from './constants.js';
import { digest, encryptDataChunk, decryptDataChunk, sha512Hex, toHex } from './utils.js';

export const transferMethods = {
  async uploadFile({ parentPath, name, data, lastModified = Date.now(), mime = 'application/json' }) {
    const parent = await this.pathToItemUUID({ path: parentPath, type: 'directory' });
    if (!parent) throw new Error(`Parent directory not found: ${parentPath}`);
    const fileKey = randomString(32);
    const fileUUID = crypto.randomUUID();
    const uploadKey = randomString(32);
    const rm = randomString(32);
    const chunks = Math.max(1, Math.ceil(data.length / CHUNK_SIZE));
    for (let i = 0; i < chunks; i++) {
      const chunk = data.subarray(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
      const encrypted = await encryptDataChunk(chunk, fileKey);
      const params = new URLSearchParams({ uuid: fileUUID, index: String(i), parent, uploadKey });
      params.set('hash', await sha512Hex(encrypted));
      const checksum = await sha512Hex(JSON.stringify(Object.fromEntries(params)));
      await this.request('POST', `/v3/upload?${params}`, encrypted, {
        url: pick(INGEST_URLS), headers: { Checksum: checksum },
      });
    }
    // SHA-512 of the original plaintext (SDK hashes chunk buffers in order).
    const fileHash = toHex(await digest('SHA-512', data));

    const metadata = await this.encryptMetadata(JSON.stringify({
      name, size: data.length, mime, key: fileKey, lastModified, creation: lastModified, hash: fileHash,
    }));
    await this.request('POST', '/v3/upload/done', {
      uuid: fileUUID,
      name: await this.encryptMetadata(name, fileKey),
      nameHashed: await this.hashFileName(name),
      size: await this.encryptMetadata(String(data.length), fileKey),
      chunks, mime: await this.encryptMetadata(mime, fileKey), rm, metadata, version: 2, uploadKey,
    });
    this._invalidateDir(parent);
    return { uuid: fileUUID, lastModified, name, size: data.length };
  },

  async readFile(path) {
    const found = await this.resolvePath(path, 'file');
    if (!found) throw new Error(`File not found: ${path}`);
    const item = found.item;
    const parts = [];
    for (let i = 0; i < item.chunks; i++) {
      const cipher = await this.request('GET', `/${item.region}/${item.bucket}/${item.uuid}/${i}`,
        undefined, { url: pick(EGEST_URLS), raw: true });
      parts.push(await decryptDataChunk(cipher, item.key, item.version ?? 2));
    }
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let off = 0; for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  },
};
