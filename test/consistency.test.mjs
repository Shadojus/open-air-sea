// The six surfaces (library, REST, CLI, MCP, Python, explorer) must agree with each other and
// with the README. These tests fail when one of them drifts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import {
  VERSION, ALLOWED_HOSTS, TIDE_WINDOW_HOURS, sources, seed, aircraftNear, aircraftReport, getBuoyObservation, getTidePredictions,
  airportsNear, searchAirports, ndbcStationsNear, worldBuoysNear, loadWorldAirports, loadWorldBuoys, parseCoops,
} from '../src/index.mjs';
import { createServer, openApiSpec, RateLimiter } from '../src/server.mjs';
import { handle, callTool, TOOLS } from '../src/mcp.mjs';
import { buildAirports, buildStations, parseCsv } from '../tools/gen-world.mjs';

const read = (p) => readFileSync(p, 'utf8');
const cli = (args) => spawnSync(process.execPath, ['src/cli.mjs', ...args], { encoding: 'utf8' });
const python = ['python3', 'python'].find((exe) => spawnSync(exe, ['--version']).status === 0);
const pyCli = (args) => spawnSync(python, ['-m', 'shadojus_air_sea.cli', ...args], { encoding: 'utf8', cwd: 'python' });
const json = (body) => async () => new Response(JSON.stringify(body));

test('one version everywhere', async () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(VERSION, pkg.version);
  assert.equal(openApiSpec().info.version, pkg.version);
  assert.equal((await handle({ jsonrpc: '2.0', id: 1, method: 'initialize' })).result.serverInfo.version, pkg.version);
  assert.equal(cli(['--version']).stdout.trim(), pkg.version);
  assert.match(read('python/pyproject.toml'), new RegExp(`^version = "${pkg.version}"$`, 'm'));
  assert.match(read('python/shadojus_air_sea/core.py'), new RegExp(`^__version__ = "${pkg.version}"$`, 'm'));
});

