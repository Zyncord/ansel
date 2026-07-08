// cdp-onboard.js — minimaler Test
const http = require('http');
const WebSocket = require('ws');
const fs = require('fs');

async function cdp(ws, id, method, params = {}) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { ws.removeListener('message', handler); reject(new Error('timeout ' + method)); }, 5000);
    const handler = (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.id === id) {
        clearTimeout(t);
        ws.removeListener('message', handler);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    };
    ws.on('message', handler);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function ev(ws, id, expr) {
  return cdp(ws, id, 'Runtime.evaluate', { expression: expr, returnByValue: true });
}

(async () => {
  const body = await new Promise((r, j) => {
    http.get('http://127.0.0.1:9222/json', (res) => {
      let b = ''; res.on('data', c => b += c); res.on('end', () => r(JSON.parse(b)));
    }).on('error', j);
  });
  const page = body.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
  let id = 1;

  await cdp(ws, id++, 'Page.enable');
  await cdp(ws, id++, 'Runtime.enable');
  await new Promise(r => setTimeout(r, 2000));

  // Test Runtime.evaluate first - this worked before
  const probe = await ev(ws, id++, `({title:document.title, hasCrypto:!!window.anselCrypto})`);
  console.log('probe:', JSON.stringify(probe.result.value));

  // Now Page.captureScreenshot
  let shot = await cdp(ws, id++, 'Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('C:/Users/Zyntr/ansel/screenshot-onboarding.png', Buffer.from(shot.data, 'base64'));
  console.log('1 onboarding saved');

  // 12 erste Wörter der Wordlist
  const words = ['Aal','Amsel','Anker','Apfel','Atlas','Axt','Auge','Bach','Balken','Banner','Bart','Basar'];
  const r1 = await ev(ws, id++, `(()=>{const i=document.querySelectorAll('#seed-grid .word'); const ws=${JSON.stringify(words)}; for(let k=0;k<i.length;k++) i[k].value=ws[k]; document.getElementById('seed-confirm').checked=true; document.getElementById('seed-confirm').dispatchEvent(new Event('change')); return {dis:document.getElementById('seed-go').disabled};})()`);
  console.log('2a seed filled:', JSON.stringify(r1.result.value));
  await new Promise(r => setTimeout(r, 100));
  await ev(ws, id++, `document.getElementById('seed-go').click()`);
  console.log('2b click sent');
  await new Promise(r => setTimeout(r, 2000));

  shot = await cdp(ws, id++, 'Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('C:/Users/Zyntr/ansel/screenshot-chat.png', Buffer.from(shot.data, 'base64'));
  console.log('3 chat saved');

  const s = await ev(ws, id++, `({chat:!document.getElementById('view-chat').hidden, me:document.getElementById('me-addr').textContent, sbHidden:document.getElementById('status-bar').hidden, sbText:document.getElementById('status-bar-text').textContent, sbEndpoint:document.getElementById('status-bar-endpoint').textContent})`);
  console.log('4 chat state:', JSON.stringify(s.result.value, null, 2));

  await ev(ws, id++, `document.getElementById('btn-show-id').click()`);
  await new Promise(r => setTimeout(r, 1000));
  shot = await cdp(ws, id++, 'Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('C:/Users/Zyntr/ansel/screenshot-id-modal.png', Buffer.from(shot.data, 'base64'));
  console.log('5 id-modal saved');

  const m = await ev(ws, id++, `({addr:document.getElementById('id-addr').textContent, pub:document.getElementById('id-pub').textContent, fp:document.getElementById('id-fp').textContent, status:document.getElementById('id-status').textContent, hidden:document.getElementById('modal-id').hidden})`);
  console.log('6 modal:', JSON.stringify(m.result.value, null, 2));

  ws.close();
  process.exit(0);
})().catch(e => { console.error('FAIL:', e.message); process.exit(1); });
