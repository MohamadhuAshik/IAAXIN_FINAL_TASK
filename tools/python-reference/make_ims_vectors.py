"""IMS vectors: upstream IMS* classes (utils/gstr_2/ims.py) on data/test_ims.json + random variants:
download mapping (get_transaction) and upload mapping (convert_data_to_gov_format + get_category_details)."""
import importlib, importlib.util, json, os, pathlib, random, sys, types, copy, datetime
HERE = pathlib.Path(__file__).resolve().parent; ROOT = HERE.parents[1]
IC = pathlib.Path(os.environ.get("IC_REPO", "../india-compliance")).resolve()
src = open(HERE / "make_gstr2_vectors.py").read().split("def run(")[0]
g = {"__file__": str(HERE / "make_gstr2_vectors.py"), "__name__": "setup"}
exec(compile(src, "setup", "exec"), g)
frappe, _dict, C = g["frappe"], g["_dict"], g["C"]
sys.modules["india_compliance.gst_india.constants"].ACTION_MAP = C.ACTION_MAP
sys.modules["india_compliance.gst_india.constants"].GST_TAX_TYPES = C.GST_TAX_TYPES
import frappe.utils as fu  # stub
def flt(v, p=None):
    v = float(v or 0); return round(v, p) if p is not None else v
fu.flt = flt
dmod = types.ModuleType("frappe.utils.data"); dmod.format_date = lambda d, f: d.strftime("%d-%m-%Y") if d else ""
sys.modules["frappe.utils.data"] = dmod
sys.modules["india_compliance.gst_india.doctype.gst_inward_supply.gst_inward_supply"].update_previous_ims_action = None
ims = importlib.import_module("india_compliance.gst_india.utils.gstr_2.ims")
ims.IMS.get_existing_transactions = lambda self: {}
random.seed(31)
data = json.load(open(IC / "india_compliance/gst_india/data/test_ims.json"))
def enc(o):
    if isinstance(o, datetime.datetime): return o.isoformat(sep=" ")
    if isinstance(o, datetime.date): return o.isoformat()
    raise TypeError(type(o))
V = []
for it in range(60):
    for cat, rows in data.items():
        cls = getattr(ims, f"IMS{cat.upper()}")
        h = cls("Company", "24AAQCA8719H1ZC")
        for r in rows:
            r = copy.deepcopy(r)
            if it:
                r["action"] = random.choice(["A", "R", "P", "N", None])
                r["ispendactblocked"] = random.choice(["Y", "N"])
                r["srcfilstatus"] = random.choice(["Filed", "Not Filed"])
                for k in ("itcRedReq", "isItcRedReqBlocked", "isRemarksBlocked"):
                    v = random.choice(["Y", "N", None]); r[k] = v
                    if v is None: r.pop(k)
                for k in ("declIgst", "declCgst", "declSgst", "declCess"):
                    if random.random() < .5: r[k] = random.choice([None, 0, 5.5, r.get("iamt", 0)])
                if random.random() < .3: r["remarks"] = random.choice(["ok", "short supply"])
                for k in ("txval", "iamt", "camt", "samt", "cess"): r[k] = round(random.uniform(0, 9999), 2)
            tx = h.get_transaction(_dict(r))
            inv = _dict(copy.deepcopy(dict(tx)))
            inv.ims_action = random.choice(["Accepted", "Rejected", "Pending", "No Action"])
            inv.is_amended = int(bool(inv.get("is_amended")))
            if random.random() < .4: inv.remarks = random.choice(["claimed partly", None])
            gov = {**h.convert_data_to_gov_format(_dict(copy.deepcopy(dict(inv)))), **h.get_category_details(_dict(copy.deepcopy(dict(inv))))}
            V.append({"category": cat.upper(), "raw": r, "tx": tx, "inv": inv, "gov": gov})
json.dump(V, open(ROOT / "test" / "ims-vectors.json", "w"), default=enc)
print(len(V))
