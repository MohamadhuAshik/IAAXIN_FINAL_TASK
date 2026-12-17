"""Dump india_compliance/gst_returns/fields/gstr1.py (pure, no frappe) to src/gstr1/fields.json."""
import importlib.util, json, os, pathlib, enum
ROOT = pathlib.Path(__file__).resolve().parents[2]
SRC = os.environ.get("IC_REPO", "../india-compliance") + "/india_compliance/gst_returns/fields/gstr1.py"
spec = importlib.util.spec_from_file_location("gstr1fields", SRC)
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
out = {}
for name, obj in vars(m).items():
    if name.startswith("_") or not isinstance(obj, type) or obj.__module__ != m.__name__:
        continue
    if issubclass(obj, enum.Enum):
        out[name] = {e.name: e.value for e in obj}
    else:
        out[name] = {k: v for k, v in vars(obj).items() if k.isupper() and isinstance(v, (str, int, float))}
for name, obj in vars(m).items():  # module-level mappings
    if name.isupper() and isinstance(obj, (dict, list, tuple, set)):
        def conv(x):
            if isinstance(x, enum.Enum): return x.value
            if isinstance(x, dict): return {str(conv(k)): conv(v) for k, v in x.items()}
            if isinstance(x, (list, tuple, set)): return [conv(v) for v in x]
            return x
        out[name] = conv(obj)
json.dump(out, open(ROOT / "src" / "gstr1" / "fields.json", "w"), indent=1, ensure_ascii=False)
print(list(out))
