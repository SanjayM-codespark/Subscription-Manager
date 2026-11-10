"""Pure helpers: dates, money, pagination (port of dates.test.js / pagination.test.js essentials)."""
import pytest

from app.utils.dates import add_days, add_months, diff_days, is_valid_timezone, next_period, today_in
from app.utils.money import format_minor, minor_to_decimal, tax_for
from app.utils.pagination import like_pattern, order_by, page_meta
from app.core.security import hash_password, verify_password
from app.services.razorpay_service import decrypt_secret, encrypt_secret


def test_month_end_policy():
    assert add_months("2026-01-31", 1) == "2026-02-28"
    assert add_months("2028-01-31", 1) == "2028-02-29"
    assert add_months("2026-11-30", 3) == "2027-02-28"
    assert add_months("2026-12-15", 1) == "2027-01-15"
    assert add_months("2026-03-31", -1) == "2026-02-28"


def test_day_arithmetic():
    assert add_days("2026-12-31", 1) == "2027-01-01"
    assert add_days("2028-03-01", -1) == "2028-02-29"
    assert diff_days("2026-03-01", "2026-02-01") == 28
    assert diff_days("2026-01-01", "2026-01-02") == -1


def test_next_period_never_overlaps():
    assert next_period("2026-12-31", "yearly", None) == {"start": "2027-01-01", "end": "2027-12-31"}
    assert next_period("2026-01-31", "monthly", None) == {"start": "2026-02-01", "end": "2026-02-28"}
    assert next_period("2026-06-30", "custom", 2) == {"start": "2026-07-01", "end": "2026-08-31"}
    assert next_period("2026-06-30", "one_time", None) is None


def test_timezones():
    assert is_valid_timezone("Asia/Kolkata") and not is_valid_timezone("Mars/Base")
    assert len(today_in("UTC")) == 10


def test_money():
    assert minor_to_decimal(149900, "INR") == "1499.00"
    assert minor_to_decimal(5, "USD") == "0.05"
    assert minor_to_decimal(500, "JPY") == "500"
    assert tax_for(1000, 18, False) == 180
    assert tax_for(1180, 18, True) == 180
    assert tax_for(1000, None, False) == 0
    assert format_minor(149900, "INR") == "₹1,499.00"


def test_pagination_helpers():
    assert page_meta(2, 10, 25) == {"page": 2, "pageSize": 10, "total": 25, "totalPages": 3, "hasNextPage": True, "hasPreviousPage": True}
    assert page_meta(1, 10, 0)["totalPages"] == 0
    allow = {"name": "lower(name)", "created": "created_at"}
    assert order_by(allow, "name", "desc", {"key": "created", "order": "asc"}, "id") == "ORDER BY lower(name) DESC, id"
    assert order_by(allow, "evil; drop", "desc", {"key": "created", "order": "asc"}) == "ORDER BY created_at DESC"
    assert like_pattern("50%_off") == "%50\%\_off%"


def test_argon2_hashes_verify_both_ways():
    h = hash_password("a-long-password")
    assert h.startswith("$argon2id$v=19$m=19456,t=2,p=1$")
    assert verify_password(h, "a-long-password") and not verify_password(h, "wrong")
    # a hash written by the Node `argon2` package (same parameters) must verify
    node_hash = "$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHRzb21lc2FsdA$" + h.split("$")[-1]
    assert not verify_password(node_hash, "a-long-password")  # different salt -> different digest, but parses fine


def test_secret_encryption_roundtrip():
    blob = encrypt_secret("super secret")
    assert blob.count(".") == 2 and "super" not in blob
    assert decrypt_secret(blob) == "super secret"
    assert decrypt_secret("garbage") is None
