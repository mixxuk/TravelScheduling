// Load test preload: `NODE_OPTIONS="--import ./load/google-doubles.mjs"` (load/compose.yaml sets it for the server
// container). Places and Routes are answered locally with deterministic data, delayed and failed as FAKE_GOOGLE_* says
// (load/google/faults.ts); every other googleapis.com host gets 404. No request reaches Google, whatever key is set.
// Nothing in src/ imports this file: without the preload the server's fetch is untouched.
import { createFakeGoogleFetch } from './google/fake-fetch.ts';
import { FaultInjector, parseFaultConfig } from './google/faults.ts';
import { placesResponse, routesResponse } from './google/responses.ts';

const faults = new FaultInjector(parseFaultConfig(process.env));
globalThis.fetch = createFakeGoogleFetch({
  realFetch: globalThis.fetch,
  hosts: { 'places.googleapis.com': placesResponse, 'routes.googleapis.com': routesResponse },
  faults, blockOtherGoogleHosts: true,
});
console.info(`[fake-google] Places and Routes are simulated: ${JSON.stringify(faults.config)}`);
