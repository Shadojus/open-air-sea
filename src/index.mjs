// @shadojus/open-air-sea — zero-dependency ADS-B, NDBC buoys, tides and bundled airport/station catalogs.
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, '..', 'data');
export const seed = JSON.parse(readFileSync(join(dataDir, 'seed.json'), 'utf8'));
export const sources = JSON.parse(readFileSync(join(dataDir, 'SOURCES.json'), 'utf8'));
export const VERSION = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).version;

/** Hosts the live adapters may call. Bundled catalogs (no `host`) never add to this list. */
export const ALLOWED_HOSTS = Object.freeze(sources.sources.filter((s) => s.host).map((s) => s.host));
export const M2_PERIOD_HOURS = 12.4206;
export const TIDE_WINDOW_HOURS = 48;
const KM_PER_NM = 1.852;
const MAX_BYTES = 2_000_000;
const MAX_LIMIT = 500;

export function haversineKm(lat1, lng1, lat2, lng2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 6371.0088 * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

function num(v, name, min, max) {
  // Numbers and numeric strings only: `Number([5])` is 5 and `String({ toString: 1 })` throws.
  if ((typeof v !== 'number' && typeof v !== 'string') || String(v).trim() === '') {
    throw new RangeError(`${name} must be a number in [${min}, ${max}]`);
  }
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new RangeError(`${name} must be a number in [${min}, ${max}]`);
  return n;
}
const checkLatLng = (lat, lng) => [num(lat, 'lat', -90, 90), num(lng, 'lng', -180, 180)];
const checkRadiusKm = (v) => num(v, 'radiusKm', 0, 20000);
const checkLimit = (v) => Math.floor(num(v, 'limit', 1, MAX_LIMIT));
/** Plain decimal for URLs: `String(1e-7)` would put "1e-7" into the path. */
const coord = (n) => String(+n.toFixed(5));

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
    headers: { 'user-agent': `open-air-sea/${VERSION} (+https://github.com/Shadojus/open-air-sea)`, accept: '*/*', ...headers },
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

/**
 * Parse up to the first 20 data rows (newest first) of an NDBC realtime2 `.txt` table, picking the
 * newest non-MM value per field. `observedAt` is the time of the newest row; a field that row
 * reports as missing comes from an older row.
 */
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
  const wspd = newest('WSPD');
  return {
    observedAt,
    waveHeightM: newest('WVHT'),
    dominantPeriodSec: newest('DPD'),
    waterTempC: newest('WTMP'),
    windSpeedKts: wspd === null ? null : +(wspd * 1.943844).toFixed(1),
    pressureHpa: newest('PRES'),
  };
}

