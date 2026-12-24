// Not part of npm test (needs playwright-core + Chrome): npm i --no-save playwright-core && node tests/ui/checkout-ui.mjs public
// Browser regression for public/index.html checkout: offer code only with eligible SKUs; unavailable products blocked.
// Usage: node checkout-ui.mjs <public-dir>. Network: /api/offer and /api/storefront/status are mocked;
// /api/order/create is captured and answered with a failure (no Razorpay, no charge).
import { chromium } from 'playwright-core';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
const root = process.argv[2];
const srv = http.createServer(async (req, res) => {
  const p = path.join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname === '/' ? '/index.html' : new URL(req.url, 'http://x').pathname));
  try { const b = await readFile(p); res.writeHead(200, { 'content-type': p.endsWith('.html') ? 'text/html' : p.endsWith('.js') ? 'text/javascript' : p.endsWith('.css') ? 'text/css' : 'application/octet-stream' }); res.end(b); }
  catch { res.writeHead(404); res.end(); }
}).listen(0);
const base = `http://127.0.0.1:${srv.address().port}/`;
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const PRICES = { SKU_BOOK_KHALIJI_STORIES: { originalPriceInr: 499, payableInr: 249 }, SKU_LMS_SPOKEN_ARABIC: { originalPriceInr: 1499, payableInr: 749 }, SKU_BUNDLE_ALL_IN_ONE: { originalPriceInr: 1998, payableInr: 998 } };
async function run(name, { offerSkus, unavailable }, steps) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.addInitScript(() => { window.Razorpay = function () { return { open() {}, on() {} }; }; });
  const page = await ctx.newPage();
  const orders = []; const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('**/*', (r) => { const u = r.request().url(); return u.startsWith(base) ? r.continue() : r.abort(); });
  await page.route('**/api/offer**', (r) => r.fulfill({ json: offerSkus.length ? { active: true, code: 'WALD2026', endsAt: '2026-12-31T23:59:59+05:30', prices: Object.fromEntries(offerSkus.map((s) => [s, PRICES[s]])) } : { active: false } }));
  await page.route('**/api/storefront/status', (r) => r.fulfill({ json: { salesEnabled: true, message: null, unavailableSkus: unavailable, unavailableMessage: 'Temporarily unavailable' } }));
  await page.route('**/api/order/create', (r) => { orders.push(JSON.parse(r.request().postData())); return r.fulfill({ status: 503, json: { success: false, error: 'test stop' } }); });
  await page.goto(base, { waitUntil: 'load' });
  await page.waitForTimeout(600);
  const buy = async (sku) => {
    await page.evaluate((s) => selectProduct(s), sku);
    await page.fill('#cust-name', 'Test Buyer'); await page.fill('#cust-email', 'buyer@example.com');
    await page.evaluate(() => handleCheckoutSubmit(new Event('submit')));
    await page.waitForTimeout(300);
    return orders.at(-1);
  };
  await steps({ page, buy, orders });
  assert.deepEqual(errors, [], name + ': page errors ' + errors.join('; '));
  await ctx.close(); console.log('ok -', name);
}
try {
  await run('no offer: regular checkout sends no promo code', { offerSkus: [], unavailable: [] }, async ({ buy }) => {
    const o = await buy('SKU_BOOK_KHALIJI_STORIES'); assert.equal(o.sku, 'SKU_BOOK_KHALIJI_STORIES'); assert.equal(o.promoCode, undefined);
  });
  await run('Reader-only offer: Reader gets WALD2026, Course switched to checks out at regular price', { offerSkus: ['SKU_BOOK_KHALIJI_STORIES'], unavailable: [] }, async ({ buy, page }) => {
    assert.equal((await buy('SKU_BOOK_KHALIJI_STORIES')).promoCode, 'WALD2026');
    assert.equal((await buy('SKU_LMS_SPOKEN_ARABIC')).promoCode, undefined);
    assert.equal((await buy('SKU_BUNDLE_ALL_IN_ONE')).promoCode, undefined);
    assert.equal((await buy('SKU_BOOK_KHALIJI_STORIES')).promoCode, 'WALD2026');
    assert.match(await page.textContent('#pa-public-offer-banner'), /half price on the Digital Arabic Reader until/);
  });
  await run('full offer: every product carries the code', { offerSkus: Object.keys(PRICES), unavailable: [] }, async ({ buy }) => {
    for (const s of Object.keys(PRICES)) assert.equal((await buy(s)).promoCode, 'WALD2026');
  });
  await run('LMS down: Course and Bundle cannot be selected or ordered; Reader still sells', { offerSkus: ['SKU_BOOK_KHALIJI_STORIES'], unavailable: ['SKU_LMS_SPOKEN_ARABIC', 'SKU_BUNDLE_ALL_IN_ONE'] }, async ({ page, buy, orders }) => {
    assert.equal(await page.evaluate(() => selectedSku), 'SKU_BOOK_KHALIJI_STORIES'); // default bundle moved to Reader
    await page.evaluate(() => selectProduct('SKU_BUNDLE_ALL_IN_ONE'));
    assert.equal(await page.evaluate(() => selectedSku), 'SKU_BOOK_KHALIJI_STORIES');
    assert.equal(await page.getAttribute('#card-lms', 'data-unavailable'), 'true');
    assert.match(await page.textContent('#card-bundle'), /Temporarily unavailable for new purchases/);
    const o = await buy('SKU_LMS_SPOKEN_ARABIC');
    assert.equal(o.sku, 'SKU_BOOK_KHALIJI_STORIES'); assert.equal(o.promoCode, 'WALD2026');
    assert.ok(orders.every((x) => x.sku === 'SKU_BOOK_KHALIJI_STORIES'));
  });
  await run('LMS down: every main button offers the Reader at its live price, never the package', { offerSkus: ['SKU_BOOK_KHALIJI_STORIES'], unavailable: ['SKU_LMS_SPOKEN_ARABIC', 'SKU_BUNDLE_ALL_IN_ONE'] }, async ({ page }) => {
    const ctas = await page.$$eval('[data-main-cta-price]', (els) => els.map((e) => e.textContent));
    assert.ok(ctas.length >= 3); assert.ok(ctas.every((t) => t === '\u20b9249'), ctas.join());
    assert.ok((await page.$$eval('[data-main-cta-label]', (els) => els.map((e) => e.textContent))).every((t) => t === 'Get the Digital Reader'));
    assert.match(await page.textContent('#digital-book'), /Enroll with Book \(\u20b9249\)/);
  });
  await run('full offer: buttons, cards and total all show 998 / 749 / 249', { offerSkus: Object.keys(PRICES), unavailable: [] }, async ({ page }) => {
    for (const [sku, pay] of [['SKU_BUNDLE_ALL_IN_ONE', '\u20b9998'], ['SKU_LMS_SPOKEN_ARABIC', '\u20b9749'], ['SKU_BOOK_KHALIJI_STORIES', '\u20b9249']]) {
      const shown = await page.$$eval(`[data-live-price="${sku}"]`, (els) => els.map((e) => e.textContent));
      assert.ok(shown.length && shown.every((t) => t.endsWith(pay)), sku + shown.join());
      await page.evaluate((x) => selectProduct(x), sku);
      assert.equal(await page.textContent('#package-total-display'), pay);
    }
  });
  await run('offer ends while the page is open: regular prices return and no code is sent', { offerSkus: Object.keys(PRICES), unavailable: [] }, async ({ page, buy }) => {
    await page.evaluate(() => endPublicOffer());
    assert.equal(await page.$('#pa-public-offer-banner'), null);
    assert.ok((await page.$$eval('[data-live-price="SKU_BOOK_KHALIJI_STORIES"]', (els) => els.map((e) => e.textContent))).every((t) => t === '\u20b9499'));
    assert.equal(await page.textContent('#btn-price-badge'), '\u20b91,998');
    assert.equal((await buy('SKU_BOOK_KHALIJI_STORIES')).promoCode, undefined);
  });
  await run('server says the offer expired: buyer sees the new price and must press again', { offerSkus: Object.keys(PRICES), unavailable: [] }, async ({ page, orders }) => {
    await page.route('**/api/order/create', (r) => { orders.push(JSON.parse(r.request().postData())); return r.fulfill({ status: 400, json: { success: false, code: 'PROMO_EXPIRED', error: 'This offer has ended. You have not been charged.' } }); });
    await page.evaluate(() => selectProduct('SKU_BOOK_KHALIJI_STORIES'));
    await page.fill('#cust-name', 'Test Buyer'); await page.fill('#cust-email', 'buyer@example.com');
    await page.evaluate(() => handleCheckoutSubmit(new Event('submit'))); await page.waitForTimeout(300);
    assert.equal(orders.length, 1);
    assert.match(await page.textContent('#checkout-error'), /not been charged.*regular price is now \u20b9499/);
    assert.equal(await page.textContent('#btn-price-badge'), '\u20b9499');
    assert.equal(await page.isDisabled('#submit-pay-btn'), false);
  });
} finally { await browser.close(); srv.close(); }
