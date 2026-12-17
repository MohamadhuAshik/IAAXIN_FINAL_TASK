import os, pathlib
ROOT = pathlib.Path(__file__).resolve().parents[2]  # package root
import stubs, json, re, sys
import os
sys.path.insert(0, os.environ.get("IC_REPO", "../india-compliance") + "")
import importlib.util
spec = importlib.util.spec_from_file_location("c", os.environ.get("IC_REPO", "../india-compliance") + "/india_compliance/gst_india/constants/__init__.py")
c = importlib.util.module_from_spec(spec); spec.loader.exec_module(c)
out = {}
for k, v in vars(c).items():
    if not k.isupper(): continue
    if isinstance(v, re.Pattern): out[k] = {"__regex__": v.pattern}
    elif isinstance(v, (set, frozenset)): out[k] = sorted(v, key=str)
    elif hasattr(v, "isoformat"): out[k] = v.isoformat()
    else:
        try: json.dumps(v); out[k] = v
        except TypeError:
            if isinstance(v, dict): out[k] = {kk: ({"__regex__": vv.pattern} if isinstance(vv, re.Pattern) else vv) for kk, vv in v.items()}
            else: print("skip", k, type(v), file=sys.stderr)
json.dump(out, open(ROOT / "src" / "constants" / "upstream.json","w"), indent=1, ensure_ascii=False)
print(len(out), "constants")
