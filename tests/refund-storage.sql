-- Synthetic order; assertions run inside a rolled-back transaction.
BEGIN;
DO $$
DECLARE
  order_id uuid := gen_random_uuid();
  item_id uuid := gen_random_uuid();
BEGIN
  INSERT INTO public.storefront_orders(id,order_number,customer_email,customer_name,sku,amount_inr,status,metadata)
    VALUES(order_id,'QA-'||order_id,'qa@example.test','QA','SKU_BUNDLE_ALL_IN_ONE',1998,'fulfilled',
           '{"refunds":[{"refundId":"qa-partial","amountPaise":10000}]}');
  BEGIN
    UPDATE public.storefront_orders SET metadata='{}' WHERE id=order_id;
    RAISE EXCEPTION 'stale write erased a refund';
  EXCEPTION WHEN serialization_failure THEN NULL; END;
  UPDATE public.storefront_orders SET status='refunded' WHERE id=order_id;
  BEGIN
    UPDATE public.storefront_orders SET status='fulfilled' WHERE id=order_id;
    RAISE EXCEPTION 'stale fulfillment reopened a refunded order';
  EXCEPTION WHEN serialization_failure THEN NULL; END;
  INSERT INTO public.storefront_order_items(id,order_id,sku,name,target_platform,unit_price_inr,provisioning_status)
    VALUES(item_id,order_id,'book','Reader','BOOK_READER',499,'revoked');
  BEGIN
    UPDATE public.storefront_order_items SET provisioning_status='granted',claim_url='https://example.test/claim' WHERE id=item_id;
    RAISE EXCEPTION 'stale fulfillment restored a revoked claim';
  EXCEPTION WHEN serialization_failure THEN NULL; END;
END $$;
ROLLBACK;
