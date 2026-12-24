# Year-end offer configuration

The price authority is `src/config/promotions.ts` (offer) and `src/config/products.ts` (regular prices).
The Reader reads the live offer from `/api/offer`; no other app stores an offer price.

| Product | Regular | Offer |
|---|---:|---:|
| Digital Reader (`SKU_BOOK_KHALIJI_STORIES`) | ₹499 | ₹249.50 |
| LMS Course (`SKU_LMS_SPOKEN_ARABIC`) | ₹1,499 | ₹749.50 |
| Complete Package (`SKU_BUNDLE_ALL_IN_ONE`) | ₹1,998 | ₹999 |

- The offer ends after 31 December 2026, 23:59:59.999 IST. Regular prices apply from 1 January 2027, 00:00:00 IST, with no action needed.
- Offer prices are stored in paise (24950, 74950, 99900), so Razorpay receives exact integers.
- The server sets every amount. Prices sent by a browser are ignored.
- The offer applies even if the page could not load it. A page still sending the code after midnight is refused with a message and nothing is charged.
- An order created before midnight keeps the amount it was created with.
- The student code `MESREADER130` (₹130) is separate and has no end date. Set `STUDENT_OFFER_ENABLED=false` to close it.

## Switches (Netlify environment, then redeploy)

| Variable | Since 24 December 2026 | Use |
|---|---|---|
| `WALD_OFFER_ENABLED` | `true` | set to `false` to stop the offer |
| `WALD_OFFER_SKUS` | removed: offer covers all three products | list SKUs to limit the offer |
| `STOREFRONT_UNAVAILABLE_SKUS` | removed: the live LMS check decides | set to `SKU_LMS_SPOKEN_ARABIC,SKU_BUNDLE_ALL_IN_ONE` to close Course and Package by hand |

## Checks for Course and Package

Before every Course or Package order the storefront confirms two things: the course page opens, and the LMS accepts
our enrolment key (an empty request that enrols nobody). If either fails, the sale is refused before payment, and
`/api/storefront/status` lists both products as unavailable until the LMS recovers (checked at most once a minute).

## If payment succeeds but access does not

1. The buyer sees "Payment received - your access is being set up" and gets an email saying the same.
2. The hourly job retries delivery for 30 days, keeps anything already granted, and emails the access when it completes.
3. The hourly monitor emails a RED alert and shows the order at `/ops/commercial.html`.
4. If an order is still incomplete after two hours, check the payment in Razorpay, then use the admin retry
   (`POST /api/admin/retry` with the order number). Never enrol anyone whose payment is not captured in Razorpay.
