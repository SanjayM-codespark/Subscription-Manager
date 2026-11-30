"""A4 customer-invoice PDF in the familiar layout of a standard accounting customer invoice (seller block at the top,
big invoice number, customer address, date boxes, item table, totals on the right, payment communication, footer).

Built with ReportLab's platypus: text is real text (selectable and searchable), long item lists flow onto further pages
with the table header repeated, and every page carries the footer and "Page x of y". Amounts are printed with the
currency code, never a symbol, so no glyph can be missing from the font.

Input is the plain dict built by invoice_service.document(): nothing here touches the database.
"""
from __future__ import annotations

import io
from datetime import date
from typing import Optional
from xml.sax.saxutils import escape

from reportlab.lib import colors
from reportlab.lib.enums import TA_LEFT, TA_RIGHT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas as rl_canvas
from reportlab.platypus import (Image, KeepTogether, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle)

from app.services.invoice_calc import d

PAGE_W, PAGE_H = A4
MARGIN_X = 16 * mm
FRAME_PAD = 6  # SimpleDocTemplate's frame keeps 6pt inside the margins
CONTENT_W = PAGE_W - 2 * MARGIN_X - 2 * FRAME_PAD
ACCENT = colors.HexColor("#714B67")      # a muted plum for headings and rules (our own palette, no third-party branding)
INK = colors.HexColor("#1f2933")
MUTED = colors.HexColor("#5f6b7a")
RULE = colors.HexColor("#d9dde3")
SHADE = colors.HexColor("#f4f5f7")

TYPE_TITLES = {"tax_invoice": "Tax Invoice", "invoice": "Invoice", "proforma": "Proforma Invoice"}

_base = ParagraphStyle("base", fontName="Helvetica", fontSize=9, leading=12, textColor=INK)
S = {
    "body": _base,
    "small": ParagraphStyle("small", parent=_base, fontSize=8, leading=10.5, textColor=MUTED),
    "muted": ParagraphStyle("muted", parent=_base, textColor=MUTED),
    "bold": ParagraphStyle("bold", parent=_base, fontName="Helvetica-Bold"),
    "company": ParagraphStyle("company", parent=_base, fontName="Helvetica-Bold", fontSize=12, leading=15),
    "title": ParagraphStyle("title", parent=_base, fontName="Helvetica-Bold", fontSize=20, leading=25, textColor=ACCENT),
    "label": ParagraphStyle("label", parent=_base, fontName="Helvetica-Bold", fontSize=8, leading=10, textColor=MUTED),
    "th": ParagraphStyle("th", parent=_base, fontName="Helvetica-Bold", fontSize=8.5, leading=10.5),
    "th_r": ParagraphStyle("th_r", parent=_base, fontName="Helvetica-Bold", fontSize=8.5, leading=10.5, alignment=TA_RIGHT),
    "td": ParagraphStyle("td", parent=_base, fontSize=8.5, leading=11),
    "td_r": ParagraphStyle("td_r", parent=_base, fontSize=8.5, leading=11, alignment=TA_RIGHT),
    "td_sub": ParagraphStyle("td_sub", parent=_base, fontSize=7.5, leading=9.5, textColor=MUTED),
    "right": ParagraphStyle("right", parent=_base, alignment=TA_RIGHT),
    "right_bold": ParagraphStyle("right_bold", parent=_base, alignment=TA_RIGHT, fontName="Helvetica-Bold"),
    "grand": ParagraphStyle("grand", parent=_base, fontName="Helvetica-Bold", fontSize=11, leading=14),
    "grand_r": ParagraphStyle("grand_r", parent=_base, fontName="Helvetica-Bold", fontSize=11, leading=14, alignment=TA_RIGHT),
    "h": ParagraphStyle("h", parent=_base, fontName="Helvetica-Bold", fontSize=9.5, leading=12, textColor=ACCENT, spaceBefore=6),
    "left": ParagraphStyle("left", parent=_base, alignment=TA_LEFT),
}


def _p(text, style="body") -> Paragraph:
    return Paragraph(text, S[style])


def _t(text) -> str:
    """Escapes user text for a Paragraph and keeps its line breaks."""
    return escape(str(text or "")).replace("\n", "<br/>")


