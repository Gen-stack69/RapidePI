// A throwaway in-memory Postgres with just enough of Supabase's auth schema for
// the migrations to run. Shared by test-db.mjs and restore-check.mjs so the two
// can never drift apart on what "a fresh database" means.
import { PGlite } from "@electric-sql/pglite";
// pgcrypto, as on Supabase (in schema extensions): 039 checks passwords with crypt().
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { readFileSync, readdirSync } from "node:fs";

export const migrationsDir = new URL("../../supabase/migrations/", import.meta.url);

export const migrationFiles = () =>
  readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

// PGlite is real Postgres compiled to WebAssembly, so constraints, row-level
// security and plpgsql all behave; only Supabase's own auth service is absent.
// before: stop at the first migration whose file name sorts at or after it
// (e.g. "028"), for checks that call functions a later migration closes.
export async function freshDb({ before = null } = {}) {
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`
    create role anon nologin; create role authenticated nologin;
    create schema auth;
    create schema extensions;
    create table auth.users (id uuid primary key, email text, encrypted_password text);
    create function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth, public to anon, authenticated;
    grant execute on function auth.uid() to anon, authenticated;
  `);
  for (const f of migrationFiles()) {
    if (before && f >= before) break;
    await applyMigration(db, f);
  }
  return db;
}

export const applyMigration = (db, f) => db.exec(readFileSync(new URL(f, migrationsDir), "utf8"));
