import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { reportVerifiedPurchase, isPrivateOfferOrder } from '../src/lib/conversions.ts';

const KEYS = ['META_PIXEL_ID', 'META_CAPI_ACCESS_TOKEN', 'META_CAPI_TEST_EVENT_CODE'];

async function withCapiEnv(fn) {
  const prev = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  process.env.META_PIXEL_ID = '1';
  process.env.META_CAPI_ACCESS_TOKEN = 'x';
  process.env.META_CAPI_TEST_EVENT_CODE = 'TEST123'; // lets a non-production run send (test events only)
  try {
    return await fn();
  } finally {
    for (const k of KEYS) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

function paidOrder(metadata) {
  return { status: 'fulfilled', razorpayPaymentId: 'pay_x', amountInr: 249, currency: 'INR', orderNumber: 'PRGN-77', sku: 'SKU_BOOK_KHALIJI_STORIES', customerEmail: 'a@b.c', items: [], metadata };
}

describe('offer purchases and Meta Conversions API', () => {
  test('private student link stays private; public WALD offer and plain orders are not private', () => {
    assert.equal(isPrivateOfferOrder({ metadata: { promotion: { campaign: 'MES_STUDENT_DEC2026' } } }), true);
    assert.equal(isPrivateOfferOrder({ metadata: { promotion: { campaign: 'WALD_XMAS_2026' } } }), false);
    assert.equal(isPrivateOfferOrder({ metadata: { promotion: { campaign: 'SOMETHING_UNKNOWN' } } }), true, 'unknown campaigns fail closed');
    assert.equal(isPrivateOfferOrder({ metadata: {} }), false);
  });

  test('a consented WALD offer purchase is reported to Meta', async () => {
    let calls = 0;
    const out = await withCapiEnv(() => reportVerifiedPurchase(
      paidOrder({ promotion: { campaign: 'WALD_XMAS_2026', code: 'WALD2026' }, attribution: { consent: 'granted', utm_source: 'facebook' } }),
      { fetchFn: async () => { calls += 1; return { ok: true, status: 200 }; } }
    ));
    assert.equal(out.sent, true);
    assert.equal(calls, 1);
  });

  test('a WALD offer purchase without consent is still not reported', async () => {
    const out = await withCapiEnv(() => reportVerifiedPurchase(
      paidOrder({ promotion: { campaign: 'WALD_XMAS_2026' }, attribution: { consent: 'denied' } }),
      { fetchFn: async () => { throw new Error('must not call Meta'); } }
    ));
    assert.equal(out.sent, false);
    assert.equal(out.reason, 'consent_denied');
  });
});
