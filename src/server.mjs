import http from 'node:http';
import { realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isIP, isIPv6 } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  aircraftNear, buoysNear, getBuoyObservation, tideStationsNear, getTidePredictions, sources, seed,
} from './index.mjs';

export const VERSION = '0.1.0';

/** Fixed-window limiter keyed by client; IPv6 clients are bucketed by /64. */
export class RateLimiter {
  constructor({ limit = 120, windowMs = 60_000, maxClients = 10_000, now = () => Date.now() } = {}) {
    Object.assign(this, { limit, windowMs, maxClients, now });
    this.hits = new Map(); // ordered by window start, so the first entry is always the oldest
  }
  static key(ip = '') {
    ip = String(ip).replace(/^::ffff:/i, '');
    if (!isIPv6(ip)) return ip;
    const [head, tail = ''] = ip.split('::');
    const a = head ? head.split(':') : [];
    const b = tail ? tail.split(':') : [];
    const full = [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b];
    return full.slice(0, 4).map((g) => parseInt(g || '0', 16).toString(16)).join(':') + '::/64';
  }
  check(ip) {
    const k = RateLimiter.key(ip), t = this.now();
    let e = this.hits.get(k);
    if (!e || t - e.start >= this.windowMs) {
      e = { start: t, count: 0 };
      this.hits.delete(k);
      this.hits.set(k, e);
      if (this.hits.size > this.maxClients) this.hits.delete(this.hits.keys().next().value);
    }
    e.count++;
    return { allowed: e.count <= this.limit, remaining: Math.max(0, this.limit - e.count), retryAfterSec: Math.ceil((e.start + this.windowMs - t) / 1000) };
  }
}

/**
 * Client address behind `hops` trusted reverse proxies. Each proxy appends the peer it saw to
 * X-Forwarded-For, so only the last `hops` entries are trustworthy; anything left of them is
 * supplied by the client and must not be used, or the rate limit could be bypassed at will.
 */
export function clientIp(req, hops = 0) {
  const peer = req.socket.remoteAddress;
  if (!hops) return peer;
  const chain = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim());
  const ip = chain[chain.length - hops];
  return ip && isIP(ip) ? ip : peer;
}

/** Shares identical live lookups for a short time and caps parallel upstream requests. */
export class LiveGate {
  constructor({ ttlMs = 10_000, maxEntries = 200, maxInFlight = 16, now = () => Date.now() } = {}) {
    Object.assign(this, { ttlMs, maxEntries, maxInFlight, now });
    this.cache = new Map();
    this.inFlight = 0;
  }
  async run(key, fn) {
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.value;
    if (this.inFlight >= this.maxInFlight) throw new HttpError(503, 'too many live requests, retry shortly', { 'retry-after': '5' });
    this.inFlight++;
    const value = fn().finally(() => { this.inFlight--; });
    this.cache.delete(key);
    this.cache.set(key, { at: this.now(), value });
    value.catch(() => this.cache.delete(key));
    if (this.cache.size > this.maxEntries) this.cache.delete(this.cache.keys().next().value);
    return value;
  }
}

const qp = (p) => ({
  schema: { type: 'number' }, name: p, in: 'query', required: true,
});
export function openApiSpec() {
  const ok = (d) => ({ 200: { description: d, content: { 'application/json': { schema: { type: 'object' } } } }, 414: { description: 'URL longer than 2048 characters' }, 429: { description: 'Rate limited' }, 503: { description: 'Too many parallel live lookups' } });
  const live = { name: 'live', in: 'query', schema: { type: 'boolean' }, description: 'Use live upstream (falls back to seed).' };
  const id = { name: 'id', in: 'path', required: true, schema: { type: 'string' } };
  return {
    openapi: '3.1.0',
    info: { title: 'Open Air-Sea API', version: VERSION, license: { name: 'MIT', identifier: 'MIT' }, description: 'ADS-B aircraft, NDBC wave buoys and harmonic tides.' },
    paths: {
      '/health': { get: { summary: 'Health', responses: ok('OK') } },
      '/openapi.json': { get: { summary: 'This document', responses: ok('OpenAPI') } },
      '/v1/sources': { get: { summary: 'Upstream sources & licenses', responses: ok('Sources') } },
      '/v1/aircraft/near': { get: { summary: 'ADS-B aircraft near a point', parameters: [qp('lat'), qp('lng'), { name: 'radiusNm', in: 'query', schema: { type: 'number', default: 50 } }, live], responses: ok('Aircraft') } },
      '/v1/buoys/near': { get: { summary: 'NDBC buoys near a point', parameters: [qp('lat'), qp('lng'), { name: 'radiusKm', in: 'query', schema: { type: 'number', default: 300 } }, { name: 'limit', in: 'query', schema: { type: 'integer', default: 10 } }], responses: ok('Buoys') } },
      '/v1/buoys/{id}': { get: { summary: 'Buoy observation', parameters: [id, live], responses: { ...ok('Observation'), 404: { description: 'Unknown station' } } } },
      '/v1/tides/near': { get: { summary: 'Tide stations near a point', parameters: [qp('lat'), qp('lng'), { name: 'radiusKm', in: 'query', schema: { type: 'number', default: 300 } }, { name: 'limit', in: 'query', schema: { type: 'integer', default: 10 } }], responses: ok('Stations') } },
      '/v1/tides/{id}': { get: { summary: 'High/low tide predictions', parameters: [id, live], responses: { ...ok('Predictions'), 404: { description: 'Unknown station' } } } },
    },
  };
}

const MAX_URL_LENGTH = 2048;