def money(v) -> str:
    """1234567.5 -> '1,234,567.50' (INR invoices use lakh grouping: '12,34,567.50')."""
    return f"{d(v):,.2f}"


def money_in(v, currency: str) -> str:
    if currency == "INR":
        s = f"{d(v):.2f}"
        neg = s.startswith("-")
        whole, frac = s.lstrip("-").split(".")
        if len(whole) > 3:
            head, tail = whole[:-3], whole[-3:]
            groups = []
            while len(head) > 2:
                groups.insert(0, head[-2:])
                head = head[:-2]
            if head:
                groups.insert(0, head)
            whole = ",".join(groups + [tail])
        return f"{'-' if neg else ''}{whole}.{frac}"
    return money(v)


def long_date(v) -> str:
    if not v:
        return ""
    x = date.fromisoformat(str(v)[:10])
    return x.strftime("%d %b %Y")


def _qty(v) -> str:
    q = d(v)
    return f"{q:.0f}" if q == q.to_integral_value() else f"{q:.2f}"


def _rate(v) -> str:
    r = d(v)
    return f"{r:.0f}%" if r == r.to_integral_value() else f"{r:.2f}%"


def _image(data: Optional[bytes], max_w: float, max_h: float) -> Optional[Image]:
    if not data:
        return None
    try:
        reader = ImageReader(io.BytesIO(data))
        w, h = reader.getSize()
        scale = min(max_w / w, max_h / h)  # fit the box, keeping the proportions
        img = Image(io.BytesIO(data), width=w * scale, height=h * scale)
        img.hAlign = "LEFT"
        return img
    except Exception:  # noqa: BLE001  a damaged image must never stop the invoice
        return None


# ------------------------------------------------------------------ page decorations
class _NumberedCanvas(rl_canvas.Canvas):
    """Draws "Page x of y" once the total page count is known."""

    def __init__(self, *a, **kw):
        super().__init__(*a, **kw)
        self._saved = []

    def showPage(self):  # noqa: N802 (ReportLab API)
        self._saved.append(dict(self.__dict__))
        self._startPage()

    def save(self):
        total = len(self._saved)
        for state in self._saved:
            self.__dict__.update(state)
            self.setFont("Helvetica", 7.5)
            self.setFillColor(MUTED)
            self.drawRightString(PAGE_W - MARGIN_X, 10 * mm, f"Page {self._pageNumber} of {total}")
            super().showPage()
        super().save()


def _decorate(doc_data: dict):
    company = doc_data["company"]
    stamp = doc_data.get("stamp")

    def draw(c: rl_canvas.Canvas, _doc):
        c.saveState()
        # footer: the seller's contact line
        c.setStrokeColor(RULE)
        c.setLineWidth(0.6)
        c.line(MARGIN_X, 15 * mm, PAGE_W - MARGIN_X, 15 * mm)
        bits = [x for x in (company.get("phone"), company.get("email"), company.get("website")) if x]
        c.setFont("Helvetica", 7.5)
        c.setFillColor(MUTED)
        c.drawCentredString(PAGE_W / 2, 10.5 * mm, "  |  ".join(bits)[:160])
        if doc_data.get("footerNote"):
            c.drawCentredString(PAGE_W / 2, 10.5 * mm - 9, str(doc_data["footerNote"])[:140])
        c.drawString(MARGIN_X, 10 * mm, str(doc_data.get("number") or "Draft"))
        if stamp:
            # DRAFT / CANCELLED across the page, light enough to keep the text readable
            c.setFont("Helvetica-Bold", 90)
            c.setFillColor(colors.Color(0.85, 0.2, 0.2, alpha=0.10) if stamp == "CANCELLED" else colors.Color(0.45, 0.3, 0.4, alpha=0.08))
            c.translate(PAGE_W / 2, PAGE_H / 2)
            c.rotate(35)
            c.drawCentredString(0, 0, stamp)
        c.restoreState()

    return draw


