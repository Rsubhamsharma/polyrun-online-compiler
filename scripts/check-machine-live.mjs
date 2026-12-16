// End-to-end check of the Worker's machine back end against the real machine.
//
//   node scripts/check-machine-live.mjs
//
// It loads credentials from /tmp/machine-env.json (never printed), runs all five languages
// through the same handler the deployed Worker uses, exercises the keep-alive, then suspends
// the machine and times a run that has to wake it.
import fs from 'node:fs/promises';
import { createHandler } from '../src/app.js';
import { keepAlive, ensureAwake } from '../src/keepalive.js';

const env = JSON.parse(await fs.readFile('/tmp/machine-env.json', 'utf8'));
const API = 'https://api.instabox.sh';

const store = new Map();
env.POLYRUN_KV = {
  async get(key) { return store.has(key) ? store.get(key) : null; },
  async put(key, value) { store.set(key, value); },
};
const used = new Map();
env.RUN_COUNTER = {
  idFromName: (name) => name,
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

const PROGRAMS = {
  c: '#include <stdio.h>\nint main(){printf("Hello, Subham!\\n");return 0;}\n',
  cpp: '#include <iostream>\nint main(){std::cout<<"Hello, Subham!"<<std::endl;}\n',
  java: 'public class Main{public static void main(String[] a){System.out.println("Hello, Subham!");}}\n',
  python: 'print("Hello, Subham!")\n',
  csharp: 'using System; class P{static void Main(){Console.WriteLine("Hello, Subham!");}}\n',
};

const handle = createHandler({ fetch: globalThis.fetch });

const login = await handle(new Request('https://polyrun.test/api/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ passcode: env.POLYRUN_PASSCODE }),
}), env);
const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
console.log('login', login.status, cookie ? 'cookie set' : 'NO COOKIE');

let passed = 0;
for (const [lang, script] of Object.entries(PROGRAMS)) {
  const started = Date.now();
  const res = await handle(new Request('https://polyrun.test/api/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ language: lang, script, stdin: '' }),
  }), env);
  const body = await res.json();
  const ok = res.status === 200 && body.backEnd === 'machine' && String(body.output || '').includes('Hello, Subham!');
  if (ok) passed += 1;
  console.log(`${lang.padEnd(7)} ${ok ? 'PASS' : 'FAIL'} status=${res.status} backEnd=${body.backEnd} ${Date.now() - started}ms output=${JSON.stringify((body.output || body.message || '').slice(0, 60))}`);
}
console.log(`languages ${passed}/5`);

const ka = await keepAlive(env);
console.log('keepalive', JSON.stringify(ka));

// Suspend the machine, then run: the request to a private port cannot wake it, so this
// only works if the Worker's wake step does.
const idem = { 'Idempotency-Key': `check-suspend-${Date.now()}`, 'X-API-Key': env.INSTABOX_API_KEY, 'content-type': 'application/json' };
const suspended = await fetch(`${API}/v1/machines/${env.INSTABOX_MACHINE_ID}/suspend`, { method: 'POST', headers: idem });
console.log('suspend', suspended.status);
await new Promise((r) => setTimeout(r, 2000));

const wakeStart = Date.now();
const woke = await ensureAwake(env, { ttlSeconds: 180, taskId: 'polyrun-run' });
const wakeMs = Date.now() - wakeStart;
console.log('wake', JSON.stringify(woke), `${wakeMs}ms`);

const coldStart = Date.now();
const cold = await handle(new Request('https://polyrun.test/api/run', {
  method: 'POST',
  headers: { 'content-type': 'application/json', cookie },
  body: JSON.stringify({ language: 'c', script: PROGRAMS.c, stdin: '' }),
}), env);
const coldBody = await cold.json();
const coldOk = cold.status === 200 && String(coldBody.output || '').includes('Hello, Subham!');
console.log(`cold run ${coldOk ? 'PASS' : 'FAIL'} status=${cold.status} ${Date.now() - coldStart}ms output=${JSON.stringify((coldBody.output || coldBody.message || '').slice(0, 60))}`);