/** Parse CO-OPS hilo predictions JSON into normalized extremes. */
export function parseCoops(json) {
  if (json?.error) throw new Error(json.error.message || 'CO-OPS error');
  const list = Array.isArray(json?.predictions) ? json.predictions : [];
  return list.map((p) => {
    const v = p?.v;
    const heightM = (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) ? +Number(v).toFixed(3) : NaN;
    return {
      time: `${String(p?.t).replace(' ', 'T')}:00Z`,
      type: p?.type === 'H' ? 'H' : 'L',
      heightM,
    };
  }).filter((p) => Number.isFinite(p.heightM) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:00Z$/.test(p.time));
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
      const url = `https://api.adsb.lol/v2/point/${coord(lat)}/${coord(lng)}/${Math.ceil(radiusNm)}`;
      const json = JSON.parse(await safeFetchText(url, { fetchImpl, timeoutMs }));
      const rows = parseAdsbLol(json, [lat, lng]).map((a) => ({ ...a, source: 'adsb-lol' }))
        .filter((a) => a.distanceNm <= radiusNm)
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

/**
 * JSON form of an `aircraftNear` result. The live flags sit on the array as non-enumerable
 * properties, so `JSON.stringify(result)` alone would drop them.
 */
export function aircraftReport(aircraft) {
  return {
    count: aircraft.length,
    isLive: Boolean(aircraft.isLive),
    fallback: Boolean(aircraft.fallback),
    liveError: aircraft.liveError ?? null,
    aircraft: [...aircraft],
  };
}

function nearest(list, lat, lng, radiusKm, limit) {
  [lat, lng] = checkLatLng(lat, lng);
  radiusKm = checkRadiusKm(radiusKm);
  limit = checkLimit(limit);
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

const NO_OBSERVATION = Object.freeze({ waveHeightM: null, dominantPeriodSec: null, waterTempC: null, windSpeedKts: null, pressureHpa: null });
const idOk = (id) => (typeof id === 'string' || typeof id === 'number') && /^[A-Za-z0-9]{3,10}$/.test(String(id));

export async function getBuoyObservation(stationId, { live = false, fetchImpl, timeoutMs = 15000 } = {}) {
  if (!idOk(stationId)) throw new RangeError('invalid stationId');
  const id = String(stationId).toUpperCase();
  const st = seed.buoys.find((b) => b.id.toUpperCase() === id);
  // Stations outside the seed still get their name and position from the bundled NDBC catalog.
  const meta = st ?? ndbcStation(id);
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
        name: meta?.name ?? null,
        lat: meta?.lat ?? null,
        lng: meta?.lng ?? null,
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
  if (!meta) return null;
  return {
    id: meta.id,
    name: meta.name,
    lat: meta.lat,
    lng: meta.lng,
    // A station known only from the catalog has no sample observation: all fields stay null.
    source: st ? 'seed' : 'ndbc-catalog',
    isLive: false,
    fallback: Boolean(live),
    liveError,
    observedAt: null,
    ...(st?.observation ?? NO_OBSERVATION),
  };
}

export async function getTidePredictions(stationId, { live = false, fetchImpl, now = Date.now(), timeoutMs = 15000 } = {}) {
  if (!idOk(stationId)) throw new RangeError('invalid stationId');
  const id = String(stationId);
  const st = seed.tideStations.find((s) => s.id === id);
  let liveError = null;
  if (live) {
    try {
      // CO-OPS starts at midnight UTC of begin_date: ask for 72 h and keep the same window as the
      // seed model (now … now + 48 h), instead of a list that starts in the past and ends early.
      const begin = new Date(now).toISOString().slice(0, 10).replace(/-/g, '');
      const url = `https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?station=${id}&product=predictions&datum=MLLW&interval=hilo&units=metric&time_zone=gmt&format=json&begin_date=${begin}&range=72`;
      const end = now + TIDE_WINDOW_HOURS * 3600_000;
      const predictions = parseCoops(JSON.parse(await safeFetchText(url, { fetchImpl, timeoutMs })))
        .filter((p) => { const t = Date.parse(p.time); return t >= now && t <= end; });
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
    predictions: tideExtremes(st, Math.floor(now / 1000), TIDE_WINDOW_HOURS),
  };
}

// ---------- bundled catalogs: OurAirports airports and NDBC active stations ----------
let _worldAirports = null;
let _worldBuoys = null;
let _stationById = null;

const readGz = (name) => JSON.parse(gunzipSync(readFileSync(join(dataDir, name))).toString('utf8'));

export function loadWorldAirports() {
  return (_worldAirports ??= readGz('airports-world.json.gz'));
}

export function loadWorldBuoys() {
  return (_worldBuoys ??= readGz('buoys-world.json.gz'));
}

const AIRPORT_TYPES = { L: 'large_airport', M: 'medium_airport' };
function airport([iata, icao, name, city, country, continent, lat, lng, elevFt, typeCode, scheduled]) {
  return {
    iata, icao, name, city, country, continent, lat, lng, elevFt,
    type: AIRPORT_TYPES[typeCode] ?? 'scheduled_airport',
    scheduled: Boolean(scheduled),
  };
}

/**
 * Search airports by IATA/ICAO code, name, city or country code. Exact code matches come first,
 * then names or cities that start with the query, then any other match; larger airports first.
 */
export function searchAirports(query = '', { country = '', limit = 25 } = {}) {
  const text = (v, name) => {
    if (v === null || v === undefined) return '';
    if (typeof v !== 'string') throw new RangeError(`${name} must be a string`);
    return v.trim();
  };
  const q = text(query, 'query').toLowerCase();
  const cc = text(country, 'country').toUpperCase();
  limit = checkLimit(limit);
  const hits = [];
  for (const row of loadWorldAirports().airports) {
    const [iata, icao, name, city, isoCountry, , , , , typeCode] = row;
    if (cc && cc !== 'ALL' && isoCountry !== cc) continue;
    let rank = 0;
    if (q) {
      const n = name.toLowerCase(), c = city.toLowerCase();
      if (iata.toLowerCase() === q || icao.toLowerCase() === q) rank = 0;
      else if (n.startsWith(q) || c.startsWith(q)) rank = 1;
      else if (`${iata} ${icao} ${n} ${c} ${isoCountry}`.toLowerCase().includes(q)) rank = 2;
      else continue;
    }
    hits.push([rank * 3 + (typeCode === 'L' ? 0 : typeCode === 'M' ? 1 : 2), row]);
  }
  // Array.prototype.sort is stable: equal ranks keep the catalog order.
  return hits.sort((a, b) => a[0] - b[0]).slice(0, limit).map(([, row]) => airport(row));
}

export function airportsNear(lat, lng, { radiusKm = 150, limit = 20 } = {}) {
  [lat, lng] = checkLatLng(lat, lng);
  radiusKm = checkRadiusKm(radiusKm);
  limit = checkLimit(limit);
  const hits = [];
  for (const row of loadWorldAirports().airports) {
    const d = haversineKm(lat, lng, row[6], row[7]);
    if (d <= radiusKm) hits.push({ ...airport(row), distanceKm: +d.toFixed(1) });
  }
  return hits.sort((a, b) => a.distanceKm - b.distanceKm).slice(0, limit);
}

const station = (b) => ({
  id: b.id, name: b.n, lat: b.lat, lng: b.lon, owner: b.o, program: b.p, type: b.t,
  met: Boolean(b.met), currents: Boolean(b.cur), waterQuality: Boolean(b.wq), dart: Boolean(b.dart),
});

function ndbcStation(id) {
  _stationById ??= new Map(loadWorldBuoys().buoys.map((b) => [b.id.toUpperCase(), b]));
  const b = _stationById.get(String(id).toUpperCase());
  return b ? station(b) : null;
}

/** Active NDBC stations (buoys, fixed platforms, DART tsunameters …) near a point. */
export function ndbcStationsNear(lat, lng, { radiusKm = 500, limit = 20, dartOnly = false } = {}) {
  [lat, lng] = checkLatLng(lat, lng);
  radiusKm = checkRadiusKm(radiusKm);
  limit = checkLimit(limit);
  const hits = [];
  for (const b of loadWorldBuoys().buoys) {
    if (dartOnly && !b.dart) continue;
    const d = haversineKm(lat, lng, b.lat, b.lon);
    if (d <= radiusKm) hits.push({ ...station(b), distanceKm: +d.toFixed(1) });
  }
  return hits.sort((a, b) => a.distanceKm - b.distanceKm).slice(0, limit);
}

/** @deprecated Earlier name of {@link ndbcStationsNear}. */
export const worldBuoysNear = ndbcStationsNear;
