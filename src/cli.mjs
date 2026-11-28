#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { aircraftNear, buoysNear, getBuoyObservation, tideStationsNear, getTidePredictions } from './index.mjs';

const HELP = `open-air-sea — ADS-B aircraft, NDBC buoys, harmonic tides

Usage:
  open-air-sea aircraft <lat> <lng> | <lat>,<lng> [--radius-nm 50] [--live] [--json]
  open-air-sea buoys <lat> <lng> | <lat>,<lng> [--radius-km 300] [--limit 10] [--json]
  open-air-sea buoy <stationId> [--live] [--json]
  open-air-sea tides <lat> <lng> | <lat>,<lng> [--radius-km 300] [--limit 10] [--json]
  open-air-sea tide <stationId> [--live] [--json]
  open-air-sea serve [--port 8787]
  open-air-sea --mcp
`;

const BOOL_FLAGS = new Set(['live', 'json', 'help', 'mcp']);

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
  if (flags.help || pos.length === 0) {
    out(HELP);
    return undefined;
  }
  const [cmd, a, b] = pos;
  const print = (v) => out(JSON.stringify(v, null, 2));
  switch (cmd) {
    case 'aircraft': {
      const [lat, lng] = parseCoords(a, b);
      return print(await aircraftNear(lat, lng, { radiusNm: flags['radius-nm'] ?? 50, live: !!flags.live }));
    }
    case 'buoys': {
      const [lat, lng] = parseCoords(a, b);
      return print(buoysNear(lat, lng, { radiusKm: flags['radius-km'] ?? 300, limit: flags.limit ?? 10 }));
    }
    case 'buoy': return print(await getBuoyObservation(a, { live: !!flags.live }));
    case 'tides': {
      const [lat, lng] = parseCoords(a, b);
      return print(tideStationsNear(lat, lng, { radiusKm: flags['radius-km'] ?? 300, limit: flags.limit ?? 10 }));
    }
    case 'tide': return print(await getTidePredictions(a, { live: !!flags.live }));
    case 'serve': {
      process.env.PORT = flags.port ?? process.env.PORT ?? '8787';
      const { createServer } = await import('./server.mjs');
      const port = Number(process.env.PORT);
      return new Promise(() => createServer().listen(port, '127.0.0.1', () => out(`listening on http://127.0.0.1:${port}`)));
    }
    default: out(HELP); return undefined;
  }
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
  run(process.argv.slice(2)).catch((e) => { console.error(`error: ${e.message}`); process.exit(1); });
}
