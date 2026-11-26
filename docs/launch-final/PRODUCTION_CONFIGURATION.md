# Production Configuration

## Hosting (verified from live response headers, 2026-11-26)
| Site | Host | Deploy branch |
|---|---|---|
| peregrineacademy.in (storefront) | **Netlify** behind Cloudflare (`x-nf-request-id`, `cf-ray`) | _Assumption_: `main` (remote default). Local work sits on `design/homepage-signature-transformation`, which is pushed but not merged. Confirm in Netlify → Site → Build & deploy. |
| arabic.peregrineacademy.in (Reader) | **Vercel** (`x-vercel-id`) | _Assumption_: `main`. Confirm in Vercel → Project → Git. |
| learn.peregrineacademy.in (LMS) | Next.js behind Cloudflare; host not identifiable from headers | `master` (remote default). Confirm with whoever deploys it. |

## Authoritative tracking method
Ad/analytics **public IDs are Netlify environment variables** injected into `public/index.html` by `build.js` at deploy time (validated & escaped). `public/tracking.js` is the only tracker. Meta CAPI token is server-only.

## Storefront (Netlify → Site configuration → Environment variables)
| Variable | Value | Secret? |
|---|---|---|
| `RAZORPAY_KEY_ID` | `rzp_live_…` | no (public id) |
| `RAZORPAY_KEY_SECRET` | live secret | **yes** |
| `RAZORPAY_WEBHOOK_SECRET` | webhook secret | **yes** |
| `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` | storefront Supabase project | key **yes** |
| `LMS_API_URL` | `https://learn.peregrineacademy.in` | no |
| `LMS_API_KEY` | random ≥32 (same as LMS) | **yes** |
| `READER_API_URL` | `https://arabic.peregrineacademy.in` | no |
| `BUNDLE_HANDOFF_SECRET` | random ≥32 (same as Reader) | **yes** |
| `ADMIN_API_TOKEN` | random ≥32 | **yes** |
| `EMAIL_PROVIDER` / `RESEND_API_KEY` / `EMAIL_FROM` / `EMAIL_REPLY_TO` | `resend` / key / `Peregrine Academy <no-reply@peregrineacademy.in>` / `hello@peregrinehub.com` | key **yes** |
| `SUPPORT_EMAIL` | `hello@peregrinehub.com` | no |
| `NEXT_PUBLIC_META_PIXEL_ID` | Pixel id | no |
| `META_CAPI_ACCESS_TOKEN` | Events Manager token | **yes** |
| `META_CAPI_TEST_EVENT_CODE` | only while testing | no |
| `NEXT_PUBLIC_GA4_MEASUREMENT_ID` | `G-…` | no |
| `NEXT_PUBLIC_GOOGLE_ADS_CONVERSION_ID` / `_LABEL` | `AW-…` / label | no |
| `NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID` | ChatGPT Ads pixel id (if eligible) | no |
| **Must be unset** | `LMS_SERVICE_ROLE_KEY`, `STOREFRONT_SIMULATE_FULFILLMENT` | |

## Reader (Vercel → Project → Settings → Environment Variables, Production)
`PAID_ACCESS_ENABLED=true` (needed for existing paid access checks) · `RAZORPAY_KEY_ID`/`RAZORPAY_KEY_SECRET` (live; used only if direct checkout re-enabled) · `BUNDLE_HANDOFF_SECRET` (= storefront) · `BUNDLE_READER_PRODUCT_KEY=khaliji-book` · `BUNDLE_READER_ACCESS_ENABLED=true` · `VITE_BUNDLE_READER_ACCESS_ENABLED=true` (build-time) · `AI_PRO_CHECKOUT_ENABLED=false` · new rotated `SUPABASE_SECRET_KEY` · optional `STOREFRONT_READER_CHECKOUT_URL`. **Unset**: `READER_DIRECT_CHECKOUT_ENABLED`, `LIVE_TEST_ONE_RUPEE_*`, `TEST_MODE_ALLOWED_AUTH_IDS`.
Supabase Auth → URL configuration: allow `https://arabic.peregrineacademy.in/claim**`.

## LMS
`LMS_API_KEY` (or `LMS_ENROLLMENT_SECRET`) = storefront value · `NEXT_PUBLIC_SITE_URL=https://learn.peregrineacademy.in` · `BUNDLE_SALES_ENABLED=false` · optional `STOREFRONT_COURSE_IDS`, `STOREFRONT_CHECKOUT_URL` · **unset** `LMS_DIRECT_CHECKOUT_ENABLED`. Supabase Auth: custom SMTP; redirect allow-list includes `https://learn.peregrineacademy.in/login**`.

## Razorpay dashboard
Webhook URL `https://peregrineacademy.in/api/webhook/razorpay`, event `payment.captured`. Keep the LMS's existing course webhook for historical orders.

## DNS (Cloudflare)
Resend SPF/DKIM records for `peregrineacademy.in`; rate-limit rule on `/api/order/*`.
