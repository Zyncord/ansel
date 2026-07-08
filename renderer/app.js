// ansel renderer app.js
// UI logic, contacts, groups, messaging, vault, seed copy/download.
// No persistence to disk of plaintext. The vault (chat history, contacts,
// groups, sequence counters) is encrypted with a key derived from the seed.

(() => {
  'use strict';

  const C = window.anselCrypto;
  const T = window.anselTransport;
  const A = window.ansel;            // preload bridge (Electron only)
  const nacl = window.nacl;
  if (!C || !T || !nacl) return;

  // ---------- State (RAM only) ----------
  const state = {
    me: null,            // { signPub, signSec, ecdhPub, ecdhSec, address }
    seqStore: null,
    contacts: new Map(), // address -> { name, fullSignPub, fullEcdhPub, unread }
    signPubByAddr: new Map(),
    ecdhPubByAddr: new Map(),
    groups: new Map(),   // groupId -> { name, groupKey, members: Set<address>, unread }
    active: null,
    messages: new Map(), // addr | "g:"+gid -> [msg]
    seenIds: new Set(),
    _lastMnemonic: null, // string[]
    _vaultKey: null,     // Uint8Array(32) — only in RAM, wiped on lock
    serverUrl: null,
    relayUrl: null,
    online: false,
    buildVersion: '',
    clipboardClearAt: 0  // Date.now() when clipboard should be wiped (0 = none)
  };

  // ---------- DOM ----------
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

  const bootEl = $('#boot');
  const viewOnboarding = $('#view-onboarding');
  const viewChat = $('#view-chat');

  // onboarding
  const seedGridGen = $('#seed-grid');
  const seedGridInp = $('#seed-input');
  const seedConfirm = $('#seed-confirm');
  const seedRegen = $('#seed-regen');
  const seedGo = $('#seed-go');
  const seedCopy = $('#seed-copy');
  const seedDownload = $('#seed-download');
  const seedPaste = $('#seed-paste');
  const restoreGo = $('#restore-go');
  const restoreError = $('#restore-error');

  // seed download confirm modal
  const seedDownloadAck = $('#seed-download-ack');
  const seedDownloadConfirm = $('#seed-download-confirm');

  // chat
  const meAddr = $('#me-addr');
  const connDot = $('#conn-dot');
  const connLabel = $('#conn-label');
  const mePill = $('#me-pill');
  const contactList = $('#contact-list');
  const groupList = $('#group-list');
  const addName = $('#add-name');
  const addPubkey = $('#add-pubkey');
  const addForm = $('#add-contact-form');
  const btnNewGroup = $('#btn-new-group');
  const btnLogout = $('#btn-logout');
  const btnShowSeed = $('#btn-show-seed');
  const btnShowId = $('#btn-show-id');
  const statusBar = $('#status-bar');
  const statusBarText = $('#status-bar-text');
  const statusBarEndpoint = $('#status-bar-endpoint');
  const convEmpty = $('#conv-empty');
  const convHeader = $('#conv-header');
  const convTitle = $('#conv-title');
  const convSub = $('#conv-sub');
  const messagesEl = $('#messages');
  const composer = $('#composer');
  const composerInput = $('#composer-input');
  const composerSend = $('#composer-send');
  const ttlToggle = $('#ttl-toggle');
  const ttlLabel = $('#ttl-label');
  const ttlSelect = $('#ttl-select');

  // modals
  const modalGroup = $('#modal-group');
  const gName = $('#g-name');
  const gCreate = $('#g-create');
  const gInvite = $('#g-invite');
  const gInviteCopyRow = $('#g-invite-copy-row');
  const gCopy = $('#g-copy');
  const gJoinError = $('#g-join-error');
  const gInviteInput = $('#g-invite-input');
  const gJoin = $('#g-join');

  const modalSeed = $('#modal-seed');
  const modalSeedGrid = $('#modal-seed-grid');
  const seedCopyModal = $('#seed-copy-modal');
  const seedDownloadModal = $('#seed-download-modal');
  const seedClose = $('#seed-close');

  const modalId = $('#modal-id');
  const idAddr = $('#id-addr');
  const idPub = $('#id-pub');
  const idFp = $('#id-fp');
  const idStatus = $('#id-status');
  const idStatusLed = $('#id-status-led');

  const modalSeedDownload = $('#modal-seed-download');

  const toastEl = $('#toast');

  // ---------- Utilities ----------
  function toast(msg, ms = 2200) {
    toastEl.textContent = msg;
    toastEl.hidden = false;
    clearTimeout(toastEl._t);
    toastEl._t = setTimeout(() => { toastEl.hidden = true; }, ms);
  }

  function shortAddr(a) {
    if (!a) return '';
    if (a.length <= 12) return a;
    return a.slice(0, 6) + '…' + a.slice(-4);
  }

  function fmtTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const today = new Date();
    if (d.toDateString() === today.toDateString()) {
      return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    }
    return d.toLocaleString(undefined, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function randomGroupId() {
    const bytes = nacl.randomBytes(16);
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return s;
  }

  function rememberPub(address, signPub) {
    state.signPubByAddr.set(address, signPub);
  }
  function rememberEcdhPub(address, ecdhPub) {
    state.ecdhPubByAddr.set(address, ecdhPub);
  }
  function getSignPubForAddr(address) {
    return state.signPubByAddr.get(address) || null;
  }
  function getEcdhPubForAddr(address) {
    return state.ecdhPubByAddr.get(address) || null;
  }

  // ---------- View switching ----------
  function showView(name) {
    viewOnboarding.hidden = name !== 'onboarding';
    viewChat.hidden = name !== 'chat';
  }

  // ---------- Onboarding ----------
  function buildSeedGrid(container, readonly = false) {
    container.innerHTML = '';
    for (let i = 0; i < 12; i++) {
      const cell = document.createElement('div');
      cell.className = 'seed-cell';
      const num = document.createElement('span');
      num.className = 'num';
      num.textContent = (i + 1) + '.';
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'word';
      input.autocomplete = 'off';
      input.autocapitalize = 'off';
      input.spellcheck = false;
      input.dataset.index = String(i);
      cell.appendChild(num);
      cell.appendChild(input);
      container.appendChild(cell);
    }
  }

  let regenFn = null;
  let genInputsRef = null;
  let restoreInputsRef = null;

  function currentSeedFromOnboard() {
    if (!genInputsRef) return null;
    const words = genInputsRef.map(i => i.value.trim()).filter(Boolean);
    if (words.length !== 12) return null;
    return words;
  }

  function currentSeedFromRestore() {
    if (!restoreInputsRef) return null;
    const words = restoreInputsRef.map(i => i.value.trim()).filter(Boolean);
    if (words.length !== 12) return null;
    return words;
  }

  function setupOnboarding() {
    buildSeedGrid(seedGridGen);
    buildSeedGrid(seedGridInp);
    const genInputs = $$('.word', seedGridGen);
    const restoreInputs = $$('.word', seedGridInp);
    genInputsRef = genInputs;
    restoreInputsRef = restoreInputs;

    function regen() {
      const mnemonic = C.generateMnemonic();
      genInputs.forEach((inp) => {
        inp.value = '';
        inp.readOnly = false;
        inp.parentElement.classList.remove('missing');
      });
      mnemonic.forEach((w, i) => { genInputs[i].value = w; });
      seedConfirm.checked = false;
      seedGo.disabled = true;
    }
    regenFn = regen;
    regen();

    seedRegen.addEventListener('click', regen);
    seedConfirm.addEventListener('change', () => {
      seedGo.disabled = !seedConfirm.checked;
    });

    // Seed copy/download in the onboarding panel
    seedCopy.addEventListener('click', () => onCopySeed('onboarding'));
    seedDownload.addEventListener('click', () => onRequestDownloadSeed('onboarding'));

    // Same in the seed modal
    seedCopyModal.addEventListener('click', () => onCopySeed('modal'));
    seedDownloadModal.addEventListener('click', () => onRequestDownloadSeed('modal'));

    // Confirm dialog
    seedDownloadAck.addEventListener('change', () => {
      seedDownloadConfirm.disabled = !seedDownloadAck.checked;
    });
    seedDownloadConfirm.addEventListener('click', () => onConfirmDownloadSeed());

    seedGo.addEventListener('click', async () => {
      const words = currentSeedFromOnboard();
      if (!words) return toast('Need all 12 words');
      try {
        const id = await C.mnemonicToIdentity(words.join(' '));
        await activateIdentity(id, words);
      } catch (e) {
        toast('Invalid seed phrase: ' + e.message);
      }
    });

    restoreInputs.forEach((inp, i) => {
      inp.addEventListener('input', () => {
        const v = inp.value.trim().toLowerCase();
        const ok = v && C.isValidWord(v);
        inp.parentElement.classList.toggle('missing', !!v && !ok);
      });
      inp.addEventListener('keydown', (ev) => {
        if (ev.key === ' ' && i < restoreInputs.length - 1) {
          ev.preventDefault();
          restoreInputs[i + 1].focus();
        } else if (ev.key === 'Backspace' && !inp.value && i > 0) {
          ev.preventDefault();
          restoreInputs[i - 1].focus();
        }
      });
    });
    seedPaste.addEventListener('input', (ev) => {
      const words = String(ev.target.value).toLowerCase().split(/[\s,]+/).filter(Boolean);
      for (let i = 0; i < 12; i++) {
        restoreInputs[i].value = words[i] || '';
        const v = restoreInputs[i].value;
        restoreInputs[i].parentElement.classList.toggle('missing', !!v && !C.isValidWord(v));
      }
    });
    restoreGo.addEventListener('click', async () => {
      const words = currentSeedFromRestore();
      if (!words) {
        restoreError.textContent = 'Enter all 12 words.';
        restoreError.hidden = false;
        return;
      }
      try {
        const id = await C.mnemonicToIdentity(words.join(' '));
        await activateIdentity(id, words);
      } catch (e) {
        restoreError.textContent = 'Words are invalid: ' + e.message;
        restoreError.hidden = false;
      }
    });

    $$('.onboard-tabs .tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        $$('.onboard-tabs .tab-btn').forEach(b => b.dataset.active = 'false');
        btn.dataset.active = 'true';
        const tab = btn.dataset.tab;
        $$('#view-onboarding .panel').forEach(p => {
          p.dataset.active = (p.dataset.panel === tab) ? 'true' : 'false';
        });
      });
    });
  }

  // ---------- Seed copy / download ----------
  // _seedPendingDownload is set when the user opens the confirm dialog.
  let _seedPendingDownload = null;

  async function onCopySeed(source) {
    const words = source === 'onboarding' ? currentSeedFromOnboard() : state._lastMnemonic;
    if (!words) return toast('No seed to copy');
    const text = words.join(' ');
    try {
      await navigator.clipboard.writeText(text);
      // Schedule auto-clear 60s from now
      state.clipboardClearAt = Date.now() + 60_000;
      toast('Copied. Clipboard clears in 60s.');
    } catch (e) {
      toast('Copy failed: ' + e.message);
    }
  }

  function onRequestDownloadSeed(source) {
    const words = source === 'onboarding' ? currentSeedFromOnboard() : state._lastMnemonic;
    if (!words) return toast('No seed to download');
    _seedPendingDownload = words;
    seedDownloadAck.checked = false;
    seedDownloadConfirm.disabled = true;
    modalSeedDownload.hidden = false;
  }

  async function onConfirmDownloadSeed() {
    const words = _seedPendingDownload;
    if (!words) return;
    _seedPendingDownload = null;
    modalSeedDownload.hidden = true;
    await actuallyDownloadSeed(words);
  }

  async function actuallyDownloadSeed(words) {
    if (!A || !A.saveDialog) {
      return toast('Download only works in the desktop app');
    }
    const today = new Date().toISOString().slice(0, 10);
    const defaultName = 'ansel-recovery-' + today + '.txt';
    let target;
    try {
      target = await A.saveDialog({ defaultName, title: 'Save recovery file' });
    } catch (e) {
      return toast('Save dialog failed: ' + e.message);
    }
    if (!target) return;
    // Cloud-path check
    try {
      const check = await A.checkCloudPath(target);
      if (check && check.isCloud) {
        const proceed = confirm(
          'The selected folder looks like ' + (check.provider || 'a cloud sync folder') + '.\n\n' +
          'Saving your recovery file there can sync it to the cloud and put your account at risk.\n\n' +
          'Continue anyway?'
        );
        if (!proceed) {
          toast('Cancelled — pick a non-synced folder');
          return;
        }
      }
    } catch (_) { /* ignore */ }

    const identity = state.me || await deriveIdentityNoSideEffects(words);
    const addr = identity ? C.pubKeyToAddress(identity.signPub) : '(unknown)';
    let fp = '(unknown)';
    if (identity) {
      try { fp = await C.pubKeyToFingerprint(identity.signPub); } catch (_) {}
    }
    const body = buildRecoveryFile(words, addr, fp, new Date().toISOString());
    try {
      const res = await A.writeFile({ path: target, data: new TextEncoder().encode(body) });
      if (res && res.ok) {
        toast('Saved');
        // Offer "Show in folder" for 8s
        const t = setTimeout(() => {}, 0); // noop anchor
        toastEl.innerHTML = '';
        toastEl.textContent = 'Saved';
        const link = document.createElement('a');
        link.href = '#';
        link.textContent = 'Show in folder';
        link.style.marginLeft = '8px';
        link.addEventListener('click', (ev) => {
          ev.preventDefault();
          A.revealInFolder(target);
        });
        toastEl.appendChild(link);
        clearTimeout(toastEl._t);
        toastEl._t = setTimeout(() => { toastEl.hidden = true; toastEl.innerHTML = ''; }, 8000);
      } else {
        toast('Save failed: ' + ((res && res.error) || 'unknown'));
      }
    } catch (e) {
      toast('Save failed: ' + e.message);
    }
  }

  function buildRecoveryFile(words, addr, fp, isoDate) {
    return [
      'ansel recovery phrase',
      'generated: ' + isoDate,
      '',
      'WARNING: This file controls your ansel account.',
      'Anyone who reads it can impersonate you and read your messages',
      'on any device. Store it offline. Do NOT save to cloud-synced folders.',
      '',
      '--- BEGIN RECOVERY PHRASE (12 words) ---',
      '',
      words.join(' '),
      '',
      '--- END RECOVERY PHRASE ---',
      '',
      'address:    ' + addr,
      'fingerprint: ' + fp,
      ''
    ].join('\n');
  }

  // Derive identity without mutating state — used by download when the user
  // is in onboarding and has not clicked Activate yet.
  async function deriveIdentityNoSideEffects(words) {
    try { return await C.mnemonicToIdentity(words.join(' ')); }
    catch (_) { return null; }
  }

  // ---------- Vault (encrypted local storage) ----------
  function vaultPayload() {
    return {
      v: 1,
      savedAt: Date.now(),
      relayUrl: state.relayUrl || '',
      serverUrl: state.serverUrl || '',
      contacts: Array.from(state.contacts.entries()).map(([addr, c]) => ({
        addr, name: c.name,
        fullSignPub: c.fullSignPub ? C.b64UrlEncode(c.fullSignPub) : null,
        fullEcdhPub: c.fullEcdhPub ? C.b64UrlEncode(c.fullEcdhPub) : null,
        unread: c.unread || 0
      })),
      signPubByAddr: Array.from(state.signPubByAddr.entries()).map(([a, p]) => [a, C.b64UrlEncode(p)]),
      ecdhPubByAddr: Array.from(state.ecdhPubByAddr.entries()).map(([a, p]) => [a, C.b64UrlEncode(p)]),
      groups: Array.from(state.groups.entries()).map(([gid, g]) => ({
        gid,
        name: g.name,
        groupKey: C.b64UrlEncode(g.groupKey),
        members: Array.from(g.members),
        unread: g.unread || 0
      })),
      messages: Array.from(state.messages.entries()).map(([k, list]) => [k, list]),
      seqStore: Array.from(state.seqStore.counts.entries())
    };
  }

  async function saveVault() {
    if (!A || !A.vaultWrite || !state._vaultKey) return;
    try {
      const plain = new TextEncoder().encode(JSON.stringify(vaultPayload()));
      const file = await C.encryptVault(state._vaultKey, plain);
      await A.vaultWrite(file);
    } catch (_) { /* non-fatal: vault is best-effort */ }
  }

  async function loadVault(seedWords) {
    if (!A || !A.vaultRead) return false;
    let file;
    try { file = await A.vaultRead(); } catch (_) { return false; }
    if (!file) return false;
    try {
      const seed = await C.mnemonicToSeed(seedWords.join(' '));
      const key = await C.deriveVaultKey(seed);
      const plain = await C.decryptVault(key, file);
      const obj = JSON.parse(new TextDecoder().decode(plain));
      // Hydrate state
      if (obj.relayUrl) state.relayUrl = obj.relayUrl;
      if (obj.contacts) {
        for (const c of obj.contacts) {
          state.contacts.set(c.addr, {
            name: c.name,
            fullSignPub: c.fullSignPub ? C.b64UrlDecode(c.fullSignPub) : null,
            fullEcdhPub: c.fullEcdhPub ? C.b64UrlDecode(c.fullEcdhPub) : null,
            unread: c.unread || 0
          });
        }
      }
      if (obj.signPubByAddr) for (const [a, p] of obj.signPubByAddr) state.signPubByAddr.set(a, C.b64UrlDecode(p));
      if (obj.ecdhPubByAddr) for (const [a, p] of obj.ecdhPubByAddr) state.ecdhPubByAddr.set(a, C.b64UrlDecode(p));
      if (obj.groups) {
        for (const g of obj.groups) {
          state.groups.set(g.gid, {
            name: g.name,
            groupKey: C.b64UrlDecode(g.groupKey),
            members: new Set(g.members || []),
            unread: g.unread || 0
          });
        }
      }
      if (obj.messages) for (const [k, list] of obj.messages) state.messages.set(k, list);
      if (obj.seqStore && Array.isArray(obj.seqStore)) {
        state.seqStore = { counts: new Map(obj.seqStore) };
      }
      state._vaultKey = key;
      return true;
    } catch (e) {
      // Wrong seed, or corrupted vault — start fresh
      return false;
    }
  }

  // ---------- Activate identity ----------
  async function activateIdentity(identity, words) {
    state.me = {
      signPub: identity.signPub,
      signSec: identity.signSec,
      ecdhPub: identity.ecdhPub,
      ecdhSec: identity.ecdhSec,
      address: C.pubKeyToAddress(identity.signPub)
    };
    state.seqStore = state.seqStore || C.makeSeqStore();
    state._lastMnemonic = words;

    // Derive vault key, load existing vault if any
    const seed = await C.mnemonicToSeed(words.join(' '));
    state._vaultKey = await C.deriveVaultKey(seed);
    const loaded = await loadVault(words);
    if (loaded) {
      // Restore: contacts and groups were loaded
      for (const [gid, g] of state.groups) {
        try { T.watchGroup(gid, (m) => onGroupMessage(gid, m)); } catch (_) {}
      }
    } else {
      // Fresh install: just initialize an empty vault key for future saves
      // (no contacts/groups to restore, that's fine)
    }

    enterChat();
    // Save once on entry so the vault exists on disk
    await saveVault();
  }

  // ---------- Chat ----------
  function enterChat() {
    showView('chat');
    meAddr.textContent = shortAddr(state.me.address);
    meAddr.setAttribute('title', state.me.address);
    renderContactList();
    renderGroupList();
    bindChatUI();
    startTransport();
  }

  function bindChatUI() {
    addForm.addEventListener('submit', ev => {
      ev.preventDefault();
      const name = addName.value.trim();
      const raw = addPubkey.value.trim();
      if (!name || !raw) return toast('Name and address required');

      if (!/^[A-Za-z0-9_-]{43}$/.test(raw)) {
        return toast('Invalid public key (must be 43 base64url chars)');
      }
      let addr, fullSignPub;
      try {
        fullSignPub = C.addressToFullPubKey(raw);
        addr = C.fullPubKeyToAddress(fullSignPub);
      } catch (e) {
        return toast('Invalid public key: ' + e.message);
      }

      C.deriveEcdhFromSignPub(fullSignPub).then(kp => {
        rememberEcdhPub(addr, kp.publicKey);
        state.contacts.set(addr, {
          name,
          fullSignPub,
          fullEcdhPub: kp.publicKey,
          unread: 0
        });
        rememberPub(addr, fullSignPub);
        addName.value = '';
        addPubkey.value = '';
        renderContactList();
        toast('Contact added');
        saveVault();
      }).catch(e => toast('Error: ' + e.message));
    });

    btnNewGroup.addEventListener('click', openGroupModal);
    $$('#modal-group .tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        $$('#modal-group .tab-btn').forEach(b => b.dataset.active = 'false');
        btn.dataset.active = 'true';
        const tab = btn.dataset.gtab;
        $$('#modal-group .gpanel').forEach(p => {
          p.dataset.active = (p.dataset.gpanel === tab) ? 'true' : 'false';
        });
      });
    });

    gCreate.addEventListener('click', onCreateGroup);
    gJoin.addEventListener('click', onJoinGroup);
    gCopy.addEventListener('click', () => {
      const text = gInvite.textContent || '';
      if (!text) return;
      navigator.clipboard.writeText(text).then(
        () => toast('Copied'),
        () => toast('Copy failed')
      );
    });

    btnLogout.addEventListener('click', onLogout);
    btnShowSeed.addEventListener('click', onShowSeed);
    btnShowId.addEventListener('click', onShowIdentity);
    mePill.addEventListener('click', onShowIdentity);
    seedClose.addEventListener('click', () => { modalSeed.hidden = true; });

    $$('[data-close]').forEach(el => {
      el.addEventListener('click', () => {
        const id = el.getAttribute('data-close');
        const m = document.getElementById(id);
        if (m) m.hidden = true;
      });
    });
    $$('.modal').forEach(m => {
      m.addEventListener('click', ev => {
        if (ev.target === m) m.hidden = true;
      });
    });
    document.addEventListener('keydown', ev => {
      if (ev.key !== 'Escape') return;
      const open = $$('.modal').filter(m => !m.hidden);
      if (open.length) open[open.length - 1].hidden = true;
    });

    $$('[data-copy-target]').forEach(btn => {
      btn.addEventListener('click', () => {
        const sel = btn.getAttribute('data-copy-target');
        const name = btn.getAttribute('data-copy-name') || 'value';
        const target = document.querySelector(sel);
        const text = target ? target.textContent : '';
        if (!text) return toast('Nothing to copy');
        navigator.clipboard.writeText(text).then(
          () => toast(name + ' copied'),
          () => toast('Copy failed')
        );
      });
    });

    composerSend.addEventListener('click', sendMessageFromComposer);
    composerInput.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        sendMessageFromComposer();
      }
    });
    composerInput.addEventListener('input', () => {
      composerInput.style.height = 'auto';
      composerInput.style.height = Math.min(180, composerInput.scrollHeight) + 'px';
    });

    ttlToggle.addEventListener('change', ev => {
      ttlSelect.disabled = !ev.target.checked;
      ttlLabel.textContent = ev.target.checked ? 'on' : 'off';
    });

    T.onStatus(s => {
      connDot.dataset.state = s;
      connLabel.textContent = s;
      state.online = (s === 'online');
      statusBar.dataset.state = s;
      statusBarText.textContent =
        s === 'online' ? 'connected' :
        s === 'connecting' ? 'connecting …' : 'offline';
      if (!modalId.hidden) {
        idStatus.textContent = state.online ? 'ONLINE' : 'OFFLINE';
        idStatusLed.dataset.state = state.online ? 'online' : 'offline';
      }
    });

    T.watchInbox(state.me.address, onInboxMessage);

    // Auto-lock event from main
    if (A && A.onLock) {
      A.onLock(() => {
        if (state.me) onLogout(true);
        else showView('onboarding');
      });
    }
  }

  function startTransport() {
    T.connect();
  }

  // ---------- Incoming ----------
  function onInboxMessage(raw) {
    if (state.seenIds.has('i:' + raw.id)) return;
    state.seenIds.add('i:' + raw.id);

    const env = raw.envelope;
    if (!env || env.kind !== 'dm' || env.v !== 1) return;
    const fromAddr = env.from;

    if (typeof env.spk === 'string' && env.spk) {
      try {
        const spub = C.addressToFullPubKey(env.spk);
        if (spub.length === 32) {
          rememberPub(fromAddr, spub);
          if (typeof env.epk === 'string' && env.epk) {
            try {
              const epub = C.addressToFullPubKey(env.epk);
              if (epub.length === 32) rememberEcdhPub(fromAddr, epub);
            } catch (_) {}
          }
          const c = state.contacts.get(fromAddr);
          if (c) {
            if (!c.fullSignPub) c.fullSignPub = spub;
            if (!c.fullEcdhPub && state.ecdhPubByAddr.has(fromAddr)) {
              c.fullEcdhPub = state.ecdhPubByAddr.get(fromAddr);
            }
          }
        }
      } catch (_) {}
    }

    let contact = state.contacts.get(fromAddr);
    if (!contact) {
      contact = {
        name: 'Unknown',
        fullSignPub: getSignPubForAddr(fromAddr) || null,
        fullEcdhPub: getEcdhPubForAddr(fromAddr) || null,
        unread: 0
      };
      state.contacts.set(fromAddr, contact);
    }
    const fromName = contact.name || shortAddr(fromAddr);

    let text;
    try {
      text = C.decryptDM(env, state.me);
    } catch (e) {
      text = '[Decryption failed: ' + e.message + ']';
    }

    const ok = C.seqCheck(state.seqStore, 'dm', fromAddr, env.seq);
    if (!ok) return;

    const msgObj = {
      id: raw.id,
      from: fromName,
      fromAddr,
      text,
      mine: false,
      ts: env.ts || Date.now(),
      ttl: 0,
      expiresAt: 0
    };
    const list = state.messages.get(fromAddr) || [];
    list.push(msgObj);
    state.messages.set(fromAddr, list);

    if (state.active && state.active.kind === 'dm' && state.active.id === fromAddr) {
      appendMessage(msgObj);
    } else {
      contact.unread = (contact.unread || 0) + 1;
      renderContactList();
      toast('New message from ' + fromName);
    }
    saveVault();
  }

  function onGroupMessage(groupId, raw) {
    if (state.seenIds.has('g:' + raw.id)) return;
    state.seenIds.add('g:' + raw.id);
    const g = state.groups.get(groupId);
    if (!g) return;

    const env = raw.envelope;
    if (!env || env.kind !== 'grp' || env.v !== 1) return;

    if (typeof env.spk === 'string' && env.spk) {
      try {
        const spub = C.addressToFullPubKey(env.spk);
        if (spub.length === 32) rememberPub(env.from, spub);
        if (typeof env.epk === 'string' && env.epk) {
          try {
            const epub = C.addressToFullPubKey(env.epk);
            if (epub.length === 32) rememberEcdhPub(env.from, epub);
          } catch (_) {}
        }
      } catch (_) {}
    }

    let text;
    try {
      text = C.decryptGroup(env, g.groupKey, state.me);
    } catch (e) {
      text = '[Decryption failed: ' + e.message + ']';
    }

    const ok = C.seqCheck(state.seqStore, 'grp', env.from, env.seq);
    if (!ok) return;

    const msgObj = {
      id: raw.id,
      from: state.contacts.get(env.from)?.name || shortAddr(env.from),
      fromAddr: env.from,
      text,
      mine: env.from === state.me.address,
      ts: env.ts || Date.now(),
      ttl: raw.ttl || 0,
      expiresAt: raw.expiresAt || 0
    };
    const key = 'g:' + groupId;
    const list = state.messages.get(key) || [];
    list.push(msgObj);
    state.messages.set(key, list);

    if (state.active && state.active.kind === 'group' && state.active.id === groupId) {
      appendMessage(msgObj);
    } else {
      g.unread = (g.unread || 0) + 1;
      renderGroupList();
    }
    saveVault();
  }

  // ---------- Outgoing ----------
  async function sendMessage(text, ttl) {
    if (!state.active) return toast('No chat selected');
    if (state.active.kind === 'dm') {
      const addr = state.active.id;
      const c = state.contacts.get(addr);
      if (!c || !c.fullSignPub) {
        return toast('Recipient public key unknown — paste the full public key first.');
      }
      let ecdhPub = c.fullEcdhPub;
      if (!ecdhPub) {
        try {
          const kp = await C.deriveEcdhFromSignPub(c.fullSignPub);
          ecdhPub = kp.publicKey;
          c.fullEcdhPub = ecdhPub;
          rememberEcdhPub(addr, ecdhPub);
        } catch (e) {
          return toast('ECDH derivation failed: ' + e.message);
        }
      }
      try {
        const env = await C.encryptDM(text, c.fullSignPub, ecdhPub, state.me);
        env.seq = C.seqNext(state.seqStore, 'dm', addr);
        env.ts = Date.now();
        const sigPayload = new TextEncoder().encode(C.canonicalize(env));
        env.sig = C.b64UrlEncode(nacl.sign.detached(sigPayload, state.me.signSec));
        const resp = await T.sendDM(addr, env);
        const msgObj = {
          id: resp.id || ('o-' + Date.now()),
          from: 'me', fromAddr: state.me.address,
          text, mine: true, ts: env.ts, ttl: 0, expiresAt: 0
        };
        const list = state.messages.get(addr) || [];
        list.push(msgObj);
        state.messages.set(addr, list);
        if (state.active.id === addr) appendMessage(msgObj);
        saveVault();
      } catch (e) {
        toast('Send failed: ' + e.message);
      }
    } else {
      const gid = state.active.id;
      const g = state.groups.get(gid);
      if (!g) return toast('Unknown group');
      try {
        const env = await C.encryptGroup(text, g.groupKey, state.me, gid);
        env.seq = C.seqNext(state.seqStore, 'grp', gid);
        env.ts = Date.now();
        const sigPayload = new TextEncoder().encode(C.canonicalize(env));
        env.sig = C.b64UrlEncode(nacl.sign.detached(sigPayload, state.me.signSec));
        const resp = await T.sendGroupMsg(env, ttl);
        const msgObj = {
          id: resp.id || ('o-' + Date.now()),
          from: 'me', fromAddr: state.me.address,
          text, mine: true, ts: env.ts, ttl,
          expiresAt: ttl > 0 ? Date.now() + ttl * 1000 : 0
        };
        const key = 'g:' + gid;
        const list = state.messages.get(key) || [];
        list.push(msgObj);
        state.messages.set(key, list);
        if (state.active.id === gid) appendMessage(msgObj);
        saveVault();
      } catch (e) {
        toast('Send failed: ' + e.message);
      }
    }
  }

  function sendMessageFromComposer() {
    const text = composerInput.value;
    if (!text.trim()) return;
    composerInput.value = '';
    composerInput.style.height = 'auto';
    const ttl = ttlToggle.checked ? Number(ttlSelect.value) : 0;
    sendMessage(text, ttl);
  }

  // ---------- Group create / join ----------
  async function onCreateGroup() {
    const name = gName.value.trim() || 'Group';
    const groupId = randomGroupId();
    const groupKey = C.randomGroupKey();
    state.groups.set(groupId, { name, groupKey, members: new Set([state.me.address]), unread: 0 });
    renderGroupList();
    T.watchGroup(groupId, (m) => onGroupMessage(groupId, m));
    try { await T.createGroup(groupId, [state.me.address]); } catch (_) {}
    const invite = C.encodeInvite(groupId, groupKey);
    gInvite.textContent = invite;
    gInvite.hidden = false;
    gInviteCopyRow.hidden = false;
    gName.value = '';
    saveVault();
    toast('Group created');
  }

  async function onJoinGroup() {
    const raw = gInviteInput.value.trim();
    gJoinError.hidden = true;
    const parsed = C.decodeInvite(raw);
    if (!parsed) {
      gJoinError.textContent = 'Invalid invite link.';
      gJoinError.hidden = false;
      return;
    }
    const { groupId, groupKey } = parsed;
    if (state.groups.has(groupId)) {
      toast('Already a member');
      return;
    }
    const name = 'Group';
    state.groups.set(groupId, { name, groupKey, members: new Set([state.me.address]), unread: 0 });
    renderGroupList();
    T.watchGroup(groupId, (m) => onGroupMessage(groupId, m));
    try { await T.createGroup(groupId, [state.me.address]); } catch (_) {}
    closeGroupModal();
    saveVault();
    toast('Joined group');
  }

  function openGroupModal() {
    modalGroup.hidden = false;
    gName.value = '';
    gInvite.hidden = true;
    gInviteCopyRow.hidden = true;
    gInviteInput.value = '';
    gJoinError.hidden = true;
    $$('#modal-group .tab-btn').forEach(b => b.dataset.active = 'false');
    $$('#modal-group .gpanel').forEach(p => p.dataset.active = 'false');
    const createTab = $('#modal-group .tab-btn[data-gtab="create"]');
    const createPanel = $('#modal-group .gpanel[data-gpanel="create"]');
    if (createTab) createTab.dataset.active = 'true';
    if (createPanel) createPanel.dataset.active = 'true';
  }

  function closeGroupModal() {
    modalGroup.hidden = true;
    gInvite.hidden = true;
    gInviteCopyRow.hidden = true;
  }

  // ---------- Logout / Show Seed ----------
  async function onLogout(silent) {
    if (!silent) {
      if (!confirm('End session? All in-RAM data (identity, contacts, groups) will be dropped. The encrypted vault on disk is kept.')) return;
    }

    if (state.me) {
      T.unwatchInbox(state.me.address);
      for (const gid of state.groups.keys()) T.unwatchGroup(gid);
    }

    // Best-effort: save the vault one last time before wiping keys
    await saveVault();

    // Wipe sensitive in-RAM values
    if (state.me) {
      if (state.me.signSec instanceof Uint8Array) C.wipeBytes(state.me.signSec);
      if (state.me.ecdhSec instanceof Uint8Array) C.wipeBytes(state.me.ecdhSec);
    }
    if (state._vaultKey instanceof Uint8Array) C.wipeBytes(state._vaultKey);
    if (state._lastMnemonic) state._lastMnemonic.length = 0;

    state.me = null;
    state.seqStore = null;
    state._vaultKey = null;
    state.contacts.clear();
    state.signPubByAddr.clear();
    state.ecdhPubByAddr.clear();
    state.groups.clear();
    state.messages.clear();
    state.seenIds.clear();
    state.active = null;
    state._lastMnemonic = null;
    state.online = false;

    modalGroup.hidden = true;
    modalSeed.hidden = true;
    modalId.hidden = true;
    modalSeedDownload.hidden = true;
    statusBar.hidden = true;

    if (restoreInputsRef) {
      restoreInputsRef.forEach(inp => {
        inp.value = '';
        inp.parentElement.classList.remove('missing');
      });
    }
    seedPaste.value = '';
    restoreError.hidden = true;
    seedConfirm.checked = false;
    seedGo.disabled = true;

    if (regenFn) regenFn();
    showView('onboarding');
  }

  // ---------- Rendering ----------
  async function onShowIdentity() {
    if (!state.me) return;
    try {
      const pub = C.b64UrlEncode(state.me.signPub);
      const fp = await C.pubKeyToFingerprint(state.me.signPub);
      idAddr.textContent = state.me.address;
      idPub.textContent = pub;
      idFp.textContent = fp;
      const on = state.online;
      idStatus.textContent = on ? 'ONLINE' : 'OFFLINE';
      idStatusLed.dataset.state = on ? 'online' : 'offline';
      modalId.hidden = false;
    } catch (e) {
      toast('Identity load failed: ' + e.message);
    }
  }

  function onShowSeed() {
    if (!state._lastMnemonic || state._lastMnemonic.length !== 12) {
      toast('No seed in memory (generate a new one?)');
      return;
    }
    buildSeedGrid(modalSeedGrid);
    const inputs = $$('.word', modalSeedGrid);
    inputs.forEach((inp, i) => {
      inp.value = state._lastMnemonic[i];
      inp.readOnly = true;
    });
    modalSeed.hidden = false;
  }

  function renderContactList() {
    contactList.innerHTML = '';
    if (state.contacts.size === 0) {
      const li = document.createElement('li');
      li.className = 'list-item';
      li.style.opacity = '0.6';
      li.style.cursor = 'default';
      li.innerHTML = '<div class="meta"><div class="name">No contacts yet</div><div class="preview">Add a public key below.</div></div>';
      contactList.appendChild(li);
      return;
    }
    for (const [addr, c] of state.contacts) {
      const li = document.createElement('li');
      li.className = 'list-item';
      if (state.active && state.active.kind === 'dm' && state.active.id === addr) {
        li.dataset.active = 'true';
      }
      const initial = (c.name || '?').trim()[0]?.toUpperCase() || '?';
      const preview = lastPreview(addr, false) || shortAddr(addr);
      const unread = c.unread > 0 ? `<span class="unread">${c.unread}</span>` : '';
      li.innerHTML = `
        <div class="avatar">${escapeHtml(initial)}</div>
        <div class="meta">
          <div class="name">${escapeHtml(c.name)}</div>
          <div class="preview">${escapeHtml(preview)}</div>
        </div>
        ${unread}
      `;
      li.addEventListener('click', () => selectConversation('dm', addr));
      contactList.appendChild(li);
    }
  }

  function renderGroupList() {
    groupList.innerHTML = '';
    if (state.groups.size === 0) {
      const li = document.createElement('li');
      li.className = 'list-item';
      li.style.opacity = '0.6';
      li.style.cursor = 'default';
      li.innerHTML = '<div class="meta"><div class="name">No groups yet</div><div class="preview">Create or join one.</div></div>';
      groupList.appendChild(li);
      return;
    }
    for (const [gid, g] of state.groups) {
      const li = document.createElement('li');
      li.className = 'list-item group';
      if (state.active && state.active.kind === 'group' && state.active.id === gid) {
        li.dataset.active = 'true';
      }
      const initial = (g.name || '#').trim()[0]?.toUpperCase() || '#';
      const preview = lastPreview(gid, true) || `${g.members.size} members`;
      const unread = g.unread > 0 ? `<span class="unread">${g.unread}</span>` : '';
      li.innerHTML = `
        <div class="avatar">${escapeHtml(initial)}</div>
        <div class="meta">
          <div class="name">${escapeHtml(g.name)}</div>
          <div class="preview">${escapeHtml(preview)}</div>
        </div>
        ${unread}
      `;
      li.addEventListener('click', () => selectConversation('group', gid));
      groupList.appendChild(li);
    }
  }

  function lastPreview(id, isGroup) {
    const key = isGroup ? 'g:' + id : id;
    const list = state.messages.get(key);
    if (!list || list.length === 0) return null;
    const m = list[list.length - 1];
    return (m.mine ? 'me: ' : '') + (m.text || '').slice(0, 60);
  }

  function selectConversation(kind, id) {
    state.active = { kind, id };
    if (kind === 'dm') {
      const c = state.contacts.get(id);
      if (c) c.unread = 0;
    } else {
      const g = state.groups.get(id);
      if (g) g.unread = 0;
    }
    renderContactList();
    renderGroupList();

    if (kind === 'dm') {
      const c = state.contacts.get(id);
      convTitle.textContent = c ? c.name : shortAddr(id);
      convSub.textContent = id;
    } else {
      const g = state.groups.get(id);
      convTitle.textContent = '# ' + (g ? g.name : 'Group');
      const total = g ? g.members.size : 0;
      const others = Math.max(0, total - 1);
      const othersText = others === 0 ? 'just you' : (others === 1 ? 'you + 1' : 'you + ' + others);
      convSub.textContent = othersText;
    }

    convEmpty.hidden = true;
    convHeader.hidden = false;
    messagesEl.hidden = false;
    composer.hidden = false;

    const key = kind === 'group' ? 'g:' + id : id;
    const list = state.messages.get(key) || [];
    messagesEl.innerHTML = '';
    for (const m of list) appendMessage(m, true);
    if (messagesEl.children.length > 0) {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
  }

  function appendMessage(m, batch = false) {
    const div = document.createElement('div');
    div.className = 'msg ' + (m.mine ? 'out' : 'in');
    const ttlSpan = m.ttl > 0
      ? `<span class="ttl" data-expires="${m.expiresAt}">${m.ttl}s</span>`
      : '';
    div.innerHTML = `
      <div class="text">${escapeHtml(m.text)}</div>
      <span class="meta">${escapeHtml(m.from)} · ${fmtTime(m.ts)} ${ttlSpan}</span>
    `;
    messagesEl.appendChild(div);
    if (!batch) messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  // ---------- TTL countdown ----------
  function startTtlTick() {
    setInterval(() => {
      const now = Date.now();
      $$('.msg .ttl').forEach(el => {
        const exp = Number(el.dataset.expires);
        if (!exp) return;
        const remain = Math.max(0, Math.round((exp - now) / 1000));
        if (remain <= 0) {
          el.closest('.msg').classList.add('expired');
          el.textContent = 'expired';
        } else if (remain < 60) {
          el.textContent = remain + 's';
        } else if (remain < 3600) {
          el.textContent = Math.round(remain / 60) + 'm';
        } else {
          el.textContent = Math.round(remain / 3600) + 'h';
        }
      });
    }, 1000);
  }

  // ---------- Clipboard auto-clear ----------
  function startClipboardWatcher() {
    setInterval(() => {
      if (state.clipboardClearAt > 0 && Date.now() >= state.clipboardClearAt) {
        state.clipboardClearAt = 0;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText('').catch(() => {});
        }
      }
    }, 1000);
  }

  // ---------- Boot ----------
  async function boot() {
    setupOnboarding();
    startTtlTick();
    startClipboardWatcher();
    bootEl.hidden = false;
    let url = null;
    for (let i = 0; i < 30; i++) {
      try {
        url = await window.ansel.serverUrl();
        if (url) break;
      } catch (_) {}
      await new Promise(r => setTimeout(r, 200));
    }
    if (!url) {
      bootEl.innerHTML = '<div class="boot-mark">✘</div><div class="boot-label">Server unavailable</div>';
      return;
    }
    state.serverUrl = url;
    try { state.relayUrl = await window.ansel.relayUrl() || ''; } catch (_) {}
    try { state.buildVersion = await window.ansel.version() || ''; } catch (_) {}
    const wsEndpoint = url.replace(/^https?:\/\//, 'ws://') + '/ws';
    statusBarEndpoint.textContent = wsEndpoint;
    statusBar.hidden = false;
    bootEl.hidden = true;
    showView('onboarding');
    T.connect();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
