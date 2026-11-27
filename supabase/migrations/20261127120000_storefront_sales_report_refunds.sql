-- Peregrine Academy: refund-accurate sales report (replaces the view; views hold no data).
-- Changes from 20261126120000:
--   * refunded_inr sums actual Razorpay refunds recorded by the webhook (partial refunds count),
--     falling back to the full amount for orders marked 'refunded' before refund records existed.
--   * duplicate captured payments (customer charged twice) are reported separately, with the
--     amount still awaiting refund, so gross/net never include them.
--   * Razorpay test-mode orders are excluded via metadata.paymentMode (recorded at checkout).
-- No customer email/phone is exposed.

DROP VIEW IF EXISTS public.storefront_sales_report;

CREATE VIEW public.storefront_sales_report
WITH (security_invoker = true) AS
WITH base AS (
  SELECT
    o.*,
    COALESCE((
      SELECT SUM((r->>'amountPaise')::numeric)
      FROM jsonb_array_elements(COALESCE(o.metadata->'refunds', '[]'::jsonb)) r
      WHERE r->>'paymentId' = o.razorpay_payment_id
    ), 0) AS primary_refunded_paise,
    COALESCE((
      SELECT SUM((d->>'amountPaise')::numeric)
      FROM jsonb_array_elements(COALESCE(o.metadata->'duplicatePayments', '[]'::jsonb)) d
    ), 0) AS duplicate_paise,
    COALESCE((
      SELECT SUM(GREATEST((d->>'amountPaise')::numeric - COALESCE((d->>'refundedPaise')::numeric, 0), 0))
      FROM jsonb_array_elements(COALESCE(o.metadata->'duplicatePayments', '[]'::jsonb)) d
    ), 0) AS duplicate_unrefunded_paise
  FROM public.storefront_orders o
)
SELECT
  b.order_number,
  b.created_at,
  b.payment_verified_at,
  b.status,
  b.sku,
  b.amount_inr                                                                   AS gross_inr,
  ROUND(COALESCE((b.metadata->'gateway'->>'fee_paise')::numeric, 0) / 100, 2)    AS gateway_fee_incl_gst_inr,
  ROUND(COALESCE((b.metadata->'gateway'->>'tax_paise')::numeric, 0) / 100, 2)    AS gateway_gst_inr,
  (b.metadata->'gateway'->>'fee_paise') IS NULL                                  AS gateway_fee_unknown,
  CASE
    WHEN b.primary_refunded_paise > 0 THEN ROUND(b.primary_refunded_paise / 100, 2)
    WHEN b.status = 'refunded' THEN b.amount_inr::numeric
    ELSE 0
  END                                                                            AS refunded_inr,
  b.amount_inr
    - ROUND(COALESCE((b.metadata->'gateway'->>'fee_paise')::numeric, 0) / 100, 2)
    - CASE
        WHEN b.primary_refunded_paise > 0 THEN ROUND(b.primary_refunded_paise / 100, 2)
        WHEN b.status = 'refunded' THEN b.amount_inr::numeric
        ELSE 0
      END                                                                        AS net_collected_inr,
  ROUND(b.duplicate_paise / 100, 2)                                              AS duplicate_payments_inr,
  ROUND(b.duplicate_unrefunded_paise / 100, 2)                                   AS duplicate_refund_due_inr,
  b.metadata->'gateway'->>'method'                                               AS payment_method,
  COALESCE(b.metadata->'attribution'->>'utm_source', CASE
    WHEN b.metadata->'attribution'->>'gclid' IS NOT NULL OR b.metadata->'attribution'->>'gbraid' IS NOT NULL OR b.metadata->'attribution'->>'wbraid' IS NOT NULL THEN 'google'
    WHEN b.metadata->'attribution'->>'fbclid' IS NOT NULL THEN 'meta'
    ELSE '(direct/unknown)' END)                                                 AS source,
  b.metadata->'attribution'->>'utm_medium'                                       AS utm_medium,
  b.metadata->'attribution'->>'utm_campaign'                                     AS utm_campaign,
  b.metadata->'attribution'->>'utm_content'                                      AS utm_content,
  b.metadata->'attribution'->>'utm_term'                                         AS utm_term,
  b.metadata->'attribution'->>'landing_page'                                     AS landing_page,
  b.metadata->'attribution'->>'consent'                                          AS tracking_consent,
  (b.status = 'fulfilled')                                                       AS delivered
FROM base b
WHERE b.razorpay_payment_id IS NOT NULL
  AND b.status IN ('paid', 'provisioning', 'partially_provisioned', 'fulfilled', 'failed', 'refund_pending', 'refunded')
  AND b.razorpay_order_id NOT LIKE 'order_test_%'
  AND COALESCE(b.metadata->>'paymentMode', 'live') = 'live';

REVOKE ALL ON public.storefront_sales_report FROM anon, authenticated;
GRANT SELECT ON public.storefront_sales_report TO service_role;

COMMENT ON VIEW public.storefront_sales_report IS
  'Paid live orders with gateway fees, recorded refunds, duplicate-payment refunds due and ad attribution. No customer PII.';
