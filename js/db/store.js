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
 */

const DB_NAME = 'noten';
const DB_VERSION = 1;
const NOTES_STORE = 'notes';
const META_STORE = 'meta';

// The legacy PouchDB IndexedDB database. Its data is reconstructable from
// Filen sync, so we drop it once the new database is open. Best-effort:
// failures are ignored (e.g. the database is still in use by an old tab).
const LEGACY_DB_NAME = 'noten_db';

let dbPromise = null;
let legacyCleanupDone = false;

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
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
      request.onsuccess = () => {
        const db = request.result;
        if (!legacyCleanupDone) {
          legacyCleanupDone = true;
          indexedDB.deleteDatabase(LEGACY_DB_NAME);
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
      const notes = [];
      await new Promise((resolve, reject) => {
        const cursor = db.transaction(NOTES_STORE, 'readonly').objectStore(NOTES_STORE).openCursor();
        cursor.onsuccess = () => {
          const entry = cursor.result;
          if (entry) {
            notes.push(entry.value);
            cursor.continue();
          } else {
            resolve();
          }
        };
        cursor.onerror = () => reject(cursor.error);
      });
      return notes;
    },

    /** Notes whose `_id` falls in [start, end). */
    async getNotesInRange(start, end) {
      const db = await openDB();
      const notes = [];
      await new Promise((resolve, reject) => {
        const cursor = db
          .transaction(NOTES_STORE, 'readonly')
          .objectStore(NOTES_STORE)
          .openCursor(IDBKeyRange.bound(start, end, false, true));
        cursor.onsuccess = () => {
          const entry = cursor.result;
          if (entry) {
            notes.push(entry.value);
            cursor.continue();
          } else {
            resolve();
          }
        };
        cursor.onerror = () => reject(cursor.error);
      });
      return notes;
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
