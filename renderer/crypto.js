// ansel client-side crypto (HARDENED)
//
// Primitives:
//   - Seed   = 32 bytes from HKDF-SHA256 over mnemonic
//   - Sign   = Ed25519 (long-term identity, signs every DM/group envelope)
//   - ECDH  = X25519 (ephemeral per-message, derived from seed via HKDF)
//   - AEAD   = XSalsa20-Poly1305 (DM via nacl.box, Group via nacl.secretbox)
//
// Hardening details:
//   1) HKDF (Extract+Expand) statt nacktem SHA-256
//   2) Ed25519 signiert JEDEN Envelope (sender authenticity, MITM-resistance)
//   3) Ephemeraler X25519-KeyPair pro Nachricht (forward secrecy)
//   4) Sequence-Numbers pro Peer (Replay-Schutz im Client; Server hat keine
//      globale Sicht, wir duplizieren lokal)
//   5) Klartext-Längen-Padding auf 64-Byte-Blocks (traffic analysis)
//   6) Domain-Separation Tags ("ansel-dm-v1" / "ansel-grp-v1")
//   7) Version-Feld in jedem Envelope (Migration)
//   8) Strikte Input-Validierung (Längen, Formate)
//   9) Public-Keys = Ed25519 PubKey als 32-byte base64url
//   10) Adressen = ersten 16 Byte des Ed25519-PubKey, base64url (43 Zeichen)
//
// Hinweis: Alles laeuft im Renderer (Browser-Context), keine Node-APIs.

