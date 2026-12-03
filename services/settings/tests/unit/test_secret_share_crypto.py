"""Faithfulness of the Python port of secrets/crypto.mjs.

The vector below was produced by the BROWSER crypto (node running
secrets/crypto.mjs's encryptShare/importAesKey) — not by this Python code — so a
pass proves the server can decrypt a real secrets.archagentix.com share: same
b64url codec, same AES-256-GCM, same keyCheck sentinel. Covers the reject paths
too: wrong key, passphrase (pbkdf2) shares, a tampered keyCheck, and bad input.
"""
from __future__ import annotations

import pytest

from app.services import secret_share

# Captured from secrets/crypto.mjs (raw KDF, link-only), plaintext includes
# non-ASCII + a newline to exercise UTF-8 round-tripping.
VECTOR = {
    "key_material": "98yCUwt4BFRJnAR_VvnTjBcAFOxniuvVNqbyfCOBrrI",
    "iv": "ERqqsC97cWEdCaP3",
    "keyCheck": "dO1lujYgecwRtIHFg9MHDsXHiLF4Zskdlc4B_ij5TSLMutk",
    "ciphertext": "Zesrg2cjedBIrZic3nXNqV5yBdmewfvcpk0NXgK4K_3q-SpYwZ_GecA",
    "kdf": "raw",
    "salt": None,
}
PLAINTEXT = "pt-Q0der-pat.äöü\nline2"


def _doc(**over):
    doc = dict(VECTOR)
    doc.pop("key_material")
    doc.pop("plaintext", None)
    doc.update(over)
    return doc


def test_decrypts_a_real_browser_share_vector():
    assert secret_share.decrypt_share(_doc(), VECTOR["key_material"]) == PLAINTEXT


def test_b64url_codec_roundtrips_js_alphabet():
    # The JS alphabet maps 62->'-' and 63->'_'; verify against a known encoding.
    raw = secret_share.b64url_to_bytes(VECTOR["key_material"])
    assert len(raw) == 32
    assert secret_share.b64url_to_bytes("ERqqsC97cWEdCaP3") == bytes.fromhex(
        "111aaab02f7b71611d09a3f7"
    )


def test_wrong_key_material_fails():
    # A different, valid 32-byte key: GCM auth on the keyCheck block must fail.
    wrong = "000000000000000000000000000000000000000000A"  # 43 url-safe chars
    with pytest.raises(secret_share.SecretShareError):
        secret_share.decrypt_share(_doc(), wrong)


def test_pbkdf2_share_is_rejected_server_side():
    with pytest.raises(secret_share.SecretShareError):
        secret_share.decrypt_share(_doc(kdf="pbkdf2", salt="Qo6fAzYmnv4Me3OMu3Gz7Q"), VECTOR["key_material"])


def test_tampered_keycheck_is_rejected():
    with pytest.raises(secret_share.SecretShareError):
        secret_share.decrypt_share(_doc(keyCheck="AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"), VECTOR["key_material"])


def test_bad_key_material_length_is_rejected():
    with pytest.raises(secret_share.SecretShareError):
        secret_share.decrypt_share(_doc(), "short")
