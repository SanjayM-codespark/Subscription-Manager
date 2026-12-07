"""Excel (.xlsx) and PDF of a report dict from flow_reports_service. No database here.

The workbook is written directly (one sheet, inline strings), so no extra library is needed. Text cells are stored as
strings, never as formulas.
"""
from __future__ import annotations

import io
import re
import zipfile
from datetime import date
from xml.sax.saxutils import escape, quoteattr

from reportlab.lib import colors
from reportlab.lib.pagesizes import A4, landscape
from reportlab.lib.units import mm
from reportlab.platypus import SimpleDocTemplate, Spacer, Table, TableStyle

from app.services.invoice_pdf import RULE, SHADE, _p, _t, long_date, money_in

_BAD_XML = re.compile(r"[^\x09\x0a\x0d\x20-퟿-�]")
_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
# cell styles, by position in cellXfs below
_PLAIN, _BOLD, _MONEY, _MONEY_BOLD, _DATE = 0, 1, 2, 3, 4
_STYLES = (f'<styleSheet xmlns="{_NS}"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts>'
           '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>'
           '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
           '<borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs>'
           '<cellXfs count="5"><xf/><xf fontId="1" applyFont="1"/><xf numFmtId="4" applyNumberFormat="1"/>'
           '<xf numFmtId="4" fontId="1" applyNumberFormat="1" applyFont="1"/><xf numFmtId="164" applyNumberFormat="1"/></cellXfs></styleSheet>')


def _heading(report: dict, column: dict) -> str:
    return f"{column['label']} ({report['currency']})" if column["type"] == "money" else column["label"]


def _ref(col: int, row: int) -> str:
    name = ""
    col += 1
    while col:
        col, rem = divmod(col - 1, 26)
        name = chr(65 + rem) + name
    return f"{name}{row}"


def _cell(ref: str, value, kind: str, bold: bool) -> str:
    if value is None or value == "":
        return ""
    if kind in ("money", "number", "percent") and not (isinstance(value, str) and not re.fullmatch(r"-?\d+(\.\d+)?", value)):
        style = (_MONEY_BOLD if bold else _MONEY) if kind == "money" else (_BOLD if bold else _PLAIN)
        return f'<c r="{ref}" s="{style}"><v>{value}</v></c>'
    if kind == "date" and re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(value)):
        serial = (date.fromisoformat(value) - date(1899, 12, 30)).days
        return f'<c r="{ref}" s="{_DATE}"><v>{serial}</v></c>'
    text = escape(_BAD_XML.sub("", str(value)))
    return f'<c r="{ref}" s="{_BOLD if bold else _PLAIN}" t="inlineStr"><is><t xml:space="preserve">{text}</t></is></c>'


def to_xlsx(report: dict, company: str) -> bytes:
    columns = report["columns"]
    # a "plain" sheet starts with the column names, so the file can be imported again
    lines = [] if report.get("plain") else [[(company, "text", True)], [(report["title"], "text", True)], [(report["note"], "text", False)], []]
    lines.append([(_heading(report, c), "text", True) for c in columns])
    lines += [[(v, c["type"], False) for v, c in zip(row, columns)] for row in report["rows"]]
    if report["totals"]:
        lines.append([(v, c["type"] if i else "text", True) for i, (v, c) in enumerate(zip(report["totals"], columns))])
    data = "".join(
        f'<row r="{n}">{"".join(_cell(_ref(i, n), v, kind, bold) for i, (v, kind, bold) in enumerate(line))}</row>'
        for n, line in enumerate(lines, start=1))
    widths = "".join(f'<col min="{i}" max="{i}" width="{24 if c["type"] == "text" else 18}" customWidth="1"/>' for i, c in enumerate(columns, start=1))
    sheet = f'<worksheet xmlns="{_NS}"><cols>{widths}</cols><sheetData>{data}</sheetData></worksheet>'
    name = quoteattr(re.sub(r"[\[\]:*?/\\]", " ", report["title"])[:31])
    head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    types = "application/vnd.openxmlformats-officedocument.spreadsheetml"
    parts = {
        "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                               '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                               '<Default Extension="xml" ContentType="application/xml"/>'
                               f'<Override PartName="/xl/workbook.xml" ContentType="{types}.sheet.main+xml"/>'
                               f'<Override PartName="/xl/worksheets/sheet1.xml" ContentType="{types}.worksheet+xml"/>'
                               f'<Override PartName="/xl/styles.xml" ContentType="{types}.styles+xml"/></Types>',
        "_rels/.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                       f'<Relationship Id="rId1" Type="{_REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>',
        "xl/workbook.xml": f'<workbook xmlns="{_NS}" xmlns:r="{_REL}"><sheets><sheet name={name} sheetId="1" r:id="rId1"/></sheets></workbook>',
        "xl/_rels/workbook.xml.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                                      f'<Relationship Id="rId1" Type="{_REL}/worksheet" Target="worksheets/sheet1.xml"/>'
                                      f'<Relationship Id="rId2" Type="{_REL}/styles" Target="styles.xml"/></Relationships>',
        "xl/styles.xml": _STYLES,
        "xl/worksheets/sheet1.xml": sheet,
    }
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for path, body in parts.items():
            z.writestr(path, head + body)
    return out.getvalue()


def to_pdf(report: dict, company: str) -> bytes:
    columns = report["columns"]
    page = landscape(A4)
    width = page[0] - 28 * mm

    def show(value, kind):
        if value is None:
            return "-"
        if value == "":
            return ""
        if kind == "money":
            return money_in(value, report["currency"])
        if kind == "date" and re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(value)):
            return long_date(value)
        if kind == "percent":
            return f"{value}%"
        return str(value)

    right = {"money", "number", "percent"}
    rows = [[_p(_t(_heading(report, c)), "th_r" if c["type"] in right else "th") for c in columns]]
    totals = [["" if v is None else v for v in report["totals"]]] if report["totals"] else []
    for row in [*report["rows"], *totals]:
        rows.append([_p(_t(show(v, c["type"] if v != "Total" else "text")), "td_r" if c["type"] in right else "td") for v, c in zip(row, columns)])
    weights = [1.6 if c["type"] == "text" else 1 for c in columns]
    table = Table(rows, colWidths=[width * w / sum(weights) for w in weights], repeatRows=1)
    table.setStyle(TableStyle([("BACKGROUND", (0, 0), (-1, 0), SHADE), ("LINEBELOW", (0, 0), (-1, -1), 0.5, RULE),
                               ("VALIGN", (0, 0), (-1, -1), "TOP"), ("TEXTCOLOR", (0, 0), (-1, -1), colors.black)]))
    story = [_p(_t(company), "company"), _p(_t(report["title"]), "title"), _p(_t(report["note"]), "small"),
             _p(_t(f"Generated on {long_date(report['generatedOn'])}"), "small"), Spacer(1, 4 * mm)]
    story.append(table if report["rows"] else _p("No records for these filters.", "muted"))
    out = io.BytesIO()
    SimpleDocTemplate(out, pagesize=page, leftMargin=14 * mm, rightMargin=14 * mm, topMargin=12 * mm, bottomMargin=12 * mm,
                      title=report["title"]).build(story)
    return out.getvalue()
