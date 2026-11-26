# Final Test Report

All results executed 2026-11-26 on the `release/launch-mvp` branches. Logs: `evidence/`.

| Suite | Environment | Result | Log |
|---|---|---|---|
| Storefront unit/integration | Mac workspace shell (Linux VM), Node 22.23.5 | **216/216 pass** | `evidence/storefront-tests.log` |
| Storefront build pre-flight (`npm run build`) | same | **pass** | `evidence/storefront-build.log` |
| Reader | same | **267/267 pass** | `evidence/reader-tests.log` |
| LMS | same | **15/15 pass** | `evidence/lms-tests.log` |
| LMS TypeScript `tsc --noEmit` | same | **0 errors** | `evidence/lms-tsc.log` |
| LMS ESLint | same | 6 errors (react-hooks compiler rules), 63 warnings (was 20 errors) | below |
| LMS DB migrations + RLS/RPC behaviour | isolated PostgreSQL 16.15, cloud | **all checks pass** (after fixing grant RPC) | `evidence/lms-db-migration-test.txt`, `lms_test.sh` |
| Storefront/Reader migrations + report view | isolated PostgreSQL 16.15 | **pass** | `evidence/storefront-reader-db-test.txt` |
| Storefront headless mobile functional (390×844, iPhone UA) | headless Chrome, cloud; external CDNs blocked | **pass** (see notes) | `evidence/storefront-headless-mobile-functional.json` |
| Live production layout at 375×812 | built-in browser on owner's Mac | no horizontal overflow; CTA 68 px; package picker above fold | (current production = pre-fix code) |

**Total automated: 498 tests passing.** Baselines: Codex snapshot storefront 188/188, Reader 261/261; LMS 10/10 before Claude.

## Required scenarios
| Scenario | Evidence |
|---|---|
| Successful checkout (each product) | storefront `checkout-diagnostics-regression` 8–10, `production-readiness-complete` |
| Failed / cancelled checkout | `razorpay-checkout` (failed/authorized payments grant nothing); UI `payment.failed` + `ondismiss` handlers (code-reviewed) |
| Invalid signature | `razorpay-checkout`, `payment-verification`; Reader `payment-security` |
| Wrong amount / currency | storefront `razorpay-checkout`; Reader `international-payments` (₹149, ₹1, ₹498.99, GBP all rejected) |
| Duplicate webhooks / replays | storefront `razorpay-checkout` 13–14, `security-fixes-p0` |
| Repeated checkout requests | each creates a separate pending order; only a paid one is fulfilled (by design; not deduplicated) |
| Missing fulfilment credentials | `launch-readiness-failclosed` |
| Failed paid-order retry | `launch-readiness-failclosed`, `admin-retry` |
| Reader / LMS / bundle purchase | `bundle-entitlements-verification`, `checkout-diagnostics-regression` |
| Existing account | LMS grant RPC: renewal extends, legacy lifetime kept (DB test); enroll lookup up to 50k users |
| New customer activation | LMS invite path (code-reviewed; Supabase-dependent, not executable here); storefront confirmation email `email-recovery` |
| Password recovery | LMS uses Supabase "Forgot password" (existing feature, not modified, not executed) |
| LMS expiry & access | DB test: active sees content, expired sees nothing, renewal restores, anon blocked, learners see only own enrollments |
| Mobile | headless functional (CTA 48 px, form present, preselect works); live layout at 375 px |
| Consent & dedup | `tracking-consent` executes real `tracking.js`: no tags before consent, one Purchase per order, same event id browser↔server |
| Audio integrity | Reader `audio-manifest-integrity` (manifest, source and served bundle) |

## Notes / limitations (honest)
- **Native macOS production builds not run** for Reader (Vite/rolldown) and LMS (Next.js): their native binaries are macOS-only and the shell is Linux. Storefront has no native build. Owner must run `npm run build` on the Mac.
- **No Razorpay test-mode end-to-end**: no test keys available and `checkout.razorpay.com` is blocked from Claude's environments. Server verification paths are covered by mocked-gateway tests.
- Headless run had no Tailwind CSS (CDN blocked), so visual layout there is meaningless; the reported 1200 px overflow and `tailwind is not defined` error are artefacts. Visual mobile check was done on the live (old) page instead, whose layout is unchanged in the release.
- Headless field `create_sent_attribution: null` is a test-script artefact: the page sends attribution under `metadata.attribution`; the stored order was verified to contain UTMs with `consent: denied` and no click id.
- `schema.sql` in the LMS repo does not exactly match migration history (3 older migrations conflict when replayed on it); production already contains those, so only the three new migrations matter, and all three were verified.
- `npm audit` not run (registry blocked from both environments).

## LMS lint findings left in place (behavioural refactors, unrelated to commerce)
`react-hooks/set-state-in-effect`: SessionAttendanceClient.tsx:46, InstallAppCard.tsx:25, ModulesDrawerShell.tsx:26, VerifyForm.tsx:75, DashboardNavDrawer.tsx:134; `react-hooks/refs`: AttendanceReportClient.tsx:119.
