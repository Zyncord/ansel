// e2e-test.js — End-to-End-Smoke-Test ohne Browser.
// Verwendet die gleichen Primitives wie renderer/crypto.js.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const nacl = require('tweetnacl');
const util = require('tweetnacl-util');

// global.window mocken, damit wordlist.js im Node-Kontext laeuft
global.window = {};
console.log('Loading wordlist...');
const wordlistSrc = fs.readFileSync(path.join(__dirname, 'renderer', 'wordlist.js'), 'utf8');
try {
  // eslint-disable-next-line no-eval
  eval(wordlistSrc);
} catch (e) {
  console.error('Wordlist eval failed:', e.message);
  process.exit(1);
}
const wordlist = global.window.anselWords;
console.log('Wordlist length:', wordlist && wordlist.length);
if (!Array.isArray(wordlist) || wordlist.length < 256) {
  console.error('FAIL: wordlist not found');
  process.exit(1);
}

function b64UrlEncode(u8) {
  return util.encodeBase64(u8)
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64UrlDecode(s) {
  let std = s.replace(/-/g, '+').replace(/_/g, '/');
  const rem = std.length % 4;
  if (rem === 1) throw new Error('invalid base64url length');
  if (rem > 0) std += '='.repeat(4 - rem);
  return util.decodeBase64(std);
}
function hmacSha256(key, data) {
  return new Uint8Array(crypto.createHmac('sha256', Buffer.from(key)).update(Buffer.from(data)).digest());
}
async function hkdf(salt, ikm, info, length) {
  const prk = hmacSha256(salt && salt.length ? salt : new Uint8Array(32), ikm);
  const out = new Uint8Array(length);
  let prev = new Uint8Array(0);
  let pos = 0;
  let counter = 1;
  while (pos < length) {
    const ctr = new Uint8Array([counter]);
    const input = Buffer.concat([Buffer.from(prev), Buffer.from(info), Buffer.from(ctr)]);
    const t = hmacSha256(prk, input);
    const take = Math.min(t.length, length - pos);
    out.set(t.subarray(0, take), pos);
    prev = t;
    pos += take;
    counter++;
    if (counter > 255) throw new Error('hkdf too many iterations');
  }
  return out;
}
const INFO_MNEMONIC_TO_SEED = new TextEncoder().encode('ansel-mnemonic-v1');
const INFO_ID_SIGN = new TextEncoder().encode('ansel-id-sign-v1');
const INFO_ID_ECDH = new TextEncoder().encode('ansel-id-ecdh-v1');
const INFO_DERIVE_ECDH = new TextEncoder().encode('ansel-derive-ecdh-v1');
const DM_INFO = new TextEncoder().encode('ansel-dm-v1');
const GRP_INFO = new TextEncoder().encode('ansel-grp-v1');

function generateMnemonic() {
  // 12 Woerter aus 676-Liste. 2 Bytes pro Wort (16 Bit), rejection-sampling
  // fuer exakte Gleichverteilung.
  const out = new Array(12);
  const max = Math.floor(65536 / wordlist.length) * wordlist.length;
  const buf = new Uint8Array(2);
  let i = 0;
  while (i < 12) {
    crypto.randomFillSync(buf);
    const v = (buf[0] << 8) | buf[1];
    if (v < max) {
      out[i++] = wordlist[v % wordlist.length];
    }
  }
  return out;
}
function isValidWord(w) {
  const lw = String(w || '').toLowerCase();
  for (let i = 0; i < wordlist.length; i++) {
    if (wordlist[i].toLowerCase() === lw) return true;
  }
  return false;
}
function normalizeMnemonic(m) {
  return String(m || '').toLowerCase().split(/[\s,]+/).filter(Boolean).map(w => w.trim()).join(' ');
}
async function mnemonicToSeed(mnemonic) {
  const norm = normalizeMnemonic(mnemonic);
  const words = norm.split(' ');
  if (words.length !== 12) throw new Error('mnemonic must be 12 words');
  for (const w of words) if (!isValidWord(w)) throw new Error('unknown word: ' + w);
  return hkdf(new Uint8Array(0), new TextEncoder().encode(norm), INFO_MNEMONIC_TO_SEED, 32);
}
async function deriveIdentity(seed) {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new Error('seed must be 32 bytes');
  const edSeed = await hkdf(new Uint8Array(0), seed, INFO_ID_SIGN, 32);
  const signKp = nacl.sign.keyPair.fromSeed(edSeed);
  const xSecret = await hkdf(new Uint8Array(0), seed, INFO_ID_ECDH, 32);
  const ecdhKp = nacl.box.keyPair.fromSecretKey(xSecret);
  return { signPub: signKp.publicKey, signSec: signKp.secretKey, ecdhPub: ecdhKp.publicKey, ecdhSec: ecdhKp.secretKey };
}
async function mnemonicToIdentity(mnemonic) {
  const seed = await mnemonicToSeed(mnemonic);
  return deriveIdentity(seed);
}
function pubKeyToAddress(signPub) {
  if (!(signPub instanceof Uint8Array) || signPub.length !== 32) throw new Error('signPub must be 32 bytes');
  return b64UrlEncode(signPub.subarray(0, 16));
}
function fullPubKeyToAddress(signPub) { return b64UrlEncode(signPub); }
function addressToFullPubKey(addr) {
  const b = b64UrlDecode(addr);
  if (b.length !== 32) throw new Error('full pubkey must be 32 bytes');
  return b;
}
function addressToPubKey(addr) {
  const b = b64UrlDecode(addr);
  if (b.length !== 16) throw new Error('address must be 16 bytes');
  return b;
}
function canonicalize(obj) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) return '[' + obj.map(canonicalize).join(',') + ']';
  const keys = Object.keys(obj).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalize(obj[k])).join(',') + '}';
}
function padPlaintext(text) {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length === 0) {
    const out = new Uint8Array(1 + 64);
    out[0] = 0;
    crypto.randomFillSync(out.subarray(1));
    return out;
  }
  const padLen = 64 - (bytes.length % 64);
  const total = padLen + bytes.length;
  const out = new Uint8Array(total);
  out[0] = padLen - 1;
  crypto.randomFillSync(out.subarray(1, padLen));
  out.set(bytes, padLen);
  return out;
}
function unpadPlaintext(bytes) {
  if (bytes.length < 1) throw new Error('padded text too short');
  const padLen = bytes[0] + 1;
  if (bytes.length < padLen) throw new Error('invalid padding');
  return new TextDecoder().decode(bytes.subarray(padLen));
}
async function deriveEcdhFromSignPub(signPub) {
  if (!(signPub instanceof Uint8Array) || signPub.length !== 32) throw new Error('signPub must be 32 bytes');
  const xSecret = hkdf(new Uint8Array(0), signPub, INFO_DERIVE_ECDH, 32);
  return nacl.box.keyPair.fromSecretKey(xSecret);
}
async function encryptDM(plaintext, recipientSignPub, recipientEcdhPub, myIdentity) {
  if (!(recipientSignPub instanceof Uint8Array) || recipientSignPub.length !== 32) {
    throw new Error('recipientSignPub must be 32 bytes');
  }
  if (!(recipientEcdhPub instanceof Uint8Array) || recipientEcdhPub.length !== 32) {
    throw new Error('recipientEcdhPub must be 32 bytes (X25519)');
  }
  const myAddr = pubKeyToAddress(myIdentity.signPub);
  const myFullSignPub = b64UrlEncode(myIdentity.signPub);
  const myFullEcdhPub = b64UrlEncode(myIdentity.ecdhPub);
  const eph = nacl.box.keyPair();
  const nonce = nacl.randomBytes(24);
  const padded = padPlaintext(plaintext);
  const ct = nacl.box(padded, nonce, recipientEcdhPub, eph.secretKey);
  const envelope = {
    v: 1, kind: 'dm', from: myAddr, seq: 0, ts: Date.now(),
    spk: myFullSignPub, epk: myFullEcdhPub,
    eph: b64UrlEncode(eph.publicKey),
    nonce: b64UrlEncode(nonce),
    ct: b64UrlEncode(ct)
  };
  const payload = new TextEncoder().encode(canonicalize(envelope));
  const sig = nacl.sign.detached(payload, myIdentity.signSec);
  envelope.sig = b64UrlEncode(sig);
  return envelope;
}
async function decryptDM(envelope, myIdentity) {
  if (envelope.v !== 1) throw new Error('unsupported envelope version');
  if (envelope.kind !== 'dm') throw new Error('not a DM envelope');
  let senderSignPub = null;
  if (typeof envelope.spk === 'string') {
    try { senderSignPub = b64UrlDecode(envelope.spk); } catch (_) {}
  }
  if (!(senderSignPub instanceof Uint8Array) || senderSignPub.length !== 32) throw new Error('sender sign-pubkey missing');
  const derivedAddr = pubKeyToAddress(senderSignPub);
  if (derivedAddr !== envelope.from) throw new Error('sender pubkey does not match address');
  let senderEcdhPub = null;
  if (typeof envelope.epk === 'string') {
    try {
      const dec = b64UrlDecode(envelope.epk);
      if (dec.length === 32) senderEcdhPub = dec;
    } catch (_) {}
  }
  if (!senderEcdhPub) {
    const kp = await deriveEcdhFromSignPub(senderSignPub);
    senderEcdhPub = kp.publicKey;
  }
  const { sig, ...withoutSig } = envelope;
  const payload = new TextEncoder().encode(canonicalize(withoutSig));
  const sigBytes = b64UrlDecode(sig);
  const ok = nacl.sign.detached.verify(payload, sigBytes, senderSignPub);
  if (!ok) throw new Error('signature invalid');
  const ct = b64UrlDecode(envelope.ct);
  const nonce = b64UrlDecode(envelope.nonce);
  const ephPub = b64UrlDecode(envelope.eph);
  const padded = nacl.box.open(ct, nonce, ephPub, myIdentity.ecdhSec);
  if (padded === null) throw new Error('AEAD decrypt failed');
  return unpadPlaintext(padded);
}
function randomGroupKey() { return nacl.randomBytes(32); }
function groupKeyToB64(k) { return b64UrlEncode(k); }
function groupKeyFromB64(s) {
  const b = b64UrlDecode(s);
  if (b.length !== 32) throw new Error('group key must be 32 bytes');
  return b;
}
function encodeInvite(groupId, groupKey) {
  return `ansel:group:${groupId}#${b64UrlEncode(groupKey)}`;
}
function decodeInvite(text) {
  const m = String(text || '').trim().match(/^ansel:group:([a-f0-9]{16,64})#([A-Za-z0-9_-]+)$/);
  if (!m) return null;
  return { groupId: m[1], groupKey: b64UrlDecode(m[2]) };
}

// ---- Tests ----
async function test1_mnemonicDeterministic() {
  const m = generateMnemonic();
  if (m.length !== 12) throw new Error('mnemonic length != 12');
  for (const w of m) if (!isValidWord(w)) throw new Error('invalid word in mnemonic: ' + w);
  const a = await mnemonicToIdentity(m.join(' '));
  const b = await mnemonicToIdentity(m.join(' '));
  if (b64UrlEncode(a.signPub) !== b64UrlEncode(b.signPub)) throw new Error('not deterministic');
  return 'OK (addr=' + pubKeyToAddress(a.signPub) + ')';
}
async function test2_dmRoundtrip() {
  const a = await mnemonicToIdentity(generateMnemonic().join(' '));
  const b = await mnemonicToIdentity(generateMnemonic().join(' '));
  const env = await encryptDM('hello b!', b.signPub, b.ecdhPub, a);
  const pt = await decryptDM(env, b);
  if (pt !== 'hello b!') throw new Error('roundtrip mismatch: ' + pt);
  const addrA = pubKeyToAddress(a.signPub);
  if (addrA !== env.from) throw new Error('envelope from mismatch');
  return 'OK (from=' + addrA + ')';
}
async function test3_tamperDetection() {
  const a = await mnemonicToIdentity(generateMnemonic().join(' '));
  const b = await mnemonicToIdentity(generateMnemonic().join(' '));
  const env = await encryptDM('geheim', b.signPub, b.ecdhPub, a);
  const bad = JSON.parse(JSON.stringify(env));
  bad.ct = 'A' + bad.ct.slice(1);
  let threw = false;
  try { await decryptDM(bad, b); } catch (_) { threw = true; }
  if (!threw) throw new Error('tampered envelope accepted!');
  return 'OK';
}
async function test4_wrongSenderPub() {
  const a = await mnemonicToIdentity(generateMnemonic().join(' '));
  const b = await mnemonicToIdentity(generateMnemonic().join(' '));
  const c = await mnemonicToIdentity(generateMnemonic().join(' '));
  // a sendet an b, aber b versucht mit c als Sender zu entschluesseln
  const env = await encryptDM('test', b.signPub, b.ecdhPub, a);
  const tampered = JSON.parse(JSON.stringify(env));
  tampered.spk = b64UrlEncode(c.signPub); // tausche spk aus
  let threw = false;
  try { await decryptDM(tampered, b); } catch (_) { threw = true; }
  if (!threw) throw new Error('wrong sender pubkey accepted!');
  return 'OK';
}
async function test5_groupRoundtrip() {
  const a = await mnemonicToIdentity(generateMnemonic().join(' '));
  const gk = randomGroupKey();
  const gid = crypto.randomBytes(16).toString('hex');
  // envelope zunaechst ohne sig bauen, dann signieren
  const draft = {
    v: 1, kind: 'grp', gid, from: pubKeyToAddress(a.signPub), seq: 1, ts: 1000,
    spk: b64UrlEncode(a.signPub), epk: b64UrlEncode(a.ecdhPub),
    nonce: b64UrlEncode(nacl.randomBytes(24))
  };
  const padded = padPlaintext('group hi');
  draft.ct = b64UrlEncode(nacl.secretbox(padded, b64UrlDecode(draft.nonce), gk));
  // Signiere ueber den Envelope OHNE sig
  const sigPayload = new TextEncoder().encode(canonicalize(draft));
  draft.sig = b64UrlEncode(nacl.sign.detached(sigPayload, a.signSec));
  // Verify
  const senderPub = b64UrlDecode(draft.spk);
  const derivedAddr = pubKeyToAddress(senderPub);
  if (derivedAddr !== draft.from) throw new Error('addr mismatch');
  const { sig, ...withoutSig } = draft;
  const verifyPayload = new TextEncoder().encode(canonicalize(withoutSig));
  const ok = nacl.sign.detached.verify(verifyPayload, b64UrlDecode(sig), senderPub);
  if (!ok) throw new Error('group sig invalid');
  const pt = unpadPlaintext(nacl.secretbox.open(b64UrlDecode(draft.ct), b64UrlDecode(draft.nonce), gk));
  if (pt !== 'group hi') throw new Error('group pt mismatch');
  return 'OK';
}
async function test6_inviteRoundtrip() {
  const gid = crypto.randomBytes(16).toString('hex');
  const gk = randomGroupKey();
  const inv = encodeInvite(gid, gk);
  const dec = decodeInvite(inv);
  if (dec.groupId !== gid) throw new Error('gid mismatch');
  if (b64UrlEncode(dec.groupKey) !== b64UrlEncode(gk)) throw new Error('gk mismatch');
  if (decodeInvite('garbage')) throw new Error('garbage accepted');
  if (decodeInvite('ansel:group:zz#xx')) throw new Error('bad gid accepted');
  return 'OK';
}
async function test7_addressProperties() {
  const a = await mnemonicToIdentity(generateMnemonic().join(' '));
  const addr = pubKeyToAddress(a.signPub);
  if (!/^[A-Za-z0-9_-]{22}$/.test(addr)) throw new Error('addr not 22 chars: ' + addr);
  const full = fullPubKeyToAddress(a.signPub);
  if (!/^[A-Za-z0-9_-]{43}$/.test(full)) throw new Error('full not 43 chars');
  // Roundtrip
  const back = addressToPubKey(addr);
  if (back.length !== 16) throw new Error('addressToPubKey wrong size');
  const fullBack = addressToFullPubKey(full);
  if (fullBack.length !== 32) throw new Error('addressToFullPubKey wrong size');
  return 'OK (addr=' + addr + ')';
}
async function test8_fingerprintDeterministic() {
  // Wir koennen die echte Web-Crypto-Funktion im Node nicht direkt nutzen,
  // aber wir replizieren die Logik und verifizieren die Eigenschaften:
  // gleicher signPub -> gleicher Fingerprint, anderer signPub -> anderer.
  const a = await mnemonicToIdentity(generateMnemonic().join(' '));
  const b = await mnemonicToIdentity(generateMnemonic().join(' '));
  const fp1 = sha256Hex(a.signPub);
  const fp2 = sha256Hex(a.signPub);   // zweiter Aufruf, gleicher Input
  const fp3 = sha256Hex(b.signPub);   // anderer Input
  if (fp1 !== fp2) throw new Error('fingerprint not deterministic: ' + fp1 + ' vs ' + fp2);
  if (fp1 === fp3) throw new Error('fingerprint collision: ' + fp1);
  // Format: 'sha256:' + 16 hex chars
  if (!/^sha256:[0-9a-f]{16}$/.test(fp1)) throw new Error('bad fingerprint format: ' + fp1);
  return 'OK (' + fp1 + ')';
}
function sha256Hex(u8) {
  // Replikation der Browser-Logik: SHA-256(signPub) -> erste 8 Bytes hex
  const d = crypto.createHash('sha256').update(Buffer.from(u8)).digest();
  return 'sha256:' + d.subarray(0, 8).toString('hex');
}

// ---- Vault tests (AES-256-GCM, mirroring renderer/crypto.js) ------------
const VAULT_MAGIC = Buffer.from('ansel-vault', 'utf8');
const VAULT_VERSION = 0x01;
const VAULT_AAD = Buffer.from('ansel-vault/v1', 'utf8');
const VAULT_SALT_LEN = 16;
const VAULT_NONCE_LEN = 12;
const VAULT_HEADER_LEN = VAULT_MAGIC.length + 1 + VAULT_SALT_LEN + VAULT_NONCE_LEN; // 11 + 1 + 16 + 12 = 40

function vaultEncrypt(key, plaintext) {
  const salt = crypto.randomBytes(VAULT_SALT_LEN);
  const nonce = crypto.randomBytes(VAULT_NONCE_LEN);
  const ct = crypto.createCipheriv('aes-256-gcm', Buffer.from(key), nonce);
  ct.setAAD(VAULT_AAD);
  const enc = Buffer.concat([ct.update(Buffer.from(plaintext)), ct.final()]);
  const tag = ct.getAuthTag();
  const out = Buffer.alloc(VAULT_HEADER_LEN + enc.length + tag.length);
  VAULT_MAGIC.copy(out, 0);
  out[VAULT_MAGIC.length] = VAULT_VERSION;
  salt.copy(out, VAULT_MAGIC.length + 1);
  nonce.copy(out, VAULT_MAGIC.length + 1 + VAULT_SALT_LEN);
  Buffer.concat([enc, tag]).copy(out, VAULT_HEADER_LEN);
  return out;
}

function vaultDecrypt(key, file) {
  if (file.length < VAULT_HEADER_LEN + 16) throw new Error('vault: too short');
  if (!file.subarray(0, VAULT_MAGIC.length).equals(VAULT_MAGIC)) throw new Error('vault: bad magic');
  if (file[VAULT_MAGIC.length] !== VAULT_VERSION) throw new Error('vault: bad version');
  const salt = file.subarray(VAULT_MAGIC.length + 1, VAULT_MAGIC.length + 1 + VAULT_SALT_LEN);
  const nonce = file.subarray(VAULT_MAGIC.length + 1 + VAULT_SALT_LEN, VAULT_HEADER_LEN);
  const tag = file.subarray(file.length - 16);
  const ct = file.subarray(VAULT_HEADER_LEN, file.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(key), nonce);
  decipher.setAAD(VAULT_AAD);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

function vaultKeyFromSeed(seed) {
  // Mirror renderer/crypto.js deriveVaultKey: HKDF-Extract(salt=zero32, IKM=seed)
  // then HKDF-Expand(info="ansel-vault-v1", length=32)
  const ikm = Buffer.from(seed);
  const prk = crypto.createHmac('sha256', Buffer.alloc(32)).update(ikm).digest();
  const info = Buffer.from('ansel-vault-v1', 'utf8');
  // T(1) = HMAC(PRK, info || 0x01)
  const t1 = crypto.createHmac('sha256', prk).update(Buffer.concat([info, Buffer.from([0x01])])).digest();
  return t1.subarray(0, 32);
}

async function test9_vaultRoundtrip() {
  const seed = crypto.randomBytes(32);
  const key = vaultKeyFromSeed(seed);
  const plain = Buffer.from(JSON.stringify({ chats: [], contacts: [], version: 1 }));
  const file = vaultEncrypt(key, plain);
  if (file.length <= plain.length) throw new Error('ciphertext not longer than plaintext');
  const dec = vaultDecrypt(key, file);
  if (!dec.equals(plain)) throw new Error('roundtrip mismatch');
  // Same key from same seed
  const key2 = vaultKeyFromSeed(seed);
  if (!Buffer.from(key).equals(key2)) throw new Error('vault key not deterministic');
  return 'OK (' + file.length + ' bytes)';
}

async function test10_vaultWrongKey() {
  const seed = crypto.randomBytes(32);
  const key = vaultKeyFromSeed(seed);
  const file = vaultEncrypt(key, Buffer.from('secret'));
  const wrongKey = vaultKeyFromSeed(crypto.randomBytes(32));
  let threw = false;
  try { vaultDecrypt(wrongKey, file); } catch (_) { threw = true; }
  if (!threw) throw new Error('wrong key accepted');
  return 'OK';
}

async function test11_vaultCorrupted() {
  const seed = crypto.randomBytes(32);
  const key = vaultKeyFromSeed(seed);
  const file = vaultEncrypt(key, Buffer.from('hello world'));
  // Flip a single byte in the ciphertext area
  const bad = Buffer.from(file);
  bad[bad.length - 5] ^= 0x01;
  let threw = false;
  try { vaultDecrypt(key, bad); } catch (_) { threw = true; }
  if (!threw) throw new Error('corrupted vault accepted');
  // Bad magic
  const badMagic = Buffer.from(bad);
  badMagic[0] = 0x00;
  threw = false;
  try { vaultDecrypt(key, badMagic); } catch (_) { threw = true; }
  if (!threw) throw new Error('bad magic accepted');
  return 'OK';
}

async function test12_vaultDeterministicKey() {
  const a = await mnemonicToSeed(generateMnemonic().join(' '));
  const b = await mnemonicToSeed(generateMnemonic().join(' '));
  // Same mnemonic, same key
  const m = generateMnemonic().join(' ');
  const k1 = vaultKeyFromSeed(await mnemonicToSeed(m));
  const k2 = vaultKeyFromSeed(await mnemonicToSeed(m));
  if (!Buffer.from(k1).equals(Buffer.from(k2))) throw new Error('vault key not deterministic across same mnemonic');
  // Different mnemonic, different key
  const m2 = generateMnemonic().join(' ');
  const k3 = vaultKeyFromSeed(await mnemonicToSeed(m2));
  if (Buffer.from(k1).equals(Buffer.from(k3))) throw new Error('vault key collision between different mnemonics');
  return 'OK';
}

(async () => {
  console.log('Starting tests...');
  const tests = [
    ['mnemonic deterministic', test1_mnemonicDeterministic],
    ['DM roundtrip', test2_dmRoundtrip],
    ['tamper detection', test3_tamperDetection],
    ['wrong sender pubkey', test4_wrongSenderPub],
    ['group roundtrip', test5_groupRoundtrip],
    ['invite encode/decode', test6_inviteRoundtrip],
    ['address properties', test7_addressProperties],
    ['fingerprint deterministic', test8_fingerprintDeterministic],
    ['vault roundtrip', test9_vaultRoundtrip],
    ['vault wrong key', test10_vaultWrongKey],
    ['vault corrupted', test11_vaultCorrupted],
    ['vault key deterministic', test12_vaultDeterministicKey]
  ];
  let pass = 0, fail = 0;
  for (const [name, fn] of tests) {
    try {
      console.log('  -> ' + name);
      const r = await fn();
      console.log('  ✓', name, r);
      pass++;
    } catch (e) {
      console.log('  ✗', name, e.message);
      fail++;
    }
  }
  console.log('---');
  console.log('PASS:', pass, 'FAIL:', fail);
  process.exit(fail > 0 ? 1 : 0);
})();
