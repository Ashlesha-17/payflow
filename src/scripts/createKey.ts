import { pool } from "../db/pool";
import { createMerchantWithKey } from "../modules/auth/apiKeys";

async function main() {
  const [role, ...nameParts] = process.argv.slice(2);
  const name = nameParts.join(" ");

  if ((role !== "admin" && role !== "merchant") || !name) {
    console.error('Usage: npm run create-key -- <admin|merchant> "<name>"');
    process.exit(1);
  }

  const created = await createMerchantWithKey(name, role);
  console.log(`Created ${role} "${name}"`);
  console.log(`merchantId: ${created.merchantId}`);
  console.log(`API key (save it now, it cannot be shown again):`);
  console.log(created.apiKey);
  await pool.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});