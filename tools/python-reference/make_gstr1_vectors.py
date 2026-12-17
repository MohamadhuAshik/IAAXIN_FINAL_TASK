"""
GSTR-1 JSON vectors: runs upstream's real section modules
(india_compliance/gst_india/utils/gstr_1/sections/*.py) on generated canonical rows.
For every section: to_gov(rows) and to_canonical(to_gov(rows)). Output: test/gstr1-vectors.json
Frappe pieces are stubbed; flt() uses Frappe's real legacy rounding extracted from frappe/utils/data.py.
"""
import ast, importlib, json, math, os, pathlib, random, sys, types
HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[1]
IC = pathlib.Path(os.environ.get("IC_REPO", "../india-compliance")).resolve()
FR = pathlib.Path(os.environ.get("FRAPPE_REPO", "../frappe")).resolve()
sys.path.insert(0, str(HERE)); import stubs  # noqa: E402  (frappe + erpnext stubs)
from stubs import frappe, FrappeThrow  # noqa: E402

# real Frappe legacy rounding for flt()
tree = ast.parse(open(FR / "frappe/utils/data.py").read())
fn = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "_bankers_rounding_legacy")
ns = {"math": math}; exec(compile(ast.Module(body=[fn], type_ignores=[]), "data.py", "exec"), ns)
def flt(s, precision=None):
    if s is None: return 0.0
    num = float(str(s).replace(",", "")) if isinstance(s, str) else float(s)
    return ns["_bankers_rounding_legacy"](num, precision) if precision is not None else num
frappe.utils.flt = flt

def pkg(name, path=None, **attrs):
    m = types.ModuleType(name); m.__path__ = [str(path)] if path else []
    m.__dict__.update(attrs); sys.modules[name] = m; return m
pkg("india_compliance", IC / "india_compliance")
pkg("india_compliance.gst_india", IC / "india_compliance/gst_india")
pkg("india_compliance.gst_india.utils", IC / "india_compliance/gst_india/utils", get_party_for_gstin=lambda g, t: None)
def truncate(d): return d.strip()[:30].rstrip()
pkg("india_compliance.gst_india.utils.gstr_1", IC / "india_compliance/gst_india/utils/gstr_1", truncate_hsn_description=truncate)
sec = importlib.import_module("india_compliance.gst_india.utils.gstr_1.sections")
F = importlib.import_module("india_compliance.gst_returns.fields.gstr1")
doc, item = F.DocField, F.ItemField

random.seed(5)
GSTINS = ["24AANFA2641L1ZF", "29AAFCA7488L1Z0", "33AAACI1195H1ZT", "27AAPFU0939F1ZV"]
POS = ["24-Gujarat", "29-Karnataka", "33-Tamil Nadu", "96-Other Countries", "97-Other Territory"]
RATES = [0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28, 40]
def amt(): return random.choice([round(random.uniform(0, 100000), random.choice([2, 3, 4])), 0, 1.005, 2.675, 0.125, 1234.565])
def date(): return f"2026-{random.randint(1,12):02d}-{random.randint(1,28):02d}"
def items(n, igst_only=False, sign=1):
    out = []
    for _ in range(n):
        tv = amt(); r = random.choice(RATES)
        line = {item.TAX_RATE: r, item.TAXABLE_VALUE: sign * tv, item.IGST: sign * tv * r / 100, item.CESS: sign * random.choice([0, tv * 0.01])}
        if not igst_only:
            line.update({item.CGST: sign * tv * r / 200, item.SGST: sign * tv * r / 200})
        out.append(line)
    return out
def maybe(d, k, v):
    if random.random() < 0.6: d[k] = v
    return d

V = {}
def record(key, fn_gov, fn_can, rows, company_gstin=""):
    try:
        gov = fn_gov(rows, company_gstin) if company_gstin else fn_gov(rows)
    except FrappeThrow as e:
        V.setdefault(key, []).append({"rows": rows, "gstin": company_gstin, "throws": str(e)}); return
    gov_clean = sec.strip_empty(gov)
    can = fn_can(json.loads(json.dumps(gov)))
    V.setdefault(key, []).append({"rows": rows, "gstin": company_gstin, "gov": gov, "strip": gov_clean, "canonical": can})

