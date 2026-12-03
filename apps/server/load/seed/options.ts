import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';

/** Relative to apps/server (the working directory of `npm run load:seed`); ignored by Git (`.gitignore`). */
export const DEFAULT_TOKEN_FILE = 'load/out/tokens.json';
export const SEED_LIMITS = { users: 100_000, tripsPerUser: 50 } as const;

export interface SeedCommand { users: number; tripsPerUser: number; label: string; out: string }

export const SEED_USAGE = `Usage: npm run load:seed -- [--users N] [--trips M] [--label NAME] [--out FILE]
  --users  users (and sessions) to create, 1–${SEED_LIMITS.users} (default 10)
  --trips  trips per user, 0–${SEED_LIMITS.tripsPerUser} (default 3)
  --label  lowercase letters, digits and '-', up to 40 (default: random)
  --out    token file (default ${DEFAULT_TOKEN_FILE})
Writes to the database in DATABASE_URL.`;

function count(name: string, text: string, min: number, max: number): number {
  const value = Number(text);
  if (!/^\d+$/.test(text) || value < min || value > max) throw new Error(`--${name} must be an integer from ${min} to ${max}`);
  return value;
}

export function parseSeedCommand(args: readonly string[]): SeedCommand {
  const { values } = parseArgs({
    args: [...args], strict: true, allowPositionals: false,
    options: { users: { type: 'string' }, trips: { type: 'string' }, label: { type: 'string' }, out: { type: 'string' } },
  });
  const label = values.label ?? randomBytes(4).toString('hex');
  if (!/^[a-z0-9-]{1,40}$/.test(label)) throw new Error("--label must be 1–40 lowercase letters, digits or '-'");
  const out = values.out ?? DEFAULT_TOKEN_FILE;
  if (!out.trim()) throw new Error('--out must not be empty');
  return {
    users: count('users', values.users ?? '10', 1, SEED_LIMITS.users),
    tripsPerUser: count('trips', values.trips ?? '3', 0, SEED_LIMITS.tripsPerUser),
    label, out,
  };
}