/** Linear on purpose: `/\/+$/` backtracks quadratically on a long run of slashes and blocks the event loop. */
function stripTrailingSlashes(path) {
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') end--;
  return path.slice(0, end);
}

class HttpError extends Error { constructor(status, msg, headers) { super(msg); this.status = status; this.headers = headers; } }

export function createApp({ fetchImpl, limiter = new RateLimiter(), liveGate = new LiveGate(), allowLive = true, trustProxy = 0 } = {}) {
  const hops = Math.max(0, Math.floor(Number(trustProxy)) || 0);
  const handler = async (req, res) => {
    const send = (status, body, extra = {}) => {
      const json = JSON.stringify(body);
      const headers = {
        'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*',
        'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'; frame-ancestors 'none'", ...extra,
      };
      if (status === 200 && req.method === 'GET') {
        const etag = `"${createHash('sha1').update(json).digest('base64url').slice(0, 20)}"`;
        headers.etag = etag; headers['cache-control'] = 'public, max-age=30';
        if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
      }
      res.writeHead(status, headers);
      res.end(req.method === 'HEAD' ? undefined : json);
    };
    try {
      if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, HEAD, OPTIONS' }); return res.end(); }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method not allowed');
      const rl = limiter.check(clientIp(req, hops));
      if (!rl.allowed) return send(429, { error: 'rate limit exceeded' }, { 'retry-after': String(rl.retryAfterSec) });

      const parse = (fn, what) => { try { return fn(); } catch { throw new HttpError(400, `malformed ${what}`); } };
      if (req.url.length > MAX_URL_LENGTH) throw new HttpError(414, 'url too long');
      const url = parse(() => new URL(req.url, 'http://x'), 'url');
      const path = stripTrailingSlashes(url.pathname) || '/';
      const q = url.searchParams;
      const live = allowLive && /^(1|true)$/i.test(q.get('live') ?? '');
      const opt = (k, d) => (q.has(k) && String(q.get(k)).trim() !== '' ? q.get(k) : d);
      const reqCoord = (k) => {
        const v = q.get(k);
        if (v === null || v === undefined || String(v).trim() === '') {
          throw new HttpError(400, `missing required query parameter: ${k}`);
        }
        return v;
      };
      const guard = (fn) => { try { return fn(); } catch (e) { if (e instanceof RangeError) throw new HttpError(400, e.message); throw e; } };
      const guardA = async (key, fn) => { try { return await (live ? liveGate.run(key, fn) : fn()); } catch (e) { if (e instanceof RangeError) throw new HttpError(400, e.message); throw e; } };

      if (path === '/health') return send(200, { ok: true, version: VERSION, buoys: seed.buoys.length, tideStations: seed.tideStations.length });
      if (path === '/openapi.json') return send(200, openApiSpec());
      if (path === '/v1/sources') return send(200, sources);
      if (path === '/v1/aircraft/near') {
        const lat = reqCoord('lat'), lng = reqCoord('lng');
        const radiusNm = opt('radiusNm', 50);
        const aircraft = await guardA(`aircraft ${Number(lat)} ${Number(lng)} ${Number(radiusNm)}`, () => aircraftNear(lat, lng, { radiusNm, live, fetchImpl }));
        return send(200, {
          count: aircraft.length,
          isLive: Boolean(aircraft.isLive),
          fallback: Boolean(aircraft.fallback),
          liveError: aircraft.liveError ?? null,
          aircraft,
        });
      }
      if (path === '/v1/buoys/near') {
        const lat = reqCoord('lat'), lng = reqCoord('lng');
        const buoys = guard(() => buoysNear(lat, lng, { radiusKm: opt('radiusKm', 300), limit: opt('limit', 10) }));
        return send(200, { count: buoys.length, buoys });
      }
      if (path === '/v1/tides/near') {
        const lat = reqCoord('lat'), lng = reqCoord('lng');
        const stations = guard(() => tideStationsNear(lat, lng, { radiusKm: opt('radiusKm', 300), limit: opt('limit', 10) }));
        return send(200, { count: stations.length, stations });
      }
      let m;
      if ((m = path.match(/^\/v1\/buoys\/([^/]+)$/))) {
        const stationId = parse(() => decodeURIComponent(m[1]), 'station id');
        const o = await guardA(`buoy ${stationId}`, () => getBuoyObservation(stationId, { live, fetchImpl }));
        if (!o) throw new HttpError(404, 'unknown buoy');
        return send(200, o);
      }
      if ((m = path.match(/^\/v1\/tides\/([^/]+)$/))) {
        const stationId = parse(() => decodeURIComponent(m[1]), 'station id');
        const o = await guardA(`tide ${stationId}`, () => getTidePredictions(stationId, { live, fetchImpl }));
        if (!o) throw new HttpError(404, 'unknown tide station');
        return send(200, o);
      }
      throw new HttpError(404, 'not found');
    } catch (e) {
      if (e instanceof HttpError) return send(e.status, { error: e.message }, e.headers);
      return send(500, { error: 'internal error' });
    }
  };
  return handler;
}

export function createServer(opts = {}) {
  const server = http.createServer({ headersTimeout: 10_000, requestTimeout: 15_000 }, createApp(opts));
  server.maxConnections = 1000;
  return server;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return (
      pathToFileURL(realpathSync(process.argv[1])).href ===
      pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href
    );
  } catch {
    return false;
  }
})();

if (isMain) {
  const port = Number(process.env.PORT ?? 8787), host = process.env.HOST ?? '127.0.0.1';
  createServer({ trustProxy: process.env.TRUST_PROXY }).listen(port, host, () => console.log(`open-air-sea on http://${host}:${port}`));
}
