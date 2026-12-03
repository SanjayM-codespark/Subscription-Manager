import { forwardRef } from 'react';
import { Field } from './ui.jsx';

const COMMON = ['INR', 'USD', 'EUR', 'GBP', 'AED', 'AUD', 'CAD', 'SGD', 'JPY'];

function allCurrencies() {
  try { return Intl.supportedValuesOf('currency'); } catch { return COMMON; }
}

function nameOf(code) {
  try { return new Intl.DisplayNames(['en'], { type: 'currency' }).of(code); } catch { return code; }
}

let cached;
/** [{ code, label }]: the common ones first, then every other currency A to Z. */
export function currencyOptions() {
  if (!cached) {
    const all = allCurrencies();
    const rest = all.filter((c) => !COMMON.includes(c)).sort();
    cached = [...COMMON.filter((c) => all.includes(c)), ...rest].map((code) => ({ code, label: `${code} – ${nameOf(code)}` }));
  }
  return cached;
}

/**
 * Currency drop-down listing every currency. Works with react-hook-form's register() like any Field.
 * `current` keeps an already-saved code selectable even if the browser does not list it; `anyLabel` adds an
 * "all currencies" first choice for filters.
 */
export const CurrencyField = forwardRef(function CurrencyField({ label = 'Currency', current, anyLabel, ...props }, ref) {
  const options = currencyOptions();
  const missing = current && !options.some((o) => o.code === current);
  return (
    <Field ref={ref} as="select" label={label} {...props}>
      {anyLabel && <option value="">{anyLabel}</option>}
      {missing && <option value={current}>{current}</option>}
      {options.map((o) => <option key={o.code} value={o.code}>{o.label}</option>)}
    </Field>
  );
});
