"""Filed GSTR-1 summary vectors: upstream sections/summary.py to_canonical + to_overview on random RETSUM data."""
import json, os, pathlib, random, sys, importlib
HERE = pathlib.Path(__file__).resolve().parent; ROOT = HERE.parents[1]
src = open(HERE / "make_gstr1_vectors.py").read().split("random.seed(5)")[0]
g = {"__file__": str(HERE / "make_gstr1_vectors.py"), "__name__": "setup"}
exec(compile(src, "setup", "exec"), g)
S = importlib.import_module("india_compliance.gst_india.utils.gstr_1.sections.summary")
random.seed(23)
codes = list(S.SECTION_NAMES.keys())
def amt(): return random.choice([0, None, round(random.uniform(0, 99999), 2)])
V = []
for _ in range(300):
    entries = []
    for code in random.sample(codes, random.randint(1, 15)):
        e = {"sec_nm": code, "ttl_rec": random.choice([0, 1, 5, None]), "ttl_val": amt(), "ttl_igst": amt(), "ttl_cgst": amt(), "ttl_sgst": amt(), "ttl_cess": amt(), "ttl_tax": amt(), "chksum": "x"}
        if random.random() < .3: e.update({"act_val": amt(), "act_igst": amt(), "act_tax": amt()})
        if code == "DOC_ISSUE": e.update({"net_doc_issued": random.randint(0, 50), "ttl_doc_issued": random.randint(0, 60), "ttl_doc_cancelled": random.randint(0, 5)})
        if code == "NIL": e.update({k: amt() for k in S.NIL_AMOUNTS})
        if code in S.SUBSECTION_NAMES and random.random() < .85:
            e["sub_sections"] = [{"typ": t, "ttl_rec": random.randint(0, 3), "ttl_val": amt(), "ttl_igst": amt(), "ttl_tax": amt()} for t in random.sample(list(S.SUBSECTION_NAMES[code]), random.randint(1, len(S.SUBSECTION_NAMES[code])))]
        entries.append(e)
    can = S.to_canonical(json.loads(json.dumps(entries)))
    overview = S.to_overview(list(can.get("summary", {}).values()))
    V.append({"entries": entries, "canonical": can, "overview": overview})
json.dump(V, open(ROOT / "test" / "retsum-vectors.json", "w"))
print(len(V), sum(1 for v in V if v["overview"]))
