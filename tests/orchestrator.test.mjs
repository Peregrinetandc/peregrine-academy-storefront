import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { executeOrderProvisioning, retryOrderProvisioning } from '../src/lib/provisioning/orchestrator.ts';

describe('Provisioning Orchestrator & Multi-Product Fulfillment', () => {
  function createSampleBundleOrder() {
    const items = [
      {
        id: 'item-1',
        sku: 'SKU_LMS_SPOKEN_ARABIC',
        name: 'Spoken Emirati Arabic Masterclass',
        targetPlatform: 'LMS',
        unitPriceInr: 1499,
        quantity: 1,
        provisioningStatus: 'pending',
        retryCount: 0
      },
      {
        id: 'item-2',
        sku: 'SKU_BOOK_KHALIJI_STORIES',
        name: 'Khaliji Arabic Through Stories',
        targetPlatform: 'BOOK_READER',
        unitPriceInr: 499,
        quantity: 1,
        provisioningStatus: 'pending',
        retryCount: 0
      }
    ];

    return {
      id: 'ord_bundle_test_01',
      orderNumber: 'PRGN-20261026-BNDL',
      customerEmail: 'student@example.com',
      customerName: 'Fatima Al-Nuaimi',
      sku: 'SKU_BUNDLE_ALL_IN_ONE',
      items,
      amountInr: 1998,
      currency: 'INR',
      status: 'paid',
      createdAt: new Date().toISOString(),
      paymentVerifiedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
  }

  test('Reader and LMS bundle entitlements provision successfully -> Order becomes fulfilled', async () => {
    const order = createSampleBundleOrder();
    const result = await executeOrderProvisioning(order, { simulate: true });

    assert.equal(result.allSucceeded, true);
    assert.equal(result.provisionedCount, 2);
    assert.equal(result.failedCount, 0);
    assert.equal(result.order.status, 'fulfilled');

    // Verify all items are granted
    for (const item of result.order.items) {
      assert.equal(item.provisioningStatus, 'granted');
      assert.ok(item.accessGrantedAt);
      if (item.targetPlatform === 'BOOK_READER') {
        assert.ok(item.claimToken);
        assert.ok(item.claimUrl);
      }
      if (item.targetPlatform === 'LMS') {
        assert.ok(item.externalRefId);
      }
    }
  });

  test('Idempotency: Re-running fulfilled order returns immediately without duplicate work', async () => {
    const order = createSampleBundleOrder();
    const firstRun = await executeOrderProvisioning(order, { simulate: true });
    assert.equal(firstRun.order.status, 'fulfilled');

    const secondRun = await executeOrderProvisioning(firstRun.order, { simulate: true });
    assert.equal(secondRun.allSucceeded, true);
    assert.equal(secondRun.order.status, 'fulfilled');
    // retry count should not increment on skipped items
    assert.equal(secondRun.order.items[0].retryCount, 1);
  });

  test('Failed LMS enrollment marks order as partially_provisioned without false success', async () => {
    const order = createSampleBundleOrder();
    const originalFetch = globalThis.fetch;

    globalThis.fetch = async (url) => {
      if (url.toString().includes('/api/bundles/enroll')) {
        return {
          ok: false,
          status: 404,
          text: async () => 'Not Found: LMS endpoint pending deployment'
        };
      }
      if (url.toString().includes('/api/bundle?action=grant')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, entitlement_id: 'reader_fixture', status: 'pending' })
        };
      }
      return originalFetch(url);
    };

    try {
      const result = await executeOrderProvisioning(order, {
        lmsApiUrl: 'https://learn.peregrineacademy.in',
        lmsApiKey: 'test_lms_key_secret',
        handoffSecret: 'test_handoff_secret_min_32_characters_long',
        simulate: false
      });

      assert.equal(result.allSucceeded, false);
      assert.equal(result.order.status, 'partially_provisioned');
      assert.equal(result.failedCount, 1);
      assert.equal(result.provisionedCount, 1);

      const lmsItem = result.order.items.find(i => i.targetPlatform === 'LMS');
      assert.equal(lmsItem.provisioningStatus, 'failed');
      assert.match(lmsItem.lastError, /HTTP 404/);
      assert.equal(lmsItem.externalRefId, undefined);

      const bookItem = result.order.items.find(i => i.targetPlatform === 'BOOK_READER');
      assert.equal(bookItem.provisioningStatus, 'granted');

    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('Retrying partially_provisioned order succeeds when LMS recovers without re-granting other items', async () => {
    const order = createSampleBundleOrder();
    const originalFetch = globalThis.fetch;

    // Step 1: Initial failure on LMS
    globalThis.fetch = async (url) => {
      if (url.toString().includes('/api/bundle?action=grant')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, entitlement_id: 'reader_fixture', status: 'pending' }) };
      }
      return { ok: false, status: 503, text: async () => 'Service Temporarily Unavailable' };
    };

    let failedResult;
    try {
      failedResult = await executeOrderProvisioning(order, {
        lmsApiUrl: 'https://learn.peregrineacademy.in',
        lmsApiKey: 'test_lms_key_secret',
        handoffSecret: 'test_handoff_secret_min_32_characters_long',
        simulate: false
      });
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert.equal(failedResult.order.status, 'partially_provisioned');
    const bookGrantedAt = failedResult.order.items.find(i => i.targetPlatform === 'BOOK_READER').accessGrantedAt;
    assert.ok(bookGrantedAt);

    // Step 2: Retry with recovered LMS
    globalThis.fetch = async (url) => {
      if (url.toString().includes('/api/bundles/enroll')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            enrollment_id: 'enr_recovered_99182',
            course_url: 'https://learn.peregrineacademy.in/courses/23c9297a-a4c2-4237-baa7-244646de1662',
            already_enrolled: false
          })
        };
      }
      if (url.toString().includes('/api/bundle?action=grant')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, entitlement_id: 'reader_fixture', status: 'pending' }) };
      }
      return originalFetch(url);
    };

    try {
      const retryResult = await retryOrderProvisioning(failedResult.order, {
        lmsApiUrl: 'https://learn.peregrineacademy.in',
        lmsApiKey: 'test_lms_key_secret',
        handoffSecret: 'test_handoff_secret_min_32_characters_long',
        simulate: false
      });

      assert.equal(retryResult.allSucceeded, true);
      assert.equal(retryResult.order.status, 'fulfilled');

      const lmsItem = retryResult.order.items.find(i => i.targetPlatform === 'LMS');
      assert.equal(lmsItem.provisioningStatus, 'granted');
      assert.equal(lmsItem.externalRefId, 'enr_recovered_99182');
      assert.equal(lmsItem.lastError, undefined);

      // Verify book and aias were preserved idempotently without modification
      const bookItemAfter = retryResult.order.items.find(i => i.targetPlatform === 'BOOK_READER');
      assert.equal(bookItemAfter.accessGrantedAt, bookGrantedAt);
      assert.equal(bookItemAfter.retryCount, 1); // retry count was not incremented again

    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('LMS reporting already_enrolled=true fulfills successfully without error or duplication', async () => {
    const order = createSampleBundleOrder();
    const originalFetch = globalThis.fetch;

    globalThis.fetch = async (url) => {
      if (url.toString().includes('/api/bundles/enroll')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            enrollment_id: 'enr_existing_prior_user',
            course_url: 'https://learn.peregrineacademy.in/courses/23c9297a-a4c2-4237-baa7-244646de1662',
            already_enrolled: true,
            message: 'Learner already enrolled in course'
          })
        };
      }
      if (url.toString().includes('/api/bundle?action=grant')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, entitlement_id: 'reader_fixture', status: 'pending' }) };
      }
      return originalFetch(url);
    };

    try {
      const result = await executeOrderProvisioning(order, {
        lmsApiUrl: 'https://learn.peregrineacademy.in',
        lmsApiKey: 'test_lms_key_secret',
        handoffSecret: 'test_handoff_secret_min_32_characters_long',
        simulate: false
      });

      assert.equal(result.allSucceeded, true, JSON.stringify(result));
      assert.equal(result.order.status, 'fulfilled');
      const lmsItem = result.order.items.find(i => i.targetPlatform === 'LMS');
      assert.equal(lmsItem.provisioningStatus, 'granted');
      assert.equal(lmsItem.externalRefId, 'enr_existing_prior_user');
      assert.equal(lmsItem.lastError, undefined);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
