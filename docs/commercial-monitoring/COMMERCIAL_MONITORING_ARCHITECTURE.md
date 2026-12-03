# Commercial Monitoring — Architecture

Status: **implemented and tested locally (12 dedicated tests, full suite passing); production deployment pending** — see "Deployment status" at the end. This document must be updated with live evidence after deployment.

## Purpose
Server-side, read-only monitoring of Peregrine Academy's paid launch (Meta campaign 120256131162340063) that runs on existing production infrastructure and does not depend on the owner's MacBook, Chrome or the Claude desktop app.

## Components (all on existing infrastructure)

| Component | Where | Schedule / trigger | Role |
|---|---|---|---|
| `netlify/functions/commercial-monitor.ts` | Netlify (site 9e75f3df…, production deploys only) | `22 * * * *` UTC = every hour at :52 IST | Collect, store, reconcile, alert, daily report |
| `netlify/functions/commercial-ops.ts` | Netlify | HTTP `/api/commercial/*` | Health probe (public, minimal), dashboard data, manual run, test notification (management token) |
| `public/ops/commercial.html` | Netlify static | on demand | Internal dashboard (noindex; data only with management token) |
| `src/lib/commercial/sources.ts` | code | — | Meta, Razorpay, Supabase orders, website probe (GET only) |
| `src/lib/commercial/analysis.ts` | code | — | Reconciliation, profitability, alerts, report text (pure, no I/O) |
| `src/lib/commercial/monitor.ts` | code | — | Orchestration, persistence, de-duplication, recovery |
| Supabase tables `commercial_*` | existing production Supabase | — | History, run log, alert de-dup |
| Resend (existing storefront email) | existing | — | Report and alert delivery to `REPORT_EMAIL` (default peregrine.ptc@gmail.com) |
| `.github/workflows/commercial-watchdog.yml` | GitHub Actions (public repo, free) | every 2 h at :41 UTC | Independent check: website up + monitor ran in last 150 min; failure → GitHub email |

## Data sources and permissions

| Source | Credential (Netlify env, never in code/logs) | Access used | Data |
|---|---|---|---|
| Meta Marketing API v25.0 | `META_ADS_READ_TOKEN` if set, else existing `META_CAPI_ACCESS_TOKEN` | GET only. Requires the Conversions API System User (61596979804313) to have ad account 1542636390610915 assigned with **View performance** only (no ad management). | Campaign/ad status & review feedback, daily per-ad insights since launch (spend, impressions, reach, frequency, CPM, link clicks, CTR, CPC, LPV, checkouts, purchases, purchase value), account-level daily spend, account status, funding display string |
| Razorpay API | existing `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` | GET `/v1/payments`, GET `/v1/refunds` only. Razorpay keys cannot be scope-restricted, so they stay server-side inside the function; nothing is exposed to the dashboard or frontend. | Payment id, order id, status, method, amount, actual fee & GST on fee, refunds, failures |
| Storefront DB (Supabase) | existing `SUPABASE_SERVICE_ROLE_KEY` | REST select (orders, order items); writes only to `commercial_*` tables | Order number, SKU, status, Razorpay ids, attribution (UTM, fbclid, consent), email delivery flags, entitlement rows per platform. Customer name/email/phone are **never selected**. |
| Website | none | GET `/` and `/api/storefront/status` | Availability |

## Reconciliation rules
- A Razorpay payment is a **genuine sale** when it is captured (or later refunded), matches a storefront order by `razorpay_order_id`, and that order is not an owner test (`metadata.ownerUat`, `PRGN-UAT-*`). The first captured payment per order counts; any further captured payment for the same order is a **duplicate** (RED alert; no refund is issued automatically).
- Payments for orders not in the storefront are shown as "non-storefront" and excluded from revenue.
- **Meta-attributed** purchases/revenue come from Meta (its attribution window). **Meta-tagged** orders are genuine orders whose UTM source is Facebook/Instagram/Meta or which carry an fbclid; others are **organic/unattributed**. The two are reported side by side and never forced to match.
- Purchase de-duplication: the browser Pixel and the server CAPI both send `event_id = order number`. If Meta reports more purchases than genuine consenting orders, a "possible duplicate Purchase events" alert is raised.
- Fulfilment: for every genuine paid order the expected platforms (Reader → BOOK_READER; Course → LMS; Package → LMS + BOOK_READER) must be `granted` with a timestamp, and the access email must be recorded as sent. Failures, missing rows, or grants still pending after 20 minutes alert immediately.

