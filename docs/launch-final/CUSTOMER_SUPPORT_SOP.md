# Customer Support SOP

Support inbox: hello@peregrinehub.com. Always ask for the **order number** (PRGN-YYYYMMDD-XXXXXX, shown on screen and in the email) and the **checkout email**. Never ask for card details.

## "I paid but have no access"
1. Supabase (storefront project) → `storefront_orders` → filter `order_number` or `customer_email`.
2. Status:
   - `fulfilled` → access exists. Ask them to use **"Email my access links"** at peregrineacademy.in/#recover-access, or resend manually: Reader — the claim link is in `storefront_order_items.claim_url`; LMS — they sign in at learn.peregrineacademy.in with that email ("Forgot password" if needed).
   - `failed` / `partially_provisioned` → payment is real; see `storefront_order_items.last_error`. Fix configuration if needed, then:
     ```bash
     curl -X POST https://peregrineacademy.in/api/admin/retry \
       -H "Authorization: Bearer $ADMIN_API_TOKEN" -H 'content-type: application/json' \
       -d '{"orderNumber":"PRGN-20261201-ABC123"}'
     ```
     This never charges again. The customer gets a new email when delivery completes.
   - `pending_payment` but customer was charged → same admin retry call; it first **reconciles with Razorpay** and only fulfils if Razorpay reports the payment captured.
   - No order found → check Razorpay dashboard by email/phone; the payment may be on an old Reader/LMS checkout (see below).
3. Reply with the access links; note the order number.

## Reader claim link "already used" / different email
The Reader links access to the email used at checkout. Ask them to sign in at arabic.peregrineacademy.in with that email. If they must use another email, verify ownership (reply from the purchase email) before changing anything in Supabase (Reader project → `bundle_entitlements`).

## LMS invite not received
Check spam. LMS Supabase → Authentication → Users → find the email → "Send password recovery" / "Resend invite". If SMTP is misconfigured, fix SMTP first.

## Course expiry questions
Paid LMS access is 1 year from purchase (`enrollments.access_expires_at`). Repurchase extends from the later date. Learners enrolled before this launch keep their existing access.

## Refunds (manual)
1. Confirm eligibility under the published refund policy.
2. Razorpay dashboard → Payments → payment → Refund (owner action).
3. Storefront `storefront_orders.status` → `refund_pending` then `refunded`.
4. Revoke access: LMS — delete the enrollment row (or set `access_expires_at = now()`); Reader — remove the entitlement in `bundle_entitlements` for that order.
5. Reply to the customer with the refund reference.

## Payments on old checkouts
Before launch, the Reader and LMS sold directly. Those customers keep access (Reader `students.purchase_status='PAID'`, LMS enrollments with no expiry). New direct purchases are redirected to the storefront.
