# Marketing & Profitability

## Products and claims you may use (verified in code)
| Product | Price | Access | Approved claims |
|---|---|---|---|
| Arabic Digital Reader | ₹499 one-time | Lifetime | 40 story lessons; **950** native audio clips; word glosses; mobile + desktop |
| Spoken Arabic LMS Course | ₹1,499 one-time | 1 year | Structured course advertised as 30 hours |
| Complete Arabic Learning Package | ₹1,998 one-time | Reader lifetime + LMS 1 year | Both products. It is **not a discount** (₹1,499 + ₹499). |
| AI Speaking Partner | — | — | "Limited free preview" only |

Avoid: strike-through prices, "% off", "save", "launch offer", "first 99", "free month", 952/955 clips, certificates/NHEQF credit claims (not verified), international pricing, subscriptions.

## Landing URLs (use these in ads)
- Reader: `https://www.peregrineacademy.in/?product=reader&utm_source=…`
- Course: `…/?product=course&utm_…`  · Package: `…/?product=bundle&utm_…`
UTM convention: `utm_source=facebook|instagram|google|chatgpt`, `utm_medium=paid_social|cpc`, `utm_campaign=reader_499|course_1499|bundle_1998`, `utm_content=<creative id>`.

## Measurement (after setting IDs, see PRODUCTION_CONFIGURATION)
| Event | Meta | GA4 | Google Ads | ChatGPT Ads |
|---|---|---|---|---|
| Page view | PageView | page_view | — | page_viewed |
| Product view / select | ViewContent / SelectProduct (custom) | view_item / select_item | — | contents_viewed |
| Checkout start | InitiateCheckout | begin_checkout | — | checkout_started |
| Verified purchase | Purchase (browser + **server CAPI**, same event id = order number) | purchase (transaction_id) | conversion (send_to, value, transaction_id) | order_created (amount in paise, event_id) |
All browser tags load only after the visitor clicks "Allow". UTMs are kept for your own report regardless; click IDs and Meta browser IDs only with consent. Server CAPI is skipped when consent was declined.
Setup: Meta — Pixel/dataset id + CAPI token, verify domain, optimise for Purchase. Google Ads — Purchase conversion, "use transaction value", count "one", auto-tagging on; mark `purchase` as key event in GA4. ChatGPT Ads — only if your account has pixel access; confirm in Ads Manager's pixel validation that `amount` is read in paise.

## Profitability report
Supabase view `storefront_sales_report` (paid orders only, no customer PII): gross, Razorpay fee incl. GST on fee, refunds, net collected, source, UTM fields, consent, delivered.
```bash
cd ~/peregrine-academy-storefront   # release branch
SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=… node scripts/export-sales-report.mjs \
  --from 2026-12-01 --to 2026-12-31 --spend meta=5000 --spend google=3000 > dec.csv
```
The summary (stderr) prints per source: orders, gross, net, **CAC = spend ÷ orders**, **ROAS = gross ÷ spend**, contribution = net − spend.

**Not profit:** gross revenue and ROAS ignore GST payable on your sales (if registered), hosting, AI usage, email costs and your time. Contribution profit = net collected − ad spend − GST payable − variable costs.

Break-even ROAS ≈ 1.03× after Razorpay fees alone; ≈ 1.25× if 18% GST is payable on sales (confirm with your accountant).

## ₹10,000 test plan
Separate ad sets for Reader (₹499) and Package (₹1,998). Judge only on server-verified Purchase. After ≥ ₹3,000 spend per channel, keep channels above break-even ROAS; release the ₹10,000 reserve only to those.
