import { pool } from "./db/pool";
import { processDueDeliveries } from "./modules/webhooks/delivery";

let running = true;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  console.log("PayFlow worker started (webhook deliveries)");
  while (running) {
    try {
      const attempted = await processDueDeliveries();
      if (attempted === 0) await sleep(1000); // nothing due: poll again in a second
    } catch (err) {
      console.error("worker loop error:", err);
      await sleep(2000);
    }
  }
  await pool.end();
  console.log("PayFlow worker stopped");
}

function stop() {
  running = false;
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

main().catch((err) => {
  console.error(err);
  process.exit(1);
});