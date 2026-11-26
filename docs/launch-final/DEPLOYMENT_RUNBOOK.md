# Deployment Runbook

Every step that touches production needs the owner's go-ahead. No step makes a payment.

## 0. Prepare (Mac terminal, safe)
```bash
# for each repo: storefront, Reader, LMS
cd ~/peregrine-academy-storefront/.claude-launch/release        # or the Reader / LMS equivalent
npm install            # Reader & LMS only (uses your Mac's native binaries)
npm test
npm run build          # Reader regenerates api/*.js — commit them:
git add -A && git commit -m "build: regenerate production bundles"   # only if files changed
```
LMS: `~/LMS/LMS-Peregrine/.claude-launch/release`; Reader: `~/khaliji-arabic-through-stories/.claude-launch/release`.

## 1. Publish branches
```bash
git push -u origin release/launch-mvp
```
Open a PR from `release/launch-mvp` into each deploy branch (storefront `main`, Reader `main`, LMS `master`). The PR diff vs the deploy branch includes the owner's previously uncommitted work (now committed in the snapshot commit) — review it.
Your original working trees still hold uncommitted copies of the same changes. Do not commit them on top; after merging, you can discard them (`git stash` is the non-destructive option) — the snapshot branches keep everything.

## 2. Configuration
Set all variables in `PRODUCTION_CONFIGURATION.md` (rotated Reader Supabase key first).

## 3. Migrations
Follow `DATABASE_MIGRATION_PLAN.md` (backup → apply → verify).

## 4. Deploy order
1. **LMS** (new enroll auth + grant RPC + storefront redirect).
2. **Reader** (redirect, ₹1 removal, audio fix). Requires rebuild because of `VITE_` flag.
3. **Storefront** last (starts calling LMS/Reader; confirmation emails).
4. Razorpay webhook (storefront) — `payment.captured`.

## 5. Smoke tests (no payment)
- [ ] `https://peregrineacademy.in/` shows ₹499 / ₹1,499 / ₹1,998, "950", no strike-through, no "FREE first month"; `?product=reader` preselects ₹499.
- [ ] Consent prompt appears only if an ad ID is configured; Decline → no `fbevents.js` request (DevTools → Network).
- [ ] Start checkout for each product, confirm Razorpay modal shows the right amount, **close it** (no payment).
- [ ] `curl -X POST https://peregrineacademy.in/api/order/resend-access -H 'content-type: application/json' -d '{"email":"nobody@example.com"}'` → generic message.
- [ ] `curl -X POST https://peregrineacademy.in/api/admin/retry` → 401.
- [ ] Reader: "Unlock" button while signed in → lands on storefront with Reader preselected.
- [ ] LMS: course "Buy" → lands on storefront.
- [ ] LMS enroll without token: `curl -X POST https://learn.peregrineacademy.in/api/bundles/enroll` → 401.
- [ ] Meta Events Manager → Test events shows PageView/ViewContent (with `META_CAPI_TEST_EVENT_CODE`, remove after).

## 6. First real purchase (owner's card, owner's decision)
Buy the ₹499 Reader → success screen → confirmation email → Reader claim link activates → sign in on Reader. Check Supabase `storefront_orders` row `fulfilled`, `metadata.gateway.fee_paise` set. Optionally refund in Razorpay and revoke access (SOP).
Then ₹1,499 (LMS invite email arrives; course opens; `enrollments.access_expires_at` ≈ +1 year) and ₹1,998.

## 7. Go live with ads
Only after §6 passes. See `MARKETING_AND_PROFITABILITY.md`.
