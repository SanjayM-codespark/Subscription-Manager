"""JavaScript-style number conversion: Number('18.00') serialises as 18, not 18.0."""
from typing import Any, Optional


def num(v: Any) -> Optional[int | float]:
    if v is None:
        return None
    f = float(v)
    return int(f) if f.is_integer() else f


def num_or_none(v: Any) -> Optional[int | float]:
    return None if v is None else num(v)
