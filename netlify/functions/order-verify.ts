import { handleVerifyPayment } from '../../src/api/orders.ts';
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
      return new Response(JSON.stringify({ success: false, error: 'We could not confirm your payment yet. If money was debited, do not pay again. Contact support with this reference.', supportRef }), {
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
      body: JSON.stringify({ success: false, error: 'We could not confirm your payment yet. If money was debited, do not pay again. Contact support with this reference.', supportRef })
    };
  }
}

export { handler };
