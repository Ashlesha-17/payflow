import { migrate } from "../db/migrate";
import { pool } from "../db/pool";

migrate()
  .then(() => pool.end())
  .catch(async (err) => {
    console.error(err.message);
    await pool.end();
    process.exit(1);
  });