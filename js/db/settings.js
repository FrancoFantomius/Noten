/**
 * Noten - Local-only settings and deleted-notes queue.
 *
 * Both live in the `meta` object store under `_local/*` keys and are never
 * synchronized to Filen.
 */

const SYNC_SETTINGS_ID = '_local/sync_settings';
const DELETED_NOTES_ID = '_local/deleted_notes';

export function createSettings(store) {
  return {
    /**
     * Get local-only sync settings (not synchronized to remote server).
     */
    async getSyncSettings() {
      const doc = await store.getMeta(SYNC_SETTINGS_ID);
      if (!doc) {
        return { email: '', password: '', twoFactorCode: '', username: '', avatarURL: '', storageUsed: 0, storageTotal: 0, enabled: false };
      }
      return doc;
    },

    /**
     * Save sync settings locally.
     */
    async saveSyncSettings(settings) {
      try {
        await store.putMeta({
          _id: SYNC_SETTINGS_ID,
          ...settings,
        });
      } catch (err) {
        console.error('Failed to save sync settings:', err);
        throw err;
      }
    },

    async getDeletedNotesQueue() {
      const doc = await store.getMeta(DELETED_NOTES_ID);
      return doc?.ids || [];
    },

    async addToDeletedNotesQueue(id) {
      try {
        const doc = (await store.getMeta(DELETED_NOTES_ID)) || { _id: DELETED_NOTES_ID, ids: [] };
        if (!doc.ids.includes(id)) {
          doc.ids.push(id);
          await store.putMeta(doc);
        }
      } catch (err) {
        console.error('Failed to add to deleted notes queue:', err);
      }
    },

    async removeFromDeletedNotesQueue(id) {
      try {
        const doc = await store.getMeta(DELETED_NOTES_ID);
        if (!doc) return;
        doc.ids = doc.ids.filter((item) => item !== id);
        await store.putMeta(doc);
      } catch (err) {
        console.error('Failed to remove from deleted notes queue:', err);
      }
    },
  };
}
