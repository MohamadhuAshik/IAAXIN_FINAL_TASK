"""
Crypto vectors produced with UPSTREAM's own functions (india_compliance/gst_india/utils/cryptography.py:
aes_encrypt_data / aes_decrypt_data / hmac_sha256, extracted with ast and run with pycryptodome).
The Node port must encrypt to the same ciphertext (AES-256-ECB is deterministic) and decrypt it back.
Output: test/crypto-vectors.json
"""
import ast, json, os, pathlib, random, string, hmac
from base64 import b64decode, b64encode
from hashlib import sha256
from Crypto.Cipher import AES
from Crypto.Util.Padding import pad, unpad
ROOT = pathlib.Path(__file__).resolve().parents[2]
SRC = os.environ.get("IC_REPO", "../india-compliance") + "/india_compliance/gst_india/utils/cryptography.py"
tree = ast.parse(open(SRC).read())
want = {"aes_encrypt_data", "aes_decrypt_data", "hmac_sha256"}
mod = ast.Module(body=[n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name in want], type_ignores=[])
ns = {"AES": AES, "pad": pad, "unpad": unpad, "b64encode": b64encode, "b64decode": b64decode, "BS": 16, "hmac": hmac, "sha256": sha256}
exec(compile(mod, SRC, "exec"), ns)
random.seed(11)
out = []
for i in range(200):
    key = bytes(random.getrandbits(8) for _ in range(32))
    n = random.choice([0, 1, 15, 16, 17, 31, 32, 100, 1000, 5000])
    data = json.dumps({"i": i, "s": "".join(random.choice(string.printable) for _ in range(n)), "u": "₹ GST"}, ensure_ascii=False)
    enc = ns["aes_encrypt_data"](data, key)
    assert ns["aes_decrypt_data"](enc, key).decode() == data
    mac = ns["hmac_sha256"](b64encode(data.encode()), key)
    out.append({"key": b64encode(key).decode(), "data": data, "enc": enc, "hmac": mac})
json.dump(out, open(ROOT / "test" / "crypto-vectors.json", "w"))
print(len(out), "crypto vectors")
