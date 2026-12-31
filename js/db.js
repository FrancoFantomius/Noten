/**
 * Noten - Database and Sync Module (PouchDB wrapper with Filen replication)
 */

import PouchDB from "pouchdb";
import { FilenClient } from "./filen/index.js";

// Initialize PouchDB local database (renamed to noten_db)
const db = new PouchDB('noten_db');

// State variables for Filen Sync
let filenClient = null;
let onChangeCallback = null;
let onSyncStatusCallback = null;
let syncPromise = Promise.resolve();
let remoteEventTimer = null;

/**
 * Register callbacks for external event changes
 */
export function registerCallbacks(onChange, onSyncStatus) {
  onChangeCallback = onChange;
  onSyncStatusCallback = onSyncStatus;
}

// Watch local database changes for live updates (sync, edits)
db.changes({
  since: 'now',
  live: true,
  include_docs: true
}).on('change', (change) => {
  // Ignore configuration/sync documents in general notes list updates
  if (change.id.startsWith('_local/')) {
    return;
  }
  if (onChangeCallback) {
    onChangeCallback(change);
  }
});

/**
 * Get local-only sync settings (not synchronized to remote server).
 */
export async function getSyncSettings() {
  try {
    return await db.get('_local/sync_settings');
  } catch (err) {
    if (err.status === 404) {
      return { email: '', password: '', twoFactorCode: '', username: '', avatarURL: '', storageUsed: 0, storageTotal: 0, enabled: false };
    }
    throw err;
  }
}

/**
 * Save sync settings locally.
 */
export async function saveSyncSettings(settings) {
  try {
    let existing;
    try {
      existing = await db.get('_local/sync_settings');
    } catch (e) {
      existing = null;
    }

    const doc = {
      _id: '_local/sync_settings',
      ...settings
    };
    if (existing) {
      doc._rev = existing._rev;
    }
    await db.put(doc);
  } catch (err) {
    console.error("Failed to save sync settings:", err);
    throw err;
  }
}

/**
 * UUID and Note ID validation patterns
 */
export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const NOTE_ID_REGEX = /^note_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Checks if an ID strictly matches the standard 'note_[uuid]' format
 */
export function isValidNoteId(id) {
  return typeof id === 'string' && NOTE_ID_REGEX.test(id);
}

/**
 * Generates a standard conforming note ID
 */
export function generateNoteId() {
  return `note_${crypto.randomUUID()}`;
}

/**
 * Normalizes an arbitrary ID to standard 'note_[uuid]' format
 */
export function normalizeNoteId(id) {
  if (isValidNoteId(id)) {
    return id.toLowerCase();
  }
  if (typeof id === 'string' && UUID_REGEX.test(id)) {
    return `note_${id.toLowerCase()}`;
  }
  return generateNoteId();
}

/**
 * Save a note in plaintext locally.
 * @param {string} id - Unique note ID
 * @param {Object} noteObj - Decrypted note object
 */
export async function saveNote(id, noteObj) {
  try {
    const normalizedId = normalizeNoteId(id);
    let existingDoc = null;
    try {
      existingDoc = await db.get(normalizedId);
    } catch (err) {
      // Note is new
    }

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
      createdAt: noteObj.createdAt || Date.now()
    };

    if (existingDoc) {
      doc._rev = existingDoc._rev;
      // Preserve sync-related metadata to prevent regression
      if (existingDoc.lastSynced) doc.lastSynced = existingDoc.lastSynced;
      if (existingDoc.remoteLastModified) doc.remoteLastModified = existingDoc.remoteLastModified;
      if (existingDoc.synced) doc.synced = existingDoc.synced;
    }

    const response = await db.put(doc);

    // Trigger sync replication
    triggerSyncReconciliation();

    return { ...response, id: normalizedId };
  } catch (err) {
    console.error("Failed to save note:", err);
    throw err;
  }
}

/**
 * Get a single note by ID.
 * @param {string} id
 * @returns {Promise<Object>} - Plaintext note document
 */
export async function getNote(id) {
  return await db.get(normalizeNoteId(id));
}

/**
 * Load all notes in the database and automatically migrate non-conforming IDs.
 * @returns {Promise<Array>} - Array of plaintext note documents
 */
