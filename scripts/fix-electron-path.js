// scripts/fix-electron-path.js
//
// Workaround: PowerShell's Set-Content adds CRLF, which breaks the
// 'electron' npm package's path lookup. Rewrite node_modules/electron/path.txt
// to be LF-only 12 bytes: 'electron.exe'.
//
// Runs on `npm install` so the bug never bites again.

'use strict';

const fs = require('fs');
const path = require('path');

try {
  const p = path.join(__dirname, '..', 'node_modules', 'electron', 'path.txt');
  if (fs.existsSync(p)) {
    const want = Buffer.from('electron.exe', 'utf8');
    const cur = fs.readFileSync(p);
    if (cur.length !== want.length || !cur.equals(want)) {
      fs.writeFileSync(p, want);
      console.log('[ansel] fixed node_modules/electron/path.txt (LF, no CRLF)');
    }
  }
} catch (e) {
  // Best-effort. Don't fail install.
}