## Calculations
- Gross revenue = genuine captured payments. Net collected = gross − refunds of genuine payments.
- Advertising cost = Meta media spend × 1.18 (GST).
- Estimated contribution = net collected − advertising cost − Razorpay fee and GST on fee (actual values from Razorpay; 2% + 18% estimate only where Razorpay returns none) − variable product costs (`COMMERCIAL_VARIABLE_COST_JSON`, currently none measured). Never labelled profit.
- ROAS = Meta-attributed purchase value ÷ media spend before GST. Blended revenue-to-ad-spend = net collected ÷ media spend (reported separately).
- CPA = media spend ÷ Meta-attributed purchases; blended CPA = media spend ÷ genuine orders.
- Prepaid balance = Meta's funding display string where the API exposes it; otherwise a clearly labelled **estimate** = known funding (`META_PREPAID_FUNDED_INR`, default ₹3,593.40) − account spend × 1.18. Runway = balance ÷ (last-3-day average spend × 1.18).

## Data model (migration `20261203200000_commercial_monitoring.sql`, additive only)
`commercial_runs` (execution history, one row per UTC hour = duplicate-run lock), `commercial_ad_daily`, `commercial_account_daily`, `commercial_payments` (keyed by Razorpay payment id), `commercial_refunds` (keyed by refund id), `commercial_fulfilment` (keyed by order number), `commercial_daily_reports` (one per IST date; a trigger makes emailed reports immutable), `commercial_alerts` (one per alert key per IST date). All: RLS on, service_role only, no access for anon/authenticated. Timestamps stored as UTC `timestamptz`; reports display Asia/Kolkata.

## Reliability
- **Duplicate execution**: run slot row per UTC hour (insert-if-absent). Manual runs use their own slot.
- **Duplicate notifications**: alert rows per key per day ("first genuine sale" once ever); daily report sent only if `emailed_at` is empty; Resend idempotency keys as a second layer.
- **Retries / rate limits**: GET retries on network errors, HTTP 5xx, HTTP 429 and Meta throttling codes (4, 17, 32, 613, 80000–80004), bounded to stay inside the 30 s scheduled-function limit; a still-failing source is marked *unavailable* and retried next hour.
- **Missing vs zero**: each source is either available or reported as "unavailable (reason)"; nothing defaults to ₹0.
- **Recovery**: every run re-reads Meta and Razorpay since launch, so missed hours lose nothing; missing daily summaries are back-filled and listed in the next email.
- **Failed-run monitoring**: a run left `running`/`failed`, or no successful run for 135 min, raises an alert at the next run; an exception sends an immediate email; the GitHub watchdog catches the case where Netlify scheduling itself stops.
- **Degraded mode**: if the tables are missing, alerts and the daily report are still sent (de-duplicated by Resend keys) and the report states that history is not stored.

## Security controls
No write calls to Meta or Razorpay exist in this code (tests assert GET-only). Tokens are only in Netlify environment variables, sent in Authorization headers (never URLs), scrubbed from error text, and never logged, stored or emailed. Reports contain order numbers, not customer contact details. Dashboard and management endpoints require `ADMIN_API_TOKEN` (≥32 chars, timing-safe compare); `/ops/*` is noindex, no-store, CSP-restricted. The public health probe returns only run age and status.

## Cost
Netlify scheduled/HTTP functions (≈750 invocations/month), Supabase (small tables), Resend (≈1–5 emails/day), GitHub Actions (public repo) — all within existing free/current plans. **Additional recurring cost: ₹0.**

## Remaining limitations
- Meta reporting depends on the View-performance asset assignment (owner action in Business Settings).
- The prepaid balance may only be available as an estimate if Meta does not return it via the API; top-ups must be added to `META_PREPAID_FUNDED_INR`.
- Access duration and learner onboarding are not independently verifiable from storefront records (Reader tokens are issued for 365 days by the adapter; LMS/Reader activity is not exposed to the storefront).
- Synchronous management endpoints are limited to Netlify's 10 s function timeout; a manual run normally completes in 2–5 s.
- GitHub disables scheduled workflows in repositories with no commits for 60 days.

## Deployment status
_To be completed with evidence after deployment: deploy id, migration result, first scheduled run slot, first email id/time, Meta and Razorpay source status._
