import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Narrow exception to the sales pause for one owner acceptance purchase. Off unless all three server
 * settings exist: OWNER_UAT_CODE_SHA256 (hash of a long random code), OWNER_UAT_EMAIL and
 * OWNER_UAT_EXPIRES (ISO time, at most 24 hours ahead). Only the bundle, only that email. Payment
 * verification, pricing and fulfilment are unchanged. Remove any setting to revoke.
 */
export function ownerUatAllows(
  input: { code?: string | null; sku?: string; customerEmail?: string },
  env: Record<string, string | undefined> = process.env,
  now: number = Date.now()
): boolean {
  const hash = (env.OWNER_UAT_CODE_SHA256 || '').trim().toLowerCase();
  const email = (env.OWNER_UAT_EMAIL || '').trim().toLowerCase();
  const expires = Date.parse((env.OWNER_UAT_EXPIRES || '').trim());
  if (!/^[0-9a-f]{64}$/.test(hash) || !email || !Number.isFinite(expires)) return false;
  if (now >= expires || expires - now > 24 * 60 * 60 * 1000) return false;
  const code = typeof input.code === 'string' ? input.code.trim() : '';
  if (code.length < 32 || code.length > 200) return false;
  if (!timingSafeEqual(createHash('sha256').update(code).digest(), Buffer.from(hash, 'hex'))) return false;
  return input.sku === 'SKU_BUNDLE_ALL_IN_ONE' && String(input.customerEmail || '').trim().toLowerCase() === email;
}