test('sources: live hosts form the allowlist in Node and Python, bundled files exist', () => {
  const live = sources.sources.filter((s) => s.host);
  const bundled = sources.sources.filter((s) => s.bundled);
  assert.equal(live.length + bundled.length, sources.sources.length, 'every source is either live or bundled');
  assert.deepEqual([...ALLOWED_HOSTS], live.map((s) => s.host));
  for (const s of live) assert.equal(new URL(s.url.replace(/[{}]/g, '')).hostname, s.host);
  for (const s of bundled) assert.ok(existsSync(s.bundled), s.bundled);
  const py = read('python/shadojus_air_sea/core.py').match(/ALLOWED_HOSTS = frozenset\(\s*\{([^}]*)\}/)[1];
  assert.deepEqual([...py.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort(), [...ALLOWED_HOSTS].sort());
  const readme = read('README.md');
  for (const s of sources.sources) assert.ok(readme.includes(s.attribution.split(' ')[0]) && readme.includes(s.license), `README names ${s.id} and its license`);
});

test('copies of bundled data are byte-identical', () => {
  const same = (a, b) => assert.ok(readFileSync(a).equals(readFileSync(b)), `${b} differs from ${a}`);
  same('data/seed.json', 'docs/seed.json');
  same('data/seed.json', 'python/shadojus_air_sea/seed.json');
  same('data/airports-world.json.gz', 'python/shadojus_air_sea/airports-world.json.gz');
  same('data/buoys-world.json.gz', 'python/shadojus_air_sea/buoys-world.json.gz');
});

test('catalogs are clean and the seed buoys sit where the station catalog puts them', () => {
  const a = loadWorldAirports(), b = loadWorldBuoys();
  assert.equal(a.totalAirports, a.airports.length);
  assert.equal(a.totalCountries, new Set(a.airports.map((r) => r[4])).size);
  assert.equal(new Set(a.airports.map((r) => r[1])).size, a.airports.length, 'unique idents');
  for (const r of a.airports) {
    assert.equal(r.length, a.fields.length);
    assert.ok(Math.abs(r[6]) <= 90 && Math.abs(r[7]) <= 180 && !/duplicate/i.test(r[2]), r[1]);
  }
  assert.equal(b.totalBuoys, b.buoys.length);
  assert.equal(b.dartBuoys, b.buoys.filter((s) => s.dart).length);
  const byId = new Map(b.buoys.map((s) => [s.id, s]));
  for (const s of seed.buoys) {
    const c = byId.get(s.id);
    if (c) assert.deepEqual([s.lat, s.lng], [+c.lat.toFixed(3), +c.lon.toFixed(3)], s.id);
  }
});

test('catalog lookups validate like the seed lookups and rank search hits', () => {
  assert.equal(airportsNear(48.35, 11.78, { limit: 1 })[0].iata, 'MUC');
  assert.equal(searchAirports('lhr', { limit: 1 })[0].icao, 'EGLL');
  assert.equal(searchAirports('EDDM')[0].iata, 'MUC');
  assert.equal(searchAirports('munich')[0].iata, 'MUC');
  assert.ok(searchAirports('', { country: 'de', limit: 500 }).every((x) => x.country === 'DE'));
  const dart = ndbcStationsNear(20, -157, { radiusKm: 2000, dartOnly: true });
  assert.ok(dart.length > 0 && dart.every((s) => s.dart && s.type === 'dart'));
  assert.ok(dart.every((s, i) => i === 0 || dart[i - 1].distanceKm <= s.distanceKm));
  assert.equal(worldBuoysNear, ndbcStationsNear);
  for (const bad of [() => airportsNear(null, 0), () => airportsNear(0, 0, { radiusKm: 'x' }), () => airportsNear(0, 0, { limit: 0 }),
    () => ndbcStationsNear(91, 0), () => ndbcStationsNear(0, 0, { limit: 501 }), () => searchAirports('x', { limit: 'many' })]) {
    assert.throws(bad, RangeError);
  }
});

test('live aircraft: plain decimals in the URL, nothing outside the radius, flags survive JSON', async () => {
  let seen;
  const far = { ac: [{ hex: 'aaaaaa', lat: 0.1, lon: 0 }, { hex: 'bbbbbb', lat: 3, lon: 0 }] };
  const r = await aircraftNear(1e-7, -1e-7, { radiusNm: 20.4, live: true, fetchImpl: async (u) => { seen = u; return json(far)(); } });
  assert.equal(seen, 'https://api.adsb.lol/v2/point/0/0/21');
  assert.deepEqual(r.map((a) => a.hex), ['aaaaaa']);
  const report = JSON.parse(JSON.stringify(aircraftReport(r)));
  assert.deepEqual([report.count, report.isLive, report.fallback, report.liveError], [1, true, false, null]);
  const failed = aircraftReport(await aircraftNear(40.9, -73.2, { live: true, fetchImpl: async () => { throw new Error('offline'); } }));
  assert.deepEqual([failed.isLive, failed.fallback, failed.liveError], [false, true, 'offline']);
});

test('live tides cover the same window as the seed model: now to now + 48 h', async () => {
  const now = Date.parse('2026-11-28T20:00:00Z');
  const t = (s) => ({ t: s, v: '1.0', type: 'H' });
  let seen;
  const fetchImpl = async (u) => { seen = u; return json({ predictions: [t('2026-11-28 03:12'), t('2026-11-28 21:00'), t('2026-11-30 19:59'), t('2026-11-30 20:01')] })(); };
  const live = await getTidePredictions('8518750', { live: true, now, fetchImpl });
  assert.match(seen, /begin_date=20261128&range=72$/);
  assert.deepEqual(live.predictions.map((p) => p.time), ['2026-11-28T21:00:00Z', '2026-11-30T19:59:00Z']);
  const model = await getTidePredictions('8518750', { now });
  for (const p of model.predictions) assert.ok(Date.parse(p.time) >= now && Date.parse(p.time) <= now + TIDE_WINDOW_HOURS * 3600_000);
});

test('a station outside the seed gets its name and position from the catalog', async () => {
  const id = loadWorldBuoys().buoys.find((s) => !seed.buoys.some((b) => b.id === s.id)).id;
  const offline = await getBuoyObservation(id);
  assert.deepEqual([offline.source, offline.waveHeightM, offline.isLive], ['ndbc-catalog', null, false]);
  assert.ok(offline.name && Number.isFinite(offline.lat));
  const failed = await getBuoyObservation(id, { live: true, fetchImpl: async () => { throw new Error('offline'); } });
  assert.deepEqual([failed.fallback, failed.liveError], [true, 'offline']);
  const ndbc = '#YY  MM DD hh mm WVHT\n2026 11 28 11 50 2.1\n';
  const live = await getBuoyObservation(id, { live: true, fetchImpl: async () => new Response(ndbc) });
  assert.deepEqual([live.source, live.name, live.waveHeightM], ['noaa-ndbc', offline.name, 2.1]);
  assert.equal(await getBuoyObservation('ZZZZZ'), null);
});

test('REST: every documented path answers, every answered path is documented', async () => {
  const server = createServer({ limiter: new RateLimiter({ limit: 1000 }) });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const sample = { lat: 40.7, lng: -74, q: 'jfk', id: '44008' };
    for (const [path, { get }] of Object.entries(openApiSpec().paths)) {
      const query = (get.parameters ?? []).filter((p) => p.in === 'query' && sample[p.name] !== undefined).map((p) => `${p.name}=${sample[p.name]}`).join('&');
      const url = path.replace('{id}', path.includes('tides') ? '8518750' : sample.id) + (query ? `?${query}` : '');
      assert.equal((await fetch(base + url)).status, 200, url);
    }
    const st = await (await fetch(`${base}/v1/stations/near?lat=20&lng=-157&radiusKm=2000&dart=1&limit=3`)).json();
    assert.ok(st.count > 0 && st.count <= 3 && st.stations.every((s) => s.dart));
    assert.equal((await (await fetch(`${base}/v1/airports/near?lat=48.35&lng=11.78&limit=1`)).json()).airports[0].iata, 'MUC');
    assert.equal((await (await fetch(`${base}/v1/airports/search?q=lhr&limit=1`)).json()).airports[0].icao, 'EGLL');
    for (const bad of ['/v1/airports/near', '/v1/airports/near?lat=1&lng=2&limit=0', '/v1/stations/near?lat=x&lng=2', '/v1/airports/search?limit=abc']) {
      const res = await fetch(base + bad);
      assert.equal(res.status, 400, bad);
      assert.equal(typeof (await res.json()).error, 'string');
    }
    const health = await (await fetch(`${base}/health`)).json();
    assert.deepEqual([health.airports, health.ndbcStations], [loadWorldAirports().airports.length, loadWorldBuoys().buoys.length]);
  } finally { server.close(); }
  const routes = [...read('src/server.mjs').matchAll(/path === '([^']+)'|path\.match\(\/\^\\\/v1\\\/(\w+)\\\//g)].map((m) => m[1] ?? `/v1/${m[2]}/{id}`);
  assert.deepEqual(routes.sort(), Object.keys(openApiSpec().paths).sort());
});

