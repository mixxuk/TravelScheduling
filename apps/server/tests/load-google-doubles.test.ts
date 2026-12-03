import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakeGoogleFetch } from '../load/google/fake-fetch';
import {
  FaultConfigError, FaultInjector, NO_FAULTS, parseFaultConfig, sampleLatency, seededRandom, waitFor, type FaultConfig,
} from '../load/google/faults';
import { FAKE_ENCODED_POLYLINE, placesResponse, routesResponse } from '../load/google/responses';
import { PlaceProviderError } from '../src/places';
import { GooglePlaceProvider } from '../src/places/google';
import { TravelProviderError } from '../src/travel-time';
import { GoogleTravelTimeProvider } from '../src/travel-time/google';
import { GoogleRouteShapeProvider } from '../src/travel-time/google-shapes';
import { leg, request } from './helpers/travel-time';

// T31 ①: the load test Google doubles answer Places and Routes deterministically, with configurable delay and failures.
const hosts = { 'places.googleapis.com': placesResponse, 'routes.googleapis.com': routesResponse };
const day = { language: 'ko' as const, dates: ['2026-12-01'], timeZone: 'Asia/Tokyo' };
const unreachable: typeof fetch = async () => { throw new Error('the real fetch must not be called'); };
const faulty = (changes: Partial<FaultConfig>, random = seededRandom(1)) =>
  createFakeGoogleFetch({ realFetch: unreachable, hosts, faults: new FaultInjector({ ...NO_FAULTS, ...changes }, random), blockOtherGoogleHosts: true });

test('T31 the real Places and Routes adapters parse the fake answers, the same for every call', async () => {
  const fake = createFakeGoogleFetch({ realFetch: unreachable, hosts, blockOtherGoogleHosts: true });
  const places = new GooglePlaceProvider('fake-key', fake, () => 0);
  assert.deepEqual((await places.search({ query: 'tower', language: 'ko' })).map(place => place.googlePlaceId), ['sample-tokyo-tower']);
  const sensoji = await places.details({ googlePlaceId: 'sample-sensoji', ...day });
  assert.equal(sensoji?.name, 'Senso-ji Temple');
  assert.ok(sensoji?.openingHours?.length, 'catalog places carry weekly opening hours');
  assert.equal(await places.details({ googlePlaceId: 'unknown-place', ...day }), null);

  const generated = await places.details({ googlePlaceId: 'load-place-37', ...day });
  assert.equal(generated?.name, 'Load Place 37');
  assert.deepEqual(await places.details({ googlePlaceId: 'load-place-37', ...day }), generated, 'generated places are deterministic');
  assert.notDeepEqual((await places.location('load-place-38'))?.coordinates, generated?.coordinates);

  const travel = new GoogleTravelTimeProvider('fake-key', fake);
  const matrix = await travel.matrix(request);
  const [from, to] = request.locations.map(location => location.id);
  const alternatives = matrix.get(from)?.get(to);
  assert.ok(alternatives?.TRANSIT && alternatives.WALK && alternatives.DRIVE);
  assert.ok(alternatives.TRANSIT.fare, 'transit answers carry a fare');
  assert.deepEqual(await travel.matrix(request), matrix);
  assert.deepEqual((await travel.route(leg)).WALK, alternatives.WALK, 'single routes agree with the matrix');
  const shapes = new GoogleRouteShapeProvider('fake-key', fake);
  assert.deepEqual(await shapes.shape({ from: leg.from.coordinates, to: leg.to.coordinates, mode: 'WALK', departure: leg.departure, timeZone: leg.timeZone }),
    { encodedPolyline: FAKE_ENCODED_POLYLINE });
});

test('T31 simulated failures reach the adapters as provider outages', async () => {
  const errors = faulty({ errorRate: 1, errorStatus: 429 });
  const response = await errors('https://places.googleapis.com/v1/places/sample-sensoji');
  assert.equal(response.status, 429);
  await assert.rejects(new GooglePlaceProvider('fake-key', errors).details({ googlePlaceId: 'sample-sensoji', ...day }),
    (error: unknown) => error instanceof PlaceProviderError && error.kind === 'UNAVAILABLE');
  await assert.rejects(new GoogleTravelTimeProvider('fake-key', errors).route(leg),
    (error: unknown) => error instanceof TravelProviderError && error.kind === 'UNAVAILABLE');

  const hangs = faulty({ timeoutRate: 1 });
  const started = Date.now();
  await assert.rejects(hangs('https://routes.googleapis.com/directions/v2:computeRoutes', { method: 'POST', body: '{}', signal: AbortSignal.timeout(30) }),
    (error: unknown) => error instanceof DOMException && error.name === 'TimeoutError', 'a timed-out request rejects like fetch does');
  assert.ok(Date.now() - started >= 25);
  await assert.rejects(faulty({ timeoutRate: 1, hangMs: 5 })('https://places.googleapis.com/v1/places/sample-sensoji'),
    (error: unknown) => error instanceof TypeError, 'without a signal the hang ends as a network error');
});

