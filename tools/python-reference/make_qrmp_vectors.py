"""QRMP vectors: upstream GSTR1BooksData.process_for_quarterly on books data from the GSTR-1 books
vectors, for every month of a quarter, with a random set of already-filed (IFF) invoice keys."""
import json, os, pathlib, random, copy
HERE = pathlib.Path(__file__).resolve().parent; ROOT = HERE.parents[1]
src = open(HERE / "make_gstr1_books_vectors.py").read().split("random.seed(9)")[0]
g = {"__file__": str(HERE / "make_gstr1_books_vectors.py"), "__name__": "setup"}
exec(compile(src, "setup", "exec"), g)
books, _dict = g["books"], g["_dict"]
V = json.load(open(ROOT / "test" / "gstr1-books-vectors.json"))
random.seed(5); out = []
for v in V[:120]:
    month = random.choice([4, 5, 6, 7, 8, 9])
    data = copy.deepcopy(v["out"])
    keys = [k for sub in data.values() if isinstance(sub, dict) for k in sub]
    filed = set(random.sample(keys, k=min(len(keys), random.randint(0, 4))))
    m = books.GSTR1BooksData(_dict(filing_preference="Quarterly", company_gstin="24AAQCA8719H1ZC", year=2026))
    m.current_month = month
    m.get_already_filed_docs = lambda subs, filed=filed: filed
    m.process_for_quarterly(data)
    out.append({"month": month, "filed": sorted(filed), "data": v["out"], "out": data})
json.dump(out, open(ROOT / "test" / "qrmp-vectors.json", "w"))
print(len(out))
