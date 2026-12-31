import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { resolvePromotion } from '../src/config/promotions.ts';

const trackingJs = fs.readFileSync(new URL('../public/tracking.js', import.meta.url), 'utf8');
const indexHtml = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const pricingHtml = fs.readFileSync(new URL('../public/pricing.html', import.meta.url), 'utf8');
const pricingIndexHtml = fs.readFileSync(new URL('../public/pricing/index.html', import.meta.url), 'utf8');

function makeSandbox({ search = '', metaIds = {}, consent = null } = {}) {
  const local = new Map(consent ? [['pa_measurement_consent_v1', consent]] : []);
  const session = new Map();
  const scripts = [];
  const dom = new Map();
  const body = {
    children: [],
    appendChild(node) {
      this.children.push(node);
      if (node.id) dom.set(node.id, node);
    }
  };
  const makeEl = () => ({
    id: '',
    style: {},
    setAttribute() {},
    querySelectorAll: () => [],
    set innerHTML(v) { this._html = v; },
    remove() {
      if (this.id) dom.delete(this.id);
      const idx = body.children.indexOf(this);
      if (idx >= 0) body.children.splice(idx, 1);
    }
  });
  const document = {
    cookie: '_fbp=fb.1.123.456',
    title: 'Peregrine',
    readyState: 'complete',
    addEventListener() {},
    querySelector: (sel) => {
      const name = /name="([^"]+)"/.exec(sel)?.[1];
      return metaIds[name] !== undefined ? { content: metaIds[name] } : null;
    },
    createElement: makeEl,
    getElementsByTagName: () => [{ parentNode: { insertBefore: (s) => scripts.push(s.src) } }],
    getElementById: (id) => dom.get(id) || null,
    head: { appendChild: (s) => scripts.push(s.src) },
    body
  };
  const store = (m) => ({
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v))
  });
  const window = {
    location: {
      search,
      origin: 'https://peregrineacademy.in',
      pathname: '/',
      href: 'https://peregrineacademy.in/' + search
    }
  };
  const ctx = {
    window,
    document,
    localStorage: store(local),
    sessionStorage: store(session),
    URLSearchParams,
    JSON,
    Date,
    RegExp,
    Math,
    Number,
    String,
    Set,
    decodeURIComponent,
    encodeURIComponent
  };
  window.document = document;
  vm.createContext(ctx);
  vm.runInContext(trackingJs, ctx);
  const calls = [];
  const record = () => {
    if (window.fbq) window.fbq = (...a) => calls.push(['fbq', ...a]);
    if (window.gtag) window.gtag = (...a) => calls.push(['gtag', ...a]);
  };
  return { window, document, dom, body, session, local, calls, record };
}

const ALL_IDS = {
  'meta-pixel-id': '1155217400305990',
  'google-analytics-id': 'G-TEST1234',
  'google-ads-conversion-id': 'AW-123456',
  'google-ads-conversion-label': 'purchase_label'
};

