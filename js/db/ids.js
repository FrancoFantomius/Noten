/**
 * Noten - Note ID validation and generation.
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
