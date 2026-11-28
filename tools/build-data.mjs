// Builds data/air-sea.db (SQLite via node:sqlite) from data/seed.json.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export function buildDb(dbPath, seed) {
  rmSync(dbPath, { force: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE buoys (id TEXT PRIMARY KEY, name TEXT, lat REAL, lng REAL, region TEXT,
      wave_height_m REAL, dominant_period_sec REAL, water_temp_c REAL, wind_speed_kts REAL, pressure_hpa REAL);
    CREATE TABLE tide_stations (id TEXT PRIMARY KEY, name TEXT, lat REAL, lng REAL, state TEXT, msl_m REAL, range_m REAL, m2_phase_deg REAL);
    CREATE TABLE aircraft (hex TEXT PRIMARY KEY, flight TEXT, lat REAL, lng REAL, alt_baro_ft INTEGER, ground_speed_kt REAL,
      track_deg REAL, vertical_rate_fpm INTEGER, squawk TEXT, category TEXT);
  `);
  const ib = db.prepare('INSERT INTO buoys VALUES (?,?,?,?,?,?,?,?,?,?)');
  for (const b of seed.buoys) { const o = b.observation; ib.run(b.id, b.name, b.lat, b.lng, b.region, o.waveHeightM, o.dominantPeriodSec, o.waterTempC, o.windSpeedKts, o.pressureHpa); }
  const it = db.prepare('INSERT INTO tide_stations VALUES (?,?,?,?,?,?,?,?)');
  for (const t of seed.tideStations) it.run(t.id, t.name, t.lat, t.lng, t.state, t.mslM, t.rangeM, t.m2PhaseDeg);
  const ia = db.prepare('INSERT INTO aircraft VALUES (?,?,?,?,?,?,?,?,?,?)');
  for (const a of seed.aircraft) ia.run(a.hex, a.flight, a.lat, a.lng, a.altBaroFt, a.groundSpeedKt, a.trackDeg, a.verticalRateFpm, a.squawk, a.category);
  return db;
}

const here = dirname(fileURLToPath(import.meta.url));
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const seed = JSON.parse(readFileSync(join(here, '..', 'data', 'seed.json'), 'utf8'));
  const out = process.argv[2] ?? join(here, '..', 'data', 'air-sea.db');
  const db = buildDb(out, seed);
  const n = (t) => db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c;
  console.log(`wrote ${out}: buoys=${n('buoys')} tide_stations=${n('tide_stations')} aircraft=${n('aircraft')}`);
  db.close();
}
