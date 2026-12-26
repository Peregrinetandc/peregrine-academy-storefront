import { readerAccessExpiresAt } from '../config/products.ts';
import type { StorefrontOrder } from './order-state-machine.ts';
import { formatInr } from './money.ts';
import { deploymentTier, storefrontPublicUrl } from './environment.ts';

/**
 * Transactional email (order confirmation + access recovery).
 *
 * Provider: Resend HTTP API (no SDK dependency). Configure:
 *   EMAIL_PROVIDER=resend
 *   RESEND_API_KEY=<secret>            (server-side only)
 *   EMAIL_FROM="Peregrine Academy <no-reply@peregrineacademy.in>"   (domain must be verified with the provider)
 *   EMAIL_REPLY_TO=hello@peregrinehub.com                              (optional)
 *
 * When not configured, nothing is sent and callers receive { sent: false, reason: 'not_configured' }.
 * Email failures never affect payment or entitlement state. Logs never contain addresses or links.
 */

/** Founder-approved: the course invitation can land in Spam. */
const SPAM_NOTE_ML = 'കോഴ്സിന്റെ ആക്സസ് ലഭിക്കുന്നതിനുള്ള ഇമെയിൽ Inbox-ൽ കാണുന്നില്ലെങ്കിൽ Spam അല്ലെങ്കിൽ Junk ഫോൾഡറും പരിശോധിക്കുക.';

export type EmailResult = { sent: boolean; reason?: string; id?: string };

const STOREFRONT_URL = () => storefrontPublicUrl();
const SUPPORT_EMAIL = () => process.env.SUPPORT_EMAIL || 'hello@peregrinehub.com';

function esc(s: string): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

export function isEmailConfigured(): boolean {
  return process.env.EMAIL_PROVIDER === 'resend' && !!process.env.RESEND_API_KEY && !!process.env.EMAIL_FROM;
}

const longDate = (iso: string) => new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });

export function buildOrderEmail(order: StorefrontOrder, kind: 'confirmation' | 'recovery' = 'confirmation') {
  const delivered = order.status === 'fulfilled';
  const subject = kind === 'recovery'
    ? `Your Peregrine Academy access links (Order ${order.orderNumber})`
    : delivered
      ? `Your Peregrine Academy access is ready (Order ${order.orderNumber})`
      : `Payment received — we are setting up your access (Order ${order.orderNumber})`;

  const lines: string[] = [];
  const html: string[] = [];
  lines.push(`Hello ${order.customerName || ''},`.trim(), '');
  html.push(`<p>Hello ${esc(order.customerName || '')},</p>`);
  lines.push(`Thank you for your purchase. Order ${order.orderNumber}, amount paid: ${formatInr(order.amountInr)} (one-time payment).`, '');
  html.push(`<p>Thank you for your purchase. Order <strong>${esc(order.orderNumber)}</strong>, amount paid: <strong>${esc(formatInr(order.amountInr))}</strong> (one-time payment).</p>`);

  const readerEnds = readerAccessExpiresAt(order);
  const readerTerms = readerEnds
    ? `access until ${longDate(readerEnds)}`
    : 'the access period your order was sold with';
  for (const item of order.items || []) {
    if (item.targetPlatform === 'BOOK_READER') {
      if (item.provisioningStatus === 'granted' && item.claimUrl) {
        lines.push(`Arabic Digital Reader (${readerTerms}):`, `Open this personal link and sign in with ${order.customerEmail} to activate: ${item.claimUrl}`, 'The link can be used once. After activation, sign in at https://arabic.peregrineacademy.in with the same email.', '');
        html.push(`<h3>Arabic Digital Reader — ${esc(readerTerms)}</h3><p><a href="${esc(item.claimUrl)}">Activate your Reader</a> and sign in with <strong>${esc(order.customerEmail)}</strong>. The link can be used once; afterwards sign in at <a href="https://arabic.peregrineacademy.in">arabic.peregrineacademy.in</a> with the same email.</p>`);
      } else {
        lines.push('Arabic Digital Reader: your access is being set up. We will email you as soon as it is ready.', '');
        html.push(`<h3>Arabic Digital Reader</h3><p>Your access is being set up. We will email you as soon as it is ready.</p>`);
      }
    }
    if (item.targetPlatform === 'LMS') {
      if (item.provisioningStatus === 'granted') {
        const url = item.claimUrl || 'https://learn.peregrineacademy.in';
        const courseTerms = item.accessExpiresAt ? `access until ${longDate(item.accessExpiresAt)}` : '1 year access';
        lines.push(`Spoken Arabic Course (${courseTerms}):`, `You are enrolled. New learners receive an invitation to choose a password. Sign in at ${url} with ${order.customerEmail} and use "Forgot password" to set a password.`, SPAM_NOTE_ML, '');
        html.push(`<h3>Spoken Arabic Course — ${esc(courseTerms)}</h3><p>You are enrolled. New learners receive an invitation to choose a password. You can <a href="${esc(url)}">sign in here</a> with <strong>${esc(order.customerEmail)}</strong> and use “Forgot password” to set a password.</p><p lang="ml"><strong>${SPAM_NOTE_ML}</strong></p>`);
      } else {
        lines.push('Spoken Arabic LMS Course: your enrollment is being set up. We will email you as soon as it is ready.', '');
        html.push(`<h3>Spoken Arabic LMS Course</h3><p>Your enrollment is being set up. We will email you as soon as it is ready.</p>`);
      }
    }
  }

  const recover = `${STOREFRONT_URL()}/#recover-access`;
  lines.push(`Lost this email? Request your links again at ${recover}`, `Questions? Reply to this email or write to ${SUPPORT_EMAIL()} and quote ${order.orderNumber}.`);
  html.push(`<p style="color:#475569;font-size:13px">Lost this email? <a href="${esc(recover)}">Request your access links again</a>. Questions? Write to ${esc(SUPPORT_EMAIL())} and quote ${esc(order.orderNumber)}.</p>`);

  return { subject, text: lines.join('\n'), html: `<div style="font-family:system-ui,sans-serif;line-height:1.5;color:#0f172a;max-width:560px">${html.join('')}</div>` };
}

