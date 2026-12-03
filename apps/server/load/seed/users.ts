import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { SESSION_LIFETIME_DAYS } from '../../src/lib/auth/mobile-sessions';
import { PostgresMobileSessionStore } from '../../src/lib/auth/session-store';
import { hashOpaqueToken, newOpaqueToken } from '../../src/lib/opaque-token';
import { insertTrip } from '../../src/repositories/trip-inputs';
import { seededTrip } from './trips';

export interface SeedOptions {
  users: number;
  tripsPerUser: number;
  /** Distinguishes this run's users (`google_id = load:<label>:<n>`), so seeding again adds users instead of colliding. */
  label: string;
  now?: Date;
}

export interface SeededUser { userId: string; token: string; tripIds: string[] }
/** What the token file holds. The tokens are live Bearer credentials for the seeded database; never commit the file. */
export interface LoadSeed { label: string; createdAt: string; expiresAt: string; users: SeededUser[] }

const DAY_MS = 86_400_000;

/**
 * Users and sessions the same way the app gets them, without a test-only login route: rows in `users`, and a
 * `mobile_sessions` row per user holding only the SHA-256 of a fresh opaque token (the store `POST /api/session` uses).
 * Each user then owns `tripsPerUser` trips written by the trip creation transaction behind `POST /api/trips`.
 * Users and sessions commit together; each trip commits on its own, as it does over HTTP.
 */
export async function seedLoadUsers(client: PoolClient, options: SeedOptions): Promise<LoadSeed> {
  const now = options.now ?? new Date();
  const expiresAt = new Date(now.getTime() + SESSION_LIFETIME_DAYS * DAY_MS).toISOString();
  const seeded = Array.from({ length: options.users }, (): SeededUser => ({ userId: randomUUID(), token: newOpaqueToken(), tripIds: [] }));
  const sessions = new PostgresMobileSessionStore(() => client);
  await client.query('BEGIN');
  try {
    await client.query(`INSERT INTO users (id, google_id, email)
      SELECT id, $2 || ':' || n, 'load-' || n || '@example.test' FROM unnest($1::uuid[]) WITH ORDINALITY AS u(id, n)`,
    [seeded.map(user => user.userId), `load:${options.label}`]);
    for (const user of seeded) await sessions.issue(user.userId, hashOpaqueToken(user.token), expiresAt);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  let tripIndex = 0;
  for (const user of seeded) {
    for (let trip = 0; trip < options.tripsPerUser; trip++) user.tripIds.push(await insertTrip(client, user.userId, seededTrip(tripIndex++)));
  }
  return { label: options.label, createdAt: now.toISOString(), expiresAt, users: seeded };
}
