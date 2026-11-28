-- A late fulfillment, recovery-email write or overlapping refund may carry an older snapshot.
-- Reject it so the caller can reload and retry using the latest ledger.
create function public.protect_storefront_refund_history()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
  if (old.status = 'refunded' and new.status <> 'refunded') or
     not (coalesce(new.metadata->'refunds', '[]'::jsonb) @> coalesce(old.metadata->'refunds', '[]'::jsonb)) then
    raise exception 'Storefront refund state changed; reload order' using errcode = '40001';
  end if;
  return new;
end $$;
create trigger protect_storefront_refund_history before update on public.storefront_orders
for each row execute function public.protect_storefront_refund_history();

create function public.protect_revoked_storefront_item()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
  if old.provisioning_status = 'revoked' and
     (new.provisioning_status <> 'revoked' or new.claim_url is not null or new.claim_token is not null) then
    raise exception 'Storefront item was already revoked' using errcode = '40001';
  end if;
  return new;
end $$;
create trigger protect_revoked_storefront_item before update on public.storefront_order_items
for each row execute function public.protect_revoked_storefront_item();
