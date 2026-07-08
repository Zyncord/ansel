// Quick id-cross-check between index.html and app.js
const fs = require('fs');
const path = require('path');
const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
const ids = new Set();
const re = /id="([^"]+)"/g;
let m;
while ((m = re.exec(html))) ids.add(m[1]);
console.log('HTML IDs:', ids.size);
const refs = new Set();
const re2 = /\$\('(#[^']+)'\)/g;
let m2;
while ((m2 = re2.exec(js))) refs.add(m2[1].slice(1));
const re3 = /getElementById\('([^']+)'\)/g;
let m3;
while ((m3 = re3.exec(js))) refs.add(m3[1]);
const re4 = /querySelector\('(#[a-zA-Z0-9_-]+)'\)/g;
let m4;
while ((m4 = re4.exec(js))) refs.add(m4[1].slice(1));
const re5 = /querySelectorAll\('(#[a-zA-Z0-9_-]+)/g;
let m5;
while ((m5 = re5.exec(js))) refs.add(m5[1].slice(1));
let missing = 0;
for (const r of refs) {
  if (!ids.has(r)) {
    console.log('  ✗ missing in HTML: #' + r);
    missing++;
  }
}
console.log('JS refs:', refs.size, 'missing:', missing);
process.exit(missing > 0 ? 1 : 0);