test('T31 latency follows the configured distribution and the seed fixes the sequence', async () => {
  const delays: number[] = [];
  const sleep = async (ms: number) => { delays.push(ms); };
  const run = (config: FaultConfig, random: () => number) => new FaultInjector(config, random, sleep).run(undefined, () => new Response('ok'));
  await run({ ...NO_FAULTS, latency: { kind: 'fixed', ms: 40 } }, () => 0.5);
  assert.deepEqual(delays, [40]);
  await run({ ...NO_FAULTS }, () => 0.5);
  assert.deepEqual(delays, [40], 'no delay is slept when the latency is 0');

  assert.equal(sampleLatency({ kind: 'uniform', min: 10, max: 30 }, () => 0), 10);
  assert.equal(sampleLatency({ kind: 'uniform', min: 10, max: 30 }, () => 0.5), 20);
  // Box–Muller with u1 = 1 - e^-0.5 and u2 = 0 gives exactly one standard deviation.
  const draws = [1 - Math.exp(-0.5), 0];
  assert.ok(Math.abs(sampleLatency({ kind: 'normal', mean: 100, sd: 20 }, () => draws.shift()!) - 120) < 1e-9);
  let flip = 0;
  assert.equal(sampleLatency({ kind: 'normal', mean: 0, sd: 50 }, () => [0.999, 0.5][flip++ % 2]), 0, 'negative samples are clamped');

  const outcomes = async (seed: number) => {
    const fake = faulty({ errorRate: 0.3, latency: { kind: 'uniform', min: 0, max: 1 } }, seededRandom(seed));
    const statuses: number[] = [];
    for (let i = 0; i < 40; i++) statuses.push((await fake('https://places.googleapis.com/v1/places/sample-sensoji')).status);
    return statuses;
  };
  const first = await outcomes(7);
  assert.deepEqual(await outcomes(7), first);
  assert.ok(first.includes(503) && first.includes(200));
  const failures = first.filter(status => status === 503).length;
  assert.ok(failures > 4 && failures < 24, `about 30% fail (${failures}/40)`);
});

test('T31 waitFor rejects with the abort reason during the delay', async () => {
  const controller = new AbortController();
  const waiting = waitFor(60_000, controller.signal);
  controller.abort(new Error('stop'));
  await assert.rejects(waiting, /stop/);
  await assert.rejects(waitFor(0, AbortSignal.abort(new Error('already'))), /already/);
});

test('T31 fault settings parse from the environment and malformed values stop the preload', () => {
  assert.deepEqual(parseFaultConfig({}), NO_FAULTS);
  assert.deepEqual(parseFaultConfig({ FAKE_GOOGLE_LATENCY: '', FAKE_GOOGLE_ERROR_RATE: ' ' }), NO_FAULTS);
  assert.deepEqual(parseFaultConfig({ FAKE_GOOGLE_LATENCY: '25' }).latency, { kind: 'fixed', ms: 25 });
  assert.deepEqual(parseFaultConfig({ FAKE_GOOGLE_LATENCY: 'fixed:12.5' }).latency, { kind: 'fixed', ms: 12.5 });
  assert.deepEqual(parseFaultConfig({ FAKE_GOOGLE_LATENCY: 'uniform:20-200' }).latency, { kind: 'uniform', min: 20, max: 200 });
  assert.deepEqual(parseFaultConfig({ FAKE_GOOGLE_LATENCY: 'normal:150,40' }).latency, { kind: 'normal', mean: 150, sd: 40 });
  assert.deepEqual(parseFaultConfig({
    FAKE_GOOGLE_ERROR_RATE: '0.05', FAKE_GOOGLE_ERROR_STATUS: '500', FAKE_GOOGLE_TIMEOUT_RATE: '0.01', FAKE_GOOGLE_HANG_MS: '1000', FAKE_GOOGLE_SEED: '42',
  }), { ...NO_FAULTS, errorRate: 0.05, errorStatus: 500, timeoutRate: 0.01, hangMs: 1000, seed: 42 });
  for (const env of [
    { FAKE_GOOGLE_LATENCY: 'slow' }, { FAKE_GOOGLE_LATENCY: '-5' }, { FAKE_GOOGLE_LATENCY: 'uniform:200-20' },
    { FAKE_GOOGLE_LATENCY: 'normal:100' }, { FAKE_GOOGLE_ERROR_RATE: '1.5' }, { FAKE_GOOGLE_ERROR_RATE: '-0.1' },
    { FAKE_GOOGLE_ERROR_STATUS: '200' }, { FAKE_GOOGLE_ERROR_STATUS: '503.5' }, { FAKE_GOOGLE_TIMEOUT_RATE: 'x' },
    { FAKE_GOOGLE_HANG_MS: '0' }, { FAKE_GOOGLE_SEED: '1.5' }, { FAKE_GOOGLE_ERROR_RATE: '0.6', FAKE_GOOGLE_TIMEOUT_RATE: '0.5' },
  ]) assert.throws(() => parseFaultConfig(env), FaultConfigError, JSON.stringify(env));
});

test('T31 the fake fetch passes other hosts through and keeps unsimulated Google hosts away from Google', async () => {
  const seen: string[] = [];
  const realFetch: typeof fetch = async input => { seen.push(String(input)); return new Response('real'); };
  const loadFetch = createFakeGoogleFetch({ realFetch, hosts, blockOtherGoogleHosts: true });
  assert.equal(await (await loadFetch('http://127.0.0.1:9/api')).text(), 'real');
  assert.equal((await loadFetch('https://www.googleapis.com/oauth2/v3/certs')).status, 404);
  assert.equal((await loadFetch('https://maps.googleapis.com/maps/api/js')).status, 404);
  assert.deepEqual(seen, ['http://127.0.0.1:9/api']);

  const passThrough = createFakeGoogleFetch({ realFetch, hosts });
  await passThrough('https://www.googleapis.com/oauth2/v3/certs');
  assert.deepEqual(seen.at(-1), 'https://www.googleapis.com/oauth2/v3/certs', 'blocking is opt-in (the e2e doubles serve their own JWKS)');

  const viaRequest = await loadFetch(new Request('https://places.googleapis.com/v1/places:searchText', { method: 'POST', body: JSON.stringify({ textQuery: 'skytree' }) }));
  assert.deepEqual((await viaRequest.json()).places.map((place: { id: string }) => place.id), ['sample-skytree'], 'Request bodies are read too');
});
