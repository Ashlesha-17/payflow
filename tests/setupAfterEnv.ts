import { closeRedis } from "../src/db/redis";

afterAll(async () => {
  await closeRedis();
});