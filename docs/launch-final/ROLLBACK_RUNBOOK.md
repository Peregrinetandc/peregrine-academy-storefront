# Rollback Runbook

## Stop sales immediately (minutes, no deploy)
- Storefront: unset `RAZORPAY_KEY_SECRET` → order creation fails closed in production ("credentials are not configured"). Redeploy needed for env change on Netlify (Deploys → Trigger deploy → Clear cache and deploy).
- Reader: `PAID_ACCESS_ENABLED=false` (Vercel) — note this also disables paid access checks; prefer restoring the previous deployment.
- Pause ads in Meta/Google/ChatGPT.

## Code rollback (per site, reverse deploy order: storefront → Reader → LMS)
- Netlify: Deploys → previous production deploy → **Publish deploy**.
- Vercel: Deployments → previous → **Promote to Production** (Instant Rollback).
- LMS host: redeploy previous commit of `master`.
- Git: `git revert <merge-commit>` on the deploy branch (never force-push). Release, snapshot and owner branches are untouched.

## Configuration rollback
Restore previous env values (keep the **new** rotated Supabase key — never restore an exposed secret).

## Database
See `DATABASE_MIGRATION_PLAN.md` → Rollback. Prefer leaving additive objects in place; restore from the pre-migration backup only for data corruption.

## Paid customers during a rollback
Orders already paid stay recorded in `storefront_orders`. After rolling forward again, use `/api/admin/retry` for any order in `failed`/`partially_provisioned`. If rolling back permanently, refund via Razorpay and email the customer.

## Recovery points
| Repo | Owner's pre-session work | Codex state | Release |
|---|---|---|---|
| storefront | `claude/launch-readiness@3e8654e` | `codex/inplace-snapshot-20261126@413907c` | `release/launch-mvp@95cf45b` |
| reader | `claude/launch-readiness@74d9411` | `@673d185` | `@5477f92` |
| lms | `claude/launch-readiness@8d2a8f5` | `@e6abca0` | `@8850969` |
