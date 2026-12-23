// @shadojus/open-air-sea — zero-dependency ADS-B, NDBC buoys and harmonic tides.
import { readFileSync, existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, '..', 'data');
export const seed = JSON.parse(readFileSync(join(dataDir, 'seed.json'), 'utf8'));
export const sources = JSON.parse(readFileSync(join(dataDir, 'SOURCES.json'), 'utf8'));

export const ALLOWED_HOSTS = Object.freeze(sources.sources.map((s) => s.host));
export const M2_PERIOD_HOURS = 12.4206;
const KM_PER_NM = 1.852;
const MAX_BYTES = 2_000_000;

export function haversineKm(lat1, lng1, lat2, lng2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 6371.0088 * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

function num(v, name, min, max) {
  if (v === null || v === undefined || typeof v === 'boolean' || String(v).trim() === '') {
    throw new RangeError(`${name} must be a number in [${min}, ${max}]`);
  }
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new RangeError(`${name} must be a number in [${min}, ${max}]`);
  return n;
}
const checkLatLng = (lat, lng) => [num(lat, 'lat', -90, 90), num(lng, 'lng', -180, 180)];

/** Read a response body, aborting as soon as it exceeds MAX_BYTES instead of buffering it all first. */
async function readCapped(res) {
  const tooLarge = () => new Error('upstream response too large');
  if (Number(res.headers?.get?.('content-length')) > MAX_BYTES) {
    await res.body?.cancel?.();
    throw tooLarge();
  }
  if (typeof res.body?.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text) > MAX_BYTES) throw tooLarge();
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) { await reader.cancel(); throw tooLarge(); }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** HTTPS + host-allowlist guarded fetch with timeout and size cap. Returns response text. */
export async function safeFetchText(url, { fetchImpl = globalThis.fetch, timeoutMs = 15000, headers = {} } = {}) {
  const u = new URL(url);
  if (u.protocol !== 'https:') throw new Error('only https is allowed');
  if (!ALLOWED_HOSTS.includes(u.hostname)) throw new Error(`host not allowlisted: ${u.hostname}`);
  if (typeof fetchImpl !== 'function') throw new Error('no fetch implementation available');
  const res = await fetchImpl(u.toString(), {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'user-agent': 'open-air-sea/0.1 (+https://github.com/shadojus/open-air-sea)', accept: '*/*', ...headers },
    redirect: 'error',
  });
  if (!res.ok && res.status !== 206) throw new Error(`upstream HTTP ${res.status}`);
  return readCapped(res);
}

// ---------- parsers ----------

/**
 * Upstream strings are untrusted (anyone can transmit an ADS-B callsign) and end up in
 * terminals, web pages and LLM contexts: keep printable ASCII only and cap the length.
 */
function cleanText(v, max) {
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  return String(v).replace(/[^\x20-\x7e]/g, '').trim().slice(0, max);
}
const errorText = (err) => cleanText(err instanceof Error ? err.message : String(err), 200);

/** Parse an ADSB.lol / readsb v2 payload into normalized aircraft. */
export function parseAdsbLol(json, origin) {
  const list = Array.isArray(json?.ac) ? json.ac : [];
  const out = [];
  for (const a of list) {
    if (!a || typeof a.lat !== 'number' || typeof a.lon !== 'number') continue;
    const ground = a.alt_baro === 'ground';
    const item = {
      hex: cleanText(a.hex, 7).toLowerCase(),
      flight: cleanText(a.flight, 8),
      lat: a.lat,
      lng: a.lon,
      altBaroFt: ground ? 0 : (typeof a.alt_baro === 'number' ? a.alt_baro : null),
      groundSpeedKt: typeof a.gs === 'number' ? a.gs : null,
      trackDeg: typeof a.track === 'number' ? a.track : null,
      verticalRateFpm: typeof a.baro_rate === 'number' ? a.baro_rate : null,
      squawk: cleanText(a.squawk, 4) || null,
      category: cleanText(a.category, 2) || null,
      onGround: ground,
    };
    if (origin) item.distanceNm = +(haversineKm(origin[0], origin[1], a.lat, a.lon) / KM_PER_NM).toFixed(1);
    out.push(item);
  }
  return out;
}

const NDBC_MISSING = (s) => s === undefined || s === 'MM' || s === '' || !Number.isFinite(Number(s));

