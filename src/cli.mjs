#!/usr/bin/env node
import {
  aircraftNear, aircraftReport, buoysNear, getBuoyObservation, tideStationsNear, getTidePredictions,
  airportsNear, searchAirports, ndbcStationsNear, VERSION,
} from './index.mjs';
import { isMain } from './is-main.mjs';

const HELP = `open-air-sea ${VERSION} — ADS-B aircraft, NDBC buoys, tides, airports

Usage:
  open-air-sea aircraft <lat> <lng> | <lat>,<lng> [--radius-nm 50] [--live]
  open-air-sea buoys    <lat> <lng> | <lat>,<lng> [--radius-km 300] [--limit 10]
  open-air-sea buoy     <stationId> [--live]
  open-air-sea tides    <lat> <lng> | <lat>,<lng> [--radius-km 300] [--limit 10]
  open-air-sea tide     <stationId> [--live]
  open-air-sea stations <lat> <lng> | <lat>,<lng> [--radius-km 500] [--limit 20] [--dart]
  open-air-sea airports <lat> <lng> | <lat>,<lng> [--radius-km 150] [--limit 20]
  open-air-sea airport  <code or name> [--country US] [--limit 25]
  open-air-sea serve    [--port 8787] [--host 127.0.0.1]
  open-air-sea --mcp
  open-air-sea --version

Output is JSON. Without --live, aircraft, buoy observations and tides are bundled samples.
`;

/** Wrong usage: the message goes to stderr and the process exits with status 2. */
export class UsageError extends Error {}

const BOOL_FLAGS = new Set(['live', 'json', 'help', 'mcp', 'dart', 'version']);

function toBoolFlag(v) {
  if (typeof v === 'boolean') return v;
  const s = String(v ?? '').trim().toLowerCase();
  return !(s === 'false' || s === '0' || s === 'no' || s === '');
}

function parseCoords(a, b) {
  if (typeof a === 'string' && a.includes(',') && b === undefined) {
    const parts = a.split(',').map((s) => s.trim());
    if (parts.length !== 2 || parts[0] === '' || parts[1] === '') {
      throw new RangeError('expected <lat>,<lng> or <lat> <lng>');
    }
    return [parts[0], parts[1]];
  }
  return [a, b];
}

export async function run(argv, out = console.log) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h') {
      flags.help = true;
    } else if (arg === '-v') {
      flags.version = true;
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        const k = arg.slice(2, eq);
        const val = arg.slice(eq + 1);
        flags[k] = BOOL_FLAGS.has(k) ? toBoolFlag(val) : val;
      } else {
        const k = arg.slice(2);
        if (BOOL_FLAGS.has(k)) {
          flags[k] = true;
        } else {
          const next = argv[i + 1];
          if (next !== undefined && !next.startsWith('--')) {
            flags[k] = next;
            i++;
          } else {
            flags[k] = true;
          }
        }
      }
    } else {
      pos.push(arg);
    }
  }
  if (flags.mcp || pos[0] === 'mcp') {
    const { serveStdio } = await import('./mcp.mjs');
    serveStdio();
    return undefined;
  }
  if (flags.version) {
    out(VERSION);
    return undefined;
  }
  if (flags.help || pos.length === 0) {
    out(HELP);
    return undefined;
  }
  const [cmd, a, b] = pos;
  const print = (v) => out(JSON.stringify(v, null, 2));
  const known = (v, id) => { if (v === null) throw new RangeError(`unknown station: ${id}`); return v; };
  const near = (radiusKm, limit) => ({ radiusKm: flags['radius-km'] ?? radiusKm, limit: flags.limit ?? limit });
  switch (cmd) {
    case 'aircraft': {
      const [lat, lng] = parseCoords(a, b);
      return print(aircraftReport(await aircraftNear(lat, lng, { radiusNm: flags['radius-nm'] ?? 50, live: !!flags.live })));
    }
    case 'buoys': {
      const [lat, lng] = parseCoords(a, b);
      return print(buoysNear(lat, lng, near(300, 10)));
    }
    case 'buoy': return print(known(await getBuoyObservation(a, { live: !!flags.live }), a));
    case 'tides': {
      const [lat, lng] = parseCoords(a, b);
      return print(tideStationsNear(lat, lng, near(300, 10)));
    }
    case 'tide': return print(known(await getTidePredictions(a, { live: !!flags.live }), a));
    case 'stations': {
      const [lat, lng] = parseCoords(a, b);
      return print(ndbcStationsNear(lat, lng, { ...near(500, 20), dartOnly: !!flags.dart }));
    }
    case 'airports': {
      const [lat, lng] = parseCoords(a, b);
      return print(airportsNear(lat, lng, near(150, 20)));
    }
    case 'airport':
      if (pos.length < 2 && !flags.country) throw new UsageError('airport needs a code, a name or --country');
      return print(searchAirports(pos.slice(1).join(' '), { country: flags.country === true ? '' : flags.country ?? '', limit: flags.limit ?? 25 }));
    case 'serve': {
      const { serve } = await import('./server.mjs');
      const opts = { log: out };
      if (flags.port !== undefined) opts.port = flags.port;
      if (flags.host !== undefined) opts.host = String(flags.host);
      const server = serve(opts);
      return new Promise((_, reject) => server.on('error', reject));
    }
    default: throw new UsageError(`unknown command: ${cmd}\n\n${HELP}`);
  }
}

if (isMain(import.meta.url)) {
  run(process.argv.slice(2)).catch((e) => {
    console.error(e instanceof UsageError ? e.message : `error: ${e.message}`);
    process.exit(e instanceof UsageError ? 2 : 1);
  });
}