# ------------------------------------------------------------------ content blocks
def _header(doc: dict) -> list:
    company = doc["company"]
    logo = _image(company.get("logoData"), 48 * mm, 20 * mm)
    # with a logo the name heads the address block; without one it stands on the left instead (never twice)
    lines = [f"<b>{_t(company.get('name'))}</b>"] if logo else []
    addr = ", ".join(x for x in (company.get("address"),) if x)
    if addr:
        lines.append(_t(addr))
    city_line = ", ".join(x for x in (company.get("city"), company.get("state"), company.get("postalCode"), company.get("country")) if x)
    if city_line:
        lines.append(_t(city_line))
    ids = []
    if company.get("gstin"):
        ids.append(f"GSTIN: {_t(company['gstin'])}")
    if company.get("pan"):
        ids.append(f"PAN: {_t(company['pan'])}")
    if ids:
        lines.append(" &nbsp;·&nbsp; ".join(ids))
    seller = Paragraph("<br/>".join(lines), ParagraphStyle("seller", parent=S["body"], alignment=TA_RIGHT, fontSize=8.5, leading=11.5))
    left = logo or _p(_t(company.get("name")), "company")
    t = Table([[left, seller]], colWidths=[CONTENT_W * 0.45, CONTENT_W * 0.55])
    t.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP"), ("LEFTPADDING", (0, 0), (-1, -1), 0), ("RIGHTPADDING", (0, 0), (-1, -1), 0),
                           ("LINEBELOW", (0, 0), (-1, 0), 0.8, ACCENT), ("BOTTOMPADDING", (0, 0), (-1, -1), 8)]))
    return [t, Spacer(1, 8 * mm)]


def _parties(doc: dict) -> list:
    cust = doc["customer"]
    lines = [f"<b>{_t(cust.get('companyName'))}</b>"]
    if cust.get("contactPerson"):
        lines.append(f"Attn: {_t(cust['contactPerson'])}")
    if cust.get("address"):
        lines.append(_t(cust["address"]))
    city_line = ", ".join(x for x in (cust.get("city"), cust.get("state"), cust.get("country")) if x)
    if city_line:
        lines.append(_t(city_line))
    if cust.get("email"):
        lines.append(_t(cust["email"]))
    if cust.get("phone"):
        lines.append(_t(cust["phone"]))
    if cust.get("gstin"):
        lines.append(f"GSTIN: {_t(cust['gstin'])}")
    bill_to = [_p("BILL TO", "label"), Spacer(1, 2), _p("<br/>".join(lines))]

    title = TYPE_TITLES.get(doc["invoiceType"], "Invoice")
    number = doc.get("number") or "Draft"
    head = [_p(f"{title}", "muted"), _p(_t(number), "title")]
    t = Table([[head, bill_to]], colWidths=[CONTENT_W * 0.5, CONTENT_W * 0.5])
    t.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP"), ("LEFTPADDING", (0, 0), (-1, -1), 0), ("RIGHTPADDING", (0, 0), (-1, -1), 0)]))
    return [t, Spacer(1, 6 * mm)]


def _info_boxes(doc: dict) -> list:
    boxes = [("Invoice Date", long_date(doc["invoiceDate"])), ("Due Date", long_date(doc["dueDate"]))]
    if doc.get("renewalReference"):
        boxes.append(("Renewal Reference", doc["renewalReference"]))
    boxes.append(("Client Reference", doc["customer"].get("code") or ""))
    if doc["taxMode"] == "gst" and doc.get("placeOfSupply"):
        boxes.append(("Place of Supply", doc["placeOfSupply"]))
    cells = [[_p(_t(k), "label"), _p(_t(v), "bold")] for k, v in boxes]
    t = Table([[c for c in cells]], colWidths=[CONTENT_W / len(cells)] * len(cells))
    t.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP"), ("LEFTPADDING", (0, 0), (-1, -1), 0)]))
    return [t, Spacer(1, 6 * mm)]


