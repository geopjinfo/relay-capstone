// pnpm db:migrate: applies pending migrations to DATABASE_URL, then exits.
import { migrate } from '@relay/db';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('db:migrate: DATABASE_URL is not set');
  process.exit(2);
}
const applied = await migrate({ databaseUrl, log: (m) => console.log(m) });
console.log(applied.length ? `applied: ${applied.join(', ')}` : 'up to date');
