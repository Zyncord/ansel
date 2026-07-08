// ansel electron main process
//
// Responsibilities:
//   - BrowserWindow with strict isolation (contextIsolation, sandbox, no nodeIntegration)
//   - Local server-child process per window (own port, own identity)
//   - Server URL via IPC to renderer
//   - Save dialog + file-system for the encrypted vault and seed-phrase
//     download. Vault is read/written here, NOT in the renderer, so the
//     renderer never has raw Node-fs access.
//   - Cloud-path detection (warns before saving into OneDrive/Dropbox/iCloud)
//   - Idle auto-lock: drops the in-memory identity after IDLE_LOCK_MS of
//     no user activity
//   - On close: kill server child, wipe storage, no disk trace

'use strict';

const { app, BrowserWindow, ipcMain, session, dialog, shell } = require('electron');
const { fork } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const net = require('net');

// No auto-updates, no telemetry, no crash reports, no spellcheck.
app.setName('ansel');
app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling,MediaSessionService');
app.commandLine.appendSwitch('disable-breakpad');
app.commandLine.appendSwitch('no-pings');

// Build-time env (set by electron-builder or manually)
const RELAY_URL = (process.env.ANSEL_RELAY_URL || '').trim();
const BUILD_VERSION = process.env.ANSEL_BUILD_VERSION || app.getVersion();
const IDLE_LOCK_MS = Number(process.env.ANSEL_IDLE_LOCK_MS) || 5 * 60 * 1000;

// ---- Per-window state ----
const childProcesses = new Map();
const winIdleTimers = new Map(); // winId -> { timer, lastActivity }

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function startServerChild() {
  return new Promise((resolve, reject) => {
    const serverScript = path.join(__dirname, '..', 'server', 'index.js');
    const child = fork(serverScript, [], {
      silent: true,
      env: { ...process.env, NODE_ENV: 'production' },
      execArgv: []
    });

    const timeout = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
      reject(new Error('server start timeout'));
    }, 8000);

    child.once('message', (msg) => {
      clearTimeout(timeout);
      if (msg && msg.type === 'ready' && typeof msg.port === 'number') {
        resolve({ child, port: msg.port, host: msg.host || '127.0.0.1' });
      } else {
        reject(new Error('server sent unexpected message'));
      }
    });

    child.once('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error('server exited prematurely (code ' + code + ')'));
    });
  });
}

function killChild(winId) {
  const child = childProcesses.get(winId);
  if (!child) return;
  childProcesses.delete(winId);
  try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
}

function killAllChildren() {
  for (const id of Array.from(childProcesses.keys())) {
    killChild(id);
  }
}

// ---- Idle / auto-lock ----
function bumpActivity(winId) {
  const cur = winIdleTimers.get(winId);
  if (!cur) return;
  cur.lastActivity = Date.now();
  if (cur.timer) clearTimeout(cur.timer);
  cur.timer = setTimeout(() => {
    const w = BrowserWindow.fromId(winId);
    if (w && !w.isDestroyed()) {
      w.webContents.send('ansel:lock');
    }
  }, IDLE_LOCK_MS);
}

function setupIdle(win) {
  winIdleTimers.set(win.id, { timer: null, lastActivity: Date.now() });
  bumpActivity(win.id);
  // Any input on the page counts as activity
  win.webContents.on('did-finish-load', () => bumpActivity(win.id));
  // Mouse + key events from the BrowserWindow
  const types = ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart'];
  for (const t of types) {
    win.on(t, () => bumpActivity(win.id));
  }
}

function clearIdle(winId) {
  const cur = winIdleTimers.get(winId);
  if (cur && cur.timer) clearTimeout(cur.timer);
  winIdleTimers.delete(winId);
}

// ---- Window ----

