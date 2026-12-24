// Regenerates data/seed.json from the curated station lists below (deterministic) and copies it
// to docs/ and the Python package, which both ship their own copy.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadWorldBuoys } from '../src/index.mjs';

// [id, name, lat, lng, region] — positions are replaced by the NDBC station catalog where it lists the id.
const B = [
  ['41001', 'East Hatteras', 34.70, -72.73, 'Atlantic'], ['41002', 'South Hatteras', 31.76, -74.84, 'Atlantic'],
  ['41004', 'Edisto', 32.50, -79.10, 'Atlantic'], ['41008', 'Grays Reef', 31.40, -80.87, 'Atlantic'],
  ['41009', 'Canaveral 20NM East', 28.52, -80.17, 'Atlantic'], ['41010', 'Canaveral East', 28.88, -78.47, 'Atlantic'],
  ['41013', 'Frying Pan Shoals', 33.44, -77.74, 'Atlantic'], ['41025', 'Diamond Shoals', 35.01, -75.40, 'Atlantic'],
  ['41043', 'NE Puerto Rico', 21.12, -64.79, 'Caribbean'], ['41044', 'NE St Martin', 21.58, -58.63, 'Atlantic'],
  ['41046', 'East Bahamas', 23.87, -68.41, 'Atlantic'], ['41047', 'NE Bahamas', 27.52, -71.49, 'Atlantic'],
  ['41048', 'West Bermuda', 31.86, -69.59, 'Atlantic'], ['41049', 'South Bermuda', 27.49, -62.94, 'Atlantic'],
  ['41056', 'Vieques Island', 18.26, -65.46, 'Caribbean'], ['41060', 'Atlantic NW', 14.82, -51.03, 'Atlantic'],
  ['42001', 'Mid Gulf', 25.89, -89.66, 'Gulf of Mexico'], ['42002', 'West Gulf', 26.09, -93.76, 'Gulf of Mexico'],
  ['42019', 'Freeport TX', 27.91, -95.35, 'Gulf of Mexico'], ['42020', 'Corpus Christi', 26.97, -96.70, 'Gulf of Mexico'],
  ['42036', 'West Tampa', 28.50, -84.52, 'Gulf of Mexico'], ['42040', 'Luke Offshore', 29.21, -88.21, 'Gulf of Mexico'],
  ['42055', 'Bay of Campeche', 22.14, -93.97, 'Gulf of Mexico'], ['42058', 'Central Caribbean', 14.92, -74.92, 'Caribbean'],
  ['42059', 'Eastern Caribbean', 15.25, -67.50, 'Caribbean'], ['42060', 'Caribbean Valley', 16.43, -63.34, 'Caribbean'],
  ['44005', 'Gulf of Maine', 43.20, -69.13, 'Atlantic'], ['44007', 'Portland', 43.53, -70.14, 'Atlantic'],
  ['44008', 'Nantucket', 40.50, -69.25, 'Atlantic'], ['44009', 'Delaware Bay', 38.46, -74.70, 'Atlantic'],
  ['44013', 'Boston', 42.35, -70.65, 'Atlantic'], ['44014', 'Virginia Beach', 36.61, -74.84, 'Atlantic'],
  ['44017', 'Montauk Point', 40.69, -72.05, 'Atlantic'], ['44025', 'Long Island', 40.25, -73.17, 'Atlantic'],
  ['44027', 'Jonesport', 44.28, -67.31, 'Atlantic'], ['44065', 'New York Harbor Entrance', 40.37, -73.70, 'Atlantic'],
  ['45001', 'Mid Superior', 48.06, -87.78, 'Great Lakes'], ['45002', 'North Michigan', 45.34, -86.41, 'Great Lakes'],
  ['45003', 'North Huron', 45.35, -82.84, 'Great Lakes'], ['45005', 'West Erie', 41.68, -82.40, 'Great Lakes'],
  ['45007', 'South Michigan', 42.67, -87.03, 'Great Lakes'], ['45012', 'East Lake Ontario', 43.62, -77.40, 'Great Lakes'],
  ['46001', 'Western Gulf of Alaska', 56.30, -148.06, 'Pacific'], ['46005', 'West Washington', 46.15, -131.00, 'Pacific'],
  ['46006', 'Southeast Papa', 40.76, -137.38, 'Pacific'], ['46011', 'Santa Maria', 34.88, -120.87, 'Pacific'],
  ['46013', 'Bodega Bay', 38.23, -123.32, 'Pacific'], ['46014', 'Point Arena', 39.23, -123.97, 'Pacific'],
  ['46022', 'Eel River', 40.75, -124.55, 'Pacific'], ['46025', 'Santa Monica Basin', 33.75, -119.05, 'Pacific'],
  ['46026', 'San Francisco', 37.76, -122.84, 'Pacific'], ['46029', 'Columbia River Bar', 46.14, -124.51, 'Pacific'],
  ['46042', 'Monterey', 36.79, -122.40, 'Pacific'], ['46047', 'Tanner Bank', 32.43, -119.53, 'Pacific'],
  ['46050', 'Stonewall Bank', 44.66, -124.50, 'Pacific'], ['46054', 'West Santa Barbara', 34.27, -120.45, 'Pacific'],
  ['46086', 'San Clemente Basin', 32.49, -118.03, 'Pacific'], ['51001', 'NW Hawaii', 23.45, -162.28, 'Hawaii'],
  ['51002', 'SW Hawaii', 17.04, -157.75, 'Hawaii'], ['51101', 'NW Hawaii 2', 24.32, -162.08, 'Hawaii'],
  ['52200', 'Guam Ritidian', 13.35, 144.79, 'Pacific Islands'], ['51004', 'SE Hawaii', 17.60, -152.39, 'Hawaii'],
];
// [id, name, lat, lng, state, mslM, rangeM, m2PhaseDeg]
const T = [
  ['8518750', 'The Battery', 40.7006, -74.0142, 'NY', 0.0, 1.6, 20], ['8443970', 'Boston', 42.3539, -71.0503, 'MA', 0.0, 2.9, 5],
  ['8452660', 'Newport', 41.5043, -71.3261, 'RI', 0.0, 1.1, 350], ['8454000', 'Providence', 41.8071, -71.4012, 'RI', 0.0, 1.4, 5],
  ['8418150', 'Portland', 43.6561, -70.2467, 'ME', 0.0, 2.8, 355], ['8410140', 'Eastport', 44.9047, -66.9829, 'ME', 0.0, 5.7, 310],
  ['8447930', 'Woods Hole', 41.5236, -70.6711, 'MA', 0.0, 0.5, 25], ['8461490', 'New London', 41.3614, -72.0900, 'CT', 0.0, 0.8, 5],
  ['8465705', 'New Haven', 41.2833, -72.9083, 'CT', 0.0, 1.9, 0], ['8516945', 'Kings Point', 40.8103, -73.7650, 'NY', 0.0, 2.2, 30],
  ['8531680', 'Sandy Hook', 40.4669, -74.0094, 'NJ', 0.0, 1.5, 15], ['8534720', 'Atlantic City', 39.3567, -74.4189, 'NJ', 0.0, 1.3, 10],
  ['8557380', 'Lewes', 38.7828, -75.1192, 'DE', 0.0, 1.4, 30], ['8574680', 'Baltimore', 39.2667, -76.5783, 'MD', 0.0, 0.3, 120],
  ['8638610', 'Sewells Point', 36.9467, -76.3300, 'VA', 0.0, 0.8, 40], ['8651370', 'Duck', 36.1833, -75.7467, 'NC', 0.0, 0.9, 20],
  ['8656483', 'Beaufort', 34.7183, -76.6700, 'NC', 0.0, 0.9, 15], ['8658120', 'Wilmington', 34.2275, -77.9536, 'NC', 0.0, 1.2, 45],
  ['8665530', 'Charleston', 32.7817, -79.9250, 'SC', 0.0, 1.6, 20], ['8670870', 'Fort Pulaski', 32.0347, -80.9017, 'GA', 0.0, 2.2, 15],
  ['8720218', 'Mayport', 30.3967, -81.4300, 'FL', 0.0, 1.5, 20], ['8723214', 'Virginia Key', 25.7314, -80.1618, 'FL', 0.0, 0.7, 345],
  ['8724580', 'Key West', 24.5508, -81.8081, 'FL', 0.0, 0.5, 340], ['8726520', 'St. Petersburg', 27.7606, -82.6269, 'FL', 0.0, 0.7, 150],
  ['8729108', 'Panama City', 30.1523, -85.6669, 'FL', 0.0, 0.4, 200], ['8735180', 'Dauphin Island', 30.2500, -88.0750, 'AL', 0.0, 0.4, 210],
  ['8761724', 'Grand Isle', 29.2633, -89.9567, 'LA', 0.0, 0.4, 220], ['8771450', 'Galveston Pier 21', 29.3100, -94.7933, 'TX', 0.0, 0.5, 190],
  ['8775870', 'Corpus Christi', 27.5800, -97.2167, 'TX', 0.0, 0.4, 180], ['9410170', 'San Diego', 32.7142, -117.1736, 'CA', 0.0, 1.7, 355],
  ['9410660', 'Los Angeles', 33.7200, -118.2720, 'CA', 0.0, 1.7, 355], ['9414290', 'San Francisco', 37.8063, -122.4659, 'CA', 0.0, 1.8, 350],
  ['9413450', 'Monterey', 36.6050, -121.8883, 'CA', 0.0, 1.6, 355], ['9418767', 'North Spit', 40.7667, -124.2167, 'CA', 0.0, 2.1, 340],
  ['9435380', 'South Beach', 44.6250, -124.0433, 'OR', 0.0, 2.3, 335], ['9439040', 'Astoria', 46.2073, -123.7683, 'OR', 0.0, 2.4, 345],
  ['9447130', 'Seattle', 47.6026, -122.3393, 'WA', 0.0, 3.4, 270], ['9444900', 'Port Townsend', 48.1129, -122.7595, 'WA', 0.0, 2.1, 280],
  ['9455920', 'Anchorage', 61.2383, -149.8900, 'AK', 0.0, 8.8, 250], ['9457292', 'Kodiak', 57.7317, -152.5117, 'AK', 0.0, 2.3, 320],
  ['1612340', 'Honolulu', 21.3067, -157.8670, 'HI', 0.0, 0.6, 270], ['1617433', 'Kawaihae', 20.0366, -155.8296, 'HI', 0.0, 0.6, 275],
];

