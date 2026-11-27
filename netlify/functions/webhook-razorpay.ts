import { handleRazorpayWebhook } from '../../src/api/orders.ts';
import { isAllowedStorefrontOrigin, storefrontCorsHeaders } from '../../src/lib/cors.ts';

export default async function handler(req: any, _context?: any) {
  if (req instanceof Request || (req && req.url && typeof req.text === 'function')) {
    const origin = req.headers.get('origin');
    const CORS_HEADERS = storefrontCorsHeaders(origin);
    if (origin && !isAllowedStorefrontOrigin(origin)) return new Response(JSON.stringify({ error: 'Origin is not allowed.' }), { status: 403, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (req.method !== 'POST') return new Response(JSON.stringify({ error: 'Method Not Allowed' }), { status: 405, headers: CORS_HEADERS });

    try {
      const rawBody = await req.text();
      const signature = req.headers.get('x-razorpay-signature') || '';
      const result = await handleRazorpayWebhook(rawBody, signature, {
        webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET
      });
      return new Response(JSON.stringify(result), {
        status: result.success ? 200 : 400,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    } catch (err: any) {
      return new Response(JSON.stringify({ success: false, error: 'Internal error' }), {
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

  try {
    const rawBody = req.isBase64Encoded 
      ? Buffer.from(req.body, 'base64').toString('utf8')
      : (req.body || '');
    const signature = req.headers['x-razorpay-signature'] || req.headers['X-Razorpay-Signature'] || '';
    const result = await handleRazorpayWebhook(rawBody, signature, {
      webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET
    });
    return {
      statusCode: result.success ? 200 : 400,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify(result)
    };
  } catch (err: any) {
    return {
      statusCode: 500,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ success: false, error: 'Internal error' })
    };
  }
}

export { handler };
