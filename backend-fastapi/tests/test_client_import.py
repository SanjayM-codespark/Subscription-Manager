"""Client import and export: reading files, matching columns, validation, duplicates, nothing saved until asked."""
import io
import json
import zipfile
from urllib.parse import quote

from app.services.report_export import to_xlsx
from app.services.spreadsheet_read import read_table
from tests.helpers import add_member, new_user
from tests.test_subscription_invoices import prepare

CSV = (b"Parent Name,Email,Mobile,City,Extra contact name,Extra contact email\n"
       b"Meena,meena@example.com,9876500001,Chennai,Raj,raj@example.com\n"
       b"\n"
       b"No Mail,,9876500002,,,\n"
       b"Bad Mail,not-an-email,9876500003,,,\n"
       b"Meena,other@example.com,9876500004,,,\n"
       b"Same Phone,sp@example.com,+91 98765 00001,,,\n")


def setup(app):
    owner, base, *_ = prepare(app)
    api = f"{base}/client-import"

    def send(data, name="clients.csv", **q):
        params = "&".join(f"{k}={quote(str(v))}" for k, v in {"fileName": name, **q}.items())
        return owner.raw("POST", f"{api}?{params}", data, "application/octet-stream")

    names = lambda: [c["name"] for c in owner.get(f"{base}/clients/options").data]  # noqa: E731
    return owner, base, api, send, names


def test_check_saves_nothing_then_import_adds_only_good_rows(app):
    owner, base, api, send, names = setup(app)
    before = names()
    r = send(CSV)
    assert r.status_code == 200, r.text
    d = r.json()["data"]
    assert d["mapping"] == {"companyName": 0, "primaryEmail": 1, "phone": 2, "city": 3, "extraName": 4, "extraEmail": 5}
    assert [x["status"] for x in d["rows"]] == ["ready", "error", "error", "duplicate", "duplicate"]
    assert [x["line"] for x in d["rows"]] == [2, 4, 5, 6, 7]
    assert "Primary email is missing" in d["rows"][1]["messages"]
    assert names() == before

    done = send(CSV, commit="true", mapping=json.dumps(d["mapping"])).json()["data"]
    assert done["counts"] == {"ready": 0, "imported": 1, "duplicate": 2, "error": 2}
    assert sorted(set(names()) - set(before)) == ["Meena"]
    meena = next(c for c in owner.get(f"{base}/clients?q=Meena").data)
    assert (meena["contactPerson"], meena["city"]) == ("Meena", "Chennai")
    assert [c["name"] for c in owner.get(f"{base}/clients/{meena['id']}/contacts").data] == ["Raj"]

    # a second run adds nothing; asking to include duplicates still never repeats a name
    again = send(CSV, commit="true").json()["data"]
    assert again["counts"]["imported"] == 0
    forced = send(CSV, commit="true", includeDuplicates="true").json()["data"]
    assert forced["counts"]["imported"] == 1 and "Same Phone" in names()


def test_files_and_mapping_are_checked(app):
    owner, base, api, send, names = setup(app)
    assert send(b"a,b\n", "empty.csv").status_code == 400
    assert send(b"x", "list.pdf").status_code == 400
    assert send(b"not a zip", "list.xlsx").status_code == 400
    assert send(b"Name,Email\nA,a@b.com\n", mapping='{"companyName": 9}').status_code == 400
    assert send(b"Name,Email\nA,a@b.com\n", commit="true").status_code == 400, "phone is not matched"
    assert send(b"Name\n" + b"x\n" * 2001).status_code == 400
    member = new_user(app)
    add_member(owner, base.split("/")[-1], member, "member")
    assert member.get(f"{api}/export").status == 403


def test_excel_template_export_and_import_back(app):
    owner, base, api, send, names = setup(app)
    template = owner.http.get(f"/api/v1{api}/template")
    sheet = zipfile.ZipFile(io.BytesIO(template.content)).read("xl/worksheets/sheet1.xml").decode()
    assert 'r="A1"' in sheet and "Company name" in sheet and 'r="A2"' not in sheet

    exported = owner.http.get(f"/api/v1{api}/export")
    assert exported.status_code == 200
    headers, rows = read_table("clients.xlsx", exported.content, 100)
    assert headers[0] == "Company name" and len(rows) == len(names())
    back = send(exported.content, "clients.xlsx").json()["data"]
    assert back["counts"]["duplicate"] == len(rows), "everything exported already exists"


def test_excel_numbers_become_phone_text(app):
    book = to_xlsx({"title": "t", "plain": True, "currency": "", "note": "", "totals": None,
                    "columns": [{"key": "a", "label": "Phone", "type": "number"}, {"key": "b", "label": "Since", "type": "date"}],
                    "rows": [["9876543210", "2026-12-07"]]}, "")
    assert read_table("p.xlsx", book, 10)[1][0][1] == ["9876543210", "2026-12-07"]
