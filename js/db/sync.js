/**
 * Noten - Filen sync reconciliation.
 *
 * Custom local-first sync: local notes are stored as individual JSON files
 * in `/Apps/Noten/notes` on Filen, reconciled by timestamp
 * (`updatedAt` / `lastSynced` / `remoteLastModified`) rather than by a
 * replication protocol. All local persistence goes through the IndexedDB
 * store and the settings/deleted-queue helpers; remote downloads are the
 * only mutations that notify the app (via `hooks.notify`).
 */

import { FilenClient } from '../filen/index.js';
import { isValidNoteId, normalizeNoteId } from './ids.js';

// File/folder events pushed by the Filen realtime socket. Only these can
// affect /Apps/Noten/notes; chat/Filen-note events are ignored.
const REMOTE_SYNC_EVENTS = new Set([
  'fileNew', 'fileRestore', 'fileArchiveRestored', 'fileMove', 'fileRename',
  'fileTrash', 'fileArchived', 'fileDeletedPermanent',
  'folderSubCreated', 'folderRestore', 'folderMove', 'folderRename', 'folderTrash',
  'trashEmpty',
]);

export function createSync({ store, settings, notes, hooks }) {
  let filenClient = null;
  let syncPromise = Promise.resolve();
  let remoteEventTimer = null;
  let isSyncRunning = false;
  let syncQueued = false;

  /**
   * Configure and start subscription and synchronization with Filen.
   * @param {Object} settings - Sync settings ({email, password, twoFactorCode, enabled})
   */
  async function startSync(settingsInput) {
    stopSync();

    const hasCredentials = settingsInput.email && settingsInput.password;
    const hasSession = settingsInput.apiKey && settingsInput.masterKeys;

    if (!settingsInput.enabled || (!hasCredentials && !hasSession)) {
      hooks.onSyncStatus('offline');
      return;
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      hooks.onSyncStatus('offline');
      return;
    }

    hooks.onSyncStatus('syncing');

    await initFilenAndSync(settingsInput);
  }

  /**
   * Handle browser online/offline status changes dynamically.
   */
  function handleNetworkStateChange(isOnline) {
    if (!isOnline) {
      hooks.onSyncStatus('offline');
    } else {
      settings.getSyncSettings().then((syncSettings) => {
        if (syncSettings && syncSettings.enabled) {
          if (!filenClient) {
            startSync(syncSettings).catch(() => {});
          } else {
            // Reconnect the realtime socket (it may have dropped while offline),
            // then reconcile in case events were missed.
            filenClient.connectSocket({ onEvent: handleRemoteEvent });
            triggerSyncReconciliation();
          }
        }
      }).catch((err) => {
        console.error('[Sync] Error retrieving sync settings on reconnection:', err);
      });
    }
  }

  /**
   * Stop any active synchronization.
   */
  function stopSync() {
    if (remoteEventTimer) {
      clearTimeout(remoteEventTimer);
      remoteEventTimer = null;
    }
    if (filenClient) filenClient.disconnectSocket();
    filenClient = null;
    hooks.onSyncStatus('offline');
  }

  function handleRemoteEvent(event) {
    if (event.type === 'passwordChanged') {
      // Credentials changed remotely; stored keys may no longer decrypt.
      filenClient?.disconnectSocket();
      hooks.onSyncStatus('error');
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

  function triggerSyncReconciliation() {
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
        console.error('[Sync] Error in sync queue:', err);
      } finally {
        isSyncRunning = false;
        if (syncQueued) {
          syncQueued = false;
          queueSync();
        }
      }
    })();
  }

  async function initFilenAndSync(syncSettings) {
    try {
      filenClient = new FilenClient({
        metadataCache: true,
      });

      if (syncSettings.apiKey && syncSettings.masterKeys) {
        // Initialize with existing session keys (v3 private key is decrypted in memory only)
        await filenClient.init({
          apiKey: syncSettings.apiKey,
          masterKeys: syncSettings.masterKeys,
          publicKey: syncSettings.publicKey,
          privateKey: syncSettings.privateKey,
          encryptedPrivateKey: syncSettings.encryptedPrivateKey,
          baseFolderUUID: syncSettings.baseFolderUUID,
          userId: syncSettings.userId,
          authVersion: syncSettings.authVersion,
          metadataCache: true,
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
            if (nickname && nickname !== syncSettings.username) {
              syncSettings.username = nickname;
              changed = true;
            }
            if (avatarURL !== syncSettings.avatarURL) {
              syncSettings.avatarURL = avatarURL;
              changed = true;
            }
            if (storageUsed !== syncSettings.storageUsed) {
              syncSettings.storageUsed = storageUsed;
              changed = true;
            }
            if (storageTotal !== syncSettings.storageTotal) {
              syncSettings.storageTotal = storageTotal;
              changed = true;
            }
            if (changed) {
              await settings.saveSyncSettings(syncSettings);
            }
          }
        } catch (e) {
          console.warn('[Sync] Failed to update profile info in background:', e);
        }
      } else if (syncSettings.email && syncSettings.password) {
        // Perform initial login
        await filenClient.login({
          email: syncSettings.email,
          password: syncSettings.password,
          twoFactorCode: syncSettings.twoFactorCode || undefined,
        });

        // Fetch nickname, avatar and storage from Filen
        let nickname = syncSettings.email.split('@')[0];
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
          console.warn('[Sync] Failed to fetch profile info during login:', e);
        }

        const sessionSettings = {
          enabled: true,
          username: nickname,
          avatarURL: avatarURL,
          storageUsed: storageUsed,
          storageTotal: storageTotal,
          email: syncSettings.email,
          apiKey: filenClient.config.apiKey,
          masterKeys: filenClient.config.masterKeys,
          publicKey: filenClient.config.publicKey,
          // Persist only the encrypted private key (v3); the plaintext stays in memory.
          // For v2, config.privateKey is already the server-encrypted form.
          privateKey: filenClient.config.encryptedPrivateKey || filenClient.config.privateKey,
          encryptedPrivateKey: filenClient.config.encryptedPrivateKey || null,
          baseFolderUUID: filenClient.config.baseFolderUUID,
          userId: filenClient.config.userId,
          authVersion: filenClient.config.authVersion,
        };

        // Save session settings and discard plaintext email/password
        await settings.saveSyncSettings(sessionSettings);
      } else {
        throw new Error('No credentials or active session keys available');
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
        console.warn('[Sync] Network offline during Filen SDK initialization.');
        hooks.onSyncStatus('offline');
      } else {
        console.error('[Sync] Failed to initialize Filen SDK client:', err);
        hooks.onSyncStatus('error');
      }
      throw err;
    }
  }

  async function runSync() {
    if (!filenClient) return;
    const syncSettings = await settings.getSyncSettings();
    if (!syncSettings.enabled || !filenClient.isLoggedIn) return;

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      hooks.onSyncStatus('offline');
      return;
    }

    hooks.onSyncStatus('syncing');

    try {
      // 0. Purge locally-expired trash (incl. notes trashed on another
      // device and just downloaded). Queued deletions are handled below in
      // the same pass, so no extra sync round is needed.
      await notes.purgeExpiredTrashedNotes({ triggerSync: false });

      // 1. Process deletions
      const deletedQueue = await settings.getDeletedNotesQueue();
      for (const noteId of deletedQueue) {
        try {
          const filePath = `/Apps/Noten/notes/${noteId}.json`;
          await filenClient.rm(filePath);
          await settings.removeFromDeletedNotesQueue(noteId);
        } catch (err) {
          if (/not found/i.test(err?.message || '')) {
            // Already gone remotely (deleted on another device / via Filen).
            // Treat as success, otherwise this entry blocks every sync forever.
            await settings.removeFromDeletedNotesQueue(noteId);
          } else {
            console.error(`[Sync] Failed to remote delete note ${noteId}:`, err);
            throw err; // Stop sync flow to retry next time
          }
        }
      }

      // 2. Fetch all local notes
      const localDocs = await store.getNotesInRange('note_', 'note_\ufff0');

      // 3. Fetch remote files in '/Apps/Noten/notes'
      let remoteFiles = [];
      try {
        remoteFiles = await filenClient.readdir('/Apps/Noten/notes');
      } catch (err) {
        // If the folder doesn't exist, create it and proceed with empty remote list
        if (err.message && err.message.includes('not found')) {
          console.warn('[Sync] Remote notes directory not found, creating it...');
          try {
            await filenClient.mkdir('/Apps/Noten');
          } catch (e) { /* may already exist */ }
          try {
            await filenClient.mkdir('/Apps/Noten/notes');
          } catch (e) { /* may already exist */ }
          remoteFiles = [];
        } else {
          console.error('[Sync] Failed to read remote notes directory:', err);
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

            await filenClient.uploadFile({
              parentPath: '/Apps/Noten/notes',
              name: `${normalizedId}.json`,
              data: new TextEncoder().encode(jsonStr),
              lastModified: payload.updatedAt || Date.now(),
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

      const localMap = new Map(localDocs.map((doc) => [doc._id, doc]));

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
          createdAt: localDoc.createdAt,
        };

        // Resolve the parent directory UUID on Filen
        const parentUUID = await filenClient.pathToItemUUID({
          path: '/Apps/Noten/notes',
          type: 'directory',
        });

        if (!parentUUID) {
          throw new Error('Could not resolve parent directory UUID on Filen.');
        }

        const jsonStr = JSON.stringify(payload);
        const item = await filenClient.uploadFile({
          parentPath: '/Apps/Noten/notes',
          name: `${localDoc._id}.json`,
          data: new TextEncoder().encode(jsonStr),
          lastModified: localDoc.updatedAt,
        });

        // Update local document with sync metadata
        const currentDoc = await store.getNote(localDoc._id);
        if (currentDoc) {
          currentDoc.lastSynced = Date.now();
          currentDoc.remoteLastModified = item.lastModified;
          currentDoc.synced = true;
          await store.putNote(currentDoc);
        }
      };

      const downloadNoteFromFilen = async (filePath, mtimeMs) => {
        const content = await filenClient.readFile(filePath);
        const payload = JSON.parse(new TextDecoder().decode(content));

        const rawId = payload._id || filePath.replace(/^.*[\\/]/, '').replace(/\.json$/i, '');
        const noteId = normalizeNoteId(rawId);
        const existingDoc = await store.getNote(noteId);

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
          remoteLastModified: mtimeMs,
        };

        await store.putNote(doc);

        hooks.notify({ id: noteId, doc });
      };

      // 4. Process local docs
      for (const localDoc of localDocs) {
        const remoteItem = remoteMap.get(localDoc._id);

        if (localDoc.remoteLastModified && !remoteItem) {
          // Local note was synced before but is missing from remote, meaning it was deleted remotely.
          // Delete it locally!
          await store.deleteNote(localDoc._id);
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
              await store.putNote(localDoc);
            }
          }
        }
      }

      // 5. Process remote items not present locally
      for (const [noteId, remoteItem] of remoteMap.entries()) {
        if (!localMap.has(noteId)) {
          // Was it deleted offline locally?
          const deletedQueueUpdated = await settings.getDeletedNotesQueue();
          if (deletedQueueUpdated.includes(noteId)) {
            // Yes, we deleted it locally offline, so it's in the deleted queue.
            // Trigger its deletion on remote now.
            try {
              await filenClient.rm(remoteItem.filePath);
              await settings.removeFromDeletedNotesQueue(noteId);
            } catch (err) {
              console.error(`[Sync] Failed to remote delete note ${noteId}:`, err);
            }
          } else {
            // No, it's a new remote note. Download it!
            await downloadNoteFromFilen(remoteItem.filePath, remoteItem.stats.mtimeMs);
          }
        }
      }

      hooks.onSyncStatus('online');
    } catch (err) {
      const isOfflineErr = (typeof navigator !== 'undefined' && !navigator.onLine) ||
        err?.name === 'TypeError' ||
        err?.message?.includes('fetch') ||
        err?.message?.includes('NetworkError');

      if (isOfflineErr) {
        console.warn('Sync paused: device is offline or network request failed.');
        hooks.onSyncStatus('offline');
      } else {
        console.error('Error during sync reconciliation:', err);
        hooks.onSyncStatus('error');
      }
    }
  }

  return { startSync, handleNetworkStateChange, stopSync, triggerSyncReconciliation };
}
