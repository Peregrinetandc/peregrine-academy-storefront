/**
 * Server-side promotions. The browser sends only a code; the price, product, window and
 * eligibility are decided here. A code that does not resolve never falls back to another price.
 */
import { PRODUCT_CATALOG } from './products.ts';

export interface Promotion {
  campaign: string;
  code: string;
  sku: string;
  /** Catalogue price the discount was agreed against; the promotion fails closed if the catalogue changes. */
  originalPriceInr: number;
  discountInr: number;
  startsAt: string;
  /** Inclusive end of the offer window (ISO, with offset). */
  endsAt: string;
  /** One paid redemption per customer email. */
  oncePerCustomer: boolean;
  /** Attribution written on the order (replaces client UTMs) so offer sales are never counted as paid ads. */
  attribution: Record<string, string>;
}

export const PROMOTIONS: Promotion[] = [
  {
    campaign: 'MES_STUDENT_DEC2026',
    code: 'MESREADER130',
    sku: 'SKU_BOOK_KHALIJI_STORIES',
    originalPriceInr: 499,
    discountInr: 369,
    startsAt: '2026-12-07T00:00:00+05:30',
    endsAt: '2026-12-11T23:59:59.999+05:30',
    oncePerCustomer: true,
    attribution: {
      utm_source: 'student_offer',
      utm_medium: 'private_link',
      utm_campaign: 'MES_STUDENT_DEC2026',
      utm_content: 'mes_student_offer',
      landing_page: '/student-offer'
    }
  }
];

export type PromotionResult =
  | { ok: true; promotion: Promotion; originalPriceInr: number; discountInr: number; payableInr: number }
  | { ok: false; code: 'PROMO_INVALID' | 'PROMO_EXPIRED' | 'PROMO_NOT_STARTED' | 'PROMO_WRONG_PRODUCT'; error: string };

export function resolvePromotion(rawCode: unknown, sku: string, now: Date = new Date()): PromotionResult {
  const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
  const promotion = PROMOTIONS.find((p) => p.code === code);
  if (!code || !promotion) return { ok: false, code: 'PROMO_INVALID', error: 'This offer code is not valid.' };
  if (promotion.sku !== sku) return { ok: false, code: 'PROMO_WRONG_PRODUCT', error: 'This offer code does not apply to the selected product.' };
  const t = now.getTime();
  if (t < Date.parse(promotion.startsAt)) return { ok: false, code: 'PROMO_NOT_STARTED', error: 'This offer has not started yet.' };
  if (t > Date.parse(promotion.endsAt)) return { ok: false, code: 'PROMO_EXPIRED', error: 'This student offer has ended. You have not been charged.' };
  const product = Object.values(PRODUCT_CATALOG).find((p) => p.sku === sku);
  const payableInr = promotion.originalPriceInr - promotion.discountInr;
  if (!product || product.priceInr !== promotion.originalPriceInr || !Number.isSafeInteger(payableInr) || payableInr <= 0) {
    return { ok: false, code: 'PROMO_INVALID', error: 'This offer is not available right now. You have not been charged.' };
  }
  return { ok: true, promotion, originalPriceInr: promotion.originalPriceInr, discountInr: promotion.discountInr, payableInr };
}
