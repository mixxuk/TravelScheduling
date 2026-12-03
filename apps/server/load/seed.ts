// `npm run load:seed -- --users N --trips M`: load test users, sessions and trips in DATABASE_URL, tokens to a file
// Git ignores. See docs/load-tests/README.md.
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createDatabasePool } from '../src/lib/db';
import { parseSeedCommand, SEED_USAGE } from './seed/options';
import { seedLoadUsers } from './seed/users';

async function main() {
  let command;
  try { command = parseSeedCommand(process.argv.slice(2)); }
  catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n\n${SEED_USAGE}`);
    process.exitCode = 2;
    return;
  }
  const pool = createDatabasePool();
  try {
    const client = await pool.connect();
    try {
      const seed = await seedLoadUsers(client, command);
      const file = path.resolve(command.out);
      await mkdir(path.dirname(file), { recursive: true });
      // Owner-only, also when an older file is overwritten: the file holds live Bearer tokens for every seeded user.
      await writeFile(file, `${JSON.stringify(seed, null, 2)}\n`, { mode: 0o600 });
      await chmod(file, 0o600);
      const trips = seed.users.reduce((sum, user) => sum + user.tripIds.length, 0);
      console.log(JSON.stringify({ label: seed.label, users: seed.users.length, trips, expiresAt: seed.expiresAt, file }));
    } finally { client.release(); }
  } finally { await pool.end(); }
}

main().catch((error: unknown) => {
  console.error('Load seed failed:', error instanceof Error ? error.message : 'Unknown error');
  process.exitCode = 1;
});
