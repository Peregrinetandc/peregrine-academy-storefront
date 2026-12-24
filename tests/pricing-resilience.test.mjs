import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const pricingHtml = fs.readFileSync(new URL('../public/pricing.html', import.meta.url), 'utf8');
const scriptMatch = pricingHtml.match(/<script>([\s\S]*?)<\/script>\s*<script src="\/tracking\.js"><\/script>/);
assert.ok(scriptMatch, 'pricing hydration script must exist before tracking.js');
const pricingScript = scriptMatch[1];

function makeDom() {
  const banners = [];
  const createEl = (tag) => {
    const attrs = new Map();
    return {
      tagName: tag.toUpperCase(),
      style: {},
      textContent: '',
      innerHTML: '',
      children: [],
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      appendChild(child) {
        this.children.push(child);
        if (child.getAttribute?.('data-pricing-banner') === '1') banners.push(child);
      }
    };
  };

  const makeCard = (sku, priceText, ctaText) => {
    const notes = [];
    const parent = {
      appendChild(n) { notes.push(n); }
    };
    const card = { style: {}, notes };
    const priceEl = { innerHTML: '', textContent: priceText };
    const cta = createEl('a');
    cta.setAttribute('data-cta-sku', sku);
    cta.setAttribute('href', '/#checkout-terminal');
    cta.textContent = ctaText;
    cta.parentNode = parent;
    cta.closest = () => card;
    return { sku, priceEl, cta, card };
  };

  const cards = {
    SKU_BOOK_KHALIJI_STORIES: makeCard('SKU_BOOK_KHALIJI_STORIES', '₹499', 'Buy Reader — ₹499'),
    SKU_LMS_SPOKEN_ARABIC: makeCard('SKU_LMS_SPOKEN_ARABIC', '₹1,499', 'Buy Course — ₹1,499'),
    SKU_BUNDLE_ALL_IN_ONE: makeCard('SKU_BUNDLE_ALL_IN_ONE', '₹1,998', 'Buy Package — ₹1,998')
  };

  const header = createEl('header');
  const document = {
    createElement: createEl,
    querySelector(sel) {
      if (sel === 'article header') return header;
      const p = sel.match(/^\[data-price-sku="([^"]+)"\]$/);
      if (p) return cards[p[1]]?.priceEl || null;
      const c = sel.match(/^\[data-cta-sku="([^"]+)"\]$/);
      if (c) return cards[c[1]]?.cta || null;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '[data-cta-sku]') return Object.values(cards).map((x) => x.cta);
      return [];
    }
  };
  return { document, cards, banners };
}

async function runPricingScript(fetchImpl, { useRealTimers = false } = {}) {
  const { document, cards, banners } = makeDom();
  const timers = [];
  const ctx = {
    document,
    fetch: fetchImpl,
    AbortController,
    Set,
    Number,
    String,
    Array,
    Object,
    Date,
    Promise,
    setTimeout: useRealTimers
      ? setTimeout
      : (fn, ms) => {
          const id = { fn, ms, cleared: false };
          timers.push(id);
          return id;
        },
    clearTimeout: useRealTimers
      ? clearTimeout
      : (id) => {
          if (id) id.cleared = true;
        }
  };
  vm.createContext(ctx);
  vm.runInContext(pricingScript, ctx);
  // Allow microtasks to settle
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  return { cards, banners, timers };
}

