-- Peregrine Academy: lightweight sales / profitability reporting view (additive, non-destructive)
-- One row per order that reached a paid state. Amounts in INR.
-- Gateway fee/GST come from the Razorpay payment entity captured at verification time.
-- Customer email/phone are deliberately NOT exposed in this view.

CREATE OR REPLACE VIEW public.storefront_sales_report
WITH (security_invoker = true) AS
SELECT
  o.order_number,
  o.created_at,
  o.payment_verified_at,
  o.status,
  o.sku,
  o.amount_inr                                                     AS gross_inr,
  ROUND(COALESCE((o.metadata->'gateway'->>'fee_paise')::numeric, 0) / 100, 2) AS gateway_fee_incl_gst_inr,
  ROUND(COALESCE((o.metadata->'gateway'->>'tax_paise')::numeric, 0) / 100, 2) AS gateway_gst_inr,
  (o.metadata->'gateway'->>'fee_paise') IS NULL                    AS gateway_fee_unknown,
  CASE WHEN o.status IN ('refunded') THEN o.amount_inr ELSE 0 END AS refunded_inr,
  o.amount_inr
    - ROUND(COALESCE((o.metadata->'gateway'->>'fee_paise')::numeric, 0) / 100, 2)
    - CASE WHEN o.status IN ('refunded') THEN o.amount_inr ELSE 0 END AS net_collected_inr,
  o.metadata->'gateway'->>'method'                                 AS payment_method,
  COALESCE(o.metadata->'attribution'->>'utm_source', CASE
    WHEN o.metadata->'attribution'->>'gclid' IS NOT NULL OR o.metadata->'attribution'->>'gbraid' IS NOT NULL OR o.metadata->'attribution'->>'wbraid' IS NOT NULL THEN 'google'
    WHEN o.metadata->'attribution'->>'fbclid' IS NOT NULL THEN 'meta'
    ELSE '(direct/unknown)' END)                                   AS source,
  o.metadata->'attribution'->>'utm_medium'                         AS utm_medium,
  o.metadata->'attribution'->>'utm_campaign'                       AS utm_campaign,
  o.metadata->'attribution'->>'utm_content'                        AS utm_content,
  o.metadata->'attribution'->>'utm_term'                           AS utm_term,
  o.metadata->'attribution'->>'landing_page'                       AS landing_page,
  o.metadata->'attribution'->>'consent'                            AS tracking_consent,
  (o.status = 'fulfilled')                                         AS delivered
FROM public.storefront_orders o
WHERE o.razorpay_payment_id IS NOT NULL
  AND o.status IN ('paid', 'provisioning', 'partially_provisioned', 'fulfilled', 'failed', 'refund_pending', 'refunded')
  AND o.razorpay_order_id NOT LIKE 'order_test_%';

REVOKE ALL ON public.storefront_sales_report FROM anon, authenticated;
GRANT SELECT ON public.storefront_sales_report TO service_role;

COMMENT ON VIEW public.storefront_sales_report IS
  'Paid orders with gateway fees and ad attribution. Export as CSV from Supabase Table Editor or scripts/export-sales-report.mjs. No customer PII.';
