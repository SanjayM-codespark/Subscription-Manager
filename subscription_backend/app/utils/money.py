from decimal import ROUND_HALF_UP, Decimal

CURRENCY_EXPONENT = {
    "INR": 2, "USD": 2, "GBP": 2, "EUR": 2, "AED": 2, "SGD": 2, "AUD": 2, "CAD": 2, "NZD": 2, "CHF": 2, "SEK": 2,
    "NOK": 2, "DKK": 2, "HKD": 2, "MYR": 2, "ZAR": 2, "SAR": 2, "QAR": 2, "PHP": 2, "THB": 2, "IDR": 2,
    "JPY": 0, "KRW": 0, "VND": 0,
}


def is_supported_currency(c) -> bool:
    return c in CURRENCY_EXPONENT


def exponent_of(c):
    return CURRENCY_EXPONENT.get(c)


def _js_round(x: float) -> int:
    """JavaScript Math.round: halves round toward +infinity."""
    return int((Decimal(repr(float(x))) + Decimal("0.5")).to_integral_value(rounding="ROUND_FLOOR"))


def tax_for(amount_minor, rate_percent, inclusive) -> int:
    """Exclusive: added on top. Inclusive: the part of the price that is tax (informational)."""
    if rate_percent is None or float(rate_percent) == 0:
        return 0
    rate = float(rate_percent)
    if inclusive:
        return _js_round(amount_minor - amount_minor / (1 + rate / 100))
    return _js_round(amount_minor * rate / 100)


def minor_to_decimal(minor, currency) -> str:
    """Plain decimal text, e.g. 149900 INR -> '1499.00'. Never floats."""
    e = exponent_of(currency)
    e = 2 if e is None else e
    s = str(int(minor))
    if e == 0:
        return s
    padded = s.rjust(e + 1, "0")
    return f"{padded[:-e]}.{padded[-e:]}"


_SYMBOLS = {
    "INR": "₹", "USD": "$", "GBP": "£", "EUR": "€", "AUD": "A$", "CAD": "CA$", "NZD": "NZ$", "HKD": "HK$",
    "JPY": "¥", "KRW": "₩", "VND": "₫", "PHP": "₱",
}


def format_minor(minor, currency) -> str:
    """Display text such as '₹1,499.00' for emails and exports (en locale currency style)."""
    e = exponent_of(currency)
    e = 2 if e is None else e
    val = Decimal(int(minor)) / (Decimal(10) ** e)
    body = f"{val:,.{e}f}"
    sym = _SYMBOLS.get(currency)
    return f"{sym}{body}" if sym else f"{currency} {body}"
