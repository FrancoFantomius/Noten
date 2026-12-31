// HTTP transport for the Filen v3 API. Mixed into FilenClient by client.js.

import { GATEWAY_URLS, pick } from './constants.js';
import { sha512Hex } from './utils.js';

export const httpMethods = {
  async request(method, endpoint, data, { url, apiKey, headers = {}, raw = false } = {}) {
    const base = url || pick(GATEWAY_URLS);
    const reqHeaders = {
      Authorization: `Bearer ${apiKey || this.config.apiKey || 'anonymous'}`,
      Accept: 'application/json, text/plain, */*',
      ...headers,
    };
    let body;
    if (data instanceof Uint8Array || data instanceof ArrayBuffer) {
      body = data; // chunk uploads: no Checksum header, no JSON body
    } else if (data !== undefined) {
      body = JSON.stringify(data);
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders.Checksum = await sha512Hex(body);
    }
    const res = await fetch(base + endpoint, { method, headers: reqHeaders, body });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { const j = await res.json(); if (j?.message) msg = j.message; } catch {}
      throw new Error(msg);
    }
    if (raw) return new Uint8Array(await res.arrayBuffer());
    const json = await res.json();
    if (json && typeof json.status === 'boolean' && !json.status) throw new Error(json.message || json.code || 'API error');
    // SDK unwraps {status, data} envelopes.
    return json?.data !== undefined ? json.data : json;
  },
};
