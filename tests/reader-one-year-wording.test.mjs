// Every new order = one year for the Reader, alone or in the Package. Earlier orders keep lifetime access. Simulated only: no gateway, LMS, Reader or customer is contacted.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { PRODUCT_CATALOG, readerAccessTerms, readerAccessExpiresAt } from '../src/config/products.ts';
import { automaticPublicOffer } from '../src/config/promotions.ts';
import { handleCreateOrder, setOrderRepositoryForTesting } from '../src/api/orders.ts';
import { LocalOrderRepository } from '../src/lib/storage/order-repository.ts';
import { findOwnershipConflict } from '../src/lib/payment-ledger.ts';
import { buildOrderEmail } from '../src/lib/email.ts';

const READER = 'SKU_BOOK_KHALIJI_STORIES', COURSE = 'SKU_LMS_SPOKEN_ARABIC', BUNDLE = 'SKU_BUNDLE_ALL_IN_ONE';
const order = (sku, createdAt, metadata) => ({ id: 'x', orderNumber: 'PRGN-T', customerEmail: 'a@example.com', customerName: 'A', sku, amountInr: 249.5, currency: 'INR', status: 'fulfilled', createdAt, updatedAt: createdAt, paymentVerifiedAt: createdAt, metadata,
  items: [{ id: 'i', sku: READER, name: 'Reader', targetPlatform: 'BOOK_READER', unitPriceInr: 249.5, quantity: 1, provisioningStatus: 'granted', claimUrl: 'https://arabic.peregrineacademy.in/claim?t=x', retryCount: 0 }] });

test('prices, the 50% offer and its end are unchanged', () => {
  assert.deepEqual([PRODUCT_CATALOG.BOOK_READER.priceInr, PRODUCT_CATALOG.LMS_COURSE.priceInr, PRODUCT_CATALOG.ALL_IN_ONE_BUNDLE.priceInr], [499, 1499, 1998]);
  const on = { WALD_OFFER_ENABLED: 'true' };
  const price = (sku, at) => automaticPublicOffer(sku, new Date(at), on)?.payableInr ?? 'regular';
  for (const at of ['2026-12-25T17:00:00+05:30', '2026-12-31T23:59:59.999+05:30']) assert.deepEqual([READER, COURSE, BUNDLE].map((s) => price(s, at)), [249.5, 749.5, 999]);
  assert.deepEqual([READER, COURSE, BUNDLE].map((s) => price(s, '2027-01-01T00:00:00+05:30')), ['regular', 'regular', 'regular']);
});

test('new orders record one-year terms for the Reader, alone and in the Package', async () => {
  assert.equal(readerAccessTerms(), 'one_year');
  for (const [sku, want] of [[READER, 'one_year'], [BUNDLE, 'one_year'], [COURSE, undefined]]) {
    setOrderRepositoryForTesting(new LocalOrderRepository());
    try {
      const r = await handleCreateOrder({ sku, customerEmail: `t${Math.random()}@example.com`, customerName: 'T' });
      assert.equal(r.success, true, r.error); assert.equal(r.order.metadata.readerAccess, want);
    } finally { setOrderRepositoryForTesting(null); }
  }
});

test('the browser cannot choose the terms', async () => {
  setOrderRepositoryForTesting(new LocalOrderRepository());
  try {
    const r = await handleCreateOrder({ sku: READER, customerEmail: 'z@example.com', customerName: 'T', metadata: { readerAccess: 'lifetime' } });
    assert.equal(r.order.metadata.readerAccess, 'one_year');
  } finally { setOrderRepositoryForTesting(null); }
});

test('earlier customers and unpaid orders created earlier keep lifetime access', () => {
  for (const metadata of [undefined, {}, { readerAccess: 'lifetime' }]) assert.equal(readerAccessExpiresAt(order(READER, '2026-12-20T10:00:00Z', metadata)), undefined);
  const old = order(READER, '2026-12-20T10:00:00Z', {});
  assert.equal(findOwnershipConflict([old], ['BOOK_READER'], READER, new Date('2035-01-01')).kind, 'owned');
  assert.match(buildOrderEmail(old).text, /the access period your order was sold with/); assert.doesNotMatch(buildOrderEmail(old).text, /lifetime|access until/i);
});

test('a one-year order states its end date by email and can be bought again only after it ends', () => {
  for (const sku of [READER, BUNDLE]) {
  const o = order(sku, '2026-12-20T10:00:00.000Z', { readerAccess: 'one_year' });
  assert.equal(readerAccessExpiresAt(o), '2027-12-20T10:00:00.000Z');
  for (const part of ['text', 'html']) { assert.match(buildOrderEmail(o)[part], /access until 20 December 2027/); assert.doesNotMatch(buildOrderEmail(o)[part], /lifetime/i); }
  assert.equal(findOwnershipConflict([o], ['BOOK_READER'], READER, new Date('2027-12-01')).kind, 'owned');
  assert.equal(findOwnershipConflict([o], ['BOOK_READER'], READER, new Date('2028-02-01')).kind, 'none');
  }
});

test('no customer-facing page or catalogue text says lifetime', () => {
  const files = execFileSync('git', ['ls-files', 'public', 'src'], { encoding: 'utf8' }).trim().split('\n').filter((f) => /\.(html|js|ts|json|txt|xml|webmanifest)$/.test(f));
  assert.ok(files.length > 20);
  for (const f of files.filter((f) => f.startsWith('public/'))) {
    assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /life-?time|ലൈഫ്/i, f);
  }
});

test('the catalogue never says lifetime', () => assert.doesNotMatch(JSON.stringify(PRODUCT_CATALOG), /life-?time/i));
