// Map geometry for the radar scope. No DOM access, so test/docs-map.test.mjs can load it in Node.
(() => {
  'use strict';

  const DEG2RAD = Math.PI / 180;
  const EARTH_RADIUS_NM = 3440.065;

  function haversineNm(lat1, lng1, lat2, lng2) {
    const dLat = (lat2 - lat1) * DEG2RAD;
    const dLng = (lng2 - lng1) * DEG2RAD;
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(lat1 * DEG2RAD) * Math.cos(lat2 * DEG2RAD) * Math.sin(dLng / 2) ** 2;
    return 2 * EARTH_RADIUS_NM * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  /**
   * Azimuthal equidistant projection: distance and bearing from the center are exact in every
   * direction, so a target on the 200 NM ring really is 200 NM away. Works across the date line
   * and near the poles.
   */
  function createProjection({ center, rangeNm, width, height, pad = 26 }) {
    const cx = width / 2;
    const cy = height / 2;
    const radiusPx = Math.max(60, Math.min(width, height) / 2 - pad);
    const pxPerNm = radiusPx / rangeNm;
    const pxPerRad = pxPerNm * EARTH_RADIUS_NM;
    const sin0 = Math.sin(center.lat * DEG2RAD);
    const cos0 = Math.cos(center.lat * DEG2RAD);

    function project(lat, lng) {
      const phi = lat * DEG2RAD;
      const dLng = (lng - center.lng) * DEG2RAD;
      const sinPhi = Math.sin(phi);
      const cosPhi = Math.cos(phi);
      const cosC = Math.max(-1, Math.min(1, sin0 * sinPhi + cos0 * cosPhi * Math.cos(dLng)));
      const c = Math.acos(cosC);
      const k = c < 1e-9 ? 1 : c / Math.sin(c);
      return {
        x: cx + pxPerRad * k * cosPhi * Math.sin(dLng),
        y: cy - pxPerRad * k * (cos0 * sinPhi - sin0 * cosPhi * Math.cos(dLng))
      };
    }

    function unproject(x, y) {
      const dx = (x - cx) / pxPerRad;
      const dy = (cy - y) / pxPerRad;
      const c = Math.min(Math.PI, Math.hypot(dx, dy));
      if (c < 1e-9) return { lat: center.lat, lng: center.lng };
      const sinC = Math.sin(c);
      const cosC = Math.cos(c);
      const lat = Math.asin(Math.max(-1, Math.min(1, cosC * sin0 + (dy * sinC * cos0) / c))) / DEG2RAD;
      const lng = center.lng + Math.atan2(dx * sinC, c * cos0 * cosC - dy * sin0 * sinC) / DEG2RAD;
      return { lat, lng: normalizeLng(lng) };
    }

    /** Screen angle (radians, clockwise from up) of a true track at a position. */
    function screenAngle(lat, lng, trackDeg) {
      const step = lat > 89 ? -0.05 : 0.05;
      const a = project(lat, lng);
      const b = project(lat + step, lng);
      const north = step > 0 ? Math.atan2(b.x - a.x, a.y - b.y) : Math.atan2(a.x - b.x, b.y - a.y);
      return north + trackDeg * DEG2RAD;
    }

    return { cx, cy, radiusPx, pxPerNm, project, unproject, screenAngle };
  }

  function normalizeLng(lng) {
    return ((((lng + 180) % 360) + 360) % 360) - 180;
  }

  /** Keys of all land cells that can touch a circle of radiusNm around the center. */
  function visibleCells(land, center, radiusNm) {
    const half = land.step / 2;
    const cellReachNm = half * Math.SQRT2 * 60;
    return Object.keys(land.cells).filter((key) => {
      const [x, y] = key.split(',').map(Number);
      return haversineNm(center.lat, center.lng, y + half, x + half) <= radiusNm + cellReachNm;
    });
  }

  /** Decode one stored ring into [lng, lat, isCut] points; isCut marks an edge along a cell border. */
  function decodeRing(ring, scale, step) {
    const pts = [];
    let x = 0;
    let y = 0;
    for (let i = 0; i < ring.length; i += 2) {
      x += ring[i];
      y += ring[i + 1];
      pts.push([x, y]);
    }
    const border = step * scale;
    const out = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const isCut = (a[0] === b[0] && a[0] % border === 0) || (a[1] === b[1] && a[1] % border === 0);
      // Long edges follow a parallel or meridian, which is curved on the scope: add points.
      const parts = Math.max(1, Math.ceil(Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])) / scale));
      for (let p = 0; p < parts; p++) {
        out.push([(a[0] + ((b[0] - a[0]) * p) / parts) / scale, (a[1] + ((b[1] - a[1]) * p) / parts) / scale, isCut]);
      }
    }
    return out;
  }

  /** Reserves label boxes; a label that would cover an earlier one is refused. */
  function createLabelLayout(width, height) {
    const boxes = [];
    return {
      block(x, y, w, h) { boxes.push([x, y, w, h]); },
      claim(x, y, w, h) {
        if (x < 2 || y < 2 || x + w > width - 2 || y + h > height - 2) return false;
        for (const b of boxes) {
          if (x < b[0] + b[2] && x + w > b[0] && y < b[1] + b[3] && y + h > b[1]) return false;
        }
        boxes.push([x, y, w, h]);
        return true;
      }
    };
  }

  /**
   * Base URL from ?api=…, or null. Only this origin and loopback are accepted: any other host could
   * show made-up aircraft under the LIVE badge through a prepared link.
   */
  function resolveApiBase(search, origin) {
    const raw = new URLSearchParams(search).get('api');
    if (!raw) return null;
    let u;
    try {
      u = new URL(raw, origin);
    } catch (_) {
      return null;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    const isLoopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
    if (u.origin !== origin && !isLoopback) return null;
    return (u.origin + u.pathname).replace(/\/+$/, '');
  }

  globalThis.OpenAirSeaGeo = Object.freeze({
    haversineNm, createProjection, normalizeLng, visibleCells, decodeRing, createLabelLayout, resolveApiBase
  });
})();
