import { defineConfig } from 'drizzle-kit';

// `pnpm --filter @regression-gate/db generate` turns schema.ts changes into a
// new SQL migration in ./drizzle. Migrations are committed and applied with
// `evalctl db migrate`; generating needs no database connection.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema.ts',
  out: './drizzle',
});
