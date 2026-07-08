// ansel relay server (in-memory only)
//
// Endpoints (all JSON, all base64url-encoded where relevant):
//   POST /inbox        { to: <addr>, envelope: <signed DM-envelope JSON> }
//   GET  /inbox?addr=... (22-char address)
//   POST /group        { groupId, members: [address...] }
//   GET  /group?groupId=...
//   POST /group/msg    { envelope: <signed group-envelope JSON>, ttl? }
//   GET  /group/msg?groupId=...&since=...
//   WS   /ws           { type: "sub-inbox"|"sub-group"|"ping"|... }
//
// Validation: strict base64url format check. The server does NOT verify
// signatures or read content. Server only sees 22-char addresses and
// encrypted envelopes.
//
// ZERO-KNOWLEDGE: This server cannot read message contents. It only stores
// opaque ciphertext and routes by 22-char address. The owner of the server
// can see connection metadata (IP, timing, byte volume) but never plaintext.
//
// NO LOGGING: No console.log in production. No request logging. No access
// log. If you need debugging, run with NODE_ENV=development — that path is
// intentionally a different code path with verbose logging; do not enable
// it on a public relay.

'use strict';

const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.ANSEL_PORT) || 0;
const HOST = process.env.ANSEL_HOST || '127.0.0.1';
const RELAY_ORIGIN = (process.env.ANSEL_RELAY_ORIGIN || '').trim(); // e.g. https://chat.example.org
const ALLOW_ORIGIN = RELAY_ORIGIN || '*';
const IS_DEV = process.env.NODE_ENV !== 'production';
const VERSION = require('../package.json').version;

const MAX_BODY = 64 * 1024;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 200;
const INBOX_MAX_LEN = 500;
const GROUP_MSG_MAX = 5000;

// Address = first 16 bytes of Ed25519 pubkey, base64url, 22 chars
const ADDRESS_RE = /^[A-Za-z0-9_-]{22}$/;
// GroupId = 16-64 hex chars
const GROUPID_RE = /^[a-f0-9]{16,64}$/;
// base64url string of any reasonable length
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

function isValidAddress(s) {
  return typeof s === 'string' && ADDRESS_RE.test(s);
}
function isValidGroupId(s) {
  return typeof s === 'string' && GROUPID_RE.test(s);
}
function isB64UrlStr(s, maxLen) {
  return typeof s === 'string' && s.length > 0 && s.length <= (maxLen || 512) && B64URL_RE.test(s);
}

