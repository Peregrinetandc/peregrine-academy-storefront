/**
 * Server-side promotions. The browser sends only a code; the price, product, window and
 * eligibility are decided here. A code that does not resolve never falls back to another price.
 */
import { PRODUCT_CATALOG } from './products.ts';
import { unavailableSkus } from '../lib/environment.ts';
import { toPaise } from '../lib/money.ts';

export interface Promotion {
  campaign: string;
  /** Customer-facing name used in error messages. */
  label: string;
  code: string;
  sku: string;
  /** Catalogue price the discount was agreed against; the promotion fails closed if the catalogue changes. */
  originalPriceInr: number;
  discountInr: number;
  /** Set false to disable this promotion in code. */
  enabled?: boolean;
  /** Optional server-side environment variable kill switch (e.g. STUDENT_OFFER_ENABLED=false). */
  enabledEnvVar?: string;
  /** Value used when enabledEnvVar is unset. Default true (student offer); public campaigns use false = off until switched on. */
  defaultEnabled?: boolean;
  /** Keep the visitor's own ad attribution (UTMs, fbclid) and add the offer's tags, so paid-ad sales stay attributed. */
  keepClientAttribution?: boolean;
  startsAt?: string | null;
  /** Optional inclusive end of the offer window (ISO, with offset). Null/omitted means no automatic expiry. */
  endsAt?: string | null;
  /** One paid redemption per customer email. */
  oncePerCustomer: boolean;
  /** Attribution written on the order (replaces client UTMs) so offer sales are never counted as paid ads. */
  attribution: Record<string, string>;
}

/**
 * Year-end public offer: exactly half price on all three products (started as the World Arabic Language Day offer).
 * OFF unless WALD_OFFER_ENABLED=true is set in the server environment (owner GO), and only inside the window.
 * Offer prices are stored in whole paise, so Razorpay always receives an exact integer amount.
 */
export const WALD_OFFER = {
  campaign: 'WALD_XMAS_2026',
  code: 'WALD2026',
  startsAt: '2026-12-18T00:00:00+05:30',
  endsAt: '2026-12-31T23:59:59.999+05:30', // regular prices resume at exactly 1 Jan 2027 00:00:00 IST
  payablePaise: {
    SKU_BOOK_KHALIJI_STORIES: 24950,
    SKU_LMS_SPOKEN_ARABIC: 74950,
    SKU_BUNDLE_ALL_IN_ONE: 99900
  } as Record<string, number>
};

export const PROMOTIONS: Promotion[] = [
  {
    campaign: 'MES_STUDENT_DEC2026',
    label: 'student offer',
    code: 'MESREADER130',
    sku: 'SKU_BOOK_KHALIJI_STORIES',
    originalPriceInr: 499,
    discountInr: 369,
    enabled: true,
    enabledEnvVar: 'STUDENT_OFFER_ENABLED',
    startsAt: '2026-12-07T00:00:00+05:30',
    endsAt: '2026-12-31T23:59:59.999+05:30', // founder decision, 25 Dec 2026: closes with the year-end offer
    oncePerCustomer: true,
    attribution: {
      utm_source: 'student_offer',
      utm_medium: 'private_link',
      utm_campaign: 'MES_STUDENT_DEC2026',
      utm_content: 'mes_student_offer',
      landing_page: '/student-offer'
    }
  },
  ...walDayPromotions()
];

function walDayPromotions(): Promotion[] {
  return Object.entries(WALD_OFFER.payablePaise).map(([sku, paise]) => {
    const payable = paise / 100;
    const product = Object.values(PRODUCT_CATALOG).find((p) => p.sku === sku);
    const original = product ? product.priceInr : 0;
    return {
      campaign: WALD_OFFER.campaign,
      label: 'year-end offer',
      code: WALD_OFFER.code,
      sku,
      originalPriceInr: original,
      discountInr: original - payable,
      enabledEnvVar: 'WALD_OFFER_ENABLED',
      defaultEnabled: false,
      keepClientAttribution: true,
      startsAt: WALD_OFFER.startsAt,
      endsAt: WALD_OFFER.endsAt,
      oncePerCustomer: false,
      attribution: { promo_campaign: WALD_OFFER.campaign, promo_code: WALD_OFFER.code }
    };
  });
}

/**
 * The public offer applies to every eligible order, even when the browser could not load it and sent no code,
 * so a customer is never charged the regular price while the offer is running. Null when no offer applies.
 */
export function automaticPublicOffer(
  sku: string,
  now: Date = new Date(),
  env: Record<string, string | undefined> = process.env
): Extract<PromotionResult, { ok: true }> | null {
  const r = resolvePromotion(WALD_OFFER.code, sku, now, env);
  return r.ok ? r : null;
}

