(() => {
  'use strict';

  const M2_PERIOD_H = 12.4206;
  const ADSB_TIMEOUT_MS = 15000;
  const ADSB_RADIUS_NM = 100;
  const EARTH_RADIUS_NM = 3440.065;
  const DEG2RAD = Math.PI / 180;
  const SEED_BADGE_TEXT = 'SEED SNAPSHOT · USE CLI/REST FOR LIVE ADS-B';

  function getLocalApiBase() {
    try {
      const raw = new URLSearchParams(window.location.search).get('api');
      if (!raw) return null;
      const u = new URL(raw, window.location.origin);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      return u.toString().replace(/\/+$/, '');
    } catch (_) {
      return null;
    }
  }

  const INLINE_FALLBACK_SEED = {
    buoys: [
      { id: '44025', name: 'Long Island 30NM S', lat: 40.251, lng: -73.164, region: 'Atlantic', observation: { waveHeightM: 1.4, dominantPeriodSec: 8.0, waterTempC: 15.2, windSpeedKts: 14.5, pressureHpa: 1016.2 } },
      { id: '44065', name: 'New York Harbor Entrance', lat: 40.369, lng: -73.703, region: 'Atlantic', observation: { waveHeightM: 1.1, dominantPeriodSec: 7.4, waterTempC: 14.8, windSpeedKts: 12.0, pressureHpa: 1016.8 } },
      { id: '44017', name: 'Montauk Point', lat: 40.693, lng: -72.049, region: 'Atlantic', observation: { waveHeightM: 1.8, dominantPeriodSec: 9.1, waterTempC: 14.1, windSpeedKts: 18.2, pressureHpa: 1015.4 } },
      { id: '44009', name: 'Delaware Bay 26NM SE', lat: 38.457, lng: -74.702, region: 'Atlantic', observation: { waveHeightM: 2.2, dominantPeriodSec: 9.8, waterTempC: 16.0, windSpeedKts: 19.6, pressureHpa: 1017.1 } }
    ],
    tideStations: [
      { id: '8518750', name: 'The Battery', lat: 40.7006, lng: -74.0142, state: 'NY', mslM: 0, rangeM: 1.4, m2PhaseDeg: 25 },
      { id: '8531680', name: 'Sandy Hook', lat: 40.4669, lng: -74.0094, state: 'NJ', mslM: 0, rangeM: 1.4, m2PhaseDeg: 15 },
      { id: '8510560', name: 'Montauk', lat: 41.0483, lng: -71.9600, state: 'NY', mslM: 0, rangeM: 0.6, m2PhaseDeg: 40 },
      { id: '9447130', name: 'Seattle', lat: 47.6026, lng: -122.3393, state: 'WA', mslM: 0, rangeM: 3.4, m2PhaseDeg: 270 }
    ],
    aircraft: [
      { hex: 'a0b1c2', flight: 'UAL123', lat: 40.95, lng: -73.20, altBaroFt: 36000, groundSpeedKt: 465, trackDeg: 70, verticalRateFpm: 0, squawk: '4521', category: 'A3' },
      { hex: 'a1c3e5', flight: 'DAL88', lat: 40.30, lng: -72.40, altBaroFt: 38000, groundSpeedKt: 480, trackDeg: 85, verticalRateFpm: 0, squawk: '3301', category: 'A3' },
      { hex: 'a2d4f6', flight: 'JBU502', lat: 41.10, lng: -74.50, altBaroFt: 12400, groundSpeedKt: 290, trackDeg: 215, verticalRateFpm: -1800, squawk: '2415', category: 'A3' },
      { hex: 'a3e5a7', flight: 'AAL19', lat: 40.60, lng: -73.90, altBaroFt: 3200, groundSpeedKt: 180, trackDeg: 310, verticalRateFpm: 1500, squawk: '1200', category: 'A3' },
      { hex: 'a4f6b8', flight: 'N172SP', lat: 41.30, lng: -72.10, altBaroFt: 2500, groundSpeedKt: 105, trackDeg: 20, verticalRateFpm: 0, squawk: '1200', category: 'A1' }
    ]
  };

  const state = {
    center: { lat: 40.65, lng: -73.50 },
    rangeNm: 200,
    layers: { aircraft: true, buoys: true, tides: true, labels: true },
    seed: { buoys: [], tideStations: [], aircraft: [] },
    aircraft: [],
    aircraftMode: 'seed', // 'live' | 'seed' | 'loading'
    selectedTideId: null,
    selectedTarget: null, // { type: 'aircraft'|'buoy'|'tide', id, data }
    activeTab: 'aircraft',
    hitTargets: [],
    cursorPos: null,
    fetchSeq: 0
  };

  const dom = {
    canvas: document.getElementById('radar-canvas'),
    sourceBadge: document.getElementById('source-badge'),
    countsReadout: document.getElementById('counts-readout'),
    utcClock: document.getElementById('utc-clock'),
    inputLat: document.getElementById('input-lat'),
    inputLng: document.getElementById('input-lng'),
    btnSetCenter: document.getElementById('btn-set-center'),
    btnFetchLive: document.getElementById('btn-fetch-live'),
    selectRange: document.getElementById('select-range'),
    toggleAircraft: document.getElementById('toggle-aircraft'),
    toggleBuoys: document.getElementById('toggle-buoys'),
    toggleTides: document.getElementById('toggle-tides'),
    toggleLabels: document.getElementById('toggle-labels'),
    centerReadout: document.getElementById('center-readout'),
    cursorReadout: document.getElementById('cursor-readout'),
    inspectorBar: document.getElementById('inspector-bar'),
    selectTideStation: document.getElementById('select-tide-station'),
    btnNearestTide: document.getElementById('btn-nearest-tide'),
    tideNowReadout: document.getElementById('tide-now-readout'),
    tideSvg: document.getElementById('tide-svg'),
    tideExtrema: document.getElementById('tide-extrema'),
    tabAircraft: document.getElementById('tab-aircraft'),
    tabBuoys: document.getElementById('tab-buoys'),
    tabAcCount: document.getElementById('tab-ac-count'),
    tabBuoyCount: document.getElementById('tab-buoy-count'),
    fetchStatus: document.getElementById('fetch-status'),
    contactsList: document.getElementById('contacts-list')
  };

  function escHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function haversineNm(lat1, lng1, lat2, lng2) {
    const dLat = (lat2 - lat1) * DEG2RAD;
    const dLng = (lng2 - lng1) * DEG2RAD;
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(lat1 * DEG2RAD) * Math.cos(lat2 * DEG2RAD) * Math.sin(dLng / 2) ** 2;
    return 2 * EARTH_RADIUS_NM * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function formatCoord(lat, lng) {
    const ns = lat >= 0 ? 'N' : 'S';
    const ew = lng >= 0 ? 'E' : 'W';
    return `${Math.abs(lat).toFixed(3)}°${ns} ${Math.abs(lng).toFixed(3)}°${ew}`;
  }

  function formatAlt(ac) {
    if (ac.onGround || ac.altBaroFt === 'ground') return 'GND';
    if (typeof ac.altBaroFt !== 'number' || !Number.isFinite(ac.altBaroFt)) return '---';
    if (ac.altBaroFt <= 0) return 'GND';
    if (ac.altBaroFt >= 18000) return `FL${Math.round(ac.altBaroFt / 100)}`;
    return `${Math.round(ac.altBaroFt)}ft`;
  }

  function formatUtcTime(ms, includeDay = false) {
    const d = new Date(ms);
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mm = String(d.getUTCMinutes()).padStart(2, '0');
    if (!includeDay) return `${hh}:${mm}Z`;
    const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    return `${mo}-${dd} ${hh}:${mm}Z`;
  }

  // Harmonic tide formula: height(t) = mslM + (rangeM/2) * cos(2π * t_hours / 12.4206 - m2PhaseDeg * π/180)
  function harmonicTideHeight(station, tHours) {
    const msl = Number(station.mslM) || 0;
    const range = Number(station.rangeM) || 0;
    const phaseRad = (Number(station.m2PhaseDeg) || 0) * DEG2RAD;
    return msl + (range / 2) * Math.cos((2 * Math.PI * tHours) / M2_PERIOD_H - phaseRad);
  }

  function computeTideExtrema(station, startHours, endHours) {
    const msl = Number(station.mslM) || 0;
    const range = Number(station.rangeM) || 0;
    const phaseCycles = (Number(station.m2PhaseDeg) || 0) / 360;
    const kMin = Math.ceil(2 * (startHours / M2_PERIOD_H - phaseCycles));
    const kMax = Math.floor(2 * (endHours / M2_PERIOD_H - phaseCycles));
    const list = [];
    for (let k = kMin; k <= kMax; k++) {
      const tHours = (k / 2 + phaseCycles) * M2_PERIOD_H;
      if (tHours < startHours || tHours > endHours) continue;
      const isHigh = Math.abs(k) % 2 === 0;
      list.push({
        type: isHigh ? 'H' : 'L',
        tHours,
        tMs: tHours * 3600000,
        heightM: msl + (isHigh ? range / 2 : -range / 2)
      });
    }
    return list;
  }

  async function loadSeedData() {
    for (const url of ['./seed.json', '../data/seed.json']) {
      try {
        const res = await fetch(url, { cache: 'no-cache' });
        if (!res.ok) continue;
        const json = await res.json();
        if (json && Array.isArray(json.buoys) && Array.isArray(json.tideStations)) {
          return {
            buoys: json.buoys,
            tideStations: json.tideStations,
            aircraft: Array.isArray(json.aircraft) ? json.aircraft : []
          };
        }
      } catch (_) {
        // try next fallback
      }
    }
    return INLINE_FALLBACK_SEED;
  }

  function normalizeLiveAircraft(acList) {
    const out = [];
    for (const raw of acList) {
      if (!raw || typeof raw.lat !== 'number' || typeof raw.lon !== 'number') continue;
      const isGround = raw.alt_baro === 'ground';
      const altBaroFt = isGround ? 0 : (typeof raw.alt_baro === 'number' ? raw.alt_baro : null);
      const flight = typeof raw.flight === 'string' ? raw.flight.trim() : '';
      out.push({
        hex: String(raw.hex || '').trim() || '------',
        flight: flight || String(raw.hex || 'UNKNOWN').trim().toUpperCase(),
        lat: raw.lat,
        lng: raw.lon,
        altBaroFt,
        onGround: isGround,
        groundSpeedKt: typeof raw.gs === 'number' ? raw.gs : 0,
        trackDeg: typeof raw.track === 'number' ? raw.track : 0,
        verticalRateFpm: typeof raw.baro_rate === 'number' ? raw.baro_rate : 0,
        squawk: raw.squawk ? String(raw.squawk) : '----',
        category: raw.category ? String(raw.category) : '--'
      });
    }
    return out;
  }

  function setSourceBadge(mode, detail) {
    state.aircraftMode = mode;
    dom.sourceBadge.className = 'badge ' + (
      mode === 'live' ? 'badge-live' : mode === 'loading' ? 'badge-loading' : 'badge-seed'
    );
    dom.sourceBadge.textContent = mode === 'live' ? 'LIVE ADSB.LOL (API)' : mode === 'loading' ? 'FETCHING...' : SEED_BADGE_TEXT;
    if (detail) dom.fetchStatus.textContent = detail;
  }

  async function fetchLiveAircraft() {
    const apiBase = getLocalApiBase();
    if (!apiBase) {
      state.aircraft = state.seed.aircraft.slice();
      setSourceBadge('seed', SEED_BADGE_TEXT);
      updateAllViews();
      return;
    }

    const seq = ++state.fetchSeq;
    const lat = state.center.lat.toFixed(4);
    const lng = state.center.lng.toFixed(4);
    const url = `${apiBase}/v1/aircraft/near?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}&radiusNm=${ADSB_RADIUS_NM}&live=true`;
    setSourceBadge('loading', `QUERYING LOCAL API (${ADSB_RADIUS_NM}NM)...`);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ADSB_TIMEOUT_MS);

    try {
      const res = await fetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
      clearTimeout(timer);
      if (seq !== state.fetchSeq) return;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data && Array.isArray(data.aircraft)) {
        state.aircraft = data.aircraft;
        if (data.isLive) {
          setSourceBadge('live', `LIVE · ${state.aircraft.length} AC (${formatUtcTime(Date.now())})`);
        } else {
          setSourceBadge('seed', `${SEED_BADGE_TEXT}${data.liveError ? ` (${data.liveError})` : ''}`);
        }
      } else if (data && Array.isArray(data.ac)) {
        state.aircraft = normalizeLiveAircraft(data.ac);
        setSourceBadge('live', `LIVE · ${state.aircraft.length} AC (${formatUtcTime(Date.now())})`);
      } else {
        throw new Error('Invalid payload');
      }
    } catch (err) {
      clearTimeout(timer);
      if (seq !== state.fetchSeq) return;
      state.aircraft = state.seed.aircraft.slice();
      const reason = err && err.name === 'AbortError' ? 'TIMEOUT' : 'API UNREACHABLE';
      setSourceBadge('seed', `${SEED_BADGE_TEXT} (${reason})`);
    }

    updateAllViews();
  }

  // Equirectangular projection centered at state.center with cos(lat) horizontal scale
  // so that nautical-mile range rings are geometrically circular.
  function getProjection(width, height) {
    const pad = 26;
    const radiusPx = Math.max(60, Math.min(width, height) / 2 - pad);
    const cx = width / 2;
    const cy = height / 2;
    const pxPerNm = radiusPx / state.rangeNm;
    const cosLat = Math.max(0.15, Math.cos(state.center.lat * DEG2RAD));

    function project(lat, lng) {
      const dLatNm = (lat - state.center.lat) * 60;
      const dLngNm = (lng - state.center.lng) * 60 * cosLat;
      return {
        x: cx + dLngNm * pxPerNm,
        y: cy - dLatNm * pxPerNm
      };
    }

    function unproject(x, y) {
      const dLngNm = (x - cx) / pxPerNm;
      const dLatNm = (cy - y) / pxPerNm;
      const lat = Math.max(-85, Math.min(85, state.center.lat + dLatNm / 60));
      let lng = state.center.lng + dLngNm / (60 * cosLat);
      if (lng > 180) lng -= 360;
      if (lng < -180) lng += 360;
      return { lat, lng };
    }

    return { cx, cy, radiusPx, pxPerNm, project, unproject };
  }

  function renderRadar() {
    const canvas = dom.canvas;
    const rect = canvas.parentElement.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(300, Math.floor(rect.width));
    const h = Math.max(300, Math.floor(rect.height));

    if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
    }

    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const proj = getProjection(w, h);
    const { cx, cy, radiusPx, project } = proj;

    // Subtle equirectangular lat/lng graticule
    ctx.save();
    ctx.strokeStyle = 'rgba(34, 211, 238, 0.06)';
    ctx.lineWidth = 1;
    const degStep = state.rangeNm <= 120 ? 1 : state.rangeNm <= 250 ? 2 : 5;
    const minLat = Math.floor(state.center.lat - state.rangeNm / 40);
    const maxLat = Math.ceil(state.center.lat + state.rangeNm / 40);
    const minLng = Math.floor(state.center.lng - state.rangeNm / 30);
    const maxLng = Math.ceil(state.center.lng + state.rangeNm / 30);

    for (let lat = Math.floor(minLat / degStep) * degStep; lat <= maxLat; lat += degStep) {
      const p = project(lat, state.center.lng);
      if (p.y < 0 || p.y > h) continue;
      ctx.beginPath();
      ctx.moveTo(0, p.y);
      ctx.lineTo(w, p.y);
      ctx.stroke();
    }
    for (let lng = Math.floor(minLng / degStep) * degStep; lng <= maxLng; lng += degStep) {
      const p = project(state.center.lat, lng);
      if (p.x < 0 || p.x > w) continue;
      ctx.beginPath();
      ctx.moveTo(p.x, 0);
      ctx.lineTo(p.x, h);
      ctx.stroke();
    }
    ctx.restore();

    // Azimuth spokes every 30 deg
    ctx.save();
    ctx.strokeStyle = 'rgba(0, 230, 118, 0.11)';
    ctx.lineWidth = 1;
    for (let deg = 0; deg < 360; deg += 30) {
      const rad = (deg - 90) * DEG2RAD;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(rad) * radiusPx, cy + Math.sin(rad) * radiusPx);
      ctx.stroke();
    }

    // Concentric range rings (4 rings)
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.fillStyle = 'rgba(0, 230, 118, 0.55)';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    for (let i = 1; i <= 4; i++) {
      const r = (radiusPx * i) / 4;
      const nm = Math.round((state.rangeNm * i) / 4);
      ctx.strokeStyle = i === 4 ? 'rgba(0, 230, 118, 0.36)' : 'rgba(0, 230, 118, 0.16)';
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillText(`${nm}NM`, cx + 4, cy - r - 2);
    }

    // Cardinal markers
    ctx.fillStyle = 'rgba(34, 211, 238, 0.72)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', cx, cy - radiusPx - 12);
    ctx.fillText('S', cx, cy + radiusPx + 12);
    ctx.fillText('E', cx + radiusPx + 12, cy);
    ctx.fillText('W', cx - radiusPx - 12, cy);

    // Center crosshair
    ctx.strokeStyle = 'rgba(34, 211, 238, 0.65)';
    ctx.beginPath();
    ctx.moveTo(cx - 7, cy);
    ctx.lineTo(cx + 7, cy);
    ctx.moveTo(cx, cy - 7);
    ctx.lineTo(cx, cy + 7);
    ctx.stroke();
    ctx.restore();

    const hits = [];

    // Draw Tide Stations (diamonds)
    if (state.layers.tides) {
      for (const st of state.seed.tideStations) {
        const p = project(st.lat, st.lng);
        if (p.x < -20 || p.x > w + 20 || p.y < -20 || p.y > h + 20) continue;
        const isSel = state.selectedTideId === st.id ||
          (state.selectedTarget && state.selectedTarget.type === 'tide' && state.selectedTarget.id === st.id);

        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(Math.PI / 4);
        const s = isSel ? 5.5 : 4;
        ctx.fillStyle = isSel ? 'rgba(245, 158, 11, 0.55)' : 'rgba(245, 158, 11, 0.25)';
        ctx.strokeStyle = isSel ? '#FCD34D' : '#F59E0B';
        ctx.lineWidth = isSel ? 1.8 : 1.2;
        ctx.fillRect(-s, -s, s * 2, s * 2);
        ctx.strokeRect(-s, -s, s * 2, s * 2);
        ctx.restore();

        if (state.layers.labels && isSel) {
          ctx.save();
          ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
          ctx.fillStyle = '#FCD34D';
          ctx.fillText(`${st.name} (${st.rangeM}m)`, p.x + 9, p.y + 3);
          ctx.restore();
        }
        hits.push({ type: 'tide', id: st.id, x: p.x, y: p.y, r: 10, data: st });
      }
    }

    // Draw NDBC Buoys (circles scaled by waveHeightM)
    if (state.layers.buoys) {
      for (const b of state.seed.buoys) {
        const p = project(b.lat, b.lng);
        if (p.x < -30 || p.x > w + 30 || p.y < -30 || p.y > h + 30) continue;
        const waveM = b.observation && typeof b.observation.waveHeightM === 'number'
          ? b.observation.waveHeightM : 0.5;
        const r = 4 + Math.min(20, Math.max(0, waveM) * 4.5);
        const isSel = state.selectedTarget && state.selectedTarget.type === 'buoy' && state.selectedTarget.id === b.id;

        ctx.save();
        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.fillStyle = isSel ? 'rgba(34, 211, 238, 0.34)' : 'rgba(34, 211, 238, 0.14)';
        ctx.strokeStyle = isSel ? '#67E8F9' : '#22D3EE';
        ctx.lineWidth = isSel ? 2 : 1.25;
        ctx.fill();
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(p.x, p.y, 1.8, 0, Math.PI * 2);
        ctx.fillStyle = '#22D3EE';
        ctx.fill();

        if (state.layers.labels) {
          ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
          ctx.fillStyle = isSel ? '#A5F3FC' : 'rgba(34, 211, 238, 0.85)';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(`${waveM.toFixed(1)}m`, p.x + r + 4, p.y);
        }
        ctx.restore();

        hits.push({ type: 'buoy', id: b.id, x: p.x, y: p.y, r: Math.max(10, r + 3), data: b });
      }
    }

    // Draw ADS-B Aircraft (triangles rotated by trackDeg + heading vector scaled by groundSpeedKt)
    if (state.layers.aircraft) {
      for (const ac of state.aircraft) {
        const p = project(ac.lat, ac.lng);
        if (p.x < -30 || p.x > w + 30 || p.y < -30 || p.y > h + 30) continue;
        const trackDeg = typeof ac.trackDeg === 'number' ? ac.trackDeg : 0;
        const gs = typeof ac.groundSpeedKt === 'number' ? ac.groundSpeedKt : 0;
        const isSel = state.selectedTarget && state.selectedTarget.type === 'aircraft' && state.selectedTarget.id === ac.hex;

        const vecLen = gs > 0 ? Math.min(54, Math.max(8, gs * 0.095)) : 0;
        const triSize = isSel ? 7.5 : 6;

        ctx.save();
        ctx.translate(p.x, p.y);

        // Selection ring
        if (isSel) {
          ctx.beginPath();
          ctx.arc(0, 0, 12, 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(0, 230, 118, 0.75)';
          ctx.lineWidth = 1.2;
          ctx.stroke();
        }

        // Rotate by trackDeg (0 deg = North / -Y)
        ctx.rotate(trackDeg * DEG2RAD);

        // Heading vector line
        if (vecLen > 0) {
          ctx.beginPath();
          ctx.moveTo(0, -triSize);
          ctx.lineTo(0, -(triSize + vecLen));
          ctx.strokeStyle = isSel ? '#69F0AE' : 'rgba(0, 230, 118, 0.72)';
          ctx.lineWidth = isSel ? 1.8 : 1.2;
          ctx.stroke();
        }

        // Rotated aircraft triangle
        ctx.beginPath();
        ctx.moveTo(0, -triSize);
        ctx.lineTo(triSize * 0.68, triSize * 0.75);
        ctx.lineTo(0, triSize * 0.35);
        ctx.lineTo(-triSize * 0.68, triSize * 0.75);
        ctx.closePath();
        ctx.fillStyle = isSel ? '#69F0AE' : '#00E676';
        ctx.fill();
        ctx.restore();

        if (state.layers.labels) {
          ctx.save();
          ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
          ctx.fillStyle = isSel ? '#B9F6CA' : 'rgba(0, 230, 118, 0.92)';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          const label = `${ac.flight || ac.hex} ${formatAlt(ac)}`;
          ctx.fillText(label, p.x + 9, p.y - 5);
          ctx.restore();
        }

        hits.push({ type: 'aircraft', id: ac.hex, x: p.x, y: p.y, r: 12, data: ac });
      }
    }

    // Hover crosshair
    if (state.cursorPos) {
      ctx.save();
      ctx.strokeStyle = 'rgba(220, 230, 242, 0.14)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(state.cursorPos.x, 0);
      ctx.lineTo(state.cursorPos.x, h);
      ctx.moveTo(0, state.cursorPos.y);
      ctx.lineTo(w, state.cursorPos.y);
      ctx.stroke();
      ctx.restore();
    }

    state.hitTargets = hits;
  }

  function renderTidePanel() {
    const station = state.seed.tideStations.find((s) => s.id === state.selectedTideId) || state.seed.tideStations[0];
    if (!station) return;
    state.selectedTideId = station.id;

    const nowMs = Date.now();
    const startHours = nowMs / 3600000;
    const durationH = 48;
    const endHours = startHours + durationH;

    const nowH = harmonicTideHeight(station, startHours);
    const soonH = harmonicTideHeight(station, startHours + 0.1);
    const trend = soonH >= nowH ? '▲ RISING' : '▼ FALLING';
    dom.tideNowReadout.textContent = `${nowH >= 0 ? '+' : ''}${nowH.toFixed(2)}m ${trend}`;

    const extrema = computeTideExtrema(station, startHours, endHours);
    const msl = Number(station.mslM) || 0;
    const halfR = (Number(station.rangeM) || 1) / 2;
    const yMin = msl - halfR * 1.38;
    const yMax = msl + halfR * 1.38;

    const W = 460;
    const H = 190;
    const padL = 42;
    const padR = 14;
    const padT = 20;
    const padB = 26;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const xOf = (tH) => padL + ((tH - startHours) / durationH) * plotW;
    const yOf = (val) => padT + ((yMax - val) / (yMax - yMin)) * plotH;

    // Sample curve every 15 minutes (192 segments)
    const steps = 192;
    let pathD = '';
    let areaD = '';
    const yZero = yOf(msl);
    for (let i = 0; i <= steps; i++) {
      const tH = startHours + (durationH * i) / steps;
      const val = harmonicTideHeight(station, tH);
      const x = xOf(tH).toFixed(1);
      const y = yOf(val).toFixed(1);
      pathD += (i === 0 ? `M ${x} ${y}` : ` L ${x} ${y}`);
      areaD += (i === 0 ? `M ${x} ${yZero.toFixed(1)} L ${x} ${y}` : ` L ${x} ${y}`);
    }
    areaD += ` L ${xOf(endHours).toFixed(1)} ${yZero.toFixed(1)} Z`;

    let gridSvg = '';
    // Vertical 6h / 12h lines
    for (let hOff = 0; hOff <= 48; hOff += 6) {
      const x = xOf(startHours + hOff);
      const major = hOff % 12 === 0;
      gridSvg += `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${H - padB}" stroke="${major ? 'rgba(34,211,238,0.18)' : 'rgba(34,211,238,0.07)'}" stroke-width="1"/>`;
      if (major) {
        const lbl = hOff === 0 ? 'NOW' : `+${hOff}H`;
        gridSvg += `<text x="${x.toFixed(1)}" y="${H - 8}" fill="#7C90A8" font-size="9" text-anchor="middle">${lbl}</text>`;
      }
    }

    // Horizontal MSL & range lines
    const yHigh = yOf(msl + halfR);
    const yLow = yOf(msl - halfR);
    gridSvg += `<line x1="${padL}" y1="${yZero.toFixed(1)}" x2="${W - padR}" y2="${yZero.toFixed(1)}" stroke="rgba(124,144,168,0.35)" stroke-dasharray="3 3" stroke-width="1"/>`;
    gridSvg += `<text x="${padL - 5}" y="${(yHigh + 3).toFixed(1)}" fill="#22D3EE" font-size="9" text-anchor="end">${(msl + halfR).toFixed(1)}m</text>`;
    gridSvg += `<text x="${padL - 5}" y="${(yZero + 3).toFixed(1)}" fill="#7C90A8" font-size="9" text-anchor="end">${msl.toFixed(1)}m</text>`;
    gridSvg += `<text x="${padL - 5}" y="${(yLow + 3).toFixed(1)}" fill="#F59E0B" font-size="9" text-anchor="end">${(msl - halfR).toFixed(1)}m</text>`;

    // H/L markers
    let markersSvg = '';
    for (const ex of extrema) {
      const x = xOf(ex.tHours);
      const y = yOf(ex.heightM);
      const isH = ex.type === 'H';
      const color = isH ? '#22D3EE' : '#F59E0B';
      const dyLabel = isH ? -8 : 13;
      markersSvg += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.5" fill="#07090E" stroke="${color}" stroke-width="1.6"/>`;
      markersSvg += `<text x="${x.toFixed(1)}" y="${(y + dyLabel).toFixed(1)}" fill="${color}" font-size="9" font-weight="700" text-anchor="middle">${ex.type}</text>`;
    }

    // NOW dot
    const nowY = yOf(nowH);
    const nowSvg = `<line x1="${padL}" y1="${padT}" x2="${padL}" y2="${H - padB}" stroke="#00E676" stroke-width="1.2"/>` +
      `<circle cx="${padL}" cy="${nowY.toFixed(1)}" r="3.8" fill="#00E676"/>`;

    dom.tideSvg.innerHTML =
      `<defs><linearGradient id="tideFill" x1="0" y1="0" x2="0" y2="1">` +
      `<stop offset="0%" stop-color="#22D3EE" stop-opacity="0.28"/>` +
      `<stop offset="100%" stop-color="#22D3EE" stop-opacity="0.02"/>` +
      `</linearGradient></defs>` +
      `<rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="#07090E" stroke="#1B2538" stroke-width="1"/>` +
      gridSvg +
      `<path d="${areaD}" fill="url(#tideFill)"/>` +
      `<path d="${pathD}" fill="none" stroke="#22D3EE" stroke-width="1.8"/>` +
      markersSvg +
      nowSvg;

    // Extrema cells (first 8 H/L events)
    dom.tideExtrema.innerHTML = extrema.slice(0, 8).map((ex) => {
      const cls = ex.type === 'H' ? 'ext-high' : 'ext-low';
      const sign = ex.heightM >= 0 ? '+' : '';
      return `<div class="ext-cell">` +
        `<span class="ext-type ${cls}">${ex.type}</span><strong>${sign}${ex.heightM.toFixed(2)}m</strong>` +
        `<span class="ext-time">${formatUtcTime(ex.tMs, true)}</span>` +
        `</div>`;
    }).join('');
  }

  function populateTideDropdown() {
    const sorted = state.seed.tideStations
      .map((s) => ({ ...s, distNm: haversineNm(state.center.lat, state.center.lng, s.lat, s.lng) }))
      .sort((a, b) => a.distNm - b.distNm);

    if (!state.selectedTideId && sorted.length > 0) {
      state.selectedTideId = sorted[0].id;
    }

    dom.selectTideStation.innerHTML = sorted.map((s) =>
      `<option value="${escHtml(s.id)}"${s.id === state.selectedTideId ? ' selected' : ''}>` +
      `${escHtml(s.name)}${s.state ? ', ' + escHtml(s.state) : ''} (${Math.round(s.distNm)} NM)</option>`
    ).join('');
  }

  function renderInspector() {
    const sel = state.selectedTarget;
    if (!sel) {
      dom.inspectorBar.innerHTML = '<span class="muted">NO TARGET SELECTED — CLICK ANY AIRCRAFT, BUOY, OR TIDE STATION ON SCOPE OR LIST</span>';
      return;
    }

    if (sel.type === 'aircraft') {
      const ac = sel.data;
      const dist = haversineNm(state.center.lat, state.center.lng, ac.lat, ac.lng).toFixed(1);
      const vr = typeof ac.verticalRateFpm === 'number'
        ? `${ac.verticalRateFpm >= 0 ? '+' : ''}${ac.verticalRateFpm} fpm` : '--';
      dom.inspectorBar.innerHTML =
        `<span class="insp-tag insp-ac">AIRCRAFT</span>` +
        `<span class="insp-kv">CALLSIGN <strong>${escHtml(ac.flight || ac.hex)}</strong></span>` +
        `<span class="insp-kv">HEX <strong>${escHtml(ac.hex)}</strong></span>` +
        `<span class="insp-kv">ALT <strong>${escHtml(formatAlt(ac))}</strong></span>` +
        `<span class="insp-kv">GS <strong>${Math.round(ac.groundSpeedKt || 0)} kt</strong></span>` +
        `<span class="insp-kv">TRK <strong>${String(Math.round(ac.trackDeg || 0)).padStart(3, '0')}°</strong></span>` +
        `<span class="insp-kv">VS <strong>${escHtml(vr)}</strong></span>` +
        `<span class="insp-kv">SQK <strong>${escHtml(ac.squawk || '----')}</strong></span>` +
        `<span class="insp-kv">CAT <strong>${escHtml(ac.category || '--')}</strong></span>` +
        `<span class="insp-kv">DIST <strong>${dist} NM</strong></span>`;
      return;
    }

    if (sel.type === 'buoy') {
      const b = sel.data;
      const o = b.observation || {};
      const dist = haversineNm(state.center.lat, state.center.lng, b.lat, b.lng).toFixed(1);
      dom.inspectorBar.innerHTML =
        `<span class="insp-tag insp-buoy">NDBC BUOY</span>` +
        `<span class="insp-kv">ID <strong>${escHtml(b.id)}</strong> (${escHtml(b.name)})</span>` +
        `<span class="insp-kv">WAVE <strong>${o.waveHeightM != null ? o.waveHeightM + ' m' : '--'}</strong></span>` +
        `<span class="insp-kv">PER <strong>${o.dominantPeriodSec != null ? o.dominantPeriodSec + ' s' : '--'}</strong></span>` +
        `<span class="insp-kv">WTMP <strong>${o.waterTempC != null ? o.waterTempC + ' °C' : '--'}</strong></span>` +
        `<span class="insp-kv">WIND <strong>${o.windSpeedKts != null ? o.windSpeedKts + ' kt' : '--'}</strong></span>` +
        `<span class="insp-kv">PRES <strong>${o.pressureHpa != null ? o.pressureHpa + ' hPa' : '--'}</strong></span>` +
        `<span class="insp-kv">DIST <strong>${dist} NM</strong></span>`;
      return;
    }

    if (sel.type === 'tide') {
      const t = sel.data;
      const dist = haversineNm(state.center.lat, state.center.lng, t.lat, t.lng).toFixed(1);
      dom.inspectorBar.innerHTML =
        `<span class="insp-tag insp-tide">CO-OPS TIDE</span>` +
        `<span class="insp-kv">STATION <strong>${escHtml(t.name)}${t.state ? ', ' + escHtml(t.state) : ''}</strong> (${escHtml(t.id)})</span>` +
        `<span class="insp-kv">RANGE <strong>${t.rangeM} m</strong></span>` +
        `<span class="insp-kv">MSL <strong>${t.mslM} m</strong></span>` +
        `<span class="insp-kv">M2 PHASE <strong>${t.m2PhaseDeg}°</strong></span>` +
        `<span class="insp-kv">DIST <strong>${dist} NM</strong></span>`;
    }
  }

  function renderContactsList() {
    const acSorted = state.aircraft
      .map((ac) => ({ ...ac, distNm: haversineNm(state.center.lat, state.center.lng, ac.lat, ac.lng) }))
      .sort((a, b) => a.distNm - b.distNm);

    const buoySorted = state.seed.buoys
      .map((b) => ({ ...b, distNm: haversineNm(state.center.lat, state.center.lng, b.lat, b.lng) }))
      .sort((a, b) => a.distNm - b.distNm);

    dom.tabAcCount.textContent = String(acSorted.length);
    dom.tabBuoyCount.textContent = String(buoySorted.length);
    dom.countsReadout.textContent = `AC: ${acSorted.length} · BUOY: ${buoySorted.length} · TIDE: ${state.seed.tideStations.length}`;

    if (state.activeTab === 'aircraft') {
      if (acSorted.length === 0) {
        dom.contactsList.innerHTML = '<div style="padding:12px" class="muted">NO AIRCRAFT IN SECTOR</div>';
        return;
      }
      const rows = acSorted.slice(0, 80).map((ac) => {
        const isSel = state.selectedTarget && state.selectedTarget.type === 'aircraft' && state.selectedTarget.id === ac.hex;
        return `<tr data-type="aircraft" data-id="${escHtml(ac.hex)}" class="${isSel ? 'selected' : ''}">` +
          `<td class="col-ac">${escHtml(ac.flight || ac.hex)}</td>` +
          `<td class="col-num">${escHtml(formatAlt(ac))}</td>` +
          `<td class="col-num">${Math.round(ac.groundSpeedKt || 0)}kt</td>` +
          `<td class="col-num">${String(Math.round(ac.trackDeg || 0)).padStart(3, '0')}°</td>` +
          `<td class="col-num">${ac.distNm.toFixed(0)}NM</td>` +
          `</tr>`;
      }).join('');
      dom.contactsList.innerHTML =
        `<table class="contact-table"><thead><tr><th>FLIGHT</th><th class="col-num">ALT</th><th class="col-num">GS</th><th class="col-num">TRK</th><th class="col-num">DIST</th></tr></thead><tbody>${rows}</tbody></table>`;
    } else {
      const rows = buoySorted.slice(0, 80).map((b) => {
        const isSel = state.selectedTarget && state.selectedTarget.type === 'buoy' && state.selectedTarget.id === b.id;
        const o = b.observation || {};
        return `<tr data-type="buoy" data-id="${escHtml(b.id)}" class="${isSel ? 'selected' : ''}">` +
          `<td class="col-buoy">${escHtml(b.id)}</td>` +
          `<td>${escHtml(b.name)}</td>` +
          `<td class="col-num">${o.waveHeightM != null ? o.waveHeightM.toFixed(1) + 'm' : '--'}</td>` +
          `<td class="col-num">${o.windSpeedKts != null ? o.windSpeedKts.toFixed(0) + 'kt' : '--'}</td>` +
          `<td class="col-num">${b.distNm.toFixed(0)}NM</td>` +
          `</tr>`;
      }).join('');
      dom.contactsList.innerHTML =
        `<table class="contact-table"><thead><tr><th>ID</th><th>NAME</th><th class="col-num">WAVE</th><th class="col-num">WIND</th><th class="col-num">DIST</th></tr></thead><tbody>${rows}</tbody></table>`;
    }
  }

  function updateAllViews() {
    dom.centerReadout.textContent = `${formatCoord(state.center.lat, state.center.lng)} · ${state.rangeNm} NM`;
    dom.inputLat.value = state.center.lat.toFixed(2);
    dom.inputLng.value = state.center.lng.toFixed(2);
    populateTideDropdown();
    renderTidePanel();
    renderContactsList();
    renderInspector();
    renderRadar();
  }

  function setCenter(lat, lng, autoSelectNearestTide = true) {
    state.center.lat = Math.max(-85, Math.min(85, Number(lat) || 0));
    state.center.lng = Math.max(-180, Math.min(180, Number(lng) || 0));
    if (autoSelectNearestTide && state.seed.tideStations.length > 0) {
      let best = state.seed.tideStations[0];
      let bestD = Infinity;
      for (const s of state.seed.tideStations) {
        const d = haversineNm(state.center.lat, state.center.lng, s.lat, s.lng);
        if (d < bestD) { bestD = d; best = s; }
      }
      state.selectedTideId = best.id;
    }
    updateAllViews();
    if (getLocalApiBase()) {
      fetchLiveAircraft();
    }
  }

  function bindEvents() {
    dom.btnSetCenter.addEventListener('click', () => {
      const lat = parseFloat(dom.inputLat.value);
      const lng = parseFloat(dom.inputLng.value);
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        setCenter(lat, lng, true);
      }
    });

    dom.btnFetchLive.addEventListener('click', () => {
      fetchLiveAircraft();
    });

    dom.selectRange.addEventListener('change', () => {
      state.rangeNm = Number(dom.selectRange.value) || 200;
      updateAllViews();
    });

    document.querySelectorAll('[data-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [lat, lng] = btn.getAttribute('data-preset').split(',').map(Number);
        setCenter(lat, lng, true);
      });
    });

    dom.toggleAircraft.addEventListener('change', () => { state.layers.aircraft = dom.toggleAircraft.checked; renderRadar(); });
    dom.toggleBuoys.addEventListener('change', () => { state.layers.buoys = dom.toggleBuoys.checked; renderRadar(); });
    dom.toggleTides.addEventListener('change', () => { state.layers.tides = dom.toggleTides.checked; renderRadar(); });
    dom.toggleLabels.addEventListener('change', () => { state.layers.labels = dom.toggleLabels.checked; renderRadar(); });

    dom.selectTideStation.addEventListener('change', () => {
      state.selectedTideId = dom.selectTideStation.value;
      const st = state.seed.tideStations.find((s) => s.id === state.selectedTideId);
      if (st) state.selectedTarget = { type: 'tide', id: st.id, data: st };
      renderTidePanel();
      renderInspector();
      renderRadar();
    });

    dom.btnNearestTide.addEventListener('click', () => {
      state.selectedTideId = null;
      populateTideDropdown();
      renderTidePanel();
      renderRadar();
    });

    dom.tabAircraft.addEventListener('click', () => {
      state.activeTab = 'aircraft';
      dom.tabAircraft.classList.add('active');
      dom.tabBuoys.classList.remove('active');
      dom.tabAircraft.setAttribute('aria-selected', 'true');
      dom.tabBuoys.setAttribute('aria-selected', 'false');
      renderContactsList();
    });

    dom.tabBuoys.addEventListener('click', () => {
      state.activeTab = 'buoys';
      dom.tabBuoys.classList.add('active');
      dom.tabAircraft.classList.remove('active');
      dom.tabBuoys.setAttribute('aria-selected', 'true');
      dom.tabAircraft.setAttribute('aria-selected', 'false');
      renderContactsList();
    });

    dom.contactsList.addEventListener('click', (e) => {
      const tr = e.target.closest('tr[data-type]');
      if (!tr) return;
      const type = tr.getAttribute('data-type');
      const id = tr.getAttribute('data-id');
      if (type === 'aircraft') {
        const ac = state.aircraft.find((a) => a.hex === id);
        if (ac) state.selectedTarget = { type: 'aircraft', id: ac.hex, data: ac };
      } else if (type === 'buoy') {
        const b = state.seed.buoys.find((x) => x.id === id);
        if (b) state.selectedTarget = { type: 'buoy', id: b.id, data: b };
      }
      renderContactsList();
      renderInspector();
      renderRadar();
    });

    // Radar hover readout
    dom.canvas.addEventListener('mousemove', (e) => {
      const rect = dom.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      state.cursorPos = { x, y };
      const proj = getProjection(rect.width, rect.height);
      const ll = proj.unproject(x, y);
      const dist = haversineNm(state.center.lat, state.center.lng, ll.lat, ll.lng);
      dom.cursorReadout.textContent = `CURSOR ${formatCoord(ll.lat, ll.lng)} · ${dist.toFixed(1)} NM`;
      renderRadar();
    });

    dom.canvas.addEventListener('mouseleave', () => {
      state.cursorPos = null;
      dom.cursorReadout.textContent = 'CLICK MAP TO RE-CENTER · CLICK TARGET TO INSPECT';
      renderRadar();
    });

    // Click target to inspect, or click empty radar to set center point
    dom.canvas.addEventListener('click', (e) => {
      const rect = dom.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      // Hit test (prefer topmost: aircraft -> buoy -> tide)
      let hit = null;
      for (let i = state.hitTargets.length - 1; i >= 0; i--) {
        const t = state.hitTargets[i];
        const d = Math.hypot(x - t.x, y - t.y);
        if (d <= t.r) { hit = t; break; }
      }

      if (hit) {
        state.selectedTarget = { type: hit.type, id: hit.id, data: hit.data };
        if (hit.type === 'tide') {
          state.selectedTideId = hit.id;
          dom.selectTideStation.value = hit.id;
          renderTidePanel();
        }
        renderContactsList();
        renderInspector();
        renderRadar();
        return;
      }

      const proj = getProjection(rect.width, rect.height);
      const ll = proj.unproject(x, y);
      setCenter(ll.lat, ll.lng, true);
    });

    window.addEventListener('resize', () => renderRadar());
  }

  function startClock() {
    const tick = () => {
      const d = new Date();
      dom.utcClock.textContent = d.toISOString().slice(11, 19) + ' UTC';
    };
    tick();
    setInterval(tick, 1000);
    setInterval(() => renderTidePanel(), 60000);
  }

  async function init() {
    startClock();
    bindEvents();
    state.seed = await loadSeedData();
    state.aircraft = state.seed.aircraft.slice();
    setSourceBadge('seed', SEED_BADGE_TEXT);
    updateAllViews();
    if (getLocalApiBase()) {
      await fetchLiveAircraft();
    }
  }

  init();
})();
