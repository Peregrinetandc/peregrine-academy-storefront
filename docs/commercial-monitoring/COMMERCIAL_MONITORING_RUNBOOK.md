# Commercial Monitoring — Runbook

All commands run from the storefront repository on a machine with the Netlify CLI linked to site 9e75f3df-fa65-4550-b1b6-ccbda8697f7d. Never paste tokens into chat, tickets or logs; use the existing secure scripts / Netlify UI.

## Daily operation (no action needed)
- Hourly at :52 IST the monitor runs on Netlify. Alerts arrive by email as soon as detected (once per issue per day).
- The daily report arrives at or shortly after 19:52 IST (subject "Peregrine Academy — Daily Commercial Report <date> [STATUS]").
- Dashboard: https://peregrineacademy.in/ops/commercial.html (management token required).

## Configuration (Netlify environment variables)
| Variable | Purpose |
|---|---|
| `META_ADS_READ_TOKEN` (optional) | Separate least-privilege reporting token; if absent the existing `META_CAPI_ACCESS_TOKEN` is used read-only |
| `REPORT_EMAIL` (optional) | Recipient; default peregrine.ptc@gmail.com |
| `META_PREPAID_FUNDED_INR` (optional) | Total prepaid funding used for the balance estimate when Meta's API does not expose the balance (default 3593.40; increase after each top-up) |
| `COMMERCIAL_VARIABLE_COST_JSON` (optional) | e.g. `{"SKU_BUNDLE_ALL_IN_ONE":0}` per-sale variable cost |
| Existing: `RAZORPAY_KEY_ID/SECRET`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `EMAIL_PROVIDER`, `RESEND_API_KEY`, `EMAIL_FROM`, `ADMIN_API_TOKEN` | Unchanged |

## Verify (management token read from a local secure prompt, never typed into chat)
```bash
read -rs ADMIN && export ADMIN
curl -s https://peregrineacademy.in/api/commercial/health
curl -s -X POST -H "Authorization: Bearer $ADMIN" https://peregrineacademy.in/api/commercial/test-notification
curl -s -X POST -H "Authorization: Bearer $ADMIN" "https://peregrineacademy.in/api/commercial/run?preview=1" | python3 -m json.tool
netlify logs:function commercial-monitor   # scheduled run log lines: slot, status, sources, sent
```
`run?preview=1` performs a full live run (collect, persist, alerts) and emails a **[TEST]** copy of the report without marking the day's report as sent.

## Alert response
| Alert | First check |
|---|---|
| Meta API unavailable (authentication/permission) | Business Settings → System users → Conversions API System User → ad account still assigned with View performance; token not revoked |
| Razorpay API unavailable | Razorpay dashboard status; key not rotated (if rotated, update Netlify env) |
| Ad DISAPPROVED / WITH_ISSUES | Ads Manager → ad → review feedback. Changes need owner approval. |
| Spend above cap / outside campaign | Ads Manager account overview. Do not pause without owner approval. |
| Low balance | Billing & payments; owner decides on top-up, then update `META_PREPAID_FUNDED_INR` if the balance is estimated |
| Fulfilment problem | `POST /api/admin/retry` for the order (existing, ADMIN_API_TOKEN) — re-runs grants only, never charges |
| Captured but order not paid | `POST /api/admin/reconcile-pending` (existing) |
| Duplicate captured payment | Owner decides on refund in Razorpay; nothing is refunded automatically |
| Website down | Netlify deploy status / last deploy; roll back via Netlify "Publish deploy" on the previous good deploy |
| Monitoring run failed / gap | `netlify logs:function commercial-monitor`; the next run recovers missed periods automatically |
| GitHub watchdog failure email | Same as above plus homepage check |

## Recovery
- Missed hours/days need no action: each run re-reads since launch and back-fills missing daily summaries.
- To re-send a day's report that was never emailed, call `POST /api/commercial/run` after 19:52 IST that day; emailed reports are immutable by design.
- Rollback of the feature: revert the commit and redeploy. The `commercial_*` tables can stay (no other code reads them).

## Database migration (once)
File: `supabase/migrations/20261203200000_commercial_monitoring.sql` — creates 8 new `commercial_*` tables, one trigger function and policies; it does not alter or delete any existing table or row. Before applying, confirm Supabase backups/PITR are available (Database → Backups). Apply in the Supabase SQL editor, then verify:
```sql
select table_name from information_schema.tables where table_schema='public' and table_name like 'commercial_%' order by 1;  -- 8 rows
select count(*) from public.storefront_orders;  -- unchanged from before
```

## Scheduled Claude tasks
The Mac-based Claude scheduled tasks remain until the cloud monitor has completed a scheduled run and delivered its first email. Then the owner is asked to approve pausing the Mac-based daily report (24 h, 72 h and 13 Dec reviews remain).
