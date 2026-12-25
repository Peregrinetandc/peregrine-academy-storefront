/* Year-end sale panel shared by the home and pricing pages. Prices, products and the end time come only from /api/offer. */
(function () {
  var NAMES = {
    SKU_BOOK_KHALIJI_STORIES: ['Digital Reader', 'One year of access'],
    SKU_LMS_SPOKEN_ARABIC: ['Spoken Arabic Course', 'One year, taught in Malayalam'],
    SKU_BUNDLE_ALL_IN_ONE: ['Complete Package', 'Reader and Course together']
  };
  var CSS = '#pa-public-offer-banner{background:#052e26;color:#fff;padding:28px 16px;text-align:center;font-family:inherit}' +
    '#pa-public-offer-banner .s-in{max-width:960px;margin:0 auto}' +
    '#pa-public-offer-banner h2{margin:0;font-family:Georgia,"Times New Roman",serif;font-weight:700;font-size:clamp(22px,5.4vw,36px);line-height:1.2;color:#f3dfa2;text-wrap:balance}' +
    '#pa-public-offer-banner .s-ml{margin:10px 0 0;font-size:clamp(18px,4.6vw,24px);font-weight:700;line-height:1.5}' +
    '#pa-public-offer-banner .s-grid{display:grid;gap:10px;margin:20px auto 0}' +
    '@media(min-width:720px){#pa-public-offer-banner .s-grid{grid-auto-flow:column;grid-auto-columns:1fr;gap:14px}}' +
    '#pa-public-offer-banner a.s-card{display:grid;grid-template-columns:1fr auto;align-items:center;gap:2px 12px;text-align:left;text-decoration:none;color:#0f172a;background:#fff;border-radius:12px;padding:14px 16px;min-height:44px}' +
    '#pa-public-offer-banner a.s-card:hover{background:#fdf8e8}#pa-public-offer-banner a.s-card:focus-visible{outline:3px solid #f3dfa2;outline-offset:2px}' +
    '#pa-public-offer-banner .s-name{font-weight:700;font-size:15px}#pa-public-offer-banner .s-note{grid-column:1;font-size:13px;color:#475569}' +
    '#pa-public-offer-banner .s-price{grid-column:2;grid-row:1/3;text-align:right;white-space:nowrap}' +
    '#pa-public-offer-banner s{display:block;font-size:14px;color:#64748b}#pa-public-offer-banner .s-now{font-size:22px;font-weight:800;color:#064e3b}' +
    '#pa-public-offer-banner .s-end{margin:16px 0 0;font-size:14px;color:#d1e7df}';

  function inr(n) {
    n = Number(n);
    var whole = Number.isInteger(n);
    return '\u20b9' + n.toLocaleString('en-IN', { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 });
  }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; }

  /** Builds the panel for the products actually on sale now. Returns null when there are none. */
  function build(offer, linkFor, onPick) {
    var skus = Object.keys(NAMES).filter(function (s) { return offer && offer.prices && offer.prices[s]; });
    if (!skus.length) return null;
    var box = el('section'); box.id = 'pa-public-offer-banner'; box.setAttribute('aria-label', 'Year-end sale');
    var style = el('style'); style.textContent = CSS; box.appendChild(style);
    var inner = el('div', 's-in'); box.appendChild(inner);
    inner.appendChild(el('h2', '', 'GRAND YEAR-END SALE \u2014 50%\u00a0OFF ' + (skus.length === 3 ? 'ALL THREE PRODUCTS' : skus.map(function (s) { return 'THE ' + NAMES[s][0].toUpperCase(); }).join(' AND '))));
    var ml = el('p', 's-ml', '\u0d2a\u0d15\u0d41\u0d24\u0d3f \u0d35\u0d3f\u0d32\u0d2f\u0d3f\u0d7d \u0d05\u0d31\u0d2c\u0d3f \u0d2a\u0d20\u0d3f\u0d15\u0d4d\u0d15\u0d3e\u0d02!'); ml.lang = 'ml'; inner.appendChild(ml);
    var grid = el('div', 's-grid'); inner.appendChild(grid);
    skus.forEach(function (sku) {
      var p = offer.prices[sku];
      var a = el('a', 's-card'); a.href = linkFor(sku); a.setAttribute('data-sale-sku', sku);
      a.appendChild(el('span', 's-name', NAMES[sku][0])); a.appendChild(el('span', 's-note', NAMES[sku][1]));
      var price = el('span', 's-price'); price.appendChild(el('s', '', inr(p.originalPriceInr))); price.appendChild(el('span', 's-now', inr(p.payableInr))); a.appendChild(price);
      a.setAttribute('aria-label', NAMES[sku][0] + ', ' + inr(p.payableInr) + ', was ' + inr(p.originalPriceInr));
      if (onPick) a.addEventListener('click', function () { onPick(sku); });
      grid.appendChild(a);
    });
    var end = offer.endsAt ? new Date(offer.endsAt) : null;
    if (end && !isNaN(end)) inner.appendChild(el('p', 's-end', 'Offer ends ' + end.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' }) + ', 11:59 PM IST. One-time payment, no renewals.'));
    return box;
  }
  window.paSale = { build: build, inr: inr };
})();