test('MCP: aircraft keep their live flags, unknown stations and bad input are tool errors', async () => {
  const call = async (name, args) => (await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).result;
  const ac = JSON.parse((await call('aircraft_near', { lat: 40.9, lng: -73.2, radiusNm: 100, live: false })).content[0].text);
  assert.deepEqual([ac.isLive, ac.fallback, ac.count > 0], [false, false, true]);
  assert.equal(JSON.parse((await call('airport_search', { query: 'lhr', limit: 1 })).content[0].text)[0].icao, 'EGLL');
  assert.equal(JSON.parse((await call('airports_near', { lat: 48.35, lng: 11.78, limit: 1 })).content[0].text)[0].iata, 'MUC');
  assert.ok(JSON.parse((await call('ndbc_stations_near', { lat: 20, lng: -157, dartOnly: true })).content[0].text).every((s) => s.dart));
  for (const [name, args] of [['buoy_observation', { stationId: 'ZZZZZ', live: false }], ['tide_predictions', { stationId: '0000000', live: false }], ['buoys_near', {}], ['aircraft_near', 'x']]) {
    const r = await call(name, args);
    assert.equal(r.isError, true, name);
    assert.doesNotMatch(r.content[0].text, /internal error/);
  }
  for (const t of TOOLS) assert.ok(t.description.length > 20 && t.inputSchema.type === 'object', t.name);
  // Any JSON value in any argument is either accepted or refused with a message, never "internal error".
  const base = { lat: 1, lng: 2, stationId: '44008', query: 'a', live: false };
  for (const t of TOOLS) for (const k of Object.keys(t.inputSchema.properties).filter((k) => k !== 'live')) for (const v of [null, 1, 'x', [], {}, true, [1], { toString: 1 }, '\u0000']) {
    const r = await call(t.name, { ...base, [k]: v });
    if (r.isError) assert.doesNotMatch(r.content[0].text, /internal error/, `${t.name} ${k}=${JSON.stringify(v)}`);
  }
  assert.equal((await call('buoys_near', { lat: [1], lng: 2 })).isError, true);
});