export type PromotionResult =
  | { ok: true; promotion: Promotion; originalPriceInr: number; discountInr: number; payableInr: number }
  | { ok: false; code: 'PROMO_INVALID' | 'PROMO_DISABLED' | 'PROMO_EXPIRED' | 'PROMO_NOT_STARTED' | 'PROMO_WRONG_PRODUCT'; error: string };

/**
 * Server-side offer kill switch. Unset/empty means active unless `promotion.enabled === false`.
 * Explicit true-like values keep it active; anything else (false, 0, off, typos) disables new offer orders.
 */
export function isPromotionEnabled(
  promotion: Promotion,
  env: Record<string, string | undefined> = process.env
): boolean {
  if (promotion.enabled === false) return false;
  if (!promotion.enabledEnvVar) return true;
  const raw = env[promotion.enabledEnvVar];
  if (raw === undefined || raw.trim() === '') return promotion.defaultEnabled !== false;
  return ['true', '1', 'on', 'yes', 'enabled'].includes(raw.trim().toLowerCase());
}

/**
 * Optional product scope for public campaigns: WALD_OFFER_SKUS=SKU_BOOK_KHALIJI_STORIES limits the offer to the
 * Reader (e.g. while the LMS is unavailable). Unset means every product the campaign defines.
 */
function isSkuInScope(promotion: Promotion, env: Record<string, string | undefined>): boolean {
  if (promotion.campaign !== WALD_OFFER.campaign) return true;
  const raw = (env.WALD_OFFER_SKUS || '').trim();
  if (!raw) return true;
  return raw.split(',').map((x) => x.trim()).filter(Boolean).includes(promotion.sku);
}

export function resolvePromotion(
  rawCode: unknown,
  sku: string,
  now: Date = new Date(),
  env: Record<string, string | undefined> = process.env
): PromotionResult {
  const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
  const sameCode = PROMOTIONS.filter((p) => p.code === code);
  const promotion = sameCode.find((p) => p.sku === sku) || sameCode[0];
  if (!code || !promotion) return { ok: false, code: 'PROMO_INVALID', error: 'This offer code is not valid.' };
  if (promotion.sku !== sku) return { ok: false, code: 'PROMO_WRONG_PRODUCT', error: 'This offer code does not apply to the selected product.' };
  if (!isPromotionEnabled(promotion, env) || !isSkuInScope(promotion, env)) {
    return { ok: false, code: 'PROMO_DISABLED', error: `This ${promotion.label} is currently closed. You have not been charged.` };
  }
  const t = now.getTime();
  if (promotion.startsAt && t < Date.parse(promotion.startsAt)) {
    return { ok: false, code: 'PROMO_NOT_STARTED', error: 'This offer has not started yet.' };
  }
  if (promotion.endsAt && t > Date.parse(promotion.endsAt)) {
    return { ok: false, code: 'PROMO_EXPIRED', error: `This ${promotion.label} has ended. You have not been charged.` };
  }
  const product = Object.values(PRODUCT_CATALOG).find((p) => p.sku === sku);
  const payableInr = (toPaise(promotion.originalPriceInr) - toPaise(promotion.discountInr)) / 100;
  if (!product || product.priceInr !== promotion.originalPriceInr || !(payableInr > 0)) {
    return { ok: false, code: 'PROMO_INVALID', error: 'This offer is not available right now. You have not been charged.' };
  }
  if (payableInr >= promotion.originalPriceInr) {
    return { ok: false, code: 'PROMO_INVALID', error: 'This offer is not available right now. You have not been charged.' };
  }
  return { ok: true, promotion, originalPriceInr: promotion.originalPriceInr, discountInr: promotion.discountInr, payableInr };
}

/** Public, cache-safe view of an offer for landing pages: prices only when the offer is live right now. */
export function publicOfferStatus(rawCode: unknown, now: Date = new Date(), env: Record<string, string | undefined> = process.env, unavailable: string[] = unavailableSkus(env)) {
  const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
  const entries = PROMOTIONS.filter((p) => p.code === code);
  const prices: Record<string, { originalPriceInr: number; payableInr: number }> = {};
  for (const p of entries) {
    if (unavailable.includes(p.sku)) continue; // never advertise an offer on a product that cannot be bought
    const r = resolvePromotion(code, p.sku, now, env);
    if (r.ok) prices[p.sku] = { originalPriceInr: r.originalPriceInr, payableInr: r.payableInr };
  }
  const active = Object.keys(prices).length > 0;
  return active ? { active, code, endsAt: entries[0].endsAt ?? null, prices } : { active: false };
}
