import { webcrypto } from 'node:crypto';
import { Firestore } from '@google-cloud/firestore';
import { GoogleAuth } from 'google-auth-library';
import { config } from '../config.ts';

// Consumes a secrets.archagentix.com drop-box share: read the AES-256-GCM
// ciphertext straight out of Firestore, decrypt the one-time key the browser
// handed us over postMessage, then delete the document so it cannot be replayed.
//
// fleet-local is a separate npm workspace that builds in isolation (tsconfig
// rootDir=src, no import reaches out of fleet-local/), so the handful of AES-GCM
// + base64url helpers it needs are re-declared here rather than imported from
// ../../../../secrets/crypto.mjs. These constants MUST stay byte-identical to
// that browser module: same sentinel, same keyCheck-then-ciphertext order, same
// base64url alphabet (Node's Buffer 'base64url' is the RFC 4648 §5 mapping that
// crypto.mjs's ALPHA table produces). A drift here fails every consume loudly via
// the GCM auth check, never silently.

const KEY_CHECK = 'archagentix-send-v1';
const MAX_SECRET_BYTES = 1024;
const subtle = (webcrypto as unknown as Crypto).subtle;

const SHARE_ID_RE = /^[A-Za-z0-9_-]{20,64}$/;

export interface ShareDoc {
  ciphertext: string;
  keyCheck: string;
  iv: string;
  kdf: string;
  salt: string | null;
}

// The Firestore document is fetched and removed through this seam so a test can
// exercise decrypt + replay-rejection with no cluster and no network.
export interface ShareStore {
  read(id: string): Promise<ShareDoc | undefined>;
  burn(id: string): Promise<void>;
}

function b64urlToBytes(str: string): Uint8Array<ArrayBuffer> {
  const buf = Buffer.from(str, 'base64url');
  const out = new Uint8Array(buf.byteLength);
  out.set(buf);
  return out;
}

async function decryptBlock(b64url: string, key: CryptoKey, iv: Uint8Array<ArrayBuffer>): Promise<string> {
  const buf = await subtle.decrypt({ name: 'AES-GCM', iv } as AesGcmParams, key, b64urlToBytes(b64url));
  return new TextDecoder().decode(buf);
}

// Decrypt + verify a share payload against its fragment key material. Rejects
// passphrase-protected shares outright (the server holds no passphrase, so a
// pbkdf2 share would strand the credential) and any ciphertext the keyCheck block
// does not authenticate (wrong key, tampered bytes, cross-provider confusion).
export async function decryptShare(doc: ShareDoc, keyMaterialB64url: string): Promise<string> {
  if (doc.kdf !== 'raw') {
    throw new Error('this credential requires a passphrase the platform cannot supply');
  }
  const keyMaterial = b64urlToBytes(keyMaterialB64url);
  if (keyMaterial.length !== 32) {
    throw new Error('credential key material is not a 256-bit key');
  }
  const key = await subtle.importKey('raw', keyMaterial, 'AES-GCM', false, ['decrypt']);
  const check = await decryptBlock(doc.keyCheck, key, b64urlToBytes(doc.iv));
  if (check !== KEY_CHECK) throw new Error('key check mismatch');
  const plaintext = await decryptBlock(doc.ciphertext, key, b64urlToBytes(doc.iv));
  if (Buffer.byteLength(plaintext, 'utf8') > MAX_SECRET_BYTES) {
    throw new Error('credential is larger than the drop-box limit');
  }
  return plaintext;
}

let client: Firestore | undefined;
async function firestore(): Promise<Firestore> {
  if (!client) {
    if (!config.secretsFirestoreProject) {
      throw new Error('secure-token collection is not configured (set SECRETS_FIRESTORE_PROJECT)');
    }
    // Resolve ADC (or fail) through an awaited call BEFORE constructing the client:
    // a Firestore built without credentials rejects inside google-gax's background
    // gRPC stub creation, outside any awaited chain — an unhandledRejection that
    // kills the process. Checking here turns a misconfigured deployment into a
    // clean 422 on the consume request.
    try {
      const authClient = await new GoogleAuth({
        projectId: config.secretsFirestoreProject,
        scopes: ['https://www.googleapis.com/auth/datastore'],
      }).getClient();
      await authClient.getAccessToken();
    } catch {
      throw new Error('the platform has no Google credentials to read the drop-box — attach a workload identity or leave SECRETS_FIRESTORE_PROJECT unset');
    }
    client = new Firestore({ projectId: config.secretsFirestoreProject, maximumDocumentsPerGet: 5000 });
  }
  return client;
}

function defaultStore(): ShareStore {
  return {
    async read(id) {
      const snap = await (await firestore()).collection(config.secretsShareCollection).doc(id).get();
      return snap.exists ? (snap.data() as ShareDoc) : undefined;
    },
    async burn(id) {
      await (await firestore()).collection(config.secretsShareCollection).doc(id).delete();
    },
  };
}

// Read → decrypt → burn. Returns the plaintext, which the caller writes straight
// into the org Secret and never logs or echoes. A miss (expired, already burned,
// never existed) and a decrypt failure surface identically so nothing leaks which
// shares ever existed.
export async function consume(shareId: string, keyMaterial: string, store: ShareStore = defaultStore()): Promise<string> {
  if (!SHARE_ID_RE.test(shareId)) throw new Error('malformed share id');
  const doc = await store.read(shareId);
  if (!doc) throw new Error('this link is dead: the credential expired, was already used, or never existed');
  const plaintext = await decryptShare(doc, keyMaterial);
  await store.burn(shareId);
  return plaintext;
}
