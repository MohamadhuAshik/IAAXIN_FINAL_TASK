"""
GSTR-1 summary (SummarizeGSTR1) and the Books / Reconcile Excel workbooks (BooksExcel, ReconcileExcel)
from upstream, on the stored-shape data of the GSTR-1 vectors. Also dumps the column / merged-header
specs those classes use. Output: test/gstr1-summary-excel-vectors.json
"""
import ast, copy, datetime, importlib, io, json, os, pathlib, sys
HERE = pathlib.Path(__file__).resolve().parent; ROOT = HERE.parents[1]
IC = pathlib.Path(os.environ.get("IC_REPO", "../india-compliance")).resolve()
src = open(HERE / "make_gstr1_excel_vectors.py").read().split("def kind(h):")[0]
g = {"__file__": str(HERE / "make_gstr1_excel_vectors.py"), "__name__": "setup"}
exec(compile(src, "setup", "exec"), g)
gx, gns, CAPTURE, frappe, F = g["gx"], g["gns"], g["CAPTURE"], g["frappe"], g["F"]
import openpyxl
g['_dict'].copy = lambda self: g['_dict'](self)
frappe.unscrub = lambda t: t.replace("_", " ").replace("-", " ").title()
GEN = IC / "india_compliance/gst_india/doctype/gst_return_log/generate_gstr_1.py"
gtree = ast.parse(open(GEN).read())
summ_cls = next(n for n in gtree.body if isinstance(n, ast.ClassDef) and n.name == "SummarizeGSTR1")
g1 = sys.modules["india_compliance.gst_india.utils.gstr_1"]
sns = {"ClassVar": __import__("typing").ClassVar, "doc": F.DocField, "frappe": frappe, "flt": frappe.utils.flt, **{k: getattr(g1, k) for k in dir(g1) if k.isupper() or k[0].isupper()}}
sns["summarize_retsum_data"] = None
exec(compile(ast.Module(body=[summ_cls], type_ignores=[]), str(GEN), "exec"), sns)
S = sns["SummarizeGSTR1"]()

def cells_of(content):
    wb = openpyxl.load_workbook(io.BytesIO(content))
    out = {}
    for ws in wb.worksheets:
        m = {}
        for row in ws.iter_rows():
            for c in row:
                if c.value not in (None, ""):
                    v = c.value
                    m[f"{c.row},{c.column}"] = v.isoformat() if hasattr(v, "isoformat") else v
        out[ws.title] = {"cells": m, "merged": sorted(str(r) for r in ws.merged_cells.ranges)}
    return {"sheets": wb.sheetnames, "data": out}

def spec(h):
    return {k: h[k] for k in ("label", "fieldname", "compare_with") if k in h}

B = object.__new__(gx.BooksExcel)
R = object.__new__(gx.ReconcileExcel)
specs = {"books": {c: [spec(h) for h in getattr(B, f"get_{c}_headers")()] for c in ("document", "nil_exempt", "hsn", "at", "txp", "doc_issue")},
         "reconcile": {"summary": [spec(h) for h in R.get_reconcile_summary_headers()]},
         "reconcile_merged": {}}
for cat in ("B2B", "EXP", "B2CL", "B2CS", "NIL_EXEMPT", "CDNR", "CDNUR", "AT", "TXP", "HSN", "DOC_ISSUE"):
    key = F.JsonKey[cat].value
    specs["reconcile"][key] = [spec(h) for h in getattr(R, f"get_{key}_headers")()]
    specs["reconcile_merged"][key] = dict(getattr(R, f"get_merge_headers_for_{key}", R.get_merge_headers)())

XV = json.load(open(ROOT / "test" / "gstr1-excel-vectors.json"))["vectors"]
BV = json.load(open(ROOT / "test" / "gstr1-books-vectors.json"))
out = []
for i, v in enumerate(XV[:30]):
    filing_from = datetime.date.fromisoformat(v["from_date"])
    stored = copy.deepcopy(v["stored"])
    summary = S.get_summarized_data(copy.deepcopy(stored), filing_from)
    b = object.__new__(gx.BooksExcel); b.company_gstin = "24AAQCA8719H1ZC"; b.period = "042026"
    b.data = b.process_data(copy.deepcopy(stored)); b.export_data()
    books_x = cells_of(CAPTURE["x"])
    rec = copy.deepcopy(BV[i]["reconcile"][0]["result"])
    gns["GenerateGSTR1"].normalize_data(rec)
    rec_summary = S.get_summarized_data(copy.deepcopy(rec), filing_from)
    r = object.__new__(gx.ReconcileExcel); r.company_gstin = "24AAQCA8719H1ZC"; r.period = "042026"
    r.summary = copy.deepcopy(rec_summary); r.data = g["get_category_wise_data"](copy.deepcopy(rec)) if "get_category_wise_data" in g else gx.get_category_wise_data(copy.deepcopy(rec))
    r.export_data()
    out.append({"from_date": v["from_date"], "stored": stored, "summary": summary, "books_excel": books_x,
                "reconcile": rec, "reconcile_summary": rec_summary, "reconcile_excel": cells_of(CAPTURE["x"])})
json.dump({"specs": specs, "vectors": out}, open(ROOT / "test" / "gstr1-summary-excel-vectors.json", "w"), default=str)
print(len(out), [len(x) for x in specs["reconcile"].values()])
