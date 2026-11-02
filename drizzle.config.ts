import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema.ts',
  out: './drizzle',
  // Only the cornellius schema, and the migrations table lives there too: this repo is its only migration owner
  schemaFilter: ['cornellius'],
  migrations: { schema: 'cornellius' },
  // Only needed for drizzle-kit commands that talk to the database (generate doesn't)
  ...(process.env.DATABASE_URL ? { dbCredentials: { url: process.env.DATABASE_URL } } : {}),
});
