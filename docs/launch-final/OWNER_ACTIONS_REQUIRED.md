# Owner Actions Required (single consolidated list)

Do these in order. Nothing here requires code changes. Never paste secrets into chat or git.

## Before deploying
1. **Rotate the Reader Supabase secret key.** A random-looking `sb_secret_…` (40 chars) and two `sb_publishable_…` keys were committed in `khaliji-arabic-through-stories/.env.example` on 2026-10-12 (commit `7042077`) and are on `origin/main`. Supabase → Reader project → Settings → API Keys → roll the secret key; update Vercel env. Removed from the file on the release branch (`5477f92`) but it remains in history. Check whether the GitHub repo is/was public.
2. **Delete default LMS test accounts if they exist in production.** `LMS-Peregrine/supabase/test_accounts.sql` documents plaintext passwords for `admin@`, `instructor@`, `learner@peregrine.lms`. In LMS Supabase → Authentication → Users, search `peregrine.lms`; delete or reset.
3. **Decide the legal entity** shown on all three sites and on invoices: storefront says *Peregrine Training & Consulting*, Reader JSON-LD says *Peregrine Innovation LLP*, LMS says *Peregrine T&C*. Confirm which owns the Razorpay account and whether GST invoices are required (ask your accountant). Claude changed none of these.
4. **Generate four random secrets (≥32 chars each)** e.g. `openssl rand -hex 32`: `LMS_API_KEY` (storefront + LMS), `BUNDLE_HANDOFF_SECRET` (storefront + Reader), `ADMIN_API_TOKEN` (storefront only, keep private).
5. **Razorpay (live)**: copy `rzp_live_` key id + secret into Netlify (storefront) and Vercel (Reader). Create webhook `https://peregrineacademy.in/api/webhook/razorpay`, event `payment.captured`, new secret → `RAZORPAY_WEBHOOK_SECRET`.
6. **Email**:
   - LMS Supabase → Authentication → SMTP: configure a real SMTP sender (built-in mailer is rate-limited; invites would not arrive at scale).
   - Storefront confirmation + recovery emails: create a Resend account (free tier exists — your billing decision), verify `peregrineacademy.in` (SPF/DKIM DNS in Cloudflare), set `EMAIL_PROVIDER=resend`, `RESEND_API_KEY`, `EMAIL_FROM`. Without this, buyers still see access links on screen but receive no email and "Email my access links" does nothing.
7. **Set all environment variables** per `PRODUCTION_CONFIGURATION.md`.
8. **Approve and apply database migrations** per `DATABASE_MIGRATION_PLAN.md` (backup first).
9. **Build natively on the Mac** (Claude's shell cannot run macOS-native bundlers): in each `.claude-launch/release` worktree run `npm install` if needed, `npm run build`; commit any regenerated `api/*.js` (Reader). Then merge `release/launch-mvp` into each repo's deploy branch and push (see `DEPLOYMENT_RUNBOOK.md`).

## After deploying
10. Smoke tests in `DEPLOYMENT_RUNBOOK.md` §4.
11. **One real ₹499 purchase with your own card**, then ₹1,499 and ₹1,998 if you wish; confirm emails, Reader claim and LMS access; refund from the Razorpay dashboard if desired (your decision).
12. Ad accounts: set `NEXT_PUBLIC_META_PIXEL_ID`, `META_CAPI_ACCESS_TOKEN`, `NEXT_PUBLIC_GA4_MEASUREMENT_ID`, `NEXT_PUBLIC_GOOGLE_ADS_CONVERSION_ID/LABEL`, `NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID` (only if eligible); redeploy storefront; verify in each platform's test tool.
13. Cloudflare: add one rate-limit rule for `POST /api/order/create` and `/api/order/resend-access` (e.g. 20/min per IP).
14. Only then start ads.

## Decisions Claude deliberately did not make
- Whether to keep LMS self-checkout (default now: redirect to storefront; `LMS_DIRECT_CHECKOUT_ENABLED=true` re-enables).
- Whether existing ₹1 test purchasers (status `LIVE_TEST_PAID`) should keep Reader access — they no longer do.
- Refund policy automation (refunds stay manual).
- AI Speaking Partner commercial terms (stays a limited free preview).
