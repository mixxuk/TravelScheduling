import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { FAULT_ENV } from '../load/google/faults';
import { repositoryRoot } from './helpers/paths';

// T31 ①: the Google doubles act only when preloaded with `node --import`; without it nothing about fetch changes.
const server = path.join(repositoryRoot, 'apps/server');
const LOAD_PRELOAD = './load/google-doubles.mjs', E2E_PRELOAD = './tests/e2e/support/google-doubles.mjs';

/** Plain Node (no tsx), as `next start` runs with NODE_OPTIONS; prints what `script` writes to stdout. */
function node(script: string, { preload, env = {} }: { preload?: string; env?: Record<string, string> } = {}) {
  const base = { ...process.env };
  for (const key of ['NODE_OPTIONS', ...Object.keys(FAULT_ENV)]) delete base[key];
  return spawnSync(process.execPath, [...(preload ? ['--import', preload] : []), '--input-type=module', '-e', script],
    { cwd: server, env: { ...base, ...env }, encoding: 'utf8', timeout: 30_000 });
}

const PROBE = `
const places = await fetch('https://places.googleapis.com/v1/places/sample-sensoji');
const routes = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', { method: 'POST',
  body: JSON.stringify({ travelMode: 'WALK', polylineEncoding: 'ENCODED_POLYLINE' }) });
const keys = await fetch('https://www.googleapis.com/oauth2/v3/certs');
console.log(JSON.stringify({ places: places.status, name: (await places.json()).displayName?.text,
  routes: (await routes.json()).routes?.[0]?.polyline?.encodedPolyline, keys: keys.status }));`;

test('T31 without the preload the process keeps Node\'s own fetch', async () => {
  const plain = node('console.log(globalThis.fetch.toString())');
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout.trim(), globalThis.fetch.toString(), 'the same built-in fetch as an ordinary Node process');
  const loaded = node('console.log(globalThis.fetch.toString())', { preload: LOAD_PRELOAD });
  assert.equal(loaded.status, 0, loaded.stderr);
  assert.notEqual(loaded.stdout.split('\n').at(-2), plain.stdout.trim());

  const before = globalThis.fetch;
  await import('../load/google/fake-fetch');
  await import('../load/google/faults');
  await import('../load/google/responses');
  assert.equal(globalThis.fetch, before, 'importing the double modules installs nothing; only the preload entry does');
});

test('T31 the load preload answers Places and Routes, blocks other Google hosts and applies FAKE_GOOGLE_* settings', () => {
  const ok = node(PROBE, { preload: LOAD_PRELOAD });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^\[fake-google\] Places and Routes are simulated: /m, 'the server log shows the doubles are on');
  assert.deepEqual(JSON.parse(ok.stdout.trim().split('\n').at(-1)!), { places: 200, name: 'Senso-ji Temple', routes: '??_ibE_ibE', keys: 404 });

  const failing = node('console.log((await fetch("https://places.googleapis.com/v1/places/sample-sensoji")).status)',
    { preload: LOAD_PRELOAD, env: { FAKE_GOOGLE_ERROR_RATE: '1', FAKE_GOOGLE_ERROR_STATUS: '500', FAKE_GOOGLE_LATENCY: 'fixed:20' } });
  assert.equal(failing.status, 0, failing.stderr);
  assert.equal(failing.stdout.trim().split('\n').at(-1), '500');

  const invalid = node('console.log("started")', { preload: LOAD_PRELOAD, env: { FAKE_GOOGLE_ERROR_RATE: 'often' } });
  assert.notEqual(invalid.status, 0, 'a malformed setting stops the process before the server starts');
  assert.match(invalid.stderr, /FAKE_GOOGLE_ERROR_RATE="often" is invalid/);
  assert.doesNotMatch(invalid.stdout, /started/);
});

test('T31 the e2e preload keeps serving the same answers and its JWKS', () => {
  const signingKey = JSON.stringify(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' }));
  const run = node(PROBE, { preload: E2E_PRELOAD, env: { E2E_GOOGLE_SIGNING_KEY: signingKey } });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout.trim()), { places: 200, name: 'Senso-ji Temple', routes: '??_ibE_ibE', keys: 200 },
    'www.googleapis.com/oauth2/v3/certs is still answered by the e2e doubles');
});

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true });
  return entries.filter(entry => entry.isFile() && /\.(?:ts|tsx|mjs|js)$/.test(entry.name)).map(entry => path.join(entry.parentPath, entry.name));
}

test('T31 server code never imports the doubles; only NODE_OPTIONS in compose and Playwright loads them', async () => {
  for (const file of await sourceFiles(path.join(server, 'src'))) {
    assert.doesNotMatch(await readFile(file, 'utf8'), /\bload\/|google-doubles/, path.relative(server, file));
  }
  const compose = await readFile(path.join(server, 'load/compose.yaml'), 'utf8');
  assert.match(compose, /NODE_OPTIONS: --import \.\/load\/google-doubles\.mjs/);
  assert.match(await readFile(path.join(server, 'playwright.config.ts'), 'utf8'), /--import \.\/tests\/e2e\/support\/google-doubles\.mjs/);
});
