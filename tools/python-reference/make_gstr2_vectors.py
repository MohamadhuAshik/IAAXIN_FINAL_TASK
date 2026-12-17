"""
GSTR-2A / 2B vectors: runs upstream GSTR2a / GSTR2b (utils/gstr_2/gstr_2a.py, gstr_2b.py and
sections/*.py) get_all_transactions() on upstream's own fixtures (data/test_gstr_2a.json,
test_gstr_2b_v3_0.json, test_gstr_2b_v4_0.json) plus date-format variants, and
get_inward_supply_filters() on every resulting transaction. Output: test/gstr2-vectors.json
"""
import importlib, importlib.util, json, os, pathlib, sys, types, copy, random, datetime
HERE = pathlib.Path(__file__).resolve().parent; ROOT = HERE.parents[1]
IC = pathlib.Path(os.environ.get("IC_REPO", "../india-compliance")).resolve()
sys.path.insert(0, str(HERE)); import stubs  # noqa
from stubs import frappe
from dateutil import parser
class _dict(dict):
    __getattr__ = dict.get
    __setattr__ = dict.__setitem__
frappe._dict = _dict
def parse_datetime(value, day_first=False, throw=True):
    if not value: return
    return parser.parse(value, dayfirst=day_first)
def mod(name, path=None, **a):
    m = types.ModuleType(name)
    if path: m.__path__ = [str(path)]
    m.__dict__.update(a); sys.modules[name] = m; return m
spec = importlib.util.spec_from_file_location("c", IC / "india_compliance/gst_india/constants/__init__.py")
C = importlib.util.module_from_spec(spec); spec.loader.exec_module(C)
mod("india_compliance", IC / "india_compliance"); mod("india_compliance.gst_india", IC / "india_compliance/gst_india")
mod("india_compliance.gst_india.constants", GST_CATEGORY_MAP=C.GST_CATEGORY_MAP, STATE_NUMBERS=C.STATE_NUMBERS, ORIGINAL_VS_AMENDED=C.ORIGINAL_VS_AMENDED)
mod("india_compliance.gst_india.utils", IC / "india_compliance/gst_india/utils", parse_datetime=parse_datetime, get_datetime=datetime.datetime.now)
mod("india_compliance.gst_india.doctype", IC / "india_compliance/gst_india/doctype")
mod("india_compliance.gst_india.doctype.gst_inward_supply", IC / "india_compliance/gst_india/doctype/gst_inward_supply")
mod("india_compliance.gst_india.doctype.gst_inward_supply.gst_inward_supply", create_inward_supply=None, get_inward_supply_filters=None)
# real get_inward_supply_filters via ast (needs add_days/add_years/get_gst_fy_start)
import ast
SRC = IC / "india_compliance/gst_india/doctype/gst_inward_supply/gst_inward_supply.py"
tree = ast.parse(open(SRC).read())
fn = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "get_inward_supply_filters")
def get_gst_fy_start(d):
    d = d.date() if isinstance(d, datetime.datetime) else d
    return datetime.date(d.year if d.month >= 4 else d.year - 1, 4, 1)
fns = {"get_gst_fy_start": get_gst_fy_start, "add_days": lambda d, n: d + datetime.timedelta(days=n),
       "add_years": lambda d, n: d.replace(year=d.year + n)}
exec(compile(ast.Module(body=[fn], type_ignores=[]), str(SRC), "exec"), fns)
mod("india_compliance.gst_india.utils.gstr_2", IC / "india_compliance/gst_india/utils/gstr_2")
g2a = importlib.import_module("india_compliance.gst_india.utils.gstr_2.gstr_2a")
g2b = importlib.import_module("india_compliance.gst_india.utils.gstr_2.gstr_2b")

def run(cls, data, period, gendt=None):
    out = {}
    for cat in cls.SECTIONS:
        rows = data.get(cat.lower())
        if not rows: continue
        g = cls("Company", "01AABCE2207R1Z5", period, cat, gendt)
        tx = g.get_all_transactions(copy.deepcopy(rows))
        out[cat] = [{"tx": t, "filters": fns["get_inward_supply_filters"](_dict(t))} for t in tx]
    return out

