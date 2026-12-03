import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { FAULT_ENV } from '../load/google/faults';
import { repositoryRoot } from './helpers/paths';

// T31 ②: Docker Compose runs the production server build and PostgreSQL 16 with configurable CPU and memory limits.
const load = path.join(repositoryRoot, 'apps/server/load');
const read = (file: string) => readFile(path.join(load, file), 'utf8');

interface Limits { cpus: number | string; memory: string }
interface Service {
  image?: string; command?: string[] | null; environment: Record<string, string>; build?: { context: string; dockerfile: string };
  depends_on?: Record<string, { condition: string }>; deploy?: { resources: { limits: Limits } }; ports?: { host_ip: string; published: string }[];
}
interface ComposeModel { services: Record<string, Service> }

/** `docker compose config` with only `.env.example` and `overrides` as settings (no local .env, no LOAD_* from the shell). */
function composeConfig(overrides: Record<string, string> = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('LOAD_') || key.startsWith('FAKE_GOOGLE_')) delete env[key];
  return spawnSync('docker', ['compose', '-f', 'compose.yaml', '--env-file', '.env.example', 'config', '--format', 'json'],
    { cwd: load, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 60_000 });
}

const docker = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' });
// CI (GitHub's ubuntu runners ship Docker Compose) must run the check; a developer machine without Docker skips it.
const skip = docker.status === 0 ? false : process.env.CI ? false : 'docker compose is not installed (required when CI is set)';

test('T31 docker compose config accepts the file and sets each container\'s limits from the settings', { skip }, () => {
  const result = composeConfig();
  assert.equal(result.status, 0, result.stderr || String(result.error));
  const { services } = JSON.parse(result.stdout) as ComposeModel;
  assert.deepEqual(Object.keys(services).sort(), ['db', 'migrate', 'server']);
  const { db, server, migrate } = services;
  assert.equal(db.image, 'postgres:16');
  assert.deepEqual(db.deploy?.resources.limits, { cpus: 1, memory: String(1024 ** 3) });
  assert.deepEqual(server.deploy?.resources.limits, { cpus: 1, memory: String(512 * 1024 ** 2) });
  assert.equal(server.build?.dockerfile, 'apps/server/load/Dockerfile');
  assert.equal(server.build?.context, repositoryRoot);
  assert.equal(migrate.image, server.image, 'migrations run from the same image');
  assert.equal(server.depends_on?.migrate.condition, 'service_completed_successfully');
  assert.equal(migrate.depends_on?.db.condition, 'service_healthy');
  assert.ok([...db.ports ?? [], ...server.ports ?? []].every(port => port.host_ip === '127.0.0.1'), 'published on loopback only');

  assert.equal(server.environment.NODE_OPTIONS, '--import ./load/google-doubles.mjs');
  assert.equal(server.environment.GOOGLE_PLACES_API_KEY, 'fake-load-test-key');
  assert.equal(server.environment.GOOGLE_ROUTES_API_KEY, 'fake-load-test-key');
  assert.equal(server.environment.GOOGLE_MOBILE_CLIENT_IDS, '');
  for (const key of Object.keys(FAULT_ENV)) assert.equal(server.environment[key], '', `${key} passes through, empty by default`);

  const changed = composeConfig({
    LOAD_SERVER_CPUS: '0.5', LOAD_SERVER_MEMORY: '256m', LOAD_DB_CPUS: '2', LOAD_DB_MEMORY: '2g', LOAD_DB_MAX_CONNECTIONS: '20',
    FAKE_GOOGLE_LATENCY: 'uniform:50-150', GOOGLE_PLACES_API_KEY: 'a-key-from-the-shell',
  });
  assert.equal(changed.status, 0, changed.stderr);
  const custom = (JSON.parse(changed.stdout) as ComposeModel).services;
  assert.deepEqual(custom.server.deploy?.resources.limits, { cpus: 0.5, memory: String(256 * 1024 ** 2) });
  assert.deepEqual(custom.db.deploy?.resources.limits, { cpus: 2, memory: String(2 * 1024 ** 3) });
  assert.ok(custom.db.command?.includes('max_connections=20'));
  assert.equal(custom.server.environment.FAKE_GOOGLE_LATENCY, 'uniform:50-150');
  assert.equal(custom.server.environment.GOOGLE_PLACES_API_KEY, 'fake-load-test-key', 'a key in the shell never reaches the container');
});

test('T31 .env.example lists every compose setting with the default compose.yaml uses, and no key settings', async () => {
  const compose = await read('compose.yaml');
  const defaults = new Map([...compose.matchAll(/\$\{(\w+):-([^}]*)\}/g)].map(match => [match[1], match[2]]));
  const example = new Map((await read('.env.example')).split('\n').filter(line => /^\w+=/.test(line))
    .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  assert.deepEqual([...example].sort(), [...defaults].sort());
  assert.deepEqual([...defaults.keys()].filter(key => key.startsWith('FAKE_GOOGLE_')).sort(), Object.keys(FAULT_ENV).sort());
  assert.ok([...example.keys()].every(key => !/KEY|SECRET|CLIENT/.test(key)), 'Google keys are fixed fakes in compose.yaml');
  assert.doesNotMatch(compose, /\$\{GOOGLE_/, 'compose never reads a Google key from the environment');
});

test('T31 the server image is the production Next build started with next start', async () => {
  const dockerfile = await read('Dockerfile');
  assert.match(dockerfile, /^FROM node:24-/m);
  assert.match(dockerfile, /^RUN npm ci --workspace @travel\/server --include-workspace-root/m, 'installs from the lockfile');
  assert.match(dockerfile, /^RUN npm run build --workspace @travel\/server/m, 'next build');
  assert.match(dockerfile, /^ENV NODE_ENV=production$/m);
  assert.match(dockerfile, /^USER node$/m);
  assert.match(dockerfile, /^CMD \["node", "\/repo\/node_modules\/next\/dist\/bin\/next", "start"/m);
  assert.doesNotMatch(dockerfile, /GOOGLE|NODE_OPTIONS/, 'keys and the doubles are run-time settings of compose, not baked in');
  const server = JSON.parse(await readFile(path.join(repositoryRoot, 'apps/server/package.json'), 'utf8'));
  assert.equal(server.scripts.build, 'next build');
  const ignore = await read('Dockerfile.dockerignore');
  for (const excluded of ['**/node_modules', '**/.next', '**/.env', 'apps/server/load/out']) assert.ok(ignore.split('\n').includes(excluded), excluded);
});
