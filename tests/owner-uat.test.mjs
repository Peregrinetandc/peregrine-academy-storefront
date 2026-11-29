import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ownerUatAllows } from '../src/lib/owner-uat.ts';
import { handleCreateOrder } from '../src/api/orders.ts';

const code = 'a'.repeat(48);
const now = Date.now();
const env = {
  OWNER_UAT_CODE_SHA256: createHash('sha256').update(code).digest('hex'),
  OWNER_UAT_EMAIL: 'owner+bundle1@example.test',
  OWNER_UAT_EXPIRES: new Date(now + 3600_000).toISOString(),
};
const ok = { code, sku: 'SKU_BUNDLE_ALL_IN_ONE', customerEmail: 'Owner+Bundle1@example.test ' };

test('only the right code, bundle, email and unexpired window pass', () => {
  assert.equal(ownerUatAllows(ok, env, now), true);
  for (const bad of [{ ...ok, code: undefined }, { ...ok, code: 'b'.repeat(48) }, { ...ok, sku: 'SKU_BOOK_KHALIJI_STORIES' }, { ...ok, customerEmail: 'someone@example.test' }]) {
    assert.equal(ownerUatAllows(bad, env, now), false);
  }
  assert.equal(ownerUatAllows(ok, {}, now), false, 'off by default');
  assert.equal(ownerUatAllows(ok, env, now + 3600_001), false, 'expired');
  assert.equal(ownerUatAllows(ok, { ...env, OWNER_UAT_EXPIRES: new Date(now + 48 * 3600_000).toISOString() }, now), false, 'windows over 24 hours are refused');
});

test('public checkout stays paused, including with a wrong code', async () => {
  const saved = { ...process.env };
  Object.assign(process.env, env, { STOREFRONT_SALES_ENABLED: 'false' });
  try {
    for (const ownerUatCode of [undefined, 'b'.repeat(48)]) {
      const r = await handleCreateOrder({ sku: ok.sku, customerEmail: env.OWNER_UAT_EMAIL, customerName: 'X' }, { ownerUatCode });
      assert.equal(r.code, 'SALES_PAUSED');
    }
    const other = await handleCreateOrder({ sku: ok.sku, customerEmail: 'public@example.test', customerName: 'X' }, { ownerUatCode: code });
    assert.equal(other.code, 'SALES_PAUSED');
  } finally { process.env = saved; }
});

test('the code travels only in a request header, never in a URL', () => {
  const page = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(page, /'X-Peregrine-Owner-Uat'/);
  assert.doesNotMatch(page + readFileSync(new URL('../public/owner-uat.html', import.meta.url), 'utf8'), /[?&](uat|code)=/i);
  assert.match(readFileSync(new URL('../netlify/functions/order-create.ts', import.meta.url), 'utf8'), /x-peregrine-owner-uat/);
});
