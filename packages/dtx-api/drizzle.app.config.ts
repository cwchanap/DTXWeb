import { defineConfig } from 'drizzle-kit';

// App-only generation baseline. Its 0000 CREATE TABLE SQL is never applied:
// Wrangler owns d1-migrations, and the snapshot/journal only let
// `migrations:check` prove later generated migrations are additive.
export default defineConfig({
	dialect: 'sqlite',
	schema: './src/db/schema.ts',
	out: './drizzle-app'
});
