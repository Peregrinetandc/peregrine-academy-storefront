/**
 * Commercial operations API (management only, except the minimal health probe).
 *   GET  /api/commercial/health             public: { ok, lastSuccessfulRunMinutesAgo } — no commercial data
 *   GET  /api/commercial/summary            ADMIN_API_TOKEN: dashboard data (no customer contact details)
 *   POST /api/commercial/run                ADMIN_API_TOKEN: run the monitor now; ?preview=1 also emails a [TEST] report
 *   POST /api/commercial/test-notification  ADMIN_API_TOKEN: sends one test email to REPORT_EMAIL
 *   POST /api/commercial/qualified-lead     ADMIN_API_TOKEN: { ref, phone, consent: true, sku? } reports one agreed WhatsApp prospect to Meta (phone hashed, nothing stored)
 */
import crypto from 'node:crypto';
import { readDashboard, readHealth, runCommercialMonitor } from '../../src/lib/commercial/monitor.ts';
import { reportQualifiedLead } from '../../src/lib/conversions.ts';
import { sendEmail } from '../../src/lib/email.ts';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } });

export function isManagement(auth: string | null): boolean {
  const expected = process.env.ADMIN_API_TOKEN || '';
  const token = auth && auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  return expected.length >= 32 && token.length === expected.length && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected));
}

export default async function handler(req: Request) {
  const path = new URL(req.url).pathname.replace(/^\/(\.netlify\/functions\/commercial-ops|api\/commercial)/, '').replace(/\/+$/, '') || '/';
  try {
    if (req.method === 'GET' && path === '/health') {
      const h = await readHealth();
      return json(h.ok ? 200 : 503, h);
    }
    if (!isManagement(req.headers.get('authorization'))) return json(401, { error: 'Unauthorized' });
    if (req.method === 'GET' && path === '/summary') return json(200, await readDashboard());
    if (req.method === 'POST' && path === '/run') {
      const preview = new URL(req.url).searchParams.get('preview') === '1';
      const r = await runCommercialMonitor(process.env as any, new Date(), fetch, { trigger: 'manual', previewEmail: preview });
      return json(200, { ok: true, today: r.today, status: r.status, sources: r.sources, storage: r.storage, alerts: r.alerts.length, backfilled: r.backfilled, previewSent: r.previewSent ?? null, sendError: r.sendError ?? null, report: r.reportText });
    }
    if (req.method === 'POST' && path === '/test-notification') {
      const at = new Date().toISOString();
      const r = await sendEmail(process.env.REPORT_EMAIL || 'peregrine.ptc@gmail.com', { subject: '[TEST] Peregrine commercial monitoring notification', text: `Test notification from the cloud commercial monitor at ${at}. No action needed.` }, { idempotencyKey: `test-notification-${at}`, timeoutMs: 8000 });
      return json(r.sent ? 200 : 502, { sent: r.sent, reason: r.reason ?? null });
    }
    if (req.method === 'POST' && path === '/qualified-lead') {
      const b: any = await req.json().catch(() => ({}));
      const r = await reportQualifiedLead({ ref: String(b.ref || ''), phone: String(b.phone || ''), consent: b.consent === true, sku: typeof b.sku === 'string' && /^SKU_[A-Z_]{3,40}$/.test(b.sku) ? b.sku : undefined });
      return json(r.sent ? 200 : 422, r);
    }
    return json(404, { error: 'Not found' });
  } catch (err: any) {
    console.error(`[commercial-ops] ${path} failed: ${String(err?.message || 'error').slice(0, 160)}`);
    return json(500, { error: 'Internal error' });
  }
}
