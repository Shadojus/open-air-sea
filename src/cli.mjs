#!/usr/bin/env node
import { aircraftNear, buoysNear, getBuoyObservation, tideStationsNear, getTidePredictions } from './index.mjs';

const HELP = `open-air-sea — ADS-B aircraft, NDBC buoys, harmonic tides

Usage:
  open-air-sea aircraft <lat> <lng> [--radius-nm 50] [--live]
  open-air-sea buoys <lat> <lng> [--radius-km 300] [--limit 10]
  open-air-sea buoy <stationId> [--live]
  open-air-sea tides <lat> <lng> [--radius-km 300] [--limit 10]
  open-air-sea tide <stationId> [--live]
  open-air-sea serve [--port 8787]
  open-air-sea --mcp
`;

export async function run(argv, out = console.log) {
  if (argv.includes('--mcp') || argv[0] === 'mcp') {
    const { serveStdio } = await import('./mcp.mjs');
    serveStdio();
    return undefined;
  }
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const k = argv[i].slice(2);
      if (k === 'live') flags.live = true; else flags[k] = argv[++i];
    } else pos.push(argv[i]);
  }
  const [cmd, a, b] = pos;
  const print = (v) => out(JSON.stringify(v, null, 2));
  switch (cmd) {
    case 'aircraft': return print(await aircraftNear(a, b, { radiusNm: flags['radius-nm'] ?? 50, live: !!flags.live }));
    case 'buoys': return print(buoysNear(a, b, { radiusKm: flags['radius-km'] ?? 300, limit: flags.limit ?? 10 }));
    case 'buoy': return print(await getBuoyObservation(a, { live: !!flags.live }));
    case 'tides': return print(tideStationsNear(a, b, { radiusKm: flags['radius-km'] ?? 300, limit: flags.limit ?? 10 }));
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

import { fileURLToPath } from 'node:url';
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  run(process.argv.slice(2)).catch((e) => { console.error(`error: ${e.message}`); process.exit(1); });
}