test('MCP asks the upstream unless live is false', async () => {
  const urls = [];
  const fetchImpl = async (u) => { urls.push(new URL(u).hostname); throw new Error('offline'); };
  const ac = await callTool('aircraft_near', { lat: 40.9, lng: -73.2 }, { fetchImpl });
  assert.deepEqual([ac.isLive, ac.fallback, ac.liveError], [false, true, 'offline']);
  assert.equal((await callTool('buoy_observation', { stationId: '44008' }, { fetchImpl })).fallback, true);
  assert.equal((await callTool('tide_predictions', { stationId: '8518750' }, { fetchImpl })).fallback, true);
  assert.deepEqual(urls, ['api.adsb.lol', 'www.ndbc.noaa.gov', 'api.tidesandcurrents.noaa.gov']);
  for (const off of [false]) {
    assert.equal((await callTool('aircraft_near', { lat: 40.9, lng: -73.2, live: off }, { fetchImpl })).fallback, false);
  }
  assert.equal(urls.length, 3);
  for (const t of TOOLS.filter((x) => x.inputSchema.properties.live)) assert.equal(t.inputSchema.properties.live.default, true, t.name);
});

test('CLI: usage errors exit 2, bad input and unknown stations exit 1', () => {
  assert.equal(cli(['nope']).status, 2);
  assert.equal(cli(['airport']).status, 2);
  const unknown = cli(['buoy', 'ZZZZZ']);
  assert.deepEqual([unknown.status, unknown.stdout], [1, '']);
  assert.match(unknown.stderr, /unknown station/);
  assert.equal(cli(['buoys', 'abc', '1']).status, 1);
  assert.equal(cli(['serve', '--port', 'abc']).status, 1);
  assert.equal(cli(['--help']).status, 0);
});

test('README documents every REST path, MCP tool and CLI command', () => {
  const readme = read('README.md');
  for (const path of Object.keys(openApiSpec().paths)) assert.ok(readme.includes(path.replace('{id}', ':id')), path);
  for (const t of TOOLS) assert.ok(readme.includes(`\`${t.name}\``), t.name);
  const n = (v) => v.toLocaleString('en-US');
  for (const count of [loadWorldAirports().totalAirports, loadWorldAirports().totalCountries, loadWorldBuoys().totalBuoys, loadWorldBuoys().dartBuoys,
    seed.buoys.length, seed.tideStations.length, seed.aircraft.length]) assert.ok(readme.includes(n(count)), `README states ${n(count)}`);
  const commands = [...cli(['--help']).stdout.matchAll(/^ {2}open-air-sea (\w+)/gm)].map((m) => m[1]);
  assert.ok(commands.length >= 9);
  for (const c of commands) assert.ok(new RegExp(`cli\\.mjs ${c}\\b`).test(readme), `README shows "cli.mjs ${c}"`);
});

test('Node and Python CLIs print the same JSON', { skip: !python && 'python not installed' }, () => {
  for (const args of [
    ['aircraft', '40.9,-73.2', '--radius-nm', '120'], ['buoys', '40.5', '-69.5', '--limit', '5'], ['buoy', '44008'], ['buoy', '51045'],
    ['tides', '40.7,-74', '--radius-km', '500'], ['stations', '20', '-157', '--radius-km', '1500', '--dart'], ['stations', '54', '7.9', '--limit', '4'],
    ['airports', '48.35', '11.78', '--limit', '6'], ['airport', 'san', '--country', 'US', '--limit', '12'], ['airport', 'EDDM'], ['airport', '--country', 'is'],
  ]) {
    const node = cli(args), py = pyCli(args);
    assert.equal(py.status, 0, `${args.join(' ')}: ${py.stderr}`);
    assert.deepEqual(JSON.parse(py.stdout), JSON.parse(node.stdout), args.join(' '));
  }
  for (const args of [['buoy', 'ZZZZZ'], ['buoys', '95', '0'], ['airports', '0', '0', '--limit', '0']]) {
    assert.deepEqual([cli(args).status, pyCli(args).status], [1, 1], args.join(' '));
  }
});

