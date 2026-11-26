# Final Go / No-Go — Peregrine Academy MVP

_2026-11-26, ~18:00 UTC. Evidence in `evidence/`. Legend: **Verified** = executed by Claude with output kept; **Assumed** = not verifiable from here._

## Decision: **CONDITIONAL GO**

The integrated release candidate (`release/launch-mvp` in all three repos) is engineering-ready. **Do not start paid ads until the owner actions in `OWNER_ACTIONS_REQUIRED.md` items 1–9 are done and the first real ₹499 purchase succeeds end-to-end.** Nothing is deployed yet; production still serves the old pricing/claims (verified live today).

## Assessment

| # | Area | Code | Tests | Deployed | Production-verified |
|---|---|---|---|---|---|
| 1 | Reader (₹499 lifetime) | ✅ | ✅ 267/267 | ❌ | ❌ (live still ₹149/£2 copy) |
| 2 | LMS (₹1,499, 1 year) | ✅ | ✅ 15/15 + DB tests | ❌ | ❌ (live ₹4,999→₹3,499) |
| 3 | Bundle ₹1,998 | ✅ | ✅ | ❌ | ❌ |
| 4 | Payment security | ✅ server price, HMAC, Razorpay re-fetch, CAS | ✅ | ❌ | ❌ live keys unverified |
| 5 | Automated delivery | ✅ fail-closed, retry, admin retry | ✅ | ❌ | ❌ needs shared secrets |
| 6 | Account activation | ✅ LMS invite; Reader claim link; confirmation email | ✅ (unit) | ❌ | ❌ needs SMTP + Resend |
| 7 | Support / recovery | ✅ recover form, admin retry, SOP | ✅ | ❌ | ❌ |
| 8 | Mobile checkout | ✅ | ⚠️ functional headless + live layout only | ❌ | ⚠️ live old version OK at 375 px |
| 9 | Audio integrity (950) | ✅ | ✅ | ❌ | ❌ |
| 10 | Meta Pixel + CAPI | ✅ | ✅ | ❌ | ❌ needs IDs/token |
| 11 | GA4 / Google Ads | ✅ | ✅ | ❌ | ❌ needs IDs |
| 12 | ChatGPT Ads pixel | ✅ (pixel; no server CAPI) | ✅ | ❌ | ❌ account eligibility |
| 13 | Security | ⚠️ | ✅ | — | ❌ **Reader Supabase secret key exposed in git → rotate** |
| 14 | Legal entity | ❌ owner decision | — | — | — |
| 15 | Profitability reporting | ✅ view + CSV | ✅ (DB test) | ❌ | ❌ |

## Why not plain GO
1. Exposed-looking Supabase secret in Reader repo history must be rotated.
2. No credential, email or ad account is configured yet; first real purchase not done.
3. Native macOS production builds for Reader (Vite) and LMS (Next.js) could not be run from Claude's Linux shell; TypeScript check and all tests pass.
4. Legal entity inconsistent across sites.

## Why not NO-GO
All P0 engineering blockers found in this session were fixed and tested, including a bug that would have failed **every** LMS enrollment (ambiguous column in Codex's grant function), and the payment, fulfilment, recovery and measurement paths are covered by 498 passing tests plus isolated database tests.
