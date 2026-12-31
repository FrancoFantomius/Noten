// Realtime socket for the Filen v3 API — port of the official SDK's
// src/socket/index.ts (Socket.io EIO 3 over a plain WebSocket).
// Methods are mixed into FilenClient by client.js.
//
// The server only pushes *events* (fileNew, fileTrash, ...), not file
// contents. Callers react to an event by invalidating the directory cache
// and re-running reconciliation, which then re-lists the notes directory
// and downloads only files whose mtime changed.

const SOCKET_URL = 'https://socket.filen.io';
const RECONNECT_DELAY = 1000;
const MAX_RECONNECT_DELAY = 30000;
const RECONNECT_MULTIPLIER = 1.5;
const DEFAULT_PING_INTERVAL = 15000;

// Socket.io packet / message types (EIO 3).
const PACKET = { CONNECT: '0', DISCONNECT: '1', PING: '2', PONG: '3', MESSAGE: '4', UPGRADE: '5', NOOP: '6' };
const MESSAGE = { CONNECT: '0', DISCONNECT: '1', EVENT: '2', ACK: '3', ERROR: '4', BINARY_EVENT: '5', BINARY_ACK: '6' };

// Server event names -> canonical types (kebab-case and camelCase both arrive).
const EVENT_MAPPINGS = {
  'new-event': 'newEvent', newEvent: 'newEvent',
  'file-rename': 'fileRename', fileRename: 'fileRename',
  'file-archive-restored': 'fileArchiveRestored', fileArchiveRestored: 'fileArchiveRestored',
  'file-new': 'fileNew', fileNew: 'fileNew',
  'file-restore': 'fileRestore', fileRestore: 'fileRestore',
  'file-move': 'fileMove', fileMove: 'fileMove',
  'file-trash': 'fileTrash', fileTrash: 'fileTrash',
  'file-archived': 'fileArchived', fileArchived: 'fileArchived',
  'file-deleted-permanent': 'fileDeletedPermanent', fileDeletedPermanent: 'fileDeletedPermanent',
  'folder-rename': 'folderRename', folderRename: 'folderRename',
  'folder-trash': 'folderTrash', folderTrash: 'folderTrash',
  'folder-move': 'folderMove', folderMove: 'folderMove',
  'folder-sub-created': 'folderSubCreated', folderSubCreated: 'folderSubCreated',
  'folder-restore': 'folderRestore', folderRestore: 'folderRestore',
  'folder-color-changed': 'folderColorChanged', folderColorChanged: 'folderColorChanged',
  'trash-empty': 'trashEmpty', trashEmpty: 'trashEmpty',
  passwordChanged: 'passwordChanged',
  'item-favorite': 'itemFavorite', itemFavorite: 'itemFavorite',
  // Chat / Filen-note events are irrelevant to this app; mapped so they
  // are recognised and dropped instead of treated as unknown noise.
  chatMessageNew: 'chatMessageNew', chatTyping: 'chatTyping', chatMessageDelete: 'chatMessageDelete',
  chatMessageEdited: 'chatMessageEdited', chatMessageEmbedDisabled: 'chatMessageEmbedDisabled',
  chatConversationsNew: 'chatConversationsNew', chatConversationDeleted: 'chatConversationDeleted',
  chatConversationParticipantLeft: 'chatConversationParticipantLeft',
  chatConversationParticipantNew: 'chatConversationParticipantNew',
  chatConversationNameEdited: 'chatConversationNameEdited',
  contactRequestReceived: 'contactRequestReceived',
  noteContentEdited: 'noteContentEdited', noteArchived: 'noteArchived', noteDeleted: 'noteDeleted',
  noteTitleEdited: 'noteTitleEdited', noteParticipantPermissions: 'noteParticipantPermissions',
  noteRestored: 'noteRestored', noteParticipantRemoved: 'noteParticipantRemoved',
  noteParticipantNew: 'noteParticipantNew', noteNew: 'noteNew',
};

