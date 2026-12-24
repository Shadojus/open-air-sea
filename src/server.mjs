import http from 'node:http';
import { createHash } from 'node:crypto';
import { isIP, isIPv6 } from 'node:net';
import {
  aircraftNear, aircraftReport, buoysNear, getBuoyObservation, tideStationsNear, getTidePredictions,
  airportsNear, searchAirports, ndbcStationsNear, loadWorldAirports, loadWorldBuoys, sources, seed, VERSION,
} from './index.mjs';
import { isMain } from './is-main.mjs';

export { VERSION };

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

export function openApiSpec() {
  const json = (description) => ({ description, content: { 'application/json': { schema: { type: 'object' } } } });
  const error = (description) => ({ description, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } });
  const common = {
    405: error('Only GET, HEAD and OPTIONS are allowed'),
    414: error('URL longer than 2048 characters'),
    429: error('Rate limited; see Retry-After'),
  };
  const ok = (d) => ({ 200: json(d), ...common });
  const okParams = (d) => ({ 200: json(d), 400: error('Missing or invalid parameter'), ...common });
  const okLive = (d) => ({ ...okParams(d), 503: error('Too many parallel live lookups; see Retry-After') });
  const q = (name, schema, extra = {}) => ({ name, in: 'query', schema, ...extra });
  const point = [
    q('lat', { type: 'number', minimum: -90, maximum: 90 }, { required: true }),
    q('lng', { type: 'number', minimum: -180, maximum: 180 }, { required: true }),
  ];
  const radiusKm = (d) => q('radiusKm', { type: 'number', minimum: 0, maximum: 20000, default: d });
  const limit = (d) => q('limit', { type: 'integer', minimum: 1, maximum: 500, default: d });
  const live = q('live', { type: 'boolean', default: false }, { description: 'Ask the upstream source. Without it, or when the upstream fails, bundled sample data is returned; check isLive and fallback.' });
  const id = { name: 'id', in: 'path', required: true, schema: { type: 'string', pattern: '^[A-Za-z0-9]{3,10}$' } };
  const get = (summary, parameters, responses) => ({ get: { summary, ...(parameters.length ? { parameters } : {}), responses } });
  return {
    openapi: '3.1.0',
    info: {
      title: 'Open Air-Sea API', version: VERSION, license: { name: 'MIT', identifier: 'MIT' },
      description: 'ADS-B aircraft, NDBC buoy observations, tide predictions and bundled airport and station catalogs. Not for navigation.',
    },
    paths: {
      '/health': get('Health', [], ok('OK')),
      '/openapi.json': get('This document', [], ok('OpenAPI')),
      '/v1/sources': get('Upstream sources & licenses', [], ok('Sources')),
      '/v1/aircraft/near': get('ADS-B aircraft near a point', [...point, q('radiusNm', { type: 'number', minimum: 1, maximum: 250, default: 50 }), live], okLive('Aircraft')),
      '/v1/buoys/near': get('Seed NDBC buoys near a point', [...point, radiusKm(300), limit(10)], okParams('Buoys')),
      '/v1/buoys/{id}': get('Buoy observation', [id, live], { ...okLive('Observation'), 404: error('Unknown station') }),
      '/v1/tides/near': get('Seed CO-OPS tide stations near a point', [...point, radiusKm(300), limit(10)], okParams('Stations')),
      '/v1/tides/{id}': get('High/low tide predictions for the next 48 hours', [id, live], { ...okLive('Predictions'), 404: error('Unknown station') }),
      '/v1/stations/near': get('Active NDBC stations near a point (bundled catalog)', [...point, radiusKm(500), limit(20), q('dart', { type: 'boolean', default: false }, { description: 'Only DART tsunami stations.' })], okParams('Stations')),
      '/v1/airports/near': get('Airports near a point (bundled OurAirports catalog)', [...point, radiusKm(150), limit(20)], okParams('Airports')),
      '/v1/airports/search': get('Search airports by code, name, city or country', [q('q', { type: 'string' }), q('country', { type: 'string' }, { description: 'ISO 3166-1 alpha-2 code.' }), limit(25)], okParams('Airports')),
    },
    components: {
      schemas: { Error: { type: 'object', required: ['error'], properties: { error: { type: 'string' } } } },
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
      const flag = (k) => /^(1|true)$/i.test(q.get(k) ?? '');
      const live = allowLive && flag('live');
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

      if (path === '/health') {
        return send(200, {
          ok: true, version: VERSION, buoys: seed.buoys.length, tideStations: seed.tideStations.length,
          airports: loadWorldAirports().airports.length, ndbcStations: loadWorldBuoys().buoys.length,
        });
      }
      if (path === '/openapi.json') return send(200, openApiSpec());
      if (path === '/v1/sources') return send(200, sources);
      if (path === '/v1/aircraft/near') {
        const lat = reqCoord('lat'), lng = reqCoord('lng');
        const radiusNm = opt('radiusNm', 50);
        const aircraft = await guardA(`aircraft ${Number(lat)} ${Number(lng)} ${Number(radiusNm)}`, () => aircraftNear(lat, lng, { radiusNm, live, fetchImpl }));
        return send(200, aircraftReport(aircraft));
      }
      if (path === '/v1/stations/near') {
        const lat = reqCoord('lat'), lng = reqCoord('lng');
        const stations = guard(() => ndbcStationsNear(lat, lng, { radiusKm: opt('radiusKm', 500), limit: opt('limit', 20), dartOnly: flag('dart') }));
        return send(200, { count: stations.length, stations });
      }
      if (path === '/v1/airports/near') {
        const lat = reqCoord('lat'), lng = reqCoord('lng');
        const airports = guard(() => airportsNear(lat, lng, { radiusKm: opt('radiusKm', 150), limit: opt('limit', 20) }));
        return send(200, { count: airports.length, airports });
      }
      if (path === '/v1/airports/search') {
        const airports = guard(() => searchAirports(q.get('q') ?? '', { country: q.get('country') ?? '', limit: opt('limit', 25) }));
        return send(200, { count: airports.length, airports });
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
      console.error(e); // the client only learns "internal error"; the cause belongs in the log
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

/** Start the server from PORT, HOST and TRUST_PROXY (or explicit overrides). */
export function serve({ port = process.env.PORT ?? 8787, host = process.env.HOST ?? '127.0.0.1', trustProxy = process.env.TRUST_PROXY, log = console.log } = {}) {
  const p = Number(port);
  if (!Number.isInteger(p) || p < 0 || p > 65535) throw new RangeError('port must be an integer in [0, 65535]');
  const server = createServer({ trustProxy });
  server.listen(p, host, () => {
    const name = host.includes(':') ? `[${host}]` : host;
    log(`open-air-sea on http://${name}:${server.address().port}`);
  });
  return server;
}

if (isMain(import.meta.url)) serve();
