"""Date-only arithmetic on 'YYYY-MM-DD' strings (port of utils/dates.js)."""
from __future__ import annotations

import calendar
from datetime import date, datetime, timedelta, timezone
from typing import Optional
from zoneinfo import ZoneInfo


def _parse(s):
    y, m, d = (int(x) for x in str(s)[:10].split("-"))
    return y, m, d


def _fmt(y: int, m: int, d: int) -> str:
    return f"{y:04d}-{m:02d}-{d:02d}"


def add_months(date_str, months: int) -> str:
    """Keeps the day-of-month when possible, otherwise clamps to the last day of the target month."""
    y, m, d = _parse(date_str)
    total = y * 12 + (m - 1) + months
    ny, nm = total // 12, total % 12 + 1
    return _fmt(ny, nm, min(d, calendar.monthrange(ny, nm)[1]))


def add_days(date_str, days: int) -> str:
    y, m, d = _parse(date_str)
    t = date(y, m, d) + timedelta(days=days)
    return _fmt(t.year, t.month, t.day)


def diff_days(a, b) -> int:
    return (date(*_parse(a)) - date(*_parse(b))).days


def today_in(tz: str, now: Optional[datetime] = None) -> str:
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    return now.astimezone(ZoneInfo(tz)).date().isoformat()


# Old names that browsers still report but some PostgreSQL servers do not recognise.
_RENAMED_ZONES = {
    "Africa/Asmera": "Africa/Asmara",
    "America/Buenos_Aires": "America/Argentina/Buenos_Aires",
    "America/Catamarca": "America/Argentina/Catamarca",
    "America/Cordoba": "America/Argentina/Cordoba",
    "America/Godthab": "America/Nuuk",
    "America/Indianapolis": "America/Indiana/Indianapolis",
    "America/Jujuy": "America/Argentina/Jujuy",
    "America/Louisville": "America/Kentucky/Louisville",
    "America/Mendoza": "America/Argentina/Mendoza",
    "Asia/Calcutta": "Asia/Kolkata",
    "Asia/Katmandu": "Asia/Kathmandu",
    "Asia/Rangoon": "Asia/Yangon",
    "Asia/Saigon": "Asia/Ho_Chi_Minh",
    "Atlantic/Faeroe": "Atlantic/Faroe",
    "Europe/Kiev": "Europe/Kyiv",
    "Pacific/Ponape": "Pacific/Pohnpei",
    "Pacific/Truk": "Pacific/Chuuk",
}


def canonical_timezone(tz: str) -> str:
    return _RENAMED_ZONES.get(tz, tz)


def is_valid_timezone(tz) -> bool:
    try:
        ZoneInfo(tz)
        return True
    except Exception:
        return False


_FREQ_MONTHS = {"monthly": 1, "quarterly": 3, "semi_annual": 6, "yearly": 12}


def interval_months(frequency: str, custom_months: Optional[int]) -> Optional[int]:
    if frequency == "one_time":
        return None
    if frequency == "custom":
        return custom_months
    return _FREQ_MONTHS.get(frequency)


def next_period(prev_end, frequency: str, custom_months: Optional[int]):
    """Next period after one ending on prev_end; None for one-time renewals."""
    n = interval_months(frequency, custom_months)
    if not n:
        return None
    start = add_days(prev_end, 1)
    return {"start": start, "end": add_days(add_months(start, n), -1)}
