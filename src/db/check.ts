import { pool } from "./pool";

async function main() {
  const res = await pool.query("SELECT now() AS time");
  console.log("DB connected:", res.rows[0].time);
  await pool.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});