test('gen-world builds both catalogs from the upstream file formats', () => {
  assert.deepEqual(parseCsv('a,"b ""x"", y",c\r\n1,"2\n3",\n'), [['a', 'b "x", y', 'c'], ['1', '2\n3', '']]);
  const csv = [
    'id,ident,type,name,latitude_deg,longitude_deg,elevation_ft,continent,iso_country,iso_region,municipality,scheduled_service,icao_code,iata_code',
    '1,EDDM,large_airport,"Munich Airport",48.353802,11.7861,1487,EU,DE,DE-BY,Munich,yes,EDDM,MUC',
    '2,EDMA,medium_airport,"Augsburg, Airport",48.425,10.9317,,EU,DE,DE-BY,Augsburg,no,EDMA,AGB',
    '3,XX-1,small_airport,Grass Strip,1,2,10,EU,DE,DE-BY,,no,,',
    '4,XX-2,seaplane_base,Harbour,3,4,0,NA,CA,CA-BC,Port,yes,,YHB',
    '5,XX-3,medium_airport,[Duplicate] Somewhere,5,6,7,NA,CA,CA-BC,,no,,',
    '6,XX-4,closed,Old Field,5,6,7,NA,CA,CA-BC,,yes,,',
  ].join('\n');
  const a = buildAirports(csv, '2026-01-01T00:00:00.000Z');
  assert.deepEqual([a.totalAirports, a.totalCountries], [3, 2]);
  assert.deepEqual(a.airports, [
    ['MUC', 'EDDM', 'Munich Airport', 'Munich', 'DE', 'EU', 48.3538, 11.7861, 1487, 'L', 1],
    ['AGB', 'EDMA', 'Augsburg, Airport', 'Augsburg', 'DE', 'EU', 48.425, 10.9317, null, 'M', 0],
    ['YHB', 'XX-2', 'Harbour', 'Port', 'CA', 'NA', 3, 4, 0, 'S', 1],
  ]);
  const xml = `<?xml version="1.0"?><stations created="x" count="2">
    <station id="21413" lat="33.3317" lon="146.512" name="SOUTHEAST TOKYO &amp; more" owner="NDBC" pgm="Tsunami" type="dart" met="n" currents="n" waterquality="n" dart="y"/>
    <station id="0y2w3" lat="44.794" lon="-87.313" elev="179" name="Sturgeon Bay" owner="U.S.C.G." pgm="IOOS Partners" type="fixed" met="y" currents="n" waterquality="n" dart="n"/>
    <station id="bad" name="no position"/></stations>`;
  const s = buildStations(xml, '2026-01-01T00:00:00.000Z');
  assert.deepEqual([s.totalBuoys, s.dartBuoys], [2, 1]);
  assert.deepEqual(s.buoys[0], { id: '0Y2W3', n: 'Sturgeon Bay', lat: 44.794, lon: -87.313, o: 'U.S.C.G.', p: 'IOOS Partners', t: 'fixed', met: 1, cur: 0, wq: 0, dart: 0 });
  assert.equal(s.buoys[1].n, 'SOUTHEAST TOKYO & more');
});

test('parseCoops drops empty, null and boolean heights instead of turning them into 0 m', () => {
  const preds = parseCoops({
    predictions: [
      { t: '2026-11-28 06:00', v: '', type: 'H' },
      { t: '2026-11-28 12:00', v: null, type: 'L' },
      { t: '2026-11-28 15:00', v: false, type: 'H' },
      { t: '2026-11-28 18:00', v: '1.25', type: 'H' },
    ],
  });
  assert.deepEqual(preds, [{ time: '2026-11-28T18:00:00Z', type: 'H', heightM: 1.25 }]);
});

test('Node and Python CLIs both accept southern-hemisphere comma coordinates', { skip: !python && 'python not installed' }, () => {
  const args = ['airports', '-33.86,151.21', '--limit', '2'];
  const node = cli(args), py = pyCli(args);
  assert.equal(node.status, 0, node.stderr);
  assert.equal(py.status, 0, py.stderr);
  assert.deepEqual(JSON.parse(py.stdout), JSON.parse(node.stdout));
});