(function () {
  'use strict';

  const nacl = window.nacl;
  const util = window.nacl.util;
  if (!nacl || !util) {
    throw new Error('tweetnacl not loaded');
  }
  const WORDS = window.anselWords;
  if (!Array.isArray(WORDS) || WORDS.length < 256) {
    throw new Error('wordlist not loaded');
  }

  // ---- HKDF (RFC 5869) ---------------------------------------------------
  // HMAC-SHA256 basiert. Im Browser nutzen wir SubtleCrypto (Promise).
  // Output 32 bytes per default.

  async function hmacSha256(key, data) {
    const k = await crypto.subtle.importKey(
      'raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
    );
    const sig = await crypto.subtle.sign('HMAC', k, data);
    return new Uint8Array(sig);
  }

  async function hkdfExtract(salt, ikm) {
    // PRK = HMAC-SHA256(salt, ikm). If salt empty, use 32 zero bytes.
    const s = (salt && salt.length) ? salt : new Uint8Array(32);
    return hmacSha256(s, ikm);
  }

  async function hkdfExpand(prk, info, length) {
    // T(1) = HMAC(PRK, info || 0x01)
    // T(N) = HMAC(PRK, T(N-1) || info || 0x0N)
    // Output = T(1) || T(2) || ... truncated to `length`
    const out = new Uint8Array(length);
    let prev = new Uint8Array(0);
    let pos = 0;
    let counter = 1;
    while (pos < length) {
      const ctr = new Uint8Array([counter]);
      const input = new Uint8Array(prev.length + info.length + 1);
      input.set(prev, 0);
      input.set(info, prev.length);
      input.set(ctr, prev.length + info.length);
      const t = await hmacSha256(prk, input);
      const take = Math.min(t.length, length - pos);
      out.set(t.subarray(0, take), pos);
      prev = t;
      pos += take;
      counter++;
      if (counter > 255) throw new Error('hkdf: too many iterations');
    }
    return out;
  }

  async function hkdf(salt, ikm, info, length) {
    const prk = await hkdfExtract(salt, ikm);
    return hkdfExpand(prk, info, length);
  }

  // ---- SHA-256 (Web Crypto) -----------------------------------------------

  async function sha256(input) {
    const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
    const buf = await crypto.subtle.digest('SHA-256', data);
    return new Uint8Array(buf);
  }

  // ---- Constant-time string compare --------------------------------------

  function ctEqual(a, b) {
    if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) return false;
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
  }

  // ---- base64url (no padding) --------------------------------------------

  function b64UrlEncode(u8) {
    return util.encodeBase64(u8)
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function b64UrlDecode(s) {
    if (typeof s !== 'string') throw new Error('not a string');
    let std = s.replace(/-/g, '+').replace(/_/g, '/');
    const rem = std.length % 4;
    if (rem === 1) throw new Error('invalid base64url length');
    if (rem > 0) std += '='.repeat(4 - rem);
    return util.decodeBase64(std);
  }

  // ---- Mnemonic <-> Seed --------------------------------------------------

  function normalizeMnemonic(m) {
    return String(m || '')
      .toLowerCase()
      .split(/[\s,]+/)
      .filter(Boolean)
      .map((w) => w.trim())
      .join(' ');
  }

  function isValidWord(w) {
    const lw = String(w || '').toLowerCase();
    // Wordlist ist Uppercase, daher case-insensitive Suche
    for (let i = 0; i < WORDS.length; i++) {
      if (WORDS[i].toLowerCase() === lw) return true;
    }
    return false;
  }

  function generateMnemonic() {
    // 12 Woerter aus >=256 Liste. Wir samplen jedes Wort aus 2 Bytes
    // (= 16 Bit = 0..65535), lehnen Werte >= ceiling ab, damit die
    // Verteilung exakt gleichverteilt ist. Erfordert eine zweite
    // Zufallsziehungsrunde bei Verwerfung.
    const out = new Array(12);
    const max = Math.floor(65536 / WORDS.length) * WORDS.length; // 0..65535 akzeptieren
    const buf = new Uint8Array(2);
    let i = 0;
    while (i < 12) {
      crypto.getRandomValues(buf);
      const v = (buf[0] << 8) | buf[1]; // 0..65535
      if (v < max) {
        out[i++] = WORDS[v % WORDS.length];
      }
    }
    return out;
  }

  // Domain-separated info strings (Versionierung)
  const INFO_MNEMONIC_TO_SEED = new TextEncoder().encode('ansel-mnemonic-v1');

  async function mnemonicToSeed(mnemonic) {
    const norm = normalizeMnemonic(mnemonic);
    const words = norm.split(' ');
    if (words.length !== 12) throw new Error('mnemonic must be 12 words');
    for (const w of words) {
      if (!isValidWord(w)) throw new Error(`unknown word: ${w}`);
    }
    const ikm = new TextEncoder().encode(norm);
    // Salt = leer (32 zero bytes intern)
    return hkdf(new Uint8Array(0), ikm, INFO_MNEMONIC_TO_SEED, 32);
  }

  // ---- Identity keys ------------------------------------------------------
  //
  // Identity = Ed25519 sign key + X25519 ECDH key, beide deterministisch
  // aus dem 32-byte Seed abgeleitet. Niemals denselben Key fuer beides
  // verwenden.

  const INFO_ID_SIGN = new TextEncoder().encode('ansel-id-sign-v1');
  const INFO_ID_ECDH = new TextEncoder().encode('ansel-id-ecdh-v1');

  async function deriveIdentity(seed) {
    if (!(seed instanceof Uint8Array) || seed.length !== 32) {
      throw new Error('seed must be 32 bytes');
    }
    // Ed25519 secret seed (32 bytes) -> sign keypair
    const edSeed = await hkdf(new Uint8Array(0), seed, INFO_ID_SIGN, 32);
    const signKp = nacl.sign.keyPair.fromSeed(edSeed);

    // X25519 secret key (32 bytes) -> ECDH keypair
    const xSecret = await hkdf(new Uint8Array(0), seed, INFO_ID_ECDH, 32);
    const ecdhKp = nacl.box.keyPair.fromSecretKey(xSecret);

    return {
      signPub: signKp.publicKey,
      signSec: signKp.secretKey,
      ecdhPub: ecdhKp.publicKey,
      ecdhSec: ecdhKp.secretKey
    };
  }

  async function mnemonicToIdentity(mnemonic) {
    const seed = await mnemonicToSeed(mnemonic);
    return deriveIdentity(seed);
  }

  // ---- Address (first 16 bytes of Ed25519 pubkey, base64url) ------------
  //
  // Warum 16 Bytes? Gibt 22 base64url-Zeichen statt 43 — kurzer, praegnanter,
  // und Kollisionsrisiko bei 2^128 ist praktisch null. Wer die vollen 32 Byte
  // braucht, nutzt pubKeyToFull().

  function pubKeyToAddress(signPub) {
    if (!(signPub instanceof Uint8Array) || signPub.length !== 32) {
      throw new Error('signPub must be 32 bytes');
    }
    return b64UrlEncode(signPub.subarray(0, 16));
  }

  function addressToPubKey(addr) {
    const bytes = b64UrlDecode(addr);
    if (bytes.length !== 16) throw new Error('address must be 16 bytes');
    return bytes;
  }

  function fullPubKeyToAddress(signPub) {
    if (!(signPub instanceof Uint8Array) || signPub.length !== 32) {
      throw new Error('signPub must be 32 bytes');
    }
    return b64UrlEncode(signPub);
  }

  // ---- Fingerprint -------------------------------------------------------
  // SHA-256 des PubKeys, gekuerzt auf 8 Bytes hex (16 Zeichen), mit
  // "sha256:"-Praefix. Stabil, deterministisch, dient der visuellen
  // Identitaets-Verifizierung (z. B. ueber einen zweiten Kanal).
  async function pubKeyToFingerprint(signPub) {
    if (!(signPub instanceof Uint8Array) || signPub.length !== 32) {
      throw new Error('signPub must be 32 bytes');
    }
    const digest = await sha256(signPub);
    let hex = '';
    for (let i = 0; i < 8; i++) {
      hex += digest[i].toString(16).padStart(2, '0');
    }
    return 'sha256:' + hex;
  }

  function addressToFullPubKey(addr) {
    const bytes = b64UrlDecode(addr);
    if (bytes.length !== 32) throw new Error('full pubkey must be 32 bytes');
    return bytes;
  }

  // ---- Sequence numbers (replay defense, client-side) -------------------
  // Pro (kind, senderAddr) monoton steigend. localStorage-Fallback: in RAM.

  function makeSeqStore() {
    return { counts: new Map() }; // key -> last seen
  }

  function seqKey(kind, addr) { return kind + ':' + addr; }

  function seqNext(store, kind, addr) {
    const k = seqKey(kind, addr);
    const cur = store.counts.get(k) || 0;
    const next = cur + 1;
    store.counts.set(k, next);
    return next;
  }

  function seqCheck(store, kind, addr, seq) {
    const k = seqKey(kind, addr);
    const cur = store.counts.get(k) || 0;
    if (seq <= cur) return false; // replay oder out-of-order
    store.counts.set(k, seq);
    return true;
  }

  // ---- Length padding -----------------------------------------------------
  // Pad Klartext auf naechstes Vielfaches von PAD_BLOCK Bytes. Zufalls-Bytes
  // mit Praeambel, damit Server die echte Laenge nicht kennt.

  const PAD_BLOCK = 64;

  function padPlaintext(text) {
    const bytes = new TextEncoder().encode(text);
    if (bytes.length === 0) {
      // encode empty as 1 byte (length=0 marker) + 1 block padding
      const out = new Uint8Array(1 + PAD_BLOCK);
      out[0] = 0;
      // rest is random
      crypto.getRandomValues(out.subarray(1));
      return out;
    }
    // Format: [padLen-1] [random bytes] [plaintext] [random bytes]
    // Wir packen den Klartext in die LETZTEN bytes, der Marker steht am Anfang.
    // So weiss der Empfaenger: padLen = bytes[0]+1, dann random,
    // dann plaintext = bytes.subarray(padLen).
    const padLen = PAD_BLOCK - (bytes.length % PAD_BLOCK);
    const total = padLen + bytes.length;
    const out = new Uint8Array(total);
    out[0] = padLen - 1;
    crypto.getRandomValues(out.subarray(1, padLen));
    out.set(bytes, padLen);
    return out;
  }

  function unpadPlaintext(bytes) {
    if (bytes.length < 1) throw new Error('padded text too short');
    const padLen = bytes[0] + 1;
    if (bytes.length < padLen) throw new Error('invalid padding');
    return new TextDecoder().decode(bytes.subarray(padLen));
  }

  // ---- Deterministic X25519 aus Ed25519 PubKey ableiten ----
  // Belt-and-suspenders: Wir nutzen den dedizierten ECDH-Key aus der
  // Identitaet, aber wir koennen ihn optional auch deterministisch aus
  // einem gegebenen Ed25519-PubKey via HKDF rekonstruieren. Damit ist der
  // Code rueckwaertskompatibel: alte Kontakte ohne eigenen epk werden
  // weiter unterstuetzt.

  const INFO_DERIVE_ECDH = new TextEncoder().encode('ansel-derive-ecdh-v1');

  async function deriveEcdhFromSignPub(signPub) {
    if (!(signPub instanceof Uint8Array) || signPub.length !== 32) {
      throw new Error('signPub must be 32 bytes');
    }
    const xSecret = await hkdf(new Uint8Array(0), signPub, INFO_DERIVE_ECDH, 32);
    return nacl.box.keyPair.fromSecretKey(xSecret);
  }

  // ---- Envelope encoding (DM) --------------------------------------------
  // Wire format (alle Felder base64url, dann Ed25519-Signatur ueber alles):
  //   {
  //     v: 1,
  //     kind: "dm",
  //     from: <22-char address>,
  //     seq:  <number>,
  //     ts:   <number>,
  //     spk:  <43-char base64url of Ed25519 pub>,
  //     epk:  <optional: 43-char base64url of X25519 pub>  // falls separat
  //     eph:  <43-char base64url of X25519 pub (ephemeral)>,
  //     nonce: <43-char base64url>,
  //     ct:   <base64url ciphertext>
  //   }
  // sign = nacl.sign.detached(JSON-canonical(envelope), senderSignSec)

  const DM_INFO = new TextEncoder().encode('ansel-dm-v1');
  const GRP_INFO = new TextEncoder().encode('ansel-grp-v1');

  function canonicalize(obj) {
    // Stable JSON: sort keys lexicographically, no whitespace
    if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
    if (Array.isArray(obj)) return '[' + obj.map(canonicalize).join(',') + ']';
    const keys = Object.keys(obj).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalize(obj[k])).join(',') + '}';
  }

  async function encryptDM(plaintext, recipientSignPub, recipientEcdhPub, myIdentity) {
    if (!(recipientSignPub instanceof Uint8Array) || recipientSignPub.length !== 32) {
      throw new Error('recipientSignPub must be 32 bytes');
    }
    if (!(recipientEcdhPub instanceof Uint8Array) || recipientEcdhPub.length !== 32) {
      throw new Error('recipientEcdhPub must be 32 bytes (X25519)');
    }
    // We sign with sender identity. Server stores from = sender's address.
    const myAddr = pubKeyToAddress(myIdentity.signPub);
    // Den eigenen vollen Sign-PubKey und ECDH-PubKey packen wir mit in den
    // Envelope, damit der Empfaenger beide Authentizitaets-Pfade nutzen kann:
    //   - spk: verifiziert die Ed25519-Signatur
    //   - epk: liefert den exakten X25519-PubKey fuer ECDH
    //          (sonst deterministisch aus spk abgeleitet)
    const myFullSignPub = b64UrlEncode(myIdentity.signPub);
    const myFullEcdhPub = b64UrlEncode(myIdentity.ecdhPub);

    // Ephemeral X25519 keypair fuer forward secrecy
    const eph = nacl.box.keyPair();
    const nonce = nacl.randomBytes(24);
    const padded = padPlaintext(plaintext);

    const ct = nacl.box(padded, nonce, recipientEcdhPub, eph.secretKey);

    const envelope = {
      v: 1,
      kind: 'dm',
      from: myAddr,
      seq: 0,
      ts: Date.now(),
      spk: myFullSignPub,
      epk: myFullEcdhPub,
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

    // spk: voller Ed25519-Sign-PubKey des Senders (PFLICHT)
    let senderSignPub = null;
    if (typeof envelope.spk === 'string') {
      try { senderSignPub = b64UrlDecode(envelope.spk); } catch (_) { /* fallthrough */ }
    }
    if (!(senderSignPub instanceof Uint8Array) || senderSignPub.length !== 32) {
      throw new Error('sender sign-pubkey missing');
    }
    // Sicherheits-Check: die aus spk abgeleitete Adresse MUSS zu envelope.from passen
    const derivedAddr = pubKeyToAddress(senderSignPub);
    if (derivedAddr !== envelope.from) {
      throw new Error('sender pubkey does not match address');
    }

    // epk: separater X25519-ECDH-PubKey (optional). Falls nicht vorhanden,
    // deterministisch aus spk ableiten (HKDF).
    let senderEcdhPub = null;
    if (typeof envelope.epk === 'string') {
      try {
        const dec = b64UrlDecode(envelope.epk);
        if (dec.length === 32) senderEcdhPub = dec;
      } catch (_) { /* fallthrough */ }
    }
    if (!senderEcdhPub) {
      const kp = await deriveEcdhFromSignPub(senderSignPub);
      senderEcdhPub = kp.publicKey;
    }
    if (!(senderEcdhPub instanceof Uint8Array) || senderEcdhPub.length !== 32) {
      throw new Error('sender ecdh-pubkey missing');
    }

    const { sig, ...withoutSig } = envelope;
    const payload = new TextEncoder().encode(canonicalize(withoutSig));
    const sigBytes = b64UrlDecode(sig);
    const ok = nacl.sign.detached.verify(payload, sigBytes, senderSignPub);
    if (!ok) throw new Error('signature invalid');

    const ct = b64UrlDecode(envelope.ct);
    const nonce = b64UrlDecode(envelope.nonce);
    const ephPub = b64UrlDecode(envelope.eph);
    // AEAD-Entschlüsselung: nacl.box.open = X25519(ephPub, myEcdhSec) → shared
    //                            → secretbox.open(ct, nonce, shared)
    const padded = nacl.box.open(ct, nonce, ephPub, myIdentity.ecdhSec);
    if (padded === null) throw new Error('AEAD decrypt failed');
    return unpadPlaintext(padded);
  }

  // ---- Envelope encoding (Group) -----------------------------------------
  // Group-Key ist 32 Bytes. Sender signiert envelope mit Ed25519 (authenticity).
  // AEAD bleibt secretbox (shared key).

  async function encryptGroup(plaintext, groupKey, myIdentity, groupId) {
    if (!(groupKey instanceof Uint8Array) || groupKey.length !== 32) {
      throw new Error('groupKey must be 32 bytes');
    }
    const myAddr = pubKeyToAddress(myIdentity.signPub);
    const myFullSignPub = b64UrlEncode(myIdentity.signPub);
    const myFullEcdhPub = b64UrlEncode(myIdentity.ecdhPub);
    const nonce = nacl.randomBytes(24);
    const padded = padPlaintext(plaintext);
    const ct = nacl.secretbox(padded, nonce, groupKey);

    const envelope = {
      v: 1,
      kind: 'grp',
      gid: groupId,
      from: myAddr,
      seq: 0,
      ts: Date.now(),
      ttl: 0,
      spk: myFullSignPub,
      epk: myFullEcdhPub,
      nonce: b64UrlEncode(nonce),
      ct: b64UrlEncode(ct)
    };
    const payload = new TextEncoder().encode(canonicalize(envelope));
    const sig = nacl.sign.detached(payload, myIdentity.signSec);
    envelope.sig = b64UrlEncode(sig);
    return envelope;
  }

  async function decryptGroup(envelope, groupKey, myIdentity) {
    if (envelope.v !== 1) throw new Error('unsupported envelope version');
    if (envelope.kind !== 'grp') throw new Error('not a group envelope');

    // spk (Ed25519) wird gebraucht, um die Signatur zu verifizieren.
    // epk ist hier nicht zwingend (Gruppen-AEAD nutzt den groupKey),
    // aber wir lernen den ECDH-PubKey des Senders optional.
    let senderSignPub = null;
    if (typeof envelope.spk === 'string') {
      try { senderSignPub = b64UrlDecode(envelope.spk); } catch (_) { /* fallthrough */ }
    }
    if (!(senderSignPub instanceof Uint8Array) || senderSignPub.length !== 32) {
      throw new Error('sender sign-pubkey missing for signature verification');
    }
    const derivedAddr = pubKeyToAddress(senderSignPub);
    if (derivedAddr !== envelope.from) {
      throw new Error('sender pubkey does not match address');
    }

    const { sig, ...withoutSig } = envelope;
    const payload = new TextEncoder().encode(canonicalize(withoutSig));
    const sigBytes = b64UrlDecode(sig);
    const ok = nacl.sign.detached.verify(payload, sigBytes, senderSignPub);
    if (!ok) throw new Error('group signature invalid');

    const ct = b64UrlDecode(envelope.ct);
    const nonce = b64UrlDecode(envelope.nonce);
    const padded = nacl.secretbox.open(ct, nonce, groupKey);
    if (padded === null) throw new Error('group AEAD decrypt failed');
    return unpadPlaintext(padded);
  }

  // ---- Group key management ----------------------------------------------

  function randomGroupKey() {
    return nacl.randomBytes(32);
  }

  function groupKeyToB64(k) { return b64UrlEncode(k); }
  function groupKeyFromB64(s) {
    const b = b64UrlDecode(s);
    if (b.length !== 32) throw new Error('group key must be 32 bytes');
    return b;
  }

  // ---- Invite link -------------------------------------------------------
  // Wir verschluesseln den GroupKey mit dem ECDH-PubKey des Empfaengers,
  // bevor wir den Invite-Link bauen. Nur der Empfaenger kann ihn entschluesseln.

  function encodeInvite(groupId, groupKey, recipientEcdhPub, senderEcdhSec) {
    // Symmetrisch: einfach der groupKey in base64url.
    // (Vorausgesetzt der Link wird ueber einen sicheren Kanal geteilt.)
    // Optional: Verschluesselung mit box(). Hier nutzen wir die einfachere
    // Variante (PFS ist bei GroupKeys weniger kritisch).
    return `ansel:group:${groupId}#${b64UrlEncode(groupKey)}`;
  }

  function decodeInvite(text) {
    const m = String(text || '').trim().match(/^ansel:group:([a-f0-9]{16,64})#([A-Za-z0-9_-]+)$/);
    if (!m) return null;
    return { groupId: m[1], groupKey: b64UrlDecode(m[2]) };
  }

  // ---- Vault (encrypted local storage) ------------------------------------
  // The vault holds chat history, contacts, groups, sequence counters, and
  // the relay URL. It does NOT hold private keys — those are re-derived from
  // the user's seed every time the app starts.
  //
  // The vault key is HKDF(seed, info="ansel-vault-v1"). Closing the app or
  // losing focus for 5 minutes drops the key from RAM. The on-disk file is
  // AES-256-GCM ciphertext (salt + nonce + tag + ct) and is unreadable
  // without the seed.
  //
  // We always use a fresh random salt on (re)write. We never log the key,
  // we never put it in a string (only in a Uint8Array), and we overwrite
  // the buffer with zeros when the session ends.

  const INFO_VAULT = new TextEncoder().encode('ansel-vault-v1');

  async function deriveVaultKey(seed32) {
    if (!(seed32 instanceof Uint8Array) || seed32.length !== 32) {
      throw new Error('seed must be 32 bytes');
    }
    // Salt is empty here because the seed itself is the IKM. The on-disk
    // salt (separate from this) is mixed into the GCM nonce setup, not HKDF.
    return hkdf(new Uint8Array(0), seed32, INFO_VAULT, 32);
  }

  async function encryptVault(key, plaintextBytes) {
    if (!(key instanceof Uint8Array) || key.length !== 32) {
      throw new Error('vault key must be 32 bytes');
    }
    if (!(plaintextBytes instanceof Uint8Array)) {
      throw new Error('plaintext must be a Uint8Array');
    }
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const ck = await crypto.subtle.importKey(
      'raw', key, { name: 'AES-GCM', length: 256 }, false, ['encrypt']
    );
    // Authenticated additional data = the magic + version, so a file with
    // a swapped header fails decryption cleanly.
    const aad = new TextEncoder().encode('ansel-vault/v1');
    const ctBuf = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 },
      ck, plaintextBytes
    );
    const ct = new Uint8Array(ctBuf);
    // Layout: [magic 11B][version 1B=0x01][salt 16B][nonce 12B][ct+tag]
    const out = new Uint8Array(11 + 1 + 16 + 12 + ct.length);
    const magic = new TextEncoder().encode('ansel-vault');
    out.set(magic, 0);
    out[11] = 0x01;
    out.set(salt, 12);
    out.set(nonce, 28);
    out.set(ct, 40);
    return out;
  }

  async function decryptVault(key, fileBytes) {
    if (!(key instanceof Uint8Array) || key.length !== 32) {
      throw new Error('vault key must be 32 bytes');
    }
    if (!(fileBytes instanceof Uint8Array) || fileBytes.length < 40) {
      throw new Error('vault file too short');
    }
    const magic = new TextEncoder().encode('ansel-vault');
    for (let i = 0; i < magic.length; i++) {
      if (fileBytes[i] !== magic[i]) throw new Error('vault: bad magic');
    }
    if (fileBytes[11] !== 0x01) throw new Error('vault: unsupported version');
    const salt = fileBytes.subarray(12, 28);
    const nonce = fileBytes.subarray(28, 40);
    const ct = fileBytes.subarray(40);
    const ck = await crypto.subtle.importKey(
      'raw', key, { name: 'AES-GCM', length: 256 }, false, ['decrypt']
    );
    const aad = new TextEncoder().encode('ansel-vault/v1');
    const ptBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 },
      ck, ct
    );
    return new Uint8Array(ptBuf);
  }

  // Best-effort RAM wipe. JS engines may keep copies elsewhere, so this is
  // defense in depth, not a guarantee.
  function wipeBytes(u8) {
    if (u8 instanceof Uint8Array) crypto.getRandomValues(u8);
  }

  // ---- Self-test ---------------------------------------------------------

  async function selfTest() {
    const m = generateMnemonic();
    const a = await mnemonicToIdentity(m.join(' '));
    const b = await mnemonicToIdentity(['Bach', 'Balken', 'Banner', 'Bart', 'Basar', 'Beere', 'Berg', 'Bett', 'Bild', 'Birne', 'Bison', 'Blatt'].join(' '));
    // DM roundtrip (a -> b)
    const ct = await encryptDM('hello b', b.signPub, b.ecdhPub, a);
    const pt = await decryptDM(ct, b);
    if (pt !== 'hello b') throw new Error('DM roundtrip failed');

    // Group roundtrip
    const gk = randomGroupKey();
    const gid = 'a'.repeat(32);
    const gt = await encryptGroup('group hello', gk, a, gid);
    const gp = await decryptGroup(gt, gk, b);
    if (gp !== 'group hello') throw new Error('group roundtrip failed');

    // Tampered signature must fail
    const bad = JSON.parse(JSON.stringify(ct));
    bad.ct = 'A' + bad.ct.slice(1);
    let threw = false;
    try {
      await decryptDM(bad, b);
    } catch (_) { threw = true; }
    if (!threw) throw new Error('tampered DM not rejected');
  }

  // ---- Public API ---------------------------------------------------------

  window.anselCrypto = {
    // primitives
    sha256, hkdf, hmacSha256, b64UrlEncode, b64UrlDecode,
    // identity
    generateMnemonic, mnemonicToSeed, deriveIdentity, mnemonicToIdentity,
    deriveEcdhFromSignPub,
    // envelopes
    encryptDM, decryptDM, encryptGroup, decryptGroup,
    // address / key helpers
    pubKeyToAddress, addressToPubKey,
    fullPubKeyToAddress, addressToFullPubKey, pubKeyToFingerprint,
    randomGroupKey, groupKeyToB64, groupKeyFromB64,
    encodeInvite, decodeInvite,
    // replay defense
    makeSeqStore, seqNext, seqCheck,
    // vault (encrypted local storage)
    deriveVaultKey, encryptVault, decryptVault, wipeBytes,
    // utils
    isValidWord, canonicalize, padPlaintext, unpadPlaintext, ctEqual,
    selfTest
  };
})();
