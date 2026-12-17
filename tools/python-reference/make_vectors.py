"""
Generates differential test vectors by running the UPSTREAM Python functions
(extracted verbatim from india_compliance/gst_india/utils/__init__.py via ast)
against a set of inputs. The Node port must reproduce these outputs exactly.
"""
import os, pathlib
ROOT = pathlib.Path(__file__).resolve().parents[2]  # package root
import stubs, ast, json, random, string, importlib.util
from stubs import FrappeThrow, frappe
SRC = os.environ.get("IC_REPO", "../india-compliance") + "/india_compliance/gst_india/utils/__init__.py"
spec = importlib.util.spec_from_file_location("c", os.environ.get("IC_REPO", "../india-compliance") + "/india_compliance/gst_india/constants/__init__.py")
C = importlib.util.module_from_spec(spec); spec.loader.exec_module(C)
tree = ast.parse(open(SRC).read())
WANT = {"get_state","validate_gstin","validate_gst_category","is_valid_pan","is_oidar_gstin","get_pan_from_gstin",
        "validate_pincode","guess_gst_category","validate_gstin_check_digit","is_overseas_transaction",
        "is_foreign_transaction","validate_invoice_number","get_place_of_supply","get_overseas_place_of_supply"}
mod = ast.Module(body=[n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name in WANT], type_ignores=[])
for n in mod.body: n.decorator_list = []
ns = {k: v for k, v in vars(C).items() if k.isupper()}
ns.update(frappe=frappe, _=frappe._, cint=lambda v: int(v or 0), get_link_to_form=lambda a,b: b, getdate=None)
# fake DB for place-of-supply tests
ADDR = {}; ACC = {"pos_basis": "Billing Address"}
class DB:
    @staticmethod
    def get_value(dt, name, fields, as_dict=False):
        a = ADDR[name]
        if isinstance(fields, str): return a.get(fields)
        return frappe._dict({f: a.get(f) for f in fields}) if as_dict else tuple(a.get(f) for f in fields)
frappe.db = DB; frappe.get_value = DB.get_value
frappe.get_cached_value = lambda *a: ACC["pos_basis"]
exec(compile(mod, SRC, "exec"), ns)

def run(fn, *a, **k):
    try:
        r = ns[fn](*a, **k)
        # re.Match / None returned by predicate-style functions -> normalise to truthiness
        import re as _re
        if isinstance(r, _re.Match): r = True
        return {"ok": r}
    except FrappeThrow as e: return {"throws": str(e)}

random.seed(42)
ALNUM = string.digits + string.ascii_uppercase
def check_char(body):
    f, t, m = 1, 0, 36
    for ch in body:
        d = f * ALNUM.find(ch); t += d // m + d % m; f = 2 if f == 1 else 1
    return ALNUM[(m - t % m) % m]
seeds = ["29AAFCA7488L1Z", "33AAACI1195H1Z", "07AACCM9910C1Z", "24AAACC1206D1Z", "27AAPFU0939F1Z",
         "29AAACT1234D1D", "29AAAAA1234A1C", "9917USA12345OS", "0717USA12345NR", "0717UNO12345UN",
         "07AAAGM0289C1Z", "29AAAG12345A1Z"]
gstins = []
for s in seeds: gstins += [s + check_char(s), s + random.choice(ALNUM)]
for _ in range(400):
    st = random.choice(list(C.STATE_NUMBERS.values()))
    body = st + "".join(random.choice(string.ascii_uppercase) for _ in range(5)) + "".join(random.choice(string.digits) for _ in range(4)) \
        + random.choice(string.ascii_uppercase) + random.choice("123456789AB") + random.choice("ZZZZCD1") 
    gstins.append(body + (check_char(body) if random.random() < .7 else random.choice(ALNUM)))
gstins += ["", " 29aafca7488l1z0 ", "29AAFCA7488L1Z", "29AAFCA7488L1Z00", "ABCDEFGHIJKLMNO"]

V = {"validate_gstin": [], "validate_gstin_tcs": [], "validate_gstin_transporter": [], "guess_gst_category": [],
     "validate_gst_category": [], "get_pan_from_gstin": [], "validate_pincode": [], "validate_invoice_number": [],
     "get_place_of_supply": [], "is_overseas_transaction": []}
for g in gstins:
    V["validate_gstin"].append({"in": g, "out": run("validate_gstin", g)})
    V["validate_gstin_tcs"].append({"in": g, "out": run("validate_gstin", g, is_tcs_gstin=True)})
    V["validate_gstin_transporter"].append({"in": g, "out": run("validate_gstin", g, is_transporter_id=True)})
    if len(g) == 15: V["get_pan_from_gstin"].append({"in": g, "out": run("get_pan_from_gstin", g)})
    for country in [None, "India", "United States"]:
        for cat in [None, "SEZ", "Overseas", "Registered Composition", "Unregistered"]:
            V["guess_gst_category"].append({"in": [g or None, country, cat], "out": run("guess_gst_category", g or None, country, cat)})
    for cat in C.GST_CATEGORIES:
        V["validate_gst_category"].append({"in": [cat, g.strip()], "out": run("validate_gst_category", cat, g.strip())})
