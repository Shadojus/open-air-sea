import http from 'node:http';
import { realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isIPv6 } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  aircraftNear, buoysNear, getBuoyObservation, tideStationsNear, getTidePredictions, sources, seed,
} from './index.mjs';

export const VERSION = '0.1.0';

/** Fixed-window limiter keyed by client; IPv6 clients are bucketed by /64. */
export class RateLimiter {
  constructor({ limit = 120, windowMs = 60_000, now = () => Date.now() } = {}) {
    Object.assign(this, { limit, windowMs, now });
    this.hits = new Map();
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
    if (!e || t - e.start >= this.windowMs) { e = { start: t, count: 0 }; this.hits.set(k, e); }
    e.count++;
    if (this.hits.size > 10_000) for (const [kk, v] of this.hits) if (t - v.start >= this.windowMs) this.hits.delete(kk);
    return { allowed: e.count <= this.limit, remaining: Math.max(0, this.limit - e.count), retryAfterSec: Math.ceil((e.start + this.windowMs - t) / 1000) };
  }
}

const qp = (p) => ({
  schema: { type: 'number' }, name: p, in: 'query', required: true,
});
export function openApiSpec() {
  const ok = (d) => ({ 200: { description: d, content: { 'application/json': { schema: { type: 'object' } } } }, 429: { description: 'Rate limited' } });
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

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

export function createApp({ fetchImpl, limiter = new RateLimiter(), allowLive = true, trustProxy = false } = {}) {
  const handler = async (req, res) => {
    const send = (status, body, extra = {}) => {
      const json = JSON.stringify(body);
      const headers = {
        'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*',
        'x-content-type-options': 'nosniff', ...extra,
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
      let ip = req.socket.remoteAddress;
      if (trustProxy && req.headers['x-forwarded-for']) ip = String(req.headers['x-forwarded-for']).split(',')[0].trim();
      const rl = limiter.check(ip);
      if (!rl.allowed) return send(429, { error: 'rate limit exceeded' }, { 'retry-after': String(rl.retryAfterSec) });

      const url = new URL(req.url, 'http://x');
      const path = url.pathname.replace(/\/+$/, '') || '/';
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
      const guardA = async (fn) => { try { return await fn(); } catch (e) { if (e instanceof RangeError) throw new HttpError(400, e.message); throw e; } };

      if (path === '/health') return send(200, { ok: true, version: VERSION, buoys: seed.buoys.length, tideStations: seed.tideStations.length });
      if (path === '/openapi.json') return send(200, openApiSpec());
      if (path === '/v1/sources') return send(200, sources);
      if (path === '/v1/aircraft/near') {
        const lat = reqCoord('lat'), lng = reqCoord('lng');
        const aircraft = await guardA(() => aircraftNear(lat, lng, { radiusNm: opt('radiusNm', 50), live, fetchImpl }));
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
        const o = await guardA(() => getBuoyObservation(decodeURIComponent(m[1]), { live, fetchImpl }));
        if (!o) throw new HttpError(404, 'unknown buoy');
        return send(200, o);
      }
      if ((m = path.match(/^\/v1\/tides\/([^/]+)$/))) {
        const o = await guardA(() => getTidePredictions(decodeURIComponent(m[1]), { live, fetchImpl }));
        if (!o) throw new HttpError(404, 'unknown tide station');
        return send(200, o);
      }
      throw new HttpError(404, 'not found');
    } catch (e) {
      if (e instanceof HttpError) return send(e.status, { error: e.message });
      return send(500, { error: 'internal error' });
    }
  };
  return handler;
}

export function createServer(opts = {}) {
  return http.createServer(createApp(opts));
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
  createServer({ trustProxy: process.env.TRUST_PROXY === '1' }).listen(port, host, () => console.log(`open-air-sea on http://${host}:${port}`));
}
