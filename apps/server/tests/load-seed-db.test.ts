import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { PoolClient } from 'pg';
import { DEFAULT_TOKEN_FILE, parseSeedCommand } from '../load/seed/options';
import { seededTrip } from '../load/seed/trips';
import { seedLoadUsers, type LoadSeed } from '../load/seed/users';
import { SessionRequestAuthenticator } from '../src/lib/auth/request-authenticator';
import { PostgresMobileSessionStore } from '../src/lib/auth/session-store';
import { migrate } from '../src/lib/migrations';
import { hashOpaqueToken, isOpaqueToken } from '../src/lib/opaque-token';
import { loadTripInputs } from '../src/repositories/trip-snapshot';
import { schemaUrl } from './e2e/support/database';
import { withDatabase } from './helpers/database';
import { repositoryRoot } from './helpers/paths';

// T31 ③: the seed script writes users, hashed mobile sessions and trips, and the tokens go to a Git-ignored file.
const server = path.join(repositoryRoot, 'apps/server');
const NOW = new Date('2026-12-03T00:00:00.000Z');

const bearer = (token: string) => new Request('http://load.test/api/trips', { headers: { authorization: `Bearer ${token}` } });

async function assertSeeded(client: PoolClient, seed: LoadSeed, tripsPerUser: number) {
  const authenticator = new SessionRequestAuthenticator(new PostgresMobileSessionStore(() => client));
  for (const user of seed.users) {
    assert.ok(isOpaqueToken(user.token));
    assert.equal(await authenticator.userId(bearer(user.token)), user.userId, 'the token signs in as its user through the real authenticator');
    const { rows: sessions } = await client.query<{ token_hash: string }>('SELECT token_hash FROM mobile_sessions WHERE user_id = $1', [user.userId]);
    assert.deepEqual(sessions.map(row => row.token_hash), [hashOpaqueToken(user.token)], 'only the SHA-256 of the token is stored');
    const { rows: trips } = await client.query<{ id: string }>('SELECT id FROM trips WHERE owner_id = $1 ORDER BY id', [user.userId]);
    assert.deepEqual(trips.map(row => row.id), [...user.tripIds].sort());
    assert.equal(user.tripIds.length, tripsPerUser);
    for (const trip of user.tripIds) assert.equal((await loadTripInputs(client, trip))?.status, 'READY', 'seeded trips are complete inputs');
  }
}

test('T31 seeding creates N users with live hashed sessions and M trips each', async () => {
  await withDatabase(async client => {
    await migrate(client);
    const seed = await seedLoadUsers(client, { users: 3, tripsPerUser: 2, label: 'unit', now: NOW });
    assert.equal(seed.users.length, 3);
    assert.equal(seed.createdAt, NOW.toISOString());
    assert.equal(seed.expiresAt, '2027-01-02T00:00:00.000Z', 'sessions last the app session lifetime (30 days)');
    await assertSeeded(client, seed, 2);
    const { rows } = await client.query<{ google_id: string; expires_at: Date }>(`SELECT google_id, expires_at FROM users
      JOIN mobile_sessions ON mobile_sessions.user_id = users.id ORDER BY google_id`);
    assert.deepEqual(rows.map(row => row.google_id), ['load:unit:1', 'load:unit:2', 'load:unit:3']);
    assert.ok(rows.every(row => row.expires_at.toISOString() === seed.expiresAt));
    const leaked = await client.query(`SELECT 1 FROM mobile_sessions WHERE token_hash = ANY($1::text[])`, [seed.users.map(user => user.token)]);
    assert.equal(leaked.rowCount, 0, 'no raw token is stored');
    const { rows: [distinct] } = await client.query<{ n: number }>(`SELECT count(DISTINCT (start_date, p.place_id))::int AS n
      FROM trips JOIN trip_places p ON p.trip_id = trips.id`);
    assert.ok(distinct.n > 4, 'trips differ in dates and visits');

    const more = await seedLoadUsers(client, { users: 2, tripsPerUser: 0, label: 'again', now: NOW });
    await assertSeeded(client, more, 0);
    await assert.rejects(seedLoadUsers(client, { users: 2, tripsPerUser: 1, label: 'unit', now: NOW }), 'a reused label collides');
    const { rows: [counts] } = await client.query<{ users: number; sessions: number; trips: number }>(`SELECT
      (SELECT count(*)::int FROM users) AS users, (SELECT count(*)::int FROM mobile_sessions) AS sessions, (SELECT count(*)::int FROM trips) AS trips`);
    assert.deepEqual(counts, { users: 5, sessions: 5, trips: 6 }, 'the failed run left no users, sessions or trips');
  });
});