export async function loadAllNotes() {
  try {
    const result = await db.allDocs({
      include_docs: true
    });

    const notes = [];
    for (const row of result.rows) {
      const doc = row.doc;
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
          type: 'note'
        };
        delete newDoc._rev;

        try {
          await db.put(newDoc);
          await db.remove(doc);
          currentDoc = newDoc;
        } catch (migErr) {
          console.error(`[DB] Failed to migrate note ID ${doc._id}:`, migErr);
        }
      }

      notes.push({
        id: currentDoc._id,
        _rev: currentDoc._rev,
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
        remoteLastModified: currentDoc.remoteLastModified
      });
    }

    return notes;
  } catch (err) {
    console.error("Failed to load notes:", err);
    return [];
  }
}

/**
 * Permanently delete a note from the database.
 * @param {string} id
 */
export async function deleteNoteFromDB(id) {
  try {
    const doc = await db.get(id);
    await db.remove(doc);

    // Always queue the remote deletion, even when sync is currently disabled
    // or offline: the queue is local-only and survives until a sync can run.
    // Gating on `enabled` would let a later sync resurrect the note from
    // the remote file.
    await addToDeletedNotesQueue(id);
    triggerSyncReconciliation();
  } catch (err) {
    console.error("Failed to delete note from DB:", err);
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
export const TRASH_RETENTION_MS = 60 * 24 * 60 * 60 * 1000;

export async function purgeExpiredTrashedNotes({ triggerSync = true } = {}) {
  try {
    const result = await db.allDocs({
      include_docs: true,
      startkey: 'note_',
      endkey: 'note_\ufff0'
    });
    const expired = result.rows
      .map(row => row.doc)
      .filter(doc => doc && doc.isTrashed && doc.trashedAt && (Date.now() - doc.trashedAt) > TRASH_RETENTION_MS);
    if (!expired.length) return [];

    await db.bulkDocs(expired.map(doc => ({ _id: doc._id, _rev: doc._rev, _deleted: true })));
    for (const doc of expired) await addToDeletedNotesQueue(doc._id);
    if (triggerSync && filenClient) queueSync();
    console.log(`[Trash] Purging ${expired.length} expired trashed note(s)`);
    return expired.map(doc => doc._id);
  } catch (err) {
    console.error('[Trash] Failed to purge expired trashed notes:', err);
    return [];
  }
}

/**
 * Configure and start subscription and synchronization with Filen.
 * @param {Object} settings - Sync settings ({email, password, twoFactorCode, enabled})
 */
export async function startSync(settings) {
  stopSync();

  const hasCredentials = settings.email && settings.password;
  const hasSession = settings.apiKey && settings.masterKeys;

  if (!settings.enabled || (!hasCredentials && !hasSession)) {
    if (onSyncStatusCallback) onSyncStatusCallback('offline');
    return;
  }

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    if (onSyncStatusCallback) onSyncStatusCallback('offline');
    return;
  }

  if (onSyncStatusCallback) onSyncStatusCallback('syncing');

  await initFilenAndSync(settings);
}

/**
 * Handle browser online/offline status changes dynamically.
 */
export function handleNetworkStateChange(isOnline) {
  if (!isOnline) {
    if (onSyncStatusCallback) onSyncStatusCallback('offline');
  } else {
    getSyncSettings().then(settings => {
      if (settings && settings.enabled) {
        if (!filenClient) {
          startSync(settings).catch(() => {});
        } else {
          // Reconnect the realtime socket (it may have dropped while offline),
          // then reconcile in case events were missed.
          filenClient.connectSocket({ onEvent: handleRemoteEvent });
          triggerSyncReconciliation();
        }
      }
    }).catch(err => {
      console.error("[Sync] Error retrieving sync settings on reconnection:", err);
    });
  }
}

/**
 * Stop any active synchronization.
 */
export function stopSync() {
  if (remoteEventTimer) {
    clearTimeout(remoteEventTimer);
    remoteEventTimer = null;
  }
  if (filenClient) filenClient.disconnectSocket();
  filenClient = null;
  if (onSyncStatusCallback) onSyncStatusCallback('offline');
}

// File/folder events pushed by the Filen realtime socket. Only these can
// affect /Apps/Noten/notes; chat/Filen-note events are ignored.
const REMOTE_SYNC_EVENTS = new Set([
  'fileNew', 'fileRestore', 'fileArchiveRestored', 'fileMove', 'fileRename',
  'fileTrash', 'fileArchived', 'fileDeletedPermanent',
  'folderSubCreated', 'folderRestore', 'folderMove', 'folderRename', 'folderTrash',
  'trashEmpty',
]);

function handleRemoteEvent(event) {
  if (event.type === 'passwordChanged') {
    // Credentials changed remotely; stored keys may no longer decrypt.
    filenClient?.disconnectSocket();
    if (onSyncStatusCallback) onSyncStatusCallback('error');
    return;
  }
  if (!REMOTE_SYNC_EVENTS.has(event.type) || !filenClient) return;
  // Drop the cached directory listings so reconciliation sees the change,
  // then reconcile once for a burst of events instead of one sync per event.
  filenClient._invalidateAllDirs();
  if (remoteEventTimer) return;
  remoteEventTimer = setTimeout(() => {
    remoteEventTimer = null;
    queueSync();
  }, 250);
}

/**
 * Clear all local notes and sync queues from the database on logout.
 */
export async function clearAllNotes() {
  try {
    const result = await db.allDocs({
      include_docs: true,
      startkey: 'note_',
      endkey: 'note_\ufff0'
    });

    const docsToDelete = result.rows.map(row => ({
      _id: row.doc._id,
      _rev: row.doc._rev,
      _deleted: true
    }));

    if (docsToDelete.length > 0) {
      await db.bulkDocs(docsToDelete);
    }

    try {
      const deletedQueueDoc = await db.get('_local/deleted_notes');
      await db.remove(deletedQueueDoc);
    } catch (e) {
      // Ignore if deleted notes queue doc does not exist
    }
  } catch (err) {
    console.error("Failed to clear all notes from DB:", err);
    throw err;
  }
}

/**
 * Clear all local data. Used for logging out / purging.
 */
export async function destroyDatabase() {
  stopSync();
  await db.destroy();
  // Re-instantiate database
  window.location.reload();
}


// --- Custom Local-First Sync Reconciliation Logic for Filen ---

async function getDeletedNotesQueue() {
  try {
    const doc = await db.get('_local/deleted_notes');
    return doc.ids || [];
  } catch (err) {
    if (err.status === 404) {
      return [];
    }
    throw err;
  }
}

async function addToDeletedNotesQueue(id) {
  try {
    let doc;
    try {
      doc = await db.get('_local/deleted_notes');
    } catch (err) {
      if (err.status === 404) {
        doc = { _id: '_local/deleted_notes', ids: [] };
      } else {
        throw err;
      }
    }
    if (!doc.ids.includes(id)) {
      doc.ids.push(id);
      await db.put(doc);
    }
  } catch (err) {
    console.error("Failed to add to deleted notes queue:", err);
  }
}

async function removeFromDeletedNotesQueue(id) {
  try {
    const doc = await db.get('_local/deleted_notes');
    doc.ids = doc.ids.filter(item => item !== id);
    await db.put(doc);
  } catch (err) {
    if (err.status !== 404) {
      console.error("Failed to remove from deleted notes queue:", err);
    }
  }
}

let isSyncRunning = false;
let syncQueued = false;

export function triggerSyncReconciliation() {
  if (!filenClient) return;
  queueSync();
}

function queueSync() {
  if (isSyncRunning) {
    syncQueued = true;
    return;
  }

  isSyncRunning = true;
  syncPromise = (async () => {
    try {
      await runSync();
    } catch (err) {
      console.error("[Sync] Error in sync queue:", err);
    } finally {
      isSyncRunning = false;
      if (syncQueued) {
        syncQueued = false;
        queueSync();
      }
    }
  })();
}

async function initFilenAndSync(settings) {
  try {
    filenClient = new FilenClient({
      metadataCache: true
    });

    if (settings.apiKey && settings.masterKeys) {
      // Initialize with existing session keys (v3 private key is decrypted in memory only)
      await filenClient.init({
        apiKey: settings.apiKey,
        masterKeys: settings.masterKeys,
        publicKey: settings.publicKey,
        privateKey: settings.privateKey,
        encryptedPrivateKey: settings.encryptedPrivateKey,
        baseFolderUUID: settings.baseFolderUUID,
        userId: settings.userId,
        authVersion: settings.authVersion,
        metadataCache: true
      });

      // Fetch and update profile info in background if needed
      try {
        const accountInfo = await filenClient.account();
        if (accountInfo) {
          const nickname = accountInfo.nickName || accountInfo.displayName;
          const avatarURL = accountInfo.avatarURL || '';
          const storageUsed = typeof accountInfo.storage === 'number' ? accountInfo.storage : 0;
          const storageTotal = typeof accountInfo.maxStorage === 'number' ? accountInfo.maxStorage : 0;
          let changed = false;
          if (nickname && nickname !== settings.username) {
            settings.username = nickname;
            changed = true;
          }
          if (avatarURL !== settings.avatarURL) {
            settings.avatarURL = avatarURL;
            changed = true;
          }
          if (storageUsed !== settings.storageUsed) {
            settings.storageUsed = storageUsed;
            changed = true;
          }
          if (storageTotal !== settings.storageTotal) {
            settings.storageTotal = storageTotal;
            changed = true;
          }
          if (changed) {
            await saveSyncSettings(settings);
          }
        }
      } catch (e) {
        console.warn("[Sync] Failed to update profile info in background:", e);
      }
    } else if (settings.email && settings.password) {
      // Perform initial login
      await filenClient.login({
        email: settings.email,
        password: settings.password,
        twoFactorCode: settings.twoFactorCode || undefined
      });

      // Fetch nickname, avatar and storage from Filen
      let nickname = settings.email.split('@')[0];
      let avatarURL = '';
      let storageUsed = 0;
      let storageTotal = 0;
      try {
        const accountInfo = await filenClient.account();
        if (accountInfo) {
          if (accountInfo.nickName) nickname = accountInfo.nickName;
          else if (accountInfo.displayName) nickname = accountInfo.displayName;
          if (accountInfo.avatarURL) avatarURL = accountInfo.avatarURL;
          if (typeof accountInfo.storage === 'number') storageUsed = accountInfo.storage;
          if (typeof accountInfo.maxStorage === 'number') storageTotal = accountInfo.maxStorage;
        }
      } catch (e) {
        console.warn("[Sync] Failed to fetch profile info during login:", e);
      }

      const sessionSettings = {
        enabled: true,
        username: nickname,
        avatarURL: avatarURL,
        storageUsed: storageUsed,
        storageTotal: storageTotal,
        email: settings.email,
        apiKey: filenClient.config.apiKey,
        masterKeys: filenClient.config.masterKeys,
        publicKey: filenClient.config.publicKey,
        // Persist only the encrypted private key (v3); the plaintext stays in memory.
        // For v2, config.privateKey is already the server-encrypted form.
        privateKey: filenClient.config.encryptedPrivateKey || filenClient.config.privateKey,
        encryptedPrivateKey: filenClient.config.encryptedPrivateKey || null,
        baseFolderUUID: filenClient.config.baseFolderUUID,
        userId: filenClient.config.userId,
        authVersion: filenClient.config.authVersion
      };

      // Save session settings and discard plaintext email/password
      await saveSyncSettings(sessionSettings);
    } else {
      throw new Error("No credentials or active session keys available");
    }

    // Ensure Directory structure exists
    try {
      await filenClient.mkdir('/Apps/Noten');
    } catch (e) { }
    try {
      await filenClient.mkdir('/Apps/Noten/notes');
    } catch (e) { }

    // Trigger initial sync reconciliation
    queueSync();

    // Push-based sync: the Filen realtime socket notifies us of remote
    // changes (fileNew/fileTrash/...), and handleRemoteEvent reconciles
    // immediately instead of polling every 30s. Reconnects with backoff
    // are handled inside FilenClient.connectSocket.
    filenClient.connectSocket({ onEvent: handleRemoteEvent });

  } catch (err) {
    const isOfflineErr = (typeof navigator !== 'undefined' && !navigator.onLine) ||
      err?.name === 'TypeError' ||
      err?.message?.includes('fetch') ||
      err?.message?.includes('NetworkError');

    filenClient?.disconnectSocket();
    if (isOfflineErr) {
      console.warn("[Sync] Network offline during Filen SDK initialization.");
      if (onSyncStatusCallback) onSyncStatusCallback('offline');
    } else {
      console.error("[Sync] Failed to initialize Filen SDK client:", err);
      if (onSyncStatusCallback) onSyncStatusCallback('error');
    }
    throw err;
  }
}

async function runSync() {
  if (!filenClient) return;
  const settings = await getSyncSettings();
  if (!settings.enabled || !filenClient.isLoggedIn) return;

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    if (onSyncStatusCallback) onSyncStatusCallback('offline');
    return;
  }

  if (onSyncStatusCallback) onSyncStatusCallback('syncing');

  try {
    // 0. Purge locally-expired trash (incl. notes trashed on another
    // device and just downloaded). Queued deletions are handled below in
    // the same pass, so no extra sync round is needed.
    await purgeExpiredTrashedNotes({ triggerSync: false });

    // 1. Process deletions
    const deletedQueue = await getDeletedNotesQueue();
    for (const noteId of deletedQueue) {
      try {
        const filePath = `/Apps/Noten/notes/${noteId}.json`;
        await filenClient.rm(filePath);
        await removeFromDeletedNotesQueue(noteId);
      } catch (err) {
        if (/not found/i.test(err?.message || '')) {
          // Already gone remotely (deleted on another device / via Filen).
          // Treat as success, otherwise this entry blocks every sync forever.
          await removeFromDeletedNotesQueue(noteId);
        } else {
          console.error(`[Sync] Failed to remote delete note ${noteId}:`, err);
          throw err; // Stop sync flow to retry next time
        }
      }
    }

    // 2. Fetch all local notes
    const localResult = await db.allDocs({
      include_docs: true,
      startkey: 'note_',
      endkey: 'note_\ufff0'
    });
    const localDocs = localResult.rows.map(row => row.doc);

    // 3. Fetch remote files in '/Apps/Noten/notes'
    let remoteFiles = [];
    try {
      remoteFiles = await filenClient.readdir('/Apps/Noten/notes');
    } catch (err) {
      // If the folder doesn't exist, create it and proceed with empty remote list
      if (err.message && err.message.includes('not found')) {
        console.warn("[Sync] Remote notes directory not found, creating it...");
        try {
          await filenClient.mkdir('/Apps/Noten');
        } catch (e) { /* may already exist */ }
        try {
          await filenClient.mkdir('/Apps/Noten/notes');
        } catch (e) { /* may already exist */ }
        remoteFiles = [];
      } else {
        console.error("[Sync] Failed to read remote notes directory:", err);
        throw err;
      }
    }

    // Gather stats of remote files to build remoteMap & migrate non-conforming remote files
    const remoteMap = new Map();
    for (const filename of remoteFiles) {
      if (!filename.endsWith('.json')) continue;
      const rawId = filename.substring(0, filename.length - 5);
      const filePath = `/Apps/Noten/notes/${filename}`;

      // Check if remote filename deviates from standard note_[uuid].json
      if (!isValidNoteId(rawId)) {
        try {
          console.log(`[Sync] Remote file "${filename}" has non-conforming ID, migrating on Filen...`);
          const content = await filenClient.readFile(filePath);
          const payload = JSON.parse(new TextDecoder().decode(content));
          const normalizedId = normalizeNoteId(payload._id || rawId);

          payload._id = normalizedId;
          const jsonStr = JSON.stringify(payload);
          const blob = new Blob([jsonStr], { type: 'application/json' });
          const file = new File([blob], `${normalizedId}.json`, {
            type: 'application/json',
            lastModified: payload.updatedAt || Date.now()
          });

          await filenClient.uploadFile({
            parentPath: '/Apps/Noten/notes',
            name: `${normalizedId}.json`,
            data: new TextEncoder().encode(jsonStr),
            lastModified: payload.updatedAt || Date.now()
          });

          // Delete non-conforming file from Filen
          await filenClient.rm(filePath);
          console.log(`[Sync] Successfully migrated remote file "${filename}" to "${normalizedId}.json"`);

          const stats = await filenClient.stat(`/Apps/Noten/notes/${normalizedId}.json`);
          remoteMap.set(normalizedId, { filename: `${normalizedId}.json`, filePath: `/Apps/Noten/notes/${normalizedId}.json`, stats });
          continue;
        } catch (migErr) {
          console.error(`[Sync] Failed to migrate non-conforming remote file ${filename}:`, migErr);
        }
      }

      try {
        const stats = await filenClient.stat(filePath);
        remoteMap.set(rawId, { filename, filePath, stats });
      } catch (err) {
        console.error(`[Sync] Failed to stat remote file ${filePath}:`, err);
      }
    }

    const localMap = new Map(localDocs.map(doc => [doc._id, doc]));

    // Helper functions for file upload and download
    const uploadNoteToFilen = async (localDoc) => {
      const payload = {
        _id: localDoc._id,
        type: localDoc.type,
        updatedAt: localDoc.updatedAt,
        title: localDoc.title,
        body: localDoc.body,
        tags: localDoc.tags,
        color: localDoc.color,
        isPinned: localDoc.isPinned,
        isArchived: localDoc.isArchived,
        isTrashed: localDoc.isTrashed,
        trashedAt: localDoc.trashedAt || null,
        images: localDoc.images || [],
        createdAt: localDoc.createdAt
      };

      // Resolve the parent directory UUID on Filen
      const parentUUID = await filenClient.pathToItemUUID({
        path: '/Apps/Noten/notes',
        type: 'directory'
      });

      if (!parentUUID) {
        throw new Error("Could not resolve parent directory UUID on Filen.");
      }

      const jsonStr = JSON.stringify(payload);
      const item = await filenClient.uploadFile({
        parentPath: '/Apps/Noten/notes',
        name: `${localDoc._id}.json`,
        data: new TextEncoder().encode(jsonStr),
        lastModified: localDoc.updatedAt
      });

      // Update local PouchDB document with sync metadata
      const currentDoc = await db.get(localDoc._id);
      currentDoc.lastSynced = Date.now();
      currentDoc.remoteLastModified = item.lastModified;
      currentDoc.synced = true;
      await db.put(currentDoc);
    };

    const downloadNoteFromFilen = async (filePath, mtimeMs) => {
      const content = await filenClient.readFile(filePath);
      const payload = JSON.parse(new TextDecoder().decode(content));

      const rawId = payload._id || filePath.replace(/^.*[\\/]/, '').replace(/\.json$/i, '');
      const noteId = normalizeNoteId(rawId);
      let existingDoc = null;
      try {
        existingDoc = await db.get(noteId);
      } catch (err) {
        // Note is new locally
      }

      const doc = {
        _id: noteId,
        type: 'note',
        updatedAt: payload.updatedAt,
        title: payload.title || '',
        body: payload.body || '',
        tags: payload.tags || [],
        color: payload.color || 'default',
        isPinned: payload.isPinned || false,
        isArchived: payload.isArchived || false,
        isTrashed: payload.isTrashed || false,
        trashedAt: payload.trashedAt || null,
        images: payload.images || [],
        createdAt: payload.createdAt || Date.now(),
        synced: true,
        lastSynced: Date.now(),
        remoteLastModified: mtimeMs
      };

      if (existingDoc) {
        doc._rev = existingDoc._rev;
      }

      await db.put(doc);

      if (onChangeCallback) {
        onChangeCallback({ id: noteId, doc });
      }
    };

    // 4. Process local docs
    for (const localDoc of localDocs) {
      const remoteItem = remoteMap.get(localDoc._id);

      if (localDoc.remoteLastModified && !remoteItem) {
        // Local note was synced before but is missing from remote, meaning it was deleted remotely.
        // Delete it locally!
        await db.remove(localDoc);
      } else if (!remoteItem) {
        // Local note is not in remote and was not synced yet. Upload it!
        await uploadNoteToFilen(localDoc);
      } else {
        // Note exists in both. Compare timestamps.
        if (localDoc.updatedAt > (localDoc.lastSynced || 0)) {
          // Local is newer. Upload to remote.
          await uploadNoteToFilen(localDoc);
        } else if (remoteItem.stats.mtimeMs > (localDoc.remoteLastModified || 0)) {
          // Remote is newer. Update locally.
          await downloadNoteFromFilen(remoteItem.filePath, remoteItem.stats.mtimeMs);
        } else {
          // Equal. Ensure marked synced locally.
          if (!localDoc.synced) {
            localDoc.synced = true;
            await db.put(localDoc);
          }
        }
      }
    }

    // 5. Process remote items not present locally
    for (const [noteId, remoteItem] of remoteMap.entries()) {
      if (!localMap.has(noteId)) {
        // Was it deleted offline locally?
        const deletedQueueUpdated = await getDeletedNotesQueue();
        if (deletedQueueUpdated.includes(noteId)) {
          // Yes, we deleted it locally offline, so it's in the deleted queue.
          // Trigger its deletion on remote now.
          try {
            await filenClient.rm(remoteItem.filePath);
            await removeFromDeletedNotesQueue(noteId);
          } catch (err) {
            console.error(`[Sync] Failed to remote delete note ${noteId}:`, err);
          }
        } else {
          // No, it's a new remote note. Download it!
          await downloadNoteFromFilen(remoteItem.filePath, remoteItem.stats.mtimeMs);
        }
      }
    }

    if (onSyncStatusCallback) onSyncStatusCallback('online');
  } catch (err) {
    const isOfflineErr = (typeof navigator !== 'undefined' && !navigator.onLine) ||
      err?.name === 'TypeError' ||
      err?.message?.includes('fetch') ||
      err?.message?.includes('NetworkError');

    if (isOfflineErr) {
      console.warn("[Sync] Sync paused: device is offline or network request failed.");
      if (onSyncStatusCallback) onSyncStatusCallback('offline');
    } else {
      console.error("[Sync] Error during sync reconciliation:", err);
      if (onSyncStatusCallback) onSyncStatusCallback('error');
    }
  }
}