export async function sendEmail(
  to: string,
  message: { subject: string; text: string; html: string },
  options?: { fetchFn?: typeof fetch; idempotencyKey?: string; timeoutMs?: number }
): Promise<EmailResult> {
  if (!isEmailConfigured()) return { sent: false, reason: 'not_configured' };
  const fetchFn = options?.fetchFn || fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? 5000);
  try {
    const res = await fetchFn('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
        ...(options?.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {})
      },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM,
        to: [to],
        ...(process.env.EMAIL_REPLY_TO ? { reply_to: process.env.EMAIL_REPLY_TO } : {}),
        subject: deploymentTier() === 'staging' ? `[STAGING] ${message.subject}` : message.subject,
        text: message.text,
        html: message.html
      }),
      signal: controller.signal
    } as any);
    if (!res.ok) {
      console.error(`[email] provider rejected message: HTTP ${res.status}`);
      return { sent: false, reason: `http_${res.status}` };
    }
    const data: any = await res.json().catch(() => ({}));
    return { sent: true, id: typeof data?.id === 'string' ? data.id : undefined };
  } catch (err: any) {
    console.error(`[email] send failed: ${err?.name || 'Error'}`);
    return { sent: false, reason: 'error' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends the order email for the order's current delivery state, at most once per state.
 * Returns the order with metadata.emails updated (caller persists it).
 */
export async function notifyOrderOutcome(order: StorefrontOrder, options?: { fetchFn?: typeof fetch }): Promise<StorefrontOrder> {
  const stage = order.status === 'fulfilled' ? 'delivered' : 'payment_received';
  const emails = { ...((order.metadata as any)?.emails || {}) };
  if (emails[stage]?.sent) return order;
  const result = await sendEmail(order.customerEmail, buildOrderEmail(order), {
    fetchFn: options?.fetchFn,
    idempotencyKey: `order-${order.id}-${stage}`
  });
  emails[stage] = { sent: result.sent, reason: result.reason, at: new Date().toISOString() };
  return { ...order, metadata: { ...(order.metadata || {}), emails } };
}
