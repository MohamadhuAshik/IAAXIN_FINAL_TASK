"""
Reconciliation vectors: upstream Reconciler (purchase_reconciliation_tool/__init__.py) with the
real RapidFuzz, on randomised purchases / inward supplies. DB reads are replaced by the generated
rows and DB writes by a recorder. Output: test/reconcile-vectors.json
"""
import importlib, importlib.util, json, os, pathlib, random, sys, types, datetime, copy
HERE = pathlib.Path(__file__).resolve().parent; ROOT = HERE.parents[1]
IC = pathlib.Path(os.environ.get("IC_REPO", "../india-compliance")).resolve()
sys.path.insert(0, str(HERE)); import stubs  # noqa
from stubs import frappe
class _dict(dict):
    __getattr__ = dict.get
    __setattr__ = dict.__setitem__
frappe._dict = _dict
def mod(name, path=None, **a):
    m = types.ModuleType(name)
    if path: m.__path__ = [str(path)]
    m.__dict__.update(a); sys.modules[name] = m; return m
Any = type("Any", (), {"__getattr__": lambda s, k: s, "__call__": lambda s, *a, **k: s})()
mod("erpnext.accounts", None); mod("erpnext.accounts.doctype", None); mod("erpnext.accounts.doctype.accounting_dimension", None)
mod("erpnext.accounts.doctype.accounting_dimension.accounting_dimension", get_accounting_dimensions=lambda: [])
mod("frappe.query_builder", Case=Any); mod("frappe.query_builder.custom", ConstantColumn=Any)
mod("frappe.query_builder.functions", Abs=Any, IfNull=Any, Sum=Any); mod("pypika", None); mod("pypika.terms", LiteralValue=Any)
for f in ["add_months", "add_years", "format_date", "get_first_day", "rounded"]: setattr(frappe.utils, f, Any)
spec = importlib.util.spec_from_file_location("c", IC / "india_compliance/gst_india/constants/__init__.py")
C = importlib.util.module_from_spec(spec); spec.loader.exec_module(C)
mod("india_compliance", IC / "india_compliance"); mod("india_compliance.gst_india", IC / "india_compliance/gst_india")
mod("india_compliance.gst_india.constants", GST_TAX_TYPES=C.GST_TAX_TYPES, TAXABLE_GST_TREATMENTS=C.TAXABLE_GST_TREATMENTS)
mod("india_compliance.gst_india.utils", IC / "india_compliance/gst_india/utils", get_gstin_list=Any, get_party_for_gstin=Any, get_periods_between_dates=Any)
mod("india_compliance.gst_india.utils.gstr_2", IMPORT_CATEGORY=("IMPG", "IMPGSEZ"), ISD_CATEGORY=("ISD", "ISDA"), NON_RECONCILE_CATEGORY=("TDS", "TCS"), ReturnType=Any)
mod("india_compliance.gst_india.utils.itc_claim", SUPPORTED_DOCTYPES=("Purchase Invoice",), get_gst_fy_start=Any, set_itc_claim_period_on_match=lambda *a, **k: None)
mod("india_compliance.gst_india.doctype", IC / "india_compliance/gst_india/doctype")
P = importlib.import_module("india_compliance.gst_india.doctype.purchase_reconciliation_tool")

random.seed(17)
GSTINS = ["29AABCR1718E1ZL", "29AABCR1718E2ZK", "33AABCR1718E1ZJ", "27AAPFU0939F1ZV", "24AANFA2641L1ZF"]
POS = ["29-Karnataka", "33-Tamil Nadu", "27-Maharashtra"]
def d(): return datetime.date(2026, random.randint(1, 12), random.randint(1, 28))
def amt(): return random.choice([round(random.uniform(1, 200000), 2), 1000.0, 2500.5])