N = 40
for _ in range(N):  # b2b
    rows = []
    for i in range(random.randint(1, 6)):
        r = {doc.CUST_GSTIN: random.choice(GSTINS), doc.DOC_NUMBER: f"INV-{i}-{random.randint(1,999)}", doc.DOC_DATE: date(), doc.DOC_VALUE: amt(),
             doc.POS: random.choice(POS[:3]), doc.REVERSE_CHARGE: random.choice(["Y", "N"]), doc.DOC_TYPE: random.choice(list(sec.b2b.INVOICE_TYPES.values())),
             doc.ITEMS: items(random.randint(1, 3))}
        maybe(r, doc.DIFF_PERCENTAGE, random.choice([0, 0.65]))
        rows.append(r)
    record("b2b", sec.b2b.to_gov, sec.b2b.to_canonical, rows)
for _ in range(N):  # b2cl
    rows = [maybe({doc.POS: random.choice(POS[:3]), doc.DOC_NUMBER: f"B2CL-{i}", doc.DOC_DATE: date(), doc.DOC_VALUE: amt(), doc.ITEMS: items(random.randint(1, 3), True)}, doc.DIFF_PERCENTAGE, random.choice([0, 0.65])) for i in range(random.randint(1, 5))]
    record("b2cl", sec.b2cl.to_gov, sec.b2cl.to_canonical, rows)
for _ in range(N):  # b2cs
    rows = []
    for _i in range(random.randint(1, 6)):
        tv = amt(); r = random.choice(RATES)
        rows.append(maybe({doc.TAXABLE_VALUE: tv, doc.DOC_TYPE: "OE", doc.POS: random.choice(POS[:3]), doc.TAX_RATE: r, doc.IGST: tv * r / 100, doc.CGST: 0, doc.SGST: 0, doc.CESS: 0}, doc.DIFF_PERCENTAGE, 0.65))
    record("b2cs", sec.b2cs.to_gov, sec.b2cs.to_canonical, rows, random.choice(GSTINS))
record("b2cs", sec.b2cs.to_gov, sec.b2cs.to_canonical, [{doc.POS: "24-Gujarat", doc.TAX_RATE: 5, doc.TAXABLE_VALUE: 1}], "")
for _ in range(N):  # cdnr
    rows = []
    for i in range(random.randint(1, 5)):
        ntype = random.choice(list(sec.cdnr.NOTE_TYPES.values())); sgn = -1 if ntype == sec.cdnr.NOTE_TYPES["C"] else 1
        rows.append(maybe({doc.CUST_GSTIN: random.choice(GSTINS), doc.TRANSACTION_TYPE: ntype, doc.DOC_NUMBER: f"CN-{i}", doc.DOC_DATE: date(),
                     doc.POS: random.choice(POS[:3]), doc.REVERSE_CHARGE: "N", doc.DOC_TYPE: random.choice(list(sec.b2b.INVOICE_TYPES.values())),
                     doc.DOC_VALUE: sgn * amt(), doc.ITEMS: items(random.randint(1, 3), sign=sgn)}, doc.DIFF_PERCENTAGE, 0.65))
    record("cdnr", sec.cdnr.to_gov, sec.cdnr.to_canonical, rows)
for _ in range(N):  # cdnur
    rows = []
    for i in range(random.randint(1, 5)):
        ntype = random.choice(list(sec.cdnr.NOTE_TYPES.values())); sgn = -1 if ntype == sec.cdnr.NOTE_TYPES["C"] else 1
        rows.append({doc.DOC_TYPE: random.choice(["B2CL", "EXPWP", "EXPWOP"]), doc.TRANSACTION_TYPE: ntype, doc.DOC_NUMBER: f"CNU-{i}", doc.DOC_DATE: date(),
                     doc.DOC_VALUE: sgn * amt(), doc.POS: random.choice(POS[:3]), doc.ITEMS: items(random.randint(1, 3), True, sgn)})
    record("cdnur", sec.cdnur.to_gov, sec.cdnur.to_canonical, rows)
for _ in range(N):  # exports
    rows = [maybe({doc.DOC_TYPE: random.choice(["WPAY", "WOPAY"]), doc.DOC_NUMBER: f"EXP-{i}", doc.DOC_DATE: date(), doc.DOC_VALUE: amt(),
                   doc.SHIPPING_PORT_CODE: "INABG1", doc.ITEMS: items(random.randint(1, 3), True)}, doc.SHIPPING_BILL_NUMBER, "1234567") for i in range(random.randint(1, 4))]
    for r in rows:
        if random.random() < 0.5: r[doc.SHIPPING_BILL_DATE] = date()
    record("exp", sec.exports.to_gov, sec.exports.to_canonical, rows)
