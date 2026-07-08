// cdp-test.js — testet Crypto-APIs im laufenden Electron-Renderer
const http = require('http');
const WebSocket = require('ws');

(async () => {
  const body = await new Promise((res, rej) => {
    http.get('http://127.0.0.1:9222/json', (r) => {
      let b = '';
      r.on('data', c => b += c);
      r.on('end', () => res(JSON.parse(b)));
    }).on('error', rej);
  });
  const page = body.find(t => t.type === 'page');
  if (!page) { console.error('no page'); process.exit(1); }
  console.log('page:', page.title, page.url);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
  let id = 1;
  function cdp(m, p = {}) {
    return new Promise((res, rej) => {
      const myId = id++;
      const h = (data) => {
        const x = JSON.parse(data.toString());
        if (x.id === myId) {
          ws.removeListener('message', h);
          if (x.error) rej(new Error(x.error.message));
          else res(x.result);
        }
      };
      ws.on('message', h);
      ws.send(JSON.stringify({ id: myId, method: m, params: p }));
    });
  }
  await cdp('Runtime.enable');
  const r = await cdp('Runtime.evaluate', {
    expression: `window.anselCrypto ? (async()=>{
      const id = await window.anselCrypto.mnemonicToIdentity(['Bach','Balken','Banner','Bart','Basar','Beere','Berg','Bett','Bild','Birne','Bison','Blatt'].join(' '));
      const pub = window.anselCrypto.b64UrlEncode(id.signPub);
      const fp = await window.anselCrypto.pubKeyToFingerprint(id.signPub);
      return JSON.stringify({ pub, pubLen: pub.length, fp, addr: window.anselCrypto.pubKeyToAddress(id.signPub) });
    })() : 'no crypto'`,
    returnByValue: true,
    awaitPromise: true
  });
  console.log('Crypto result:', r.result.value);
  ws.close();
  process.exit(0);
})().catch(e => { console.error('FAIL:', e.message); process.exit(1); });
