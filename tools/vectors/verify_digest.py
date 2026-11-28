"""Independent recomputation of the Passround operation digest (T-001).

Pure Python: its own Keccak-f[1600] and its own ABI word encoding, sharing no code with the
TypeScript (viem) or Solidity implementations. Usage: python -I verify_digest.py <vectors.json>
Exit code 0 only if every valid vector matches byte-for-byte and every invalid vector fails.
"""

import json
import sys

RC = [
    0x0000000000000001, 0x0000000000008082, 0x800000000000808A, 0x8000000080008000,
    0x000000000000808B, 0x0000000080000001, 0x8000000080008081, 0x8000000000008009,
    0x000000000000008A, 0x0000000000000088, 0x0000000080008009, 0x000000008000000A,
    0x000000008000808B, 0x800000000000008B, 0x8000000000008089, 0x8000000000008003,
    0x8000000000008002, 0x8000000000000080, 0x000000000000800A, 0x800000008000000A,
    0x8000000080008081, 0x8000000000008080, 0x0000000080000001, 0x8000000080008008,
]
ROT = [[0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61], [28, 55, 25, 21, 56], [27, 20, 39, 8, 14]]
M64 = (1 << 64) - 1


def _rol(v, n):
    return ((v << n) | (v >> (64 - n))) & M64 if n else v


def _keccak_f(a):
    for rc in RC:
        c = [a[x][0] ^ a[x][1] ^ a[x][2] ^ a[x][3] ^ a[x][4] for x in range(5)]
        d = [c[(x - 1) % 5] ^ _rol(c[(x + 1) % 5], 1) for x in range(5)]
        a = [[a[x][y] ^ d[x] for y in range(5)] for x in range(5)]
        b = [[0] * 5 for _ in range(5)]
        for x in range(5):
            for y in range(5):
                b[y][(2 * x + 3 * y) % 5] = _rol(a[x][y], ROT[x][y])
        a = [[b[x][y] ^ ((~b[(x + 1) % 5][y]) & b[(x + 2) % 5][y]) for y in range(5)] for x in range(5)]
        a[0][0] ^= rc
    return a


def keccak256(data: bytes) -> bytes:
    rate = 136
    msg = bytearray(data) + b"\x01"
    while len(msg) % rate:
        msg.append(0)
    msg[-1] |= 0x80
    a = [[0] * 5 for _ in range(5)]
    for off in range(0, len(msg), rate):
        block = msg[off:off + rate]
        for i in range(rate // 8):
            x, y = i % 5, i // 5
            a[x][y] ^= int.from_bytes(block[8 * i:8 * i + 8], "little")
        a = _keccak_f(a)
    out = b""
    for i in range(4):
        out += a[i % 5][i // 5].to_bytes(8, "little")
    return out


def _hex(s):
    assert s.startswith("0x")
    return bytes.fromhex(s[2:])


def word_uint(v, bits):
    v = int(v)
    if v < 0 or v >= (1 << bits):
        raise ValueError(f"uint{bits} out of range")
    return v.to_bytes(32, "big")


def word_addr(s):
    b = _hex(s)
    if len(b) != 20:
        raise ValueError("address must be 20 bytes")
    return b"\x00" * 12 + b


def word_bytes(s, n):
    b = _hex(s)
    if len(b) != n:
        raise ValueError(f"bytes{n} length")
    return b + b"\x00" * (32 - n)


CHANNELS = {"0x54473031", "0x494d3031"}


def encode(type_string, t):
    if int(t["version"]) != 1:
        raise ValueError("unsupported version")
    if int(t["mode"]) not in (0, 1):
        raise ValueError("unsupported mode")
    if t["channelCode"].lower() not in CHANNELS:
        raise ValueError("unknown channel code")
    typehash = keccak256(type_string.encode("ascii"))
    words = [
        typehash,
        word_uint(t["version"], 32),
        word_uint(t["chainId"], 256),
        word_addr(t["vault"]),
        word_addr(t["bindingRegistry"]),
        word_bytes(t["tenantCommitment"], 32),
        word_bytes(t["adapterAccountCommitment"], 32),
        word_bytes(t["channelCode"], 4),
        word_bytes(t["conversationHash"], 32),
        word_bytes(t["sourceMessageIdHash"], 32),
        word_addr(t["sender"]),
        word_bytes(t["recipientCommitment"], 32),
        word_uint(t["recipientMappingVersion"], 64),
        word_addr(t["recipient"]),
        word_addr(t["asset"]),
        word_uint(t["amount"], 96),
        word_bytes(t["purposeDigest"], 32),
        word_uint(t["mode"], 8),
        word_uint(t["expiresAt"], 64),
        word_bytes(t["nonce"], 32),
        word_bytes(t["policyDigest"], 32),
    ]
    return typehash, b"".join(words)


def main(path):
    v = json.load(open(path, encoding="utf-8"))
    failures = 0
    if keccak256(b"").hex() != "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470":
        print("FAIL keccak self-test")
        return 1
    th = keccak256(v["typeString"].encode("ascii"))
    if "0x" + th.hex() != v["typehash"]:
        print("FAIL typehash")
        failures += 1
    by_name = {}
    for c in v["valid"]:
        _, enc = encode(v["typeString"], c["terms"])
        digest = "0x" + keccak256(enc).hex()
        ok = ("0x" + enc.hex()) == c["abiEncoded"] and digest == c["operationDigest"]
        print(("PASS" if ok else "FAIL") + f" valid {c['name']} {digest}")
        failures += 0 if ok else 1
        by_name[c["name"]] = c
    for c in v["invalid"]:
        base = by_name[c["base"]]
        terms = dict(base["terms"], **c["patch"])
        try:
            _, enc = encode(v["typeString"], terms)
            digest = "0x" + keccak256(enc).hex()
            ok = c["expect"] == "DIGEST_MISMATCH" and digest != base["operationDigest"]
        except ValueError:
            ok = c["expect"] == "REJECT"
        print(("PASS" if ok else "FAIL") + f" invalid {c['name']} expect={c['expect']}")
        failures += 0 if ok else 1
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
