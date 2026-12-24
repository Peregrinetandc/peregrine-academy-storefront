# Year-end offer configuration

The price authority is `src/config/promotions.ts` (offer) and `src/config/products.ts` (regular prices).
The Reader reads the live offer from `/api/offer`; no other app stores an offer price.

| Product | Regular | Offer |
|---|---:|---:|
| Digital Reader (`SKU_BOOK_KHALIJI_STORIES`) | ₹499 | ₹249 |
| LMS Course (`SKU_LMS_SPOKEN_ARABIC`) | ₹1,499 | ₹749 |
| Complete Package (`SKU_BUNDLE_ALL_IN_ONE`) | ₹1,998 | ₹998 |

- The offer ends after 31 December 2026, 23:59:59.999 IST. Regular prices apply from 1 January 2027, 00:00:00 IST, with no action needed.
- The server sets every amount. Prices sent by a browser are ignored.
- The offer applies even if the page could not load it. A page still sending the code after midnight is refused with a message and nothing is charged.
- An order created before midnight keeps the amount it was created with.
- The student code `MESREADER130` (₹130) is separate and has no end date. Set `STUDENT_OFFER_ENABLED=false` to close it.

## Switches (Netlify environment, then redeploy)

| Variable | Set on 17 December | To sell all three products |
|---|---|---|
| `WALD_OFFER_ENABLED` | `true` | `true` |
| `WALD_OFFER_SKUS` | Reader only | delete it, otherwise Course and Package sell at regular price |
| `STOREFRONT_UNAVAILABLE_SKUS` | Course, Package | delete it |

Change the last two together.

## Before reopening Course and Package

The storefront opens the course page before every Course or Package order and refuses the sale if it does not answer.
That catches an outage. It does not prove the learner can study, so check these by hand with a test learner:

1. Email and Google sign-in
2. Lesson video plays, next lesson opens, progress is saved after signing out and in
3. A test enrolment from the storefront appears once, and lasts one year
4. An account without enrolment cannot open lessons
5. The LMS stays up for 48 hours