def _items(doc: dict) -> list:
    cur = doc["currency"]
    show_disc = any(d(i["discount"]) > 0 for i in doc["items"])
    taxed = doc["taxMode"] != "none"
    head = [_p("Description", "th"), _p("Quantity", "th_r"), _p("Unit Price", "th_r")]
    widths = [None, 18 * mm, 24 * mm]
    if show_disc:
        head.append(_p("Discount", "th_r"))
        widths.append(20 * mm)
    if taxed:
        head += [_p("Tax", "th_r"), _p("Tax Amt", "th_r")]
        widths += [14 * mm, 22 * mm]
    head.append(_p(f"Amount ({cur})", "th_r"))
    widths.append(27 * mm)
    widths[0] = CONTENT_W - sum(w for w in widths[1:])

    rows = [head]
    for i in doc["items"]:
        sub = []
        what = " · ".join(_t(x) for x in (i.get("category"), i.get("reference")) if x)
        if what:
            sub.append(what)
        when = []
        if i.get("periodStart") and i.get("periodEnd"):
            when.append(f"Period {long_date(i['periodStart'])} – {long_date(i['periodEnd'])}")
        if i.get("renewalDate"):
            when.append(f"Renewal date {long_date(i['renewalDate'])}")
        if when:
            sub.append(" · ".join(when))
        desc = [_p(_t(i["description"]), "td")]
        if sub:
            desc.append(_p("<br/>".join(sub), "td_sub"))
        row = [desc, _p(_qty(i["quantity"]), "td_r"), _p(money_in(i["unitPrice"], cur), "td_r")]
        if show_disc:
            row.append(_p(money_in(i["discount"], cur), "td_r"))
        if taxed:
            row += [_p(_rate(i["taxRate"]), "td_r"), _p(money_in(i["taxAmount"], cur), "td_r")]
        # the amount column is the line's value before tax, like an accounting invoice; tax is summed below
        row.append(_p(money_in(i["taxableAmount"], cur), "td_r"))
        rows.append(row)

    t = Table(rows, colWidths=widths, repeatRows=1)
    t.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LINEBELOW", (0, 0), (-1, 0), 1, INK),
        ("LINEBELOW", (0, 1), (-1, -1), 0.4, RULE),
        ("TOPPADDING", (0, 0), (-1, -1), 5), ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
        ("LEFTPADDING", (0, 0), (-1, -1), 3), ("RIGHTPADDING", (0, 0), (-1, -1), 3),
    ]))
    return [t, Spacer(1, 5 * mm)]


def _totals(doc: dict) -> list:
    cur = doc["currency"]
    t = doc["totals"]
    rows = [[_p("Subtotal"), _p(money_in(t["subtotal"], cur), "right")]]
    if d(t["discount"]) > 0:
        rows.append([_p("Discount"), _p("-" + money_in(t["discount"], cur), "right")])
    rows.append([_p("Taxable Amount"), _p(money_in(t["taxable"], cur), "right")])
    if doc["taxMode"] == "gst":
        if doc["supplyType"] == "inter":
            rows.append([_p("IGST"), _p(money_in(t["igst"], cur), "right")])
        else:
            rows.append([_p("CGST"), _p(money_in(t["cgst"], cur), "right")])
            rows.append([_p("SGST"), _p(money_in(t["sgst"], cur), "right")])
    elif doc["taxMode"] == "simple":
        rows.append([_p(_t(doc.get("taxLabel") or "Tax")), _p(money_in(t["tax"], cur), "right")])
    grand_row = len(rows)
    rows.append([_p("Total", "grand"), _p(f"{cur} {money_in(t['grand'], cur)}", "grand_r")])
    rows.append([_p("Amount Paid", "muted"), _p(money_in(doc["amountPaid"], cur), "right")])
    rows.append([_p("Balance Due", "bold"), _p(f"{cur} {money_in(doc['balanceDue'], cur)}", "right_bold")])
    box = Table(rows, colWidths=[42 * mm, 40 * mm])
    box.setStyle(TableStyle([
        ("LINEABOVE", (0, grand_row), (-1, grand_row), 1, INK),
        ("BACKGROUND", (0, grand_row), (-1, grand_row), SHADE),
        ("LINEABOVE", (0, -1), (-1, -1), 0.4, RULE),
        ("TOPPADDING", (0, 0), (-1, -1), 3), ("BOTTOMPADDING", (0, 0), (-1, -1), 3),
    ]))

    # left: the tax summary by rate and the amount in words
    left: list = []
    if doc["taxMode"] != "none" and t["breakdown"]:
        gst = doc["taxMode"] == "gst"
        inter = doc["supplyType"] == "inter"
        hdr = ["Rate", "Taxable"] + (["IGST"] if gst and inter else ["CGST", "SGST"] if gst else [doc.get("taxLabel") or "Tax"])
        trs = [[_p(h, "th") if i == 0 else _p(h, "th_r") for i, h in enumerate(hdr)]]
        from app.services.invoice_calc import split_gst
        for b in t["breakdown"]:
            if gst and not inter:
                c, s, _ = split_gst(d(b["tax"]), "intra")
                vals = [money_in(c, cur), money_in(s, cur)]
            else:
                vals = [money_in(b["tax"], cur)]
            trs.append([_p(_rate(b["rate"]), "td")] + [_p(money_in(b["taxable"], cur), "td_r")] + [_p(v, "td_r") for v in vals])
        tax_tbl = Table(trs, colWidths=[16 * mm, 26 * mm] + [24 * mm] * (len(hdr) - 2))
        tax_tbl.setStyle(TableStyle([("LINEBELOW", (0, 0), (-1, 0), 0.6, INK), ("LINEBELOW", (0, 1), (-1, -1), 0.3, RULE),
                                     ("TOPPADDING", (0, 0), (-1, -1), 2), ("BOTTOMPADDING", (0, 0), (-1, -1), 2),
                                     ("LEFTPADDING", (0, 0), (-1, -1), 2)]))
        left += [_p("Tax Summary", "label"), Spacer(1, 2), tax_tbl, Spacer(1, 4 * mm)]
    left += [_p("Amount in Words", "label"), _p(_t(doc["amountInWords"]))]

    outer = Table([[left, box]], colWidths=[CONTENT_W - 84 * mm, 84 * mm])
    outer.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP"), ("LEFTPADDING", (0, 0), (-1, -1), 0), ("RIGHTPADDING", (0, 0), (-1, -1), 0)]))
    return [KeepTogether([outer]), Spacer(1, 6 * mm)]


