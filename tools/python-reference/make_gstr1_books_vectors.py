"""
GSTR-1 books vectors: runs upstream GSTR1Invoices (gstr_1_data.py) and BooksDataMapper
(gstr_1_books_map.py) on generated invoice item rows -- the same sequence as
GSTR1BooksData.prepare_mapped_data minus the SQL query, advances, document-issued and quarterly
steps (those take other inputs). Output: test/gstr1-books-vectors.json
"""
import ast, importlib, importlib.util, json, math, os, pathlib, random, sys, types
HERE = pathlib.Path(__file__).resolve().parent; ROOT = HERE.parents[1]
IC = pathlib.Path(os.environ.get("IC_REPO", "../india-compliance")).resolve()
FR = pathlib.Path(os.environ.get("FRAPPE_REPO", "../frappe")).resolve()
sys.path.insert(0, str(HERE)); import stubs  # noqa
from stubs import frappe
class _dict(dict):
    __getattr__ = dict.get
    __setattr__ = dict.__setitem__
    def as_dict(self): return dict(self)
frappe._dict = _dict
tree = ast.parse(open(FR / "frappe/utils/data.py").read())
fn = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "_bankers_rounding_legacy")
ns = {"math": math}; exec(compile(ast.Module(body=[fn], type_ignores=[]), "d", "exec"), ns)
def flt(s, precision=None):
    if s is None: return 0.0
    num = float(s)
    return ns["_bankers_rounding_legacy"](num, precision) if precision is not None else num
frappe.utils.flt = flt
import datetime
frappe.utils.getdate = lambda s: s if isinstance(s, datetime.date) else datetime.date.fromisoformat(str(s))
def mod(name, path=None, **a):
    m = types.ModuleType(name)
    if path: m.__path__ = [str(path)]
    m.__dict__.update(a); sys.modules[name] = m; return m
mod("frappe.query_builder", Case=object, Criterion=object)
mod("frappe.query_builder.functions", Date=object, IfNull=object, Sum=object)
mod("pypika", Order=object)
spec = importlib.util.spec_from_file_location("c", IC / "india_compliance/gst_india/constants/__init__.py")
C = importlib.util.module_from_spec(spec); spec.loader.exec_module(C)
def get_gst_uom(uom, settings=None):
    uom = uom.upper()
    if uom in C.UOM_MAP: return uom
    return next((k for k, v in C.UOM_MAP.items() if v == uom), "OTH")
mod("india_compliance", IC / "india_compliance")
mod("india_compliance.gst_india", IC / "india_compliance/gst_india")
mod("india_compliance.gst_india.utils", IC / "india_compliance/gst_india/utils",
    get_escaped_name=lambda x: x, validate_invoice_number=lambda *a, **k: True, MONTHS=[], get_gst_accounts_by_type=lambda *a: {},
    get_party_for_gstin=lambda g, t=None: f"Operator {g[:2]}", get_full_gst_uom=lambda uom, settings=None: f"{get_gst_uom(uom)}-{C.UOM_MAP.get(get_gst_uom(uom))}")
from datetime import date as _d
g1 = mod("india_compliance.gst_india.utils.gstr_1", IC / "india_compliance/gst_india/utils/gstr_1")
F = importlib.import_module("india_compliance.gst_returns.fields.gstr1")
for k in ["CATEGORY_SUB_CATEGORY_MAPPING", "SUB_CATEGORY_GOV_CATEGORY_MAPPING", "B2BInvoiceType", "Category", "SubCategory", "DocField", "ItemField"]: setattr(g1, k, getattr(F, k))
g1.HSN_BIFURCATION_FROM = _d(2025, 5, 1)
g1.truncate_hsn_description = lambda d: d.strip()[:30].rstrip()
B2C = [("2024-07-31", 250000), ("2099-03-31", 100000)]
g1.get_b2c_limit = lambda date: next((l for d, l in B2C if str(date) <= d), B2C[-1][1])
DESCR = {"61149090": "Cotton garments", "998314": "IT consulting"}
frappe.qb = types.SimpleNamespace(DocType=lambda *a, **k: None)
frappe.get_cached_doc = lambda *a: _dict(gst_uom_map=[])
frappe.get_all = lambda dt, fields=None, filters=None, as_list=False: [(k, v) for k, v in DESCR.items() if k in filters["name"][1]]
data_mod = importlib.import_module("india_compliance.gst_india.utils.gstr_1.gstr_1_data")
books = importlib.import_module("india_compliance.gst_india.utils.gstr_1.gstr_1_books_map")

