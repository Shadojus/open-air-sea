export interface Aircraft {
  hex: string; flight: string; lat: number; lng: number;
  altBaroFt: number | null; groundSpeedKt: number | null; trackDeg: number | null;
  verticalRateFpm: number | null; squawk: string | null; category: string | null;
  onGround: boolean; distanceNm: number; source: 'adsb-lol' | 'seed';
}
export interface BuoyObservationFields {
  waveHeightM: number | null; dominantPeriodSec: number | null; waterTempC: number | null;
  windSpeedKts: number | null; pressureHpa: number | null;
}
export interface Buoy { id: string; name: string; lat: number; lng: number; region: string; observation: BuoyObservationFields; distanceKm: number }
export interface TideStation { id: string; name: string; lat: number; lng: number; state: string; mslM: number; rangeM: number; m2PhaseDeg: number; distanceKm: number }
/** `isLive`: the data came from the upstream. `fallback`: live was requested, failed (`liveError`) and bundled data was returned instead. */
export interface LiveMeta { isLive: boolean; fallback: boolean; liveError: string | null }
export interface BuoyObservation extends BuoyObservationFields, LiveMeta {
  id: string; name: string | null; lat: number | null; lng: number | null;
  /** `seed`: sample values. `ndbc-catalog`: station known from the bundled catalog only, all observation fields are null. */
  source: 'noaa-ndbc' | 'seed' | 'ndbc-catalog';
  /** Time of the newest upstream row; a field that row reports as missing comes from an older row. */
  observedAt: string | null;
}
export interface TideExtreme { time: string; type: 'H' | 'L'; heightM: number }
export interface TidePredictions extends LiveMeta { id: string; name: string | null; source: 'noaa-coops' | 'seed'; datum: string; predictions: TideExtreme[] }
export interface AircraftReport extends LiveMeta { count: number; aircraft: Aircraft[] }
export interface Airport {
  iata: string; icao: string; name: string; city: string; country: string; continent: string;
  lat: number; lng: number; elevFt: number | null;
  /** `scheduled_airport`: any other kind of airfield that has scheduled service. */
  type: 'large_airport' | 'medium_airport' | 'scheduled_airport';
  scheduled: boolean;
}
export interface NdbcStation {
  id: string; name: string; lat: number; lng: number; owner: string; program: string; type: string;
  met: boolean; currents: boolean; waterQuality: boolean; dart: boolean;
}
export interface Source {
  id: string; name: string; url: string; license: string; licenseUrl: string; attribution: string;
  /** Present on live sources only; these hosts form `ALLOWED_HOSTS`. */
  host?: string;
  /** Present on bundled catalogs: the file under `data/`. */
  bundled?: string;
  /** Present on bundled catalogs: the day (UTC) the file was fetched, YYYY-MM-DD. */
  updatedAt?: string;
  fields: string[];
}

export interface LiveOptions { live?: boolean; fetchImpl?: typeof fetch; timeoutMs?: number }
export interface NearOptions { radiusKm?: number; limit?: number }
export const VERSION: string;
export const seed: { version: number; note: string; buoys: Omit<Buoy, 'distanceKm'>[]; tideStations: Omit<TideStation, 'distanceKm'>[]; aircraft: Omit<Aircraft, 'onGround' | 'distanceNm' | 'source'>[] };
export const sources: { version: number; sources: Source[] };
export const ALLOWED_HOSTS: readonly string[];
export const M2_PERIOD_HOURS: number;
export const TIDE_WINDOW_HOURS: number;
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number;
export function safeFetchText(url: string, opts?: { fetchImpl?: typeof fetch; timeoutMs?: number; headers?: Record<string, string> }): Promise<string>;
export function parseAdsbLol(json: unknown): Omit<Aircraft, 'distanceNm' | 'source'>[];
export function parseAdsbLol(json: unknown, origin: [number, number]): Omit<Aircraft, 'source'>[];
export function parseNdbc(text: string): BuoyObservationFields & { observedAt: string | null };
export function parseCoops(json: unknown): TideExtreme[];
export function tideHeight(station: { mslM: number; rangeM: number; m2PhaseDeg: number }, epochSeconds: number): number;
export function tideExtremes(station: { mslM: number; rangeM: number; m2PhaseDeg: number }, startEpochSeconds: number, hours?: number): TideExtreme[];
export function aircraftNear(lat: number, lng: number, opts?: LiveOptions & { radiusNm?: number }): Promise<Aircraft[] & LiveMeta>;
/** Plain object for JSON output; `JSON.stringify` drops the live flags of the array itself. */
export function aircraftReport(aircraft: Aircraft[] & Partial<LiveMeta>): AircraftReport;
export function buoysNear(lat: number, lng: number, opts?: NearOptions): Buoy[];
export function tideStationsNear(lat: number, lng: number, opts?: NearOptions): TideStation[];
export function getBuoyObservation(stationId: string, opts?: LiveOptions): Promise<BuoyObservation | null>;
/** High and low tides from `now` to `now + 48 h`. */
export function getTidePredictions(stationId: string, opts?: LiveOptions & { now?: number }): Promise<TidePredictions | null>;
export function searchAirports(query?: string, opts?: { country?: string; limit?: number }): Airport[];
export function airportsNear(lat: number, lng: number, opts?: NearOptions): (Airport & { distanceKm: number })[];
export function ndbcStationsNear(lat: number, lng: number, opts?: NearOptions & { dartOnly?: boolean }): (NdbcStation & { distanceKm: number })[];
/** @deprecated Use `ndbcStationsNear`. */
export const worldBuoysNear: typeof ndbcStationsNear;
export function loadWorldAirports(): { schema: string; source: string; sourceUrl: string; harvestedAt: string; totalAirports: number; totalCountries: number; airports: unknown[][] };
export function loadWorldBuoys(): { schema: string; source: string; sourceUrl: string; harvestedAt: string; totalBuoys: number; dartBuoys: number; buoys: Record<string, unknown>[] };
