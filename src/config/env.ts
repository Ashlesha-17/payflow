import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  PORT: z.coerce.number().default(3000),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url().default("redis://localhost:6380"),
  // Token bucket: burst size, and tokens added per second
  RATE_LIMIT_CAPACITY: z.coerce.number().min(2).default(100),
  RATE_LIMIT_REFILL_PER_SEC: z.coerce.number().positive().default(20),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment variables:", parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;