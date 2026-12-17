"""ITC claim period vectors: upstream _calculate_itc_claim_period (+ helpers) from utils/itc_claim.py via ast."""
import ast, datetime, json, os, pathlib, random
HERE = pathlib.Path(__file__).resolve().parent; ROOT = HERE.parents[1]
SRC = pathlib.Path(os.environ.get("IC_REPO", "../india-compliance")) / "india_compliance/gst_india/utils/itc_claim.py"
t = ast.parse(open(SRC).read())
want = {"_calculate_itc_claim_period", "format_period", "period_sort_key", "_max_period", "_get_section_16_4_deadline"}
ns = {"datetime": datetime, "ITC_CLAIM_PERIOD_DEFERRED": "Deferred", "getdate": lambda d: d if isinstance(d, datetime.date) else datetime.date.fromisoformat(str(d)[:10])}
exec(compile(ast.Module(body=[n for n in t.body if isinstance(n, ast.FunctionDef) and n.name in want], type_ignores=[]), str(SRC), "exec"), ns)
class D(dict):
    __getattr__ = dict.get
random.seed(77); V = []
def per(): return f"{random.randint(1,12):02d}{random.choice([2025, 2026, 2027])}"
for _ in range(3000):
    pd = datetime.date(random.choice([2025, 2026]), random.randint(1, 12), random.randint(1, 28))
    doc = D(posting_date=pd, itc_claim_period=random.choice([None, per(), "Deferred"]))
    inward = random.choice([None, D(ims_action=random.choice([None, "Accepted", "Rejected", "Pending", "No Action"]), return_period_2b=random.choice([None, "", per()]))])
    filed = set(random.sample([per() for _ in range(6)], k=random.randint(0, 4)))
    if doc.itc_claim_period and random.random() < .3: filed.add(doc.itc_claim_period)
    act = random.choice([None, None, "Accepted", "Rejected", "Pending"]); ims_period = random.choice([None, per()])
    out = ns["_calculate_itc_claim_period"](doc, inward, filed, act, ims_period)
    V.append({"doc": {"posting_date": pd.isoformat(), "itc_claim_period": doc.itc_claim_period}, "inward": dict(inward) if inward else None,
              "filed": sorted(filed), "action": act, "ims_period": ims_period, "out": out, "deadline": ns["_get_section_16_4_deadline"](pd)})
json.dump(V, open(ROOT / "test" / "itc-vectors.json", "w"))
print(len(V))
