"""
Document-issued (table 13) and advances (11A/11B) vectors from upstream:
GSTR1DocumentIssuedSummary.handle_amended_docs / seperate_data_by_nature_of_document /
seperate_data_by_naming_series and BooksDataMapper.process_data_for_document_issued_summary /
process_data_for_advances_received_or_adjusted. Output: test/gstr1-docissue-vectors.json
"""
import runpy, sys, os, pathlib, json, random, ast, importlib
HERE = pathlib.Path(__file__).resolve().parent; ROOT = HERE.parents[1]
IC = pathlib.Path(os.environ.get("IC_REPO", "../india-compliance")).resolve()
# reuse the module setup of the books script (stubs, real flt), without its vector generation
src = open(HERE / "make_gstr1_books_vectors.py").read().split("random.seed(9)")[0]
g = {"__file__": str(HERE / "make_gstr1_books_vectors.py"), "__name__": "setup"}
exec(compile(src, "setup", "exec"), g)
_dict, data_mod, books, F, frappe = g["_dict"], g["data_mod"], g["books"], g["F"], g["frappe"]
# real validate_invoice_number (throw=False) from upstream utils
U = IC / "india_compliance/gst_india/utils/__init__.py"
t = ast.parse(open(U).read())
fn = next(n for n in t.body if isinstance(n, ast.FunctionDef) and n.name == "validate_invoice_number"); fn.decorator_list = []
ns = {"GST_INVOICE_NUMBER_FORMAT": g["C"].GST_INVOICE_NUMBER_FORMAT, "frappe": frappe, "_": lambda s: s}
exec(compile(ast.Module(body=[fn], type_ignores=[]), str(U), "exec"), ns)
data_mod.validate_invoice_number = ns["validate_invoice_number"]

S = object.__new__(data_mod.GSTR1DocumentIssuedSummary)
M = books.GSTR1BooksData(_dict())
random.seed(21)
SERIES = ["SINV-.YY.-", "INV/26-27/", "CN-", "ACC-SINV-2026-", "S", "VERYLONGPREFIX-2026-"]
V = {"docissue": [], "advances": []}
for _ in range(200):
    rows = []
    for sname in random.sample(SERIES, random.randint(1, 3)):
        start = random.randint(1, 50); width = random.choice([3, 4, 5])
        for n in range(start, start + random.randint(1, 12)):
            if random.random() < 0.15: continue  # gap -> new range
            name = f"{sname.replace('.YY.', '26')}{n:0{width}d}" + random.choice(["", "", "-2026"])
            r = _dict(name=name, naming_series=sname, docstatus=random.choice([0, 1, 1, 1, 2]), amended_from=None,
                      same_gstin_billing=int(random.random() < .05), is_return=int(random.random() < .15),
                      is_debit_note=0, is_opening=random.choice(["No", "No", "No", "Yes"]))
            if r.is_return == 0 and random.random() < .1: r.is_debit_note = 1
            rows.append(r)
            if random.random() < .08:
                rows.append(_dict({**r, "name": name + "-1", "amended_from": name}))
    rows.sort(key=lambda r: r.name)
    doctype = random.choice(["Sales Invoice", "Sales Invoice", "Purchase Invoice"])
    data = S.handle_amended_docs([_dict(r) for r in rows])
    summary = []
    for nature, sep in S.seperate_data_by_nature_of_document(data, doctype).items():
        summary.extend(S.seperate_data_by_naming_series(sep, nature))
    mapped = {}
    for row in summary: M.process_data_for_document_issued_summary(row, mapped)
    V["docissue"].append({"doctype": doctype, "rows": rows, "summary": summary, "mapped": mapped})
for _ in range(200):
    rows = []
    for i in range(random.randint(1, 6)):
        tv = round(random.uniform(1, 99999), 2); rate = random.choice([5, 12, 18, 28])
        rows.append({"name": f"ACC-PAY-{i}", "posting_date": "2026-04-0%d" % random.randint(1, 9), "party": f"Cust {i}",
                     "place_of_supply": random.choice(["24-Gujarat", "29-Karnataka", "33-Tamil Nadu"]), "taxable_value": tv,
                     "tax_amount": round(tv * rate / 100, 2), "cess_amount": random.choice([0, 1.5]), "company_gstin": "24AAQCA8719H1ZC",
                     **({"reference_name": "SINV-1"} if random.random() < .3 else {})})
    mult = random.choice([1, -1]); out = {}
    for r in rows: M.process_data_for_advances_received_or_adjusted(r, out, mult)
    V["advances"].append({"rows": rows, "multiplier": mult, "out": out})
json.dump(V, open(ROOT / "test" / "gstr1-docissue-vectors.json", "w"), default=str)
print({k: len(v) for k, v in V.items()})
