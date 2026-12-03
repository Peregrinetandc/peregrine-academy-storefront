-- Commercial monitoring data model (additive only; existing tables are not touched).
-- All rows are written by the server-side commercial monitor (service_role). No customer contact data is stored.
-- Timestamps are TIMESTAMPTZ (UTC); report dates are Asia/Kolkata calendar dates.

-- Scheduled execution history; run_slot (one per UTC hour) prevents duplicate concurrent runs.
CREATE TABLE IF NOT EXISTS public.commercial_runs (
  run_slot TEXT PRIMARY KEY,
  trigger TEXT NOT NULL DEFAULT 'schedule',
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','ok','partial','failed')),
  sources JSONB,
  alerts_sent INTEGER NOT NULL DEFAULT 0,
  report_sent BOOLEAN NOT NULL DEFAULT false,
  snapshot JSONB,
  error TEXT
);

-- Individual advertisement performance per IST day (Meta may revise recent days; those rows are refreshed).
CREATE TABLE IF NOT EXISTS public.commercial_ad_daily (
  report_date DATE NOT NULL,
  ad_id TEXT NOT NULL,
  ad_name TEXT,
  spend_inr NUMERIC(12,2) NOT NULL DEFAULT 0,
  impressions INTEGER NOT NULL DEFAULT 0,
  reach INTEGER NOT NULL DEFAULT 0,
  link_clicks INTEGER NOT NULL DEFAULT 0,
  landing_page_views INTEGER NOT NULL DEFAULT 0,
  checkouts INTEGER NOT NULL DEFAULT 0,
  purchases NUMERIC(10,2) NOT NULL DEFAULT 0,
  purchase_value_inr NUMERIC(12,2) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (report_date, ad_id)
);

-- Daily campaign vs whole-account spend (detects spend outside the approved campaign).
CREATE TABLE IF NOT EXISTS public.commercial_account_daily (
  report_date DATE PRIMARY KEY,
  account_spend_inr NUMERIC(12,2) NOT NULL DEFAULT 0,
  campaign_spend_inr NUMERIC(12,2) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Razorpay payments, one row per Razorpay payment id (idempotent), classified against storefront orders.
CREATE TABLE IF NOT EXISTS public.commercial_payments (
  payment_id TEXT PRIMARY KEY,
  razorpay_order_id TEXT,
  order_number TEXT,
  sku TEXT,
  status TEXT NOT NULL,
  classification TEXT NOT NULL CHECK (classification IN ('genuine','duplicate','owner_test','failed','not_captured','other')),
  method TEXT,
  amount_inr NUMERIC(12,2) NOT NULL,
  fee_inr NUMERIC(12,2),
  tax_inr NUMERIC(12,2),
  amount_refunded_inr NUMERIC(12,2) NOT NULL DEFAULT 0,
  meta_tagged BOOLEAN NOT NULL DEFAULT false,
  utm_content TEXT,
  consent TEXT,
  error_reason TEXT,
  payment_created_at TIMESTAMPTZ NOT NULL,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_commercial_payments_created ON public.commercial_payments(payment_created_at);

CREATE TABLE IF NOT EXISTS public.commercial_refunds (
  refund_id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL,
  amount_inr NUMERIC(12,2) NOT NULL,
  status TEXT NOT NULL,
  refund_created_at TIMESTAMPTZ NOT NULL,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Product fulfilment check per genuine paid order (order number only; no contact data).
CREATE TABLE IF NOT EXISTS public.commercial_fulfilment (
  order_number TEXT PRIMARY KEY,
  sku TEXT NOT NULL,
  order_status TEXT NOT NULL,
  paid_at TIMESTAMPTZ,
  platforms JSONB NOT NULL DEFAULT '{}'::jsonb,
  email_delivered BOOLEAN,
  ok BOOLEAN NOT NULL,
  issues JSONB NOT NULL DEFAULT '[]'::jsonb,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Daily commercial summaries incl. reconciliation. One row per IST date; frozen once emailed.
CREATE TABLE IF NOT EXISTS public.commercial_daily_reports (
  report_date DATE PRIMARY KEY,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  emailed_at TIMESTAMPTZ,
  status TEXT NOT NULL CHECK (status IN ('GREEN','AMBER','RED')),
  backfilled BOOLEAN NOT NULL DEFAULT false,
  report_text TEXT,
  payload JSONB NOT NULL
);

-- Alert de-duplication and history: one row per alert key per IST day.
CREATE TABLE IF NOT EXISTS public.commercial_alerts (
  alert_key TEXT NOT NULL,
  alert_date DATE NOT NULL,
  severity TEXT,
  detail TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (alert_key, alert_date)
);

-- Retain history: an emailed daily report can no longer be changed or deleted, except to record emailed_at once.
CREATE OR REPLACE FUNCTION public.commercial_reports_freeze() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.emailed_at IS NOT NULL THEN
    RAISE EXCEPTION 'commercial report % already emailed; history is immutable', OLD.report_date;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
DROP TRIGGER IF EXISTS trg_commercial_reports_freeze ON public.commercial_daily_reports;
CREATE TRIGGER trg_commercial_reports_freeze BEFORE UPDATE OR DELETE ON public.commercial_daily_reports
  FOR EACH ROW EXECUTE FUNCTION public.commercial_reports_freeze();

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['commercial_runs','commercial_ad_daily','commercial_account_daily','commercial_payments','commercial_refunds','commercial_fulfilment','commercial_daily_reports','commercial_alerts'] LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', t);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS "service role only" ON public.%I', t);
    EXECUTE format('CREATE POLICY "service role only" ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;