random.seed(9)
GSTINS = ["24AANFA2641L1ZF", "29AAFCA7488L1Z0", "33AAACI1195H1ZT"]
POS = ["24-Gujarat", "29-Karnataka", "33-Tamil Nadu", "96-Other Countries"]
RATES = [0, 5, 12, 18, 28]
def amt(): return random.choice([round(random.uniform(1, 300000), random.choice([2, 3])), 0, 99.995, 0.125])
def gen_rows():
    company = "24AAQCA8719H1ZC"; rows = []
    for n in range(random.randint(1, 12)):
        cat = random.choice(["Registered Regular", "Registered Regular", "Unregistered", "Overseas", "SEZ", "Deemed Export", "Registered Composition"])
        gstin = None if cat in ("Unregistered", "Overseas") else random.choice(GSTINS)
        pos = "96-Other Countries" if cat == "Overseas" and random.random() < .8 else random.choice(POS[:3])
        kind = random.choice(["inv", "inv", "inv", "cn", "dn"])
        ecom = random.choice(["", "", "", "29AABCE1234F1ZT"]); rc = random.random() < .15
        inv_total = random.choice([amt(), 120000, 300000, 50000]); sign = -1 if kind == "cn" else 1
        date = random.choice(["2026-04-15", "2024-05-10", "2025-03-01"])
        for k in range(random.randint(1, 4)):
            r = random.choice(RATES); tv = sign * amt(); treat = random.choice(["Taxable", "Taxable", "Nil-Rated", "Exempted", "Non-GST", "Zero-Rated"])
            inter = pos[:2] != company[:2] or cat == "SEZ"
            tax = 0 if treat in ("Nil-Rated", "Exempted", "Non-GST") else tv * r / 100
            rows.append(_dict(item_code=f"ITEM-{k}", qty=sign * random.choice([1, 2.5, 10]), gst_hsn_code=random.choice(["61149090", "998314", "1102"]),
                uom=random.choice(["Nos", "BOX", "Kgs", "xyz"]), billing_address_gstin=gstin, company_gstin=company, customer_name=f"Cust {n}",
                invoice_no=f"SINV-{n:03d}", posting_date=_d.fromisoformat(date), place_of_supply=pos, is_reverse_charge=int(rc), ecommerce_gstin=ecom,
                is_return=int(kind == "cn"), is_debit_note=int(kind == "dn"), return_against=f"SINV-9{n}" if kind == "cn" and random.random() < .7 else None,
                is_export_with_gst=random.choice([0, 1]), shipping_port_code="INABG1" if cat == "Overseas" else None, shipping_bill_number=None, shipping_bill_date=None,
                gst_category=cat, gst_treatment=treat, gst_rate=0 if not tax else r,
                taxable_value=tv, cgst_amount=0 if inter else tax / 2, sgst_amount=0 if inter else tax / 2, igst_amount=tax if inter else 0,
                cess_amount=0, cess_non_advol_amount=0, total_cess_amount=random.choice([0, 0, abs(tv) * 0.01 * sign]),
                invoice_total=sign * inv_total, returned_invoice_total=random.choice([0, 300000])))
    return rows

def run(rows, from_date):
    rows = [_dict(r) for r in rows]
    inv = data_mod.GSTR1Invoices(_dict(from_date=from_date))
    lost = inv.settle_amounts(rows)
    inv.process_invoices(rows, bifurcate_hsn=_d.fromisoformat(from_date) >= g1.HSN_BIFURCATION_FROM)
    m = books.GSTR1BooksData(_dict(from_date=from_date))
    hsn, invno, nil, b2cs, supecom = m.get_structured_data(rows)
    out = {}
    m.process_data_for_invoice_no_key(invno, out); m.process_data_for_nil_exempt(nil, out)
    m.process_data_for_b2cs(b2cs, out); m.process_data_for_supecom(supecom, out)
    other = {F.Category.AT.value: {}, F.Category.TXP.value: {}, F.Category.DOC_ISSUE.value: {}}
    m.process_data_for_hsn_summary(hsn, other)
    for k, v in other.items():
        if v: out[k] = v
    frappe.db = _dict(get_default=lambda k: 2)
    m.update_rounding_difference(out, lost)
    return out

V = []
for _ in range(150):
    rows = gen_rows(); fd = random.choice(["2026-04-01", "2025-03-01", "2024-05-01"])
    inp = json.loads(json.dumps(rows, default=str))
    V.append({"rows": inp, "from_date": fd, "out": json.loads(json.dumps(run(rows, fd), default=str))})
json.dump(V, open(ROOT / "test" / "gstr1-books-vectors.json", "w"))
print(len(V), "books vectors; sample keys:", list(V[0]["out"].keys()))

