// The 1 January 2027 price release. Simulated only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { PRODUCT_CATALOG } from '../src/config/products.ts';
import { automaticPublicOffer } from '../src/config/promotions.ts';
const START = new Date('2027-01-01T00:00:00+05:30');
test('approved prices: Reader ₹499, Course ₹1,499, Package ₹1,799', () => {
  assert.deepEqual(['SKU_BOOK_KHALIJI_STORIES', 'SKU_LMS_SPOKEN_ARABIC', 'SKU_BUNDLE_ALL_IN_ONE'].map((s) => Object.values(PRODUCT_CATALOG).find((p) => p.sku === s).priceInr), [499, 1499, 1799]);
});
test('no page shows the old Package price or the dollar price', () => {
  for (const f of fs.readdirSync('public', { recursive: true }).filter((f) => /\.(html|js)$/.test(f))) assert.doesNotMatch(fs.readFileSync(`public/${f}`, 'utf8'), /₹1,998|\$ ?9\.99|USD ?9/, f);
});
test('the year-end offer is over when these prices start', () => { for (const s of Object.values(PRODUCT_CATALOG).map((p) => p.sku)) assert.equal(automaticPublicOffer(s, START), null); });
test('a production build is refused before 1 January 2027, 12:00 AM IST', { skip: Date.now() >= START.getTime() }, () => {
  assert.throws(() => execFileSync(process.execPath, ['build.js'], { env: { ...process.env, JAN_2027_BUILD_TEST: '', CONTEXT: 'production' }, stdio: 'pipe' }), /1 January 2027/);
});
