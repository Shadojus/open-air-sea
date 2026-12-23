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
export interface LiveMeta { isLive: boolean; fallback: boolean; liveError: string | null }
export interface BuoyObservation extends BuoyObservationFields, LiveMeta {
  id: string; name: string | null; lat: number | null; lng: number | null;
  source: 'noaa-ndbc' | 'seed'; observedAt: string | null;
}
export interface TideExtreme { time: string; type: 'H' | 'L'; heightM: number }
export interface TidePredictions extends LiveMeta { id: string; name: string | null; source: 'noaa-coops' | 'seed'; datum: string; predictions: TideExtreme[] }

export interface LiveOptions { live?: boolean; fetchImpl?: typeof fetch; timeoutMs?: number }
export const seed: any;
export const sources: any;
export const ALLOWED_HOSTS: readonly string[];
export const M2_PERIOD_HOURS: number;
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number;
export function safeFetchText(url: string, opts?: { fetchImpl?: typeof fetch; timeoutMs?: number; headers?: Record<string, string> }): Promise<string>;
export function parseAdsbLol(json: unknown, origin?: [number, number]): Aircraft[];
export function parseNdbc(text: string): BuoyObservationFields & { observedAt: string | null };
export function parseCoops(json: unknown): TideExtreme[];
export function tideHeight(station: { mslM: number; rangeM: number; m2PhaseDeg: number }, epochSeconds: number): number;
export function tideExtremes(station: { mslM: number; rangeM: number; m2PhaseDeg: number }, startEpochSeconds: number, hours?: number): TideExtreme[];
export function aircraftNear(lat: number, lng: number, opts?: LiveOptions & { radiusNm?: number }): Promise<Aircraft[] & LiveMeta>;
export function buoysNear(lat: number, lng: number, opts?: { radiusKm?: number; limit?: number }): Buoy[];
export function tideStationsNear(lat: number, lng: number, opts?: { radiusKm?: number; limit?: number }): TideStation[];
export function getBuoyObservation(stationId: string, opts?: LiveOptions): Promise<BuoyObservation | null>;
export function getTidePredictions(stationId: string, opts?: LiveOptions & { now?: number }): Promise<TidePredictions | null>;