def enc(o):
    if isinstance(o, (datetime.datetime, datetime.date)): return o.isoformat(sep=" ") if isinstance(o, datetime.datetime) else o.isoformat()
    raise TypeError(type(o))

V = []
a = json.load(open(IC / "india_compliance/gst_india/data/test_gstr_2a.json"))
a2 = {(k if k not in ("cdn", "cdna") else {"cdn": "cdnr", "cdna": "cdnra"}[k]): v for k, v in a.items()}
V.append({"type": "2A", "period": a.get("fp"), "data": a2, "out": run(g2a.GSTR2a, a2, a.get("fp"))})
for f in ("test_gstr_2b_v3_0.json", "test_gstr_2b_v4_0.json"):
    b = json.load(open(IC / "india_compliance/gst_india/data" / f))["data"]
    V.append({"type": "2B", "period": b["rtnprd"], "gendt": b["gendt"], "data": b["docdata"], "out": run(g2b.GSTR2b, b["docdata"], b["rtnprd"], b["gendt"])})
# randomised variants of the 2B v4 and 2A fixtures: dates, flags, codes, amounts, missing keys
random.seed(3)
MON = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]
def rdate(): return f"{random.randint(1,28):02d}-{random.randint(1,12):02d}-{random.randint(2017,2026)}"
def mutate(o, kind):
    if isinstance(o, list): return [mutate(x, kind) for x in o for _ in range(random.randint(1, 2))]
    if not isinstance(o, dict): return o
    out = {}
    for k, v in o.items():
        if random.random() < 0.05 and k not in ("ctin", "inum", "nt_num", "docnum", "boenum", "itms", "items", "inv", "nt", "doclist", "boe"): continue
        if k in ("dt", "idt", "nt_dt", "docdt", "boedt", "irngendate", "supfildt", "oidt", "ontdt", "odocdt"): v = rdate()
        elif k in ("fldtr1", "dtcancel"): v = random.choice([None, f"{random.randint(1,28)}-{random.choice(MON)}-{random.randint(17,26)}"])
        elif k in ("flprdr1", "aspd"): v = f"{random.choice(MON)}-{random.randint(17,26)}"
        elif k in ("rev", "rchrg", "isamd", "cfs3b"): v = random.choice(["Y", "N"])
        elif k == "itcavl": v = random.choice(["Y", "N", "T"])
        elif k == "rsn": v = random.choice(["P", "C", None])
        elif k in ("diffprcnt", "diff_percent"): v = random.choice([1, 0.65, None])
        elif k in ("txval", "igst", "cgst", "sgst", "cess", "iamt", "camt", "samt", "csamt", "val", "amt_ded", "sup_val", "tx_val"): v = round(random.uniform(0, 99999), 2)
        elif k in ("typ",) and kind == "cdnr": v = random.choice(["C", "D"])
        elif k == "isd_docty": v = random.choice(["ISDC", "ISDI"] if kind == "2b" else ["ISDCN", "ISD"])
        elif k == "atyp": v = random.choice(["R", "N", "D"])
        else: v = mutate(v, "cdnr" if k in ("nt",) else kind)
        out[k] = v
    if random.random() < 0.3 and "diffprcnt" not in out and "inum" in out and kind == "2b": out["diffprcnt"] = 0.65
    return out
b4 = json.load(open(IC / "india_compliance/gst_india/data/test_gstr_2b_v4_0.json"))["data"]
for i in range(40):
    dd = {k: mutate(v, "2b") for k, v in b4["docdata"].items()}
    V.append({"type": "2B", "period": b4["rtnprd"], "gendt": rdate(), "data": dd, "out": run(g2b.GSTR2b, dd, b4["rtnprd"], None)})
    V[-1]["out"] = run(g2b.GSTR2b, dd, b4["rtnprd"], V[-1]["gendt"])
for i in range(40):
    da = {k: mutate(v, "2a") for k, v in a2.items() if isinstance(v, list)}
    V.append({"type": "2A", "period": a.get("fp"), "data": da, "out": run(g2a.GSTR2a, da, a.get("fp"))})
json.dump(V, open(ROOT / "test" / "gstr2-vectors.json", "w"), default=enc)
print([(v["type"], {k: len(x) for k, x in v["out"].items()}) for v in V])
