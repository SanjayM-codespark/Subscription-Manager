"""A4 renewal quotation, in the same style as the invoice PDF. Input is the stored dict; nothing here touches the database."""
from __future__ import annotations

import io

from reportlab.lib.pagesizes import A4
from reportlab.lib.units import mm
from reportlab.platypus import SimpleDocTemplate, Spacer, Table, TableStyle

from app.services import invoice_pdf as base


def render(doc: dict) -> bytes:
    cur, customer = doc["currency"], doc["customer"]
    money = lambda v: f"{cur} {base.money_in(v, cur)}"  # noqa: E731
    rows = [("Service", doc["service"]), ("Subscription", doc["subscriptionNumber"]),
            ("New term", f"{base.long_date(doc['startDate'])} to {base.long_date(doc['expiryDate'])}"),
            ("Billing", doc["billing"]), ("Quantity and unit price", f"{doc['quantity']} x {money(doc['unitPrice'])}")]
    if float(doc["discount"]):
        rows.append(("Discount per bill", money(doc["discount"])))
    if float(doc["tax"]):
        rows.append((f"{doc['taxLabel']} per bill ({doc['taxRate']}%)", money(doc["tax"])))
    rows += [("Amount per bill", money(doc["totalPerBill"])), ("Number of bills in the term", str(doc["bills"])),
             ("Total for the term", money(doc["termTotal"]))]
    table = Table([[base._p(base._t(k), "label"), base._p(base._t(v), "bold" if k == "Total for the term" else "body")] for k, v in rows],
                  colWidths=[base.CONTENT_W * 0.38, base.CONTENT_W * 0.62])
    table.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP"), ("LINEBELOW", (0, 0), (-1, -1), 0.5, base.RULE),
                               ("TOPPADDING", (0, 0), (-1, -1), 5), ("BOTTOMPADDING", (0, 0), (-1, -1), 5)]))
    story = [*base._header(doc), base._p(f"Renewal Quotation {base._t(doc['number'])}", "title"), Spacer(1, 4 * mm),
             base._p("To", "label"), base._p(base._t(customer.get("companyName")), "bold")]
    address = ", ".join(x for x in (customer.get("address"), customer.get("city"), customer.get("state"), customer.get("country")) if x)
    if address:
        story.append(base._p(base._t(address)))
    story += [Spacer(1, 3 * mm), base._p(f"Date: {base.long_date(doc['date'])} &nbsp;·&nbsp; Valid until: {base.long_date(doc['validUntil'])}", "muted"),
              Spacer(1, 5 * mm), table]
    if doc.get("note"):
        story += [base._p("Note", "h"), base._p(base._t(doc["note"]))]
    story += [Spacer(1, 6 * mm), base._p("This is a quotation, not an invoice. No payment is due until the renewal is confirmed.", "small")]
    out = io.BytesIO()
    title = f"Renewal Quotation {doc['number']}"
    pdf = SimpleDocTemplate(out, pagesize=A4, leftMargin=base.MARGIN_X, rightMargin=base.MARGIN_X, topMargin=14 * mm, bottomMargin=22 * mm,
                            title=title, author=str(doc["company"].get("name") or ""), subject=title)
    deco = base._decorate(doc)
    pdf.build(story, onFirstPage=deco, onLaterPages=deco, canvasmaker=base._NumberedCanvas)
    return out.getvalue()
