// cdp-screenshot.js — Screenshot mit aktiver Identität
const http = require('http');
const WebSocket = require('ws');
const fs = require('fs');

async function getTargets() {
  return new Promise((resolve, reject) => {
    http.get('http://127.0.0.1:9222/json', (res) => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => resolve(JSON.parse(body)));
    }).on('error', reject);
  });
}

async function cdp(ws, id, method, params = {}) {
  return new Promise((resolve, reject) => {
    const handler = (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.id === id) {
        ws.removeListener('message', handler);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    };
    ws.on('message', handler);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evalInPage(ws, id, expr) {
  return cdp(ws, id, 'Runtime.evaluate', {
    expression: expr,
    returnByValue: true,
    awaitPromise: true
  });
}

async function shoot(ws, id, file) {
  const shot = await cdp(ws, id, 'Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
  console.log(file, 'saved');
}

(async () => {
  const targets = await getTargets();
  const page = targets.find(t => t.type === 'page');
  if (!page) throw new Error('no page target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
  let id = 1;
  function nextId() { return id++; }

  await cdp(ws, nextId(), 'Page.enable');
  await cdp(ws, nextId(), 'Runtime.enable');
  await new Promise(r => setTimeout(r, 1500));

  // Screenshot 1: Onboarding
  await shoot(ws, nextId(), 'C:/Users/Zyntr/ansel/screenshot-onboarding.png');

  // Onboarding ueberspringen: Woerter in #seed-grid-Inputs einfuegen, dann
  // "Identitaet aktivieren" klicken
  const words = ['Bach','Balken','Banner','Bart','Basar','Beere','Berg','Bett','Bild','Birne','Bison','Blatt'];
  const fillScript = `
    (async () => {
      const inputs = document.querySelectorAll('#seed-grid .word');
      const ws = ${JSON.stringify(words)};
      for (let i = 0; i < inputs.length; i++) {
        inputs[i].value = ws[i];
      }
      document.getElementById('seed-confirm').checked = true;
      document.getElementById('seed-confirm').dispatchEvent(new Event('change'));
      document.getElementById('seed-go').click();
      // Wait for chat to render
      await new Promise(r => setTimeout(r, 500));
      return 'ok';
    })()
  `;
  const res = await evalInPage(ws, nextId(), fillScript);
  console.log('activate result:', res.result.value);
  await new Promise(r => setTimeout(r, 1500));

  // Screenshot 2: Chat
  await shoot(ws, nextId(), 'C:/Users/Zyntr/ansel/screenshot-chat.png');

  // Klicke ID-Modal
  await evalInPage(ws, nextId(), `document.getElementById('btn-show-id').click()`);
  await new Promise(r => setTimeout(r, 800));

  // Screenshot 3: ID-Modal
  await shoot(ws, nextId(), 'C:/Users/Zyntr/ansel/screenshot-id-modal.png');

  // Modal-Content
  const content = await evalInPage(ws, nextId(), `({
    addr: document.getElementById('id-addr').textContent,
    pubLen: document.getElementById('id-pub').textContent.length,
    pub: document.getElementById('id-pub').textContent,
    fp: document.getElementById('id-fp').textContent,
    status: document.getElementById('id-status').textContent,
    modalHidden: document.getElementById('modal-id').hidden,
    statusBarHidden: document.getElementById('status-bar').hidden,
    statusBarText: document.getElementById('status-bar-text').textContent,
    statusBarEndpoint: document.getElementById('status-bar-endpoint').textContent,
    meAddr: document.getElementById('me-addr').textContent,
    online: window.anselTransport ? 'transport ok' : 'no transport'
  })`);
  console.log('UI state:', JSON.stringify(content.result.value, null, 2));

  ws.close();
  process.exit(0);
})().catch(e => {
  console.error('FAIL:', e.message);
  process.exit(1);
});
