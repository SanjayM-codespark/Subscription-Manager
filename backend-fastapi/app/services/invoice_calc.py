"""Invoice arithmetic: line amounts, tax split and totals, and the amount in words. Pure functions, no database.

All money is Decimal rounded half-up to 2 places, the way an accountant rounds. Each line is rounded on its own and the
invoice totals are the sums of the rounded lines, so the printed lines always add up to the printed totals.

Tax modes (from the workspace's invoice settings, never hard-coded):
  gst     Indian GST. Within the seller's state ("intra") the line tax is split into CGST + SGST (half each; an odd
          paisa goes to CGST); across states ("inter") it is all IGST.
  simple  one tax line under the configured label (VAT, Sales tax ...).
  none    no tax at all; every rate is treated as 0.
"""
from __future__ import annotations

from decimal import ROUND_HALF_UP, Decimal
from typing import Iterable

CENT = Decimal("0.01")
ZERO = Decimal("0.00")


def d(v) -> Decimal:
    return Decimal(str(v if v not in (None, "") else "0"))


def r2(v) -> Decimal:
    return d(v).quantize(CENT, rounding=ROUND_HALF_UP)


def line_amounts(quantity, unit_price, discount, tax_rate, tax_mode: str) -> dict:
    """One line: gross = qty x price, taxable = gross - discount, tax = taxable x rate, total = taxable + tax."""
    gross = r2(d(quantity) * d(unit_price))
    disc = r2(discount)
    if disc > gross:
        raise ValueError("The discount cannot be more than the line amount")
    taxable = gross - disc
    rate = ZERO if tax_mode == "none" else r2(tax_rate)
    tax = r2(taxable * rate / 100)
    return {"gross": gross, "discount": disc, "taxable": taxable, "taxRate": rate, "tax": tax, "total": taxable + tax}


def split_gst(tax: Decimal, supply_type: str) -> tuple[Decimal, Decimal, Decimal]:
    """(cgst, sgst, igst) of one line's tax."""
    if supply_type == "inter":
        return ZERO, ZERO, tax
    cgst = r2(tax / 2)
    return cgst, tax - cgst, ZERO


def totals(lines: Iterable[dict], tax_mode: str, supply_type: str) -> dict:
    """Invoice totals from computed lines (line_amounts results)."""
    t = {"subtotal": ZERO, "discount": ZERO, "taxable": ZERO, "cgst": ZERO, "sgst": ZERO, "igst": ZERO, "tax": ZERO}
    breakdown: dict[str, dict] = {}   # tax rate -> taxable and tax, for the summary table on the PDF
    for ln in lines:
        t["subtotal"] += ln["gross"]
        t["discount"] += ln["discount"]
        t["taxable"] += ln["taxable"]
        t["tax"] += ln["tax"]
        if tax_mode == "gst":
            c, s, i = split_gst(ln["tax"], supply_type)
            t["cgst"] += c
            t["sgst"] += s
            t["igst"] += i
        key = f"{ln['taxRate']:.2f}"
        b = breakdown.setdefault(key, {"rate": ln["taxRate"], "taxable": ZERO, "tax": ZERO})
        b["taxable"] += ln["taxable"]
        b["tax"] += ln["tax"]
    t["grand"] = t["taxable"] + t["tax"]
    t["breakdown"] = [breakdown[k] for k in sorted(breakdown, key=lambda x: Decimal(x))]
    return t


def supply_type_for(seller_state, buyer_state) -> str:
    """GST place of supply: different states = inter-state (IGST). Unknown on either side = intra-state."""
    a = (seller_state or "").strip().lower()
    b = (buyer_state or "").strip().lower()
    return "inter" if a and b and a != b else "intra"


# ------------------------------------------------------------------ amount in words
_ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen",
         "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"]
_TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"]

# currency code -> (major unit, minor unit)
CURRENCY_WORDS = {
    "INR": ("Indian Rupees", "Paise"), "USD": ("US Dollars", "Cents"), "EUR": ("Euros", "Cents"), "GBP": ("Pounds Sterling", "Pence"),
    "AUD": ("Australian Dollars", "Cents"), "CAD": ("Canadian Dollars", "Cents"), "SGD": ("Singapore Dollars", "Cents"),
    "AED": ("UAE Dirhams", "Fils"), "NZD": ("New Zealand Dollars", "Cents"), "HKD": ("Hong Kong Dollars", "Cents"),
    "JPY": ("Japanese Yen", "Sen"), "ZAR": ("South African Rand", "Cents"), "MYR": ("Malaysian Ringgit", "Sen"),
}


def _below_100(n: int) -> str:
    return _ONES[n] if n < 20 else (_TENS[n // 10] + (" " + _ONES[n % 10] if n % 10 else ""))


def _below_1000(n: int) -> str:
    h, rest = divmod(n, 100)
    parts = []
    if h:
        parts.append(_ONES[h] + " Hundred")
    if rest:
        parts.append(_below_100(rest))
    return " ".join(parts)


def _indian(n: int) -> str:
    """Lakh / crore grouping, used for rupees."""
    if n == 0:
        return "Zero"
    parts = []
    crore, n = divmod(n, 10_000_000)
    if crore:
        parts.append(_indian(crore) + " Crore")
    lakh, n = divmod(n, 100_000)
    if lakh:
        parts.append(_below_100(lakh) + " Lakh")
    th, n = divmod(n, 1000)
    if th:
        parts.append(_below_100(th) + " Thousand")
    if n:
        parts.append(_below_1000(n))
    return " ".join(parts)


def _international(n: int) -> str:
    if n == 0:
        return "Zero"
    parts = []
    for value, name in ((10**12, "Trillion"), (10**9, "Billion"), (10**6, "Million"), (1000, "Thousand")):
        q, n = divmod(n, value)
        if q:
            parts.append(_international(q) + " " + name)
    if n:
        parts.append(_below_1000(n))
    return " ".join(parts)


def amount_in_words(amount, currency: str) -> str:
    """'Indian Rupees One Lakh Eighteen Thousand and Fifty Paise Only'."""
    a = r2(amount)
    whole = int(a)
    frac = int((a - whole) * 100)
    major, minor = CURRENCY_WORDS.get(currency, (currency, "Cents"))
    words = (_indian if currency == "INR" else _international)(whole)
    out = f"{major} {words}"
    if frac:
        out += f" and {_below_100(frac)} {minor}"
    return out + " Only"
