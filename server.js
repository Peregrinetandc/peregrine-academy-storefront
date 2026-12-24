/**
 * Peregrine Academy Storefront Local Development Server
 * Built with native Node.js HTTP (Zero external dependencies)
 */

import { liveUnavailableSkus } from './src/lib/provisioning/lms-health.ts';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleCreateOrder, handleVerifyPayment, handleRazorpayWebhook, handleResendAccess, RECOVERY_UNAVAILABLE_MESSAGE, liveStorefrontStatus } from './src/api/orders.ts';
import { publicOfferStatus } from './src/config/promotions.ts';

const modulePath = fileURLToPath(import.meta.url);
const moduleDir = path.dirname(modulePath);
const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(moduleDir, 'public');

// Optional lightweight local .env loader
const envPath = path.join(moduleDir, '.env');
if (fs.existsSync(envPath)) {
  const envContent = fs.readFileSync(envPath, 'utf8');
  for (const line of envContent.split('\n')) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#') && trimmed.includes('=')) {
      const idx = trimmed.indexOf('=');
      const key = trimmed.slice(0, idx).trim();
      const val = trimmed.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
      if (!process.env[key]) {
        process.env[key] = val;
      }
    }
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host}`);

  // CORS headers for local testing
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Razorpay-Signature');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/offer') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(publicOfferStatus(url.searchParams.get('offer'), undefined, undefined, await liveUnavailableSkus())));
    return;
  }

  // API Route: public storefront status (sales paused notice)
  if (req.method === 'GET' && url.pathname === '/api/storefront/status') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(await liveStorefrontStatus()));
    return;
  }

  // API Route: Create Order
  if (req.method === 'POST' && url.pathname === '/api/order/create') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const result = await handleCreateOrder(payload, {
          razorpayKeyId: process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID,
          razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET
        });
        res.writeHead(result.success ? 200 : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Checkout is temporarily unavailable. You have not been charged. Please try again in a few minutes.' }));
      }
    });
    return;
  }

  // API Route: Access recovery (generic response)
  if (req.method === 'POST' && url.pathname === '/api/order/resend-access') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      let email;
      try { email = JSON.parse(body || '{}').email; } catch { email = undefined; }
      const result = await handleResendAccess({ email }).catch(() => ({ success: false, code: 'RECOVERY_UNAVAILABLE', message: RECOVERY_UNAVAILABLE_MESSAGE }));
      res.writeHead(result.success ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    });
    return;
  }

  // API Route: Verify Payment (Client checkout callback)
  if (req.method === 'POST' && url.pathname === '/api/order/verify') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        // SECURITY: Never pass { simulate: true } based on client payload.
        // Requires real signature verification with server secret.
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
        res.writeHead(result.success ? 200 : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'We could not confirm your payment yet. If money was debited, do not pay again. Contact support with this reference.' }));
      }
    });
    return;
  }

  // API Route: Razorpay Webhook Receiver
  if (req.method === 'POST' && url.pathname === '/api/webhook/razorpay') {
    let rawBody = '';
    req.on('data', chunk => { rawBody += chunk; });
    req.on('end', async () => {
      try {
        const signature = req.headers['x-razorpay-signature'] || '';
        const result = await handleRazorpayWebhook(rawBody, signature, {
          webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET
        });
        res.writeHead(result.success ? 200 : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Internal error' }));
      }
    });
    return;
  }

  // Static File Serving
  let filePath = path.join(PUBLIC_DIR, url.pathname === '/' ? 'index.html' : url.pathname);

  // Check if directory has an index.html
  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    const dirIndex = path.join(filePath, 'index.html');
    if (fs.existsSync(dirIndex)) {
      filePath = dirIndex;
    }
  }

  // Check if clean URL matches an .html file
  if (!fs.existsSync(filePath) && !path.extname(url.pathname)) {
    const cleanHtml = path.join(PUBLIC_DIR, `${url.pathname}.html`);
    if (fs.existsSync(cleanHtml)) {
      filePath = cleanHtml;
    }
  }

  if (!fs.existsSync(filePath)) {
    if (path.extname(url.pathname)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }
    filePath = path.join(PUBLIC_DIR, 'index.html');
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    let contentType = 'text/html';
    if (ext === '.js') contentType = 'text/javascript';
    else if (ext === '.css') contentType = 'text/css';
    else if (ext === '.json') contentType = 'application/json';
    else if (ext === '.svg') contentType = 'image/svg+xml';
    else if (ext === '.png') contentType = 'image/png';
    else if (ext === '.jpg' || ext === '.jpeg') contentType = 'image/jpeg';
    else if (ext === '.webp') contentType = 'image/webp';
    else if (ext === '.ico') contentType = 'image/x-icon';

    res.writeHead(200, { 'Content-Type': contentType });
    res.end(data);
  });
});

const isTestEnv = process.env.NODE_ENV === 'test' || 
  process.argv.includes('--test') || 
  process.env.NODE_TEST_CONTEXT !== undefined;

if (!isTestEnv) {
  server.listen(PORT, () => {
    console.log(`[storefront] Running locally at http://localhost:${PORT}`);
  });
}

export default server;
