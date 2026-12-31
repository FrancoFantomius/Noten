// Filen API endpoints and shared constants.

export const GATEWAY_URLS = [
  'https://gateway.filen.io', 'https://gateway.filen.net',
  'https://gateway.filen-1.net', 'https://gateway.filen-2.net',
  'https://gateway.filen-3.net', 'https://gateway.filen-4.net',
  'https://gateway.filen-5.net', 'https://gateway.filen-6.net',
];
export const INGEST_URLS = GATEWAY_URLS.map(u => u.replace('gateway', 'ingest'));
export const EGEST_URLS = GATEWAY_URLS.map(u => u.replace('gateway', 'egest'));
export const CHUNK_SIZE = 1024 * 1024;
export const CACHE_TTL = 10_000; // ms; listings are reused within a sync pass, refreshed on readdir()
export const CHARSET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

export function randomString(length) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => CHARSET[b % CHARSET.length]).join('');
}
