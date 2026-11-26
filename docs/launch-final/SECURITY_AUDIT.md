# Security Audit (MVP scope)

Facts verified by Claude unless marked _assumption_. No secret values are reproduced here.

## Critical / high — owner action
| ID | Finding | Evidence | Action |
|---|---|---|---|
| S1 | **Supabase secret key committed** in Reader `.env.example` (`sb_secret_…`, 40 chars, random-looking) plus 2 publishable keys | First seen commit `7042077` (2026-10-12); present on `origin/main` and other remote branches | **Rotate the Reader project's secret key**; update Vercel. Removed on release branch (`5477f92`); history unchanged (rewriting history is destructive and needs your decision). Do not assume it was synthetic. |
| S2 | LMS `supabase/test_accounts.sql` documents default plaintext passwords for admin/instructor/learner accounts `@peregrine.lms` | tracked file | Check production auth users; delete or reset. Consider removing the file. |
| S3 | LMS enroll endpoint accepted the **Supabase service-role key** (and handoff secret) as bearer token (Codex version) | code | **Fixed**: only `LMS_API_KEY`/`LMS_ENROLLMENT_SECRET` ≥32 chars. |
| S4 | LMS grant RPC failed on every call (ambiguous column) → all paid enrollments would error | isolated Postgres test | **Fixed** in unapplied migration. |
| S5 | Storefront trusted client `metadata` (could set `isPaused`/test flags) | code | **Fixed**: attribution allow-list. |
| S6 | Storefront pixel ID could be injected via `?pixel=` (old version) | code | **Fixed** (Codex tracker reads only build-injected meta tags; test asserts). |

## Medium
| ID | Finding | Status |
|---|---|---|
| S7 | No rate limiting on `POST /api/order/create` / recovery endpoint | Recovery is 10-min/order limited and returns generic text. Add a Cloudflare rate-limit rule (owner). |
| S8 | 500 responses returned raw exception messages | Fixed in storefront adapters (generic + support ref). Some 400 business errors still include order ids (low). |
| S9 | Reader test fixtures contain two random-looking `rzp_live_` key **IDs** (23 chars) | Key IDs are public by design (sent to browsers); no matching secrets found. Low. Confirm they are not your real key id; if they are, nothing to rotate. |
| S10 | `arabic-academy-ai` has an untracked `.env` on disk with 43 uncommitted changes | Not in git (verified). Untouched. |
| S11 | Dependency vulnerabilities | **Not checked** — npm registry blocked. Run `npm audit --omit=dev` in each repo on the Mac. |

## Controls verified
- Server-authoritative prices: storefront catalogue; Reader `COURSE_AMOUNT_PAISE=49900`, INR only; LMS DB price via migration; client amounts ignored (tests).
- Razorpay: HMAC signature, re-fetch of payment & order, amount + currency + order id + `captured` enforced; production refuses mock signatures and placeholder keys (tests).
- Webhook: signature with `RAZORPAY_WEBHOOK_SECRET`, duplicate/conflicting payment ids handled (tests).
- Concurrency: CAS transition (`pending_payment→paid`) in app and DB function; LMS grant uses `FOR UPDATE` + unique order binding (DB test).
- Fail-closed fulfilment; simulation impossible in hosted runtimes (tests).
- RLS: storefront tables service-role only; sales report view denies anon; LMS grants table and RPC not callable by `authenticated`/`anon`; learners see only their own enrollments; expired enrollments lose content access (DB tests).
- Logs: no emails, signatures, tokens or secrets in server log statements (grep).
- Admin retry: bearer token ≥32 chars, timing-safe compare, strict order-number format, never charges.
- `data/storefront-orders.json`: git-ignored, never committed (`git log --all`); 16 local test records incl. 3 phone numbers — delete when no longer needed.

## Backup & recovery readiness
_Assumption_: Supabase project backups follow your plan's defaults (daily on paid plans, none on free). Confirm in each project's Database → Backups before migrating; take a manual `pg_dump` otherwise.