/** Parse up to the first 20 data rows (newest first) of an NDBC realtime2 `.txt` table, picking the newest non-MM value per field. */
export function parseNdbc(text) {
  const lines = String(text).split(/\r?\n/).filter((l) => l.trim());
  const hi = lines.findIndex((l) => /^#\s*YY\s+MM\s+DD/.test(l));
  if (hi < 0) throw new Error('NDBC header not found');
  const cols = lines[hi].replace(/^#/, '').trim().split(/\s+/);
  const colIdx = Object.fromEntries(cols.map((c, i) => [c, i]));
  const dataRows = [];
  for (let i = hi + 1; i < lines.length && dataRows.length < 20; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 5) continue;
    dataRows.push(parts);
  }
  if (dataRows.length === 0) throw new Error('NDBC has no data rows');

  const first = dataRows[0];
  let year = Number(first[0]);
  if (year < 100) year += 2000;
  const stamp = `${year}-${first[1]}-${first[2]}T${first[3]}:${first[4]}:00Z`;
  const observedAt = /^\d{4}-\d\d-\d\dT\d\d:\d\d:00Z$/.test(stamp) ? stamp : null;

  const newest = (k) => {
    const idx = colIdx[k];
    if (idx === undefined) return null;
    for (const row of dataRows) {
      if (idx < row.length && !NDBC_MISSING(row[idx])) return Number(row[idx]);
    }
    return null;
  };
  const r = (x, d = 1) => (x === null ? null : +x.toFixed(d));
  const wspd = newest('WSPD');
  return {
    observedAt,
    waveHeightM: newest('WVHT'),
    dominantPeriodSec: newest('DPD'),
    waterTempC: newest('WTMP'),
    windSpeedKts: wspd === null ? null : r(wspd * 1.943844),
    pressureHpa: newest('PRES'),
  };
}

/** Parse CO-OPS hilo predictions JSON into normalized extremes. */
export function parseCoops(json) {
  if (json?.error) throw new Error(json.error.message || 'CO-OPS error');
  const list = Array.isArray(json?.predictions) ? json.predictions : [];
  return list.map((p) => ({
    time: `${String(p?.t).replace(' ', 'T')}:00Z`,
    type: p?.type === 'H' ? 'H' : 'L',
    heightM: +Number(p?.v).toFixed(3),
  })).filter((p) => Number.isFinite(p.heightM) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:00Z$/.test(p.time));
}

// ---------- harmonic tides ----------

export function tideHeight(station, epochSeconds) {
  const h = epochSeconds / 3600;
  return station.mslM + (station.rangeM / 2) * Math.cos((2 * Math.PI * h) / M2_PERIOD_HOURS - (station.m2PhaseDeg * Math.PI) / 180);
}

export function tideExtremes(station, startEpochSeconds, hours = 48) {
  const phi = (station.m2PhaseDeg * Math.PI) / 180;
  const t0 = startEpochSeconds / 3600, t1 = t0 + hours;
  const out = [];
  const kMin = Math.ceil(((2 * Math.PI * t0) / M2_PERIOD_HOURS - phi) / Math.PI);
  for (let k = kMin; ; k++) {
    const t = ((phi + k * Math.PI) * M2_PERIOD_HOURS) / (2 * Math.PI);
    if (t > t1) break;
    const high = ((k % 2) + 2) % 2 === 0;
    out.push({
      time: new Date(t * 3600_000).toISOString().replace(/\.\d+Z$/, 'Z'),
      type: high ? 'H' : 'L',
      heightM: +(station.mslM + (high ? 1 : -1) * station.rangeM / 2).toFixed(3),
    });
  }
  return out;
}

// ---------- core API ----------

function attachLiveMeta(arr, { isLive, fallback, liveError }) {
  Object.defineProperties(arr, {
    isLive: { value: isLive, enumerable: false, configurable: true },
    fallback: { value: fallback, enumerable: false, configurable: true },
    liveError: { value: liveError, enumerable: false, configurable: true },
  });
  return arr;
}

export async function aircraftNear(lat, lng, { radiusNm = 50, live = false, fetchImpl, timeoutMs = 15000 } = {}) {
  [lat, lng] = checkLatLng(lat, lng);
  radiusNm = num(radiusNm, 'radiusNm', 1, 250);
  let liveError = null;
  if (live) {
    try {
      const url = `https://api.adsb.lol/v2/point/${lat}/${lng}/${Math.round(radiusNm)}`;
      const json = JSON.parse(await safeFetchText(url, { fetchImpl, timeoutMs }));
      const rows = parseAdsbLol(json, [lat, lng]).map((a) => ({ ...a, source: 'adsb-lol' }))
        .sort((a, b) => a.distanceNm - b.distanceNm);
      return attachLiveMeta(rows, { isLive: true, fallback: false, liveError: null });
    } catch (err) {
      liveError = errorText(err);
    }
  }
  const rows = seed.aircraft
    .map((a) => ({ ...a, onGround: a.altBaroFt === 0, distanceNm: +(haversineKm(lat, lng, a.lat, a.lng) / KM_PER_NM).toFixed(1), source: 'seed' }))
    .filter((a) => a.distanceNm <= radiusNm)
    .sort((a, b) => a.distanceNm - b.distanceNm);
  return attachLiveMeta(rows, { isLive: false, fallback: Boolean(live), liveError });
}

function nearest(list, lat, lng, radiusKm, limit) {
  [lat, lng] = checkLatLng(lat, lng);
  radiusKm = num(radiusKm, 'radiusKm', 0, 20000);
  limit = Math.floor(num(limit, 'limit', 1, 500));
  return list
    .map((s) => ({ ...s, distanceKm: +haversineKm(lat, lng, s.lat, s.lng).toFixed(1) }))
    .filter((s) => s.distanceKm <= radiusKm)
    .sort((a, b) => a.distanceKm - b.distanceKm)
    .slice(0, limit);
}

export function buoysNear(lat, lng, { radiusKm = 300, limit = 10 } = {}) {
  return nearest(seed.buoys, lat, lng, radiusKm, limit);
}

export function tideStationsNear(lat, lng, { radiusKm = 300, limit = 10 } = {}) {
  return nearest(seed.tideStations, lat, lng, radiusKm, limit);
}

const idOk = (id) => /^[A-Za-z0-9]{3,10}$/.test(String(id));

export async function getBuoyObservation(stationId, { live = false, fetchImpl, timeoutMs = 15000 } = {}) {
  if (!idOk(stationId)) throw new RangeError('invalid stationId');
  const id = String(stationId).toUpperCase();
  const st = seed.buoys.find((b) => b.id.toUpperCase() === id);
  let liveError = null;
  if (live) {
    try {
      const text = await safeFetchText(`https://www.ndbc.noaa.gov/data/realtime2/${id}.txt`, {
        fetchImpl,
        timeoutMs,
        headers: { Range: 'bytes=0-16384' },
      });
      return {
        id,
        name: st?.name ?? null,
        lat: st?.lat ?? null,
        lng: st?.lng ?? null,
        source: 'noaa-ndbc',
        isLive: true,
        fallback: false,
        liveError: null,
        ...parseNdbc(text),
      };
    } catch (err) {
      liveError = errorText(err);
    }
  }
  if (!st) return null;
  return {
    id: st.id,
    name: st.name,
    lat: st.lat,
    lng: st.lng,
    source: 'seed',
    isLive: false,
    fallback: Boolean(live),
    liveError,
    observedAt: null,
    ...st.observation,
  };
}

export async function getTidePredictions(stationId, { live = false, fetchImpl, now = Date.now(), timeoutMs = 15000 } = {}) {
  if (!idOk(stationId)) throw new RangeError('invalid stationId');
  const id = String(stationId);
  const st = seed.tideStations.find((s) => s.id === id);
  let liveError = null;
  if (live) {
    try {
      const begin = new Date(now).toISOString().slice(0, 10).replace(/-/g, '');
      const url = `https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?station=${id}&product=predictions&datum=MLLW&interval=hilo&units=metric&time_zone=gmt&format=json&begin_date=${begin}&range=48`;
      const predictions = parseCoops(JSON.parse(await safeFetchText(url, { fetchImpl, timeoutMs })));
      return {
        id,
        name: st?.name ?? null,
        source: 'noaa-coops',
        isLive: true,
        fallback: false,
        liveError: null,
        datum: 'MLLW',
        predictions,
      };
    } catch (err) {
      liveError = errorText(err);
    }
  }
  if (!st) return null;
  return {
    id,
    name: st.name,
    source: 'seed',
    isLive: false,
    fallback: Boolean(live),
    liveError,
    datum: 'MSL (harmonic M2 approximation)',
    predictions: tideExtremes(st, Math.floor(now / 1000), 48),
  };
}

// ---------- Worldwide OurAirports (6,169 airports / 237 countries) & NOAA NDBC Active Buoys (1,357 / 76 DART) ----------
let _worldAirports = null;
let _worldBuoys = null;

export function loadWorldAirports() {
  if (!_worldAirports) {
    const p = join(dataDir, 'airports-world.json.gz');
    _worldAirports = existsSync(p)
      ? JSON.parse(gunzipSync(readFileSync(p)).toString('utf8'))
      : { totalAirports: 0, totalCountries: 0, airports: [] };
  }
  return _worldAirports;
}

export function searchAirports(query = '', { country = '', limit = 25 } = {}) {
  const wa = loadWorldAirports();
  const q = String(query ?? '').trim().toLowerCase();
  const cc = String(country ?? '').trim().toUpperCase();
  const max = Math.max(1, Math.min(200, Math.floor(Number(limit) || 25)));
  const hits = [];
  for (const [iata, icao, name, city, isoCountry, continent, lat, lon, elevFt, typeCode, scheduled] of wa.airports || []) {
    if (cc && cc !== 'ALL' && isoCountry !== cc) continue;
    if (q && !`${iata} ${icao} ${name} ${city} ${isoCountry}`.toLowerCase().includes(q)) continue;
    hits.push({
      iata, icao, name, city, country: isoCountry, continent, lat, lng: lon, elevFt,
      type: typeCode === 'L' ? 'large_airport' : typeCode === 'M' ? 'medium_airport' : 'scheduled_airport',
      scheduled: Boolean(scheduled),
    });
    if (hits.length >= max) break;
  }
  return hits;
}

export function airportsNear(lat, lng, { radiusKm = 150, limit = 20 } = {}) {
  const [la, lo] = checkLatLng(lat, lng);
  const wa = loadWorldAirports();
  const max = Math.max(1, Math.min(200, Math.floor(Number(limit) || 20)));
  const hits = [];
  for (const [iata, icao, name, city, isoCountry, continent, aLat, aLon, elevFt, typeCode, scheduled] of wa.airports || []) {
    const d = haversineKm(la, lo, aLat, aLon);
    if (d <= radiusKm) {
      hits.push({
        iata, icao, name, city, country: isoCountry, continent, lat: aLat, lng: aLon, elevFt,
        type: typeCode === 'L' ? 'large_airport' : typeCode === 'M' ? 'medium_airport' : 'scheduled_airport',
        scheduled: Boolean(scheduled),
        distanceKm: +d.toFixed(1),
      });
    }
  }
  hits.sort((a, b) => a.distanceKm - b.distanceKm);
  return hits.slice(0, max);
}

export function loadWorldBuoys() {
  if (!_worldBuoys) {
    const p = join(dataDir, 'buoys-world.json.gz');
    _worldBuoys = existsSync(p)
      ? JSON.parse(gunzipSync(readFileSync(p)).toString('utf8'))
      : { totalBuoys: 0, dartBuoys: 0, buoys: [] };
  }
  return _worldBuoys;
}

export function worldBuoysNear(lat, lng, { radiusKm = 500, limit = 20, dartOnly = false } = {}) {
  const [la, lo] = checkLatLng(lat, lng);
  const wb = loadWorldBuoys();
  const max = Math.max(1, Math.min(200, Math.floor(Number(limit) || 20)));
  const hits = [];
  for (const b of wb.buoys || []) {
    if (dartOnly && !b.dart) continue;
    const d = haversineKm(la, lo, b.lat, b.lon);
    if (d <= radiusKm) {
      hits.push({
        id: b.id, name: b.n, lat: b.lat, lng: b.lon, owner: b.o, program: b.p, type: b.t,
        dart: Boolean(b.dart), met: Boolean(b.met), distanceKm: +d.toFixed(1),
      });
    }
  }
  hits.sort((a, b) => a.distanceKm - b.distanceKm);
  return hits.slice(0, max);
}
