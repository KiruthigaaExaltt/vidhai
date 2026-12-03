// Line-item pricing shared by the Sales and Procurement forms.
//
// A line can be priced from its unit price or from its line amount. The line
// amount is the taxable value: before tax, after any line discount. Typing an
// amount derives the unit price as amount / (quantity x (1 - discount%)), so
// quantity x rate x (1 - discount%) gives the typed amount back, and every
// downstream calculation (tax, totals, partial dispatch, returns) keeps using
// the unit price.

// Enough precision that quantity x rate rounds back to the typed amount to the
// paisa, without float noise such as 33.333333333333336.
const RATE_DECIMALS = 10;

export function roundMoney(value: number) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

/** Taxable line value: quantity x rate, less the line discount. */
export function lineAmount(quantity: number, rate: number, discountPercent = 0) {
  const qty = Number(quantity) || 0;
  const unit = Number(rate) || 0;
  const discount = Math.min(100, Math.max(0, Number(discountPercent) || 0));
  return qty * unit * (1 - discount / 100);
}

/**
 * Unit price that yields `amount` for the given quantity and discount, or
 * null when it cannot be derived (no quantity, or a 100% discount).
 */
export function rateFromAmount(amount: number, quantity: number, discountPercent = 0) {
  const qty = Number(quantity) || 0;
  const discount = Math.min(100, Math.max(0, Number(discountPercent) || 0));
  const factor = qty * (1 - discount / 100);
  if (!(factor > 0)) return null;
  const rate = (Number(amount) || 0) / factor;
  return Number(rate.toFixed(RATE_DECIMALS));
}

/** Unit price for display: up to 4 decimals, trailing zeros dropped. */
export function displayRate(rate: number) {
  return Number((Number(rate) || 0).toFixed(4));
}
