// Preloaded into the Next.js server (`node --import`) by playwright.config.ts. It answers the server-side
// calls that would otherwise reach Google (ID token signing keys, Places, Routes) with deterministic local data,
// so the real session API, route handlers, services and PostgreSQL run unchanged. Test-only: nothing in src/ imports it.
// Places and Routes share their responses with the load test preload (load/google-doubles.mjs) but answer at once.
import { createFakeGoogleFetch } from '../../../load/google/fake-fetch.ts';
import { placesResponse, routesResponse } from '../../../load/google/responses.ts';
import { publicJwks } from './google-key.ts';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Google's JWKS endpoint (read by `JoseGoogleIdTokenVerifier`), publishing this run's fake signing key. */
function signingKeys(url) {
  return url.pathname === '/oauth2/v3/certs' ? json(publicJwks()) : json({ error: 'unexpected Google request' }, 404);
}

globalThis.fetch = createFakeGoogleFetch({
  realFetch: globalThis.fetch,
  hosts: { 'www.googleapis.com': signingKeys, 'places.googleapis.com': placesResponse, 'routes.googleapis.com': routesResponse },
});