V = []
for case in range(600):
    category = random.choice(["B2B", "B2B", "CDNR", "ECOM", "IMPG", "ISD"])
    company = random.choice(["33AAACI1195H1ZT", "33AAACI1195H2ZS"])
    base = []
    for i in range(random.randint(1, 10)):
        tv = amt(); rate = random.choice([5, 12, 18]); inter = random.random() < .5
        base.append(dict(supplier_gstin=random.choice(GSTINS), company_gstin=company, bill_no=random.choice([
            f"INV-{random.randint(1, 999):04d}", f"INV/2026-27/{random.randint(1, 99)}", f"{random.randint(1, 9999)}", f"SB/{random.randint(1, 50)}/26-27"]),
            bill_date=d(), place_of_supply=random.choice(POS), is_reverse_charge=random.choice([0, 0, 1]), taxable_value=tv,
            igst=tv * rate / 100 if inter else 0, cgst=0 if inter else tv * rate / 200, sgst=0 if inter else tv * rate / 200,
            cess=random.choice([0, 0, 10.0])))
    purchases, supplies = [], []
    for i, b in enumerate(base):
        mode = random.random()
        if mode < .8:
            p = copy.deepcopy(b)
            if random.random() < .4: p["taxable_value"] += random.choice([0.5, 0.99, 1.0, 1.01, 1.5, 2, 5, 100])
            if random.random() < .2: p["cgst"] += random.choice([0.5, 1.0, 1.5]); p["igst"] += random.choice([0, 1.2])
            if random.random() < .2: p["bill_no"] = "0" + p["bill_no"].replace("/", "-")
            if random.random() < .1: p["bill_no"] = p["bill_no"] + "A"
            if random.random() < .25:
                l = list(p["bill_no"]); k = random.randrange(len(l))
                op = random.random()
                if op < .4: l[k] = random.choice("0123456789ABX")
                elif op < .7: l.insert(k, random.choice("0123456789"))
                else: l.pop(k)
                p["bill_no"] = "".join(l) or "1"
            if random.random() < .1: p["bill_no"] = random.choice(["X", "INV"]) + p["bill_no"][-3:]
            if random.random() < .1: p["supplier_gstin"] = random.choice(GSTINS)
            if random.random() < .1: p["bill_date"] = p["bill_date"] + datetime.timedelta(days=random.choice([3, 15, 40]))
            if random.random() < .1: p["place_of_supply"] = random.choice(POS)
            if random.random() < .15: p["cess_non_advol"] = random.choice([0, 5.0])
            p.update(name=f"PINV-{case}-{i}", doctype="Purchase Invoice", is_return=random.choice([0, 1]) if category == "CDNR" else 0, posting_date=p["bill_date"])
            purchases.append(p)
        if mode > .2 or mode < .1:
            s = copy.deepcopy(b)
            s.update(name=f"GST-IS-{case}-{i}", doctype="GST Inward Supply", doc_type=random.choice(["Credit Note", "Debit Note"]) if category == "CDNR" else ("ISD Invoice" if category == "ISD" else "Invoice"))
            supplies.append(s)
    for r in purchases + supplies:
        r["fy"] = P.BaseUtil.get_fy(r["bill_date"])
    recorded = []
    R = P.Reconciler()
    R.update_matching_doc = lambda st, pn, sn, dt: recorded.append({"match_status": st, "purchase": pn, "supply": sn, "doctype": dt})
    R.update_reconciliation_status = lambda *a: None
    R.update_itc_claim_period = lambda *a: None
    def loader(rows, flag, key):
        return lambda v: [_dict(copy.deepcopy(r)) for r in rows if (r.get(key) == v if v is not None else True)]
    R.get_unmatched_purchase_or_bill_of_entry = lambda cat, is_return=0: P.BaseUtil.get_dict_for_key("supplier_gstin", [_dict(copy.deepcopy(r)) for r in purchases if r.get("is_return", 0) == is_return])
    R.get_unmatched_inward_supply = lambda cat, amended, doc_type=None: P.BaseUtil.get_dict_for_key("supplier_gstin", [_dict(copy.deepcopy(r)) for r in supplies if doc_type is None or r["doc_type"] == doc_type])
    R.reconcile(category, None)
    V.append({"category": category, "purchases": purchases, "supplies": supplies, "matches": recorded})
json.dump(V, open(ROOT / "test" / "reconcile-vectors.json", "w"), default=str)
from collections import Counter
print(len(V), Counter(m["match_status"] for v in V for m in v["matches"]))
