import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { pool } from "./pool";

const DIR = join(process.cwd(), "src/db/migrations");
const LOCK_KEY = 7283002; // stops two servers migrating at once

export async function migrate(log: (msg: string) => void = console.log): Promise<string[]> {
  const files = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();
  const applied: string[] = [];
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);

    const { rows } = await client.query(
      `SELECT to_regclass('public.schema_migrations') AS tracked,
              to_regclass('public.accounts') AS has_schema`
    );
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`
    );

    // A database built by hand before this runner existed: record, don't re-run
    if (!rows[0].tracked && rows[0].has_schema) {
      for (const f of files) {
        await client.query(
          "INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT DO NOTHING",
          [f]
        );
      }
      log(`Existing database: recorded ${files.length} migrations as already applied`);
      return applied;
    }

    const done = new Set(
      (await client.query("SELECT filename FROM schema_migrations")).rows.map((r) => r.filename)
    );
    for (const f of files) {
      if (done.has(f)) continue;
      await client.query("BEGIN");
      try {
        await client.query(readFileSync(join(DIR, f), "utf8"));
        await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [f]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${f} failed: ${(err as Error).message}`);
      }
      applied.push(f);
      log(`applied ${f}`);
    }
    if (!applied.length) log("Database is up to date");
    return applied;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
    client.release();
  }
}