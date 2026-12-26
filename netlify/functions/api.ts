/**
 * Netlify Serverless API Function Handler
 * Supports both Netlify Functions V2 (standard Web Request/Response)
 * and Netlify Functions V1 (event, context) interfaces.
 */

import { liveUnavailableSkus } from '../../src/lib/provisioning/lms-health.ts';
import crypto from 'node:crypto';
import { handleCreateOrder, handleVerifyPayment, handleRazorpayWebhook, handleResendAccess, RECOVERY_UNAVAILABLE_MESSAGE, handleAdminRetry, handleAdminReconcilePending, liveStorefrontStatus } from '../../src/api/orders.ts';
import { isAllowedStorefrontOrigin, storefrontCorsHeaders } from '../../src/lib/cors.ts';
import { publicOfferStatus } from '../../src/config/promotions.ts';

function generateSupportRef(): string {
  return `PRGN-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

async function handleStandardRequest(req: Request): Promise<Response> {
  const origin = req.headers.get('origin');
  const CORS_HEADERS = storefrontCorsHeaders(origin);
  if (origin && !isAllowedStorefrontOrigin(origin)) {
    return new Response(JSON.stringify({ error: 'Origin is not allowed.' }), {
      status: 403,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
    });
  }
  const url = new URL(req.url);
  const pathname = url.pathname.replace(/^\/\.netlify\/functions\/api/, '/api');

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  // POST /api/order/create
  if (req.method === 'POST' && pathname === '/api/order/create') {
    const supportRef = generateSupportRef();
    try {
      const body = await req.json();
      const result = await handleCreateOrder(body, {
        userAgent: req.headers.get('user-agent'),
        razorpayKeyId: process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID,
        razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET
      });
      if (!result.success) {
        console.error(`[Storefront Diagnostic ${supportRef}] /api/order/create notice:`, result.error);
        return new Response(JSON.stringify({ ...result, supportRef }), {
          status: result.code === 'CHECKOUT_UNAVAILABLE' ? 503 : 400,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    } catch (err: any) {
      console.error(`[Storefront Diagnostic ${supportRef}] /api/order/create exception:`, err.message);
      return new Response(JSON.stringify({ success: false, error: 'Internal error. Please contact support and quote this reference.', supportRef }), {
        status: 500,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    }
  }

  // GET /api/offer?offer=... (public): live offer prices for landing pages; inactive offers reveal nothing
  if (req.method === 'GET' && pathname === '/api/offer') {
    return new Response(JSON.stringify(publicOfferStatus(url.searchParams.get('offer'), undefined, undefined, await liveUnavailableSkus())), { status: 200, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  }

  // GET /api/storefront/status (public): lets the page show the sales-paused notice
  if (req.method === 'GET' && pathname === '/api/storefront/status') {
    return new Response(JSON.stringify(await liveStorefrontStatus()), { status: 200, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  }

  // POST /api/admin/reconcile-pending (support only; ADMIN_API_TOKEN)
  if (req.method === 'POST' && pathname === '/api/admin/reconcile-pending') {
    const r = await handleAdminReconcilePending(req.headers.get('authorization')).catch(() => ({ status: 500, body: { success: false, error: 'Internal error' } }));
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  }

  // POST /api/admin/retry (support only; ADMIN_API_TOKEN)
  if (req.method === 'POST' && pathname === '/api/admin/retry') {
    const body = await req.json().catch(() => ({}));
    const r = await handleAdminRetry(req.headers.get('authorization'), body).catch(() => ({ status: 500, body: { success: false, error: 'Internal error' } }));
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  }

  // POST /api/order/resend-access (generic response; never reveals whether orders exist)
  if (req.method === 'POST' && pathname === '/api/order/resend-access') {
    try {
      const body = await req.json().catch(() => ({}));
      const result = await handleResendAccess({ email: body?.email });
      return new Response(JSON.stringify(result), { status: result.success ? 200 : 503, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } });
    } catch (err: any) {
      console.error('[Storefront Diagnostic] /api/order/resend-access exception:', err?.name || 'Error');
      return new Response(JSON.stringify({ success: false, code: 'RECOVERY_UNAVAILABLE', message: RECOVERY_UNAVAILABLE_MESSAGE }), { status: 503, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } });
    }
  }

  // POST /api/order/verify
  if (req.method === 'POST' && pathname === '/api/order/verify') {
    const supportRef = generateSupportRef();
    try {
      const body = await req.json();
      const result = await handleVerifyPayment(
        {
          orderId: body.orderId,
          razorpayOrderId: body.razorpayOrderId,
          razorpayPaymentId: body.razorpayPaymentId,
          razorpaySignature: body.razorpaySignature,
          consent: typeof body.consent === "string" ? body.consent : undefined
        },
        {
          razorpayKeyId: process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID,
          razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET
        }
      );
      if (!result.success) {
        console.error(`[Storefront Diagnostic ${supportRef}] /api/order/verify notice:`, result.error);
        return new Response(JSON.stringify({ ...result, supportRef }), {
          status: 400,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    } catch (err: any) {
      console.error(`[Storefront Diagnostic ${supportRef}] /api/order/verify exception:`, err.message);
      return new Response(JSON.stringify({ success: false, error: 'Internal error. Please contact support and quote this reference.', supportRef }), {
        status: 500,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    }
  }

  // POST /api/webhook/razorpay
  if (req.method === 'POST' && pathname === '/api/webhook/razorpay') {
    const supportRef = generateSupportRef();
    try {
      const rawBody = await req.text();
      const signature = req.headers.get('x-razorpay-signature') || '';
      const result = await handleRazorpayWebhook(rawBody, signature, {
        webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET
      });
      if (!result.success) {
        console.error(`[Storefront Diagnostic ${supportRef}] /api/webhook/razorpay notice:`, result.error);
        return new Response(JSON.stringify({ ...result, supportRef }), {
          status: 400,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    } catch (err: any) {
      console.error(`[Storefront Diagnostic ${supportRef}] /api/webhook/razorpay exception:`, err.message);
      return new Response(JSON.stringify({ success: false, error: 'Internal error. Please contact support and quote this reference.', supportRef }), {
        status: 500,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    }
  }

  return new Response(JSON.stringify({ error: 'Endpoint Not Found' }), {
    status: 404,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
  });
}

async function handleEventRequest(event: any, _context: any) {
  const origin = event.headers?.origin || event.headers?.Origin || null;
  const CORS_HEADERS = storefrontCorsHeaders(origin);
  if (origin && !isAllowedStorefrontOrigin(origin)) {
    return {
      statusCode: 403,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: 'Origin is not allowed.' })
    };
  }
  const pathname = (event.path || '').replace(/^\/\.netlify\/functions\/api/, '/api');

  if (event.httpMethod === 'OPTIONS') {
    return {
      statusCode: 204,
      headers: CORS_HEADERS,
      body: ''
    };
  }

  // GET /api/offer?offer=... — the legacy (runtime v1) handler is the one Netlify runs for this function.
  if (event.httpMethod === 'GET' && pathname === '/api/offer') {
    const offerCode = event.queryStringParameters?.offer ?? new URL(event.rawUrl || 'http://x/').searchParams.get('offer');
    return { statusCode: 200, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(publicOfferStatus(offerCode, undefined, undefined, await liveUnavailableSkus())) };
  }

  if (event.httpMethod === 'GET' && pathname === '/api/storefront/status') {
    return { statusCode: 200, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(await liveStorefrontStatus()) };
  }

  if (event.httpMethod === 'POST' && pathname === '/api/order/create') {
    const supportRef = generateSupportRef();
    try {
      const payload = JSON.parse(event.body || '{}');
      const result = await handleCreateOrder(payload, {
        userAgent: event.headers?.['user-agent'] || null,
        razorpayKeyId: process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID,
        razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET
      });
      if (!result.success) {
        console.error(`[Storefront Diagnostic ${supportRef}] /api/order/create notice:`, result.error);
        return {
          statusCode: 400,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...result, supportRef })
        };
      }
      return {
        statusCode: 200,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify(result)
      };
    } catch (err: any) {
      console.error(`[Storefront Diagnostic ${supportRef}] /api/order/create exception:`, err.message);
      return {
        statusCode: 500,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ success: false, error: 'Internal error. Please contact support and quote this reference.', supportRef })
      };
    }
  }

  // Support routes (ADMIN_API_TOKEN). Production runs this handler, so they must exist here too.
  if (event.httpMethod === 'POST' && (pathname === '/api/admin/reconcile-pending' || pathname === '/api/admin/retry')) {
    const auth = event.headers?.authorization || event.headers?.Authorization || null;
    let body: any = {};
    try { body = JSON.parse(event.body || '{}'); } catch { body = {}; }
    const r = await (pathname === '/api/admin/retry' ? handleAdminRetry(auth, body) : handleAdminReconcilePending(auth))
      .catch(() => ({ status: 500, body: { success: false, error: 'Internal error' } }));
    return { statusCode: r.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(r.body) };
  }

  if (event.httpMethod === 'POST' && pathname === '/api/order/resend-access') {
    let email: string | undefined;
    try { email = JSON.parse(event.body || '{}')?.email; } catch { email = undefined; }
    const result = await handleResendAccess({ email }).catch(() => ({ success: false, code: 'RECOVERY_UNAVAILABLE', message: RECOVERY_UNAVAILABLE_MESSAGE }));
    return { statusCode: result.success ? 200 : 503, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }, body: JSON.stringify(result) };
  }

  if (event.httpMethod === 'POST' && pathname === '/api/order/verify') {
    const supportRef = generateSupportRef();
    try {
      const payload = JSON.parse(event.body || '{}');
      const result = await handleVerifyPayment(
        {
          orderId: payload.orderId,
          razorpayOrderId: payload.razorpayOrderId,
          razorpayPaymentId: payload.razorpayPaymentId,
          razorpaySignature: payload.razorpaySignature,
          consent: typeof payload.consent === "string" ? payload.consent : undefined
        },
        {
          razorpayKeyId: process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID,
          razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET
        }
      );
      if (!result.success) {
        console.error(`[Storefront Diagnostic ${supportRef}] /api/order/verify notice:`, result.error);
        return {
          statusCode: 400,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...result, supportRef })
        };
      }
      return {
        statusCode: 200,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify(result)
      };
    } catch (err: any) {
      console.error(`[Storefront Diagnostic ${supportRef}] /api/order/verify exception:`, err.message);
      return {
        statusCode: 500,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ success: false, error: 'Internal error. Please contact support and quote this reference.', supportRef })
      };
    }
  }

  if (event.httpMethod === 'POST' && pathname === '/api/webhook/razorpay') {
    const supportRef = generateSupportRef();
    try {
      const rawBody = event.isBase64Encoded 
        ? Buffer.from(event.body, 'base64').toString('utf8')
        : (event.body || '');
      const signature = event.headers['x-razorpay-signature'] || event.headers['X-Razorpay-Signature'] || '';
      const result = await handleRazorpayWebhook(rawBody, signature, {
        webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET
      });
      if (!result.success) {
        console.error(`[Storefront Diagnostic ${supportRef}] /api/webhook/razorpay notice:`, result.error);
        return {
          statusCode: 400,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...result, supportRef })
        };
      }
      return {
        statusCode: 200,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify(result)
      };
    } catch (err: any) {
      console.error(`[Storefront Diagnostic ${supportRef}] /api/webhook/razorpay exception:`, err.message);
      return {
        statusCode: 500,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ success: false, error: 'Internal error. Please contact support and quote this reference.', supportRef })
      };
    }
  }

  return {
    statusCode: 404,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    body: JSON.stringify({ error: 'Endpoint Not Found' })
  };
}

export default async function (req: any, context: any) {
  if (req instanceof Request || (req && req.url && typeof req.text === 'function')) {
    return handleStandardRequest(req);
  }
  return handleEventRequest(req, context);
}

export const handler = handleEventRequest;

export const config = {
  path: ['/api/*', '/.netlify/functions/api/*']
};
