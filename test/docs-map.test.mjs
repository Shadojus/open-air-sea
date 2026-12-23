import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

await import('../docs/geo.js');
const geo = globalThis.OpenAirSeaGeo;
const near = (actual, expected, tolerance) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not within ${tolerance} of ${expected}`);
const view = (lat, lng, rangeNm = 600) => geo.createProjection({ center: { lat, lng }, rangeNm, width: 800, height: 600 });

test('map distances match the listed distances in every direction, also in the north and across the date line', () => {
  for (const [lat, lng, tLat, tLng] of [
    [40.65, -73.5, 48, -66], [61.2, -149.9, 65, -165], [21.3, -157.85, 28, -150], [52, 179.5, 50, -176], [-40, -179.9, -44, 178],
  ]) {
    const proj = view(lat, lng);
    const p = proj.project(tLat, tLng);
    near(Math.hypot(p.x - proj.cx, p.y - proj.cy) / proj.pxPerNm, geo.haversineNm(lat, lng, tLat, tLng), 0.01);
    const back = proj.unproject(p.x, p.y);
    near(back.lat, tLat, 1e-6);
    near(back.lng, tLng, 1e-6);
  }
});

test('aircraft symbols follow the drawn meridians', () => {
  const proj = view(61.2, -149.9);
  near(proj.screenAngle(61.2, -149.9, 90), Math.PI / 2, 1e-3);
  const a = proj.project(63, -140);
  const b = proj.project(63.05, -140);
  near(proj.screenAngle(63, -140, 0), Math.atan2(b.x - a.x, a.y - b.y), 1e-6);
});

test('land.json puts cities on land, and the open sea and the Great Lakes in water', () => {
  const land = JSON.parse(readFileSync(new URL('../docs/land.json', import.meta.url), 'utf8'));
  const contains = (rings, lng, lat) => rings.reduce((odd, ring) => {
    const pts = geo.decodeRing(ring, land.scale, land.step);
    pts.forEach(([x1, y1], i) => {
      const [x2, y2] = pts[(i + 1) % pts.length];
      if (y1 > lat !== y2 > lat && lng < x1 + ((lat - y1) * (x2 - x1)) / (y2 - y1)) odd = !odd;
    });
    return odd;
  }, false);
  const isLand = (lat, lng) => {
    const cell = land.cells[`${Math.floor(lng / land.step) * land.step},${Math.floor(lat / land.step) * land.step}`] ?? {};
    const inAny = (kind) => (cell[kind] ?? []).some((rings) => contains(rings, lng, lat));
    return inAny('land') && !inAny('water');
  };
  assert.ok(isLand(39.95, -75.6), 'near Philadelphia');
  assert.ok(isLand(48.2, 11.6), 'near Munich');
  assert.ok(isLand(-22, 24), 'Botswana, opposite Hawaii');
  assert.ok(!isLand(40.25, -73.17), 'buoy 44025');
  assert.ok(!isLand(48.06, -87.78), 'buoy 45001, Lake Superior');
  assert.ok(!isLand(0, -30), 'mid Atlantic');
});

test('only land cells near the center are drawn', () => {
  const land = { step: 5, cells: { '-160,20': {}, '20,-25': {}, '175,50': {}, '-180,50': {} } };
  assert.deepEqual(geo.visibleCells(land, { lat: 21.3, lng: -157.85 }, 300), ['-160,20']);
  assert.deepEqual(geo.visibleCells(land, { lat: 52, lng: 179.9 }, 300), ['175,50', '-180,50']);
});

test('?api= accepts only this origin and loopback', () => {
  const origin = 'https://example.org';
  const base = (api) => geo.resolveApiBase(`?api=${encodeURIComponent(api)}`, origin);
  assert.equal(base('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.equal(base('http://localhost:8787/'), 'http://localhost:8787');
  assert.equal(base('/api/'), 'https://example.org/api');
  for (const bad of ['https://evil.example', '//evil.example', 'http://127.0.0.1.evil.example', 'http://localhost@evil.example',
    'http://user:pw@127.0.0.1', 'javascript:alert(1)', 'http://']) {
    assert.equal(base(bad), null, bad);
  }
  assert.equal(geo.resolveApiBase('', origin), null);
});

test('labels never overlap', () => {
  const labels = geo.createLabelLayout(200, 100);
  assert.ok(labels.claim(10, 10, 50, 14));
  assert.ok(!labels.claim(40, 15, 50, 14));
  assert.ok(labels.claim(10, 30, 50, 14));
  assert.ok(!labels.claim(170, 50, 50, 14), 'outside the map');
});
