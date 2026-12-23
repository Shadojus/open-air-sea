#!/usr/bin/env node
// Minimal MCP (protocol 2024-11-05) stdio server: newline-delimited JSON-RPC.
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { aircraftNear, buoysNear, getBuoyObservation, tideStationsNear, getTidePredictions } from './index.mjs';

const latlng = { lat: { type: 'number' }, lng: { type: 'number' } };
export const TOOLS = [
  { name: 'aircraft_near', description: 'ADS-B aircraft near a point (ADSB.lol, ODbL; seed fallback).', inputSchema: { type: 'object', properties: { ...latlng, radiusNm: { type: 'number' }, live: { type: 'boolean' } }, required: ['lat', 'lng'] } },
  { name: 'buoys_near', description: 'NOAA NDBC wave buoys near a point.', inputSchema: { type: 'object', properties: { ...latlng, radiusKm: { type: 'number' }, limit: { type: 'integer' } }, required: ['lat', 'lng'] } },
  { name: 'buoy_observation', description: 'Latest wave/wind/water observation for an NDBC station.', inputSchema: { type: 'object', properties: { stationId: { type: 'string' }, live: { type: 'boolean' } }, required: ['stationId'] } },
  { name: 'tide_stations_near', description: 'NOAA CO-OPS tide stations near a point.', inputSchema: { type: 'object', properties: { ...latlng, radiusKm: { type: 'number' }, limit: { type: 'integer' } }, required: ['lat', 'lng'] } },
  { name: 'tide_predictions', description: 'High/low tide predictions for a station.', inputSchema: { type: 'object', properties: { stationId: { type: 'string' }, live: { type: 'boolean' } }, required: ['stationId'] } },
];

async function callTool(name, a = {}) {
  switch (name) {
    case 'aircraft_near': return aircraftNear(a.lat, a.lng, { radiusNm: a.radiusNm ?? 50, live: !!a.live });
    case 'buoys_near': return buoysNear(a.lat, a.lng, { radiusKm: a.radiusKm ?? 300, limit: a.limit ?? 10 });
    case 'buoy_observation': return getBuoyObservation(a.stationId, { live: !!a.live });
    case 'tide_stations_near': return tideStationsNear(a.lat, a.lng, { radiusKm: a.radiusKm ?? 300, limit: a.limit ?? 10 });
    case 'tide_predictions': return getTidePredictions(a.stationId, { live: !!a.live });
    default: throw Object.assign(new Error(`unknown tool: ${name}`), { code: -32602 });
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
    case 'initialize': return ok({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'open-air-sea', version: '0.1.0' } });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: TOOLS });
    case 'tools/call':
      try {
        const data = await callTool(params?.name, params?.arguments);
        return ok({ content: [{ type: 'text', text: JSON.stringify(data) }] });
      } catch (e) {
        if (e.code === -32602) return err(-32602, e.message);
        return ok({ isError: true, content: [{ type: 'text', text: e.message }] });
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
if (isMain) serveStdio();
