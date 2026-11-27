#!/usr/bin/env node
/**
 * Export the sales/profitability report to CSV (no customer PII).
 *
 *   SUPABASE_URL=https://<ref>.supabase.co SUPABASE_SERVICE_ROLE_KEY=... \
 *     node scripts/export-sales-report.mjs [--from 2026-12-01] [--to 2026-12-31] > sales.csv
 *
 * Add your ad spend per source to compute CAC/ROAS: --spend meta=5000 --spend google=3000
 */
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const spend = {};
args.forEach((a, i) => { if (a === '--spend') { const [k, v] = String(args[i + 1]).split('='); spend[k] = Number(v); } });

const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
if (!url || !key) { console.error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY'); process.exit(1); }

const params = new URLSearchParams({ select: '*', order: 'payment_verified_at.asc' });
const filters = [];
if (opt('from')) filters.push(`payment_verified_at=gte.${opt('from')}`);
if (opt('to')) filters.push(`payment_verified_at=lte.${opt('to')}T23:59:59Z`);
const res = await fetch(`${url}/rest/v1/storefront_sales_report?${params}${filters.length ? '&' + filters.join('&') : ''}`, {
  headers: { apikey: key, Authorization: `Bearer ${key}` }
});
if (!res.ok) { console.error(`Supabase error HTTP ${res.status}`); process.exit(1); }
const rows = await res.json();

const esc = (v) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
if (rows.length) {
  const cols = Object.keys(rows[0]);
  console.log(cols.join(','));
  for (const r of rows) console.log(cols.map(c => esc(r[c])).join(','));
}

// Summary to stderr so the CSV on stdout stays clean
const sum = (f) => rows.reduce((a, r) => a + Number(r[f] || 0), 0);
const bySource = {};
for (const r of rows) {
  const s = (bySource[r.source] ||= { orders: 0, gross: 0, net: 0 });
  s.orders++; s.gross += Number(r.gross_inr); s.net += Number(r.net_collected_inr);
}
console.error(`\nOrders: ${rows.length}  Gross: ₹${sum('gross_inr')}  Gateway fees: ₹${sum('gateway_fee_incl_gst_inr').toFixed(2)}  Refunds: ₹${sum('refunded_inr')}  Duplicate payments awaiting refund: ₹${sum('duplicate_refund_due_inr')}  Net collected: ₹${sum('net_collected_inr').toFixed(2)}`);
const unknownFees = rows.filter(r => r.gateway_fee_unknown).length;
if (unknownFees) console.error(`Note: ${unknownFees} order(s) have no fee recorded; check Razorpay settlement report.`);
for (const [src, s] of Object.entries(bySource)) {
  const sp = spend[src];
  const extra = sp ? `  Spend: ₹${sp}  CAC: ₹${(sp / s.orders).toFixed(0)}  ROAS: ${(s.gross / sp).toFixed(2)}x  Contribution: ₹${(s.net - sp).toFixed(2)}` : '';
  console.error(`  ${src}: ${s.orders} orders, gross ₹${s.gross}, net ₹${s.net.toFixed(2)}${extra}`);
}
console.error('GST payable on your own sales and hosting/AI costs are not included; subtract them for true contribution profit.');