describe('Pricing page resilience under API failure, timeout, and race conditions', () => {
  test('applies Reader WALD2026 discount and disables unavailable Course & Bundle cleanly', async () => {
    const fetchMock = async (url) => {
      if (url === '/api/storefront/status') {
        return { ok: true, json: async () => ({ salesEnabled: true, unavailableSkus: ['SKU_LMS_SPOKEN_ARABIC', 'SKU_BUNDLE_ALL_IN_ONE'] }) };
      }
      return {
        ok: true,
        json: async () => ({
          active: true,
          endsAt: '2026-12-31T23:59:59+05:30',
          prices: { SKU_BOOK_KHALIJI_STORIES: { originalPriceInr: 499, payableInr: 249.5 } }
        })
      };
    };
    const { cards, banners } = await runPricingScript(fetchMock);
    assert.match(cards.SKU_BOOK_KHALIJI_STORIES.priceEl.innerHTML, /₹249\.50/);
    assert.equal(cards.SKU_BOOK_KHALIJI_STORIES.cta.getAttribute('aria-disabled'), null);
    assert.equal(cards.SKU_BOOK_KHALIJI_STORIES.cta.textContent, 'Buy Reader — ₹249.50');
    assert.equal(cards.SKU_LMS_SPOKEN_ARABIC.cta.getAttribute('aria-disabled'), 'true');
    assert.equal(cards.SKU_BUNDLE_ALL_IN_ONE.cta.getAttribute('aria-disabled'), 'true');
    assert.equal(banners.length, 1);
    assert.match(banners[0].textContent, /Year-end sale: 50% off/i);
  });

  test('disables every CTA and displays paused notice when salesEnabled is false', async () => {
    const fetchMock = async (url) => {
      if (url === '/api/storefront/status') {
        return { ok: true, json: async () => ({ salesEnabled: false, message: 'Checkout paused for audit.', unavailableSkus: [] }) };
      }
      return {
        ok: true,
        json: async () => ({
          active: true,
          prices: { SKU_BOOK_KHALIJI_STORIES: { originalPriceInr: 499, payableInr: 249.5 } }
        })
      };
    };
    const { cards, banners } = await runPricingScript(fetchMock);
    for (const c of Object.values(cards)) {
      assert.equal(c.cta.getAttribute('aria-disabled'), 'true');
      assert.equal(c.cta.getAttribute('href'), null);
    }
    assert.equal(cards.SKU_BOOK_KHALIJI_STORIES.priceEl.innerHTML, '');
    assert.equal(banners[0].textContent, 'Checkout paused for audit.');
  });

  test('shows non-blocking warning banner when /api/storefront/status fails or returns 500', async () => {
    const fetchMock = async (url) => {
      if (url === '/api/storefront/status') return { ok: false, status: 500, json: async () => ({}) };
      return { ok: true, json: async () => ({ active: false }) };
    };
    const { cards, banners } = await runPricingScript(fetchMock);
    assert.equal(banners.length, 1);
    assert.match(banners[0].textContent, /availability could not be confirmed/i);
    assert.equal(cards.SKU_BOOK_KHALIJI_STORIES.cta.getAttribute('aria-disabled'), null);
    assert.equal(cards.SKU_BOOK_KHALIJI_STORIES.priceEl.innerHTML, '');
  });

  test('keeps regular catalogue prices when /api/offer fails, times out, or sends malformed prices', async () => {
    const fetchMock = async (url) => {
      if (url === '/api/storefront/status') return { ok: true, json: async () => ({ salesEnabled: true, unavailableSkus: [] }) };
      return {
        ok: true,
        json: async () => ({
          active: true,
          prices: {
            SKU_BOOK_KHALIJI_STORIES: { originalPriceInr: 499, payableInr: -5 },
            SKU_LMS_SPOKEN_ARABIC: { originalPriceInr: 1499, payableInr: 2000 },
            SKU_BUNDLE_ALL_IN_ONE: { originalPriceInr: 1998, payableInr: 'NaN' }
          }
        })
      };
    };
    const { cards, banners } = await runPricingScript(fetchMock);
    for (const c of Object.values(cards)) assert.equal(c.priceEl.innerHTML, '');
    assert.equal(banners.length, 0);
  });

  test('prevents offer-before-status race from displaying discounted price on unavailable SKU', async () => {
    const fetchMock = (url) => {
      if (url === '/api/offer?offer=WALD2026') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            active: true,
            prices: {
              SKU_LMS_SPOKEN_ARABIC: { originalPriceInr: 1499, payableInr: 749.5 },
              SKU_BOOK_KHALIJI_STORIES: { originalPriceInr: 499, payableInr: 249.5 }
            }
          })
        });
      }
      return new Promise((resolve) => {
        setImmediate(() => resolve({
          ok: true,
          json: async () => ({ salesEnabled: true, unavailableSkus: ['SKU_LMS_SPOKEN_ARABIC'] })
        }));
      });
    };
    const { cards } = await runPricingScript(fetchMock);
    assert.equal(cards.SKU_LMS_SPOKEN_ARABIC.cta.getAttribute('aria-disabled'), 'true');
    assert.equal(cards.SKU_LMS_SPOKEN_ARABIC.priceEl.innerHTML, '', 'unavailable SKU never flashed sale price');
    assert.match(cards.SKU_BOOK_KHALIJI_STORIES.priceEl.innerHTML, /₹249\.50/);
  });

  test('aborts hung API calls using AbortController timeout and clears timers', async () => {
    const aborted = [];
    const fetchMock = (url, opts) => new Promise((_, reject) => {
      opts.signal.addEventListener('abort', () => {
        aborted.push(url);
        reject(new Error('AbortError'));
      });
    });
    const { banners, timers } = await runPricingScript(fetchMock);
    assert.equal(timers.length, 2);
    assert.equal(timers[0].ms, 5000);
    assert.equal(timers[1].ms, 5000);
    timers.forEach((t) => t.fn());
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(aborted.length, 2);
    assert.equal(banners.length, 1);
    assert.match(banners[0].textContent, /availability could not be confirmed/i);
    assert.ok(timers.every((t) => t.cleared), 'all timeout handles cleared');
  });
});
