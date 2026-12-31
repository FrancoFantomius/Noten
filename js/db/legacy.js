/**
 * Noten - Legacy PouchDB IndexedDB reader.
 *
 * PouchDB's IndexedDB adapter stored data in a plain IndexedDB database
 * named `noten_db` (version 5) with three stores we care about:
 *
 *   - `document-store`: one record per document id — `{ data, winningRev,
 *     deletedOrLocal, seq, id }`, where `data` is a JSON string of the
 *     metadata object (including `rev_tree`).
 *   - `by-sequence`: every revision of every document, keyed by an
 *     auto-increment sequence and indexed by `_doc_id_rev`
 *     (`<id>::<rev>`). The document body itself has no `_id`/`_rev` —
 *     they are encoded in `_doc_id_rev`.
 *   - `local-store`: `_local/*` documents, stored as plain documents
 *     keyed by `_id`.
 *
 * This module reads that format directly with raw IndexedDB, so a PouchDB
 * install is not required to migrate. Only the winning revision of each
 * document is returned; deleted winning revisions are skipped.
 */

const LEGACY_DB_NAME = 'noten_db';
const DOC_STORE = 'document-store';
const BY_SEQ_STORE = 'by-sequence';
const LOCAL_STORE = 'local-store';

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * Pick the winning revision from a metadata `rev_tree`, mirroring
 * PouchDB's `winningRev()`: prefer non-deleted leaves, then the longest
 * tree (greatest `pos`), then the lexicographically greatest rev id.
 * Returns `{ rev, deleted }` or null if the tree is empty.
 */
export function winningRevision(metadata) {
  const leaves = [];
  const toVisit = metadata.rev_tree.slice();
  while (toVisit.length) {
    const node = toVisit.pop();
    const [revId, opts, branches] = node.ids;
    if (branches.length) {
      for (const branch of branches) {
        toVisit.push({ pos: node.pos + 1, ids: branch });
      }
    } else {
      leaves.push({ pos: node.pos, revId, deleted: !!opts?.deleted });
    }
  }
  if (!leaves.length) return null;
  leaves.sort((a, b) =>
    Number(a.deleted) - Number(b.deleted) ||
    b.pos - a.pos ||
    (a.revId < b.revId ? 1 : a.revId > b.revId ? -1 : 0),
  );
  const winner = leaves[0];
  return { rev: `${winner.pos}-${winner.revId}`, deleted: winner.deleted };
}

function decodeMetadata(record) {
  if (!record) return null;
  if (typeof record.data === 'string') {
    try {
      return JSON.parse(record.data);
    } catch {
      return null;
    }
  }
  // Pre-v5 records stored the metadata object directly.
  if (record.rev_tree) return record;
  return null;
}

function decodeDoc(stored) {
  if (!stored || typeof stored._doc_id_rev !== 'string') return null;
  const idx = stored._doc_id_rev.lastIndexOf(':');
  const doc = { ...stored };
  delete doc._doc_id_rev;
  delete doc._rev;
  doc._id = stored._doc_id_rev.substring(0, idx - 1);
  return doc;
}

async function openLegacyDB() {
  if (typeof indexedDB.databases === 'function') {
    const dbs = await indexedDB.databases();
    if (!dbs.some((db) => db.name === LEGACY_DB_NAME)) return null;
  }
  const db = await requestToPromise(indexedDB.open(LEGACY_DB_NAME));
  if (!db.objectStoreNames.contains(DOC_STORE)) {
    db.close();
    return null;
  }
  return db;
}

async function readAll(store) {
  return requestToPromise(store.getAll());
}

async function getWinningDoc(db, metadata, winning) {
  const key = `${metadata.id}::${winning.rev}`;
  const tx = db.transaction([BY_SEQ_STORE], 'readonly');
  const seqStore = tx.objectStore(BY_SEQ_STORE);
  if (seqStore.indexNames.contains('_doc_id_rev')) {
    const stored = await requestToPromise(seqStore.index('_doc_id_rev').get(key));
    return stored ? decodeDoc(stored) : null;
  }
  const all = await readAll(seqStore);
  const stored = all.find((value) => value._doc_id_rev === key);
  return stored ? decodeDoc(stored) : null;
}

/**
 * Read all live documents and local documents from the legacy PouchDB
 * IndexedDB database. Returns `{ notes, locals }` (notes are the winning
 * revisions, locals are `_local/*` documents) or `null` when there is no
 * legacy database to migrate from.
 */
export async function readLegacyDatabase() {
  let db;
  try {
    db = await openLegacyDB();
  } catch {
    return null;
  }
  if (!db) return null;

  try {
    // Each read gets its own transaction: a transaction auto-commits as
    // soon as its requests finish, so sequential reads must not share one.
    const metadataRecords = await readAll(db.transaction([DOC_STORE], 'readonly').objectStore(DOC_STORE));

    const notes = [];
    for (const record of metadataRecords) {
      const metadata = decodeMetadata(record);
      if (!metadata?.rev_tree) continue;
      const winning = winningRevision(metadata);
      if (!winning || winning.deleted) continue;
      const doc = await getWinningDoc(db, metadata, winning);
      if (doc) notes.push(doc);
    }

    let locals = [];
    if (db.objectStoreNames.contains(LOCAL_STORE)) {
      locals = (await readAll(db.transaction([LOCAL_STORE], 'readonly').objectStore(LOCAL_STORE))).map((doc) => {
        const { _rev, _doc_id_rev, ...rest } = doc;
        return rest;
      });
    }
    db.close();
    return { notes, locals };
  } catch (err) {
    db.close();
    console.warn('[DB] Failed to read legacy PouchDB database:', err);
    return null;
  }
}
