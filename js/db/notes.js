/**
 * Noten - Local note storage operations.
 *
 * Wraps the IndexedDB store. Local mutations are not broadcast through
 * `hooks.notify` — the app updates its cache itself on save/delete, and
 * only remote downloads (from sync.js) notify. This replaces the PouchDB
 * `changes` feed.
 */

import { isValidNoteId, normalizeNoteId } from './ids.js';

export const TRASH_RETENTION_MS = 60 * 24 * 60 * 60 * 1000;

export function createNotes({ store, settings, hooks }) {
  /**
   * Save a note in plaintext locally.
   * @param {string} id - Unique note ID
   * @param {Object} noteObj - Decrypted note object
   */
  async function saveNote(id, noteObj) {
    try {
      const normalizedId = normalizeNoteId(id);
      const existingDoc = await store.getNote(normalizedId);

      const doc = {
        _id: normalizedId,
        type: 'note',
        updatedAt: noteObj.updatedAt || Date.now(),
        title: noteObj.title || '',
        body: noteObj.body || '',
        tags: noteObj.tags || [],
        color: noteObj.color || 'default',
        isPinned: noteObj.isPinned || false,
        isArchived: noteObj.isArchived || false,
        isTrashed: noteObj.isTrashed || false,
        trashedAt: noteObj.trashedAt !== undefined ? noteObj.trashedAt : null,
        images: noteObj.images || [],
        createdAt: noteObj.createdAt || Date.now(),
      };

      if (existingDoc) {
        // Preserve sync-related metadata to prevent regression
        if (existingDoc.lastSynced) doc.lastSynced = existingDoc.lastSynced;
        if (existingDoc.remoteLastModified) doc.remoteLastModified = existingDoc.remoteLastModified;
        if (existingDoc.synced) doc.synced = existingDoc.synced;
      }

      await store.putNote(doc);

      // Trigger sync reconciliation
      hooks.triggerSync();

      return { id: normalizedId };
    } catch (err) {
      console.error('Failed to save note:', err);
      throw err;
    }
  }

  /**
   * Get a single note by ID.
   * @param {string} id
   * @returns {Promise<Object>} - Plaintext note document
   */
  async function getNote(id) {
    const doc = await store.getNote(normalizeNoteId(id));
    if (!doc) {
      const err = new Error('missing');
      err.status = 404;
      throw err;
    }
    return doc;
  }

  /**
   * Load all notes in the database and automatically migrate non-conforming IDs.
   * @returns {Promise<Array>} - Array of plaintext note documents
   */
  async function loadAllNotes() {
    try {
      const docs = await store.getAllNotes();

      const notes = [];
      for (const doc of docs) {
        if (!doc || doc._id.startsWith('_local/') || doc._id === 'sync_settings') {
          continue;
        }

        // Check if document is a note
        const isNote = doc.type === 'note' || doc._id.startsWith('note_') || doc.title !== undefined || doc.body !== undefined;
        if (!isNote) continue;

        let currentDoc = doc;

        // Migrate non-conforming IDs to note_[uuid]
        if (!isValidNoteId(doc._id)) {
          const normalizedId = normalizeNoteId(doc._id);
          console.log(`[DB] Migrating note ID from "${doc._id}" to "${normalizedId}"`);

          const newDoc = {
            ...doc,
            _id: normalizedId,
            type: 'note',
          };

          try {
            await store.putNote(newDoc);
            await store.deleteNote(doc._id);
            currentDoc = newDoc;
          } catch (migErr) {
            console.error(`[DB] Failed to migrate note ID ${doc._id}:`, migErr);
          }
        }

        notes.push({
          id: currentDoc._id,
          title: currentDoc.title || '',
          body: currentDoc.body || '',
          tags: currentDoc.tags || [],
          color: currentDoc.color || 'default',
          isPinned: currentDoc.isPinned || false,
          isArchived: currentDoc.isArchived || false,
          isTrashed: currentDoc.isTrashed || false,
          trashedAt: currentDoc.trashedAt || null,
          images: currentDoc.images || [],
          createdAt: currentDoc.createdAt || Date.now(),
          updatedAt: currentDoc.updatedAt || Date.now(),
          synced: currentDoc.synced || false,
          lastSynced: currentDoc.lastSynced,
          remoteLastModified: currentDoc.remoteLastModified,
        });
      }

      return notes;
    } catch (err) {
      console.error('Failed to load notes:', err);
      return [];
    }
  }

  /**
   * Permanently delete a note from the database.
   * @param {string} id
   */
  async function deleteNoteFromDB(id) {
    try {
      const normalizedId = normalizeNoteId(id);
      const doc = await store.getNote(normalizedId);
      if (!doc) {
        const err = new Error('missing');
        err.status = 404;
        throw err;
      }
      await store.deleteNote(normalizedId);

      // Always queue the remote deletion, even when sync is currently disabled
      // or offline: the queue is local-only and survives until a sync can run.
      // Gating on `enabled` would let a later sync resurrect the note from
      // the remote file.
      await settings.addToDeletedNotesQueue(normalizedId);
      hooks.triggerSync();
    } catch (err) {
      console.error('Failed to delete note from DB:', err);
      throw err;
    }
  }

  /**
   * Permanently delete notes that have been in the trash for longer than
   * 60 days, both locally and (via the deleted-notes queue) on Filen.
   * Only `trashedAt` counts: falling back to `updatedAt`/`createdAt` would
   * purge notes that were only recently trashed but edited long ago.
   * @param {{ triggerSync?: boolean }} [opts]
   * @returns {Promise<string[]>} IDs of purged notes.
   */
  async function purgeExpiredTrashedNotes({ triggerSync = true } = {}) {
    try {
      const docs = await store.getNotesInRange('note_', 'note_\ufff0');
      const expired = docs.filter(
        (doc) => doc && doc.isTrashed && doc.trashedAt && Date.now() - doc.trashedAt > TRASH_RETENTION_MS,
      );
      if (!expired.length) return [];

      await store.deleteManyNotes(expired.map((doc) => doc._id));
      for (const doc of expired) await settings.addToDeletedNotesQueue(doc._id);
      if (triggerSync) hooks.triggerSync();
      console.log(`[Trash] Purging ${expired.length} expired trashed note(s)`);
      return expired.map((doc) => doc._id);
    } catch (err) {
      console.error('[Trash] Failed to purge expired trashed notes:', err);
      return [];
    }
  }

  /**
   * Clear all local notes and sync queues from the database on logout.
   */
  async function clearAllNotes() {
    try {
      const docs = await store.getNotesInRange('note_', 'note_\ufff0');
      if (docs.length > 0) {
        await store.deleteManyNotes(docs.map((doc) => doc._id));
      }

      await store.deleteMeta('_local/deleted_notes');
    } catch (err) {
      console.error('Failed to clear all notes from DB:', err);
      throw err;
    }
  }

  return { saveNote, getNote, loadAllNotes, deleteNoteFromDB, purgeExpiredTrashedNotes, clearAllNotes };
}