test('T31 seeded trips pass the trip creation validator and rotate dates and visits', () => {
  const first = seededTrip(0), second = seededTrip(1);
  assert.equal(first.cityCode, 'TOKYO');
  assert.equal(first.visits.length, 4);
  assert.notEqual(first.startDate, second.startDate);
  assert.notDeepEqual(first.visits.map(visit => visit.googlePlaceId), second.visits.map(visit => visit.googlePlaceId));
  assert.deepEqual(seededTrip(29), seededTrip(29));
});

test('T31 the seed command parses limits and defaults', () => {
  const defaults = parseSeedCommand([]);
  assert.equal(defaults.users, 10);
  assert.equal(defaults.tripsPerUser, 3);
  assert.equal(defaults.out, DEFAULT_TOKEN_FILE);
  assert.match(defaults.label, /^[0-9a-f]{8}$/);
  assert.deepEqual(parseSeedCommand(['--users', '500', '--trips', '0', '--label', 'run-1', '--out', '/tmp/t.json']),
    { users: 500, tripsPerUser: 0, label: 'run-1', out: '/tmp/t.json' });
  for (const args of [['--users', '0'], ['--users', '1.5'], ['--users', '100001'], ['--trips', '51'], ['--label', 'Upper'],
    ['--label', ''], ['--out', ' '], ['--unknown', '1'], ['extra']]) {
    assert.throws(() => parseSeedCommand(args), JSON.stringify(args));
  }
});

test('T31 npm run load:seed writes the token file (owner-only) and the default location is ignored by Git', async () => {
  const ignored = (file: string) => spawnSync('git', ['check-ignore', '--quiet', file], { cwd: repositoryRoot }).status;
  assert.equal(ignored(`apps/server/${DEFAULT_TOKEN_FILE}`), 0, 'the token file is ignored');
  assert.equal(ignored('apps/server/load/.env'), 0, 'local load settings are ignored');
  assert.equal(ignored('apps/server/load/.env.example'), 1, 'the settings example stays tracked');

  await withDatabase(async (client, schema) => {
    await migrate(client);
    const directory = await mkdtemp(path.join(tmpdir(), 'load-seed-'));
    try {
      const out = path.join(directory, 'nested/tokens.json');
      const env = { ...process.env, DATABASE_URL: schemaUrl(process.env.DATABASE_URL!, schema) };
      const run = spawnSync('npm', ['run', '--silent', 'load:seed', '--', '--users', '2', '--trips', '1', '--label', 'cli', '--out', out],
        { cwd: server, env, encoding: 'utf8', timeout: 60_000 });
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(JSON.parse(run.stdout.trim()), { label: 'cli', users: 2, trips: 1 * 2, expiresAt: JSON.parse(await readFile(out, 'utf8')).expiresAt, file: out });
      assert.equal((await stat(out)).mode & 0o777, 0o600);
      const seed = JSON.parse(await readFile(out, 'utf8')) as LoadSeed;
      await assertSeeded(client, seed, 1);

      const usage = spawnSync('npm', ['run', '--silent', 'load:seed', '--', '--users', 'many'], { cwd: server, env, encoding: 'utf8', timeout: 60_000 });
      assert.equal(usage.status, 2);
      assert.match(usage.stderr, /--users must be an integer/);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
