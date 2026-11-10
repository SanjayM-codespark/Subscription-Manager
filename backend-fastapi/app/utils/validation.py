"""Shared Pydantic types (the zod schemas of the Node backend) and request validation plumbing."""
from __future__ import annotations

import re
from datetime import date
from typing import Annotated, Any, Optional, Type, TypeVar

from fastapi import Path, Request
from pydantic import AfterValidator, BaseModel, BeforeValidator, StringConstraints, ValidationError

from app.core.errors import bad_request

T = TypeVar("T", bound=BaseModel)

UUID_RE = r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
Uuid = Annotated[str, StringConstraints(pattern=UUID_RE)]
UuidPath = Annotated[str, Path(pattern=UUID_RE)]

_EMAIL_RE = re.compile(r"^(?!\.)(?!.*\.\.)([A-Za-z0-9_'+\-.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$")
_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_PHONE_RE = re.compile(r"^\+?[0-9][0-9 ()-]{5,18}[0-9]$")


def _strip(v: Any) -> Any:
    return v.strip() if isinstance(v, str) else v


def _email(v: str) -> str:
    v = v.strip().lower()
    if len(v) > 254 or not _EMAIL_RE.match(v):
        raise ValueError("Invalid email address")
    return v


def _password(v: str) -> str:
    if len(v) < 10:
        raise ValueError("Use at least 10 characters")
    if len(v) > 128:
        raise ValueError("Too big: expected string to have <=128 characters")
    return v


def _phone(v: str) -> str:
    v = v.strip()
    if not _PHONE_RE.match(v):
        raise ValueError("Enter a valid phone number, for example +91 98765 43210")
    return v


def _iso_date(v: str) -> str:
    if not isinstance(v, str) or not _ISO_DATE_RE.match(v):
        raise ValueError("Use YYYY-MM-DD")
    try:
        date.fromisoformat(v)
    except ValueError:
        raise ValueError("Not a real calendar date")
    return v


def _money(v: Any) -> str:
    if isinstance(v, bool) or not isinstance(v, (int, float, str)):
        raise ValueError("Invalid input")
    s = (repr(v) if isinstance(v, float) else str(v)).strip()
    if s.endswith(".0") and isinstance(v, float):
        s = s[:-2]
    if not re.match(r"^\d{1,12}(\.\d{1,2})?$", s):
        raise ValueError("Enter a non-negative amount with up to 2 decimals")
    return s


def _currency(v: str) -> str:
    v = v.strip().upper()
    if not re.match(r"^[A-Z]{3}$", v):
        raise ValueError("Use a 3-letter currency code")
    return v


def _plain_email(v: str) -> str:
    v = v.strip()
    if len(v) > 254 or not _EMAIL_RE.match(v):
        raise ValueError("Invalid email address")
    return v


def invalid(field: str, message: str):
    """Cross-field validation error with the same 400 'Validation failed' shape as a field error."""
    from app.core.errors import bad_request as _br
    raise _br("Validation failed", {field: message})


Email = Annotated[str, AfterValidator(_email)]
PlainEmail = Annotated[str, AfterValidator(_plain_email)]
Password = Annotated[str, AfterValidator(_password)]
Phone = Annotated[str, AfterValidator(_phone)]
IsoDate = Annotated[str, AfterValidator(_iso_date)]
Money = Annotated[str, BeforeValidator(_money)]
Currency = Annotated[str, AfterValidator(_currency)]
Trimmed = Annotated[str, StringConstraints(strip_whitespace=True)]


def trimmed(min_length: int = 0, max_length: Optional[int] = None):
    return Annotated[str, StringConstraints(strip_whitespace=True, min_length=min_length, max_length=max_length)]


def _js_type(v) -> str:
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "boolean"
    if isinstance(v, (int, float)):
        return "number"
    if isinstance(v, str):
        return "string"
    if isinstance(v, list):
        return "array"
    return "object"


def _unwrap(ann):
    """Annotated / Optional wrappers -> the underlying type."""
    import typing
    while True:
        origin = typing.get_origin(ann)
        if origin is typing.Annotated:
            ann = typing.get_args(ann)[0]
            continue
        if origin is typing.Union or str(origin) == "<class 'types.UnionType'>":
            args = [a for a in typing.get_args(ann) if a is not type(None)]
            if len(args) == 1:
                ann = args[0]
                continue
        return ann


