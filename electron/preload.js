// ansel preload script
//
// Exposes a small, explicit API to the renderer. The renderer never has
// direct Node or fs access. All file I/O goes through these named channels
// and is validated against the BrowserWindow's webContents id in main.js.

'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ansel', {
  // Server / build info
  serverUrl: () => ipcRenderer.invoke('ansel:server-url'),
  relayUrl: () => ipcRenderer.invoke('ansel:relay-url'),
  version: () => ipcRenderer.invoke('ansel:version'),

  // Ready event (server URL + relay URL + version)
  onReady: (callback) => {
    const handler = (_event, info) => {
      try { callback(info); } catch (_) { /* swallow */ }
    };
    ipcRenderer.on('ansel:ready', handler);
    return () => ipcRenderer.removeListener('ansel:ready', handler);
  },

  // Auto-lock event (sent from main when idle timeout fires)
  onLock: (callback) => {
    const handler = (_event) => {
      try { callback(); } catch (_) { /* swallow */ }
    };
    ipcRenderer.on('ansel:lock', handler);
    return () => ipcRenderer.removeListener('ansel:lock', handler);
  },

  // Native save dialog
  saveDialog: (opts) => ipcRenderer.invoke('ansel:save-dialog', opts || {}),

  // Generic atomic file write/read/delete (used for the seed-phrase download)
  writeFile: (pathBytes) => ipcRenderer.invoke('ansel:write-file', pathBytes),
  readFile: (filePath) => ipcRenderer.invoke('ansel:read-file', { path: filePath }),
  deleteFile: (filePath) => ipcRenderer.invoke('ansel:delete-file', { path: filePath }),

  // Vault (encrypted local store) — path is hidden, file is vault.dat in userData
  vaultRead: () => ipcRenderer.invoke('ansel:vault-read'),
  vaultWrite: (bytes) => ipcRenderer.invoke('ansel:vault-write', bytes),
  vaultDelete: () => ipcRenderer.invoke('ansel:vault-delete'),

  // Misc
  userDataPath: () => ipcRenderer.invoke('ansel:user-data-path'),
  revealInFolder: (filePath) => ipcRenderer.invoke('ansel:reveal-in-folder', filePath),
  checkCloudPath: (filePath) => ipcRenderer.invoke('ansel:check-cloud-path', filePath),

  // Hard quit
  quit: () => ipcRenderer.invoke('ansel:quit')
});
