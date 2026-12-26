/**
 * Peregrine Academy Authoritative Product Catalog & Pricing Definition
 * 
 * STREAMLINED THREE-PRODUCT LEARNING PACKAGE:
 * 1. Spoken Arabic LMS Course: ₹1,499 (SKU_LMS_SPOKEN_ARABIC)
 * 2. Spoken Arabic Book: ₹499 (SKU_BOOK_KHALIJI_STORIES)
 * 3. AI Speaking Partner: limited optional preview, not a paid storefront product
 * 
 * Approved total payable: ₹1,799 (SKU_BUNDLE_ALL_IN_ONE)
 */

export interface ProductCatalogItem {
  sku: string;
  id: string;
  name: string;
  arabicName: string;
  badge?: string;
  headline: string;
  description: string;
  priceInr: number;
  compareAtPriceInr?: number;
  isBundle?: boolean;
  includedSkus?: string[];
  accessDurationMonths: number; // 0 = lifetime access
  accessDestination: string;
  features: string[];
  specs: { label: string; value: string }[];
  isLaunchReady: boolean;
  isBundlePaused?: boolean;
  pauseNotice?: string;
  termsPendingNotice?: string;
}

export const PRODUCT_CATALOG: Record<string, ProductCatalogItem> = {
  LMS_COURSE: {
    sku: 'SKU_LMS_SPOKEN_ARABIC',
    id: 'lms-course',
    name: 'Spoken Arabic LMS Course',
    arabicName: 'دورة المحادثة باللهجة الإماراتية',
    badge: 'Video Course',
    headline: 'Structured Guided Video & Exercise Curriculum',
    description: 'Spoken Emirati Arabic, taught in Malayalam: an 8-week curriculum of video lessons, quizzes and assignments.',
    priceInr: 1499,
    isBundle: false,
    accessDurationMonths: 12,
    accessDestination: 'https://learn.peregrineacademy.in',
    features: [
      '8 modules, 26 learning activities',
      '10 video lessons, 8 quizzes and 8 assignments',
      'Taught in Malayalam',
      '8-week structured curriculum',
      'Personal LMS Dashboard with one-year course access'
    ],
    specs: [
      { label: 'Platform', value: 'Peregrine LMS (Next.js)' },
      { label: 'Course ID', value: '23c9297a-a4c2-4237-baa7-244646de1662' },
      { label: 'Access', value: '1 Year Full Access' }
    ],
    isLaunchReady: true
  },
  BOOK_READER: {
    sku: 'SKU_BOOK_KHALIJI_STORIES',
    id: 'spoken-book',
    name: 'Spoken Arabic Book (Digital Reader)',
    arabicName: 'العربية الخليجية عبر القصص',
    badge: '40 Narrative Chapters',
    headline: '40 Story Lessons with 950 Emirati-Dialect Audio Clips',
    description: 'Immerse yourself in authentic Gulf Arabic storytelling. Click any sentence to hear its Emirati-dialect audio clip (AI neural voices) with word-for-word glosses and grammar notes.',
    priceInr: 499,
    isBundle: false,
    accessDurationMonths: 12, // New orders. Earlier orders keep the access they were sold with.
    accessDestination: 'https://arabic.peregrineacademy.in',
    features: [
      '40 Comprehensive Story-Based Narrative Lessons',
      '950 Emirati-dialect audio clips using AI neural voices',
      'Interactive Flipbook & Reader Mode with Word-by-Word Breakdown',
      'Grammar Insights & Cultural Commentary for Gulf Life',
      'One-Year Access across Desktop, Tablet, and Mobile'
    ],
    specs: [
      { label: 'Platform', value: 'Peregrine Arabic Reader (Vite SPA)' },
      { label: 'Total Audio', value: '950 Available MP3s' },
      { label: 'Access', value: '1 Year Digital Access' }
    ],
    isLaunchReady: true
  },
  AIAS_PASS: {
    sku: 'SKU_AIAS_TUTOR_PASS',
    id: 'aias-tutor',
    name: 'AI Speaking Partner (Rashid & Maryam)',
    arabicName: 'المعلم الذكي للمحادثة الخليجية',
    badge: 'Limited Preview',
    headline: 'Emirati Speaking Practice Grounded in Academic Research',
    description: 'Optional limited conversation practice preview in the Reader app. Preview access depends on provider availability and is not a paid storefront product.',
    priceInr: 0,
    isBundle: false,
    accessDurationMonths: 0, // optional preview; not a paid product entitlement
    accessDestination: 'https://arabic.peregrineacademy.in/#ai-tutor',
    features: [
      'Optional limited conversation practice with Rashid & Maryam',
      'Availability depends on the configured AI provider',
      'No paid AI plan or recurring charge is offered at checkout'
    ],
    specs: [
      { label: 'Status', value: 'Limited optional preview' },
      { label: 'Personas', value: 'Rashid & Maryam' },
      { label: 'Availability', value: 'Depends on provider availability' }
    ],
    isLaunchReady: false,
    termsPendingNotice: 'AI speaking partner access is available as a limited preview in the Reader app, not as a storefront product.'
  },
  ALL_IN_ONE_BUNDLE: {
    sku: 'SKU_BUNDLE_ALL_IN_ONE',
    id: 'book-course-bundle',
    name: 'Complete Arabic Learning Package (Book + Course)',
    arabicName: 'الباقة المتكاملة: الكتاب ودورة المحادثة',
    badge: 'Complete Package • ₹1,799',
    headline: 'Spoken Arabic Course and Digital Reader together, ₹199 less than buying both',
    description: 'Complete learning package combining the Spoken Arabic LMS Course and the 40-Lesson Spoken Arabic Digital Reader with 950 Emirati-dialect audio clips using AI neural voices. Multi-platform activation after verified payment.',
    priceInr: 1799,
    isBundle: true,
    includedSkus: ['SKU_LMS_SPOKEN_ARABIC', 'SKU_BOOK_KHALIJI_STORIES'],
    accessDurationMonths: 12,
    accessDestination: 'https://www.peregrineacademy.in',
    features: [
      'Full Spoken Arabic LMS Course (1 Year Access)',
      '40-Lesson Spoken Arabic Reader with 950 Emirati-dialect audio clips using AI neural voices (1 Year Access)',
      'Digital access after verified payment: LMS enrollment and Reader claim link',
      'One-time payment: No subscription, no recurring billing, no hidden fees'
    ],
    specs: [
      { label: 'LMS Course', value: '₹1,499 (1 Year Access)' },
      { label: 'Spoken Book', value: '₹499 (1 Year Access)' },
      { label: 'Total Payable', value: '₹1,799 (One-time payment)' },
      { label: 'Optional preview', value: 'Limited AI practice on Reader, subject to availability' }
    ],
    isLaunchReady: true,
    isBundlePaused: false
  }
};