# ---- upload JSON: upstream AggregateInvoices + GenerateGSTR1.normalize_data (extracted with ast)
#      + gstr_1_json_map.convert_to_gov_data_format + strip_empty, as gstr_1_export does ----
import itertools, copy
GEN = IC / "india_compliance/gst_india/doctype/gst_return_log/generate_gstr_1.py"
gtree = ast.parse(open(GEN).read())
agg_cls = next(n for n in gtree.body if isinstance(n, ast.ClassDef) and n.name == "AggregateInvoices")
gen_cls = next(n for n in gtree.body if isinstance(n, ast.ClassDef) and n.name == "GenerateGSTR1")
norm_fn = next(n for n in gen_cls.body if isinstance(n, ast.FunctionDef) and n.name == "normalize_data")
gns = {"ClassVar": __import__("typing").ClassVar, "doc": F.DocField, "SubCategory": F.SubCategory, "itertools": itertools}
exec(compile(ast.Module(body=[agg_cls], type_ignores=[]), str(GEN), "exec"), gns)
gen_ns_cls = ast.ClassDef(name="GenerateGSTR1", bases=[], keywords=[], body=[norm_fn], decorator_list=[], type_params=[])
exec(compile(ast.fix_missing_locations(ast.Module(body=[gen_ns_cls], type_ignores=[])), str(GEN), "exec"), gns)
jm = importlib.import_module("india_compliance.gst_india.utils.gstr_1.gstr_1_json_map")
sec = importlib.import_module("india_compliance.gst_india.utils.gstr_1.sections")

for v in V:
    data = copy.deepcopy(v["out"])
    data["aggregate_data"] = gns["AggregateInvoices"].get_aggregate_data(data)
    data.update(data.pop("aggregate_data", {}))
    gns["GenerateGSTR1"].normalize_data(data)
    v["upload"] = {"gstin": "24AAQCA8719H1ZC", "fp": "042026", **sec.strip_empty(jm.convert_to_gov_data_format(data, "24AAQCA8719H1ZC"))}
json.dump(V, open(ROOT / "test" / "gstr1-books-vectors.json", "w"))
print("upload JSON added; sample sections:", list(V[0]["upload"].keys()))

# ---- portal JSON -> internal rows (convert_to_internal_data_format), normal and errors-only ----
for v in V:
    gov = {k: val for k, val in v["upload"].items() if k not in ("gstin", "fp")}
    v["internal"] = json.loads(json.dumps(jm.convert_to_internal_data_format(copy.deepcopy(gov)), default=str))
    with_err = copy.deepcopy(gov)
    for cat, rows in with_err.items():
        if isinstance(rows, list) and rows and isinstance(rows[0], dict):
            rows[0]["error_cd"] = "RET191"; rows[0]["error_msg"] = "Invalid data"
    v["gov_with_errors"] = with_err
    v["errors"] = json.loads(json.dumps(jm.convert_to_internal_data_format(copy.deepcopy(with_err), for_errors=True), default=str))
json.dump(V, open(ROOT / "test" / "gstr1-books-vectors.json", "w"))
print("internal-format vectors added")

# ---- books vs portal (ReconcileGSTR1.get_reconcile_gstr1_data) ----
gl = sys.modules.get("india_compliance.gst_india.doctype.gst_return_log")
rec_cls = next(n for n in gtree.body if isinstance(n, ast.ClassDef) and n.name == "ReconcileGSTR1")
rns = {"ClassVar": __import__("typing").ClassVar, "doc": F.DocField, "SubCategory": F.SubCategory, "AggregateInvoices": gns["AggregateInvoices"],
       "flt": frappe.utils.flt, "unscrub": lambda t: t.replace("_", " ").replace("-", " ").title()}
exec(compile(ast.Module(body=[rec_cls], type_ignores=[]), str(GEN), "exec"), rns)
random.seed(19)
for v in V:
    gov = copy.deepcopy(v["internal"])
    # perturb the portal side: drop rows, change amounts / GSTIN / POS, add portal-only rows
    for sub, rows in gov.items():
        for k in list(rows.keys()):
            r = random.random()
            if r < .15: del rows[k]; continue
            row = rows[k][0] if isinstance(rows[k], list) else rows[k]
            if r < .35:
                for f in ("total_taxable_value", "total_igst_amount"):
                    if isinstance(row.get(f), (int, float)): row[f] = row[f] + random.choice([1, -0.5, 100])
            elif r < .4 and "customer_gstin" in row: row["customer_gstin"] = "29AAFCA7488L1ZW"
            elif r < .45 and "place_of_supply" in row: row["place_of_supply"] = "27-Maharashtra"
        if rows and random.random() < .3:
            k0 = next(iter(rows)); extra = copy.deepcopy(rows[k0]); rows[k0 + "-PORTAL"] = extra
    for status in ("Not Filed", "Filed"):
        R = object.__new__(rns["ReconcileGSTR1"]); R.is_latest_data = False; R.reconcile = False; R.filing_status = status
        R.update_json_for = lambda *a, **k: None
        books = copy.deepcopy(v["out"])
        res = R.get_reconcile_gstr1_data(copy.deepcopy(gov), books)
        v.setdefault("reconcile", []).append({"filing_status": status, "gov": gov, "result": json.loads(json.dumps(res, default=str)), "books_after": json.loads(json.dumps(books, default=str))})
json.dump(V, open(ROOT / "test" / "gstr1-books-vectors.json", "w"))
print("reconcile vectors added")