describe('Year-end campaign audit fixes', () => {
  test('consent banner dismisses cleanly on Allow and Decline, and can be re-opened', () => {
    const sb1 = makeSandbox({ metaIds: ALL_IDS });
    assert.ok(sb1.document.getElementById('pa-measurement-consent'), 'banner visible initially');
    sb1.window.paSetMeasurementConsent(true);
    assert.equal(sb1.document.getElementById('pa-measurement-consent'), null, 'banner dismissed on Allow');
    sb1.window.paOpenMeasurementPreferences();
    assert.ok(sb1.document.getElementById('pa-measurement-consent'), 'banner re-opens on demand');

    const sb2 = makeSandbox({ metaIds: ALL_IDS });
    sb2.window.paSetMeasurementConsent(false);
    assert.equal(sb2.document.getElementById('pa-measurement-consent'), null, 'banner dismissed on Decline');
  });

  test('purchase deduplication persists in localStorage across fresh tabs', () => {
    const sb = makeSandbox({ metaIds: ALL_IDS, consent: 'granted' });
    sb.record();
    const order = { orderNumber: 'PRGN-20261220-DEDUP1', sku: 'SKU_BOOK_KHALIJI_STORIES', amountInr: 249, items: [] };
    sb.window.paTrack('purchase', null, order);
    // Simulate a new browser tab (empty sessionStorage, shared localStorage)
    sb.session.clear();
    sb.window.paTrack('purchase', null, order);
    const fbPurchases = sb.calls.filter((c) => c[0] === 'fbq' && c[2] === 'Purchase');
    assert.equal(fbPurchases.length, 1);
  });

  test('WhatsApp enquiry tracking honours consent and segments Arabic, Internship, and Exam Prep', () => {
    const denied = makeSandbox({ metaIds: ALL_IDS, consent: 'denied' });
    denied.window.paTrackWhatsApp('arabic', 'faq_arabic');
    assert.equal(denied.calls.length, 0);

    const granted = makeSandbox({ metaIds: ALL_IDS, consent: 'granted', search: '?utm_source=facebook&utm_campaign=wald_2026' });
    granted.record();
    granted.window.paTrackWhatsApp('exam_prep', 'faq_exam_prep');
    const ga = granted.calls.find((c) => c[0] === 'gtag' && c[2] === 'generate_lead');
    const fb = granted.calls.find((c) => c[0] === 'fbq' && c[2] === 'Contact');
    assert.equal(ga[3].lead_source, 'whatsapp');
    assert.equal(ga[3].segment, 'exam_prep');
    assert.equal(ga[3].utm_campaign, 'wald_2026');
    assert.equal(fb[3].content_category, 'whatsapp_exam_prep');
  });

  test('pricing page uses #checkout-terminal, availability hydration, removes expired December promo, and matches alias', () => {
    assert.equal(pricingHtml, pricingIndexHtml);
    assert.doesNotMatch(pricingHtml, /#checkout"/, 'no stale #checkout anchor');
    assert.match(pricingHtml, /#checkout-terminal/);
    assert.match(pricingHtml, /\/api\/storefront\/status/);
    assert.doesNotMatch(pricingHtml, /\/api\/offer\?offer=WALD2026|yearend-sale\.js/, 'expired December promo removed');
    assert.doesNotMatch(pricingHtml, /₹249|₹749|₹999/, 'no hard-coded offer prices in /pricing');
    assert.match(pricingHtml, /<meta name="meta-pixel-id" content="" \/>/);
    assert.match(pricingHtml, /<meta name="google-ads-conversion-id" content="" \/>/);
    assert.match(pricingHtml, /<meta name="google-ads-conversion-label" content="" \/>/);
    assert.match(pricingHtml, /<script src="\/tracking\.js"><\/script>/);
  });

  test('build.js injects tracking meta IDs into /pricing pages only in production', () => {
    const buildJs = fs.readFileSync(new URL('../build.js', import.meta.url), 'utf8');
    assert.match(buildJs, /injectTrackingMeta\(path\.join\(moduleDir, 'public', 'pricing\.html'\)\)/);
    assert.match(buildJs, /injectTrackingMeta\(path\.join\(moduleDir, 'public', 'pricing', 'index\.html'\)\)/);
    assert.match(buildJs, /const adTagsAllowed = buildContext === 'production'/);
  });

  test('storefront includes Gulf Card payment guidance and segmented WhatsApp enquiry links', () => {
    assert.match(indexHtml, /Card \(Visa\/Mastercard\)/);
    assert.match(indexHtml, /SEG%3AARABIC/);
    assert.match(indexHtml, /SEG%3AINTERNSHIP/);
    assert.match(indexHtml, /SEG%3AEXAM_PREP/);
  });

  test('combined promo codes cannot stack discounts', () => {
    const now = new Date('2026-12-20T12:00:00+05:30');
    const env = { WALD_OFFER_ENABLED: 'true' };
    assert.equal(resolvePromotion('WALD2026,MESREADER130', 'SKU_BOOK_KHALIJI_STORIES', now, env).code, 'PROMO_INVALID');
    assert.equal(resolvePromotion('WALD2026+MESREADER130', 'SKU_BOOK_KHALIJI_STORIES', now, env).code, 'PROMO_INVALID');
    assert.equal(resolvePromotion('MESREADER130', 'SKU_BOOK_KHALIJI_STORIES', now, env).payableInr, 130);
    assert.equal(resolvePromotion('WALD2026', 'SKU_BOOK_KHALIJI_STORIES', now, env).payableInr, 249.5);
  });
});
