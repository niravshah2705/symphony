import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { consume, decryptShare, type ShareDoc, type ShareStore } from '../src/clients/secretShare.ts';

// Mirrors secrets/crypto.mjs's encryptShare so the test drives the consumer with a
// payload the browser would actually have written. Non-secret dummy material.
const subtle = (webcrypto as unknown as Crypto).subtle;
const KEY_CHECK = 'archagentix-send-v1';
const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url');

async function encryptShare(plaintext: string, opts: { kdf?: string; salt?: string } = {}): Promise<{ doc: ShareDoc; keyMaterial: string }> {
  const keyMaterial = webcrypto.getRandomValues(new Uint8Array(32));
  const key = await subtle.importKey('raw', keyMaterial, 'AES-GCM', false, ['encrypt']);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const enc = async (s: string) => b64url(new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv } as AesGcmParams, key, new TextEncoder().encode(s))));
  return {
    doc: { ciphertext: await enc(plaintext), keyCheck: await enc(KEY_CHECK), iv: b64url(iv), kdf: opts.kdf ?? 'raw', salt: opts.salt ?? null },
    keyMaterial: b64url(keyMaterial),
  };
}

function store(doc: ShareDoc | undefined): ShareStore & { burned: string[] } {
  const burned: string[] = [];
  return {
    burned,
    read: async () => doc,
    burn: async (id) => {
      burned.push(id);
    },
  };
}

const id = 'abcdefghij_klmnopqrst012345';

test('consume decrypts a raw share and burns it', async () => {
  const { doc, keyMaterial } = await encryptShare('pt-secret-token');
  const s = store(doc);
  assert.equal(await consume(id, keyMaterial, s), 'pt-secret-token');
  assert.deepEqual(s.burned, [id]);
});

test('a wrong key material fails the keyCheck and never burns', async () => {
  const { doc } = await encryptShare('pt-secret-token');
  const wrong = b64url(webcrypto.getRandomValues(new Uint8Array(32)));
  const s = store(doc);
  await assert.rejects(() => consume(id, wrong, s));
  assert.deepEqual(s.burned, []);
});

test('tampered ciphertext is rejected by GCM auth', async () => {
  const { doc, keyMaterial } = await encryptShare('pt-secret-token');
  const flipped = doc.ciphertext.slice(0, -2) + (doc.ciphertext.endsWith('A') ? 'B' : 'A');
  await assert.rejects(() => consume(id, keyMaterial, store({ ...doc, ciphertext: flipped })));
});

test('a pbkdf2 share is refused (no server passphrase) and not burned', async () => {
  const { doc, keyMaterial } = await encryptShare('pt-secret-token', { kdf: 'pbkdf2', salt: 'abc' });
  const s = store(doc);
  await assert.rejects(() => consume(id, keyMaterial, s));
  assert.deepEqual(s.burned, []);
});

test('a missing or already-burned share reads as a dead link', async () => {
  const s = store(undefined);
  await assert.rejects(() => consume(id, b64url(webcrypto.getRandomValues(new Uint8Array(32))), s), /dead/);
});

test('a malformed share id never touches the store', async () => {
  await assert.rejects(() => consume('short', 'anything', store(undefined)), /malformed/);
});

test('decryptShare enforces the 256-bit key length', async () => {
  const { doc } = await encryptShare('x');
  await assert.rejects(() => decryptShare(doc, b64url(webcrypto.getRandomValues(new Uint8Array(16)))), /256-bit/);
});
