// Directory traversal: cached listings, path resolution, mkdir/readdir/stat/rm.
// Methods are mixed into FilenClient by client.js.

import { CACHE_TTL } from './constants.js';
import { toMs } from './utils.js';

export const directoryMethods = {
  // Cache directory listings (decrypted) by UUID for CACHE_TTL, like the SDK's
  // _items. Reuse within a sync pass; readdir() forces a fresh listing for the
  // target directory so remote changes are picked up.
  _invalidateDir(uuid) { this._dirCache.delete(uuid); },
  _invalidateAllDirs() { this._dirCache.clear(); },

  async listDirectory(uuid, { forceRefresh = false } = {}) {
    const cached = this._dirCache.get(uuid);
    if (!forceRefresh && cached && Date.now() - cached.fetchedAt < CACHE_TTL) return cached;
    const { uploads = [], folders = [] } = await this.request('POST', '/v3/dir/content', { uuid });
    const files = [];
    for (const f of uploads) {
      const meta = await this.decryptFileMetadata(f.metadata);
      files.push({ type: 'file', uuid: f.uuid, name: meta.name, size: meta.size, mime: meta.mime,
        key: meta.key, lastModified: meta.lastModified, chunks: f.chunks, bucket: f.bucket, region: f.region, version: f.version, parent: f.parent, timestamp: f.timestamp });
    }
    const dirs = [];
    for (const d of folders) dirs.push({ type: 'directory', uuid: d.uuid, name: await this.decryptFolderName(d.name), parent: d.parent, timestamp: d.timestamp });
    const result = { files, dirs, fetchedAt: Date.now() };
    this._dirCache.set(uuid, result);
    return result;
  },

  normalizePath(path) {
    const parts = String(path).split('/').filter(p => p && p !== '.');
    return '/' + parts.join('/');
  },

  async resolvePath(path, type) { // 'file' | 'directory' | undefined
    path = this.normalizePath(path);
    if (path === '/') return { uuid: this.config.baseFolderUUID, type: 'directory' };
    let current = this.config.baseFolderUUID;
    const segments = path.split('/').filter(Boolean);
    for (let i = 0; i < segments.length; i++) {
      const { files, dirs } = await this.listDirectory(current);
      const item = [...dirs, ...files].find(it => it.name === segments[i] || it.name.toLowerCase() === segments[i].toLowerCase());
      if (!item) return null;
      if (i === segments.length - 1 && type && item.type !== type) return null;
      current = item.uuid;
      if (i === segments.length - 1) return { uuid: item.uuid, type: item.type, item };
    }
    return null;
  },

  async pathToItemUUID({ path, type }) {
    const found = await this.resolvePath(path, type);
    return found?.uuid ?? null;
  },

  async mkdir(path) {
    path = this.normalizePath(path);
    if (path === '/') return this.config.baseFolderUUID;
    let current = this.config.baseFolderUUID;
    const segments = path.split('/').filter(Boolean);
    for (const segment of segments) {
      const { dirs } = await this.listDirectory(current);
      const existing = dirs.find(d => d.name === segment);
      if (existing) { current = existing.uuid; continue; }
      const nameEnc = await this.encryptMetadata(JSON.stringify({ name: segment }));
      const created = await this.request('POST', '/v3/dir/create', {
        uuid: crypto.randomUUID(), name: nameEnc, nameHashed: await this.hashFileName(segment), parent: current,
      });
      this._invalidateDir(current);
      current = created.uuid;
    }
    return current;
  },

  async readdir(path) {
    const found = await this.resolvePath(path, 'directory');
    if (!found) throw new Error(`Directory not found: ${path}`);
    const { files } = await this.listDirectory(found.uuid, { forceRefresh: true });
    return files.map(f => f.name);
  },

  async stat(path) {
    const found = await this.resolvePath(path, 'file');
    if (!found) throw new Error(`File not found: ${path}`);
    const mtimeMs = toMs(found.item.lastModified);
    return { name: found.item.name, size: found.item.size, mtimeMs, lastModified: mtimeMs, uuid: found.uuid };
  },

  async rm(path) {
    const found = await this.resolvePath(path, 'file');
    if (!found) throw new Error(`File not found: ${path}`);
    await this.request('POST', '/v3/file/delete/permanent', { uuid: found.uuid });
    const parentUuid = await this.pathToItemUUID({ path: path.split('/').slice(0, -1).join('/') || '/', type: 'directory' });
    if (parentUuid) this._invalidateDir(parentUuid);
  },
};
