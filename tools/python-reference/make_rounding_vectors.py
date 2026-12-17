"""
Rounding vectors: runs Frappe's real `_bankers_rounding_legacy` (extracted with ast from
frappe/utils/data.py) wrapped the way india-compliance's GSTTransactionData.rounded() does
(round the magnitude, then restore the sign). Output: test/rounding-vectors.json
Set FRAPPE_REPO to a frappe checkout (default ../frappe).
"""
import ast, json, math, os, pathlib, random
ROOT = pathlib.Path(__file__).resolve().parents[2]
SRC = os.environ.get("FRAPPE_REPO", "../frappe") + "/frappe/utils/data.py"
tree = ast.parse(open(SRC).read())
fn = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "_bankers_rounding_legacy")
ns = {"math": math}
exec(compile(ast.Module(body=[fn], type_ignores=[]), SRC, "exec"), ns)
legacy = ns["_bankers_rounding_legacy"]

def gst_rounded(value, precision=2):
    result = legacy(abs(value), precision)
    return -result if value < 0 and result else result

random.seed(7)
vals = [0.005, 0.015, 0.025, 1.005, 2.675, 0.456, 0.912, 0.125, 0.135, -1.005, -0.455, 1.0049999,
        118000.0, 0.0, 9.0, 7.6 * 0.06, 0.1 + 0.2, 1234.5678, 99.995, -99.995]
vals += [round(random.uniform(-100000, 100000), random.choice([2, 3, 4, 6])) for _ in range(3000)]
vals += [random.randint(0, 100000) / 1000 for _ in range(2000)]  # many exact .xx5 cases
out = []
for v in vals:
    for p in (2, 3):
        out.append([v, p, gst_rounded(v, p)])
json.dump(out, open(ROOT / "test" / "rounding-vectors.json", "w"))
print(len(out), "rounding vectors")

# Python sum() (Neumaier-compensated in 3.12+) vectors
S = []
for _ in range(3000):
    xs = [random.choice([round(random.uniform(-1e6, 1e6), random.choice([2, 3, 6])), 0.1, 0.2, 0.3, 1e16, -1e16, 1.0]) for _ in range(random.randint(0, 12))]
    S.append([xs, sum(xs)])
json.dump(S, open(ROOT / "test" / "pysum-vectors.json", "w"))
print(len(S), "sum vectors")

R = []
for _ in range(4000):
    x = random.choice([round(random.uniform(-1e5, 1e5), random.choice([2, 3, 4, 6])), random.randint(-4000, 4000) / 8, random.randint(-99999, 99999) / 1000])
    nd = random.choice([0, 1, 2, 3])
    R.append([x, nd, round(x, nd)])
R += [[0.125, 2, round(0.125, 2)], [0.375, 2, round(0.375, 2)], [2.675, 2, round(2.675, 2)], [-0.125, 2, round(-0.125, 2)], [2.5, 0, round(2.5)], [3.5, 0, round(3.5)]]
json.dump(R, open(ROOT / "test" / "pyround-vectors.json", "w"))
print(len(R), "round vectors")
