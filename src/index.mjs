// @shadojus/open-air-sea — zero-dependency ADS-B, NDBC buoys and harmonic tides.
import { readFileSync } from 'node:fs';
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
  const n = typeof v === 'string' && v.trim() === '' ? NaN : Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new RangeError(`${name} must be a number in [${min}, ${max}]`);
  return n;
}
const checkLatLng = (lat, lng) => [num(lat, 'lat', -90, 90), num(lng, 'lng', -180, 180)];

/** HTTPS + host-allowlist guarded fetch with timeout and size cap. Returns response text. */
export async function safeFetchText(url, { fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  const u = new URL(url);
  if (u.protocol !== 'https:') throw new Error('only https is allowed');
  if (!ALLOWED_HOSTS.includes(u.hostname)) throw new Error(`host not allowlisted: ${u.hostname}`);
  if (typeof fetchImpl !== 'function') throw new Error('no fetch implementation available');
  const res = await fetchImpl(u.toString(), {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'user-agent': 'open-air-sea/0.1 (+https://github.com/shadojus/open-air-sea)', accept: '*/*' },
    redirect: 'error',
  });
  if (!res.ok) throw new Error(`upstream HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_BYTES) throw new Error('upstream response too large');
  return text;
}

// ---------- parsers ----------

/** Parse an ADSB.lol / readsb v2 payload into normalized aircraft. */
export function parseAdsbLol(json, origin) {
  const list = Array.isArray(json?.ac) ? json.ac : [];
  const out = [];
  for (const a of list) {
    if (!a || typeof a.lat !== 'number' || typeof a.lon !== 'number') continue;
    const ground = a.alt_baro === 'ground';
    const item = {
      hex: String(a.hex ?? '').toLowerCase(),
      flight: typeof a.flight === 'string' ? a.flight.trim() : '',
      lat: a.lat,
      lng: a.lon,
      altBaroFt: ground ? 0 : (typeof a.alt_baro === 'number' ? a.alt_baro : null),
      groundSpeedKt: typeof a.gs === 'number' ? a.gs : null,
      trackDeg: typeof a.track === 'number' ? a.track : null,
      verticalRateFpm: typeof a.baro_rate === 'number' ? a.baro_rate : null,
      squawk: a.squawk ?? null,
      category: a.category ?? null,
      onGround: ground,
    };
    if (origin) item.distanceNm = +(haversineKm(origin[0], origin[1], a.lat, a.lon) / KM_PER_NM).toFixed(1);
    out.push(item);
  }
  return out;
}

const NDBC_MISSING = (s) => s === undefined || s === 'MM' || s === '' || !Number.isFinite(Number(s));

/** Parse the first (latest) row of an NDBC realtime2 `.txt` table. */
export function parseNdbc(text) {
  const lines = String(text).split(/\r?\n/).filter((l) => l.trim());
  const hi = lines.findIndex((l) => /^#\s*YY\s+MM\s+DD/.test(l));
  if (hi < 0) throw new Error('NDBC header not found');
  const cols = lines[hi].replace(/^#/, '').trim().split(/\s+/);
  const row = lines.slice(hi + 1).find((l) => !l.startsWith('#'));
  if (!row) throw new Error('NDBC has no data rows');
  const v = row.trim().split(/\s+/);
  const get = (k) => { const i = cols.indexOf(k); return i < 0 || NDBC_MISSING(v[i]) ? null : Number(v[i]); };
  const r = (x, d = 1) => (x === null ? null : +x.toFixed(d));
  let year = Number(v[0]); if (year < 100) year += 2000;
  const observedAt = `${year}-${v[1]}-${v[2]}T${v[3]}:${v[4]}:00Z`;
  const wspd = get('WSPD');
  return {
    observedAt,
    waveHeightM: get('WVHT'),
    dominantPeriodSec: get('DPD'),
    waterTempC: get('WTMP'),
    windSpeedKts: wspd === null ? null : r(wspd * 1.943844),
    pressureHpa: get('PRES'),
  };
}

/** Parse CO-OPS hilo predictions JSON into normalized extremes. */
export function parseCoops(json) {
  if (json?.error) throw new Error(json.error.message || 'CO-OPS error');
  const list = Array.isArray(json?.predictions) ? json.predictions : [];
  return list.map((p) => ({
    time: `${String(p.t).replace(' ', 'T')}:00Z`,
    type: p.type === 'H' ? 'H' : 'L',
    heightM: +Number(p.v).toFixed(3),
  })).filter((p) => Number.isFinite(p.heightM));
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

export async function aircraftNear(lat, lng, { radiusNm = 50, live = false, fetchImpl } = {}) {
  [lat, lng] = checkLatLng(lat, lng);
  radiusNm = num(radiusNm, 'radiusNm', 1, 250);
  if (live) {
    try {
      const url = `https://api.adsb.lol/v2/point/${lat}/${lng}/${Math.round(radiusNm)}`;
      const json = JSON.parse(await safeFetchText(url, { fetchImpl }));
      return parseAdsbLol(json, [lat, lng]).map((a) => ({ ...a, source: 'adsb-lol' }))
        .sort((a, b) => a.distanceNm - b.distanceNm);
    } catch { /* fall through to seed */ }
  }
  return seed.aircraft
    .map((a) => ({ ...a, onGround: a.altBaroFt === 0, distanceNm: +(haversineKm(lat, lng, a.lat, a.lng) / KM_PER_NM).toFixed(1), source: 'seed' }))
    .filter((a) => a.distanceNm <= radiusNm)
    .sort((a, b) => a.distanceNm - b.distanceNm);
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

export async function getBuoyObservation(stationId, { live = false, fetchImpl } = {}) {
  if (!idOk(stationId)) throw new RangeError('invalid stationId');
  const id = String(stationId).toUpperCase();
  const st = seed.buoys.find((b) => b.id.toUpperCase() === id);
  if (live) {
    try {
      const text = await safeFetchText(`https://www.ndbc.noaa.gov/data/realtime2/${id}.txt`, { fetchImpl });
      return { id, name: st?.name ?? null, lat: st?.lat ?? null, lng: st?.lng ?? null, source: 'noaa-ndbc', ...parseNdbc(text) };
    } catch { /* fall through to seed */ }
  }
  if (!st) return null;
  return { id: st.id, name: st.name, lat: st.lat, lng: st.lng, source: 'seed', observedAt: null, ...st.observation };
}

export async function getTidePredictions(stationId, { live = false, fetchImpl, now = Date.now() } = {}) {
  if (!idOk(stationId)) throw new RangeError('invalid stationId');
  const id = String(stationId);
  const st = seed.tideStations.find((s) => s.id === id);
  if (live) {
    try {
      const begin = new Date(now).toISOString().slice(0, 10).replace(/-/g, '');
      const url = `https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?station=${id}&product=predictions&datum=MLLW&interval=hilo&units=metric&time_zone=gmt&format=json&begin_date=${begin}&range=48`;
      const predictions = parseCoops(JSON.parse(await safeFetchText(url, { fetchImpl })));
      return { id, name: st?.name ?? null, source: 'noaa-coops', datum: 'MLLW', predictions };
    } catch { /* fall through to seed */ }
  }
  if (!st) return null;
  return { id, name: st.name, source: 'seed', datum: 'MSL (harmonic M2 approximation)', predictions: tideExtremes(st, Math.floor(now / 1000), 48) };
}