for st in C.STATE_PINCODE_MAPPING:
    for _ in range(8):
        pin = str(random.randint(100000, 999999))
        a = frappe._dict(country="India", pincode=pin, state=st, name="ADDR-1")
        V["validate_pincode"].append({"in": dict(a), "out": run("validate_pincode", a)})
for pin in ["012345", "56010", "abcdef", "560001", ""]:
    a = frappe._dict(country="India", pincode=pin, state="Karnataka", name="ADDR-2")
    V["validate_pincode"].append({"in": dict(a), "out": run("validate_pincode", a)})
a = frappe._dict(country="Nepal", pincode="44600", state="Bagmati", name="X"); V["validate_pincode"].append({"in": dict(a), "out": run("validate_pincode", a)})
for name in ["INV-001", "INV/24-25/0001", "-INV1", "_INV", "ABCDEFGHIJKLMNOP", "ABCDEFGHIJKLMNOPQ", "INV 001", "éINV-1", "١٢٣", "INV#1", "a", "1/2-3"]:
    d = frappe._dict(name=name, doctype="Purchase Invoice")
    V["validate_invoice_number"].append({"in": name, "out": run("validate_invoice_number", d, throw=False)})
# Place of supply scenarios
ADDR.update({
 "CUST-SHIP-MH": {"gstin": "27AAPFU0939F1ZV", "gst_state_number": "27", "gst_state": "Maharashtra", "country": "India"},
 "CUST-URP-TN": {"gstin": None, "gst_state_number": "33", "gst_state": "Tamil Nadu", "country": "India"},
 "SHIP-US": {"gstin": None, "gst_state_number": None, "gst_state": None, "country": "United States"},
 "SHIP-IN-KA": {"gstin": None, "gst_state_number": "29", "gst_state": "Karnataka", "country": "India"},
})
scen = [
 ("Sales Invoice", "Billing Address", dict(gst_category="Registered Regular", billing_address_gstin="07AACCM9910C1ZP", company_gstin="33AAACI1195H1ZH", customer_address="X")),
 ("Sales Invoice", "Shipping Address", dict(gst_category="Registered Regular", billing_address_gstin="07AACCM9910C1ZP", company_gstin="33AAACI1195H1ZH", customer_address="X", shipping_address_name="CUST-SHIP-MH")),
 ("Sales Invoice", "Billing Address", dict(gst_category="Unregistered", company_gstin="29AAFCA7488L1Z0", customer_address="CUST-URP-TN")),
 ("Sales Invoice", "Billing Address", dict(gst_category="Unregistered", company_gstin="29AAFCA7488L1Z0")),
 ("Sales Invoice", "Billing Address", dict(gst_category="Overseas", company_gstin="29AAFCA7488L1Z0")),
 ("Sales Invoice", "Billing Address", dict(gst_category="Overseas", company_gstin="29AAFCA7488L1Z0", shipping_address_name="SHIP-US")),
 ("Sales Invoice", "Billing Address", dict(gst_category="Overseas", company_gstin="29AAFCA7488L1Z0", shipping_address_name="SHIP-IN-KA")),
 ("Payment Entry", "Shipping Address", dict(gst_category="Registered Regular", billing_address_gstin="07AACCM9910C1ZP", company_gstin="33AAACI1195H1ZH", shipping_address_name="CUST-SHIP-MH")),
 ("Purchase Invoice", "Billing Address", dict(gst_category="Registered Regular", company_gstin="33AAACI1195H1ZH", supplier_gstin="07AACCM9910C1ZP")),
 ("Purchase Invoice", "Billing Address", dict(gst_category="Overseas", supplier_gstin="07AACCM9910C1ZP")),
 ("Purchase Invoice", "Billing Address", dict(gst_category="Unregistered")),
 ("Stock Entry", "Billing Address", dict(bill_to_gstin="27AAPFU0939F1ZV", bill_from_gstin="33AAACI1195H1ZH")),
 ("Stock Entry", "Billing Address", dict(bill_to_address="CUST-URP-TN", bill_from_gstin="33AAACI1195H1ZH")),
 ("Stock Entry", "Billing Address", dict(bill_from_gstin="33AAACI1195H1ZH")),
 ("Sales Invoice", "Billing Address", dict(gst_category="Registered Regular", billing_address_gstin="99AAACI1195H1ZH")),
]
for dt, basis, pd in scen:
    ACC["pos_basis"] = basis
    V["get_place_of_supply"].append({"in": {"doctype": dt, "posBasis": basis, "party": pd}, "out": run("get_place_of_supply", frappe._dict(pd), dt)})
for dt in ["Sales Invoice", "Payment Entry", "Purchase Invoice", "Stock Entry"]:
    for cat in C.GST_CATEGORIES:
        for pos in ["96-Other Countries", "29-Karnataka"]:
            V["is_overseas_transaction"].append({"in": [dt, cat, pos], "out": run("is_overseas_transaction", dt, cat, pos)})
V["_addresses"] = ADDR
json.dump(V, open(ROOT / "test" / "vectors.json", "w"), indent=1, ensure_ascii=False)
print({k: len(v) for k, v in V.items()})
