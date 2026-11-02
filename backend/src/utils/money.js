// ISO 4217 minor-unit exponents for the currencies we can price. Amounts are stored and sent as integers in the
// smallest unit (paise, cents, pence ...); a currency that is not listed here cannot be configured.
// Razorpay's own currency list is wider, but a market is only sellable once the merchant account has it enabled.
export const CURRENCY_EXPONENT = {
  INR: 2, USD: 2, GBP: 2, EUR: 2, AED: 2, SGD: 2, AUD: 2, CAD: 2, NZD: 2, CHF: 2, SEK: 2, NOK: 2, DKK: 2,
  HKD: 2, MYR: 2, ZAR: 2, SAR: 2, QAR: 2, PHP: 2, THB: 2, IDR: 2,
  JPY: 0, KRW: 0, VND: 0,
};

export const isSupportedCurrency = (c) => Object.hasOwn(CURRENCY_EXPONENT, c);
export const exponentOf = (c) => CURRENCY_EXPONENT[c];

/** Tax for a price. Exclusive: added on top. Inclusive: the part of the price that is tax (informational). */
export function taxFor(amountMinor, ratePercent, inclusive) {
  if (ratePercent === null || ratePercent === undefined || Number(ratePercent) === 0) return 0;
  const rate = Number(ratePercent);
  return inclusive ? Math.round(amountMinor - amountMinor / (1 + rate / 100)) : Math.round(amountMinor * rate / 100);
}

/** Plain decimal text for logs and CSV, e.g. 149900 INR -> "1499.00". Never use floats for money. */
export function minorToDecimal(minor, currency) {
  const e = exponentOf(currency) ?? 2;
  const s = String(BigInt(minor));
  if (e === 0) return s;
  const padded = s.padStart(e + 1, '0');
  return `${padded.slice(0, -e)}.${padded.slice(-e)}`;
}

/** Display text such as "₹1,499.00" for emails and exports; the stored value stays an integer. */
export function formatMinor(minor, currency) {
  const e = exponentOf(currency) ?? 2;
  try { return new Intl.NumberFormat('en', { style: 'currency', currency, minimumFractionDigits: e, maximumFractionDigits: e }).format(Number(minor) / 10 ** e); }
  catch { return `${minorToDecimal(minor, currency)} ${currency}`; }
}
