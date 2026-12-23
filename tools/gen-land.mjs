// Regenerates docs/land.json (coastlines for the radar map) from Natural Earth 1:50m (public domain).
// Usage: node tools/gen-land.mjs <ne_50m_land.geojson> <ne_50m_lakes.geojson>
// Files: https://github.com/nvkelso/natural-earth-vector/tree/v5.1.2/geojson
//
// Polygons are cut into 5° cells, so the map only draws cells near its center and never has to
// project a continent that wraps around the point opposite to the map center.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const STEP = 5;          // cell size in degrees
const SCALE = 100;       // coordinates are stored in 1/100 degree
const MIN_LAKE_DEG2 = 0.05;

function clipHalfPlane(ring, axis, limit, keepGreater) {
  const inside = (p) => (keepGreater ? p[axis] >= limit : p[axis] <= limit);
  const out = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    const aIn = inside(a);
    if (aIn) out.push(a);
    if (aIn !== inside(b)) {
      const t = (limit - a[axis]) / (b[axis] - a[axis]);
      const p = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
      p[axis] = limit;
      out.push(p);
    }
  }
  return out;
}

function clipToCell(ring, x, y) {
  let r = clipHalfPlane(ring, 0, x, true);
  if (r.length) r = clipHalfPlane(r, 0, x + STEP, false);
  if (r.length) r = clipHalfPlane(r, 1, y, true);
  if (r.length) r = clipHalfPlane(r, 1, y + STEP, false);
  return r;
}

function area(ring) {
  let s = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(s / 2);
}

/** Round to the storage grid, drop repeated points, store as [x0, y0, dx1, dy1, …]. */
function encode(ring) {
  const pts = [];
  for (const [lng, lat] of ring) {
    const p = [Math.round(lng * SCALE), Math.round(lat * SCALE)];
    const last = pts[pts.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) pts.push(p);
  }
  const first = pts[0];
  const last = pts[pts.length - 1];
  if (pts.length > 1 && first[0] === last[0] && first[1] === last[1]) pts.pop();
  if (pts.length < 3) return null;
  return pts.flatMap((p, i) => (i ? [p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]] : p));
}

function addRings(cells, kind, geojson, minArea) {
  for (const { geometry } of geojson.features) {
    const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
    for (const polygon of polygons) {
      if (area(polygon[0]) < minArea) continue;
      const lngs = polygon[0].map((p) => p[0]);
      const lats = polygon[0].map((p) => p[1]);
      const x0 = Math.floor(Math.min(...lngs) / STEP) * STEP;
      const y0 = Math.floor(Math.min(...lats) / STEP) * STEP;
      for (let x = x0; x < Math.max(...lngs); x += STEP) {
        for (let y = y0; y < Math.max(...lats); y += STEP) {
          // All rings of a polygon (outline + holes) stay together: the map fills them even-odd.
          const rings = polygon.map((ring) => clipToCell(ring, x, y)).filter((r) => r.length > 2).map(encode).filter(Boolean);
          if (!rings.length) continue;
          const cell = (cells[`${x},${y}`] ??= {});
          (cell[kind] ??= []).push(rings);
        }
      }
    }
  }
}

const [landPath, lakesPath] = process.argv.slice(2);
if (!landPath || !lakesPath) {
  console.error('usage: node tools/gen-land.mjs <ne_50m_land.geojson> <ne_50m_lakes.geojson>');
  process.exit(1);
}
const cells = {};
addRings(cells, 'land', JSON.parse(readFileSync(landPath, 'utf8')), 0);
addRings(cells, 'water', JSON.parse(readFileSync(lakesPath, 'utf8')), MIN_LAKE_DEG2);

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'land.json');
const json = JSON.stringify({ source: 'Natural Earth 1:50m v5.1.2 (public domain)', step: STEP, scale: SCALE, cells });
writeFileSync(out, `${json}\n`);
console.log(`wrote ${out}: ${Object.keys(cells).length} cells, ${Math.round(json.length / 1024)} KiB`);
