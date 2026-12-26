import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const tracking = fs.readFileSync(new URL('../public/tracking.js', import.meta.url), 'utf8');

test('CRO storefront preserves all three independent product journeys with comparison table', () => {
  assert.ok(html.includes('href="/?product=reader"'));
  assert.ok(html.includes('href="/?product=course"'));
  assert.ok(html.includes('href="/?product=bundle"'));
  assert.ok(html.includes('data-cro="compare"'));
  assert.ok(html.includes('English meanings &amp; Fusha notes'));
  assert.ok(html.includes('Malayalam-medium videos'));
});

test('real product previews are lazy-loaded, optimised, and free of stale lifetime videos', () => {
  const mediaFiles = fs.readdirSync(new URL('../public/media/', import.meta.url));
  assert.deepEqual(mediaFiles.sort(), ['lms-course-poster.jpg', 'package-both.jpg', 'reader-sample-poster.jpg']);
  const section = html.match(/<section id="product-demos"[\s\S]*?<\/section>/)?.[0] || '';
  const imgs = section.match(/<img[^>]*>/g) || [];
  assert.equal(imgs.length, 3);
  for (const img of imgs) {
    assert.match(img, /loading="lazy"/);
    assert.match(img, /decoding="async"/);
  }
  assert.doesNotMatch(html, /lifetime access/i);
});

test('prominent WhatsApp CTAs, Gulf card FAQ, and honest Reader language FAQ exist', () => {
  assert.ok(html.includes('hero_whatsapp'));
  assert.ok(html.includes('sticky_mobile_wa'));
  assert.ok(html.includes('international Visa and Mastercard') || html.includes('International Visa and Mastercard'));
  assert.ok(html.includes('Does the Digital Reader include Malayalam explanations?'));
  assert.doesNotMatch(html, /testimonial|5-star review|1000\+ happy/i);
});

test('tracking.js emits device_type, custom demo events, and checkout_abandoned only after consent', () => {
  const calls = [];
  const listeners = {};
  const local = new Map([['pa_measurement_consent_v1', 'granted']]);
  const session = new Map();
  const doc = {
    cookie: '', title: 'Peregrine', readyState: 'complete',
    querySelector: (sel) => /google-analytics-id/.test(sel) ? { content: 'G-TEST' } : null,
    createElement: () => ({ style: {}, setAttribute() {}, remove() {}, querySelectorAll: () => [] }),
    getElementsByTagName: () => [{ parentNode: { insertBefore() {} } }],
    getElementById: () => null,
    head: { appendChild() {} },
    body: { appendChild() {} },
    addEventListener() {}
  };
  const win = {
    innerWidth: 390,
    location: { search: '?utm_source=meta', origin: 'https://peregrineacademy.in', pathname: '/', href: 'https://peregrineacademy.in/' },
    addEventListener: (e, fn) => { listeners[e] = fn; },
    document: doc
  };
  const ctx = { window: win, document: doc, localStorage: { getItem: (k) => local.get(k) ?? null, setItem: (k, v) => local.set(k, v) }, sessionStorage: { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, v) }, URLSearchParams, JSON, Date, RegExp, Math, Number, String, decodeURIComponent, encodeURIComponent };
  vm.createContext(ctx);
  vm.runInContext(tracking, ctx);
  win.gtag = (...a) => calls.push(a);

  win.paTrack('begin_checkout', { sku: 'SKU_BOOK_KHALIJI_STORIES', name: 'Reader', priceInr: 249.5 });
  win.paTrackWhatsApp('arabic', 'hero_whatsapp');
  win.paTrackEvent('demo_play', { product: 'SKU_BOOK_KHALIJI_STORIES' });
  listeners.pagehide();

  const begin = calls.find((c) => c[1] === 'begin_checkout');
  const wa = calls.find((c) => c[1] === 'generate_lead');
  const demo = calls.find((c) => c[1] === 'demo_play');
  const abandon = calls.find((c) => c[1] === 'checkout_abandoned');
  assert.equal(begin[2].device_type, 'mobile');
  assert.equal(wa[2].device_type, 'mobile');
  assert.equal(demo[2].device_type, 'mobile');
  assert.equal(abandon[2].sku, 'SKU_BOOK_KHALIJI_STORIES');
  assert.equal(abandon[2].device_type, 'mobile');
});

test('claims stay true: no untested card promise, no saving the Package does not give, honest sample terms', () => {
  assert.doesNotMatch(html, /Gulf cards|Best Combined Value|Best value|genuine learner feedback|Lessons 1–2 are free/i);
  assert.match(html, /We ask for your email after the first pages/);
});

test('an unfinished checkout is never a purchase, and a finished one is never reported as abandoned', () => {
  const run = (consent) => {
    const calls = [], listeners = {}, local = new Map([['pa_measurement_consent_v1', consent]]), session = new Map();
    const doc = { cookie: '', title: 'P', readyState: 'complete', querySelector: (s) => /meta-pixel-id/.test(s) ? { content: '1' } : null, createElement: () => ({ style: {}, setAttribute() {}, remove() {}, querySelectorAll: () => [] }), getElementsByTagName: () => [{ parentNode: { insertBefore() {} } }], getElementById: () => null, head: { appendChild() {} }, body: { appendChild() {} }, addEventListener() {} };
    const win = { innerWidth: 390, location: { search: '', origin: 'https://x', pathname: '/', href: 'https://x/' }, addEventListener: (e, f) => { listeners[e] = f; }, document: doc };
    const store = (m) => ({ getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) });
    vm.runInNewContext(tracking, { window: win, document: doc, localStorage: store(local), sessionStorage: store(session), URLSearchParams, JSON, Date, RegExp, Math, Number, String, decodeURIComponent, encodeURIComponent });
    if (win.fbq) win.fbq = (...a) => calls.push(a);
    return { win, calls, leave: () => listeners.pagehide() };
  };
  const product = { sku: 'SKU_BOOK_KHALIJI_STORIES', name: 'Reader', priceInr: 249.5 }, names = (r) => r.calls.map((c) => c[1]);
  const left = run('granted'); left.win.paTrack('begin_checkout', product); left.leave(); left.leave();
  assert.deepEqual(names(left), ['InitiateCheckout', 'checkout_abandoned']);
  const paid = run('granted'), order = { orderNumber: 'PRGN-1', sku: product.sku, amountInr: 249.5, items: [] }; paid.win.paTrack('begin_checkout', product); paid.win.paTrack('purchase', null, order); paid.win.paTrack('purchase', null, order); paid.leave();
  assert.deepEqual(names(paid), ['InitiateCheckout', 'Purchase']); assert.equal(paid.calls[1][3].eventID, 'PRGN-1');
  const no = run('denied'); no.win.paTrack('begin_checkout', product); no.win.paTrackEvent('sample_click', {}); no.win.paTrackWhatsApp('arabic', 'x'); no.win.paTrack('purchase', null, order); no.leave();
  assert.equal(no.calls.length, 0);
});
