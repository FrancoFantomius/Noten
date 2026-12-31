// Low-level encoding / hashing / WebCrypto helpers shared by the Filen modules.

import { randomString } from './constants.js';

export const te = new TextEncoder();

export function b64encode(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export function b64decode(str) {
  const bin = atob(str);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
export const toHex = (bytes) => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
export const fromHex = (hex) => {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
  return bytes;
};
export const isHex = (s) => typeof s === 'string' && /^[0-9a-fA-F]+$/.test(s) && s.length % 2 === 0;

export async function digest(algo, data) {
  return new Uint8Array(await crypto.subtle.digest(algo, typeof data === 'string' ? te.encode(data) : data));
}
export async function sha512Hex(data) { return toHex(await digest('SHA-512', data)); }
export async function sha1Hex(data) { return toHex(await digest('SHA-1', data)); }

export async function hmacSha256Hex(keyBytes, data) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, typeof data === 'string' ? te.encode(data) : data)));
}

export async function pbkdf2(password, salt, iterations, bitLength) {
  const key = await crypto.subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-512', salt: te.encode(salt), iterations },
    key, bitLength));
}

export function importAesKey(raw, usages) {
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, usages);
}

export async function encryptDataChunk(plain, fileKey) {
  // File encryption v2: 32-char ASCII key, 12-char ASCII IV prepended, AES-256-GCM.
  const iv = te.encode(randomString(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await importAesKey(te.encode(fileKey), ['encrypt']), plain);
  return new Uint8Array([...iv, ...new Uint8Array(ct)]);
}

export async function decryptDataChunk(cipher, fileKey, version) {
  const iv = cipher.subarray(0, 12);
  const keyRaw = version === 3 && isHex(fileKey) && fileKey.length === 64 ? fromHex(fileKey) : te.encode(fileKey);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await importAesKey(keyRaw, ['decrypt']), cipher.subarray(12));
  return new Uint8Array(plain);
}

export function normalizeMasterKeys(input) {
  if (!input) return [];
  if (Array.isArray(input)) return input.filter(Boolean);
  if (typeof input === 'string') return input.split('|').filter(Boolean);
  return [];
}

export function toMs(timestamp) {
  const now = Date.now();
  return Math.abs(now - timestamp) < Math.abs(now - timestamp * 1000) ? timestamp : Math.floor(timestamp * 1000);
}
