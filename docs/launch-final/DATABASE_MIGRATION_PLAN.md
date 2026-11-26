# Database Migration Plan

All pending migrations are additive or idempotent. **Production application requires owner approval.** Tested on isolated PostgreSQL 16.15 with a Supabase shim (`evidence/`).

## Order
| # | Project | Migration | Purpose | Test |
|---|---|---|---|---|
| 1 | Storefront | `20261026150000_storefront_commerce.sql` (if not yet applied) | orders, items, logs, CAS function, RLS | ✅ |
| 2 | Storefront | `20261126120000_storefront_sales_report.sql` | PII-free report view (service role only) | ✅ incl. anon denied |
| 3 | Reader | `20261026130000_bundle_entitlements.sql` (if not applied) | storefront/LMS grants + claims | ✅ |
| 4 | LMS | `20261026120000_bundle_commerce.sql` (if not applied) | LMS bundle tables (sales stay disabled) | ✅ |
| 5 | LMS | `20261126120000_restore_approved_course_price.sql` | course `23c9297a…` → ₹1,499, 0% | ✅ (refuses if row missing; idempotent) |
| 6 | LMS | `20261126130000_paid_course_expiry_and_fulfillment.sql` (**fixed version** on `release/launch-mvp`) | `enrollments.access_expires_at`, RLS expiry on content, grant RPC, `complete_course_payment` | ✅ all behaviour checks |

Check which are already applied: Supabase → Database → Migrations (or `select version from supabase_migrations.schema_migrations`).

## Procedure per project
1. Backup: Database → Backups → create, or `pg_dump --schema-only` + `--data-only` of affected tables.
2. Apply via Supabase CLI `supabase db push` from the release worktree **or** paste the SQL into the SQL editor in order.
3. Verify (queries in `evidence/lms_test.sh`): course price, `\d enrollments` has `access_expires_at`, `select * from grant_storefront_course_access(...)` works with a synthetic test order on a test user (then delete that test grant/enrollment).
4. Deploy app code **after** migrations 5–6 (LMS code calls the RPC).

## Compatibility
- Existing enrollments get `access_expires_at = NULL` → **keep current access** (verified). New paid grants expire after 1 year; repurchase extends.
- Price migration only touches course `23c9297a-a4c2-4237-baa7-244646de1662`. _Assumption_: this is the "Emirati Arabic for Malayalam speakers" course currently shown at ₹4,999→₹3,499. If not, stop and tell Claude/Codex the right id.
- Migration 6 replaces RLS policies on content tables (module_content, module_session, quiz tables, assignments, external links). The new policies keep instructor/admin access and add the expiry condition; review against your current policies if they were edited manually in the dashboard.
- LMS repo `supabase/schema.sql` has drifted from its migration history; do not use it to rebuild production.

## Rollback
- 2: `drop view public.storefront_sales_report;`
- 5: `update public.courses set price = <old>, discount_percent = <old> where id = '23c9297a-a4c2-4237-baa7-244646de1662';` (record old values first).
- 6: restore previous policy definitions from backup (`pg_dump --schema-only` diff); `alter table enrollments drop column access_expires_at` only if no paid grants exist yet; drop functions `grant_storefront_course_access`, `complete_course_payment` and table `storefront_course_access_grants` only after reverting LMS code.
- 1, 3, 4: leave in place (unused tables are harmless).
