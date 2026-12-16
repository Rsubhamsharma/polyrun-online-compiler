// Cold-start checks against the real machine.
//
//   node scripts/check-cold-start.mjs
//
// 1. Pause the machine and wait until it is really paused, then run a program through the
//    Worker handler. A request to a private port cannot wake it, so a pass proves the wake.
// 2. Stop the machine (what a maximum-run stop looks like) and run again. This also loses the
//    runner process, so a pass proves the runner is started again.
import fs from 'node:fs/promises';
import { createHandler } from '../src/app.js';

const env = JSON.parse(await fs.readFile('/tmp/machine-env.json', 'utf8'));
const API = 'https://api.instabox.sh';
const ID = env.INSTABOX_MACHINE_ID;
const auth = { 'X-API-Key': env.INSTABOX_API_KEY, 'content-type': 'application/json' };

const store = new Map();
env.POLYRUN_KV = { async get(k) { return store.has(k) ? store.get(k) : null; }, async put(k, v) { store.set(k, v); } };
const used = new Map();
env.RUN_COUNTER = {
  idFromName: (n) => n,
  get(id) {
    return {
      async fetch(url) {
        const op = new URL(url).searchParams.get('op');
        const limit = Number(new URL(url).searchParams.get('limit'));
        const current = used.get(id) || 0;
        if (op === 'take') {
          if (current >= limit) return Response.json({ allowed: false, used: current, limit });
          used.set(id, current + 1);
          return Response.json({ allowed: true, used: current + 1, limit });
        }
        if (op === 'refund') {
          const next = Math.max(0, current - 1);
          used.set(id, next);
          return Response.json({ allowed: true, used: next, limit });
        }
        return Response.json({ allowed: current < limit, used: current, limit });
      },
    };
  },
};

const handle = createHandler({ fetch: globalThis.fetch });
const login = await handle(new Request('https://polyrun.test/api/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ passcode: env.POLYRUN_PASSCODE }),
}), env);
const cookie = (login.headers.get('set-cookie') || '').split(';')[0];

const PROGRAM = '#include <stdio.h>\nint main(){printf("Hello, Subham!\\n");return 0;}\n';

async function state() {
  const res = await fetch(`${API}/v1/machines/${ID}`, { headers: auth });
  const body = await res.json();
  return body.machine || body;
}

async function waitFor(predicate, label, seconds = 60) {
  const started = Date.now();
  for (;;) {
    const s = await state();
    if (predicate(s)) return { state: s, ms: Date.now() - started };
    if (Date.now() - started > seconds * 1000) throw new Error(`timed out waiting for ${label}: ${JSON.stringify(s).slice(0, 200)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function runThroughWorker() {
  const started = Date.now();
  const res = await handle(new Request('https://polyrun.test/api/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ language: 'c', script: PROGRAM, stdin: '' }),
  }), env);
  const body = await res.json();
  return { status: res.status, ok: res.status === 200 && String(body.output || '').includes('Hello, Subham!'), ms: Date.now() - started, body };
}

const before = await state();
console.log('start state:', JSON.stringify({ state: before.state, autoSuspendedAt: before.autoSuspendedAt, startedAt: before.startedAt }));

// 1. Idle pause.
const paused = await fetch(`${API}/v1/machines/${ID}/suspend`, { method: 'POST', headers: { ...auth, 'Idempotency-Key': `cold-pause-${Date.now()}` } });
console.log('suspend:', paused.status);
const pausedState = await waitFor((s) => s.state !== 'running', 'pause');
console.log('paused:', JSON.stringify({ state: pausedState.state.state, afterMs: pausedState.ms }));
await new Promise((r) => setTimeout(r, 3000));
const wakeRun = await runThroughWorker();
console.log(`wake run ${wakeRun.ok ? 'PASS' : 'FAIL'} status=${wakeRun.status} ${wakeRun.ms}ms output=${JSON.stringify((wakeRun.body.output || wakeRun.body.message || '').slice(0, 50))}`);

// 2. Stop, which is what the end of a maximum run looks like.
const stopped = await fetch(`${API}/v1/machines/${ID}/stop`, { method: 'POST', headers: { ...auth, 'Idempotency-Key': `cold-stop-${Date.now()}` } });
console.log('stop:', stopped.status);
const stoppedState = await waitFor((s) => s.state === 'stopped', 'stop');
console.log('stopped:', JSON.stringify({ state: stoppedState.state.state, afterMs: stoppedState.ms }));
const coldRun = await runThroughWorker();
console.log(`cold run ${coldRun.ok ? 'PASS' : 'FAIL'} status=${coldRun.status} ${coldRun.ms}ms output=${JSON.stringify((coldRun.body.output || coldRun.body.message || '').slice(0, 50))}`);
