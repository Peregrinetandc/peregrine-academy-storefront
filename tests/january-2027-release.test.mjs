// The 1 January 2027 price release. Simulated only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PRODUCT_CATALOG } from '../src/config/products.ts';
import { automaticPublicOffer, resolvePromotion } from '../src/config/promotions.ts';
const START = new Date('2027-01-01T00:00:00+05:30');
test('approved prices: Reader ₹499, Course ₹1,499, Package ₹1,799', () => {
  assert.deepEqual(['SKU_BOOK_KHALIJI_STORIES', 'SKU_LMS_SPOKEN_ARABIC', 'SKU_BUNDLE_ALL_IN_ONE'].map((s) => Object.values(PRODUCT_CATALOG).find((p) => p.sku === s).priceInr), [499, 1499, 1799]);
});
test('no page shows the old Package price or the dollar price', () => {
  for (const f of fs.readdirSync('public', { recursive: true }).filter((f) => /\.(html|js)$/.test(f))) assert.doesNotMatch(fs.readFileSync(`public/${f}`, 'utf8'), /₹1,998|\$ ?9\.99|USD ?9/, f);
});
test('the year-end offer is over when these prices start', () => { for (const s of Object.values(PRODUCT_CATALOG).map((p) => p.sku)) assert.equal(automaticPublicOffer(s, START), null); });
test('founder override, 31 Dec 2026: the sale and the student offer have already ended', () => {
  const at = new Date('2026-12-31T07:30:01+05:30'), on = { WALD_OFFER_ENABLED: 'true', STUDENT_OFFER_ENABLED: 'true' };
  for (const s of Object.values(PRODUCT_CATALOG).map((p) => p.sku)) assert.equal(automaticPublicOffer(s, at, on), null);
  assert.equal(resolvePromotion('MESREADER130', 'SKU_BOOK_KHALIJI_STORIES', at, on).code, 'PROMO_EXPIRED');
});
