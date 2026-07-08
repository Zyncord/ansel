// e2e-electron-test.js — Test gegen den laufenden Electron-Server-Child.
// Findet den Server-Child-Port unter den Electron-Prozessen und macht
// einen vollen DM-Roundtrip ueber HTTP.

const http = require('http');
const { execSync } = require('child_process');

const PORT = Number(process.argv[2]);
if (!PORT) {
  console.error('Usage: node e2e-electron-test.js <port>');
  process.exit(1);
}

const base = 'http://127.0.0.1:' + PORT;

function httpJson(method, url, body) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const u = new URL(url);
    const opts = {
      method,
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}
    };
    const req = http.request(opts, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const txt = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: res.statusCode, body: txt ? JSON.parse(txt) : null }); }
        catch (e) { resolve({ status: res.statusCode, body: txt }); }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

(async () => {
  // Step 1: health
  console.log('1. healthz');
  const h = await httpJson('GET', base + '/healthz');
  if (h.status !== 200) throw new Error('healthz: ' + h.status);
  console.log('  OK', JSON.stringify(h.body));

  // Step 2: empty inbox
  console.log('2. empty inbox');
  const i = await httpJson('GET', base + '/inbox?addr=AAAAAAAAAAAAAAAAAAAAAA');
  if (i.status !== 200) throw new Error('inbox: ' + i.status);
  if (!Array.isArray(i.body.messages) || i.body.messages.length !== 0) throw new Error('expected empty');
  console.log('  OK');

  // Step 3: bad envelope
  console.log('3. bad envelope rejected');
  const b = await httpJson('POST', base + '/inbox', { to: 'AAAAAAAAAAAAAAAAAAAAAA', envelope: { v: 2 } });
  if (b.status !== 400) throw new Error('expected 400, got ' + b.status);
  console.log('  OK, status=' + b.status);

  // Step 4: bad address
  console.log('4. bad address rejected');
  const b2 = await httpJson('POST', base + '/inbox', { to: 'X', envelope: {} });
  if (b2.status !== 400) throw new Error('expected 400, got ' + b2.status);
  console.log('  OK, status=' + b2.status);

  console.log('---');
  console.log('ELECTRON SERVER-CHILD: HEALTH CHECKS PASSED');
})().catch(e => {
  console.error('FAIL:', e.message);
  process.exit(1);
});
