#!/usr/bin/env node
// Minimal MCP (protocol 2024-11-05) stdio server: newline-delimited JSON-RPC.
import { createInterface } from 'node:readline';
import {
  aircraftNear, aircraftReport, buoysNear, getBuoyObservation, tideStationsNear, getTidePredictions,
  airportsNear, searchAirports, ndbcStationsNear, VERSION,
} from './index.mjs';
import { isMain } from './is-main.mjs';

const latlng = { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } };
const radiusKm = { type: 'number', minimum: 0, maximum: 20000 };
const limit = { type: 'integer', minimum: 1, maximum: 500 };
const live = { type: 'boolean', description: 'true: ask the upstream source. false (default) or upstream failure: bundled sample data; check isLive and fallback in the result.' };
const tool = (name, description, properties, required) => ({ name, description, inputSchema: { type: 'object', properties, required } });
export const TOOLS = [
  tool('aircraft_near', 'ADS-B aircraft near a point (ADSB.lol, ODbL). Pass live=true for real traffic; without it the result is an illustrative sample.',
    { ...latlng, radiusNm: { type: 'number', minimum: 1, maximum: 250 }, live }, ['lat', 'lng']),
  tool('buoys_near', 'NOAA NDBC wave buoys near a point, from the bundled seed list with sample observations. Use buoy_observation with live=true for a real reading.',
    { ...latlng, radiusKm, limit }, ['lat', 'lng']),
  tool('buoy_observation', 'Latest wave, wind, water temperature and pressure for an NDBC station. Pass live=true for the real reading; without it the values are samples.',
    { stationId: { type: 'string' }, live }, ['stationId']),
  tool('tide_stations_near', 'NOAA CO-OPS tide stations near a point (bundled seed list).',
    { ...latlng, radiusKm, limit }, ['lat', 'lng']),
  tool('tide_predictions', 'High and low tides for the next 48 hours. Pass live=true for NOAA predictions (datum MLLW); without it a rough single-constituent M2 estimate around mean sea level.',
    { stationId: { type: 'string' }, live }, ['stationId']),
  tool('ndbc_stations_near', 'Active NDBC stations worldwide near a point (bundled catalog: buoys, fixed platforms, DART tsunami stations).',
    { ...latlng, radiusKm, limit, dartOnly: { type: 'boolean' } }, ['lat', 'lng']),
  tool('airports_near', 'Airports near a point (bundled OurAirports catalog, public domain).',
    { ...latlng, radiusKm, limit }, ['lat', 'lng']),
  tool('airport_search', 'Search airports by IATA or ICAO code, name, city or ISO country code (bundled OurAirports catalog).',
    { query: { type: 'string' }, country: { type: 'string' }, limit }, []),
];

const unknownStation = (id) => { throw new RangeError(`unknown station: ${String(id).slice(0, 20)}`); };

async function callTool(name, a = {}) {
  switch (name) {
    case 'aircraft_near': return aircraftReport(await aircraftNear(a.lat, a.lng, { radiusNm: a.radiusNm ?? 50, live: a.live === true }));
    case 'buoys_near': return buoysNear(a.lat, a.lng, { radiusKm: a.radiusKm ?? 300, limit: a.limit ?? 10 });
    case 'buoy_observation': return (await getBuoyObservation(a.stationId, { live: a.live === true })) ?? unknownStation(a.stationId);
    case 'tide_stations_near': return tideStationsNear(a.lat, a.lng, { radiusKm: a.radiusKm ?? 300, limit: a.limit ?? 10 });
    case 'tide_predictions': return (await getTidePredictions(a.stationId, { live: a.live === true })) ?? unknownStation(a.stationId);
    case 'ndbc_stations_near': return ndbcStationsNear(a.lat, a.lng, { radiusKm: a.radiusKm ?? 500, limit: a.limit ?? 20, dartOnly: a.dartOnly === true });
    case 'airports_near': return airportsNear(a.lat, a.lng, { radiusKm: a.radiusKm ?? 150, limit: a.limit ?? 20 });
    case 'airport_search': return searchAirports(a.query ?? '', { country: a.country ?? '', limit: a.limit ?? 25 });
    default: throw Object.assign(new Error(`unknown tool: ${String(name).slice(0, 100)}`), { code: -32602 });
  }
}

export async function handle(msg) {
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } };
  }
  const { id, method, params } = msg;
  const isNote = id === undefined;
  const ok = (result) => (isNote ? null : { jsonrpc: '2.0', id, result });
  const err = (code, message) => (isNote ? null : { jsonrpc: '2.0', id, error: { code, message } });
  switch (method) {
    case 'initialize': return ok({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'open-air-sea', version: VERSION } });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: TOOLS });
    case 'tools/call':
      try {
        const data = await callTool(params?.name, params?.arguments ?? {});
        return ok({ content: [{ type: 'text', text: JSON.stringify(data) }] });
      } catch (e) {
        if (e.code === -32602) return err(-32602, e.message);
        // Only input errors carry a message meant for the caller.
        return ok({ isError: true, content: [{ type: 'text', text: e instanceof RangeError ? e.message : 'internal error' }] });
      }
    default:
      if (typeof method === 'string' && method.startsWith('notifications/')) return null;
      return err(-32601, `method not found: ${String(method).slice(0, 100)}`);
  }
}

export function serveStdio(input = process.stdin, output = process.stdout) {
  const rl = createInterface({ input });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { output.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }) + '\n'); return; }
    const r = await handle(msg);
    if (r) output.write(JSON.stringify(r) + '\n');
  });
  return rl;
}

if (isMain(import.meta.url)) serveStdio();