/**
 * Calculates order price server-side to prevent client tampering.
 */
export function calculateOrderPrice(items: { sku: string; quantity: number }[]): {
  subtotalInr: number;
  totalInr: number;
  savingsInr: number;
  verifiedItems: { sku: string; name: string; priceInr: number; quantity: number; isLaunchReady: boolean }[];
} {
  let subtotalInr = 0;
  let savingsInr = 0;
  const verifiedItems: { sku: string; name: string; priceInr: number; quantity: number; isLaunchReady: boolean }[] = [];

  for (const item of items) {
    const catalogItem = Object.values(PRODUCT_CATALOG).find(p => p.sku === item.sku);
    if (!catalogItem) {
      throw new Error(`Invalid SKU: ${item.sku}`);
    }
    // Digital licences are single-seat: quantity is always 1 regardless of client input.
    const qty = 1;
    const itemTotal = catalogItem.priceInr * qty;
    subtotalInr += itemTotal;
    
    if (catalogItem.compareAtPriceInr) {
      savingsInr += (catalogItem.compareAtPriceInr - catalogItem.priceInr) * qty;
    }

    verifiedItems.push({
      sku: catalogItem.sku,
      name: catalogItem.name,
      priceInr: catalogItem.priceInr,
      quantity: qty,
      isLaunchReady: catalogItem.isLaunchReady
    });
  }

  return {
    subtotalInr,
    totalInr: subtotalInr,
    savingsInr,
    verifiedItems
  };
}

/**
 * Written on every new order that contains the Reader, alone or in the Package: one year (founder decision, 25 Dec 2026).
 * An order with no recorded terms (every order created before this release) is always lifetime.
 */
export function readerAccessTerms(): 'one_year' {
  return 'one_year';
}

type DatedOrder = { paymentVerifiedAt?: string; metadata?: Record<string, any> };

/** One year from the verified payment. Undefined when no valid payment time is recorded: a date is never invented from the order time. */
export function oneYearFromPayment(order: DatedOrder): string | undefined {
  const paid = Date.parse(order.paymentVerifiedAt || '');
  if (Number.isNaN(paid) || paid > Date.now() + 3600000) return undefined;
  const end = new Date(paid);
  end.setUTCFullYear(end.getUTCFullYear() + 1);
  return end.toISOString();
}

/** End of Reader access for a one-year order. Undefined for lifetime access, and while a one-year order has no valid payment time (see needsPaymentTime). */
export function readerAccessExpiresAt(order: DatedOrder): string | undefined {
  return order.metadata?.readerAccess === 'one_year' ? oneYearFromPayment(order) : undefined;
}

/** True when this order sells dated access but has no valid payment time: hold delivery until the time is recorded. */
export function needsPaymentTime(order: DatedOrder & { items?: Array<{ targetPlatform: string }> }): boolean {
  const dated = order.metadata?.readerAccess === 'one_year' || (order.items || []).some((i) => i.targetPlatform === 'LMS');
  return dated && !oneYearFromPayment(order);
}
