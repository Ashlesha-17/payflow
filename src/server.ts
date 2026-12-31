import { app } from "./app";
import { env } from "./config/env";
import { pool } from "./db/pool";
import { closeRedis } from "./db/redis";
import { startSchedulerFromEnv } from "./modules/reconciliation/scheduler";

const server = app.listen(env.PORT, () => {
  console.log(`PayFlow listening on http://localhost:${env.PORT}`);
});

// Started here and not in app.ts, so the tests never start a timer
const stopScheduler = startSchedulerFromEnv();

async function shutdown() {
  console.log("Shutting down...");
  stopScheduler();
  server.close(async () => {
    await pool.end();
    await closeRedis();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);