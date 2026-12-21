import { createHash, randomBytes } from "crypto";
import { pool, withTransaction } from "../../db/pool";

export type Role = "admin" | "merchant";

export interface AuthContext {
  keyId: string;
  merchantId: string;
  role: Role;
}

// SHA-256 is right for API keys: they are long random strings, so there is
// nothing to brute-force. (Passwords are different: those need bcrypt/argon2.)
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

// Returns the plain key ONCE. Only its hash is stored, so it can never be shown again.
export async function createMerchantWithKey(name: string, role: Role = "merchant") {
  const apiKey = `pf_live_${randomBytes(24).toString("hex")}`;

  return withTransaction(async (client) => {
    const merchant = await client.query(
      `INSERT INTO merchants (name) VALUES ($1) RETURNING id`,
      [name]
    );
    const merchantId = merchant.rows[0].id as string;

    await client.query(
      `INSERT INTO api_keys (merchant_id, key_prefix, key_hash, role)
       VALUES ($1, $2, $3, $4)`,
      [merchantId, apiKey.slice(0, 12), sha256(apiKey), role]
    );

    return { merchantId, apiKey, role };
  });
}

export async function verifyApiKey(rawKey: string): Promise<AuthContext | null> {
  const { rows } = await pool.query(
    `SELECT id, merchant_id, role
       FROM api_keys
      WHERE key_hash = $1 AND revoked_at IS NULL`,
    [sha256(rawKey)]
  );
  if (!rows[0]) return null;
  return { keyId: rows[0].id, merchantId: rows[0].merchant_id, role: rows[0].role };
}