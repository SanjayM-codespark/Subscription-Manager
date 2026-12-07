"""Reads the first sheet of an uploaded .xlsx or .csv file into rows of text. No database here.

The upload is untrusted: sizes are limited before anything is unpacked, and XML with a DOCTYPE is refused.
"""
from __future__ import annotations

import csv
import io
import re
import zipfile
from datetime import date, timedelta
from decimal import Decimal, InvalidOperation
from xml.etree import ElementTree

from app.core.errors import bad_request

MAX_UNPACKED = 30 * 1024 * 1024
MAX_COLUMNS = 60
_NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
_REL = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
_UNREADABLE = "This file could not be read. Save it as .xlsx or .csv and try again."


def _xml(book: zipfile.ZipFile, name: str):
    data = book.read(name)
    if b"<!DOCTYPE" in data[:4096] or b"<!ENTITY" in data:
        raise bad_request(_UNREADABLE)
    return ElementTree.fromstring(data)


def _number(text: str) -> str:
    """9.87654321E9 (how Excel stores a typed phone number) -> '9876543210'."""
    try:
        value = Decimal(text)
    except InvalidOperation:
        return text
    return str(int(value)) if value == value.to_integral_value() else format(value.normalize(), "f")


def _column(ref: str) -> int:
    n = 0
    for ch in re.match(r"[A-Z]*", ref).group():
        n = n * 26 + ord(ch) - 64
    return n - 1


def _first_sheet(book: zipfile.ZipFile) -> str:
    sheet = _xml(book, "xl/workbook.xml").find(f"{_NS}sheets/{_NS}sheet")
    rel_id = sheet.get(f"{_REL}id")
    for rel in _xml(book, "xl/_rels/workbook.xml.rels"):
        if rel.get("Id") == rel_id:
            target = rel.get("Target").lstrip("/")
            return target if target.startswith("xl/") else f"xl/{target}"
    raise bad_request(_UNREADABLE)


def _date_styles(book: zipfile.ZipFile) -> set:
    """Positions in cellXfs that show a number as a date."""
    if "xl/styles.xml" not in book.namelist():
        return set()
    root = _xml(book, "xl/styles.xml")
    custom = {f.get("numFmtId"): f.get("formatCode", "") for f in root.iter(f"{_NS}numFmt")}
    xfs = root.find(f"{_NS}cellXfs")
    out = set()
    for i, xf in enumerate(list(xfs) if xfs is not None else []):
        fmt = xf.get("numFmtId", "0")
        code = re.sub(r'"[^"]*"|\[[^\]]*\]', "", custom.get(fmt, "")).lower()
        if 14 <= int(fmt) <= 22 or "y" in code or "d" in code:
            out.add(i)
    return out


def _xlsx(data: bytes, max_rows: int) -> list:
    try:
        book = zipfile.ZipFile(io.BytesIO(data))
        if sum(i.file_size for i in book.infolist()) > MAX_UNPACKED:
            raise bad_request("This file is too large to read")
        shared = []
        if "xl/sharedStrings.xml" in book.namelist():
            shared = ["".join(t.text or "" for t in si.iter(f"{_NS}t")) for si in _xml(book, "xl/sharedStrings.xml")]
        dates = _date_styles(book)
        rows = []
        for row in _xml(book, _first_sheet(book)).iter(f"{_NS}row"):
            values: list = []
            for cell in row.findall(f"{_NS}c"):
                at = _column(cell.get("r", "")) if cell.get("r") else len(values)
                if at >= MAX_COLUMNS:
                    continue
                kind, v = cell.get("t"), cell.findtext(f"{_NS}v")
                if kind == "s" and v is not None:
                    text = shared[int(v)]
                elif kind == "inlineStr":
                    text = "".join(t.text or "" for t in cell.iter(f"{_NS}t"))
                elif v is None:
                    text = ""
                elif kind in ("str", "e"):
                    text = v
                elif kind == "b":
                    text = "yes" if v == "1" else "no"
                elif int(cell.get("s", "0")) in dates:
                    text = (date(1899, 12, 30) + timedelta(days=int(float(v)))).isoformat()
                else:
                    text = _number(v)
                values += [""] * (at + 1 - len(values))
                values[at] = text
            rows.append(values)
            if len(rows) > max_rows + 50:   # some blank lines are allowed on top of the limit
                break
        return rows
    except (zipfile.BadZipFile, KeyError, IndexError, ValueError, AttributeError, OverflowError, ElementTree.ParseError):
        raise bad_request(_UNREADABLE)


def _csv(data: bytes) -> list:
    for encoding in ("utf-8-sig", "cp1252"):
        try:
            text = data.decode(encoding)
            break
        except UnicodeDecodeError:
            continue
    else:
        raise bad_request(_UNREADABLE)
    if "\x00" in text:
        raise bad_request(_UNREADABLE)
    first = text.split("\n", 1)[0]
    delimiter = max((",", ";", "\t"), key=first.count)
    try:
        return [row[:MAX_COLUMNS] for row in csv.reader(io.StringIO(text), delimiter=delimiter)]
    except csv.Error:
        raise bad_request(_UNREADABLE)


def read_table(file_name: str, data: bytes, max_rows: int) -> tuple[list, list]:
    """(headers, [(line number in the file, values)]). The first non-empty line is the header."""
    if not data:
        raise bad_request("The file is empty")
    ext = file_name.rsplit(".", 1)[-1].lower() if "." in file_name else ""
    if ext not in ("xlsx", "csv"):
        raise bad_request("Choose an .xlsx or .csv file")
    raw = _xlsx(data, max_rows) if ext == "xlsx" else _csv(data)
    lines = [(n, [str(v).strip() for v in row]) for n, row in enumerate(raw, start=1)]
    lines = [(n, row) for n, row in lines if any(row)]
    if len(lines) < 2:
        raise bad_request("The file needs a header line and at least one record")
    headers, rows = lines[0][1], lines[1:]
    if len(rows) > max_rows:
        raise bad_request(f"Import at most {max_rows} rows at a time")
    return headers, [(n, row + [""] * (len(headers) - len(row))) for n, row in rows]
