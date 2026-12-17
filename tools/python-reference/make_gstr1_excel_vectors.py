"""
GSTR-1 Excel (Returns Offline Tool format) vectors: upstream GovExcel (doctype/gstr_1/gstr_1_export.py)
run on the books data of the GSTR-1 books vectors, prepared as the GST Return Log stores it
(aggregate_data + normalize). Records sheet names and every non-empty cell from row 5 down.
Also dumps GovExcel's column specs (label, fieldname, transform kind) for each category.
Output: test/gstr1-excel-vectors.json
"""
import ast, copy, datetime, importlib, io, json, os, pathlib, sys, types
HERE = pathlib.Path(__file__).resolve().parent; ROOT = HERE.parents[1]
IC = pathlib.Path(os.environ.get("IC_REPO", "../india-compliance")).resolve()
src = open(HERE / "make_gstr1_books_vectors.py").read()
setup = src.split("random.seed(9)")[0]
g = {"__file__": str(HERE / "make_gstr1_books_vectors.py"), "__name__": "setup"}
exec(compile(setup, "setup", "exec"), g)
frappe, _dict, mod = g["frappe"], g["_dict"], g["mod"]
# real gstr_1/__init__ contents
g1 = sys.modules["india_compliance.gst_india.utils.gstr_1"]
exec(compile(open(IC / "india_compliance/gst_india/utils/gstr_1/__init__.py").read(), "gstr_1", "exec"), g1.__dict__)
utils = sys.modules["india_compliance.gst_india.utils"]
utils.get_data_file_path = lambda name: str(IC / "india_compliance/gst_india/data" / name)
utils.get_period = lambda *a: None
utils.validate_gstin_permission = lambda **k: (lambda f: f)
CAPTURE = {}
mod("frappe.desk", None); mod("frappe.desk.utils", provide_binary_file=lambda name, ext, content: CAPTURE.__setitem__("x", content))
frappe.whitelist = lambda *a, **k: (lambda f: f)
exp = importlib.import_module("india_compliance.gst_india.utils.exporter")
gx = importlib.import_module("india_compliance.gst_india.doctype.gstr_1.gstr_1_export") if False else None
# load gstr_1_export.py source directly (its package __init__ is a doctype)
mod("india_compliance.gst_india.doctype.gstr_1", IC / "india_compliance/gst_india/doctype/gstr_1")
gx = importlib.import_module("india_compliance.gst_india.doctype.gstr_1.gstr_1_export")
import openpyxl

# GSTR-1 log storage shape: aggregate_data + normalize (generate_gstr_1.py)
GEN = IC / "india_compliance/gst_india/doctype/gst_return_log/generate_gstr_1.py"
gtree = ast.parse(open(GEN).read())
agg_cls = next(n for n in gtree.body if isinstance(n, ast.ClassDef) and n.name == "AggregateInvoices")
gen_cls = next(n for n in gtree.body if isinstance(n, ast.ClassDef) and n.name == "GenerateGSTR1")
norm_fn = next(n for n in gen_cls.body if isinstance(n, ast.FunctionDef) and n.name == "normalize_data")
F = importlib.import_module("india_compliance.gst_returns.fields.gstr1")
import itertools
gns = {"ClassVar": __import__("typing").ClassVar, "doc": F.DocField, "SubCategory": F.SubCategory, "itertools": itertools}
exec(compile(ast.Module(body=[agg_cls], type_ignores=[]), str(GEN), "exec"), gns)
exec(compile(ast.fix_missing_locations(ast.Module(body=[ast.ClassDef(name="GenerateGSTR1", bases=[], keywords=[], body=[norm_fn], decorator_list=[], type_params=[])], type_ignores=[])), str(GEN), "exec"), gns)

def kind(h):
    t = h.get("transform")
    if not t: return None
    try:
        if t(datetime.datetime(2026, 1, 2), {}) == "02-Jan-26": return "date"
    except Exception: pass
    if getattr(t, "__name__", "") == "ignore_if_export": return "ignore_if_export"
    try:
        if t("Credit Note", {}) == "C": return "first"
    except Exception: pass
    if t(0, {}) is None and t(5, {}) == 5: return "truthy"
    return "unknown"

E = gx.GovExcel()
cats = ["b2b", "b2cl", "b2cs", "supeco", "cdnr", "cdnur", "exp", "at", "txpd", "nil", "hsn", "hsn_b2b", "hsn_b2c", "doc_issue"]
specs = {c: [{"label": h["label"], "fieldname": h["fieldname"], "transform": kind(h)} for h in getattr(E, f"get_{c}_headers")()] for c in cats}

V = json.load(open(ROOT / "test" / "gstr1-books-vectors.json"))
out = []
for v in V[:60]:
    data = copy.deepcopy(v["out"])
    data["aggregate_data"] = gns["AggregateInvoices"].get_aggregate_data(data)
    gns["GenerateGSTR1"].normalize_data(data)
    stored = json.loads(json.dumps(data, default=str))
    bifurcated = v["from_date"] >= "2025-05-01"
    tmpl = utils.get_data_file_path("gstr1_excel_template_v2.1.xlsx" if bifurcated else "gstr1_excel_template_v2.0.xlsx")
    x = gx.GovExcel(); x.gstin = "24AAQCA8719H1ZC"; x.period = "042026"
    processed = x.process_data(copy.deepcopy(stored))
    x.build_excel(processed, tmpl, filename="t")
    wb = openpyxl.load_workbook(io.BytesIO(CAPTURE["x"]))
    cells = {}
    for ws in wb.worksheets:
        m = {}
        for row in ws.iter_rows(min_row=5):
            for c in row:
                if c.value not in (None, ""):
                    m[f"{c.row},{c.column}"] = c.value.isoformat() if hasattr(c.value, "isoformat") else c.value
        cells[ws.title] = m
    out.append({"from_date": v["from_date"], "stored": stored, "sheets": wb.sheetnames, "cells": cells})
json.dump({"specs": specs, "vectors": out}, open(ROOT / "test" / "gstr1-excel-vectors.json", "w"))
print(len(out), {c: len(s) for c, s in specs.items()}, {c: [h["transform"] for h in s if h["transform"]] for c, s in specs.items()})