function devLog(...args) {
  if (IS_DEV) process.stderr.write('[ansel-relay] ' + args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ') + '\n');
}

// ---- Storage (in-memory) ----
const inboxes = new Map();
const groups = new Map();

// ---- Rate limit ----
const rateBuckets = new Map();
function rateOk(addr) {
  const now = Date.now();
  const arr = rateBuckets.get(addr) || [];
  const fresh = arr.filter((t) => now - t < RATE_WINDOW_MS);
  if (fresh.length >= RATE_MAX) {
    rateBuckets.set(addr, fresh);
    return { ok: false, remaining: 0 };
  }
  fresh.push(now);
  rateBuckets.set(addr, fresh);
  return { ok: true, remaining: Math.max(0, RATE_MAX - fresh.length) };
}

function newId() { return crypto.randomBytes(8).toString('hex'); }

function purgeExpired(items) {
  const now = Date.now();
  return items.filter((m) => !m.expiresAt || m.expiresAt > now);
}

// ---- WS subscriptions ----
const inboxSubs = new Map();
const groupSubs = new Map();

function notifyInbox(addr) {
  const set = inboxSubs.get(addr);
  if (!set) return;
  const payload = JSON.stringify({ type: 'inbox', addr });
  for (const ws of set) {
    if (ws.readyState === ws.OPEN) try { ws.send(payload); } catch (_) { /* ignore */ }
  }
}
function notifyGroup(groupId) {
  const set = groupSubs.get(groupId);
  if (!set) return;
  const payload = JSON.stringify({ type: 'group', groupId });
  for (const ws of set) {
    if (ws.readyState === ws.OPEN) try { ws.send(payload); } catch (_) { /* ignore */ }
  }
}

// ---- App ----
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: MAX_BODY }));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; frame-ancestors 'none'"
  );
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=(), payment=()');
  // CORS: if ANSEL_RELAY_ORIGIN is set, only that origin may call us; else
  // * (LAN tests, dev). WebSocket connection requests check Origin below.
  res.setHeader('Access-Control-Allow-Origin', ALLOW_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

app.get('/healthz', (_req, res) => res.json({
  ok: true,
  version: VERSION,
  started: process.uptime ? Math.floor(process.uptime()) : 0
}));

// ---- Team avatars (Discord, optional) ----
//
// If ANSEL_DISCORD_BOT_TOKEN is set, the relay will fetch the public
// Discord user info for the configured team members and expose their
// custom avatar URLs as JSON. Cache lifetime is 6h, with a 24h stale-
// fallback so a transient Discord outage doesn't take avatars down.
//
// This is the ONLY outbound request the relay makes. It is triggered
// once on startup and then every AVATAR_REFRESH_MS. If the token is
// missing or invalid, /team/avatars returns 503 and the landing page
// falls back to initials.

const TEAM_MEMBERS = [
  { id: '1507700356803592232', name: 'Zyntrix' },
  { id: '1518248440511991853', name: 'Silent'   }
];

const DISCORD_BOT_TOKEN = (process.env.ANSEL_DISCORD_BOT_TOKEN || '').trim();
const AVATAR_REFRESH_MS = 6 * 60 * 60 * 1000; // 6h
const AVATAR_STALE_MS   = 24 * 60 * 60 * 1000; // 24h
const DISCORD_API = 'https://discord.com/api/v10/users';

let avatarCache = { fetched: 0, members: [] };
let avatarFetchInFlight = null;

async function fetchDiscordUser(id) {
  if (!DISCORD_BOT_TOKEN) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(DISCORD_API + '/' + id, {
      headers: { 'Authorization': 'Bot ' + DISCORD_BOT_TOKEN, 'User-Agent': 'ansel-relay (+https://ansel-chat.xyz)' },
      signal: ctrl.signal
    });
    if (r.status === 404) return null;            // user deleted
    if (r.status === 401) return { error: 'auth_failed' };
    if (!r.ok) return null;                        // transient — keep cache
    const j = await r.json();
    return {
      id: j.id,
      username: j.username,                        // account name (lowercase, snake_case)
      displayName: j.global_name || j.username,    // display name (what users see in chat)
      avatar: j.avatar,                            // null = default
      avatarUrl: j.avatar
        ? 'https://cdn.discordapp.com/avatars/' + j.id + '/' + j.avatar + '.png?size=128'
        : null
    };
  } catch (_) {
    return null;                                   // network error — keep cache
  } finally {
    clearTimeout(timer);
  }
}

async function refreshAvatars() {
  if (!DISCORD_BOT_TOKEN) return;
  if (avatarFetchInFlight) return avatarFetchInFlight;
  avatarFetchInFlight = (async () => {
    const results = await Promise.all(TEAM_MEMBERS.map(m => fetchDiscordUser(m.id).catch(() => null)));
    const members = TEAM_MEMBERS.map((m, i) => {
      const r = results[i];
      if (r && r.error) {
        return { id: m.id, name: m.name, username: m.name, displayName: m.name, avatarUrl: null, fallback: true };
      }
      if (r && r.avatarUrl) {
        return { id: m.id, name: m.name, username: r.username, displayName: r.displayName, avatarUrl: r.avatarUrl, fallback: false };
      }
      // Discord has no custom avatar for this user, OR the request failed
      return { id: m.id, name: m.name, username: r ? r.username : m.name, displayName: r ? r.displayName : m.name, avatarUrl: null, fallback: true };
    });
    avatarCache = { fetched: Date.now(), members };
  })();
  try { await avatarFetchInFlight; } finally { avatarFetchInFlight = null; }
}

if (DISCORD_BOT_TOKEN) {
  refreshAvatars();
  setInterval(refreshAvatars, AVATAR_REFRESH_MS).unref();
}

app.get('/team/avatars', (_req, res) => {
  if (!DISCORD_BOT_TOKEN) return res.status(503).json({ error: 'disabled' });
  if (!avatarCache.members.length) return res.status(503).json({ error: 'not_ready' });
  const age = Date.now() - avatarCache.fetched;
  if (age > AVATAR_STALE_MS) return res.status(503).json({ error: 'stale' });
  res.set('Cache-Control', 'public, max-age=300');
  res.json(avatarCache);
});

