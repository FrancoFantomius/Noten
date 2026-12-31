/**
 * Noten - Database facade.
 *
 * Wires the IndexedDB store, settings, notes and Filen sync modules
 * together and exposes the public API used by app.js. All db-related code
 * lives in this folder; app.js must not touch IndexedDB or Filen sync
 * internals directly.
 */

import { createStore } from './store.js';
import { createSettings } from './settings.js';
import { createNotes, TRASH_RETENTION_MS } from './notes.js';
import { createSync } from './sync.js';

export { UUID_REGEX, NOTE_ID_REGEX, isValidNoteId, generateNoteId, normalizeNoteId } from './ids.js';
export { TRASH_RETENTION_MS };

const store = createStore();
const settings = createSettings(store);

let onChangeCallback = null;
let onSyncStatusCallback = null;

const hooks = {
  notify: (change) => onChangeCallback?.(change),
  onSyncStatus: (status) => onSyncStatusCallback?.(status),
  triggerSync: () => {},
};

const notes = createNotes({ store, settings, hooks });
const sync = createSync({ store, settings, notes, hooks });

// Notes and sync talk to each other through hooks, wired once here.
hooks.triggerSync = () => sync.triggerSyncReconciliation();

/**
 * Register callbacks for external event changes
 */
export function registerCallbacks(onChange, onSyncStatus) {
  onChangeCallback = onChange;
  onSyncStatusCallback = onSyncStatus;
}

export const { getSyncSettings, saveSyncSettings } = settings;
export const {
  saveNote,
  getNote,
  loadAllNotes,
  deleteNoteFromDB,
  purgeExpiredTrashedNotes,
  clearAllNotes,
} = notes;
export const { startSync, handleNetworkStateChange, stopSync, triggerSyncReconciliation } = sync;

/**
 * Clear all local data. Used for logging out / purging.
 */
export async function destroyDatabase() {
  stopSync();
  await store.deleteDatabase();
  // Re-instantiate database
  window.location.reload();
}
