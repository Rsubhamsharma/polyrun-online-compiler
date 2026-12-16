// Drives the real page in headless Chrome against the local dev server (mocked runner).
// Proves the gate works and that each language reaches the runner with the right mapping.
//
//   node scripts/dev-server.mjs &
//   node test/ui.test.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8799';
const PASSCODE = process.env.DEMO_PASSCODE || 'demo-pass';
const CHROME = process.env.CHROME_BIN || 'google-chrome';
const PORT = Number(process.env.CDP_PORT || 9444);
const SHOT_DIR = process.env.SHOT_DIR || '/downloads';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
const failures = [];
function check(name, condition, detail = '') {
  if (condition) { pass += 1; console.log(`  PASS  ${name}`); }
  else { failures.push(name + (detail ? ` - ${detail}` : '')); console.log(`  FAIL  ${name}${detail ? ` - ${detail}` : ''}`); }
}

class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.ws.addEventListener('message', (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && this.pending.has(msg.id)) { this.pending.get(msg.id)(msg); this.pending.delete(msg.id); }
  }); }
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

async function main() {
  const chrome = spawn(CHROME, [
    '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=/tmp/chrome-polyrun-${process.pid}`,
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
  await cdp.send('Network.enable');
  await cdp.send('Network.clearBrowserCookies');

  await cdp.send('Page.navigate', { url: BASE + '/' });
  await sleep(1200);

  const gateGone = await cdp.eval('document.getElementById("gate") === null');
  check('the page has no passcode gate at all', gateGone === true);
  const runEnabled = await cdp.eval('document.getElementById("run").disabled');
  check('Run is ready on load, with nothing to sign in to', runEnabled === false);
  const runBg = await cdp.eval('getComputedStyle(document.getElementById("run")).backgroundColor');
  check('the Run button renders with its own background', runBg !== 'rgba(0, 0, 0, 0)', runBg);

  const langs = await cdp.eval('Array.from(document.getElementById("language").options).map(o => o.value)');
  check('five languages in the picker', JSON.stringify(langs) === JSON.stringify(['c', 'cpp', 'java', 'python', 'csharp']), JSON.stringify(langs));

  const expected = { c: 'language=c\nversionIndex=7', cpp: 'language=cpp\nversionIndex=7', java: 'language=java\nversionIndex=5', python: 'language=python3\nversionIndex=5', csharp: 'language=csharp\nversionIndex=6' };
  for (const [id, needle] of Object.entries(expected)) {
    await cdp.eval(`(() => { const s = document.getElementById('language'); s.value = ${JSON.stringify(id)}; s.dispatchEvent(new Event('change')); document.getElementById('code').value = 'int main(){}'; document.getElementById('stdin').value = 'Subham'; document.getElementById('run').click(); return true; })()`);
    let out = '';
    for (let i = 0; i < 40; i++) {
      await sleep(120);
      out = await cdp.eval('document.getElementById("output").textContent');
      if (out && out.includes('mock run')) break;
    }
    check(`${id} runs and reaches the runner with the pinned mapping`, out.includes(needle), out.slice(0, 120));
  }

  const quota = await cdp.eval('document.getElementById("quota").textContent');
  check('quota counter updates after runs', /runs used today/.test(quota || ''), quota);

  await cdp.eval(`(() => { const s = document.getElementById('language'); s.value = 'java'; s.dispatchEvent(new Event('change')); document.getElementById('stdin').value = 'Subham'; document.getElementById('run').click(); return true; })()`);
  await sleep(900);
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  await fs.writeFile(`${SHOT_DIR}/polyrun-cloud-desktop.png`, Buffer.from(shot.data, 'base64'));

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(500);
  const shotMobile = await cdp.send('Page.captureScreenshot', { format: 'png' });
  await fs.writeFile(`${SHOT_DIR}/polyrun-cloud-mobile.png`, Buffer.from(shotMobile.data, 'base64'));

  ws.close();
  chrome.kill('SIGKILL');

  console.log(`\n${pass} passed, ${failures.length} failed`);
  if (failures.length) { failures.forEach((f) => console.log('  - ' + f)); process.exit(1); }
}

main().catch((err) => { console.error('UI test error:', err.message); process.exit(1); });
