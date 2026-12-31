/**
 * Noten - IndexedDB storage layer.
 *
 * Single persistence layer for the whole app: notes live in the `notes`
 * object store (keyed by `_id`), local-only documents (sync settings,
 * deleted-notes queue) live in the `meta` object store. No other module
 * should touch IndexedDB directly.
 *
 * This replaces PouchDB. Documents are stored verbatim — no `_rev`
 * revision trees, no `_doc_id_rev` indirection. Sync is handled by the
 * timestamp-based Filen reconciliation in sync.js, not by the store.
 *
 * On first open, any legacy PouchDB database is migrated in place by
 * reading its IndexedDB stores directly (see legacy.js) — no PouchDB
 * install is required. The legacy database is dropped only after a
 * successful migration, or when the new database already has data.
 */

import { readLegacyDatabase } from './legacy.js';

const DB_NAME = 'noten';
const DB_VERSION = 1;
const NOTES_STORE = 'notes';
const META_STORE = 'meta';
const LEGACY_DB_NAME = 'noten_db';

let dbPromise = null;
let migrationDone = false;

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * One-time migration from the legacy PouchDB IndexedDB database into the
 * new `noten` database. Runs only when the new database is empty (no
 * notes and no sync settings), so a partially-migrated or sync-rebuilt
 * database is never overwritten. The legacy database is deleted only
 * after a successful migration.
 */
async function migrateLegacy(db) {
  const notesCount = await requestToPromise(
    db.transaction(NOTES_STORE, 'readonly').objectStore(NOTES_STORE).count(),
  );
  const hasSettings = await requestToPromise(
    db.transaction(META_STORE, 'readonly').objectStore(META_STORE).get('_local/sync_settings'),
  );
  if (notesCount > 0 || hasSettings) {
    await deleteLegacyDatabase();
    return;
  }

  const legacy = await readLegacyDatabase();
  if (!legacy || (!legacy.notes.length && !legacy.locals.length)) return;

  const tx = db.transaction([NOTES_STORE, META_STORE], 'readwrite');
  const notesStore = tx.objectStore(NOTES_STORE);
  const metaStore = tx.objectStore(META_STORE);
  for (const doc of legacy.notes) notesStore.put(doc);
  for (const doc of legacy.locals) metaStore.put(doc);
  await new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Migration transaction aborted'));
  });
  console.log(`[DB] Migrated ${legacy.notes.length} note(s) and ${legacy.locals.length} local doc(s) from PouchDB`);
  await deleteLegacyDatabase();
}

async function deleteLegacyDatabase() {
  try {
    await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(LEGACY_DB_NAME);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Legacy database delete blocked by another connection'));
    });
  } catch (err) {
    console.warn('[DB] Failed to delete legacy PouchDB database:', err);
  }
}

function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(NOTES_STORE)) {
          db.createObjectStore(NOTES_STORE, { keyPath: '_id' });
        }
        if (!db.objectStoreNames.contains(META_STORE)) {
          db.createObjectStore(META_STORE, { keyPath: '_id' });
        }
      };
      request.onsuccess = async () => {
        const db = request.result;
        if (!migrationDone) {
          migrationDone = true;
          await migrateLegacy(db).catch((err) =>
            console.warn('[DB] Legacy PouchDB migration failed:', err),
          );
        }
        resolve(db);
      };
      request.onerror = () => reject(request.error);
    });
  }
  return dbPromise;
}

function withTransaction(storeNames, mode, fn) {
  return openDB().then((db) => {
    const tx = db.transaction(storeNames, mode);
    const result = fn(tx);
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    });
  });
}

export function createStore() {
  return {
    async getNote(id) {
      const db = await openDB();
      return requestToPromise(db.transaction(NOTES_STORE, 'readonly').objectStore(NOTES_STORE).get(id));
    },

    async putNote(doc) {
      return withTransaction([NOTES_STORE], 'readwrite', (tx) => {
        tx.objectStore(NOTES_STORE).put(doc);
        return doc;
      });
    },

    async deleteNote(id) {
      return withTransaction([NOTES_STORE], 'readwrite', (tx) => {
        tx.objectStore(NOTES_STORE).delete(id);
      });
    },

    async deleteManyNotes(ids) {
      if (!ids.length) return;
      await withTransaction([NOTES_STORE], 'readwrite', (tx) => {
        const store = tx.objectStore(NOTES_STORE);
        for (const id of ids) store.delete(id);
      });
    },

    /** All notes, in key (lexicographic) order. */
    async getAllNotes() {
      const db = await openDB();
      return requestToPromise(
        db.transaction(NOTES_STORE, 'readonly').objectStore(NOTES_STORE).getAll(),
      );
    },

    /** Notes whose `_id` falls in [start, end). */
    async getNotesInRange(start, end) {
      const db = await openDB();
      return requestToPromise(
        db
          .transaction(NOTES_STORE, 'readonly')
          .objectStore(NOTES_STORE)
          .getAll(IDBKeyRange.bound(start, end, false, true)),
      );
    },

    async clearNotes() {
      await withTransaction([NOTES_STORE], 'readwrite', (tx) => {
        tx.objectStore(NOTES_STORE).clear();
      });
    },

    async getMeta(id) {
      const db = await openDB();
      return requestToPromise(db.transaction(META_STORE, 'readonly').objectStore(META_STORE).get(id));
    },

    async putMeta(doc) {
      return withTransaction([META_STORE], 'readwrite', (tx) => {
        tx.objectStore(META_STORE).put(doc);
        return doc;
      });
    },

    async deleteMeta(id) {
      return withTransaction([META_STORE], 'readwrite', (tx) => {
        tx.objectStore(META_STORE).delete(id);
      });
    },

    async deleteDatabase() {
      const db = await openDB();
      db.close();
      dbPromise = null;
      await new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(DB_NAME);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('IndexedDB delete blocked by another connection'));
      });
    },
  };
}