export const socketMethods = {
  // Connect (or reconnect) the realtime socket. `onEvent` receives
  // { type, data? } for every mapped server event. Safe to call again
  // after a disconnect; a duplicate call while connecting/connected is a no-op.
  connectSocket({ onEvent } = {}) {
    if (typeof WebSocket === 'undefined') return;
    if (this._socketConnecting || this.isSocketConnected()) return;
    const apiKey = this.config.apiKey;
    if (!apiKey || apiKey.length < 32 || apiKey === 'anonymous') return;

    this._socketApiKey = apiKey;
    this._socketOnEvent = onEvent || this._socketOnEvent || (() => {});
    this._socketShouldReconnect = true;
    this._socketReconnectDelay = RECONNECT_DELAY;
    this._socketConnecting = true;
    this._socketConnect();
  },

  disconnectSocket() {
    this._socketShouldReconnect = false;
    this._socketCleanup();
  },

  isSocketConnected() {
    return !!this._socket && this._socket.readyState === WebSocket.OPEN;
  },

  _socketConnect() {
    try {
      this._socketCleanup();
      this._socketConnecting = true;
      const params = new URLSearchParams({ EIO: '3', transport: 'websocket', t: String(Date.now()) });
      this._socket = new WebSocket(`wss://${new URL(SOCKET_URL).host}/socket.io/?${params}`);
      this._socket.onopen = () => { this._socketConnecting = false; this._socketReconnectDelay = RECONNECT_DELAY; };
      this._socket.onmessage = (event) => this._socketHandleMessage(event.data);
      this._socket.onerror = () => { this._socketConnecting = false; };
      this._socket.onclose = () => {
        this._socketConnecting = false;
        if (this._socketShouldReconnect && this._socketApiKey) this._socketScheduleReconnect();
      };
    } catch {
      this._socketConnecting = false;
    }
  },

  _socketScheduleReconnect() {
    if (this._socketReconnectTimeout) return;
    this._socketReconnectTimeout = setTimeout(() => {
      this._socketReconnectTimeout = null;
      if (this._socketShouldReconnect && !this.isSocketConnected() && !this._socketConnecting) {
        this._socketConnecting = true;
        this._socketConnect();
      }
    }, this._socketReconnectDelay);
    this._socketReconnectDelay = Math.min(this._socketReconnectDelay * RECONNECT_MULTIPLIER, MAX_RECONNECT_DELAY);
  },

  _socketHandleMessage(data) {
    try {
      const packetType = data.charAt(0);
      const payload = data.substring(1);
      if (packetType === PACKET.CONNECT) {
        // Handshake: join the default namespace and authenticate.
        const config = JSON.parse(payload);
        this._socketPingInterval = parseInt(config?.pingInterval ?? '15000', 10) || DEFAULT_PING_INTERVAL;
        this._socketSendRaw(PACKET.MESSAGE + MESSAGE.CONNECT);
        this._socketSendEvent('authed', Date.now());
        this._socketStartPing();
      } else if (packetType === PACKET.PING) {
        this._socketSendRaw(PACKET.PONG);
      } else if (packetType === PACKET.MESSAGE) {
        const messageType = payload.charAt(0);
        if (messageType !== MESSAGE.EVENT) return;
        const parsed = JSON.parse(payload.substring(1));
        if (!Array.isArray(parsed) || !parsed.length) return;
        const [eventName, eventData] = parsed;
        if (eventName === 'authFailed') {
          this.disconnectSocket();
          return;
        }
        if (eventName === 'authed') {
          if (eventData === false) this._socketSendEvent('auth', { apiKey: this._socketApiKey });
          return;
        }
        const type = EVENT_MAPPINGS[eventName];
        if (type) this._socketOnEvent?.({ type, data: eventData });
      }
    } catch (err) {
      console.warn('[Socket] Failed to handle message:', err);
    }
  },

  _socketStartPing() {
    clearInterval(this._socketPingTimer);
    this._socketPingTimer = setInterval(() => {
      if (!this.isSocketConnected()) return;
      this._socketSendRaw(PACKET.PING);
      this._socketSendEvent('authed', Date.now());
    }, this._socketPingInterval || DEFAULT_PING_INTERVAL);
  },

  _socketSendRaw(packet) {
    if (!this.isSocketConnected()) return;
    try { this._socket.send(packet); } catch {}
  },

  _socketSendEvent(event, data) {
    if (!this.isSocketConnected()) return;
    try { this._socket.send(PACKET.MESSAGE + MESSAGE.EVENT + JSON.stringify(data !== undefined ? [event, data] : [event])); } catch {}
  },

  _socketCleanup() {
    clearInterval(this._socketPingTimer); this._socketPingTimer = null;
    clearTimeout(this._socketReconnectTimeout); this._socketReconnectTimeout = null;
    this._socketConnecting = false;
    if (this._socket) {
      this._socket.onopen = this._socket.onmessage = this._socket.onerror = this._socket.onclose = null;
      if (this._socket.readyState === WebSocket.OPEN || this._socket.readyState === WebSocket.CONNECTING) {
        try { this._socket.close(); } catch {}
      }
      this._socket = null;
    }
  },
};
