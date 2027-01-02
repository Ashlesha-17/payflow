import { readdirSync } from "fs";
import { join } from "path";
import { migrate } from "../src/db/migrate";
import { pool } from "../src/db/pool";

afterAll(async () => {
  await pool.end();
});

it("records every migration file and is safe to run again", async () => {
  await migrate(() => {});
  expect(await migrate(() => {})).toEqual([]);

  const files = readdirSync(join(process.cwd(), "src/db/migrations"))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const { rows } = await pool.query("SELECT filename FROM schema_migrations ORDER BY filename");
  expect(rows.map((r) => r.filename)).toEqual(files);
});