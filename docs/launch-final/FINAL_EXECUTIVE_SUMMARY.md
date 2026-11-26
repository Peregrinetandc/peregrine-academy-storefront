# Final Executive Summary — Peregrine Academy launch integration

_2026-11-26. Decision: **CONDITIONAL GO** (see `FINAL_GO_NO_GO.md`)._

## What exists now
One release branch per repository, combining Codex's and Claude's work after code-level reconciliation:

| Repo (Mac path) | Branch | Head | Worktree | Tests |
|---|---|---|---|---|
| `~/peregrine-academy-storefront` | `release/launch-mvp` | `95cf45b` | `.claude-launch/release` | 216/216 + build check |
| `~/khaliji-arabic-through-stories` | `release/launch-mvp` | `5477f92` | `.claude-launch/release` | 267/267 |
| `~/LMS/LMS-Peregrine` | `release/launch-mvp` | `8850969` | `.claude-launch/release` | 15/15, tsc 0 errors |

Recovery points for all prior work: `codex/inplace-snapshot-20261126` and `claude/launch-readiness` in each repo. The owner's main working trees and staged files were not modified.

## Customer lifecycle (implemented)
Select product (also via `?product=` links from ads, Reader and LMS) → server creates the Razorpay order at the approved price → payment → server verifies signature and re-fetches the captured payment → order recorded with Razorpay fee and ad attribution → LMS grant (1-year, idempotent) and/or Reader grant → confirmation email with access links and an LMS invite → buyer can re-request links any time ("Email my access links") → failed deliveries retried by support without recharging → sales report with CAC/ROAS.

## Key fixes this session
- **LMS grant function failed on every call** (Codex migration; found by isolated Postgres test) — fixed before it reached production.
- Reader **Supabase secret key found in git history** — removed from the file; **rotation required**.
- Service-role keys no longer accepted between services; fully failed paid orders now recoverable; client can't set order flags or multiply price; ₹1 diagnostic checkout removed permanently; audio 955 → 950 everywhere (5 clips were never recorded); direct Reader/LMS checkouts redirect to the storefront; one authoritative consent-gated tracker plus server-side Meta purchase events; transactional email, access recovery and admin retry added; LMS lint errors 20 → 6.

## Verified vs assumed
- **Verified**: tests, isolated database behaviour, headless functional checkout on mobile viewport, live hosting providers (Netlify / Vercel / Cloudflare-fronted Next.js), live production still showing old prices.
- **Not verified here**: native macOS production builds (Reader, LMS), any real or test-mode Razorpay payment, email delivery, npm vulnerability audit, deploy branches, Supabase backup settings, that course `23c9297a…` is the course currently listed at ₹4,999.

## Owner next steps
`OWNER_ACTIONS_REQUIRED.md` — rotate the Reader key, remove default test accounts, decide the legal entity, create secrets, configure Razorpay/email/env, approve migrations, build on the Mac, deploy, make one real ₹499 purchase, then configure ad IDs and start ads.

## Documents
FINAL_EXECUTIVE_SUMMARY · RECONCILIATION_REPORT · FINAL_TEST_REPORT · SECURITY_AUDIT · PRODUCTION_CONFIGURATION · DATABASE_MIGRATION_PLAN · DEPLOYMENT_RUNBOOK · ROLLBACK_RUNBOOK · CUSTOMER_SUPPORT_SOP · MARKETING_AND_PROFITABILITY · OWNER_ACTIONS_REQUIRED · FINAL_GO_NO_GO · `evidence/`