def _closing(doc: dict) -> list:
    out: list = []
    number = doc.get("number")
    if number:
        out.append(_p(f"Please use the following reference for your payment: <b>{_t(number)}</b>"))
        out.append(Spacer(1, 3 * mm))
    for title, key in (("Payment Terms", "paymentTerms"), ("Bank Details", "bankDetails"), ("Notes", "notes"), ("Terms &amp; Conditions", "termsConditions")):
        if doc.get(key):
            out.append(KeepTogether([_p(title, "h"), _p(_t(doc[key]), "body" if key != "termsConditions" else "small")]))
    company = doc["company"]
    sig = _image(company.get("signatureData"), 45 * mm, 18 * mm)
    if sig or company.get("signatoryName"):
        block = [_p(f"For {_t(company.get('name'))}", "right"), Spacer(1, 2 * mm)]
        if sig:
            sig.hAlign = "RIGHT"
            block.append(sig)
        else:
            block.append(Spacer(1, 12 * mm))
        block.append(_p(_t(company.get("signatoryName") or "Authorised Signatory"), "right_bold"))
        if company.get("signatoryTitle"):
            block.append(_p(_t(company["signatoryTitle"]), "right"))
        out += [Spacer(1, 8 * mm), KeepTogether(block)]
    return out


def render(doc: dict) -> bytes:
    """The invoice PDF as bytes."""
    buf = io.BytesIO()
    title = f"{TYPE_TITLES.get(doc['invoiceType'], 'Invoice')} {doc.get('number') or 'Draft'}"
    pdf = SimpleDocTemplate(buf, pagesize=A4, leftMargin=MARGIN_X, rightMargin=MARGIN_X, topMargin=14 * mm, bottomMargin=22 * mm,
                            title=title, author=str(doc["company"].get("name") or ""), subject=title, creator="Renewal Management")
    story = [*_header(doc), *_parties(doc), *_info_boxes(doc), *_items(doc), *_totals(doc), *_closing(doc)]
    deco = _decorate(doc)
    pdf.build(story, onFirstPage=deco, onLaterPages=deco, canvasmaker=_NumberedCanvas)
    return buf.getvalue()
