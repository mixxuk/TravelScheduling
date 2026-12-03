// Deterministic stand-ins for the Places (New) and Routes responses the server adapters parse. Shared by the e2e preload
// (tests/e2e/support/google-doubles.mjs) and the load test preload (load/google-doubles.mjs). Plain Node loads this file
// with type stripping, so it uses erasable TypeScript only and has no runtime imports.

/** Synthetic encoded geometry for every requested route shape; no captured Google content. */
export const FAKE_ENCODED_POLYLINE = '??_ibE_ibE';

type Hours = readonly [open: string, close: string];
interface FakePlace { id: string; name: string; latitude: number; longitude: number; hours?: Hours }
interface LatLng { latitude: number; longitude: number }
type Mode = 'WALK' | 'TRANSIT' | 'DRIVE';

const place = (id: string, name: string, latitude: number, longitude: number, hours?: Hours): FakePlace =>
  ({ id, name, latitude, longitude, ...(hours ? { hours } : {}) });
// Tokyo landmarks (same data as tests/fixtures/itinerary.ts) with weekly opening hours [open, close].
export const FAKE_PLACES: readonly FakePlace[] = [
  place('sample-haneda-airport', 'Haneda Airport', 35.5494, 139.7798),
  place('sample-ginza-hotel', 'Ginza Hotel', 35.6717, 139.7650),
  place('sample-sensoji', 'Senso-ji Temple', 35.7148, 139.7967, ['06:00', '17:00']),
  place('sample-skytree', 'Tokyo Skytree', 35.7101, 139.8107, ['10:00', '21:00']),
  place('sample-meiji-jingu', 'Meiji Jingu', 35.6764, 139.6993, ['06:40', '16:20']),
  place('sample-shibuya-sky', 'Shibuya Sky', 35.6585, 139.7020, ['10:00', '22:30']),
  place('sample-tsukiji-market', 'Tsukiji Market', 35.6655, 139.7707, ['06:00', '14:00']),
  place('sample-tokyo-tower', 'Tokyo Tower', 35.6586, 139.7454, ['09:00', '22:30']),
  place('sample-ueno-museum', 'Ueno Museum', 35.7188, 139.7765, ['09:30', '17:00']),
  place('sample-teamlab', 'teamLab Planets', 35.6491, 139.7898, ['09:00', '22:00']),
];

const GENERATED = /^load-place-(\d{1,6})$/;
/**
 * `load-place-<n>`: any number of extra places for load scenarios that want distinct coordinates (and so distinct cache
 * keys). The position is a fixed function of n on a 0.6 km grid around Ginza (about 6 km across), open 09:00–21:00.
 */
function generatedPlace(id: string): FakePlace | undefined {
  const match = GENERATED.exec(id);
  if (!match) return undefined;
  const n = Number(match[1]);
  return place(id, `Load Place ${n}`, 35.645 + (n % 10) * 0.0054, 139.735 + (Math.floor(n / 10) % 10) * 0.0066, ['09:00', '21:00']);
}
const findPlace = (id: string) => FAKE_PLACES.find(entry => entry.id === id) ?? generatedPlace(id);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const parse = (body: string | undefined): Record<string, unknown> => {
  try { return body ? JSON.parse(body) as Record<string, unknown> : {}; } catch { return {}; }
};

const attributions = [{ provider: 'Test Provider', providerUri: 'https://example.test/source' }];
const point = (day: number, time: string) => ({ day, hour: Number(time.slice(0, 2)), minute: Number(time.slice(3)) });
const weekly = ([open, close]: Hours) => ({ periods: [0, 1, 2, 3, 4, 5, 6].map(day => ({ open: point(day, open), close: point(day, close) })) });

/** `places.googleapis.com`: text search over the fixed catalog, and details/location for catalog or generated IDs. */
export function placesResponse(url: URL, body: string | undefined): Response {
  if (url.pathname === '/v1/places:searchText') {
    const query = String(parse(body).textQuery ?? '').toLowerCase();
    return json({ places: FAKE_PLACES.filter(item => item.name.toLowerCase().includes(query))
      .map(item => ({ id: item.id, displayName: { text: item.name, languageCode: 'en' }, attributions })) });
  }
  const id = url.pathname.startsWith('/v1/places/') ? decodeURIComponent(url.pathname.slice('/v1/places/'.length)) : '';
  const item = findPlace(id);
  if (!item) return json({ error: { status: 'NOT_FOUND' } }, 404);
  return json({
    id: item.id, displayName: { text: item.name, languageCode: 'en' }, location: { latitude: item.latitude, longitude: item.longitude },
    types: [], attributions, businessStatus: 'OPERATIONAL',
    ...(item.hours ? { regularOpeningHours: weekly(item.hours) } : {}),
  });
}

const kilometres = (a: LatLng, b: LatLng) => {
  const rad = Math.PI / 180;
  const h = Math.sin((b.latitude - a.latitude) * rad / 2) ** 2 +
    Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin((b.longitude - a.longitude) * rad / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
};
// Like tests/fixtures/itinerary.ts, but transit has a 30-minute wait so a taxi beats it and the PREFER policy is observable.
const MODE_SPEED: Record<Mode, readonly [waitMinutes: number, kmPerHour: number]> = { WALK: [0, 4.8], TRANSIT: [30, 22], DRIVE: [4, 24] };
/** Evening transit departures run 3 minutes slower than the representative matrix. */
function estimate(from: LatLng, to: LatLng, mode: Mode, departure: unknown) {
  const km = kilometres(from, to), [base, speed] = MODE_SPEED[mode] ?? MODE_SPEED.DRIVE;
  const tokyoHour = typeof departure === 'string' ? (new Date(departure).getUTCHours() + 9) % 24 : 0;
  const seconds = Math.round((base + km / speed * 60) * 60) + (mode === 'TRANSIT' && departure && tokyoHour >= 17 ? 180 : 0);
  return {
    duration: `${seconds}s`, distanceMeters: Math.round(km * (mode === 'WALK' ? 1250 : 1300)),
    ...(mode === 'TRANSIT' ? { travelAdvisory: { transitFare: { currencyCode: 'JPY', units: String(180 + 30 * Math.ceil(km)), nanos: 0 } } } : {}),
  };
}
type Waypoint = { location: { latLng: LatLng } };
const latLng = (waypoint: Waypoint) => waypoint.location.latLng;

/** `routes.googleapis.com`: a full origin × destination matrix, single-route estimates and the synthetic shape. */
export function routesResponse(url: URL, body: string | undefined): Response {
  const request = parse(body);
  const mode = request.travelMode as Mode;
  if (url.pathname === '/distanceMatrix/v2:computeRouteMatrix') {
    const origins = request.origins as { waypoint: Waypoint }[], destinations = request.destinations as { waypoint: Waypoint }[];
    return json(origins.flatMap((origin, originIndex) => destinations.map((destination, destinationIndex) => ({
      originIndex, destinationIndex, status: {}, condition: 'ROUTE_EXISTS',
      ...estimate(latLng(origin.waypoint), latLng(destination.waypoint), mode, request.departureTime),
    }))));
  }
  if (url.pathname === '/directions/v2:computeRoutes') {
    if (request.polylineEncoding === 'ENCODED_POLYLINE') return json({ routes: [{ polyline: { encodedPolyline: FAKE_ENCODED_POLYLINE } }] });
    return json({ routes: [estimate(latLng(request.origin as Waypoint), latLng(request.destination as Waypoint), mode, request.departureTime)] });
  }
  return json({ error: 'unexpected Routes request' }, 404);
}