// Sample ADS-B states (illustrative snapshot near US Northeast / Atlantic corridors).
const A = [
  ['a0b1c2', 'UAL123', 40.95, -73.20, 36000, 465, 70, 0, '4521', 'A3'], ['a1c3e5', 'DAL88', 40.30, -72.40, 38000, 480, 85, 0, '3301', 'A3'],
  ['a2d4f6', 'JBU502', 41.10, -74.50, 12400, 290, 215, -1800, '2415', 'A3'], ['a3e5a7', 'AAL19', 40.60, -73.90, 3200, 180, 310, 1500, '1200', 'A3'],
  ['a4f6b8', 'N172SP', 41.30, -72.10, 2500, 105, 20, 0, '1200', 'A1'], ['a5a7c9', 'SWA741', 39.80, -75.20, 28000, 440, 255, -900, '5632', 'A3'],
  ['a6b8d0', 'FDX1420', 42.30, -71.00, 24000, 410, 280, 2200, '6714', 'A5'], ['a7c9e1', 'EJA561', 38.90, -74.00, 41000, 470, 45, 0, '2203', 'A2'],
  ['a8dae2', 'N921MD', 43.10, -70.60, 5500, 140, 175, 0, '1200', 'A7'], ['a9ebf3', 'LH401', 40.10, -70.00, 37000, 495, 262, 0, '3412', 'A5'],
  ['aafc04', 'BAW117', 41.60, -68.50, 39000, 502, 258, 0, '4073', 'A5'], ['abad15', 'AFR007', 40.00, -66.20, 35000, 488, 252, 0, '5124', 'A5'],
  ['acbe26', 'CPA832', 61.30, -149.60, 31000, 470, 330, 0, '2033', 'A5'], ['adcf37', 'ASA218', 47.70, -122.30, 8100, 250, 190, -1400, '3521', 'A3'],
  ['aed048', 'N54PH', 33.90, -118.40, 4100, 120, 130, 500, '1200', 'A1'], ['afe159', 'HAL12', 21.40, -157.90, 9800, 270, 45, 2000, '4415', 'A3'],
];

