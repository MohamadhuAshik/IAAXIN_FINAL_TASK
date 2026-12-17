"""RapidFuzz (C++ build, as used by upstream at runtime) vectors for test/fuzz.test.js."""
import json, pathlib, random
from rapidfuzz import fuzz, process
ROOT = pathlib.Path(__file__).resolve().parents[2]
random.seed(13)
ALPH = "ABCDEFGHIJ0123456789"
def rnd(): return "".join(random.choice(ALPH + "  ") for _ in range(random.randint(0, 14))).strip()
def variant(s):
    ops = random.randint(0, 3); l = list(s)
    for _ in range(ops):
        r = random.random()
        if r < .3 and l: l.pop(random.randrange(len(l)))
        elif r < .6: l.insert(random.randint(0, len(l)), random.choice(ALPH + " "))
        elif l: l[random.randrange(len(l))] = random.choice(ALPH)
    if random.random() < .2: return "".join(l) + " " + rnd()
    if random.random() < .2: return rnd() + "".join(l)
    return "".join(l)
pairs = [("INV 1", "INV1"), ("SINV 00123", "123"), ("A B C", "C B A"), ("", ""), ("", "X"), ("123", "0123"), ("12", "12345678901234567890")]
for _ in range(6000):
    s = rnd(); pairs.append((s, variant(s)))
out = [[a, b, fuzz.ratio(a, b), fuzz.partial_ratio(a, b), fuzz.token_sort_ratio(a, b), fuzz.token_set_ratio(a, b),
         fuzz.partial_token_ratio(a, b), fuzz.WRatio(a, b), process.extractOne(a, [b])[1]] for a, b in pairs]
json.dump(out, open(ROOT / "test" / "fuzz-vectors.json", "w"))
print(len(out))
