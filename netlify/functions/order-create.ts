import { handleCreateOrder } from '../../src/api/orders.ts';
import crypto from 'node:crypto';
import { isAllowedStorefrontOrigin, storefrontCorsHeaders } from '../../src/lib/cors.ts';

function generateSupportRef(): string {
  return `PRGN-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

export default async function handler(req: any, _context?: any) {
  if (req instanceof Request || (req && req.url && typeof req.text === 'function')) {
    const origin = req.headers.get('origin');
    const CORS_HEADERS = storefrontCorsHeaders(origin);
    if (origin && !isAllowedStorefrontOrigin(origin)) return new Response(JSON.stringify({ error: 'Origin is not allowed.' }), { status: 403, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (req.method !== 'POST') return new Response(JSON.stringify({ error: 'Method Not Allowed' }), { status: 405, headers: CORS_HEADERS });

    const supportRef = generateSupportRef();
    try {
      const body = await req.json();
      const result = await handleCreateOrder(body, {
        ownerUatCode: req.headers.get('x-peregrine-owner-uat'),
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
      return new Response(JSON.stringify({ success: false, error: 'Checkout is temporarily unavailable. You have not been charged. Please try again in a few minutes.', supportRef }), {
        status: 500,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    }
  }

  // Netlify V1 event interface fallback
  const origin = req.headers?.origin || req.headers?.Origin || null;
  const CORS_HEADERS = storefrontCorsHeaders(origin);
  if (origin && !isAllowedStorefrontOrigin(origin)) return { statusCode: 403, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Origin is not allowed.' }) };
  if (req.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS_HEADERS, body: '' };
  if (req.httpMethod !== 'POST') return { statusCode: 405, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Method Not Allowed' }) };

  const supportRef = generateSupportRef();
  try {
    const payload = JSON.parse(req.body || '{}');
    const result = await handleCreateOrder(payload, {
      ownerUatCode: req.headers?.['x-peregrine-owner-uat'] || null,
      userAgent: req.headers?.['user-agent'] || null,
      razorpayKeyId: process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID,
      razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET
    });
    if (!result.success) {
      console.error(`[Storefront Diagnostic ${supportRef}] /api/order/create notice:`, result.error);
      return {
        statusCode: result.code === 'CHECKOUT_UNAVAILABLE' ? 503 : 400,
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
      body: JSON.stringify({ success: false, error: 'Checkout is temporarily unavailable. You have not been charged. Please try again in a few minutes.', supportRef })
    };
  }
}

export { handler };
