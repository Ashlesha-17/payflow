import { app } from "./app";
import { env } from "./config/env";
import { pool } from "./db/pool";
import { closeRedis } from "./db/redis";

const server = app.listen(env.PORT, () => {
  console.log(`PayFlow listening on http://localhost:${env.PORT}`);
});

async function shutdown() {
  console.log("Shutting down...");
  server.close(async () => {
    await pool.end();
    await closeRedis();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);