// ---- Envelope validation ----

function validateDmEnvelope(env) {
  if (!env || typeof env !== 'object') return 'not an object';
  if (env.v !== 1) return 'bad version';
  if (env.kind !== 'dm') return 'not a dm';
  if (!isValidAddress(env.from)) return 'bad from';
  if (!isB64UrlStr(env.eph, 64)) return 'bad eph';
  if (!isB64UrlStr(env.nonce, 64)) return 'bad nonce';
  if (!isB64UrlStr(env.ct, 8192)) return 'bad ct';
  if (!isB64UrlStr(env.sig, 256)) return 'bad sig';
  if (typeof env.seq !== 'number' || env.seq < 0) return 'bad seq';
  if (typeof env.ts !== 'number' || env.ts < 0) return 'bad ts';
  if (env.spk != null && !isB64UrlStr(env.spk, 64)) return 'bad spk';
  return null;
}

function validateGrpEnvelope(env) {
  if (!env || typeof env !== 'object') return 'not an object';
  if (env.v !== 1) return 'bad version';
  if (env.kind !== 'grp') return 'not a grp';
  if (!isValidGroupId(env.gid)) return 'bad gid';
  if (!isValidAddress(env.from)) return 'bad from';
  if (!isB64UrlStr(env.nonce, 64)) return 'bad nonce';
  if (!isB64UrlStr(env.ct, 16384)) return 'bad ct';
  if (!isB64UrlStr(env.sig, 256)) return 'bad sig';
  if (typeof env.seq !== 'number' || env.seq < 0) return 'bad seq';
  if (typeof env.ts !== 'number' || env.ts < 0) return 'bad ts';
  if (env.spk != null && !isB64UrlStr(env.spk, 64)) return 'bad spk';
  return null;
}

function setRateHeaders(res, addr) {
  const r = rateOk(addr);
  res.setHeader('X-RateLimit-Limit', String(RATE_MAX));
  res.setHeader('X-RateLimit-Remaining', String(r.remaining));
  return r;
}

app.post('/inbox', (req, res) => {
  const { envelope } = req.body || {};
  const err = validateDmEnvelope(envelope);
  if (err) return res.status(400).json({ error: 'bad envelope: ' + err });
  const r = setRateHeaders(res, envelope.from);
  if (!r.ok) return res.status(429).json({ error: 'rate limit' });

  const to = req.body && req.body.to;
  if (!isValidAddress(to)) return res.status(400).json({ error: 'bad to' });

  const list = inboxes.get(to) || [];
  if (list.length >= INBOX_MAX_LEN) list.shift();
  const msg = { id: newId(), to, envelope, ts: Date.now() };
  list.push(msg);
  inboxes.set(to, list);

  notifyInbox(to);
  devLog('inbox push addr=' + to + ' id=' + msg.id);
  res.json({ ok: true, id: msg.id });
});

app.get('/inbox', (req, res) => {
  const addr = String(req.query.addr || '');
  if (!isValidAddress(addr)) return res.status(400).json({ error: 'bad addr' });
  const all = purgeExpired(inboxes.get(addr) || []);
  inboxes.set(addr, []); // burn-on-read
  res.json({ messages: all });
});

app.post('/group', (req, res) => {
  const { groupId, members } = req.body || {};
  if (!isValidGroupId(groupId)) return res.status(400).json({ error: 'bad groupId' });
  if (!Array.isArray(members) || members.length === 0 || members.length > 64) {
    return res.status(400).json({ error: 'bad members' });
  }
  for (const m of members) {
    if (!isValidAddress(m)) return res.status(400).json({ error: 'bad member' });
  }
  const existing = groups.get(groupId);
  if (existing) {
    for (const m of members) existing.members.add(m);
  } else {
    groups.set(groupId, { members: new Set(members), messages: [] });
  }
  const g = groups.get(groupId);
  res.json({ ok: true, groupId, members: Array.from(g.members) });
});

app.get('/group', (req, res) => {
  const groupId = String(req.query.groupId || '');
  if (!isValidGroupId(groupId)) return res.status(400).json({ error: 'bad groupId' });
  const g = groups.get(groupId);
  if (!g) return res.status(404).json({ error: 'not found' });
  res.json({ groupId, members: Array.from(g.members) });
});

