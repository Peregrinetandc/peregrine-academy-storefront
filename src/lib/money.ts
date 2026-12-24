/** Prices are held in rupees with at most two decimals; Razorpay and all comparisons use whole paise. */
export function toPaise(inr: number): number {
  const paise = Math.round(inr * 100);
  if (!Number.isSafeInteger(paise) || Math.abs(inr * 100 - paise) > 1e-6) throw new Error('Amount is not a whole number of paise');
  return paise;
}

/** ₹999, ₹249.50, ₹1,499 */
export function formatInr(inr: number): string {
  const whole = Number.isInteger(inr);
  return `₹${inr.toLocaleString('en-IN', { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 })}`;
}
