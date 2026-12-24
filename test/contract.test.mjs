import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  aircraftNear, buoysNear, getBuoyObservation, tideStationsNear, getTidePredictions,
  parseNdbc, parseAdsbLol, parseCoops, tideHeight, tideExtremes, seed, safeFetchText,
} from '../src/index.mjs';
import { createServer, RateLimiter } from '../src/server.mjs';
import { handle } from '../src/mcp.mjs';
import { buildDb } from '../tools/build-data.mjs';

const NDBC = `#YY  MM DD hh mm WDIR WSPD GST  WVHT   DPD   APD MWD   PRES  ATMP  WTMP  DEWP  VIS PTDY  TIDE
#yr  mo dy hr mn degT m/s  m/s     m   sec   sec degT   hPa  degC  degC  degC  nmi  hPa    ft
2026 11 28 11 50 220  7.0  9.0   2.1  10.0   6.2 215 1012.3  14.0  18.5    MM   MM   MM    MM
2026 11 28 11 40 220  6.0  8.0   2.0   9.0   6.1 215 1012.0  14.0  18.4    MM   MM   MM    MM
`;
const mkFetch = (body, ok = true) => async () => ({ ok, status: ok ? 200 : 500, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });

test('seed sizes', () => {
  assert.ok(seed.buoys.length >= 60);
  assert.ok(seed.tideStations.length >= 40);
  assert.ok(seed.aircraft.length >= 10);
});

test('parseNdbc multi-row wave scanner & Range/206 live buoy', async () => {
  const o = parseNdbc(NDBC);
  assert.equal(o.waveHeightM, 2.1);
  assert.equal(o.dominantPeriodSec, 10);
  assert.equal(o.waterTempC, 18.5);
  assert.equal(o.windSpeedKts, 13.6);
  assert.equal(o.pressureHpa, 1012.3);
  assert.equal(o.observedAt, '2026-11-28T11:50:00Z');
  assert.throws(() => parseNdbc('nope'));

  // Multi-row: newest 10-min rows have MM in WVHT/DPD/WTMP; hourly row below has real values
  const multiRow = `#YY  MM DD hh mm WDIR WSPD GST  WVHT   DPD   APD MWD   PRES  ATMP  WTMP
#yr  mo dy hr mn degT m/s  m/s     m   sec   sec degT   hPa  degC  degC
2026 11 28 14 20 260 11.0 14.0    MM    MM    MM  MM 1000.0  12.1    MM
2026 11 28 14 10 260 12.0 15.0   4.8    MM   8.0 204 1000.2  12.0    MM
2026 11 28 14 00 260 10.0 13.0   4.5  11.0   7.5 200 1000.5  12.2  14.3
`;
  const m = parseNdbc(multiRow);
  assert.equal(m.observedAt, '2026-11-28T14:20:00Z');
  assert.equal(m.windSpeedKts, +(11.0 * 1.943844).toFixed(1));
  assert.equal(m.pressureHpa, 1000.0);
  assert.equal(m.waveHeightM, 4.8);
  assert.equal(m.dominantPeriodSec, 11.0);
  assert.equal(m.waterTempC, 14.3);

  // Verify Range: bytes=0-16384 header is sent and HTTP 206 is accepted
  let seenHeaders;
  const fetch206 = async (_u, init) => {
    seenHeaders = init.headers;
    return { ok: true, status: 206, text: async () => multiRow };
  };
  const liveBuoy = await getBuoyObservation('44008', { live: true, fetchImpl: fetch206 });
  assert.equal(seenHeaders.Range, 'bytes=0-16384');
  assert.equal(liveBuoy.source, 'noaa-ndbc');
  assert.equal(liveBuoy.isLive, true);
  assert.equal(liveBuoy.fallback, false);
  assert.equal(liveBuoy.liveError, null);
  assert.equal(liveBuoy.waveHeightM, 4.8);
  assert.equal(liveBuoy.dominantPeriodSec, 11.0);

  // Verify live error fallback carries explicit metadata
  const fbBuoy = await getBuoyObservation('44008', { live: true, fetchImpl: mkFetch('err', false) });
  assert.equal(fbBuoy.source, 'seed');
  assert.equal(fbBuoy.isLive, false);
  assert.equal(fbBuoy.fallback, true);
  assert.match(fbBuoy.liveError, /500/);
});

test('parseAdsbLol + live aircraftNear with fetch injection', async () => {
  const payload = { ac: [{ hex: 'ABC123', flight: 'TEST1  ', lat: 40.7, lon: -74, alt_baro: 'ground', gs: 10, track: 90, baro_rate: 0, squawk: '1200', category: 'A3' }, { hex: 'x' }] };
  assert.equal(parseAdsbLol(payload).length, 1);
  let seen;
  const f = async (u) => { seen = u; return mkFetch(payload)(); };
  const r = await aircraftNear(40.7, -74, { radiusNm: 20, live: true, fetchImpl: f });
  assert.equal(seen, 'https://api.adsb.lol/v2/point/40.7/-74/20');
  assert.equal(r[0].flight, 'TEST1');
  assert.equal(r[0].altBaroFt, 0);
  assert.equal(r[0].source, 'adsb-lol');
});

