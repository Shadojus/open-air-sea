// Regenerates the bundled catalogs from two downloaded files (no network access here):
//   data/airports-world.json.gz  <- OurAirports airports.csv (public domain)
//   data/buoys-world.json.gz     <- NDBC activestations.xml (public domain)
// Usage: node tools/gen-world.mjs <airports.csv> <activestations.xml>
// Files: https://davidmegginson.github.io/ourairports-data/airports.csv
//        https://www.ndbc.noaa.gov/activestations.xml
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { isMain } from '../src/is-main.mjs';

/** RFC 4180 CSV: quoted fields may contain commas, doubled quotes and line breaks. */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

const DUPLICATE = /^[([](misplaced )?duplicate/i;
const round = (v, digits) => +Number(v).toFixed(digits);

/** Large and medium airports plus every other airfield with scheduled service; closed and duplicate entries are left out. */
export function buildAirports(csv, harvestedAt) {
  const [header, ...rows] = parseCsv(csv.replace(/^\uFEFF/, ''));
  const col = Object.fromEntries(header.map((name, i) => [name, i]));
  const airports = [];
  for (const r of rows) {
    const type = r[col.type];
    const scheduled = r[col.scheduled_service] === 'yes';
    const code = type === 'large_airport' ? 'L' : type === 'medium_airport' ? 'M' : scheduled && type !== 'closed' ? 'S' : null;
    const lat = Number(r[col.latitude_deg]), lng = Number(r[col.longitude_deg]);
    const name = r[col.name] ?? '';
    if (!code || DUPLICATE.test(name) || r[col.latitude_deg] === '' || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const elev = r[col.elevation_ft];
    airports.push([
      r[col.iata_code] ?? '', r[col.ident], name, r[col.municipality] ?? '', r[col.iso_country], r[col.continent],
      round(lat, 4), round(lng, 4), elev === '' || elev === undefined ? null : Math.round(Number(elev)), code, scheduled ? 1 : 0,
    ]);
  }
  airports.sort((a, b) => 'LMS'.indexOf(a[9]) - 'LMS'.indexOf(b[9]) || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return {
    schema: 'open-air-sea/airports-world@1',
    source: 'OurAirports (public domain)',
    sourceUrl: 'https://davidmegginson.github.io/ourairports-data/airports.csv',
    harvestedAt,
    totalAirports: airports.length,
    totalCountries: new Set(airports.map((a) => a[4])).size,
    fields: ['iata', 'icao', 'name', 'city', 'country', 'continent', 'lat', 'lon', 'elevFt', 'type', 'scheduled'],
    airports,
  };
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
  if (e[0] !== '#') return ENTITIES[e] ?? m;
  return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
});

export function buildStations(xml, harvestedAt) {
  const buoys = [];
  for (const [, body] of xml.matchAll(/<station\b([^>]*)>/g)) {
    const at = Object.fromEntries([...body.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)].map(([, k, v]) => [k, unescapeXml(v)]));
    const lat = Number(at.lat), lon = Number(at.lon);
    if (!at.id || at.lat === undefined || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const yes = (k) => (at[k] === 'y' ? 1 : 0);
    buoys.push({
      id: at.id.toUpperCase(), n: at.name ?? '', lat, lon, o: at.owner ?? '', p: at.pgm ?? '', t: at.type ?? 'other',
      met: yes('met'), cur: yes('currents'), wq: yes('waterquality'), dart: yes('dart'),
    });
  }
  buoys.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    schema: 'open-air-sea/buoys-world@1',
    source: 'NOAA National Data Buoy Center (NDBC) Active Stations (Public Domain)',
    sourceUrl: 'https://www.ndbc.noaa.gov/activestations.xml',
    harvestedAt,
    totalBuoys: buoys.length,
    dartBuoys: buoys.filter((b) => b.dart).length,
    buoys,
  };
}

/** Write a catalog to data/ and copy it into the self-contained Python package. */
export function writeCatalog(name, catalog) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const file = join(root, 'data', name);
  writeFileSync(file, gzipSync(JSON.stringify(catalog), { level: 9 }));
  copyFileSync(file, join(root, 'python', 'shadojus_air_sea', name));
  return file;
}

if (isMain(import.meta.url)) {
  const [csvPath, xmlPath] = process.argv.slice(2);
  if (!csvPath || !xmlPath) {
    console.error('usage: node tools/gen-world.mjs <airports.csv> <activestations.xml>');
    process.exit(1);
  }
  const now = new Date().toISOString();
  const airports = buildAirports(readFileSync(csvPath, 'utf8'), now);
  const stations = buildStations(readFileSync(xmlPath, 'utf8'), now);
  writeCatalog('airports-world.json.gz', airports);
  writeCatalog('buoys-world.json.gz', stations);
  console.log(`airports=${airports.totalAirports} countries=${airports.totalCountries} stations=${stations.totalBuoys} dart=${stations.dartBuoys}`);
  console.log('Now set updatedAt in data/SOURCES.json and the date in README.md to ' + now.slice(0, 10) + '.');
  console.log('Now run: node tools/gen-seed.mjs   (seed buoy positions come from the station catalog)');
}