app.post('/group/msg', (req, res) => {
  const { envelope, ttl } = req.body || {};
  const err = validateGrpEnvelope(envelope);
  if (err) return res.status(400).json({ error: 'bad envelope: ' + err });
  const ttlNum = Number(ttl) || 0;
  if (ttlNum < 0 || ttlNum > 86400 * 7) return res.status(400).json({ error: 'bad ttl' });
  const r = setRateHeaders(res, envelope.from);
  if (!r.ok) return res.status(429).json({ error: 'rate limit' });

  const g = groups.get(envelope.gid);
  if (!g) return res.status(404).json({ error: 'group not found' });

  const msg = {
    id: newId(),
    envelope,
    ts: Date.now(),
    ttl: ttlNum,
    expiresAt: ttlNum > 0 ? Date.now() + ttlNum * 1000 : 0
  };
  g.messages.push(msg);
  if (g.messages.length > GROUP_MSG_MAX) g.messages.shift();

  notifyGroup(envelope.gid);
  devLog('group push gid=' + envelope.gid + ' id=' + msg.id);
  res.json({ ok: true, id: msg.id });
});

app.get('/group/msg', (req, res) => {
  const groupId = String(req.query.groupId || '');
  if (!isValidGroupId(groupId)) return res.status(400).json({ error: 'bad groupId' });
  const g = groups.get(groupId);
  if (!g) return res.status(404).json({ error: 'not found' });
  const fresh = purgeExpired(g.messages);
  g.messages = fresh;
  res.json({ messages: fresh });
});

// ---- HTTP + WS server ----
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', verifyClient: (info, cb) => {
  // If ANSEL_RELAY_ORIGIN is set, only that origin may open a WS. Otherwise
  // the desktop client (file:// origin) must work, so we leave it open.
  if (!RELAY_ORIGIN) return cb(true);
  const origin = info.origin || info.req.headers.origin || '';
  if (origin === RELAY_ORIGIN) return cb(true);
  cb(false, 403, 'origin not allowed');
} });

wss.on('connection', (ws, req) => {
  devLog('ws connection from ' + (req.socket && req.socket.remoteAddress));
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (_) { return; }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'sub-inbox' && isValidAddress(msg.addr)) {
      const set = inboxSubs.get(msg.addr) || new Set();
      set.add(ws);
      inboxSubs.set(msg.addr, set);
      ws._a = ws._a || { inboxes: new Set(), groups: new Set() };
      ws._a.inboxes.add(msg.addr);
    } else if (msg.type === 'unsub-inbox' && isValidAddress(msg.addr)) {
      const set = inboxSubs.get(msg.addr);
      if (set) set.delete(ws);
      if (ws._a) ws._a.inboxes.delete(msg.addr);
    } else if (msg.type === 'sub-group' && isValidGroupId(msg.groupId)) {
      const set = groupSubs.get(msg.groupId) || new Set();
      set.add(ws);
      groupSubs.set(msg.groupId, set);
      ws._a = ws._a || { inboxes: new Set(), groups: new Set() };
      ws._a.groups.add(msg.groupId);
    } else if (msg.type === 'unsub-group' && isValidGroupId(msg.groupId)) {
      const set = groupSubs.get(msg.groupId);
      if (set) set.delete(ws);
      if (ws._a) ws._a.groups.delete(msg.groupId);
    } else if (msg.type === 'ping') {
      try { ws.send(JSON.stringify({ type: 'pong' })); } catch (_) { /* ignore */ }
    }
  });

  ws.on('close', () => {
    const subs = ws._a;
    if (!subs) return;
    for (const a of subs.inboxes) {
      const set = inboxSubs.get(a);
      if (set) { set.delete(ws); if (set.size === 0) inboxSubs.delete(a); }
    }
    for (const gid of subs.groups) {
      const set = groupSubs.get(gid);
      if (set) { set.delete(ws); if (set.size === 0) groupSubs.delete(gid); }
    }
  });
});

// ---- Boot ----
server.listen(PORT, HOST, () => {
  const port = server.address().port;
  if (process.send) {
    process.send({ type: 'ready', port, host: HOST });
  }
  devLog('listening on http://' + HOST + ':' + port);
});

process.on('disconnect', () => { server.close(); process.exit(0); });
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