const rnd = (s) => { let x = s >>> 0; return () => ((x = (x * 1664525 + 1013904223) >>> 0) / 4294967296); };
const r = rnd(20260101);
const catalog = new Map(loadWorldBuoys().buoys.map((b) => [b.id, b]));
const buoys = B.map(([id, name, lat0, lng0, region]) => {
  const st = catalog.get(id);
  const lat = st ? +st.lat.toFixed(3) : lat0, lng = st ? +st.lon.toFixed(3) : lng0;
  const polar = Math.abs(lat) > 40, warm = lat < 30;
  const wave = +(0.6 + r() * (polar ? 3.2 : 1.8)).toFixed(1);
  return {
    id, name, lat, lng, region,
    observation: {
      waveHeightM: wave,
      dominantPeriodSec: +(5 + wave * 1.4 + r() * 3).toFixed(1),
      waterTempC: +((warm ? 25 : polar ? 8 : 17) + r() * 3).toFixed(1),
      windSpeedKts: +(5 + r() * 18).toFixed(1),
      pressureHpa: +(1005 + r() * 20).toFixed(1),
    },
  };
});
const tideStations = T.map(([id, name, lat, lng, state, mslM, rangeM, m2PhaseDeg]) => ({ id, name, lat, lng, state, mslM, rangeM, m2PhaseDeg }));
const aircraft = A.map(([hex, flight, lat, lng, altBaroFt, groundSpeedKt, trackDeg, verticalRateFpm, squawk, category]) =>
  ({ hex, flight, lat, lng, altBaroFt, groundSpeedKt, trackDeg, verticalRateFpm, squawk, category }));

const out = {
  version: 1,
  note: 'Seed snapshot: real NDBC/CO-OPS station ids and positions; observations and aircraft are illustrative samples, tide ranges and phases are rough estimates for a single-constituent M2 model (use live mode for real data).',
  buoys, tideStations, aircraft,
};
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
for (const dir of ['data', 'docs', join('python', 'shadojus_air_sea')]) {
  writeFileSync(join(root, dir, 'seed.json'), JSON.stringify(out, null, 1) + '\n');
}
console.log(`buoys=${buoys.length} tides=${tideStations.length} aircraft=${aircraft.length}`);