test('live failure falls back to seed', async () => {
  const r = await aircraftNear(40.9, -73.2, { radiusNm: 100, live: true, fetchImpl: mkFetch('x', false) });
  assert.ok(r.length > 0);
  assert.equal(r.isLive, false);
  assert.equal(r.fallback, true);
  assert.match(r.liveError, /500/);
  assert.ok(r.every((a) => a.source === 'seed'));
  assert.ok(r.every((a, i) => i === 0 || r[i - 1].distanceNm <= a.distanceNm));
});

test('Null-Island validation: null/undefined/empty coordinates throw RangeError', async () => {
  await assert.rejects(() => aircraftNear(null, null), RangeError);
  await assert.rejects(() => aircraftNear(undefined, -74), RangeError);
  await assert.rejects(() => aircraftNear('', ''), RangeError);
  assert.throws(() => buoysNear(null, null), RangeError);
  assert.throws(() => buoysNear(undefined, undefined), RangeError);
  assert.throws(() => buoysNear(' ', ' '), RangeError);
  assert.throws(() => tideStationsNear(null, null), RangeError);
  assert.throws(() => tideStationsNear(false, true), RangeError);
});

test('allowlist rejects foreign hosts and http', async () => {
  await assert.rejects(safeFetchText('https://evil.example/x', { fetchImpl: mkFetch('') }), /allowlisted/);
  await assert.rejects(safeFetchText('http://api.adsb.lol/x', { fetchImpl: mkFetch('') }), /https/);
});

test('buoys and observations', async () => {
  const near = buoysNear(40.5, -69.5, { radiusKm: 300, limit: 3 });
  assert.equal(near[0].id, '44008');
  assert.ok(near.length <= 3);
  const live = await getBuoyObservation('44008', { live: true, fetchImpl: mkFetch(NDBC) });
  assert.equal(live.source, 'noaa-ndbc');
  assert.equal(live.waveHeightM, 2.1);
  assert.equal((await getBuoyObservation('44008')).source, 'seed');
  assert.equal(await getBuoyObservation('99999'), null);
  assert.throws(() => buoysNear(100, 0), RangeError);
});

test('tides: coops parse, harmonic model', async () => {
  const coops = { predictions: [{ t: '2026-11-28 03:12', v: '1.234', type: 'H' }, { t: '2026-11-28 09:20', v: '-0.100', type: 'L' }] };
  assert.deepEqual(parseCoops(coops)[0], { time: '2026-11-28T03:12:00Z', type: 'H', heightM: 1.234 });
  const live = await getTidePredictions('8518750', { live: true, fetchImpl: mkFetch(coops), now: Date.parse('2026-11-28T00:00:00Z') });
  assert.equal(live.source, 'noaa-coops');
  assert.equal(live.predictions.length, 2);
  const st = seed.tideStations[0];
  const ex = tideExtremes(st, 1_800_000_000, 48);
  assert.ok(ex.length >= 7 && ex.length <= 9);
  assert.equal(ex[0].type === 'H' ? ex[1].type : ex[0].type, 'L');
  const h = ex.find((e) => e.type === 'H');
  assert.ok(Math.abs(tideHeight(st, Date.parse(h.time) / 1000) - h.heightM) < 0.01);
  const near = tideStationsNear(40.7, -74, { limit: 2 });
  assert.equal(near[0].id, '8518750');
  const seedPred = await getTidePredictions('8518750');
  assert.equal(seedPred.source, 'seed');
  assert.equal(await getTidePredictions('0000000'), null);
});

test('RateLimiter buckets IPv6 by /64', () => {
  assert.equal(RateLimiter.key('2001:db8:1:2:aaaa::1'), RateLimiter.key('2001:db8:1:2:bbbb::9'));
  assert.notEqual(RateLimiter.key('2001:db8:1:3::1'), RateLimiter.key('2001:db8:1:2::1'));
  assert.equal(RateLimiter.key('::ffff:1.2.3.4'), '1.2.3.4');
  const rl = new RateLimiter({ limit: 2 });
  assert.ok(rl.check('2001:db8::1').allowed);
  assert.ok(rl.check('2001:db8::2').allowed);
  assert.equal(rl.check('2001:db8::3').allowed, false);
});

