// Countries a plan can be priced in, with the currency each one uses. The admin picks a country from this list and the
// currency follows, so nobody has to type currency codes. Only currencies listed in money.js (with their minor-unit
// exponent) can appear here. Whether Razorpay accepts a currency still depends on the merchant account.
const C = (code, name, currency, calling) => ({ code, name, currency, calling });

export const COUNTRIES = [
  C('IN', 'India', 'INR', '+91'), C('US', 'United States', 'USD', '+1'), C('GB', 'United Kingdom', 'GBP', '+44'),
  C('AE', 'United Arab Emirates', 'AED', '+971'), C('SA', 'Saudi Arabia', 'SAR', '+966'), C('QA', 'Qatar', 'QAR', '+974'),
  C('SG', 'Singapore', 'SGD', '+65'), C('MY', 'Malaysia', 'MYR', '+60'), C('TH', 'Thailand', 'THB', '+66'), C('PH', 'Philippines', 'PHP', '+63'),
  C('ID', 'Indonesia', 'IDR', '+62'), C('VN', 'Vietnam', 'VND', '+84'), C('HK', 'Hong Kong', 'HKD', '+852'),
  C('JP', 'Japan', 'JPY', '+81'), C('KR', 'South Korea', 'KRW', '+82'),
  C('AU', 'Australia', 'AUD', '+61'), C('NZ', 'New Zealand', 'NZD', '+64'), C('CA', 'Canada', 'CAD', '+1'),
  C('CH', 'Switzerland', 'CHF', '+41'), C('SE', 'Sweden', 'SEK', '+46'), C('NO', 'Norway', 'NOK', '+47'), C('DK', 'Denmark', 'DKK', '+45'),
  C('ZA', 'South Africa', 'ZAR', '+27'),
  C('DE', 'Germany', 'EUR', '+49'), C('FR', 'France', 'EUR', '+33'), C('IT', 'Italy', 'EUR', '+39'), C('ES', 'Spain', 'EUR', '+34'),
  C('NL', 'Netherlands', 'EUR', '+31'), C('BE', 'Belgium', 'EUR', '+32'), C('AT', 'Austria', 'EUR', '+43'), C('IE', 'Ireland', 'EUR', '+353'),
  C('PT', 'Portugal', 'EUR', '+351'), C('FI', 'Finland', 'EUR', '+358'),
];

export const countryByCode = (code) => COUNTRIES.find((c) => c.code === code);