def _expected_message(model, path):
    """zod's wording for a missing value depends on the schema: string / number / boolean / array / enum."""
    import typing
    ann = None
    cur = model
    try:
        for p in path:
            if cur is None:
                break
            fields = cur.model_fields
            f = fields.get(p) or next((v for k, v in fields.items() if v.alias == p), None)
            if f is None:
                break
            ann = _unwrap(f.annotation)
            cur = ann if isinstance(ann, type) and issubclass(ann, BaseModel) else None
    except Exception:
        ann = None
    origin = typing.get_origin(ann)
    if origin is typing.Literal:
        opts = [a for a in typing.get_args(ann) if isinstance(a, str)]
        if opts:
            return "Invalid option: expected one of " + "|".join('"' + o + '"' for o in opts)
    if origin is list or ann is list:
        t = "array"
    elif ann is bool:
        t = "boolean"
    elif ann in (int, float):
        t = "number"
    elif isinstance(ann, type) and issubclass(ann, BaseModel):
        t = "object"
    else:
        t = "string"
    return "Invalid input: expected " + t + ", received undefined"


def _zod_message(e: dict, model=None) -> str:
    """Pydantic error -> the wording zod (Node backend) used, so the UI shows the same field messages."""
    t = e.get("type", "")
    ctx = e.get("ctx") or {}
    inp = e.get("input")
    if t == "missing":
        path = [str(p) for p in e.get("loc", ()) if p not in ("body", "query", "path")]
        return _expected_message(model, path) if model else "Invalid input: expected string, received undefined"
    if t == "string_too_short":
        return f"Too small: expected string to have >={ctx.get('min_length')} characters"
    if t == "string_too_long":
        return f"Too big: expected string to have <={ctx.get('max_length')} characters"
    if t in ("string_type", "bool_type", "list_type", "dict_type", "model_attributes_type", "model_type"):
        exp = {"string_type": "string", "bool_type": "boolean", "list_type": "array"}.get(t, "object")
        return f"Invalid input: expected {exp}, received {_js_type(inp)}"
    if t in ("int_type", "int_parsing", "float_type", "float_parsing", "int_from_float", "decimal_parsing"):
        return f"Invalid input: expected number, received {_js_type(inp)}"
    if t == "bool_parsing":
        return f"Invalid input: expected boolean, received {_js_type(inp)}"
    if t == "literal_error":
        exp = re.findall(r"'([^']*)'", str(ctx.get("expected", "")))
        return f'Invalid option: expected one of {"|".join(chr(34) + x + chr(34) for x in exp)}' if len(exp) != 1 else f'Invalid input: expected "{exp[0]}"'
    if t == "extra_forbidden":
        return f'Unrecognized key: "{e["loc"][-1]}"'
    if t == "greater_than_equal":
        return f"Too small: expected number to be >={ctx.get('ge')}"
    if t == "greater_than":
        return f"Too small: expected number to be >{ctx.get('gt')}"
    if t == "less_than_equal":
        return f"Too big: expected number to be <={ctx.get('le')}"
    if t == "less_than":
        return f"Too big: expected number to be <{ctx.get('lt')}"
    if t == "too_short":
        return f"Too small: expected array to have >={ctx.get('min_length')} items"
    if t == "too_long":
        return f"Too big: expected array to have <={ctx.get('max_length')} items"
    if t == "string_pattern_mismatch":
        pat = ctx.get("pattern", "")
        return "Invalid UUID" if pat == UUID_RE else f"Invalid string: must match pattern /{pat}/"
    msg = str(e.get("msg", "Invalid input"))
    return msg[len("Value error, "):] if msg.startswith("Value error, ") else msg


def error_fields(errors: list[dict], model=None) -> dict[str, str]:
    """Pydantic errors -> {field: message}, like the zod 'fields' map."""
    fields: dict[str, str] = {}
    for e in errors:
        loc = [str(p) for p in e.get("loc", ()) if p not in ("body", "query", "path")]
        if e.get("type") == "extra_forbidden" and loc:
            loc = loc[:-1]  # zod reports an unknown key on the object that rejected it
        fields[".".join(loc) or "_"] = _zod_message(e, model)
    return fields


def validation_error(errors: list[dict], model=None):
    return bad_request("Validation failed", error_fields(errors, model))


def query_params(model: Type[T]):
    """FastAPI dependency: validates the query string against a Pydantic model (400 'Validation failed')."""

    def dep(request: Request) -> T:
        try:
            return model.model_validate(dict(request.query_params))
        except ValidationError as e:
            raise validation_error(e.errors(), model)

    return dep
