// ansel transport (renderer)
// WS + Polling gegen den lokalen Server-Child. Server-URL kommt vom Main-Process
// via window.ansel.serverUrl().
//
// Wire format: opaque signierte Envelopes, die der Server nicht validiert.
// Server bekommt { envelope, to, ttl? } und leitet sie 1:1 weiter.

(function () {
  'use strict';

  const listeners = {
    inbox: new Set(),
    group: new Set(),
    open: new Set(),
    close: new Set()
  };

  let serverBase = null;       // e.g. "http://127.0.0.1:51823"
  let serverOrigin = null;     // e.g. "http://127.0.0.1:51823" (same)
  let wsUrl = null;            // e.g. "ws://127.0.0.1:51823/ws"
  let ws = null;
  let reconnectAttempt = 0;
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let activeSubs = { inbox: new Set(), group: new Set() };
  const pollTimers = { inbox: new Map(), group: new Map() };
  let statusCb = null;

  function notify(channel, payload) {
    for (const cb of listeners[channel]) {
      try { cb(payload); } catch (_) { /* swallow */ }
    }
  }

  function setStatus(s) {
    if (statusCb) statusCb(s);
  }

  function setBase(url) {
    serverBase = url.replace(/\/+$/, '');
    serverOrigin = serverBase;
    const wsProto = serverBase.startsWith('https://') ? 'wss://' : 'ws://';
    const host = serverBase.replace(/^https?:\/\//, '');
    wsUrl = `${wsProto}${host}/ws`;
  }

  async function ensureServer() {
    if (serverBase) return;
    if (!window.ansel || !window.ansel.serverUrl) {
      if (window.__ANSEL_SERVER_URL) {
        setBase(window.__ANSEL_SERVER_URL);
        return;
      }
      throw new Error('no server URL available');
    }
    const url = await window.ansel.serverUrl();
    setBase(url);
  }

  function connect() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    setStatus('connecting');
    try {
      ws = new WebSocket(wsUrl);
    } catch (_) {
      scheduleReconnect();
      return;
    }

    ws.addEventListener('open', () => {
      reconnectAttempt = 0;
      setStatus('online');
      for (const pk of activeSubs.inbox) sendRaw({ type: 'sub-inbox', addr: pk });
      for (const gid of activeSubs.group) sendRaw({ type: 'sub-group', groupId: gid });
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => sendRaw({ type: 'ping' }), 25000);
      notify('open', null);
    });

    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (!msg) return;
      if (msg.type === 'inbox' && typeof msg.addr === 'string') notify('inbox', msg.addr);
      else if (msg.type === 'group' && typeof msg.groupId === 'string') notify('group', msg.groupId);
    });

    ws.addEventListener('close', () => {
      setStatus('offline');
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
      notify('close', null);
      scheduleReconnect();
    });

    ws.addEventListener('error', () => { /* close follows */ });
  }

  function sendRaw(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify(obj)); return true; } catch (_) { /* fallthrough */ }
    }
    return false;
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    const delay = Math.min(15000, 500 * Math.pow(2, reconnectAttempt));
    reconnectAttempt++;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function on(channel, cb) {
    if (!listeners[channel]) throw new Error('unknown channel');
    listeners[channel].add(cb);
    return () => listeners[channel].delete(cb);
  }

  function onStatus(cb) {
    statusCb = cb;
  }

  // ---- Polling ------------------------------------------------------------

  function startInboxPolling(addr, onMessage, intervalMs) {
    if (pollTimers.inbox.has(addr)) return;
    const ms = Math.max(1000, intervalMs || 4000);
    const tick = async () => {
      try {
        const res = await fetch(`${serverBase}/inbox?addr=${encodeURIComponent(addr)}&_=${Date.now()}`);
        if (!res.ok) return;
        const data = await res.json();
        if (Array.isArray(data.messages) && data.messages.length) {
          for (const m of data.messages) onMessage(m);
        }
      } catch (_) { /* network blip */ }
    };
    pollTimers.inbox.set(addr, setInterval(tick, ms));
  }

  function startGroupPolling(groupId, onMessage, intervalMs) {
    if (pollTimers.group.has(groupId)) return;
    const ms = Math.max(1000, intervalMs || 3000);
    const tick = async () => {
      try {
        const res = await fetch(`${serverBase}/group/msg?groupId=${encodeURIComponent(groupId)}&_=${Date.now()}`);
        if (!res.ok) return;
        const data = await res.json();
        if (Array.isArray(data.messages) && data.messages.length) {
          for (const m of data.messages) onMessage(m);
        }
      } catch (_) { /* network blip */ }
    };
    pollTimers.group.set(groupId, setInterval(tick, ms));
  }

  function stopInboxPolling(addr) {
    const t = pollTimers.inbox.get(addr);
    if (t) { clearInterval(t); pollTimers.inbox.delete(addr); }
  }
  function stopGroupPolling(groupId) {
    const t = pollTimers.group.get(groupId);
    if (t) { clearInterval(t); pollTimers.group.delete(groupId); }
  }

  // ---- HTTP senders -------------------------------------------------------
  // Envelopes sind signierte Objekte (v/kind/from/sig/...). Server validiert
  // nur die Form (strikte base64url-Regex), nie die Signatur.

  async function sendDM(toAddr, envelope) {
    await ensureServer();
    const res = await fetch(`${serverBase}/inbox`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: toAddr, envelope })
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`send failed: ${res.status} ${txt}`);
    }
    return res.json();
  }

  async function sendGroupMsg(envelope, ttl) {
    await ensureServer();
    const res = await fetch(`${serverBase}/group/msg`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ envelope, ttl: ttl || 0 })
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`group send failed: ${res.status} ${txt}`);
    }
    return res.json();
  }

  async function createGroup(groupId, members) {
    await ensureServer();
    const res = await fetch(`${serverBase}/group`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ groupId, members })
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`createGroup failed: ${res.status} ${txt}`);
    }
    return res.json();
  }

  // ---- Watchers -----------------------------------------------------------

  function watchInbox(addr, onMessage, intervalMs) {
    activeSubs.inbox.add(addr);
    if (ws && ws.readyState === WebSocket.OPEN) {
      sendRaw({ type: 'sub-inbox', addr });
    }
    startInboxPolling(addr, onMessage, intervalMs);
    on('inbox', (a) => {
      if (a === addr) immediateFetch();
    });
    async function immediateFetch() {
      try {
        await ensureServer();
        const r = await fetch(`${serverBase}/inbox?addr=${encodeURIComponent(addr)}&_=${Date.now()}`);
        if (!r.ok) return;
        const d = await r.json();
        if (d && Array.isArray(d.messages)) {
          for (const m of d.messages) onMessage(m);
        }
      } catch (_) { /* ignore */ }
    }
  }

  function watchGroup(groupId, onMessage, intervalMs) {
    activeSubs.group.add(groupId);
    if (ws && ws.readyState === WebSocket.OPEN) {
      sendRaw({ type: 'sub-group', groupId });
    }
    startGroupPolling(groupId, onMessage, intervalMs);
    on('group', (gid) => {
      if (gid === groupId) immediateFetch();
    });
    async function immediateFetch() {
      try {
        await ensureServer();
        const r = await fetch(`${serverBase}/group/msg?groupId=${encodeURIComponent(groupId)}&_=${Date.now()}`);
        if (!r.ok) return;
        const d = await r.json();
        if (d && Array.isArray(d.messages)) {
          for (const m of d.messages) onMessage(m);
        }
      } catch (_) { /* ignore */ }
    }
  }

  function unwatchInbox(addr) {
    activeSubs.inbox.delete(addr);
    if (ws && ws.readyState === WebSocket.OPEN) sendRaw({ type: 'unsub-inbox', addr });
    stopInboxPolling(addr);
  }
  function unwatchGroup(groupId) {
    activeSubs.group.delete(groupId);
    if (ws && ws.readyState === WebSocket.OPEN) sendRaw({ type: 'unsub-group', groupId });
    stopGroupPolling(groupId);
  }

  window.anselTransport = {
    connect,
    on,
    onStatus,
    sendDM,
    sendGroupMsg,
    createGroup,
    watchInbox,
    watchGroup,
    unwatchInbox,
    unwatchGroup
  };
})();
