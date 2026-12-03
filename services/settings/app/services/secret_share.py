"""Server-side consumer of secrets.archagentix.com shares.

The secrets SPA (``secrets/``) client-side-encrypts a secret with a random 256-bit
key that travels ONLY in the URL fragment, and stores the AES-GCM ciphertext in
the UN-namespaced Firestore collection ``secret_shares``. This module is the first
server-side consumer of that format: given the ``{shareId, keyMaterial}`` the
browser hands back after the consume handoff, it reads the ciphertext, decrypts it
with a faithful port of ``secrets/crypto.mjs`` (same b64url codec, AES-256-GCM, and
``keyCheck`` sentinel), and BURNS the share document so the plaintext is single-use.

Security notes:
- Only link-only (``kdf == "raw"``) shares are consumable here: the server holds no
  passphrase, so a ``pbkdf2`` share is rejected (the embedded flow forces link-only).
- The plaintext is never logged and never returned in any error.
- The collection is read WITHOUT the ``settings_service__`` namespace (the SPA writes
  it raw), so this uses the ``Db.get_raw``/``delete_raw`` escape hatch.
"""
from __future__ import annotations

import re

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

# Mirrors secrets/crypto.mjs exactly.
MAX_SECRET_BYTES = 1024
KEY_CHECK = "archagentix-send-v1"
TAG_BYTES = 16  # AES-GCM 128-bit tag, appended to the ciphertext by WebCrypto.
COLLECTION = "secret_shares"

# Fragment id is 20..64 url-safe chars; key material is non-empty url-safe. Both
# are validated before touching Firestore so a crafted id cannot be a path oddity.
_SHARE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{20,64}$")
_KEY_MATERIAL_RE = re.compile(r"^[A-Za-z0-9_-]{43,128}$")  # 32 raw bytes -> 43 b64url chars


class SecretShareError(RuntimeError):
    """A share could not be consumed: bad id, missing/burned doc, wrong key, a
    rejected KDF, or an oversized plaintext. The message never carries plaintext."""


# ---------------------------------------------------------------------------
# b64url codec (port of bytesToB64url / b64urlToBytes in crypto.mjs)
# ---------------------------------------------------------------------------
_ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
_B64U = {ch: i for i, ch in enumerate(_ALPHA)}


def b64url_to_bytes(text: str) -> bytes:
    out = bytearray()
    buffer = 0
    bits = 0
    for ch in text:
        v = _B64U.get(ch)
        if v is None:
            raise SecretShareError("bad base64url character")
        buffer = (buffer << 6) | v
        bits += 6
        if bits >= 8:
            bits -= 8
            out.append((buffer >> bits) & 0xFF)
    return bytes(out)


def _decrypt_block(b64url: str, key: bytes, iv: bytes) -> bytes:
    raw = b64url_to_bytes(b64url)
    if len(raw) < TAG_BYTES:
        raise SecretShareError("encrypted block is malformed")
    try:
        return AESGCM(key).decrypt(iv, raw, None)
    except Exception as exc:
        # GCM auth failure (wrong key) and malformed input both surface here.
        raise SecretShareError("decryption failed") from exc


def decrypt_share(doc: dict, key_material_b64url: str) -> str:
    """Decrypt a ``secret_shares`` document with raw key material (link-only).

    Verifies the ``keyCheck`` sentinel before returning the payload so a wrong key
    fails loudly, and bounds the plaintext to ``MAX_SECRET_BYTES``.
    """
    kdf = str(doc.get("kdf") or "")
    if kdf == "pbkdf2":
        raise SecretShareError("passphrase-protected shares cannot be consumed server-side")
    if kdf and kdf != "raw":
        raise SecretShareError("unsupported key derivation")

    key = b64url_to_bytes(key_material_b64url)
    if len(key) != 32:
        raise SecretShareError("key material is not 256 bits")

    iv = b64url_to_bytes(str(doc.get("iv") or ""))
    if len(iv) != 12:
        raise SecretShareError("invalid initialization vector")

    check = _decrypt_block(str(doc.get("keyCheck") or ""), key, iv).decode("utf-8", "replace")
    if check != KEY_CHECK:
        raise SecretShareError("key check mismatch")

    plaintext = _decrypt_block(str(doc.get("ciphertext") or ""), key, iv).decode("utf-8", "replace")
    if len(plaintext.encode("utf-8")) > MAX_SECRET_BYTES:
        raise SecretShareError("secret exceeds the maximum size")
    return plaintext


async def consume(db, share_id: str, key_material: str) -> str:  # type: ignore[no-untyped-def]
    """Read, decrypt, and BURN a secrets.archagentix.com share; return plaintext.

    The document is deleted only after a successful decrypt, so a rejected or
    malformed share stays intact (the link can still be opened by a human). A
    second use of the same link finds no document and fails.
    """
    if not _SHARE_ID_RE.match(share_id or ""):
        raise SecretShareError("invalid share id")
    if not _KEY_MATERIAL_RE.match(key_material or ""):
        raise SecretShareError("invalid key material")

    doc = await db.get_raw(COLLECTION, share_id)
    if not doc:
        raise SecretShareError("share not found or already consumed")

    plaintext = decrypt_share(doc, key_material)

    # Burn so the single-use link cannot be replayed.
    await db.delete_raw(COLLECTION, share_id)
    return plaintext
