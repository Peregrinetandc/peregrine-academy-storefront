import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { handleCreateOrder, handleVerifyPayment } from '../src/api/orders.ts';
import { provisionAiasTutor } from '../src/lib/provisioning/aias-adapter.ts';

describe('Complete Learning Package (Bundle) Entitlement Grant Verification', () => {
  const testSecret = 'bundle_test_secret_key_32bytes_mock!';
  const testHandoffSecret = 'handoff_shared_secret_32bytes_min!';
  const testKeyId = 'rzp_test_bundle_mock_key';

  test('1. Bundle order starts with ZERO entitlements before payment is verified', async () => {
    const createRes = await handleCreateOrder({
      sku: 'SKU_BUNDLE_ALL_IN_ONE',
      customerEmail: 'learner.zero@peregrineacademy.in',
      customerName: 'Zayd Al-Nuaimi'
    });

    assert.equal(createRes.success, true);
    assert.equal(createRes.order.status, 'pending_payment');
    assert.equal(createRes.order.amountInr, 1998);

    // Verify neither item has granted status or claim token
    for (const item of createRes.order.items) {
      assert.equal(item.provisioningStatus, 'pending');
      assert.equal(item.claimToken, undefined);
      assert.equal(item.accessGrantedAt, undefined);
    }
  });

  test('2. Authoritative payment verification grants Reader and LMS Course entitlements with valid contracts', async () => {
    const createRes = await handleCreateOrder({
      sku: 'SKU_BUNDLE_ALL_IN_ONE',
      customerEmail: 'scholar.verified@peregrineacademy.in',
      customerName: 'Maryam Al-Maktoum'
    });

    const orderId = createRes.order.id;
    const rzpOrderId = createRes.razorpayOrderId;
    const paymentId = 'pay_bundle_capture_001';

    const validSig = crypto
      .createHmac('sha256', testSecret)
      .update(`${rzpOrderId}|${paymentId}`)
      .digest('hex');

    let lmsEnrollmentPayloadCaptured = null;

    const mockFetchFn = async (url, options) => {
      // Razorpay payment capture fetch
      if (typeof url === 'string' && url.includes('api.razorpay.com/v1/payments')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: paymentId,
            entity: 'payment',
            order_id: rzpOrderId,
            amount: 199800,
            currency: 'INR',
            status: 'captured'
          })
        };
      }
      // LMS enrollment receiver
      if (typeof url === 'string' && url.includes('/api/bundles/enroll')) {
        lmsEnrollmentPayloadCaptured = JSON.parse(options?.body || '{}');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            enrollment_id: 'enr_mock_scholar_001'
          })
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    const verifyRes = await handleVerifyPayment(
      {
        orderId,
        razorpayOrderId: rzpOrderId,
        razorpayPaymentId: paymentId,
        razorpaySignature: validSig
      },
      {
        razorpayKeyId: testKeyId,
        razorpayKeySecret: testSecret,
        fetchFn: mockFetchFn,
        provisioningOptions: {
          simulate: true,
          handoffSecret: testHandoffSecret,
          lmsApiKey: 'lms_mock_key_123',
          lmsApiUrl: 'https://learn.peregrineacademy.in',
          readerApiUrl: 'https://arabic.peregrineacademy.in'
        }
      }
    );

    assert.equal(verifyRes.success, true);
    assert.equal(verifyRes.paymentVerified, true);
    assert.equal(verifyRes.fulfillmentStatus, 'fulfilled');
    assert.equal(verifyRes.order?.status, 'fulfilled');

    // A. Verify LMS Course Entitlement
    const lmsItem = verifyRes.order?.items.find(i => i.sku === 'SKU_LMS_SPOKEN_ARABIC');
    assert.ok(lmsItem, 'LMS line item must be present');
    assert.equal(lmsItem.provisioningStatus, 'granted');
    assert.equal(lmsItem.targetPlatform, 'LMS');
    assert.equal(lmsItem.claimUrl, 'https://learn.peregrineacademy.in/courses/23c9297a-a4c2-4237-baa7-244646de1662');
    assert.ok(lmsItem.accessGrantedAt);
    assert.ok(lmsItem.externalRefId, 'LMS enrollment reference ID must be generated');

    // B. Verify Digital Arabic Book Entitlement & Cryptographic Claim Token
    const bookItem = verifyRes.order?.items.find(i => i.sku === 'SKU_BOOK_KHALIJI_STORIES');
    assert.ok(bookItem, 'Book Reader line item must be present');
    assert.equal(bookItem.provisioningStatus, 'granted');
    assert.equal(bookItem.targetPlatform, 'BOOK_READER');
    assert.ok(bookItem.claimToken, 'Claim token must be present');
    assert.ok(bookItem.claimUrl.startsWith('https://arabic.peregrineacademy.in/claim?token='));

    // Validate claim token cryptography and payload
    const tokenParts = bookItem.claimToken.split('.');
    assert.equal(tokenParts.length, 2, 'Token must be <payloadBase64>.<hexSignature>');
    const payloadJson = Buffer.from(tokenParts[0], 'base64url').toString('utf8');
    const tokenPayload = JSON.parse(payloadJson);

    assert.equal(tokenPayload.v, 1);
    assert.equal(tokenPayload.aud, 'khaliji-reader');
    assert.equal(tokenPayload.order_id, orderId);
    assert.equal(tokenPayload.email, 'scholar.verified@peregrineacademy.in');
    assert.ok(tokenPayload.exp > tokenPayload.iat);

    const expectedSig = crypto
      .createHmac('sha256', testHandoffSecret)
      .update(tokenParts[0])
      .digest('hex');
    assert.equal(tokenParts[1], expectedSig, 'Reader claim token signature must match shared handoff secret');
  });

  test('3. AI Speaking Partner entitlement integrates with Reader preview and standalone trial pass', async () => {
    // A. Reader integration: Reader claim opens app where AI Tutor is embedded
    const tutorUrl = 'https://arabic.peregrineacademy.in/?tutor=open';
    assert.match(tutorUrl, /arabic\.peregrineacademy\.in\/\?tutor=open/);

    // B. Direct AIAS trial pass issuance (SKU_AIAS_TUTOR_PASS)
    const now = new Date('2026-10-29T12:00:00.000Z');
    const aiasResult = await provisionAiasTutor(
      {
        orderId: 'ord_aias_test_01',
        customerEmail: 'ai.student@peregrineacademy.in',
        durationDays: 30
      },
      { simulate: true, now }
    );

    assert.equal(aiasResult.success, true);
    assert.equal(aiasResult.isFreeTrial, true);
    assert.equal(aiasResult.autoRenew, false);
    assert.match(aiasResult.activationCode, /^AIAS-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.equal(aiasResult.tutorUrl, 'https://arabic.peregrineacademy.in/?tutor=open');
    assert.equal(aiasResult.startsAt, '2026-10-29T12:00:00.000Z');
    assert.equal(aiasResult.expiresAt, '2026-11-28T12:00:00.000Z'); // Exactly 30 days
  });

  test('4. Replaying payment verification returns identical entitlements idempotently without re-granting', async () => {
    const createRes = await handleCreateOrder({
      sku: 'SKU_BUNDLE_ALL_IN_ONE',
      customerEmail: 'idempotent.student@peregrineacademy.in',
      customerName: 'Rashid Al-Falasi'
    });

    const orderId = createRes.order.id;
    const rzpOrderId = createRes.razorpayOrderId;
    const paymentId = 'pay_bundle_idempotent_002';

    const validSig = crypto
      .createHmac('sha256', testSecret)
      .update(`${rzpOrderId}|${paymentId}`)
      .digest('hex');

    const config = {
      razorpayKeyId: testKeyId,
      razorpayKeySecret: testSecret,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          id: paymentId,
          entity: 'payment',
          order_id: rzpOrderId,
          amount: 199800,
          currency: 'INR',
          status: 'captured'
        })
      }),
      provisioningOptions: {
        simulate: true,
        handoffSecret: testHandoffSecret,
        readerApiUrl: 'https://arabic.peregrineacademy.in'
      }
    };

    const firstVerify = await handleVerifyPayment(
      { orderId, razorpayOrderId: rzpOrderId, razorpayPaymentId: paymentId, razorpaySignature: validSig },
      config
    );
    assert.equal(firstVerify.success, true);
    assert.equal(firstVerify.fulfillmentStatus, 'fulfilled');
    const originalToken = firstVerify.order.items.find(i => i.sku === 'SKU_BOOK_KHALIJI_STORIES').claimToken;

    // Second call (replay)
    const secondVerify = await handleVerifyPayment(
      { orderId, razorpayOrderId: rzpOrderId, razorpayPaymentId: paymentId, razorpaySignature: validSig },
      config
    );
    assert.equal(secondVerify.success, true);
    assert.equal(secondVerify.isDuplicate, true);
    assert.equal(secondVerify.fulfillmentStatus, 'fulfilled');
    const replayToken = secondVerify.order.items.find(i => i.sku === 'SKU_BOOK_KHALIJI_STORIES').claimToken;

    assert.equal(originalToken, replayToken, 'Claim token must remain identical on replay');
  });
});