test('HTTP server contract', async () => {
  const server = createServer({ limiter: new RateLimiter({ limit: 1000 }), fetchImpl: mkFetch(NDBC) });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (p, h) => fetch(base + p, { headers: h });
  try {
    assert.equal((await (await get('/health')).json()).ok, true);
    const spec = await (await get('/openapi.json')).json();
    assert.equal(spec.openapi, '3.1.0');
    for (const p of ['/v1/aircraft/near', '/v1/buoys/near', '/v1/buoys/{id}', '/v1/tides/near', '/v1/tides/{id}', '/v1/sources']) assert.ok(spec.paths[p], p);
    const r = await get('/v1/buoys/near?lat=40.5&lng=-69.5&limit=2');
    assert.equal(r.status, 200);
    const etag = r.headers.get('etag');
    assert.ok(etag);
    assert.equal((await get('/v1/buoys/near?lat=40.5&lng=-69.5&limit=2', { 'if-none-match': etag })).status, 304);
    assert.equal((await get('/v1/buoys/44008')).status, 200);
    assert.equal((await get('/v1/buoys/ZZZZZ')).status, 404);
    assert.equal((await get('/v1/buoys/near?lat=abc&lng=1')).status, 400);
    // Regression: missing or empty lat/lng MUST return HTTP 400, never Null Island (0,0)
    assert.equal((await get('/v1/aircraft/near')).status, 400);
    assert.equal((await get('/v1/aircraft/near?lat=40.7')).status, 400);
    assert.equal((await get('/v1/aircraft/near?lat=&lng=')).status, 400);
    assert.equal((await get('/v1/buoys/near')).status, 400);
    assert.equal((await get('/v1/buoys/near?lng=-69.5')).status, 400);
    assert.equal((await get('/v1/tides/near')).status, 400);
    assert.equal((await get('/v1/tides/near?lat=&lng=-74')).status, 400);
    assert.equal((await get('/v1/tides/8518750')).status, 200);
    assert.equal((await get('/v1/tides/near?lat=40.7&lng=-74')).status, 200);
    const acJson = await (await get('/v1/aircraft/near?lat=40.9&lng=-73.2&radiusNm=100')).json();
    assert.ok(acJson.count > 0);
    assert.equal(acJson.isLive, false);
    assert.equal(acJson.fallback, false);
    assert.equal(acJson.liveError, null);
    assert.equal((await (await get('/v1/sources')).json()).sources.length, 6);
    assert.equal((await get('/nope')).status, 404);
    assert.equal((await fetch(base + '/health', { method: 'POST' })).status, 405);
  } finally { server.close(); }
  const lim = createServer({ limiter: new RateLimiter({ limit: 1 }) });
  lim.listen(0, '127.0.0.1'); await once(lim, 'listening');
  try {
    const b = `http://127.0.0.1:${lim.address().port}/health`;
    assert.equal((await fetch(b)).status, 200);
    const r2 = await fetch(b);
    assert.equal(r2.status, 429);
    assert.ok(r2.headers.get('retry-after'));
  } finally { lim.close(); }
});

test('MCP handshake and tools (in-process)', async () => {
  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.result.protocolVersion, '2024-11-05');
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const list = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(list.result.tools.length, 8);
  const call = await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'buoys_near', arguments: { lat: 40.5, lng: -69.5, limit: 1 } } });
  assert.equal(JSON.parse(call.result.content[0].text)[0].id, '44008');
  assert.equal((await handle({ jsonrpc: '2.0', id: 4, method: 'nope' })).error.code, -32601);
});

test('MCP stdio process', async () => {
  const p = spawn(process.execPath, ['src/mcp.mjs'], { stdio: ['pipe', 'pipe', 'inherit'] });
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  const [chunk] = await once(p.stdout, 'data');
  assert.equal(JSON.parse(chunk.toString().split('\n')[0]).result.serverInfo.name, 'open-air-sea');
  p.kill();
});

test('build-data creates sqlite db', async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'oas-'));
  const db = buildDb(join(dir, 't.db'), seed);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM buoys').get().c, seed.buoys.length);
  db.close(); rmSync(dir, { recursive: true, force: true });
});

test('CLI supports comma & space coords, boolean flags in any position, and self-contained docs/python seed', async () => {
  const { readFileSync, existsSync } = await import('node:fs');
  const runCli = (args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['src/cli.mjs', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => (out += d.toString('utf8')));
    child.stderr.on('data', (d) => (err += d.toString('utf8')));
    child.on('close', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err || `exit ${code}`))));
  });

  const acSpace = await runCli(['aircraft', '40.9', '-73.2', '--radius-nm', '100', '--json']);
  assert.ok(acSpace.count > 0 && acSpace.aircraft.length === acSpace.count);
  const acComma = await runCli(['--json', 'aircraft', '40.9,-73.2', '--radius-nm', '100']);
  assert.deepEqual(acComma, acSpace);

  const buoysComma = await runCli(['buoys', '40.5,-69.5', '--limit', '2', '--json']);
  assert.equal(buoysComma[0].id, '44008');
  const buoysSpace = await runCli(['--json', 'buoys', '40.5', '-69.5', '--limit', '2']);
  assert.equal(buoysSpace[0].id, '44008');

  const tidesComma = await runCli(['tides', '40.7,-74', '--limit', '2']);
  assert.equal(tidesComma[0].id, '8518750');

  // Verify boolean --json before positional args does not consume 'buoy' or '44008'
  const buoyObj = await runCli(['--json', 'buoy', '44008']);
  assert.equal(buoyObj.id, '44008');

  // Self-contained docs/ & python/ bundle checks
  assert.ok(existsSync('docs/.nojekyll'));
  const dataSeed = readFileSync('data/seed.json', 'utf8');
  assert.equal(readFileSync('docs/seed.json', 'utf8'), dataSeed);
  assert.equal(readFileSync('python/shadojus_air_sea/seed.json', 'utf8'), dataSeed);
});
