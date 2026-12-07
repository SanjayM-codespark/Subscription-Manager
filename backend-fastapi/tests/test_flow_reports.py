"""Subscription reports: every report runs, figures agree with billing and payments, Excel and PDF are valid, access."""
import io
import zipfile
from xml.dom.minidom import parseString

from app.services.report_export import to_xlsx
from app.utils.dates import add_days, add_months
from tests.helpers import new_user, today
from tests.test_subscription_invoices import make, prepare


def setup(app, **over):
    owner, base, sub_url, schedule = prepare(app, startDate=add_months(today(0), -3), **over)
    sub = owner.get(sub_url).data
    api = f"{base}/subscription-reports"

    def run(key, **q):
        r = owner.get(f"{api}/{key}?" + "&".join(f"{k}={v}" for k, v in q.items()))
        assert r.status == 200, (key, r.body)
        return r.data

    return owner, base, sub, schedule, api, run


def as_dicts(report):
    return [dict(zip([c["key"] for c in report["columns"]], row)) for row in report["rows"]]


def test_every_report_runs_and_exports(app):
    owner, base, sub, schedule, api, run = setup(app)
    keys = [r["key"] for r in owner.get(api).data]
    assert len(keys) == 13
    for key in keys:
        extra = {"clientId": sub["clientId"]} if key == "statement" else {}
        report = run(key, **extra)
        assert all(len(row) == len(report["columns"]) for row in report["rows"]), key
        query = "".join(f"&{k}={v}" for k, v in extra.items())
        x = owner.http.get(f"/api/v1{api}/{key}?format=xlsx{query}")
        assert x.status_code == 200, (key, x.text)
        book = zipfile.ZipFile(io.BytesIO(x.content))
        for name in book.namelist():
            parseString(book.read(name))   # every part is well-formed XML
        p = owner.http.get(f"/api/v1{api}/{key}?format=pdf{query}")
        assert p.status_code == 200 and p.content.startswith(b"%PDF"), key
    assert owner.get(f"{api}/nothing").status == 404
    assert owner.get(f"{api}/statement").status == 400
    assert owner.get(f"{api}/collections?from=2026-02-01&to=2026-01-01").status == 400


def test_money_reports_agree_with_invoices_and_payments(app):
    owner, base, sub, schedule, api, run = setup(app)
    first = make(owner, base, schedule()[0], issue=True).data
    paid = owner.post(f"{base}/invoices/{first['id']}/payments", {"paymentDate": today(0), "amount": "500", "method": "cash"})
    assert paid.status in (200, 201), paid.body

    [row] = as_dicts(run("collections"))
    assert (row["amount"], row["method"]) == ("500.00", "Cash")
    [rev] = as_dicts(run("revenue"))
    assert (rev["billed"], rev["collected"]) == ("1026.00", "500.00")
    statement = as_dicts(run("statement", clientId=sub["clientId"]))
    assert statement[0]["type"] == "Opening balance" and statement[-1]["balance"] == "526.00"

    due = as_dicts(run("receivable-month", **{"from": add_months(today(0), -3), "to": add_months(today(0), -3)}))
    assert (due[0]["due"], due[0]["collected"], due[0]["outstanding"]) == ("1026.00", "500.00", "526.00")
    forecast = run("receivable-forecast")
    assert len(forecast["rows"]) == 12 and forecast["totals"][0] == "Total"
    [mrr] = as_dicts(run("mrr"))
    assert (mrr["count"], mrr["mrr"], mrr["arr"]) == (1, "950.00", "11400.00")
    [value] = as_dicts(run("contract-value"))
    assert (value["periods"], value["value"], value["billed"]) == (12, "12312.00", "1026.00")


def test_renewal_reports(app):
    owner, base, sub_url, schedule = prepare(app, startDate=add_days(add_months(today(20), -12), 1))
    api = f"{base}/subscription-reports"
    run = lambda key, q="": owner.get(f"{api}/{key}?{q}").data  # noqa: E731
    [due] = as_dicts(run("renewals-due"))
    assert (due["days"], due["state"]) == (20, "Not renewed")
    assert run("renewals-due", "days=7")["rows"] == []
    owner.post(f"{sub_url}/renew", {"createInvoice": False, "sendConfirmation": False})
    assert as_dicts(run("renewals-due"))[0]["state"] == "Renewed"
    [rate] = as_dicts(run("renewal-rate", f"to={today(30)}"))
    assert (rate["renewed"], rate["expired"], rate["rate"]) == (1, 0, 100)
    assert run("lapsed")["rows"] == []


def test_excel_text_is_never_a_formula_and_others_are_refused(app):
    report = {"title": "T/est", "note": "n", "currency": "INR", "columns": [{"key": "a", "label": "A", "type": "text"}],
              "rows": [["=HYPERLINK(1)\x00<&>"]], "totals": None}
    sheet = zipfile.ZipFile(io.BytesIO(to_xlsx(report, "Co"))).read("xl/worksheets/sheet1.xml").decode()
    assert "<f>" not in sheet and "=HYPERLINK(1)&lt;&amp;&gt;" in sheet
    parseString(sheet)
    owner, base, *_ = prepare(app)
    assert new_user(app).get(f"{base}/subscription-reports").status in (403, 404)