UOMS = ["NOS-NUMBERS", "BOX-BOX", "KGS-KILOGRAMS", "OTH-OTHERS", "NOS", "BOX", "pcs", "xyz"]
for _ in range(N):  # hsn
    rows = []
    for _i in range(random.randint(1, 8)):
        tv = amt(); r = random.choice(RATES); h = random.choice(["61149090", "998314", "9983", "1102", "99"])
        rows.append({doc.HSN_CODE: h, doc.DESCRIPTION: random.choice(["  Cotton knitted garments of all kinds and sizes  ", "IT services", ""]),
                     doc.UOM: random.choice(UOMS), doc.QUANTITY: random.choice([0, 3, 2.5555]), doc.TAXABLE_VALUE: tv, doc.IGST: tv * r / 100, doc.CGST: 0, doc.SGST: 0,
                     doc.CESS: 0, item.TAX_RATE: r, doc.DOC_TYPE: random.choice([F.SubCategory.HSN_B2B.value, F.SubCategory.HSN_B2C.value, F.SubCategory.HSN.value])})
    record("hsn", sec.hsn.to_gov, sec.hsn.to_canonical, rows)
NIL = [c.value for c in F.NilRatedCategory]
for _ in range(N):  # nil
    rows = [{doc.DOC_TYPE: random.choice(NIL), doc.EXEMPTED_AMOUNT: random.choice([0, amt()]), doc.NIL_RATED_AMOUNT: random.choice([0, amt()]), doc.NON_GST_AMOUNT: random.choice([0, amt()])} for _i in range(random.randint(1, 4))]
    record("nil", sec.nil_rated.to_gov, sec.nil_rated.to_canonical, rows)
NAT = list(sec.doc_issue.DOC_NATURE.values()) + ["Excluded from Report - Draft"]
for _ in range(N):  # doc_issue
    rows = []
    for i in range(random.randint(1, 6)):
        tot = random.randint(1, 500)
        r = {doc.DOC_TYPE: random.choice(NAT), doc.FROM_SR: f"SINV-{i}-0001", doc.TO_SR: f"SINV-{i}-{tot:04d}", doc.TOTAL_COUNT: tot, doc.CANCELLED_COUNT: random.randint(0, 3)}
        if random.random() < 0.5: r[doc.DRAFT_COUNT] = random.randint(0, 2)
        rows.append(r)
    record("doc_issue", sec.doc_issue.to_gov, sec.doc_issue.to_canonical, rows)
for key, to_gov, to_can, sgn in (("at", sec.advances.received_to_gov, sec.advances.received_to_canonical, 1), ("txpd", sec.advances.adjusted_to_gov, sec.advances.adjusted_to_canonical, -1)):
    for _ in range(N):
        rows = []
        for _i in range(random.randint(1, 5)):
            tv = amt(); r = random.choice(RATES)
            rows.append({doc.POS: random.choice(POS[:3]), item.TAX_RATE: r, doc.TAXABLE_VALUE: sgn * tv, doc.IGST: sgn * tv * r / 100, doc.CGST: 0, doc.SGST: 0, doc.CESS: 0, doc.DIFF_PERCENTAGE: random.choice([0, 0.65])})
        record(key, to_gov, to_can, rows, random.choice(GSTINS))
for _ in range(N):  # supeco
    rows = [{doc.DOC_TYPE: random.choice([F.SubCategory.SUPECOM_52.value, F.SubCategory.SUPECOM_9_5.value]), doc.ECOMMERCE_GSTIN: random.choice(GSTINS), doc.TAXABLE_VALUE: amt(), doc.IGST: amt(), doc.CGST: 0, doc.SGST: 0, doc.CESS: 0} for _i in range(random.randint(1, 4))]
    record("supeco", sec.supecom.to_gov, sec.supecom.to_canonical, rows)
# split() and money() helpers
V["split"] = []
for _ in range(500):
    w = [random.choice([0, round(random.uniform(-1000, 1000), 4)]) for _i in range(random.randint(1, 6))]
    total = sec._shared.money(sum(w))
    V["split"].append({"total": total, "weights": w, "out": sec._shared.split(total, w)})
json.dump(V, open(ROOT / "test" / "gstr1-vectors.json", "w"))
print({k: len(v) for k, v in V.items()})
