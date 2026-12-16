// Screenshot the page running in machine mode: sign in, acknowledge, run Python, capture.
//
//   MACHINE_ENV=/tmp/machine-env.json PORT=8800 node scripts/dev-server.mjs &
//   node scripts/shot-machine.mjs
import { spawn } from 'node:child_process';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8800';
const PASSCODE = process.env.DEMO_PASSCODE || 'demo-pass';
const CHROME = process.env.CHROME_BIN || 'google-chrome';
const PORT = Number(process.env.CDP_PORT || 9455);
const OUT = process.env.SHOT || '/downloads/polyrun-machine-mode.png';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.ws.addEventListener('message', (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id && this.pending.has(msg.id)) { this.pending.get(msg.id)(msg); this.pending.delete(msg.id); }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, (msg) => (msg.error ? reject(new Error(method + ': ' + msg.error.message)) : resolve(msg.result)));
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error('eval failed: ' + JSON.stringify(res.exceptionDetails));
    return res.result.value;
  }
}

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=/tmp/chrome-polyrun-shot-${process.pid}`,
  '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--window-size=1280,900', 'about:blank',
], { stdio: 'ignore' });

let wsUrl = null;
for (let i = 0; i < 60; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    const page = list.find((t) => t.type === 'page');
    if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
  } catch {}
  await sleep(200);
}
if (!wsUrl) throw new Error('chrome did not expose a page target');

const ws = new WebSocket(wsUrl);
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject); });
const cdp = new CDP(ws);
await cdp.send('Page.enable');
await cdp.send('Runtime.enable');

await cdp.send('Page.navigate', { url: BASE + '/' });
await sleep(1200);

const notice = await cdp.eval('document.getElementById("notice").textContent');
console.log('notice:', notice.replace(/\s+/g, ' ').trim().slice(0, 200));
const ackText = await cdp.eval('document.getElementById("ack-text").textContent');
console.log('ack:', ackText);

await cdp.eval(`(() => { const i = document.getElementById('passcode'); i.value = ${JSON.stringify(PASSCODE)}; document.getElementById('gate-form').requestSubmit(); return true; })()`);
await sleep(800);
await cdp.eval('(() => { const a = document.getElementById("ack"); a.checked = true; a.dispatchEvent(new Event("change")); return true; })()');
await cdp.eval(`(() => { const s = document.getElementById('language'); s.value = 'python'; s.dispatchEvent(new Event('change')); document.getElementById('code').value = 'print("Hello, Subham!")'; document.getElementById('stdin').value = ''; document.getElementById('run').click(); return true; })()`);

let out = '';
for (let i = 0; i < 60; i++) {
  await sleep(250);
  out = await cdp.eval('document.getElementById("output").textContent');
  if (out && out.includes('Hello')) break;
}
const timing = await cdp.eval('document.getElementById("timing").textContent');
console.log('output:', JSON.stringify(out.slice(0, 120)));
console.log('timing:', timing);

const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
const fs = await import('node:fs/promises');
await fs.writeFile(OUT, Buffer.from(shot.data, 'base64'));
console.log('screenshot:', OUT);

ws.close();
chrome.kill('SIGKILL');