async function createWindow() {
  const { child, port, host } = await startServerChild();

  const win = new BrowserWindow({
    width: 980,
    height: 680,
    minWidth: 640,
    minHeight: 480,
    backgroundColor: '#0e0e10',
    title: 'ansel ' + BUILD_VERSION,
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      spellcheck: false
    }
  });

  childProcesses.set(win.id, child);
  setupIdle(win);

  child.on('exit', () => {
    childProcesses.delete(win.id);
  });

  win.removeMenu();

  const serverUrl = `http://${host}:${port}`;

  // ---- IPC handlers (all bound to this window's webContents id) ----

  ipcMain.handle('ansel:server-url', (event) => {
    if (event.sender.id !== win.webContents.id) return null;
    return serverUrl;
  });

  ipcMain.handle('ansel:relay-url', (event) => {
    if (event.sender.id !== win.webContents.id) return null;
    return RELAY_URL;
  });

  ipcMain.handle('ansel:version', (event) => {
    if (event.sender.id !== win.webContents.id) return null;
    return BUILD_VERSION;
  });

  ipcMain.handle('ansel:quit', (event) => {
    if (event.sender.id !== win.webContents.id) return;
    setImmediate(() => app.quit());
  });

  // Native save dialog. Returns chosen path or null.
  ipcMain.handle('ansel:save-dialog', async (event, opts) => {
    if (event.sender.id !== win.webContents.id) return null;
    const o = opts || {};
    const defaultDir = o.defaultDir || path.join(os.homedir(), 'Documents');
    const defaultName = o.defaultName || 'recovery.txt';
    const res = await dialog.showSaveDialog(win, {
      title: o.title || 'Save file',
      defaultPath: path.join(defaultDir, defaultName),
      filters: o.filters || [
        { name: 'Text', extensions: ['txt'] },
        { name: 'All Files', extensions: ['*'] }
      ]
    });
    if (res.canceled || !res.filePath) return null;
    return res.filePath;
  });

  // Atomic file write (temp + rename) so we never leave a partial vault.
  ipcMain.handle('ansel:write-file', async (event, opts) => {
    if (event.sender.id !== win.webContents.id) return { ok: false, error: 'forbidden' };
    const { path: p, data } = opts || {};
    if (typeof p !== 'string' || !p) return { ok: false, error: 'no path' };
    if (!(data instanceof Uint8Array) && !Buffer.isBuffer(data)) {
      return { ok: false, error: 'data must be Uint8Array' };
    }
    try {
      const buf = Buffer.from(data);
      const dir = path.dirname(p);
      await fs.promises.mkdir(dir, { recursive: true });
      const tmp = p + '.tmp';
      await fs.promises.writeFile(tmp, buf, { mode: 0o600 });
      await fs.promises.rename(tmp, p);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('ansel:read-file', async (event, opts) => {
    if (event.sender.id !== win.webContents.id) return null;
    const p = (opts && opts.path) || '';
    if (typeof p !== 'string' || !p) return null;
    try {
      const buf = await fs.promises.readFile(p);
      return new Uint8Array(buf);
    } catch (_) { return null; }
  });

  ipcMain.handle('ansel:delete-file', async (event, opts) => {
    if (event.sender.id !== win.webContents.id) return false;
    const p = (opts && opts.path) || '';
    if (typeof p !== 'string' || !p) return false;
    try { await fs.promises.unlink(p); return true; } catch (_) { return false; }
  });

  // Vault file lives in userData/vault.dat. Renderer can ask us to
  // read or write it; it never sees the path itself.
  ipcMain.handle('ansel:vault-read', async (event) => {
    if (event.sender.id !== win.webContents.id) return null;
    const p = path.join(app.getPath('userData'), 'vault.dat');
    try {
      const buf = await fs.promises.readFile(p);
      return new Uint8Array(buf);
    } catch (_) { return null; }
  });

  ipcMain.handle('ansel:vault-write', async (event, bytes) => {
    if (event.sender.id !== win.webContents.id) return { ok: false, error: 'forbidden' };
    if (!(bytes instanceof Uint8Array) && !Buffer.isBuffer(bytes)) {
      return { ok: false, error: 'bytes must be Uint8Array' };
    }
    try {
      const dir = app.getPath('userData');
      await fs.promises.mkdir(dir, { recursive: true });
      const p = path.join(dir, 'vault.dat');
      const tmp = p + '.tmp';
      await fs.promises.writeFile(tmp, Buffer.from(bytes), { mode: 0o600 });
      await fs.promises.rename(tmp, p);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('ansel:vault-delete', async (event) => {
    if (event.sender.id !== win.webContents.id) return false;
    const p = path.join(app.getPath('userData'), 'vault.dat');
    try { await fs.promises.unlink(p); return true; } catch (_) { return false; }
  });

  ipcMain.handle('ansel:user-data-path', (event) => {
    if (event.sender.id !== win.webContents.id) return null;
    return app.getPath('userData');
  });

  ipcMain.handle('ansel:reveal-in-folder', async (event, p) => {
    if (event.sender.id !== win.webContents.id) return false;
    if (typeof p !== 'string' || !p) return false;
    try { shell.showItemInFolder(p); return true; } catch (_) { return false; }
  });

  // Detect cloud-synced folders so we can warn the user before they save
  // a recovery file into OneDrive / Dropbox / iCloud / Google Drive.
  ipcMain.handle('ansel:check-cloud-path', (event, p) => {
    if (event.sender.id !== win.webContents.id) return { isCloud: false, provider: null };
    if (typeof p !== 'string' || !p) return { isCloud: false, provider: null };
    const norm = p.toLowerCase().replace(/\\/g, '/');
    const home = os.homedir().toLowerCase().replace(/\\/g, '/');
    const checks = [
      { re: /onedrive/, provider: 'OneDrive' },
      { re: /dropbox/, provider: 'Dropbox' },
      { re: /icloud/, provider: 'iCloud' },
      { re: /google[ _-]?drive|googledrive/, provider: 'Google Drive' },
      { re: /nextcloud/, provider: 'Nextcloud' },
      { re: /syncthing/, provider: 'Syncthing' }
    ];
    for (const c of checks) {
      if (c.re.test(norm)) return { isCloud: true, provider: c.provider };
    }
    return { isCloud: false, provider: null };
  });

  // ---- end IPC ----

  win.once('ready-to-show', () => {
    win.show();
  });

  win.webContents.on('did-finish-load', () => {
    win.webContents.send('ansel:ready', { serverUrl, relayUrl: RELAY_URL, version: BUILD_VERSION });
  });

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => {
    const url = e.url;
    if (!url.startsWith('file://')) e.preventDefault();
  });

  await win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  win.on('closed', () => {
    clearIdle(win.id);
    killChild(win.id);
    // Best-effort: wipe all storage the renderer could have left behind.
    try {
      const s = win.webContents.session;
      s.clearStorageData({
        storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage', 'filesystem']
      });
      s.clearCache();
      s.clearAuthCache();
      s.clearCodeCaches({ urls: [] }).catch(() => {});
      s.clearHostResolverCache();
    } catch (_) { /* ignore */ }
  });
}

// ---- App lifecycle ----

app.whenReady().then(async () => {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    return;
  }
  app.on('second-instance', () => {
    const wins = BrowserWindow.getAllWindows();
    if (wins.length > 0) {
      const w = wins[0];
      if (w.isMinimized()) w.restore();
      w.focus();
    }
  });

  try {
    await createWindow();
  } catch (err) {
    app.quit();
  }
});

app.on('window-all-closed', () => {
  killAllChildren();
  app.quit();
});

app.on('before-quit', () => {
  for (const id of Array.from(winIdleTimers.keys())) clearIdle(id);
  killAllChildren();
});

app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (e) => e.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
});
